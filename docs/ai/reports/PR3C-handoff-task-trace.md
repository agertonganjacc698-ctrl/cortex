# PR3C：交接任务只读追踪

2026-11-25（Asia/Shanghai）

## 结果

[OBSERVED] 统一任务视图按交接账本的 `review.verdict` 显示 PASS、FAIL、PARTIAL，兼容不带 verdict 的历史 `approved`。未知 verdict 不回退到 approved。执行状态、报告和验收分别来自原字段；报告和验收展示各自的 attemptId 与当前、过期或无法确定的归属。旧报告不会当成新尝试的报告，旧验收或与旧报告冲突的当前验收不会使当前尝试显示通过。没有验收的记录显示未验收，`in_review` 显示待复核。历史记录若本身完全没有尝试标识，保留历史结论并标明尝试不明。

[OBSERVED] 来源 Profile 可见账本声明的原会话、来源 Run ID（明确标为未验证）和回传记录的会话、attemptId、时间；接收 Profile 不获得这些来源私有字段。Run 自身的会话和来源消息字段仅在该 Run 所属 Profile 的视图中显示。现有 UI 对新增状态和证据字段使用可读标签。查询仍沿原有只读实现；合成测试逐字节验证查询未改邮箱，现有只读测试检查未建库及 WAL 边界。

## 来源 Run 的限制

[OBSERVED] `delegateProfileFromWorkbench` 从内部 `scope.runId` 写入 `sourceRunId`，但 `POST /api/handoffs` 也直接接受请求体的同名字段；两条路径调用同一 `createHandoff`，存储格式没有来源标记。`reconcileGoalRunDelegationFromStore` 还能按此字段将邮箱记录归集到 Run 的 obligation，因此该 obligation 并非可区分来源路径的独立证明。Run 事件总线只在内存中保存，现有只读查询不能在重启后使用它证明来源。

[INFERENCE] 即便 Profile、Run ID 和会话均匹配，也不能证明关联来自可信内部派发。本次未在任何此类记录上创建已验证链接，也未以标题、traceId 或相似记录猜测关联；同标题、错误 Profile、错误会话、旧尝试均不能得到已验证关联。为实现可靠的双向关联，后续需要在可信派发路径持久化不可由请求自报的来源证据，并对来源 Profile、唯一可见 Run、会话及 attempt 做一致性校验；这需要修改本次禁止修改的写入路径。现有历史记录只能保持未验证，不能追溯证明。

[UNKNOWN] 因缺少可信来源证据，本次不能验收交接“已确认属于哪个 Run”，包括合成的正常派发；也不能证明所有实际交接在原聊天中的原消息级定位。当前只展示来源声明和账本回传证据，不等同于已验证 Run 关联或聊天实际展示。

## 验证

- `node --test scripts/test-pr3c-handoff-task-trace.mjs scripts/test-unified-task-view.mjs scripts/test-unified-tasks-ui.mjs`：13/13 通过。合成双 Profile 经报告、FAIL、重试、PASS 和回传标记，核对原会话与当前尝试；覆盖 PARTIAL、历史 approved、无验收、旧报告、旧验收、冲突 verdict、同标题、错误 Profile/会话及接收方隔离。再次运行合成与 UI 用例 7/7 通过。
- `node --test scripts/test-dual-profile-handoff.mjs scripts/test-handoff-supervision.mjs scripts/test-handoff-human-authorization.mjs scripts/test-profile-isolation-boundary.mjs scripts/test-run-profile-scoping.mjs`：22/22 通过。现有隔离 Core 合成用例覆盖 A→B→A 的原会话事件与续接、授权和 Profile/Run 隔离。
- `./node_modules/.bin/tsc --noEmit` 和 `node --check server/unified-task-view.mjs`：通过。
- 全工作树 `git diff --check` 报告既有 `src/styles/liquid-glass.css:1287` 末尾空行；该无关文件未修改。

未运行线上模型或桌面试用；没有修改 Core 路由、交接写入、真实数据或现有项目文档，没有提交、推送或发布。共享工作树和暂存区既有改动保留。
