# Cortex 核心模块逐项审计报告（CORTEX_MODULE_AUDIT）

- **审计基线**：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（2026-11-24）
- **状态分级**：`已实现` / `部分实现` / `仅有设计` / `未发现` / `无法验证`

---

## 1. Main Agent 审计

| 能力项 | 状态 | 代码证据（路径 / 符号） | 实际情况说明 |
| --- | --- | --- | --- |
| 通用对话与工具循环 | **已实现** | `src/lib/cortexEngine.ts`、`server/cortex-core.mjs:10908,11680`、`runtime/packages/coding-agent/` | 完整支持流式输出、多工具连续调用、消息排队（`live-turn-queue.mjs`）、文件变更证据（`turn-file-evidence.mjs`）。 |
| 目标模式（Goal） | **已实现** | `server/run-store.mjs`、`server/run-executor.mjs`、`server/run-verifier.mjs`、`src/components/chat/GoalStatusStrip.tsx` | 具备结构化目标定义/现状分析、优先级调度、动态子任务补充、验收失败自主修复闭环、`lastCheckpoint`、`executionLog`、`completionReport`、重启恢复与贴顶极简条。 |
| 计划模式（Plan） | **已实现** | `server/run-store.mjs`（`PLAN_STATES`）、`server/cortex-core.mjs`（`APPROVAL_EXT_SOURCE`、`/revise`、`/clarify`、`/approve`）、`src/components/chat/RunPanel.tsx` | 具备 8 态独立生命周期、只读工具硬护栏（含 `CORTEX_SUBAGENT=1` 防绕过）、事实/推导/假设区分、循环依赖校验与不可变 `planHandoff` 交接。 |
| 反思机制 | **已实现** | `server/run-executor.mjs:buildReflection`、`server/background-review.mjs`、`server/readonly-reviewer.mjs` | 执行失败与验收失败会生成结构化 `reflections` 并注入重试 Prompt；普通对话回合后有 `background-review.mjs` 反思记忆写入。 |
| Subagent 临时任务委派 | **已实现** | `server/extensions/cortex-subagent.js:2632`（`subagent` 工具）、`server/subagent-store.mjs`、`server/worktree-binding.mjs` | 支持并行多子任务（`tasks[]`）、角色隔离（只读 `scout/planner/reviewer/security` 强制受限工具集无 MCP、`worker` 可写、`orchestrator` 受深度预算约束）、`output_schema` 校验与 worktree 隔离、持久状态与 `list/steer/stop/continue`。 |
| 外部 Agent 委派 | **已实现** | `server/external-agents.mjs`、`server/external-agent-protocols.mjs`、`server/profile-capabilities.mjs` | 可委派 Codex / Claude Code / ACP 外部 Agent，受 Profile 授权列表（`assertExternalAgentAccess`）与读写沙箱约束。 |
| 执行结果验收 | **已实现** | `server/run-verifier.mjs`（`verifyRun`）、`server/readonly-reviewer.mjs`、`server/diff-security-review.mjs` | Goal/Plan 支持确定性文件/内容/命令/JSON/人工验收，不允许模型自报成功替代验收；普通对话支持 Diff 安全审查。 |

---

## 2. Profile 实际架构审计（区分逻辑隔离 vs 物理/权限隔离）

| 隔离维度 | 状态 | 隔离级别 | 代码证据 | 实测细节与边界说明 |
| --- | --- | --- | --- | --- |
| 独立运行进程与锁 | **已实现** | **进程级物理隔离** | `server/profiles.mjs:579,685`（`acquireProfileLock`）、`cortex-core.mjs:11680` | 每个 Profile 独立 spawn 绑定其 `agentDir` 的 Pi RPC 子进程，并通过 `<agentDir>/engine.lock`（`O_EXCL`）防双写。 |
| Skills 隔离 | **已实现** | **物理目录隔离** | `server/profiles.mjs:283,302`（`skillsDir: <agentDir>/skills`） | 各 Profile 独立目录加载和安装技能；但内置 `purge` 技能会被种子复制到各 Profile。 |
| 文件与工作区隔离 | **部分实现** | **前端强绑 + 路径策略隔离** | `src/lib/workspaceProfileIsolation.ts`、`server/security-policy.mjs:646`（`isOtherProfilePath`） | 前端工作区按 Profile 独立记忆；后端安全扩展拦截读取**其他 Profile 内部目录**（`~/.cortex/profiles/<other>`）；但若两个 Profile 指向同一宿主业务代码目录，文件系统本身仍共享该业务目录（属预期共享代码库场景）。 |
| 数据库 / 状态存储隔离 | **部分实现** | **混合（物理 + 逻辑）** | `cortex-core.mjs:1674`（`kanban.db` 按 `ctx.stateDir` 物理隔离）、`session-search.mjs`（按 Profile 隔离）；**但 `cortex-core.mjs:3363` `runs.json`、`1314` `bots.json`、`1414` `handoffs.json` 为全局单文件** | `kanban.db` 与会话检索库物理隔离；`runs.json` 共享单文件，靠 `profileId` 字段与路由级 `resolveRunProfile` 逻辑隔离（已有 `test-run-profile-scoping.mjs` 验证防串访）。 |
| Memory 隔离 | **已实现** | **物理目录隔离** | `server/profiles.mjs:282,301`（`memoryDir: <home>/memories`）、`cortex-core.mjs:584` | 每个 Profile 拥有独立 `MEMORY.md` / `USER.md`、`autoDream` 状态与备份目录。 |
| 模型与工具/MCP 配置隔离 | **已实现** | **物理文件 + 路由隔离** | `server/profiles.mjs:285-286`（独立 `auth.json`、`models.json`）、`cortex-core.mjs` `/api/mcp` Profile 作用域、T005 改造 | 模型凭证、默认模型、MCP 配置均按 Profile 独立生效。 |
| 专业能力边界 | **部分实现** | **声明式配置 + Prompt 注入 + 外调白名单** | `server/profile-boundary.mjs`、`server/extensions/cortex-profile-settings.js`（`normalizeProfileBoundary`）、`server/profile-capabilities.mjs` | 已支持声明专业领域/禁止越权范围并注入系统提示词，外调/工作流接收有显式授权检查；但**缺少基于语义或工具集的硬性领域准入拦截器**（例如在对话中自动阻断“调研 Profile 直接做选品下单”）。 |
| 独立接收任务与跨 Profile 交接 | **部分实现** | **底层基础设施已就绪，端到端自然对话衔接偏弱** | `server/profile-handoff.mjs`（`createProfileHandoffStore`）、`server/profile-capabilities.mjs:332`（`createWorkflowProfileAccess` 接收方授权）、`server/staged-workflow.mjs`（任务级 `profileId`） | 已有跨 Profile 交接信箱与接收方授权机制（支持传递材料摘要与工件引用）；但用户在调研 Profile 对话中直接提“转去选品”时，尚无自动识别越界并一键流转的完整产品交互。 |

---

## 3. Bots 实际架构审计

| 能力项 | 状态 | 代码证据 | 实际情况说明 |
| --- | --- | --- | --- |
| 内部 Profile Bot 创建 | **已实现** | `server/bots.mjs:609,825,955`（`createBotStore`，`source: { kind: 'profile', profileId }`） | **关系明确**：内部 Bot 是**绑定引用某个已有 Profile**（而非复制配置），通过全局注册表记录 `botId → profileId` 并兼容旧 `<profile.home>/bot.json`。与绑定 Profile **共享该 Profile 的 `agentDir`、记忆、Skills 与模型配置**，但使用规范独立会话 ID `canonicalChat(botId)`。 |
| 外部 ACP/CLI Bot 注册 | **已实现** | `server/bots.mjs:464-472`（`source: { kind: 'external', agentId }`）、`server/bot-external-turns.mjs` | 绑定外部连接 ID（Codex / Claude Code / ACP），同时拥有一个存储用 Profile 保存对话转录记录；若底层连接只支持单次任务，标记 `taskOnly: true`。 |
| 独立身份、Session 与工作区 | **已实现** | `server/bots.mjs:433,546`（`canonicalChat`、`resolveBotWorkspace`）、`cortex-core.mjs:2971` | 每个 Bot 有独立 `botId`、独立持久化 `--session-id`（非 `--no-session`）和可配置的工作区路径。 |
| 群聊与 `@提及` | **已实现** | `server/bot-rooms.mjs:453,506,779`（`parseMentions`、`planRound`、`createRoomStore`） | 支持多 Bot 群聊房间、`@mention` 解析、轮次编排与输出防泄密扫描（`scanRoomTextForSecrets`）。 |
| 群内任务委派与分阶段协作 | **已实现** | `server/room-tasks.mjs`（`createRoomTaskManager`）、`server/room-staged-workflows.mjs`（`createRoomStagedWorkflows`） | 支持在房间内发派结构化任务与分阶段多成员工作流。 |
| 准入控制与噪声防刷 | **已实现** | `server/bot-admission-guard.mjs:122,262`（`evaluateBotAdmission`、`createBotAdmissionStore`） | 具备确定性噪声过滤、事件指纹去重、Sender 冷却与房间准入审计日志。 |
| 主动消息与持续后台运行 | **部分实现** | `cortex-core.mjs:4250`（全局 `setInterval` 扫 `scheduledTaskProfiles`）、`cortex-core.mjs:5997-6050`（`/api/bots/catchup/*`）、`server/bot-admission-guard.mjs:340`（`createCatchupSchedulerStore`） | 已有基于进程内 `setInterval` 的定时任务执行，以及休眠补跑队列存储与 HTTP API（`evaluateMissedRuns` / `claim` / `complete`）；**但缺少应用启动/休眠唤醒时自动触发 `catchup` 扫描与执行的后台守护循环，也缺少外部事件源（Webhook/文件监听/IM 网关）主动推送消息的完整通道**。 |

---

## 4. 基础设施专项审计（Memory / Skills / Workspace / ACP / CLI / MCP）

| 模块 | 状态 | 核心文件与关键机制 | 审计结论与风险 |
| --- | --- | --- | --- |
| **Memory（产品运行记忆）** | **已实现（Profile 内）/ 未发现（跨 Profile 共享项目记忆）** | `server/memory-store.mjs`、`server/memory-autodream.mjs`、`server/extensions/cortex-memory.js` | 每个 Profile 独立维护 `MEMORY.md` / `USER.md`，有敏感信息扫描、24h `autoDream` 整合与版本化备份；**尚无独立的“跨 Profile 共享项目记忆库”**（仅靠工作区 `PROJECT.md` 与显式 Handoff 传递）。 |
| **Skills** | **已实现** | `server/cortex-core.mjs:901`、`server/learn.mjs`、`server/skill-curator.mjs`、`server/extensions/cortex-skill-market.js` | 按 Profile `agentDir/skills/` 加载；支持 `/learn` 提炼技能草案、格式校验（`validateSkillDraft`）、待审核安装与使用计数；缺少技能上线后的效果回归评估与自动降级回退。 |
| **Workspace** | **已实现** | `server/workspace-browser.mjs`、`server/worktree-binding.mjs`、`src/lib/workspaceProfileIsolation.ts` | 支持工作区浏览、Git Worktree 隔离（供 Subagent/Kanban 并行写代码）和前端按 Profile 绑定工作区。 |
| **ACP & 外部 CLI** | **已实现** | `server/external-agents.mjs`、`server/external-agent-protocols.mjs` | 清晰分离 3 种传输协议：`codex`（Codex CLI）、`claude-code`（Claude CLI + 读写工具/沙箱门控）、`acp`（JSON-RPC 标准 ACP，如 `dsh` / `opencode`）；自动扫描本地可执行文件并校验权限。**注意**：外部 Agent 既可作为独立 Bot 聊天，也可作为外调执行器被委派，二者共用 `external-agents.mjs` 适配层但按独立会话隔离。 |
| **MCP** | **已实现** | `runtime/packages/mcp/`、`server/cortex-core.mjs` `/api/mcp` 路由、`cortex-subagent.js`（只读角色禁 MCP） | 通过嵌入式 Pi MCP 包接入，配置已按 Profile 隔离；Plan 模式与只读 Subagent 强制禁止调用 MCP 工具。 |
| **操作审计与安全策略** | **部分实现** | `server/security-policy.mjs`、`server/bot-admission-guard.mjs`（准入审计）、`server/run-executor.mjs`（`executionLog`）、`server/diff-security-review.mjs` | 命令/路径风险拦截与 Bot 准入审计已实现；但**缺乏跨 Main/Profile/Bot/外部 Agent 统一格式、可检索的全局操作审计日志流**（分散在 `runs.json`、`admission-audit.json`、`feedback.jsonl`、控制台日志中）。 |
