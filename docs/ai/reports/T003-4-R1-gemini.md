# T003-4-R1 执行报告：核实并修复 `/api/workbench/agents` 外部 Agent 管理 HTTP 接口调用身份旁路

- **日期**：2026-11-25
- **执行者**：Gemini（Antigravity）
- **状态**：`review_ready`（**执行已完成**；**用户验收状态**：待确认）
- **范围约束**：严格仅处理 `/api/workbench/agents` 外部 Agent 管理 HTTP 入口链及其最小前端/Tauri 接线；保留仓库全部既有未提交与未跟踪改动；未修改目标模式、专家团、任务库、学习系统或其他非本链路接口；未触碰真实 `~/.cortex` 或 `/Applications/Cortex.app`。

---

## 一、当前实际调用链（修复前核实）

1. **前端唯一直接调用方**：[ExternalAgentsPanel.tsx](file:///Users/zy/Desktop/cortex/src/components/workspace/ExternalAgentsPanel.tsx)（挂载于 `RightArtifactPanel.tsx`）轮询 `GET /api/workbench/agents` 并以 `POST /api/workbench/agents` 发起 `start` / `followup` / `cancel`，修复前仅携带固定静态请求头 `X-Cortex-Workbench: 1` 并在请求体/查询串中自报 `profile`。
2. **服务端管理入口**：[cortex-core.mjs](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs) 中 `/api/workbench/agents` 先走 `resolveWorkbenchContext(req, url, body)`，随后直接调用 `externalAgents.start(context, body)` / `externalAgents.followup(context, body.id, body)`。
3. **底层适配器与授权检查**：[external-agents.mjs](file:///Users/zy/Desktop/cortex/server/external-agents.mjs) 的 `start`/`followup` 触发 `authorizeStart`，修复前仅校验 `assertCanScheduleExternalAgents(resolvedProfile)`：
   - **旁路 1（静态头 + 自报 `profile=default`）**：`resolveWorkbenchContext` 仅验证固定头 `X-Cortex-Workbench: 1`，并直接按请求 `profile` 解析主体；本地任意具备 HTTP 访问能力的进程（包括命名 Profile `alpha` 在 interactive/full 权限下的子进程）均可发送 `X-Cortex-Workbench: 1` + `profile=default` 冒充主 Agent 身份。
   - **旁路 2（未复核目标 Agent 授权）**：`POST /api/workbench/agents` 与 `authorizeStart` 修复前均未调用 `assertExternalAgentAccess(profile, agentId)`，导致即便是未在 `default` 的 `external-agent-access.json` 中授权的已登记外部 Agent 也可被直接启动或续跑。
   - **旁路 3（`GET` 暴露未授权列表）**：`GET /api/workbench/agents` 直接返回 `externalAgents.status(context)` 中的全部全局连接，未按当前 Profile 授权过滤。

---

## 二、修复前隔离复现证据

使用临时 `/tmp` `HOME`、随机端口、隔离 `server/cortex-core.mjs`、受控 Mock ACP 适配器（每次 `spawn` 与 `session/prompt` 写入日志计数器）和临时命名 Profile `alpha`（`dutyEnforcementEnabled: false`、`permissionLevel: 'full'`；且 `mock-acp` **未**加入 `default` 的 `external-agent-access.json`）复现：

- **复现前提**：命名 Profile `alpha` 拥有可向本机回环端口发送 HTTP 请求的执行路径（如 interactive/full 权限下的 Shell/Node 调用），携带固定头 `X-Cortex-Workbench: 1` 与自报 `profile: "default"` 请求 `POST /api/workbench/agents`。
- **修复前实测结果**（运行 `scratch/repro-t003-4-r1.mjs`）：
  - 引擎环境确认：`engineProfileEnv: "alpha"`、`extAllowedEnv: "0"`；
  - `POST /api/workbench/agents` 返回 **`startStatus: 200`**，`startId: "2c82c465-ccae-4688-b1de-f7193380ac28"`；
  - Mock ACP 实际日志记录 **`spawn`（PID `21331`）** 与 **`prompt: "bypass-start-from-alpha"`**，**外部进程启动次数 `spawnCount = 1`**（证实旁路真实可利用，且绕过了 `external-agent-access.json`）。
- **修复后同一复现脚本实测结果**：
  - `POST /api/workbench/agents` 返回 **`startStatus: 401`**（`WORKBENCH_AGENT_AUTH_REQUIRED`），`startId: null`；
  - Mock ACP 日志为空，**`spawnCount = 0`**。

---

## 三、改动文件与服务端身份校验机制

### 身份如何确定（拒绝固定头 / Origin / 自报字段）
1. **每实例宿主界面密钥（非匿名、不下发给执行器）**：Core 启动时生成 256-bit 随机 `WORKBENCH_UI_SECRET`，以 `0600` 原子写入 `<CORTEX_DIR>/runtime/workbench-ui.token`（不提供任何匿名 HTTP/WS 获取接口；在 `taskEngineEnv`、`startCoreProcess`、`cortex-subagent.js`、`externalAgentEnv` 全部显式剥离 `CORTEX_WORKBENCH_UI_SECRET`；同时在 [security-policy.mjs](file:///Users/zy/Desktop/cortex/server/security-policy.mjs) 将 `workbench-ui.token` 列入凭证文件硬阻断集合）。
2. **作用域绑定会话租约（`POST /api/workbench/agents/lease`）**：仅接受 `timingSafeEqual` 校验通过的 `X-Cortex-UI-Secret`，签发与 `(profileId, sessionId, cwd)` 不可变绑定的 30 分钟随机租约 `token`（存入服务端内存 `workbenchAgentLeases`）。命名 Profile 签发的租约永久绑定该命名 Profile，无法通过改写 query/body 的 `profile=default` 提权。
3. **复用既有 Turn Capability 租约**：在 [workbench-capabilities.mjs](file:///Users/zy/Desktop/cortex/server/workbench-capabilities.mjs) 暴露只读 `resolveScope(token)`，使 `POST /api/workbench/agents` 也可核验服务端签发的回合 `CORTEX_CAPABILITY_TOKEN`；同样以服务端绑定的 `scope.profile` 为准，且 `planning === true` 返回 `403 PLANNING_READ_ONLY`。
4. **实际 `start` / `followup` 双重复核**：在 `/api/workbench/agents` 与 `externalAgents` 的 `authorizeStart` 均于启动/续跑前复核 `assertCanScheduleExternalAgents` 与 `assertExternalAgentAccess`（核查 `external-agent-access.json`；`followup` 先查运行记录的 `agentId` 再复核授权，授权撤销后立即阻断续跑）。
5. **诚实的桌面端最小接线**：
   - 在 [lib.rs](file:///Users/zy/Desktop/cortex/src-tauri/src/lib.rs) 增加 Tauri IPC 命令 `get_workbench_agent_secret`（仅桌面端 WebView IPC 可读取 `workbench-ui.token`，不暴露给本地 HTTP）；
   - 在 [ExternalAgentsPanel.tsx](file:///Users/zy/Desktop/cortex/src/components/workspace/ExternalAgentsPanel.tsx) 中：`isTauri()` 桌面环境下通过 IPC 获取密钥换取当前作用域租约并以 `X-Cortex-Agent-Token` 提交；纯浏览器开发预览（`!isTauri()`）下**不用伪造固定头绕过**，保留只读状态查看，发起变更时如实提示缺少桌面端可信身份凭据；非 `default` Profile 明确展示无外调权限。

| 文件 | 核心改动 |
| --- | --- |
| [cortex-core.mjs](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs) | 发布 `0600` `workbench-ui.token` 并从所有子进程 env 剥离；新增 `POST /api/workbench/agents/lease` 与 `resolveVerifiedWorkbenchAgentContext`；加固 `/api/workbench/agents`（`GET` 按授权过滤，`POST start/followup/cancel` 强校验绑定凭据 + 角色 + 目标 Agent 授权）；`authorizeStart` 同步复核 `assertExternalAgentAccess`。 |
| [external-agents.mjs](file:///Users/zy/Desktop/cortex/server/external-agents.mjs) | `followup` 先解析 `run` 并将 `agentId: run.agentId` 传入 `authorizeStart`，保证续跑时实时复核目标 Agent 授权。 |
| [workbench-capabilities.mjs](file:///Users/zy/Desktop/cortex/server/workbench-capabilities.mjs) | 暴露只读 `resolveScope(token)`，供 `/api/workbench/agents` 复用既有回合 capability 租约。 |
| [security-policy.mjs](file:///Users/zy/Desktop/cortex/server/security-policy.mjs) | 将 `workbench-ui.token` 加入 `CORTEX_CREDENTIAL_NAMES` 及命令行凭证读取硬阻断列表。 |
| [cortex-subagent.js](file:///Users/zy/Desktop/cortex/server/extensions/cortex-subagent.js) | 派生 Subagent 环境显式删除 `CORTEX_WORKBENCH_UI_SECRET`。 |
| [lib.rs](file:///Users/zy/Desktop/cortex/src-tauri/src/lib.rs) | 新增 `get_workbench_agent_secret` Tauri IPC 命令并注册到 `invoke_handler`。 |
| [ExternalAgentsPanel.tsx](file:///Users/zy/Desktop/cortex/src/components/workspace/ExternalAgentsPanel.tsx) | 接入 `isTauri()` IPC → `/api/workbench/agents/lease` → `X-Cortex-Agent-Token`，命名 Profile 展示边界提示，浏览器预览不伪造凭据。 |
| [test-profile-no-external-agents.mjs](file:///Users/zy/Desktop/cortex/scripts/test-profile-no-external-agents.mjs) | 补齐 T003-4-R1 全部 5 项专项验收用例（含真实 Mock ACP 进程启动计数）。 |

---

## 四、测试与验证结果

**所用 Core / 引擎来源**：测试直接启动当前工作区 `server/cortex-core.mjs`（隔离 `/tmp` `HOME`、随机端口），搭配受控 Fake RPC 引擎与受控 Mock ACP 适配器（`mock-acp-adapter.mjs`）；**本轮未调用真实外部业务 CLI 或真实 LLM API**。

### 4.1 T003-4-R1 专项验收（单元测试 + 隔离 Core 宿主联调）
命令：
```bash
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-profile-no-external-agents.mjs
```
结果：**4 / 4 通过（3.99s）**，覆盖全部 5 项要求与真实 Mock ACP 进程启动计数：
1. **命名 Profile 伪装 `default` 阻断（`dutyEnforcementEnabled: false`, `permissionLevel: 'full'`）**：
   - 无 token + 固定头 + `Origin: http://localhost:1420` + 自报 `profile=default` + 自报 `isMainAgent/trusted/external/directAgent` → `401 WORKBENCH_AGENT_AUTH_REQUIRED`；
   - `alpha` 引擎进程内用自身 `CORTEX_CAPABILITY_TOKEN` 伪报 `profile=default` → `403 PROFILE_SCOPE_MISMATCH`（且确认引擎环境无 `CORTEX_WORKBENCH_UI_SECRET`）；
   - 经 `security-policy.mjs` 单元测试确认 `workbench-ui.token` 对命名 Profile 与 `default` 代理读写均硬阻断；
   - 全部旁路尝试完成后 **Mock ACP `spawnCount === 0`**。
2. **缺失 / 失效 / 不匹配凭据阻断**：
   - 伪造随机 token → `401`；错误 `X-Cortex-UI-Secret` 请求 `/lease` → `401`；
   - `alpha` 绑定租约自报 `alpha` → `403 PROFILE_EXTERNAL_AGENT_FORBIDDEN`，改写 `profile=default` → `403 PROFILE_SCOPE_MISMATCH`；
   - `default` 绑定租约跨 `sessionId` → `403 SESSION_SCOPE_MISMATCH`；
   - `default` 绑定租约请求未授权的 `mock-acp-unauth` → `403`；
   - **Mock ACP `spawnCount === 0`**。
3. **主 Agent 合法调用与授权撤销**：
   - `default` 经 WS 回合 `delegate` 调已授权 `mock-acp` 成功（**`spawnCount` 0 → 1**）；
   - `default` 经合法 UI 租约 `POST /api/workbench/agents` `start` + `followup` 成功（**`spawnCount` 2 → 3**，续跑复用同进程）；
   - 撤销 `default` 的 `external-agent-access.json` 授权后，再次 `followup` 被 `403` 阻断。
4. **独立外部 Bot 正常与自报标志无效**：
   - 已授权独立外部 Bot（`bot.source.kind === 'external'`）经 `/?bot=<id>` 正常完成（**`spawnCount` 1 → 2**）；
   - JSON 自报 `trusted`/`external`/`directAgent` 字段不授予该身份。
5. **内部 A→B→A 与 Plan 只读不回退**：
   - 同一隔离 Core 下 `alpha` Goal Run 外调被 403 拒收且 `delegate_profile` 委派 `beta` 正常完成并通过 `verifyRun`。

### 4.2 受影响回归与编译校验
- **16 套受影响回归**（`test-profile-no-external-agents`、`test-workbench-workflows`、`test-external-agent-connections`、`test-local-agent-protocols`、`test-bots`、`test-subagent-policy`、`test-security-policy`、`test-model-surface`、`test-workflow-access`、`test-profile-duty-isolation`、`test-dual-profile-handoff`、`test-delegation-constraint`、`test-goal-run-duty-delegation`、`test-profile-isolation-boundary`、`test-plan-guard`、`test-plan-system`）：
  - 命令：`node --import ./scripts/runtime-deps-hook.mjs --test <16 suites>`
  - 结果：**165 / 165 通过，0 失败（16.37s）**。
- **前端类型检查**：`npx tsc --noEmit` → **通过（0 错误）**。
- **Tauri Rust 编译检查**：`cargo check --manifest-path src-tauri/Cargo.toml` → **通过（0 错误）**。

---

## 五、用户自测步骤（合法主 Agent 与独立外部 Bot）

1. **自动化复跑（不触碰真实 `~/.cortex`）**：
   ```bash
   cd /Users/zy/Desktop/cortex
   node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-profile-no-external-agents.mjs
   ```
2. **主 Agent 合法入口**：
   - **对话工具路径（桌面端与浏览器开发预览均可用）**：重启工作区 `node server/cortex-core.mjs` 后，在主 Agent（`default`）设置中授权目标外部 Agent，在主 Agent 对话中发起外调任务（走服务端回合 `CORTEX_CAPABILITY_TOKEN` 租约）。
   - **工作台面板路径（`ExternalAgentsPanel`）**：需使用包含本次 `get_workbench_agent_secret` 命令的 Tauri 桌面端（`pnpm tauri dev` 或后续重打包的 `.app`），在主 Agent 工作台选择已授权的外部 Agent 发起 `start`/`followup`；在浏览器预览下该面板仅查看状态，不再通过固定头放行启动。
3. **独立外部 Bot 合法入口**：
   - 在 Bots 管理中创建 `source.kind = 'external'` 的独立外部 Bot，绑定项目目录并在主 Agent 设置中授权对应连接，在 Bot 私聊中正常发起项目任务或只读对话。

---

## 六、未覆盖边界与下一项独立任务（诚实声明）

- **本轮未宣称全局 OS 级隔离或封堵全部外部调用通道**：
  1. 本轮仅修复 `/api/workbench/agents` 管理 HTTP 入口链；`/api/bots`、`/api/bot-rooms` 的本地 HTTP 来源校验及“命名 Profile 名下外部 Bot 的产品归属语义”（`CHAIN-CURRENT-DEEPSEEK.md` H-2 缺口 2）不在本轮修改范围内。
  2. 同 OS 用户权限下的外部进程若不经 Pi 安全扩展、直接绕过应用层读取 `~/.cortex/runtime/workbench-ui.token`，属于非 OS 沙箱边界（需进程/用户级沙箱而非应用层修复）。
  3. **下一项独立任务**（按 `CHAIN-CURRENT-DEEPSEEK.md` 与本轮分工另记）：将 `CORTEX_HANDOFF_CHILD=1` 的内部交接子进程纳入外部 Agent 硬边界，封堵 `A → default` 交接后的直接 Shell/MCP 外调（以及未覆盖的 `npm exec`/`pnpm dlx`/`xargs` 等包装器与项目 `.pi/mcp.json`）。
