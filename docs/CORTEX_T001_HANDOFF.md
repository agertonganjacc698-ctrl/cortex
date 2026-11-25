# Cortex T001 审计交接报告（CORTEX_T001_HANDOFF）

- **任务编号**：T001（Cortex 全项目架构现状排查）
- **执行者**：Gemini（Antigravity）
- **完成时间**：2026-11-24（Asia/Shanghai）
- **当前状态**：`review_ready`（业务代码零修改，等待用户与项目负责人审阅后决定是否启动 T002）
- **代码基线**：分支 `main`，Git HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（保留工作区全部既有未提交改动）

---

## 1. 本轮完成内容

在严格遵守**业务代码只读**约束下，完成了对 Cortex 全仓库（`server/`、`runtime/`、`src/`、`src-tauri/`、`docs/`、`scripts/`）六大维度的代码级核验，并交付以下五份文档：

1. [CORTEX_CURRENT_ARCHITECTURE.md](CORTEX_CURRENT_ARCHITECTURE.md) — 真实架构图、Pi/Hermes/Claude Code 融合真相、Main/Plan/Goal/Bot/外部 Agent 调用链。
2. [CORTEX_MODULE_AUDIT.md](CORTEX_MODULE_AUDIT.md) — Main Agent、Profile（逻辑 vs 物理隔离）、Bots、Memory/Skills/Workspace/ACP/CLI/MCP 逐项证据审计。
3. [CORTEX_DUPLICATION_AND_GAPS.md](CORTEX_DUPLICATION_AND_GAPS.md) — 四套任务系统重复、同名导出冲突、资产双份、单体巨石与 7 大能力缺口。
4. [CORTEX_TARGET_GAP_ANALYSIS.md](CORTEX_TARGET_GAP_ANALYSIS.md) — 目标架构映射（Ticket → Assignment → Executor → Report → Review）与模块去留策略。
5. [CORTEX_T001_HANDOFF.md](CORTEX_T001_HANDOFF.md) — 本交接单、未验证事项与唯一推荐的 T002 方案。

---

## 2. 关键代码证据索引

- **控制面入口与执行引擎**：`server/cortex-core.mjs:166`（`ENGINE_ENTRY` → `runtime/packages/coding-agent/dist/bundle/rpc-entry.js`）、`:3001`（Bot 长会话 spawn）、`:3120,3182`（`runTaskOnEngine`）、`:10908,11680`（WS 主对话 spawn）、`:4250`（定时任务轮询）。
- **Pi / Hermes / Claude Code 融合**：`runtime/packages/coding-agent/package.json`（`@earendil-works/pi-coding-agent` v1.5.2）；`server/memory-store.mjs`、`server/session-search.mjs`、`server/tool-guardrails.mjs`、`server/security-policy.mjs`（Hermes 模式重写）；`server/external-agent-protocols.mjs:404,790`（Codex / Claude Code CLI 直连 + ACP）；`server/context-compaction-controller.mjs`、`server/memory-autodream.mjs`、`server/turn-loop-guards.mjs`（Claude Code 模式移植）。
- **Profile 与隔离**：`server/profiles.mjs:276-307,579,746`（物理目录与文件锁）；`server/security-policy.mjs:646`（`isOtherProfilePath`）；`server/cortex-core.mjs:3363`（全局 `runs.json` 逻辑隔离）；`server/cortex-core.mjs:1674`（按 Profile 物理隔离 `kanban.db`）；`server/profile-handoff.mjs:86`、`server/profile-capabilities.mjs:332`。
- **Bots 与群聊**：`server/bots.mjs:433,458-474,609`（Profile Bot 与 External Bot）；`server/bot-rooms.mjs:453,506,779`；`server/bot-admission-guard.mjs:122,262,340`；`server/cortex-core.mjs:5997-6050`（`/api/bots/catchup/*`）。
- **任务与协作四套并行实现**：`server/run-store.mjs` + `run-executor.mjs` + `run-verifier.mjs`；`server/kanban-store.mjs` + `kanban-dispatcher.mjs` + `kanban-goal-coordinator.mjs`；`server/staged-workflow.mjs` + `room-staged-workflows.mjs` + `room-tasks.mjs`；`server/subagent-store.mjs` + `extensions/cortex-subagent.js`。

---

## 3. 未验证事项与待业务拍板问题

### 本轮未验证事项（只读与环境限制）
1. **真实商业 LLM 与本地外部 CLI（`claude` / `codex` / `dsh`）端到端长跑**：本轮业务代码只读且未连接真实模型凭证或外部 CLI 进程，外调路径为静态代码调用链 + 已有 mock 协议测试覆盖。
2. **Tauri 2 桌面打包与跨重启真机行为**：未启动桌面端真机进程，未实测 macOS 休眠唤醒后的 WebSocket 重连与后台任务行为。
3. **`runtime/packages/coding-agent/dist/bundle/rpc-entry.js` 重新编译产物**：离线环境缺少 rolldown 原生绑定，未执行 runtime 重打包。

### 需项目负责人拍板的架构待定问题（对应 `docs/ai/PROJECT.md`）
- **Q01 / Q02（Bot 与 Profile 记忆关系）**：内部 Profile Bot 继续与对应 Profile 共享 `MEMORY.md`，还是拆分为独立 Bot 记忆 + 只读引用 Profile 知识？
- **Q03（外部 Agent 双入口心智）**：保留“主 Agent 外包委派 + 外部独立 Bot”双入口，还是在 UI 上收敛定位？
- **Q04（主 Agent 自动委派门槛）**：哪些复杂任务由主 Agent 默认委派 Profile/Subagent，哪些由用户显式触发？

---

## 4. 唯一推荐的下一任务：T002

### 推荐任务：**T002 — 建立统一任务追踪与协调契约层（收敛 Kanban / Run / StagedWorkflow / Subagent 的 Ticket → Assignment → Executor → Report → Review 主链路）**

- **为什么必须最先做它**：
  1. 当前仓库最大结构性痛点不是缺功能，而是 **Run、Kanban、StagedWorkflow、Subagent 四套任务系统割裂**，且全链路入口压在 533KB 的 `cortex-core.mjs` 中；如果不先在顶部建立统一的只读/协调任务契约（复用 `traceId`、`kanban-goal-coordinator.mjs` 与 `buildCompletionReport`），后续无论是做 Bot 持续值守、专家团协作、跨 Profile 移交还是自我学习闭环，都会在四套任务体系上各写一遍，越改越重。
  2. 该改造是**增量收敛型**，不需要推倒任何现有存储或破坏现有 UI，风险最低、对后续所有 T003+ 改造的杠杆收益最大。
- **具体修改范围**：
  1. 新增轻量领域聚合模块 `server/task-coordinator.mjs`（不新建数据库表），将现有 `kanban-store`（Ticket）、`run-store`/`run-executor`（Goal/Plan Assignment & Verification）、`staged-workflow`（多阶段编排）、`subagent-store`/`profile-handoff`（子任务与交接）通过 `traceId` 投影为统一的 `Ticket → Assignment → Executor → Report → Review` 视图与事件契约。
  2. 在 `server/cortex-core.mjs` 中新增只读聚合查询接口 `GET /api/tasks/unified`（按 Profile 作用域隔离），并将 Kanban/Run/Workflow/Handoff 的完成回报统一对齐 `buildCompletionReport` 字段格式；顺带合并 `server/learn.mjs` 与 `server/skill-curator.mjs` 中重复的 `buildLearnPrompt` 导出。
  3. 新增 `scripts/test-task-coordinator.mjs` 并注册到 `scripts/verify-core.mjs`，验证一条跨 Ticket → Run → Subagent → Report → Review 的完整追踪闭环与 Profile 隔离边界。
- **可直接复用的现有代码**：
  - `server/trace-context.mjs`（已有 `traceId` 规范化与透传）
  - `server/kanban-store.mjs` & `server/kanban-goal-coordinator.mjs`（已有 Ticket 租约与 Goal 绑定）
  - `server/run-executor.mjs`（已有 `buildCompletionReport`）& `server/run-verifier.mjs` & `server/readonly-reviewer.mjs`
  - `server/profile-handoff.mjs`（已有跨 Profile 交接信箱）
- **验收标准**：
  1. 给定任一 `traceId` 或 Kanban Ticket / Goal Run，调用统一查询接口可准确聚合其关联的 `ticket`、`assignments[]`（含执行者类型 Native/Subagent/Profile/External）、`report`（统一结构化交付与证据）和 `review`（确定性验收或只读审阅结论）。
  2. 严格执行 Profile 作用域隔离（跨 Profile 查询不可越权读取）。
  3. 现有 41 套 614 项核心测试 + 新增统一协调测试 100% 通过，前端 `tsc --noEmit && vite build` 0 错误，现有 Kanban/Goal/Plan/Bot 交互零回归。
- **回滚方式**：
  - 方案为纯增量只读聚合层 + 1 个新只读 API 路由，不改变现有 SQLite schema 或 JSON 存储格式；如需回滚，仅需撤回 `server/task-coordinator.mjs`、移除 `cortex-core.mjs` 中的 1 个路由注册与测试注册，现有全部数据与流程 100% 原样保留。
