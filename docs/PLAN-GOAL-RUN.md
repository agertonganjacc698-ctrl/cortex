# Plan / Goal 运行引擎（历史设计记录）

> 2026-11-25：本文保留早期实现说明，不能作为当前模式交互或派工依据。聊天 Goal 的自动推进、真实事件和最终验收以 [当前产品决定](ai/PROJECT.md)、[工程规划](ai/PLAN-GOAL-AGENT-DELIVERY.md) 与 [验收标准](ai/ACCEPTANCE.md) 为准。下文的统一批准流程不适用于当前聊天 Goal。

本次实现把「计划」和「目标」做成一条可执行的闭环：

```
创建 → 生成计划（只读）→ 用户批准 → 顺序执行步骤
     → 验收（规则/命令/文件/JSON）→ 通过 / 待人工 / 阻塞
     → 有限修正（重试 / 重置失败步骤 / 修改计划）
```

## 1. 模块与职责

| 文件 | 职责 |
| --- | --- |
| `server/run-store.mjs` | `runs.json` 持久化、计划合并与版本快照、目标修改历史、启动恢复、预算默认值 |
| `server/run-verifier.mjs` | 验收规则（文件、内容、命令、JSON、人工）、人工复核、路径边界 |
| `server/run-executor.mjs` | 执行状态机：计划版本绑定、重试、预算、反思、验收、暂停/取消、并发保护 |
| `server/cortex-core.mjs` | `/api/runs` 接口、计划生成子进程、任务子进程、启动恢复、审批边界 |
| `src/components/chat/RunPanel.tsx` | 目标/计划面板：状态、步骤、验收、反思、停止原因、计划编辑、人工验收 |
| `src/components/chat/FloatingInput.tsx` | `/目标`、`/计划`、模式 chips 与关闭/清除 |
| `src/lib/cortexEngine.ts` | 创建 run 时传递会话工作区与当前模型 |

数据落盘在 `~/.cortex/runs.json`，按 `runs[]` 保存；写入使用临时文件 + rename。

## 2. 运行状态

```
planning → pending_approval → running → verifying → completed
                                  │          │
                                  │          ├→ awaiting_review → completed / blocked
                                  │          └→ blocked（验收失败）
                                  ├→ paused → running（恢复）
                                  ├→ blocked（步骤失败/预算/无进展/依赖阻塞）
                                  ├→ failed（计划生成异常）
                                  └→ cancelled（终态）
```

- `completed` 只在验收全部通过（或人工验收全部通过）时写入。
- 存在 `failed` / `cancelled` 步骤时不会进入验收，也不会被批准或恢复；需要先重置失败步骤或修改计划内容。
- `paused` / `cancelled` / `completed` 之后的旧计划生成结果会被 generation token 与状态条件写入拒绝。
- 进程重启后，`planning/running/verifying` 以及「paused 但仍残留 running 步骤」的运行会恢复为 `paused`，在途步骤变为 `pending` 并标记 `needsRecheck`；恢复后的任务提示要求先核对真实状态再重复写入。

## 3. HTTP 接口

Base：`http://127.0.0.1:8765`

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/runs?sessionId=` | 列出会话的运行，按 `updatedAt` 倒序 |
| POST | `/api/runs` | 创建 run：`{ mode, prompt, sessionId, workspacePath, model, successCriteria, budget }` |
| GET | `/api/runs/:id` | 读取单个 run |
| PATCH | `/api/runs/:id/plan` | 修改计划/目标/验收/预算：`{ summary, assumptions, openQuestions, acceptance, tasks, goalDescription, expectedOutcome, budget, resetFailedTasks }`；运行中拒绝，需先暂停 |
| POST | `/api/runs/:id/approve` | 批准当前计划版本并开始执行；存在失败步骤或计划已变化时 409 |
| POST | `/api/runs/:id/pause` | 暂停；终止在途子进程，任务恢复为待执行并标记复核 |
| POST | `/api/runs/:id/resume` | 恢复；等待旧执行收尾，重置时间预算与连续失败计数 |
| POST | `/api/runs/:id/cancel` | 取消（终态）；取消后不能恢复 |
| POST | `/api/runs/:id/review` | 人工验收：`{ approved, note, criterionIds? }`，仅 `awaiting_review` |
| POST | `/api/runs/:id/promote` | 计划转目标（修改 `mode`） |

关键数据字段：

- `goal.successCriteria[]`：验收条件，支持 `file_exists`、`file_not_exists`、`file_contains`、`command`、`json_field`、`manual`。
- `plan.version` / `approvedPlanVersion` / `authorization.planVersion`：执行只使用已批准的版本；修改计划会清空批准。
- `planHistory` / `goalHistory`：计划与目标修改快照（最多 20 条）。
- `verification`：验收时的 `checks[]`（预期、实际、证据、状态）以及 passed/failed/manual 计数。
- `reflections[]`：触发原因、实际观察、已确认事实、待验证假设、修正动作、复验结果、下一步。
- `stopReason`：停止/阻塞原因、已完成、已通过验收、剩余工作、继续所需最小条件。
- `usage` / `budget`：模型调用次数、重试、连续失败、时间窗、无进展窗口。

## 4. 执行与验收规则

- 计划阶段使用独立子进程，并传入 `CORTEX_PLAN_MODE_FILE`；引擎内置 `tool_call` guard 只允许只读工具。
- 执行任务使用独立子进程，按 `dependsOn` 顺序执行；每一步记录 `action`（动作 ID、状态、开始/结束时间、说明）。
- 失败重试：`attempts` 达到 `任务 maxRetries（或 run.budget.maxRetries）+ 1` 后进入 `blocked`。
- 预算在每次启动模型步骤前检查；所有步骤完成后的验收不受模型调用预算影响。
- 验收命令异步执行，暂停/取消会中止命令；文件检查限制在工作区内，并解析符号链接。
- 空验收条件会生成一条人工验收项，不会自动完成。
- 人工验收只关闭 `manual` 项；驳回会把对应项标记失败并阻塞。

## 5. 前端行为

- `RunPanel` 每 1.5 秒轮询真实 `/api/runs`：
  - 显示计划版本、批准状态、假设、待决定问题、`plan.warning`；
  - 步骤只显示「已完成 X / 总数 Y」，不使用任务比例冒充目标完成度；
  - 只有存在 `verification` 时才显示验收通过百分比；
  - 显示验收预期/实际/证据、反思记录、停止原因；
  - 操作：批准、暂停、恢复、终止、编辑计划、重置失败步骤、人工验收通过/驳回、转为目标。
- 计划编辑器可修改目标描述、预期成果、验收条件、任务、预算；修改后需要重新批准。
- 批准成功后自动退出会话的计划只读模式，并记录会话目标。
- 输入框上方显示「计划模式 · 只读」和「目标」chips，可直接关闭/清除；排队中的 `/目标`、`/计划` 会保留前缀，出队后仍能创建运行。

## 6. 验证

```bash
node --test scripts/test-run-engine.mjs   # 18 个内核测试
node scripts/e2e-run-engine.mjs           # 无模型端到端（mock engine）
npx tsc --noEmit                          # 前端类型检查
```

E2E 覆盖：

1. 启动恢复：running 运行恢复为 paused，在途步骤变 pending + needsRecheck，尝试次数回退。
2. 生成计划 → 编辑为 v2 → 批准 → 执行 → 验收通过 → completed。
3. 工具成功但验收失败 → blocked，不标记完成，写入反思。
4. 取消为终态，恢复被拒绝。
5. 人工验收必须显式 review 才能 completed。
6. 失败步骤不能直接批准；重置后可以重新执行并完成。
7. 计划生成中取消，延迟返回的 planner 不能复活运行。
8. 暂停/取消、预算、重试、计划版本、恢复等路径同时由单元测试覆盖。

## 7. 已知限制

- 会话级 `/目标` 目前作为运行上下文注入；真正的跨步骤推进由本 run 引擎负责，没有把聊天轮次本身纳入自动续跑调度。
- 反思以规则分类和记录为主；没有在每次普通成功步骤上额外调用模型。
- 运行 API 与 core 的其他 API 一样没有独立鉴权；core 仅监听 127.0.0.1。若环境中有不可信的本地页面/进程，需要额外加 token 或收紧 CORS。
- 任意写入的精确幂等仍依赖检查点 + `needsRecheck` 提示，而不是对每个工具写操作做 action 级去重。
- 当前安装的 Cortex.app 是旧版本；验证新能力需要 dev 模式或重新打包（本机 Node 26 + x64 Rollup 的构建环境问题与本次代码无关）。
