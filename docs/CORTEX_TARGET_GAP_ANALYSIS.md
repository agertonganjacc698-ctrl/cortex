# Cortex 现状与目标架构差距分析（CORTEX_TARGET_GAP_ANALYSIS）

- **审计基线**：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（2026-11-24）
- **原则**：优先复用现有经过 41 套 614 项测试验证的模块，绝不为了概念名词重写底层引擎。

---

## 1. 目标架构映射矩阵（Ticket → Assignment → Executor → Report → Review）

> 核心结论：**Cortex 已经具备 70%+ 的目标底座组件**，不需要从零新建数据库或任务引擎，而是需要**收敛映射与打通断点**。

| 目标能力 | 现有可复用模块（已实现/部分实现） | 当前差距 | 改造策略（复用 / 调整 / 新增） |
| --- | --- | --- | --- |
| **Main Agent 统一协调 + 自主干活** | `cortex-core.mjs` + `run-executor.mjs`（Goal/Plan）+ `cortex-subagent.js` + `staged-workflow.mjs` | 缺少清晰的“何时自干 vs 何时委派 Profile/Subagent”可控路由规则（待定 Q04）。 | **复用**原生与 Plan/Goal 能力；**调整**路由提示与用户可控委派入口。 |
| **Profile 专业分工与边界** | `profiles.mjs`、`profile-boundary.mjs`、`cortex-profile-settings.js`、`profile-handoff.mjs`、`profile-capabilities.mjs` | 缺自动越界识别与一键跨 Profile 移交 UX；`runs.json` 仍逻辑隔离。 | **复用**物理目录与 Handoff 信箱；**调整** `runs` 存储迁入 Profile 目录（或加硬断言）并增强跨 Profile 衔接流。 |
| **Subagent 临时任务执行** | `server/extensions/cortex-subagent.js`、`subagent-store.mjs`、`worktree-binding.mjs` | 已高度成熟（角色工具隔离、并发、worktree、Schema 校验）。 | **直接保留并复用**。 |
| **Bots 长期自主工作** | `bots.mjs`、`bot-rooms.mjs`、`bot-admission-guard.mjs`、`room-staged-workflows.mjs`、`room-tasks.mjs` | `catchup` 补跑未接入后台自动守护循环；Bot 与 Profile 记忆边界未明确（Q01/Q02）；缺少外部事件源触发。 | **复用**现有房间、准入与补跑存储；**调整**把 `catchup` 接入核心守护循环并澄清记忆归属。 |
| **多 Agent 并行 / 串行 / 专家团协作** | 并行：`cortex-subagent.js` (`tasks[]`)；串行/多阶段：`staged-workflow.mjs`、`room-staged-workflows.mjs`；群聊专家团：`bot-rooms.mjs` (`planRound`) | 三种协作分散在 Subagent、StagedWorkflow、BotRoom 三个入口，缺少统一编排视角与从 Main Agent 一键拉起专家团的顺畅链路。 | **复用**三套执行机制；**调整**通过统一 `traceId` 与上层任务视图打通。 |
| **Ticket（持久工单）** | `kanban-store.mjs`（SQLite 卡片，含标题、描述、范围、验收、状态）+ `run-store.mjs`（Goal/Plan 合同与版本） | Kanban 与 Run 双轨并存，仅通过 `kanban-goal-coordinator.mjs` 弱联动。 | **复用** `kanban-store.mjs` 作为 Ticket 主存储，通过 `kanban-goal-coordinator.mjs` 统一绑定 `runId` / `traceId`，**不新建第二套 Ticket 表**。 |
| **Assignment（派工与租约）** | `kanban-store.mjs`（`ownerToken` 租约、心跳、尝试次数）+ `run-executor.mjs`（`actionId`、互斥锁、优先级）+ `room-tasks.mjs` | 缺统一 Assignment 投影结构（Kanban lease 与 Run action 各自表达）。 | **复用**现有 lease 与 `actionId` 机制；在聚合层提供统一映射视图。 |
| **Executor（统一执行接口）** | Pi RPC（`runTaskOnEngine` / `runProfileSessionPrompt`）+ 外部 CLI/ACP（`external-agents.mjs`） | 已有清晰双通道，只需统一返回结构（结果、证据、变更文件、错误码）。 | **保留并复用**，统一结果信封。 |
| **Report（结构化回报）** | `run-executor.mjs:buildCompletionReport` + `turn-file-evidence.mjs` + `profile-handoff.mjs` | Subagent/RoomTask/Kanban 尚未统一复用 `buildCompletionReport` 契约。 | **复用** `buildCompletionReport` 扩展为通用回报契约。 |
| **Review（独立验收与返工）** | `run-verifier.mjs`（确定性文件/命令/JSON 验收）+ `readonly-reviewer.mjs`（只读审阅器）+ `kanban_request_review` + `run-executor.mjs`（自修正返工循环） | 已有强底座；Kanban 卡片与 Subagent 产出尚未默认经过 `readonly-reviewer.mjs` / `run-verifier.mjs` 自动验收。 | **复用** `run-verifier.mjs` 与 `readonly-reviewer.mjs`，将其接入 Kanban 与 Handoff 验收出口。 |
| **受控 Looping** | `run-executor.mjs`（预算/重试/无进展/重复签名熔断）+ `tool-guardrails.mjs` + `turn-loop-guards.mjs` | 单 Goal/单回合 Looping 已很扎实；跨 Bot 长期事件 Looping（定时/唤醒自动补跑）仍需接通。 | **复用**现有护栏；**补充** Bot 守护调度闭环。 |
| **Self-Evolution（受控自我学习）** | `background-review.mjs` + `learn.mjs` + `skill-curator.mjs` + `memory-autodream.mjs` | 缺“技能/经验生效后的回归验证与自动回退”闭环；`learn.mjs` 与 `skill-curator.mjs` 存在重复函数。 | **合并** `learn.mjs` 与 `skill-curator.mjs` 重复逻辑；**新增**技能效果验证与一键回退。 |

---

## 2. 模块保留、复用、调整与淘汰建议表

| 处理动作 | 具体模块 / 文件 | 理由 |
| --- | --- | --- |
| **直接保留复用** | `server/profiles.mjs`、`server/security-policy.mjs`、`server/tool-guardrails.mjs`、`server/run-verifier.mjs`、`server/run-executor.mjs`、`server/external-agent-protocols.mjs`、`server/extensions/cortex-subagent.js`、`server/context-compaction-controller.mjs`、`server/file-checkpoints.mjs` | 设计清晰、有完整自动化测试覆盖（614 项核心测试），属于 Cortex 核心资产。 |
| **保留并增量调整** | `server/cortex-core.mjs`（按领域拆分子路由模块，消除 533KB 单体风险）、`server/run-store.mjs`（评估按 Profile 物理分目录存储 `runs.json`）、`server/kanban-goal-coordinator.mjs`（强化 Ticket↔Run↔Workflow 统一视图）、`server/bot-admission-guard.mjs`（将 `catchup` 接入核心自动守护调度）、`server/memory-store.mjs`（补充可选共享项目记忆层） | 底座已成，只需消除耦合、接通自动化断点与收敛模型。 |
| **合并去重** | `server/learn.mjs` 与 `server/skill-curator.mjs`（统一 `buildLearnPrompt` 与校验逻辑）；`dsh-purge/` 与 `server/purge/`（确认唯一真相源，清理冗余副本） | 消除同名导出分叉与双份资产维护风险。 |
| **确认后清理/淘汰** | 根目录未使用残留文件 `data.db`（40KB，需用户确认无外部工具依赖后移除） | 经源码全局检索未被任何服务端模块引用。 |
| **待环境同步** | `runtime/packages/coding-agent/dist/bundle/rpc-entry.js` | 需在具备原生依赖的构建环境重新编译，消除与 `src/` 的代码漂移。 |
