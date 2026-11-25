# PR3A 聊天 Goal 交付与人工验收

2026-11-25 · 工作区实现，未安装或发布

## 结果

- 聊天底部为当前会话式 Goal 的 `awaiting_review` 且存在 `manual` 检查项时展示内联验收。列出全部检查项及已有预期、结果和证据；通过要求填写说明，驳回允许填写说明。使用 RunPanel 原有按 Profile 的 `/review` 请求、会话检查和刷新路径。
- 驳回由 Core 保存为 `blocked`、检查项 `failed`；界面提示先修正，再按现有状态条显式继续。继续保留已完成步骤，不能保证自动重新执行这些步骤或自动返工。确定性验收和显式 Plan 的确认路径未改；历史非会话式 Goal 不显示新控件。
- 未修改 Core、STATE.md 或暂存区。工作区原有和并行改动保留。本次没有重建或安装桌面候选包；PR1 的候选包不含本次前端变更。

## 验证

| 检查 | 结果与范围 |
| --- | --- |
| `node --test scripts/test-goal-chat-review.mjs scripts/test-goal-chat-review-api.mjs scripts/test-run-profile-scoping.mjs` | 13/13 通过。前端静态渲染检查标准、证据、按钮和通过备注；显示条件排除 Plan、终态、无人工项和旧式 Goal。独立临时 Core 经 HTTP 验证通过→completed、驳回→blocked，读取持久状态；Profile 范围回归通过。 |
| `node --test scripts/test-run-engine.mjs scripts/test-goal-system.mjs scripts/test-conversational-goal.mjs scripts/test-plan-system.mjs scripts/test-goal-event-stream-ui.mjs` | 47/47 通过，覆盖确定性通过、失败不完成、人工待验收、显式 Plan 和事件范围。 |
| `node --test scripts/test-chat-turn-actions.mjs scripts/test-plan-goal-logic.mjs` | 23/23 通过，覆盖普通聊天回合操作和 Plan/Goal 状态机。 |
| `./node_modules/.bin/tsc --noEmit` | 通过。 |

前端测试是静态渲染及状态条件测试，HTTP 测试使用预置待验收记录；没有模拟浏览器点击、从消息发起目标到验收的完整桌面链路，也没有用真实模型或原生桌面验证显示位置、交互和刷新。候选包需在 PR2A 等改动稳定后重建，按 PR1 的 buildId 和资源指纹确认身份，再分别实测聊天发起、通过、驳回后修正与显式继续、确定性目标和历史 Goal。若要求驳回后自动生成返工步骤，现有 Core 不提供该保证，需要单独设计和验证服务端状态机；本次没有伪造该行为。
