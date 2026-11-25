# Cortex 重复实现、职责冲突与缺口报告（CORTEX_DUPLICATION_AND_GAPS）

- **审计基线**：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（2026-11-24）
- **核验原则**：每条“重复实现”均给出至少两条真实源码路径及其重叠职责。

---

## 1. 确认存在的重复实现（带双路径代码证据）

### 重复 #1：四套并行的“任务/派工/编排”系统（最突出的架构碎片化）
1. **路径 A（Plan/Goal 运行引擎）**：`server/run-store.mjs` + `server/run-executor.mjs` + `server/run-verifier.mjs`（持久化在 `~/.cortex/runs.json`）。职责：持久目标/计划拆解、任务依赖调度、验收与自修正。
2. **路径 B（Kanban 看板工单引擎）**：`server/kanban-store.mjs`（109KB SQLite `kanban.db`）+ `server/kanban-dispatcher.mjs` + `server/kanban-goal-coordinator.mjs` + `server/extensions/cortex-kanban.js`。职责：卡片（Ticket）状态机、租约领取（Assignment）、心跳、Worker 派工、Review 验收与 Goal 协同。
3. **路径 C（分阶段工作流与房间任务）**：`server/staged-workflow.mjs`（62KB）+ `server/room-staged-workflows.mjs`（38KB）+ `server/room-tasks.mjs`。职责：多阶段 DAG/顺序工作流校验、跨 Profile 任务派发与群聊房间任务管理。
4. **路径 D（Subagent 持久任务与跨 Profile 交接）**：`server/subagent-store.mjs` + `server/extensions/cortex-subagent.js`（96KB）+ `server/profile-handoff.mjs`。职责：并行子任务状态追踪、lineage 绑定与跨 Profile 工件移交。

- **影响**：四套体系各有自己的任务 ID、状态机、存储介质（SQLite vs 多份 JSON）与前端 UI（`RunPanel` / `KanbanBoardModal` / `Supervision` / `Room`），虽然 T006 引入了 `trace-context.mjs` 做 `traceId` 串联、且 `kanban-goal-coordinator.mjs` 做了部分桥接，但**尚未收敛为统一的任务契约视图**，开发维护成本极高。

### 重复 #2：`learn.mjs` 与 `skill-curator.mjs` 存在同名函数与部分职责重叠
- **路径 A**：`server/learn.mjs:187`（`export function buildLearnPrompt(userRequest, ...)`、`validateSkillDraft`）
- **路径 B**：`server/skill-curator.mjs:45`（`export function buildLearnPrompt(topic, ...)`、`extractSkillDraftFromResponse`、`createSkillCuratorStore`）
- **影响**：两者均负责 `/learn` 提示词构造与技能草案校验，易导致调用方引用分叉。

### 重复 #3：`dsh-purge/` 与 `server/purge/` 完整内置资产双份存放 + 根目录下废弃 `data.db`
- **路径 A**：根目录 `dsh-purge/`
- **路径 B**：`server/purge/`（被 `server/cortex-core.mjs:745,833-984` 实际读取作为内置提示词/技能源）
- **残留资产**：根目录 `data.db`（40KB，经全仓 `grep` 核实，当前 `server/*.mjs` 中**没有任何文件读取或写入根目录 `data.db`**，实际 SQLite 数据库是 `kanban-store.mjs` 与 `session-search.mjs` 写入在 `~/.cortex/` 下的文件）。

### 重复 #4：上下文压缩存在“控制面控制器”与“嵌入式 Pi 引擎内压缩”两层，且存在离线 Bundle 漂移
- **路径 A**：`server/context-compaction-controller.mjs`（控制面 4 档水位、缓存过期微压缩、断路器、reactive compact、post-compact 恢复）
- **路径 B**：`runtime/packages/coding-agent/src/core/compaction/`（Pi 内核 `compaction.ts` 与 `cortex` 压缩引擎源码）+ 未重新打包的 `runtime/packages/coding-agent/dist/bundle/rpc-entry.js`
- **影响**：虽然设计上是“外层门控 + 内层摘要”的协作分层，但离线未重打 `rpc-entry.js` 导致源码与运行时产物存在版本漂移风险。

### 重复 #5：`cortex-core.mjs` 单体巨石同时承担路由、进程管理、Prompt 模板、调度与业务编排
- **证据**：`server/cortex-core.mjs` 单文件高达 **533 KB（约 13,500 行）**，内部既有 `APPROVAL_EXT_SOURCE` 字符串拼接扩展代码，又有 80+ HTTP 路由、WebSocket 服务、Plan/Goal 触发逻辑、Bot/Profile/Kanban/MCP 协调和定时 `setInterval`。

---

## 2. 职责冲突与概念混淆

1. **内部 Profile Bot 与 Profile 的记忆/身份耦合（待定决策 Q01/Q02）**：
   - 证据：`server/bots.mjs` 中 `kind: 'profile'` 的 Bot 直接复用目标 Profile 的 `memoryDir` 与 `agentDir`。
   - 冲突：用户对 Bot 的定位是“长期数字员工”，而对 Profile 的定位是“专业工作区 Agent”。当前共享记忆虽减少了配置冗余，但若同一 Profile 同时作为专业工作台与群聊 Bot 使用，私聊/群聊沉淀的记忆会直接污染专业 Profile 的 `MEMORY.md`，反之亦然。
2. **Main Agent 直接外调 ACP vs 外部 Agent 作为独立 Bot（待定决策 Q03）**：
   - 证据：`server/external-agents.mjs` 同时服务于 Main/Profile 外包委派与 `kind: 'external'` 的独立 Bot。
   - 冲突：底层复用同一适配器本身是优点，但产品心智上用户容易混淆“我是在跟 Claude Bot 聊天”还是“主 Agent 把任务外包给了 Claude 执行器”。
3. **`runs.json` 全局单文件 vs Profile 物理目录隔离**：
   - 证据：`server/cortex-core.mjs:3363` `const runStore = createRunStore(CORTEX_DIR)`，而 `kanban.db` 却按 `ctx.stateDir` 物理隔离（第 1674 行）。
   - 风险：一旦未来某个新增路由遗漏 `runProfileIdOf(run) === profile.id` 校验，就会发生跨 Profile 运行数据泄露。

---

## 3. 关键缺失能力与潜在风险

| 编号 | 缺口 / 风险 | 严重度 | 现状定性 | 说明 |
| --- | --- | --- | --- | --- |
| G1 | **统一任务抽象层缺失（四套任务系统割裂）** | 高 | 部分实现 | Kanban、Run、StagedWorkflow、Subagent 各自为政，缺乏统一只读任务模型与生命周期协调。 |
| G2 | **Bot 真正“持续值守”与休眠自动补跑闭环未自动接通** | 高 | 部分实现 | `createCatchupSchedulerStore` 仅暴露了 `/api/bots/catchup/*` 手动 API，未在 `cortex-core.mjs` 启动/定时心跳中自动扫描并派发逾期任务；外部事件触发器（Webhook/文件变更/IM）未发现。 |
| G3 | **Profile 专业边界停留在提示词与外调白名单，缺硬性越界流转闭环** | 中高 | 部分实现 | 无法自动识别“调研 Profile 收到选品需求”并触发受控跨 Profile 移交（需用户手工操作）。 |
| G4 | **跨 Profile 共享项目记忆缺失** | 中 | 未发现 | 仅有单 Profile `MEMORY.md` 与一次性 `profile-handoff.mjs` 交接包，缺少多 Profile 协同同一项目时共享、分权读写的项目知识层。 |
| G5 | **学习闭环缺少“效果验证与自动回退”** | 中 | 部分实现 | `/learn` + `skill-curator.mjs` + `background-review.mjs` + `autoDream` 可沉淀记忆与技能草案并统计使用次数，但缺少执行后量化效果评估与劣质技能自动停用/回退机制。 |
| G6 | **`runtime` TS 源码与 `dist/bundle/rpc-entry.js` 离线漂移** | 中高 | 已验证存在 | `runtime/packages/coding-agent/src/` 修改未同步打包至 `rpc-entry.js`，打包验证依赖外部 rolldown 原生绑定。 |
| G7 | **全局统一操作审计日志缺失** | 中低 | 部分实现 | 安全拦截、工具执行、Bot 准入、Handoff 审计分散在各自模块，无统一可查询审计表。 |
