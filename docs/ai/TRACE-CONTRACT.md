# Cortex 跨模块最小追踪契约（TRACE-CONTRACT）

- **版本**：v1.0（T002 定义；T006 实施跨模块写入）
- **目标**：在不新建监控平台、不破坏既有历史数据的前提下，用一组极简、向后兼容的可选字段，把 **用户请求 → 任务/工单 → 执行尝试 → 结构化报告 → 验收结论** 全链路串联起来。

---

## 一、最小公共追踪字段（`CortexTraceMeta`）

所有新写入或升级的任务、尝试、交接、报告与验收对象，统一按以下可选结构挂载 `trace`（历史记录缺该字段时允许为 `undefined`，读取侧安全降级）：

```ts
export interface CortexTraceMeta {
  /** 整条因果链路的根追踪 ID（推荐 `tr_<12位随机hex>`，首次发起请求时生成并向下透传） */
  traceId: string;
  /** 发起该请求的 Profile ID（例如 `default`、`research`） */
  originProfileId: string;
  /** 发起该请求的 UI 会话 ID（若由定时/外部触发可为空字符串） */
  originSessionId?: string;
  /** 触发该链路的原始用户消息 ID（交互来源必填） */
  originMessageId?: string;
  /** 上游父任务 / 父工单 / 父 Run ID（用于还原多级委派与返工树） */
  parentTaskId?: string;
  /** 本次具体执行尝试 ID（区分同一任务的第 1 次与第 2 次尝试，防晚到覆盖） */
  attemptId?: string;
}
```

### 字段不变式
1. **单向透传、不可伪造**：`traceId`、`originProfileId`、`originSessionId`、`originMessageId` 由服务端可信入口（`cortex-core.mjs` / HTTP 路由）在请求进入时绑定，**绝不接受模型工具参数覆写**。
2. **只增不破**：所有字段均为可选新增字段，旧 JSON 与旧 SQLite 记录无需强制迁移即可继续读取。
3. **敏感信息零入链**：追踪字段只存不透明短标识（`^[A-Za-z0-9._:-]{1,160}$`），严禁写入提示词正文、文件路径或凭据。

---

## 二、现有五套模块的映射与接入点

| 模块 | 现有文件 | 已有局部关联字段 | T006 增量接入映射 |
| --- | --- | --- | --- |
| **Goal / Plan Run** | `server/run-store.mjs` | `id`, `sessionId`, `sourceMessageId`, `plan.version` | 保留 `sourceMessageId`；顶层新增可选 `trace: CortexTraceMeta`（`originMessageId` 与 `sourceMessageId` 对齐），每次步骤执行记录 `attemptId` |
| **Kanban 卡片与尝试** | `server/kanban-store.mjs` | `tasks.id`, `tasks.goal_run_id`, `attempts`, `claim_lock` | `tasks` / `attempts` 增量追加可选 `trace_id`、`origin_session_id`、`origin_message_id` 列（迁移使用 `ALTER TABLE ... ADD COLUMN`，旧库零破坏）；派发给子进程时透传 `CORTEX_TRACE_ID` |
| **Staged Workflow / 跨 Profile 交接** | `server/staged-workflow.mjs` | `workflowId`, `scope.{profileId,sessionId}`, `executionId` | 账本头记录 `trace`；每个任务节点与 Reviewer 校验记录绑定同一 `traceId` 与 `attemptId` |
| **群任务（Room Tasks）** | `server/room-tasks.mjs` | `id`, `roomId`, `attempt`, `botId` | 群任务记录新增可选 `trace`（`originSessionId = room.id`），执行结果与复核日志回写同一 `traceId` |
| **交互轮次交付物报告** | `server/turn-file-evidence.mjs` | `runId`, `assistantMessageId` | `turnReport` 附带可选 `traceId`，实现从对话气泡交付物卡片一路反查后台 Run / 交接 / 验收记录 |

---

## 三、UI 呈现约定（对应 FUSION-BLUEPRINT U02）

- 普通对话界面与主列表**默认不展示** `traceId`；
- 仅在任务详情抽屉（`KanbanCardDrawer`、`RunPanel` 详情）的折叠诊断区提供只读编号与一键复制，方便用户或开发 Agent 精准排查。
