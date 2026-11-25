# Cortex T002-2 交付报告：统一只读任务查询视图（`GET /api/tasks/unified`）

- **任务编号**：T002-2
- **状态**：`review_ready`（已完成最小增量编码与自动化自测，停在待审核状态，未自动扩展至前端或下一模块）
- **日期**：2026-11-24（Asia/Shanghai）
- **代码基线**：分支 `main` / Git HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（保留仓库原有 314 项未提交改动，未 reset/stash/reformat）
- **运行环境**：Node.js `v26.0.0`（macOS）
- **前序依据**：[docs/ai/reports/T002-1-gemini.md](T002-1-gemini.md)

---

## 一、实际修改与新增文件清单

本轮严格遵循最小增量范围，仅触及以下 4 个代码/测试文件（未改前端、DB schema、迁移脚本、学习或权限模块）：

| 文件 | 操作 | 关键内容与增量范围 | 变更前后 SHA-256 |
| --- | --- | --- | --- |
| [server/unified-task-view.mjs](../../../server/unified-task-view.mjs) | 新增 | 纯只读 5 源统一聚合器 `queryUnifiedTasks()`：Kanban / Runs / Staged Workflows / Subagents / Profile Handoffs | 新增：`42c70c79bbd6...` |
| [server/cortex-core.mjs](../../../server/cortex-core.mjs) | 最小修改 | 仅 2 处增量（共 +32 行）：L91 引入 `queryUnifiedTasks`；L6708–L6738 挂载 `GET /api/tasks/unified`，复用 `requestProfile(url)`、`kanbanByProfile.get(profile.id)?.store \|\| null`（绝不调用 `getKanban()`）与 `sendScopedError(res, error)` | 前：`1c908f6f78c7...`<br>后：`7a82ec111a23...` |
| [scripts/test-unified-task-view.mjs](../../../scripts/test-unified-task-view.mjs) | 新增 | 6 组专项验收测试（只读零副作用、显式外键关联真实性、Profile 作用域与防符号链接穿越、错误处理与部分损坏保留、状态与证据诚实性、组合 `recordKey` 防撞与真实 HTTP 隔离测试） | 新增：`1aeb8a78e321...` |
| [scripts/verify-core.mjs](../../../scripts/verify-core.mjs) | 最小修改 | L55 注册 `scripts/test-unified-task-view.mjs`（总套数 41 → 42） | 前：`385a45a56012...`<br>后：`30c4900dcece...` |

共享协作文档仅更新：
- [docs/ai/reports/T002-2-gemini.md](T002-2-gemini.md)（本报告）
- [docs/ai/STATE.md](../STATE.md)（更新当前任务为 T002-2、`review_ready`）

---

## 二、核心实现边界与实证结论

1. **纯只读与零业务副作用**：
   - 不调用 `getKanban(profile)`、`stagedWorkflowService.list()`、`roomTaskManager.list()` 或任何初始化/建表/孤儿修复/调度逻辑。
   - **Node 26 `node:sqlite` WAL 实证**：实测 `new DatabaseSync(dbPath, { readOnly: true })` 在打开 WAL 模式库（SQLite 文件头第 18–19 字节为 `2`）且缺少 `-shm`/`-wal` 伴随文件时，SQLite 会在磁盘自动创建 `-shm`（只读目录则报错 `ERR_SQLITE_ERROR 1544`）。因此 `unified-task-view.mjs` 在未挂载 store 时先读取 20 字节文件头：若为 WAL 且 `-wal`/`-shm` 任一缺失，则**拒绝打开**并显式返回 `status: 'error', code: 'WAL_COMPANION_MISSING'`，零文件写入；若已存在 `mountedKanbanStore`，直接复用其纯 `SELECT` 方法（`listTasks({ withLinks: false })`、`listLinks()`、`listRuns()`）；未使用 `immutable=1` 或 `nolock`。
   - Staged Workflow 纯文件直读，不触发 `interruptOrphan`；Subagent 直扫 `<profile.stateDir>/subagents/*.json`；拒绝目录与文件符号链接（`SYMLINK_REJECTED`）；将 `ENOTDIR` 明确报为 `error` 而非 `not_initialized`；多文件源遇单文件损坏保留健康记录，并显式报告 `status: 'error', partial: true, failedFiles` 且 `count` 严格等于实际返回记录数。
   - 所有错误消息均不泄露宿主机绝对路径。

2. **严格作用域与显式关系**：
   - 无 `profileId` 的历史 Run 仅归属 `default`（`profileAttribution: 'legacy_default'`）。
   - Profile Handoff 仅对 `fromProfileId` 与 `toProfileId` 可见，两端 `recordKey` 完全一致（`handoff:shared:<encodeURIComponent(id)>`），`direction` 仅作为展示元数据。
   - `recordKey` 各段均经 `encodeURIComponent` 编码，跨源/跨 Profile/跨 workflow scope/跨 subagent session 无碰撞。
   - 仅建立代码显式外键关联：Goal Card ↔ Run 必须同时满足 `goal_mode === 1`、`goal_run_id` 存在、`goal_run_profile === profile.id` 且目标 Run 存在于当前 Profile；Subagent 续跑只标 `continued_from`/`continued_by`/`continuation_root`；绝不按 `traceId`/标题/时间/`sessionId` 猜测关联。

3. **状态与验收诚实性**：
   - 保留 `rawStatus` 原值；`done`/`completed` 不推导为验收通过（无证据即 `verificationStatus: 'unknown'`）。
   - 区分自动化验证通过（`automated_passed`）与人工复核通过（`manual_passed`）。
   - 缺失的 `assignment`/`report`/`review` 严格返回 `null`，不伪造对象。

---

## 三、`GET /api/tasks/unified` 实际响应示例

以下为实跑 `queryUnifiedTasks()`（独立临时目录，`alpha` Profile 下含 1 张绑定 Goal Run 的看板卡、1 条 Goal Run、1 条 `alpha → beta` Handoff）的真实输出：

```json
{
  "schemaVersion": 1,
  "readOnly": true,
  "snapshotSemantics": "best_effort_non_atomic",
  "profileScope": "alpha",
  "generatedAt": "2026-11-24T07:47:50.586Z",
  "truncated": false,
  "totalReturned": 3,
  "sources": {
    "kanban": { "status": "ok", "count": 1, "truncated": false, "error": null },
    "runs": { "status": "ok", "count": 1, "truncated": false, "error": null },
    "stagedWorkflows": { "status": "not_initialized", "count": 0, "truncated": false, "partial": false, "failedFiles": 0, "error": null },
    "subagents": { "status": "not_initialized", "count": 0, "truncated": false, "partial": false, "failedFiles": 0, "error": null },
    "handoffs": { "status": "ok", "count": 1, "truncated": false, "error": null }
  },
  "records": [
    {
      "recordKey": "handoff:shared:ho_mwue6ze9_48f704c3",
      "source": "handoff",
      "rawId": "ho_mwue6ze9_48f704c3",
      "profileScope": "alpha",
      "profileAttribution": "shared_mailbox_participant",
      "title": "跨 Profile 交接示例",
      "rawStatus": "queued",
      "verificationStatus": "unknown",
      "updatedAt": "2026-11-24T07:47:50.577Z",
      "verifiedLinks": [],
      "evidenceRefs": {
        "assignment": { "fromProfileId": "alpha", "toProfileId": "beta", "attemptId": "att_mwue6ze9_44dbf4", "attemptCount": 1 },
        "report": null,
        "review": null
      },
      "meta": { "fromProfileId": "alpha", "toProfileId": "beta", "direction": "outbound" }
    },
    {
      "recordKey": "kanban:alpha:t_42e92c67",
      "source": "kanban",
      "rawId": "t_42e92c67",
      "profileScope": "alpha",
      "profileAttribution": "physical_store",
      "title": "目标卡示例",
      "rawStatus": "ready",
      "verificationStatus": "unknown",
      "updatedAt": "2026-11-24T07:47:50.577Z",
      "verifiedLinks": [
        { "relation": "drives_goal_run", "targetRecordKey": "run:alpha:run-demo-1", "evidenceField": "tasks.goal_run_id" }
      ],
      "evidenceRefs": {
        "assignment": { "assignee": "alpha", "currentAttemptId": null, "latestAttemptStatus": null },
        "report": null,
        "review": null
      },
      "meta": { "goalMode": true, "goalState": "planning", "blockKind": null }
    },
    {
      "recordKey": "run:alpha:run-demo-1",
      "source": "run",
      "rawId": "run-demo-1",
      "profileScope": "alpha",
      "profileAttribution": "explicit_field",
      "title": "目标执行示例",
      "rawStatus": "planning",
      "verificationStatus": "unknown",
      "updatedAt": "2026-11-24T07:47:50.576Z",
      "verifiedLinks": [
        { "relation": "driven_by_kanban_card", "targetRecordKey": "kanban:alpha:t_42e92c67", "evidenceField": "reverse:tasks.goal_run_id" }
      ],
      "evidenceRefs": { "assignment": null, "report": null, "review": null },
      "meta": { "mode": "goal", "planState": null, "planVersion": null, "goalVersion": 1 }
    }
  ]
}
```

---

## 四、已执行测试与验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 语法检查 | `node --check server/unified-task-view.mjs server/cortex-core.mjs` | **通过**（退出码 0） |
| T002-2 专项 6 组验收测试（含真实 HTTP 隔离服务器） | `node --test scripts/test-unified-task-view.mjs` | **6/6 通过**（0 失败，耗时 ~2.7s） |
| Run Profile 作用域回归测试 | `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-run-profile-scoping.mjs` | **10/10 通过**（0 失败） |
| 全量核心回归套件 | `node scripts/verify-core.mjs` | **42 套隔离测试，620/620 通过**（0 失败，耗时 ~9.3s） |

- **小规模 WAL 并发只读耗时参考**（非生产压测）：本地 macOS 临时 SSD、单个活跃写入连接持有 WAL 锁、50 张 Kanban 卡片条件下，只读查询耗时 `8.22ms`–`9.39ms`（两次实测），且未产生任何多余伴随文件。

---

## 五、未验证项与已知局限

1. **需要用户实机测试**：本轮未直接连接用户宿主机正在运行的真实 `~/.cortex` 数据目录与本地运行中的 Core 进程（避免干扰宿主机真实状态）；需用户在实机 Core 启动后用 `curl` 实测真实 Profile 数据。
2. **非生产级性能压测**：仅测过 50 张卡片的小规模本地 SSD 耗时，未做数千条卡片/数千个 Subagent 文件的高并发读压测。
3. **跨源非原子快照**：5 个数据源依次同步读取（`snapshotSemantics: 'best_effort_non_atomic'`），若查询期间发生并发写入，各源间不保证跨文件/跨库事务一致性。
4. **WAL 缺失伴随文件保守失败**：未挂载 `kanbanByProfile` 且 `kanban.db` 处于 WAL 模式但缺少 `-wal`/`-shm` 时，为严守零磁盘写入，直接返回 `WAL_COMPANION_MISSING` 而不强制打开。
5. **无前端页面与写操作**：本轮仅提供只读后端聚合接口，不包含前端展示面板、筛选写操作或多租户鉴权。

---

## 六、精确回退方法（不影响原有 314 项未提交改动）

如需仅撤销 T002-2 改动，**切勿使用 `git checkout -- .` 或 `git reset`**，请按以下步骤精确回退：

1. 删除本轮新增的两个文件：
   - `rm server/unified-task-view.mjs scripts/test-unified-task-view.mjs`
2. 在 [server/cortex-core.mjs](../../../server/cortex-core.mjs) 中仅移除两处增量：
   - 删除第 91 行：`import { queryUnifiedTasks } from './unified-task-view.mjs';`
   - 删除第 6708–6738 行：`GET /api/tasks/unified` 整个 `if (url.pathname === '/api/tasks/unified' && req.method === 'GET') { ... }` 路由块。
3. 在 [scripts/verify-core.mjs](../../../scripts/verify-core.mjs) 中删除第 55 行 `'scripts/test-unified-task-view.mjs',`。
4. 如需同时回退文档，删除 `docs/ai/reports/T002-2-gemini.md` 并将 `docs/ai/STATE.md` 恢复为 T002-1 状态。
5. 运行 `node scripts/verify-core.mjs` 确认恢复至原 41 套 614/614 通过。
