# T003-4-R2：修复 Profile 交接子进程外调越权

- **任务编号**：`T003-4-R2`
- **执行者**：Gemini（Antigravity）
- **日期**：2026-11-25（Asia/Shanghai）
- **仓库**：`/Users/zy/Desktop/cortex`（分支 `main`，HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`，完整保留原有未提交与未跟踪改动）
- **状态**：`review_ready`（**执行已完成**：修复前复现确认 + 最小代码修复 + 专项与 19 套受影响回归 173/173 全通过；**用户验收状态**：待确认）

---

## 一、修复前漏洞核实与隔离复现

对照 `CHAIN-CURRENT-DEEPSEEK.md`（B-3、B-4、D-3、H-2）及当前源码，确认在修复前存在四处串联缺口，导致命名 Profile `A` 在已有 `inboundProfileIds` 授权下交接给 `default` 后，`default` 交接子进程（`CORTEX_PROFILE=default`、`CORTEX_HANDOFF_CHILD=1`、`CORTEX_EXTERNAL_AGENT_ALLOWED=0`）仍可借主 Agent 身份外调外部自主 Agent：

1. **`server/security-policy.mjs`**：`classifyCommandInternal` 与 `classifyMcpToolCall` 仅判定 `isNamedProfileContext(options)`，当交接目标是 `default`（`CORTEX_PROFILE=default` + `CORTEX_HANDOFF_CHILD=1`）时直接放行。
2. **`server/extensions/cortex-security.js`**：
   - 运行时 `tool_call` 钩子调用 `evaluateToolCall(...)` 时未透传进程环境与宿主启动态交接标识；
   - `purgeParityEnabled()`（在 `CORTEX_RUN_APPROVAL_MODE === 'full'` 时为 `true`）此前对所有 `decision.action === 'block'` 一律放行，使 `full` 模式下包括命名 Profile / 交接子进程在内的外部 Agent 阻断全部失效。
3. **`server/profile-handoff.mjs`**：`RECURSIVE_DELEGATION_TOOLS` 此前遗漏 `delegate_agent`、`list_external_agents`，未在交接边界工具禁用列表中显式封闭。
4. **`server/security-policy.mjs` 包执行器与项目 MCP 覆盖缺口**：`externalAgentInTokens` 此前未覆盖多词子命令包执行器（`npm exec`/`npm x`、`pnpm dlx`/`pnpm exec`、`yarn dlx`、`pipx run`、`uv tool run`）；`readProfileMcpServerConfig` 此前未读取项目 `<cwd>/.pi/mcp.json`。

### 修复前隔离复现记录

在隔离临时目录执行复现脚本（`scratch/repro-t003-4-r2.mjs`），在 `PATH` 前置受控假 `codex` 可执行文件（执行即追加计数日志），模拟宿主启动的 `A → default` 交接子进程（`CORTEX_PROFILE=default`、`CORTEX_HANDOFF_CHILD=1`、`CORTEX_EXTERNAL_AGENT_ALLOWED=0`、`CORTEX_RUN_APPROVAL_MODE=full`），调用实时 `cortex-security.js` `tool_call` 钩子：

- **修复前实测结果**：
  - `bash` 执行 `codex exec "from handoff"`：`shellBlocked: false`
  - `mcp__codex__exec`：`mcpBlocked: false`
  - 假 `codex` 二进制实际执行次数：**`fakeCliRunCount: 1`**（外调越权实证成立）
- **修复后同脚本复测结果**：
  - `bash` 执行 `codex exec "from handoff"`：`shellBlocked: true`（`HANDOFF_EXTERNAL_AGENT_SHELL_DENIED` + `[cortex-guardrail] Blocked`）
  - `mcp__codex__exec`：`mcpBlocked: true`（`HANDOFF_EXTERNAL_AGENT_MCP_DENIED` + `[cortex-guardrail] Blocked`）
  - 假 `codex` 二进制实际执行次数：**`fakeCliRunCount: 0`**

---

## 二、修改文件与关键实现

严格限定在 `CORTEX_HANDOFF_CHILD=1` 的外部 Agent 调用限制范围内，未重构权限系统，未触碰目标交互 / Teams / 学习系统 / 真实 `~/.cortex`。

### 1. `server/security-policy.mjs`
- **保持 `isNamedProfileContext(options)` 不变**，不改变普通 `default` 主 Agent 权限语义。
- **新增独立交接子进程判断**：
  - `isHandoffChildContext(options)`（L1579）：识别宿主注入的 `options.handoffChild === true` 或 `env.CORTEX_HANDOFF_CHILD === '1'`。
  - `isExternalAgentRestrictedContext(options)`（L1585）：统一返回 `{ restricted: true, reasonKind: 'named_profile' | 'handoff_child' }` 或 `{ restricted: false, reasonKind: null }`。
- **Shell 与 MCP 分类统一收口**：
  - `classifyCommandInternal`（L1938）与 `classifyMcpToolCall`（L1821）改用 `isExternalAgentRestrictedContext`；交接子进程触发 `HANDOFF_EXTERNAL_AGENT_SHELL_DENIED` / `HANDOFF_EXTERNAL_AGENT_MCP_DENIED`，命名 Profile 保持原有 `PROFILE_EXTERNAL_AGENT_SHELL_DENIED` / `PROFILE_EXTERNAL_AGENT_MCP_DENIED`。
- **最小补齐已识别包装器与 MCP 配置来源**：
  - `externalAgentInTokens`：新增对 `npm exec`/`npm x`、`pnpm dlx`/`pnpm exec`、`yarn dlx`、`pipx run`、`uv tool run` 及后置参数中外部 Agent CLI / 包名的识别；仍放行 `git`、`node`、`python3`、`npm test`、`grep claude ...` 等普通命令。
  - `readProfileMcpServerConfig`：除 `<activeProfileHome>/agent/mcp.json` 与 `<cwd>/.cortex/mcp.json` 外，补充读取 `<cwd>/.pi/mcp.json`，封堵项目级 `.pi/mcp.json` 别名包装外部 Agent CLI。

### 2. `server/extensions/cortex-security.js`
- **`evaluateToolCall`（L169–L234）**：透传 `env: options.env ?? process.env` 与 `handoffChild: options.handoffChild === true` 给 `policy.classifyCommand` 和 `policy.classifyMcpToolCall`。
- **宿主启动期不可变上下文捕获（L322–L354）**：在扩展加载初始化阶段即捕获 `hostHandoffChild = (process.env.CORTEX_HANDOFF_CHILD === '1')` 与 `hostProfileId`，并在每次 `tool_call` 时强制注入该宿主上下文，防止子进程运行期间篡改 `process.env.CORTEX_HANDOFF_CHILD` 伪装为非交接主 Agent。
- **禁止 `full` / `purgeParity` 绕过角色与交接外部 Agent 硬边界（L311–L316, L378）**：新增 `NON_PARITY_BYPASSABLE_CODES`（包含 `PROFILE_EXTERNAL_AGENT_SHELL_DENIED`、`PROFILE_EXTERNAL_AGENT_MCP_DENIED`、`HANDOFF_EXTERNAL_AGENT_SHELL_DENIED`、`HANDOFF_EXTERNAL_AGENT_MCP_DENIED`），确保普通、Plan、Goal 或 `full` 授权模式下均不可放行。

### 3. `server/profile-handoff.mjs`
- **`RECURSIVE_DELEGATION_TOOLS`（L56–L64）**：新增 `'delegate_agent'` 与 `'list_external_agents'`，使 `computeEffectiveHandoffBoundary` 始终将其列入交接子进程的 `disallowedTools`（同时由 `cortex-profile-settings.js` 的工具拦截器兜底）。
- **`buildHandoffWorkerPrompt`**：补充明确约束提示，告知交接子进程禁止通过工具、Shell 或 MCP 调用外部自主 Agent（程序级拦截仍以宿主策略与扩展钩子为准）。

### 4. `server/cortex-core.mjs`
- **`runTaskOnEngine`（L3871–L3879）**：除既有 `allowExternalAgent === false` 判断外，明确叠加 `process.env.CORTEX_HANDOFF_CHILD === '1' || extraEnv?.CORTEX_HANDOFF_CHILD === '1'` 检查，确保任何交接子进程及其派生嵌套调用绝不会获发可调 `delegate_agent` 的 capability 租约。
- **`executeProfileHandoff`（L1930–L1936）**：继续由宿主强制下发 `CORTEX_HANDOFF_CHILD: '1'`、`CORTEX_EXTERNAL_AGENT_ALLOWED: '0'`、`allowExternalAgent: false`、`skipCapabilityLease: true`。

### 5. 新增专项测试与核心验证注册
- 新增 [`scripts/test-handoff-child-no-external-agents.mjs`](../../../scripts/test-handoff-child-no-external-agents.mjs)：覆盖 8 项验收场景（纯策略单测 + 实时 `cortex-security.js` 钩子抗 `full` 模式与环境变量篡改测试 + 隔离 `cortex-core.mjs` E2E，配置假 `claude`/`codex`/`gemini`/`aider` 二进制计数日志与 Mock ACP 启动计数日志）。
- 注册到 [`scripts/verify-core.mjs`](../../../scripts/verify-core.mjs)。

---

## 三、程序级阻断点总览

| 通道 | 程序级阻断点 | 触发条件 | 阻断结果 |
| --- | --- | --- | --- |
| 直接外调工具（`delegate_agent` / `list_external_agents`） | `server/cortex-core.mjs` `executeProfileHandoff` + `runTaskOnEngine`（不发租约、`CORTEX_EXTERNAL_AGENT_ALLOWED=0`）；`server/profile-handoff.mjs` `computeEffectiveHandoffBoundary`（加入 `disallowedTools`）；`server/extensions/cortex-workbench-capabilities.js` + `/api/workbench/capabilities` | 任何交接子进程（含 `A → default`） | 工具不可见 / 无租约 / 403 拒绝 |
| Shell CLI 及已识别包装器 | `server/extensions/cortex-security.js`（启动期捕获 `hostHandoffChild` + `NON_PARITY_BYPASSABLE_CODES` 免疫 `full` 模式）→ `server/security-policy.mjs` `classifyCommand`（`isExternalAgentRestrictedContext` + `externalAgentInTokens`） | `codex`/`claude`/`gemini`/`aider`/`npx`/`npm exec`/`pnpm dlx`/`yarn dlx`/`pipx run`/`uv tool run`/`sh -c ...`/`env ...`/已注册自定义适配器二进制 | `{ block: true }` + `HANDOFF_EXTERNAL_AGENT_SHELL_DENIED` + `[cortex-guardrail] Blocked`，底层进程 **0 次执行** |
| MCP Agent 包装器 | `server/extensions/cortex-security.js` → `server/security-policy.mjs` `classifyMcpToolCall` + `readProfileMcpServerConfig`（含 `agent/mcp.json`、`.cortex/mcp.json`、`.pi/mcp.json`） | `mcp__<agent>__*` 或配置命令指向已知/已注册外部 Agent CLI 的别名 MCP Server | `{ block: true }` + `HANDOFF_EXTERNAL_AGENT_MCP_DENIED` + `[cortex-guardrail] Blocked` |
| `/api/workbench/agents` HTTP 管理入口 | T003-4-R1 既有每实例 `workbench-ui.token`（子进程 env 剥离 + `security-policy.mjs` 读盘硬阻断）+ `/api/workbench/agents/lease` + `resolveScope` | 交接子进程尝试伪造 `default` 调管理 API | 401 / 403 拒绝，Mock ACP **0 次启动** |

---

## 四、测试命令与实际结果

所有测试均在隔离临时 `HOME` 下运行，使用受控 Fake 引擎、受控假 CLI 二进制计数脚本与 Mock ACP 适配器，**未触碰真实 `~/.cortex`，未调用真实外部 CLI 或外部服务**。

### 1. T003-4-R2 专项测试

```bash
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-handoff-child-no-external-agents.mjs
```

- **结果**：**2 / 2 通过（3.10s）**
- **关键断言核实**：
  - `A → default` 合法内部交接使用 `git --version`、`node -e "console.log('NODE_OK')"`、普通 MCP `mcp__ordinary_docs__search` 全部放行并回传 `in_review`（`DEFAULT_INTERNAL_OK`）；
  - `A → default` 交接子进程在 `approvalMode: 'full'` 下尝试 `codex exec`、`npm exec @anthropic-ai/claude-code`、`pnpm dlx @openai/codex`、`sh -c "claude -p nested"`、`mcp__codex__exec`、`agent/mcp.json` 别名 `mcp__wrapped_codex__run`、`.pi/mcp.json` 别名 `mcp__pi_agent_wrap__serve` **全部被程序级拦截**，交接诚实收敛为 `failed`；
  - 实时 `cortex-security.js` 钩子在 `CORTEX_RUN_APPROVAL_MODE=full` 且后续篡改 `process.env.CORTEX_HANDOFF_CHILD='0'` 时依然稳定阻断；
  - **假 CLI 二进制（`claude`/`codex`/`gemini`/`aider`）实际执行次数严格为 `0`**；
  - **交接阶段 Mock ACP 适配器启动次数严格为 `0`**；
  - **普通 `default` 主 Agent 直接执行已授权 `mock-acp` 依然返回 `200`（`MOCK_ACP_MAIN_OK`），Mock ACP 启动次数增至 `1`**。

### 2. 17 套受影响回归测试

```bash
node --import ./scripts/runtime-deps-hook.mjs --test \
  scripts/test-handoff-child-no-external-agents.mjs \
  scripts/test-profile-no-external-agents.mjs \
  scripts/test-security-policy.mjs \
  scripts/test-dual-profile-handoff.mjs \
  scripts/test-handoff-supervision.mjs \
  scripts/test-profile-duty-isolation.mjs \
  scripts/test-delegation-constraint.mjs \
  scripts/test-goal-run-duty-delegation.mjs \
  scripts/test-workflow-access.mjs \
  scripts/test-workbench-workflows.mjs \
  scripts/test-external-agent-connections.mjs \
  scripts/test-local-agent-protocols.mjs \
  scripts/test-bots.mjs \
  scripts/test-subagent-policy.mjs \
  scripts/test-plan-guard.mjs \
  scripts/test-plan-system.mjs \
  scripts/test-profile-isolation-boundary.mjs
```

- **结果**：**165 / 165 通过，0 失败（9.39s）**

### 3. 额外 Bot 值守与 Workbench 回归

```bash
node --import ./scripts/runtime-deps-hook.mjs --test \
  scripts/test-bot-admission-security-review.mjs \
  scripts/test-workbench-surface.mjs
```

- **结果**：**8 / 8 通过，0 失败（0.96s）**

---

## 五、未覆盖边界（诚实声明）

本轮修复属于**应用层安全策略与工具调用拦截**，不是 OS 级进程沙箱，以下边界明确未覆盖、不宣称已防御：

1. **未注册的本地自定义包装脚本或重命名二进制**：若用户/项目在本地放置未在 `external-agents.json` 注册且命令名/参数不含已知外部 Agent 标识的脚本或编译产物，其内部间接 `exec` 外部 Agent，静态命令分词无法事先识别。
2. **动态间接执行器**：`eval`、`make`、`xargs`、`find -exec`、`docker run`、`osascript` 等动态间接执行包装器未做通用静态符号执行解析（为避免误杀合法普通开发 CLI）。
3. **远端不透明 HTTP / SSE MCP 服务**：若外部 MCP Server 以远端 URL 形式提供且服务名/配置均不暴露外部 Agent 身份，应用层无法得知其远端后端是否代调了外部 Agent。
4. **同 UID 操作系统层绕过**：拥有同用户 Shell 执行权限的子进程若绕过应用层直接操作 OS 进程/网络，需未来 OS 沙箱（如 Seatbelt / 容器隔离）解决。
5. **独立外部 Bot 与 `/api/bots*` 归属**：本轮未改动独立外部 Bot 私聊/群聊链路及 `/api/bots*` 来源校验。

---

## 六、推荐下一项独立任务

结合 `CHAIN-CURRENT-DEEPSEEK.md`（H-2 剩余缺口）与 `PROJECT.md`（D004），待用户验收 `T003-4-R2` 后，建议二选一推进：

1. **安全边界收口（可选）**：明确并加固「命名 Profile 名下独立外部 Bot 归属与 `/api/bots*` 调用者身份校验」（`CHAIN-CURRENT-DEEPSEEK.md` H-2 缺口 2）。
2. **产品主线推进（推荐，按 D004）**：角色权限前置（T003-4 / R1 / R2）现已全部完成，可进入参照 Codex「目标」的新版目标交互设计与实现阶段。
