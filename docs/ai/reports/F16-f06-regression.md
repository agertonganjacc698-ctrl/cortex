# F16：F06 相关旧回归适配

2026-11-26（Asia/Shanghai），执行者 f06_retry；来源总控派工与 `/tmp/cortex-phase1-root-regression-1.log`。工作区含多个执行者的未提交变更，本轮仅改五份指定测试和此报告，未修改 Core/runtime、未提交或切换分支。

- `test-conversational-goal.mjs`、`test-dynamic-task-dependencies.mjs`、`test-goal-system.mjs`、`test-plan-goal-logic.mjs`：暂停/崩溃后断言 action unknown，尝试盲恢复并检查被阻断；确认纯合成步骤未产生业务文件，显式 `resolveUnknownEffect(not_applied)` 再继续，保留步骤顺序、已完成步骤不重跑、R02 依赖与迟到发现丢弃、并发执行锁及重启检查。假只读失败和假未派发失败由宿主返回结构化 evidence，保留原有两次重试/连续失败上限断言。Plan 测试使用任务级 full 正例，额外验证无作用域权限的后台只读调用被拒，并保留 Plan 只读优先断言。
- `test-goal-live-stream.mjs`：SSE 慢步骤是 fake 的事件和等待，不启动 shell、不写业务文件；新增真实 Core 的普通恢复 409、未核对编辑 409、工作区核对及用户核对接口，保留既有 v2 编辑完成、跨会话和 SSE 顺序断言。

独立合成 HOME，`node --test scripts/test-conversational-goal.mjs scripts/test-dynamic-task-dependencies.mjs scripts/test-goal-system.mjs scripts/test-plan-goal-logic.mjs` 退出 0、21/21，通过日志 `/tmp/cortex-f16-f06-four.log`。含 live-stream 的五文件回归 21 通过、1 失败，日志 `/tmp/cortex-f16-f06-regression.log`：真实 Core 对 conversational Goal 的未知效果恢复返回 200 而非预期 409；入口只对非 conversational 的 failed 步骤拒绝，尽管执行器稍后会阻断，HTTP 先错误报告成功。此项已通知总控，未放宽断言、未擅改 Core。依赖与未完成业务修复先处理后，应重新执行五文件命令并检查编辑恢复、SSE 断言全链。

`git diff --check` 限定五文件退出 0。只使用合成数据和临时目录，测试进程已结束；日志及测试临时目录保留。真实模型、原生桌面、整版用户验收未执行。回退仅还原本轮五个测试文件的本次局部修改，不覆盖其他执行者工作；不得为回退而删除未知效果保护的断言。

## Core 恢复入口窄修及复验

总控明确移交 `action=resume` 的窄范围守卫。Core 在 waitForIdle 后重新读取 live run，复用 `hasUnresolvedRunEffect`，对 task/验收命令 unknown 返回 409 和 `effect_unknown`，提示核对后恢复；不修改 Plan 已批准版本或已核对 Goal 的自主恢复规则。五文件最终合成 HOME 回归退出 0、22/22 通过，日志 `/tmp/cortex-f16-f06-regression-final.log`：真实 Core HTTP 验证 unknown 直接恢复 409、目标编辑 409、显式核对后编辑及用户主动 resume 200，保留流事件与 v2 完成断言。上述五文件 21/22 的失败属于修复前证据，不代表最终状态。

额外执行 `node --test scripts/test-f06-core-http.mjs scripts/test-f06-replan-guard.mjs scripts/test-f06-retry.mjs scripts/test-goal-run-duty-delegation.mjs`，合成 HOME 下退出 0、9/9 通过，日志 `/tmp/cortex-f16-f06-safety.log`。`node --check server/cortex-core.mjs` 和上述 Core/五个测试文件限定 `git diff --check` 退出 0。日志和合成临时目录保留，测试进程已退出；未进行原生桌面、真实模型或用户接受。Core 含其他窗口并行修改，最终由总控按段审计。
