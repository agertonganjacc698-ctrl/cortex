# T002-1：现有四类任务记录的只读统一查询可行性与读取边界核验

- **任务编号**：T002-1（业务代码只读调研与契约验证）
- **执行者**：Gemini（Antigravity）
- **状态**：`review_ready`（本轮未修改任何业务代码，未新增 API/数据库/执行器改动）
- **核验时间**：2026-11-24（Asia/Shanghai）
- **代码基线**：分支 `main`，Git HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（工作区存在 314 项既有未提交改动，本轮只读未触碰业务代码）
- **T001 路径复核**：T001 中引用的 `kanban-store.mjs`、`kanban-goal-coordinator.mjs`、`run-store.mjs`、`run-executor.mjs`、`staged-workflow.mjs`、`subagent-store.mjs`、`profile-handoff.mjs`、`profile-scope.mjs`、`cortex-core.mjs` 路径与核心函数均仍适用。

---

## 1. 四类任务记录与明确关系核实表

> **关联原则**：下表「与其他记录的明确关联字段」仅列出源码中真实存在的外键或显式引用字段；**不**以标题相似、时间接近或仅共享 `traceId` 推定为同一任务。代码中不存在明确外键的跨类关系一律标为 `unknown`。

| 记录来源 | 实际代表的对象与职责 | 存储位置与现有读取函数 | 原始 ID / Profile 归属 / 原始状态字段 | 与其他记录的明确关联字段（仅代码实证） | 对应代码路径与函数 |
| --- | --- | --- | --- | --- | --- |
| **Kanban**（含 `tasks`、`task_links`、`task_runs`） | 看板卡片（持久待办/工单）、卡片父子拆解（`task_links`）以及同一卡片的多次执行尝试（`task_runs`）。 | SQLite：`<profile.stateDir>/kanban.db`（`default` 为 `~/.cortex/kanban.db`，命名 Profile 为 `~/.cortex/profiles/<id>/state/kanban.db`）。现有读取：`store.listTasks()` / `store.getTask()`（需经 `createKanbanStore`）。 | ID：`tasks.id`（文本）；`task_runs.id`（自增整数）。<br/>归属：由所在 `kanban.db` 物理目录决定；字段另有 `assignee`、`goal_run_profile`、`task_runs.profile`。<br/>状态：`tasks.status`（`backlog`/`ready`/`in_progress`/`review`/`blocked`/`done`/`archived` 等）、`tasks.goal_state`、`task_runs.status`、`task_runs.outcome`。 | 1. **Card → Card 父子**：`task_links(parent_id, child_id)`（外键约束）。<br/>2. **Card → Attempt**：`task_runs.task_id` 与 `tasks.current_run_id`。<br/>3. **Goal Card → Run**：`tasks.goal_run_id` + `tasks.goal_run_profile`（`goal_mode = 1` 时由 `kanban-goal-coordinator.mjs` 写入）及 `tasks.run_id` / `task_runs.run_id`。<br/>4. 与 Staged Workflow / Subagent / Handoff：`unknown`（无外键）。 | `server/kanban-store.mjs:170-262,580-646`（`SCHEMA_SQL`、`createKanbanStore`）；`server/kanban-goal-coordinator.mjs:167-230`（`createKanbanGoalCoordinator`、`assertGoalBinding`）；`server/cortex-core.mjs:1671`（`getKanban`）。 |
| **Run**（Goal / Plan 运行记录） | 一次用户发起的 Plan（只读规划与交接）或 Goal（持续多步执行、验收与自修正）运行实例；其内部 `plan.tasks[]` 为子步骤清单。 | 全局单文件 JSON：`~/.cortex/runs.json`（`CORTEX_DIR`）。现有读取：`runStore.listRuns(sessionId?)`、`runStore.getRun(id)`。 | ID：`run.id`（如 `run-...`）；内部步骤 `plan.tasks[].id`。<br/>归属：`run.profileId`（缺失时 `runProfileIdOf` 回退 `'default'`）。<br/>状态：`run.status`（`planning`/`pending_approval`/`running`/`verifying`/`paused`/`blocked`/`awaiting_review`/`completed`/`failed`/`cancelled`）；Plan 另有 `run.planState`（`DRAFT`..`HANDED_OFF`/`CANCELLED`）。 | 1. **Run → 聊天来源消息**：`run.sourceMessageId`（可选）。<br/>2. **Run ← Goal Card**：Run 本身**无** `kanbanTaskId` 字段，仅能通过同 Profile 的 Kanban 卡片 `goal_run_id === run.id` 反向确认（未命中则 `unknown`）。<br/>3. 仅含 `run.trace.traceId`（不构成外键）；与 Staged Workflow / Subagent / Handoff 关系为 `unknown`。 | `server/run-store.mjs:760-870`（`createRunRecord`、`createRunStore`、`loadRuns`、`listRuns`）；`server/cortex-core.mjs:3363,3420-3457`（`runStore`、`runProfileIdOf`、`resolveRunProfile`）。 |
| **Staged Workflow** | 面向特定工作目录与会话的多阶段确定性编排账本（`stages[]` → `tasks[]` + 不可变版本化 `artifacts[]`）。 | 每条工作流独立 JSON：`<profile.stateDir>/workbench/staged-workflows/<scopeHash>/<workflowHash>.json`（`scopeHash` 由 `profileId + sessionId + cwd` 派生）。现有读取：`service.list(scope)`。 | ID：`state.workflowId`（在单个 `scope` 内唯一，跨 `scope` 可能同名！）。<br/>归属：`state.owner.profileId`（同时绑定 `owner.sessionId`、`owner.cwd`）。<br/>状态：`state.status`（`RUNNING`/`COMPLETED`/`FAILED`/`INTERRUPTED` 等）；阶段 `stages[].status`；步骤 `tasks[].status`（`PENDING`/`RUNNING`/`REVIEWING` 等）。 | 1. **Workflow → Stage → Task**：内嵌层级结构，每步含 `attempts` 与 `inputs`/`output` 工件键。<br/>2. **跨 Profile 委托声明**：`tasks[].workerProfileId` / `tasks[].reviewerProfileId`（指向目标 Profile ID，非具体记录 ID）。<br/>3. 与 Kanban / Run / Subagent / Handoff：`unknown`（无外键）。 | `server/staged-workflow.mjs:313-320,1236-1305,1827-1872`（`scopePaths`、`initialState`、`publicMetadata`、`list`）；`server/room-staged-workflows.mjs:431`。 |
| **Subagent** | 单个会话内由 `subagent` 工具派发的隔离临时子执行者记录（含角色、工作树与输出校验）。 | 按会话分片 JSON：`<profile.stateDir>/subagents/<sessionFileKey(sessionId)>.json`（`cortex-core.mjs:2914,11583` 注入 `CORTEX_SUBAGENT_STATE_DIR = profile.stateDir`）。现有读取：`store.list(sessionId)`、`store.get(sessionId, id)`（**无跨会话 `listAll` 方法**）。 | ID：`record.id`（如 `sub_...`）。<br/>归属：由 `<profile.stateDir>/subagents/` 物理目录隔离；记录内 `profileId` 非 `normalizeRecord` 必填字段，仅在调用方传入时保留。<br/>状态：`record.status`（`queued`/`running`/`completed`/`failed`/`stopped` 等）。 | 1. **Subagent 续跑谱系**：`record.continuedFrom`、`record.continuedBy`、`record.rootId`（明确链式关系）。<br/>2. **输出修正尝试**：`record.rawAttempts[]`（单次子任务的校验重试）。<br/>3. 与 Kanban / Run / Staged Workflow / Handoff：`unknown`（仅共享 `sessionId`，无指向具体 Run/Card 的外键）。 | `server/subagent-store.mjs:72-224`（`defaultSubagentStateDir`、`createSubagentStore`、`load`、`normalizeRecord`、`list`）；`server/cortex-core.mjs:2914,11583`。 |
| **Profile Handoff** | 跨 Profile 受控任务交接信箱消息（包含简报、工件引用、验收条件、汇报与审阅结果）。 | 全局共享 JSON：`~/.cortex/handoffs/mailbox.json`（`cortex-core.mjs:1414` 传入 `stateDir: CORTEX_DIR`、`ownerProfileId: 'shared'`）。现有读取：`handoffStore.list({ profileId, status, limit })`、`get(id)`。 | ID：`item.id`（`makeHandoffId()`）。<br/>归属：**双 Profile 归属**（`item.fromProfileId` 与 `item.toProfileId`）。<br/>状态：`item.status`（`queued`/`in_progress`/`awaiting_human`/`in_review`/`needs_rework`/`completed`/`cancelled` 等）。 | 1. **自身重试计数**：`item.attemptId`、`item.attemptCount`。<br/>2. 仅含 `item.trace`（`traceId`/`parentTaskId` 自指 `id`），与 Kanban / Run / Staged Workflow / Subagent 均无明确外键 → `unknown`。 | `server/profile-handoff.mjs:86-230`（`createProfileHandoffStore`、`load`、`createHandoff`、`list`）；`server/cortex-core.mjs:1411-1427`（`getHandoffStore`）。 |

> *附注（未强行合并的辅助记录）*：`server/room-tasks.mjs`（`<profile.stateDir>/bot-room-tasks/<roomId>.json`）存储群聊单次任务，属于 Bot 房间局部任务，本表不将其强行归为上述四类之一。

### 关键关系辨析（直接回答必答问题）
1. **同一件工作是否会同时产生卡片、Run、阶段和子任务记录？**
   - **仅有一条已证实的跨类同时产生链路**：当 Kanban 卡片启用 `goal_mode = 1` 时，`kanban-goal-coordinator.mjs` 会为该卡片创建并绑定一个 `Run`（通过 `tasks.goal_run_id` + `tasks.goal_run_profile` 明确关联）。
   - 普通 Kanban 卡片、独立发起的 Goal/Plan Run、Staged Workflow、Subagent、Profile Handoff **彼此独立生成，不会自动同时产生四类记录**；即使某次 Goal 执行期间模型内部调用了 `subagent` 工具，生成的 Subagent 记录也**没有回写 `runId` 外键**，按代码证据其关联只能标为 `unknown`。
2. **哪些是父子关系、哪些是执行尝试、哪些只是交接消息？**
   - **明确父子/层级关系**：Kanban `task_links(parent_id, child_id)`；Run 内的 `plan.tasks[]`；Staged Workflow 内的 `stages[] -> tasks[]`；Subagent 的 `rootId / continuedFrom / continuedBy`。
   - **明确执行尝试（Attempts）**：Kanban 的 `task_runs` 行记录（及 `tasks.current_run_id`）；Run 步骤中的 `task.attempts` / `task.action.id`；Staged Workflow 步骤中的 `task.attempts`；Subagent 中的 `rawAttempts[]`；Handoff 中的 `attemptId` / `attemptCount`。
   - **明确交接消息**：`profile-handoff.mjs` 的 `mailbox.json` 记录本质是带状态机的**跨 Profile 交接单/消息**，不是看板卡片也不是运行引擎实例。

---

## 2. 最小只读查询契约（JSON 示例）

设计原则：
1. **无碰撞复合键**：`recordKey` 必须同时编码来源、作用域与原始 ID（对 Staged Workflow 还需纳入 `scopeHash`，因为不同 `(sessionId, cwd)` 下允许同名 `workflowId`）。
2. **不编造缺失对象**：没有 `report`、`review` 或 `assignment` 真实数据时对应字段为 `null`（绝不补造空壳对象）。
3. **执行完成 ≠ 验收通过**：`rawStatus` 原样透传；`verificationStatus` 仅在存在真实 `verification` / `review` 证据时填写，否则为 `"unverified"` 或 `"unknown"`。
4. **单源状态显式上报**：顶层 `sources` 明确区分 `"ok"`、`"not_initialized"` 与 `"error"`。

```json
{
  "schemaVersion": 1,
  "readOnly": true,
  "profileScope": "researcher",
  "generatedAt": "2026-11-24T15:05:00.000Z",
  "sources": {
    "kanban": { "status": "ok", "count": 1, "error": null },
    "runs": { "status": "ok", "count": 1, "error": null },
    "stagedWorkflows": { "status": "not_initialized", "count": 0, "error": null },
    "subagents": { "status": "ok", "count": 1, "error": null },
    "handoffs": {
      "status": "error",
      "count": 0,
      "error": { "code": "CORRUPT_JSON", "message": "Failed to parse mailbox.json" }
    }
  },
  "records": [
    {
      "recordKey": "kanban:researcher:task_abc123",
      "source": "kanban",
      "rawId": "task_abc123",
      "profileScope": "researcher",
      "profileAttribution": "physical_store",
      "title": "调研竞品定价",
      "rawStatus": "review",
      "executionOutcome": "unknown",
      "verificationStatus": "unverified",
      "updatedAt": "2026-11-24T14:58:10.000Z",
      "verifiedLinks": [
        {
          "relation": "drives_goal_run",
          "targetRecordKey": "run:researcher:run-1795499999-ab12c",
          "evidenceField": "tasks.goal_run_id"
        },
        {
          "relation": "has_attempt",
          "targetRawId": "42",
          "evidenceField": "tasks.current_run_id"
        }
      ],
      "evidenceRefs": {
        "assignment": { "assignee": "researcher", "attemptId": "42", "claimLock": null },
        "report": null,
        "review": null
      }
    },
    {
      "recordKey": "run:researcher:run-1795499999-ab12c",
      "source": "run",
      "rawId": "run-1795499999-ab12c",
      "profileScope": "researcher",
      "profileAttribution": "explicit_field",
      "title": "完成竞品价格表并核验",
      "rawStatus": "completed",
      "executionOutcome": "steps_completed",
      "verificationStatus": "passed",
      "updatedAt": "2026-11-24T14:57:50.000Z",
      "verifiedLinks": [
        {
          "relation": "driven_by_kanban_card",
          "targetRecordKey": "kanban:researcher:task_abc123",
          "evidenceField": "reverse:tasks.goal_run_id"
        }
      ],
      "evidenceRefs": {
        "assignment": { "mode": "goal", "planVersion": 2, "permissionMode": "smart" },
        "report": { "refType": "run_completion_report", "generatedAt": "2026-11-24T14:57:50.000Z" },
        "review": { "refType": "run_verification", "status": "passed", "passed": 2, "total": 2 }
      }
    },
    {
      "recordKey": "subagent:researcher:sess_01:sub_xyz",
      "source": "subagent",
      "rawId": "sub_xyz",
      "profileScope": "researcher",
      "profileAttribution": "physical_store",
      "title": "扫描价格页面",
      "rawStatus": "completed",
      "executionOutcome": "self_reported_completed",
      "verificationStatus": "unverified",
      "updatedAt": "2026-11-24T14:55:00.000Z",
      "verifiedLinks": [
        {
          "relation": "parent_task",
          "targetRecordKey": null,
          "status": "unknown",
          "evidenceField": null
        }
      ],
      "evidenceRefs": {
        "assignment": { "role": "scout", "sessionId": "sess_01", "attemptCount": 1 },
        "report": null,
        "review": null
      }
    }
  ]
}
```

---

## 3. 读取边界、Profile 作用域与副作用核验结果

### 3.1 Profile 范围来源、校验与授权边界
- **范围解析入口**：`resolveRequestProfile(profileRegistry, url, body)`（[server/profile-scope.mjs:98](file:///Users/zy/Desktop/cortex/server/profile-scope.mjs#L98)）与 `resolveRunProfile(url, body)`（[server/cortex-core.mjs:3446](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs#L3446)）。
- **已验证校验行为**：未知 ID、空字符串 ID、已被删除（tombstoned）ID 及 query/body 冲突都会被 `profileRegistry.resolve` 直接拒绝并抛 `ProfileError`，不会静默回退到 `default`。
- **关键安全认知**：Cortex 本地 HTTP Bridge（`127.0.0.1:8765`）面向单机桌面用户，当前**无多用户身份鉴权 Token**；客户端传入的 `?profile=` 仅是**作用域选择器（scope selector），本身不是授权证明**。因此在后端只能实现“单次请求严格锁定到一个已注册 `ProfileContext`，禁止跨 Profile 混读与符号链接穿越”，不能宣称已具备多租户权限认证。

### 3.2 全局 `runs.json` 与共享/无归属记录处理
1. **`runs.json`（全局单文件）**：`runStore = createRunStore(CORTEX_DIR)`（[cortex-core.mjs:3363](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs#L3363)）。读取必须过滤 `runProfileIdOf(run) === profile.id`（[cortex-core.mjs:3420](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs#L3420)）。
2. **无 `profileId` 的历史 Run 记录**：`runProfileIdOf(run)` 将缺失 `profileId` 的旧记录归入 `'default'`；统一视图应仅在 `profile.id === 'default'` 时返回并显式标注 `profileAttribution: "legacy_default"`，严禁暴露给任何命名 Profile。
3. **共享 Handoff 信箱（`~/.cortex/handoffs/mailbox.json`）**：[cortex-core.mjs:1414](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs#L1414) 以 `stateDir: CORTEX_DIR` 创建共享信箱；按当前 Profile 仅返回 `fromProfileId === profile.id || toProfileId === profile.id` 的记录，并在输出中显式标注 `direction: "outbound" | "inbound"` 与双方 Profile ID。
4. **`default` Profile 的 `stateDir` 重合注意**：[profiles.mjs:284,303](file:///Users/zy/Desktop/cortex/server/profiles.mjs#L284) 中，`default` 的 `stateDir` 是 `~/.cortex`，命名 Profile 的 `stateDir` 是 `~/.cortex/profiles/<id>/state`。遍历子目录（`subagents/`、`workbench/staged-workflows/`）时必须拒绝符号链接并限定直接归属目录。

### 3.3 读取副作用核验（**核心发现：现有 3 处“读接口”存在隐蔽写盘/派发副作用！**）

| 来源 | 现有函数 | 是否存在副作用？ | 代码证据与必须采取的只读规避方式 |
| --- | --- | --- | --- |
| **Kanban** | `getKanban(profile)`（`cortex-core.mjs:1671-1709`）与 `createKanbanStore`（`kanban-store.mjs:602-638`） | **严重副作用（建库 + DDL 迁移 + 启动 2s 轮询 + 立即 `dispatcher.tick()` 派发 Worker！）** | `createKanbanStore` 会 `mkdirSync`、`new DatabaseSync(dbPath)` 建空库、执行 `WAL` + `SCHEMA_SQL` + `ALTER TABLE`；`getKanban` 还会启动 `coordinator.start()` 与 `dispatcher.tick()`。**规避方式**：若 `kanbanByProfile.has(profile.id)` 可直接复用内存只读查询；否则先 `fs.existsSync(dbPath)`，文件不存在直接返回 `not_initialized`，存在则以 `new DatabaseSync(dbPath, { readOnly: true })` 只读查询后关闭。 |
| **Staged Workflow** | `stagedWorkflowService.list(scope)`（`staged-workflow.mjs:1827-1872`） | **存在写盘副作用（`interruptOrphan`）+ 静默吞损坏错误 + 仅限单 `(sessionId, cwd)`** | 第 1861–1863 行：发现磁盘 `status === 'RUNNING'` 且不在内存 `active` Map 时，会调用 `interruptOrphan(file, state)` **写回磁盘**；第 1855 行 `catch { continue; }` 静默跳过损坏文件。**规避方式**：只读聚合器须提供纯 `fs.readFileSync` 遍历 `<profile.stateDir>/workbench/staged-workflows/`，**绝不调用 `interruptOrphan`**，校验 `state.owner.profileId === profile.id`，损坏 JSON 上报为源错误或单条损坏计数。 |
| **Run** | `runStore.listRuns()`（`run-store.mjs:863-870`） | **无写副作用，但静默吞损坏/IO 错误** | `loadRuns()` 中 `catch { return { runs: [] }; }` 无法区分文件不存在（`ENOENT`）与 JSON 损坏/无权限。**规避方式**：新增严格读取函数（区分 `ENOENT` vs `SyntaxError`/IO 错误）供只读视图调用。 |
| **Handoff** | `handoffStore.list()`（`profile-handoff.mjs:98-111`） | **无写副作用，但静默吞损坏/IO 错误** | `load()` 中 `catch { return { ..., handoffs: [] }; }` 同理无法区分空信箱与文件损坏。**规避方式**：新增严格读取函数区分 `ENOENT` 与解析/IO 错误。 |
| **Subagent** | `subagentStore.load(sessionId)`（`subagent-store.mjs:113-133`） | **无写副作用，错误处理良好，但缺跨会话枚举** | 已能准确区分 `ENOENT`、IO 错误与 `Corrupt JSON`；需补充只读枚举 `<profile.stateDir>/subagents/*.json`（跳过非文件与符号链接）并记录单文件损坏错误。 |
| *补充：Room Tasks* | `roomTaskManager.list(owner, room)`（`room-tasks.mjs:48-56`） | **存在写盘副作用** | 会将孤儿 `running` 任务改写为 `failed` 并调用 `save()`；只读视图不应调用该函数。 |

### 3.4 区分“没有记录”与“未能读取”的规范
- 目录或持久化文件返回 `ENOENT` / `ENOTDIR` → `sources.<name> = { status: "not_initialized", count: 0, error: null }`。
- 文件存在且合法但过滤后 0 条 → `sources.<name> = { status: "ok", count: 0, error: null }`。
- JSON 损坏、SQLite 打开/查询报错、权限错误（`EACCES`）或符号链接拒绝 → `sources.<name> = { status: "error", count: 0, error: { code, message } }`，**不抛出让整页崩溃，也不伪装成 0 条记录**。

---

## 4. `CORTEX_SUBAGENT=1` 护栏问题当前状态核对

直接核对 [server/cortex-core.mjs:1790-1879](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs#L1790-L1879)、[server/extensions/cortex-subagent.js:125-186,1502-1512,2622-2635](file:///Users/zy/Desktop/cortex/server/extensions/cortex-subagent.js#L1502-L1512) 与 [server/extensions/cortex-security.js:277-355](file:///Users/zy/Desktop/cortex/server/extensions/cortex-security.js#L277-L355)：

1. **针对「根任务处于 Plan 只读模式 / 只读角色」的只读限制** → **归类：已修复**
   - 代码证据：`cortex-core.mjs:1853-1855` 中 `const planDenial = planModeDenial(event && event.toolName); if (planDenial) return planDenial;` 位于 `if (process.env.CORTEX_SUBAGENT === '1') return;` **之前**；`cortex-subagent.js:1509` 透传 `...process.env`（含 `CORTEX_PLAN_MODE_FILE`）；父层 Plan 模式下 `subagent` 工具本身也不在 `PLAN_MODE_READ_ONLY_TOOLS` 白名单中。
   - 对于只读子角色（`scout`/`planner`/`reviewer`/`security`/`security_review`），`cortex-subagent.js:125-186` 在启动子进程参数阶段通过 `--tools` 与 `--no-mcp` 物理裁剪工具集。
   - 已有自动化测试覆盖：`scripts/test-plan-goal-logic.mjs`（Scenario 1）与 `scripts/test-plan-system.mjs`（Case 5）均在 `CORTEX_SUBAGENT=1` + `full` 模式下验证写入工具被拦截。

2. **针对「非 Plan 模式下 `smart` / `ask` 交互审批」的旁路差异** → **归类：符合无交互子进程设计的差异，但存在 `smart` 模式未将 `subagent` 列为高风险的边界问题（需记录，但不阻塞只读查询视图编码）**
   - 代码证据：`cortex-core.mjs:1792` 的 `isRisky()` 仅检查旧工具名 `delegate_agent`，未包含实际注册工具名 `subagent`（`cortex-subagent.js:2633`）；而 `cortex-core.mjs:1855` 在 `CORTEX_SUBAGENT === '1'` 时直接 `return` 跳过了 `ask`/`smart` 交互审批提示（因无 UI 通道）。
   - 同时确认：[cortex-security.js:277-355](file:///Users/zy/Desktop/cortex/server/extensions/cortex-security.js#L277-L355) **不跳过 `CORTEX_SUBAGENT=1`**，其危险命令拦截、凭证路径拦截与跨 Profile 路径拦截对子进程依然生效，且在无交互通道时对 `warn` 级别 fail-closed。
   - 影响评估：与本轮“只读统一查询视图”无关，**不构成 T002-2 编码阻塞**；建议在后续权限/委派专项任务中评估是否将 `subagent`（可写角色）纳入 `isRisky()` 或要求父层审批。

---

## 5. 下一步编码（T002-2）所需的最少文件与可复用函数

| 文件 | 角色（新增 / 复用 / 最小改动） | 复用函数与具体职责 |
| --- | --- | --- |
| `server/unified-task-view.mjs`（新增） | 核心只读聚合模块 | 纯只读读取 5 源（Kanban 只读 SQLite、Runs 严格 JSON、Staged Workflows 纯读遍历、Subagents 目录遍历、Handoffs 严格 JSON），输出本文第 2 节契约；不写盘、不建库、不启定时器。 |
| `server/profile-scope.mjs` | 直接复用（零改动） | `resolveRequestProfile`、`isSymbolicLink`（Profile 校验与符号链接防护）。 |
| `server/cortex-core.mjs` | 最小改动（仅挂载 1 个只读 GET 路由） | 复用 `requestProfile(url)`、`sendScopedError`、`runProfileIdOf`、`kanbanByProfile`（仅 `.get()` 绝不调 `getKanban()`）挂载 `GET /api/tasks/unified`。 |
| `scripts/test-unified-task-view.mjs`（新增）+ `scripts/verify-core.mjs` | 专项验收测试 | 覆盖下方第 6 节全部验收场景。 |

---

## 6. 针对性验收场景（供 T002-2 实施后验证）

1. **零副作用验证**：对从未启用 Kanban 或 Staged Workflow 的全新命名 Profile 执行统一只读查询后，磁盘上**不得出现**新创建的 `kanban.db` / `-wal` 文件，不得启动任何 `coordinator`/`dispatcher` 定时器，也不得将磁盘上遗留的 `RUNNING` Staged Workflow 改写为 `INTERRUPTED`。
2. **明确外键 vs 未知关系**：存在 `goal_mode = 1` 且 `goal_run_id` 匹配的 Kanban 卡片与 Run 时，输出双向已确认链接；对仅同标题、同时间或仅同 `traceId` 但无外键的 Subagent/Handoff/Workflow，链接必须标为 `unknown` 而非强行合并。
3. **Profile 严格隔离**：查询命名 Profile `work` 时，不得返回 `default`（含无 `profileId` 的旧 Run）或其他 Profile 的 Kanban/Run/Workflow/Subagent，且 Handoff 仅返回 `fromProfileId === 'work' || toProfileId === 'work'`。
4. **单源损坏降级与错误可区分**：人为破坏 `runs.json` 或 `handoffs/mailbox.json`（非法 JSON）后，对应源返回 `status: "error"` 与错误码，**不得伪装成 `count: 0` 的正常空态**，同时其他健康来源仍正常返回记录。
5. **诚实表达状态与证据**：未经过 `verifyRun` / `review` 的已完成 Subagent 或 Kanban 卡片，其 `verificationStatus` 必须为 `"unverified"`，且 `evidenceRefs.report` / `review` 为 `null`，绝不伪造对象或把执行完成映射为验收通过。
6. **无 ID 碰撞**：两个不同 Profile（或 Staged Workflow 不同 scope 目录）下存在相同 `rawId` 时，`recordKey` 互不冲突。

---

## 7. 结论：是否可以进入编码？

**结论：可以进入下一步只读查询视图编码（T002-2），不存在架构级或只读护栏级阻塞，但编码时必须严格遵守以下 3 条硬约束：**

1. **严禁直接调用有副作用的既有读取入口**：不得调用 `getKanban(profile)`（会建库并触发 `dispatcher.tick()`）和 `stagedWorkflowService.list(scope)`（会触发 `interruptOrphan` 写盘）；必须通过只读 SQLite（`{ readOnly: true }`）与纯 `fs.readFileSync` 实现无副作用读取。
2. **必须显式区分 `ENOENT` 与损坏/IO 失败**：不得复用 `runStore.loadRuns()` 与 `handoffStore.load()` 中静默吞错的 `catch { return [] }` 逻辑。
3. **严格恪守“只读视图、只认代码外键、不伪造 Report/Review”边界**：本轮视图不承担任何调度、写入或状态修复职责。

---

## 8. 本轮未验证事项
- 未运行新增代码或新建测试（本轮业务代码只读）。
- 未在存在真实生产大规模 `kanban.db` / 多百条 `runs.json` 的宿主机磁盘上实测只读查询延迟与并发 WAL 锁争用表现（待 T002-2 编码后在临时目录与压测用例中实测）。
