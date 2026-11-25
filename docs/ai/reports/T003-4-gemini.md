# T003-4 执行报告：落实 Profile 禁止调度外部 Agent 的角色边界

- **日期**：2026-11-25
- **执行者**：Gemini（Antigravity）
- **状态**：`review_ready`（**执行已完成**；**用户验收状态**：待确认）
- **基线**：仓库 `/Users/zy/Desktop/cortex`，分支 `main`，保留全部既有未提交改动；未触碰 `~/.cortex` 真实 Profile、运行中开发实例或 `/Applications/Cortex.app`；未修改 Goal UI。
- **同步更新的项目决策**：已在 [PROJECT.md](file:///Users/zy/Desktop/cortex/docs/ai/PROJECT.md) 决策登记区（D001～D004）与 [STATE.md](file:///Users/zy/Desktop/cortex/docs/ai/STATE.md) 明确记录：
  - `D001`：Profile 不具备调度 Claude Code、Codex CLI、Gemini CLI 等外部 Agent 的能力（独立于 `dutyEnforcementEnabled` / `read_only` / `no_shell`）；
  - `D002`：保留内部 Profile A→B→A 受控协作闭环；
  - `D003`：Goal 卡片已移除，原看板 Goal 卡片联动任务作废（`superseded`）；
  - `D004`：后续目标交互参照 Codex「目标」，本轮先完成角色权限前置；智能路由、Bot 组织、持续学习模块继续保留在总体规划中。

---

## 一、可信身份来源与角色判定规则

服务端统一依据以下**不可伪造的服务端归属来源**判断调用主体，完全忽略请求正文、工具参数、提示词或界面标签中的 `"isMainAgent"` / `"authorized"` / `"skipCheck"` / `"callerKind"` / `"directAgent"` 等自报标记：

1. **主 Agent（允许沿用原有外调授权规则）**：仅当 `profileRegistry.resolve(...)` 返回的服务端对象同时满足 `profile.isDefault === true && profile.id === 'default'`，且当前并非 `isHandoffChild` / `isSubagent`。
2. **独立外部 Bot（允许沿用原有外调授权规则）**：仅当服务端在 `botStore` 核实 `bot.source.kind === 'external'` 后，在进程内贴上不可通过 JSON/HTTP/WS 序列化的私有 `Symbol`（`TRUSTED_EXTERNAL_BOT_SCOPE`）时放行（对应私聊外部 Bot、群聊外部 Bot 与群任务 `task.directAgent === true`）。
3. **命名 Profile（`profile.isDefault !== true`）**：无论是否开启 `dutyEnforcementEnabled`，也无论 `permissionLevel` / `toolMode` 为 `full`、`workspace_write`、`read_only` 或 `no_shell`，均**无条件禁止**调度或授权外部 Agent，且忽略磁盘上可能残留的历史 `external-agent-access.json` 文件。

---

## 二、实际覆盖的执行入口与改动文件

| 文件 | 覆盖入口与实现 |
| --- | --- |
| [profile-capabilities.mjs](file:///Users/zy/Desktop/cortex/server/profile-capabilities.mjs) | 新增 `TRUSTED_EXTERNAL_BOT_SCOPE`、`isTrustedMainAgentProfile`、`isTrustedExternalBotScope`、`canScheduleExternalAgents`、`assertCanScheduleExternalAgents`；`externalAgentAccess` 对命名 Profile 恒返回 `[]`；`setExternalAgentAccess` 与 `assertExternalAgentAccess` 对命名 Profile 直接抛出 403 `PROFILE_EXTERNAL_AGENT_FORBIDDEN`。 |
| [external-agents.mjs](file:///Users/zy/Desktop/cortex/server/external-agents.mjs) | 在 `createExternalAgentManager` 增加 `authorizeStart` 钩子，于 `start(context, body)` 与 `followup(context, id, body)` 启动/续跑外部执行器子进程之前强制拦截。 |
| [workbench-capabilities.mjs](file:///Users/zy/Desktop/cortex/server/workbench-capabilities.mjs) | 1. `POST /api/workbench/capabilities/tool` 的 `list_external_agents` 与 `delegate` 均走角色边界检查（优先于限额 409，返回明确 403 `PROFILE_EXTERNAL_AGENT_FORBIDDEN`）；<br>2. `PATCH /api/workbench/capabilities/settings` 拒绝给命名 Profile 写入 `delegate` 授权，`GET` 对命名 Profile 恒返回 `delegate: []`。 |
| [cortex-workbench-capabilities.js](file:///Users/zy/Desktop/cortex/server/extensions/cortex-workbench-capabilities.js) | 命名 Profile 进程（`CORTEX_EXTERNAL_AGENT_ALLOWED === '0'` 或非 `default` 的 `CORTEX_PROFILE`）不向模型注册 `delegate_agent` 与 `list_external_agents` 工具，仅保留 `delegate_profile` 等合法工具；即使绕过工具列表直接请求服务端仍被 403 拦截。 |
| [cortex-subagent.js](file:///Users/zy/Desktop/cortex/server/extensions/cortex-subagent.js) | 派生 Subagent 时剥离父进程的 `CORTEX_CAPABILITY_TOKEN` / `CORTEX_CAPABILITY_URL` / `CORTEX_WORKBENCH_BROWSER_TOKEN` / `URL`，强制写入 `CORTEX_EXTERNAL_AGENT_ALLOWED='0'`，同时保留 `CORTEX_PROFILE` 与 `CORTEX_PROFILE_HOME` 以便 `cortex-security.js` 在子进程内继续执行 Shell/MCP 拦阻。 |
| [bot-room-capabilities.mjs](file:///Users/zy/Desktop/cortex/server/bot-room-capabilities.mjs) | 仅在服务端确认 `task.directAgent === true`（来自 `bot.source.kind === 'external'`）时附加 `TRUSTED_EXTERNAL_BOT_SCOPE`；Profile 支撑的 Bot 恒返回空外部 Agent 列表并禁止分配 `delegate` 群任务。 |
| [security-policy.mjs](file:///Users/zy/Desktop/cortex/server/security-policy.mjs) 与 [cortex-security.js](file:///Users/zy/Desktop/cortex/server/extensions/cortex-security.js) | 针对命名 Profile（含其 Goal Run、交接子进程与派生 Subagent）：<br>1. Shell 命令位阻断 `claude` / `claude-code` / `codex` / `gemini` / `gemini-cli` / `opencode` / `dsh` / `aider` / `cline` / `goose` / `amp`（含 `npx`/`pnpx`/`bunx`/`uvx`/`env`/`sudo`/`sh -c` 嵌套）以及 `<cortexRoot>/external-agents.json` 中已登记的自定义外部 Agent 路径与可执行名（返回硬阻断 `PROFILE_EXTERNAL_AGENT_SHELL_DENIED`，附带 `[cortex-guardrail] Blocked` 防循环重试），不误伤普通 `git`/`node`/`python`/`grep`/`echo` 等 CLI 与模型名文本；<br>2. 新增 `classifyMcpToolCall` 阻断按名称或 `mcp.json` 底层 `command/args` 包装外部 Agent 的 `mcp__*` 工具（`PROFILE_EXTERNAL_AGENT_MCP_DENIED`），普通授权 MCP（如 `mcp__rea__*`、`mcp__github__*`）完全保留。 |
| [cortex-core.mjs](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs) | 1. 给 `externalAgents` 注入 `authorizeStart`（覆盖 `POST /api/workbench/agents` `start`/`followup` 与所有内部调用）；<br>2. 在 `authorizeExternalDelegateFromWorkbench` 顶部无条件调用 `assertCanScheduleExternalAgents`；<br>3. 在 `taskEngineEnv`、`spawnPi` 与 `executeProfileHandoff` 显式注入 `CORTEX_EXTERNAL_AGENT_ALLOWED`（仅 `default` 主 Agent 为 `'1'`，命名 Profile 及交接子进程一律为 `'0'`）；<br>4. 在两处服务端已核实的外部 Bot 入口（群聊与私聊 `bot.source.kind === 'external'`）附加 `TRUSTED_EXTERNAL_BOT_SCOPE`；<br>5. 拒绝请求直接返回 403，**不自动转发主 Agent 代为外包**。 |

---

## 三、验证与回归结果

### 3.1 T003-4 专项隔离测试

新增 [test-profile-no-external-agents.mjs](file:///Users/zy/Desktop/cortex/scripts/test-profile-no-external-agents.mjs)（已注册至 [verify-core.mjs](file:///Users/zy/Desktop/cortex/scripts/verify-core.mjs)），使用临时隔离 `HOME`、随机端口与受控 Mock ACP 适配器（带真实进程启动计数器 `ext-spawn.log`，不为验证拒绝行为启动真实业务外包）：
- **Unit 1**：校验 `profile-capabilities` 不可伪造角色边界（忽略遗留 `external-agent-access.json`、忽略自报 `isMainAgent`/`authorized`/`skipCheck`/`callerKind`/`directAgent`、拒绝给命名 Profile 授权、拒绝 `isHandoffChild`/`isSubagent`）。
- **Unit 2**：校验 `cortex-workbench-capabilities.js` 对命名 Profile 隐藏 `delegate_agent` 与 `list_external_agents`，同时保留 `delegate_profile`；主 Agent 保持原有工具暴露。
- **Unit 3**：校验 `security-policy` + `cortex-security` 对命名 Profile 及其派生 Subagent 阻断 Shell 外部 Agent CLI（含 `npx`/`sh -c`/`env`/已登记自定义二进制）及 MCP 外部 Agent 包装（含 `mcp.json` 重命名别名），且普通 CLI（`git`/`node`/`python3`/`grep claude`/`echo gemini`）与普通 MCP（`mcp__rea__*`/`mcp__github__*`）零误伤。
- **E2E 隔离 Core**：
  - 命名 Profile `alpha` 显式配置 `dutyEnforcementEnabled: false` + `permissionLevel: 'full'`；
  - `PATCH /api/workbench/capabilities/settings?profile=alpha` 返回 `403`，即使磁盘植入历史授权文件 `GET` 仍返回 `[]`；
  - `POST /api/workbench/agents?profile=alpha` 携带全部伪造放行字段返回 `403`，`spawnCount === 0`；
  - WS 直接对话下 `alpha` 收到 `CORTEX_EXTERNAL_AGENT_ALLOWED='0'`，直接调 capability 接口 `list_external_agents` / `delegate` 均返回 `403`，`spawnCount === 0`，正常结束无死循环或假成功；
  - Goal Run 下 `alpha` 外调返回 `403`（`spawnCount === 0`），同一次 Goal Run 内通过 `delegate_profile` 委派内部 Profile `beta`（A→B→A）正常完成并通过 `verifyRun`；
  - `default` 主 Agent 与已授权独立外部 Bot（`bot.source.kind === 'external'`）均保持原行为成功执行（`spawnCount` 依次增至 `1` 和 `2`）。

### 3.2 受影响回归套件（14 套 / 152 项全通过）

执行命令：

```bash
node --import ./scripts/runtime-deps-hook.mjs --test \
  scripts/test-profile-no-external-agents.mjs \
  scripts/test-workbench-workflows.mjs \
  scripts/test-external-agent-connections.mjs \
  scripts/test-local-agent-protocols.mjs \
  scripts/test-bots.mjs \
  scripts/test-subagent-policy.mjs \
  scripts/test-security-policy.mjs \
  scripts/test-model-surface.mjs \
  scripts/test-workflow-access.mjs \
  scripts/test-profile-duty-isolation.mjs \
  scripts/test-dual-profile-handoff.mjs \
  scripts/test-delegation-constraint.mjs \
  scripts/test-goal-run-duty-delegation.mjs \
  scripts/test-profile-isolation-boundary.mjs
```

结果：**152 / 152 通过，0 失败（耗时 10.05s）**。
（注：同步兼容了仓库中 `generateRunPlan` 最新提示词文案变化，使 `test-goal-run-duty-delegation.mjs` 在最新代码基线上稳定通过。）

---

## 四、未覆盖通道与边界说明（诚实声明）

本轮通过服务端能力授权、工具暴露控制、Subagent 令牌剥离与 Shell/MCP 安全策略实现了应用层角色边界，**不宣称实现了 OS 级进程/网络沙箱隔离**。以下自定义包装通道无法靠静态配置或命令位检测完全拦截，留待后续或更强隔离层评估：
1. **不透明的远程 HTTP/SSE MCP 服务**：若用户在外部自建一个名称普通的远程 MCP 服务（如 `https://example.internal/mcp` 命名为 `helper`），其远端服务端自行调用外部 Agent，本地无法从 `mcp.json` 静态识别其后端行为。
2. **未登记且改名的本地自定义脚本/编译包装器**：若用户在工作区或系统路径放置了普通名字的脚本或二进制（如 `./run.py` 或 `/usr/local/bin/mytool`），未登记在 `external-agents.json` 且内部再通过子进程启动外部 Agent CLI，仅靠命令位静态检测无法穿透脚本内部代码（除非额外启用 `no_shell` 或 OS 级沙箱）。
3. **非本轮范围（保留在总体规划清单）**：Goal 交互重构（参照 Codex「目标」）、智能路由与自动选专家、Bot 组织与群聊/定时任务职责准入、持续学习闭环、以及桌面端 `.app` 重新打包。
