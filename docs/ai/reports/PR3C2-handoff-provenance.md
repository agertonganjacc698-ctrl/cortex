# PR3C2：Goal 交接来源绑定

2026-11-25（Asia/Shanghai）

## 不变量与实现

- 仅 Goal 的服务端内部能力作用域可创建 `runProvenance`。写入前检查唯一 Run、Goal 模式、运行状态、来源 Profile 和有效原会话；账本同时绑定交接 ID、Run ID、Profile 和会话。公共交接请求仍可保存历史兼容的 `sourceRunId` 声明，但无法设置来源证明。普通聊天及手工交接沿用其独立行为。
- Goal 按幂等键或同 Run 查找交接时只复用匹配来源证明的记录，目标 Profile 也须匹配。完成判定重读账本，验证来源、当前 attempt、报告和 execution 的一致性，且保留既有职责授权、交接状态和 Goal 自身验收规则。交接执行完成仍不等于人工验收通过。
- 统一任务查询仅在来源 Profile 的结果中存在唯一可见的匹配 Run 时显示双向已验证链接；结果总数截断排除 Run 时不显示该链接。接收 Profile 不获得该关联。标题、会话、声明的 Run ID 和一般 trace 自身均不是证明。
- 证明是受服务端写入路径保护的持久化账本字段，不是防止本机特权用户直接修改账本的密码学签名；查询仍是非原子跨文件快照。它不为旧记录补造历史证明，也不改变 PR2B 的答复与验收授权。

## 历史记录与继续途径

历史记录继续可读，未有证明的来源维持未验证；已完成的历史 Run 不迁移或改写。尚未完成的历史 Goal 在继续时重新核对义务，旧的无证明 `satisfiedBy` 不能解除义务。用户可在原 Goal 中显式恢复并通过当前授权的内部委派重新取得可验证结果；如原计划已经把委派步骤标为完成而不会再次执行，应复核并调整计划或新建 Goal 后再委派。已有手工交接仍可独立答复、重试和验收；其结果可供人工复核，但不会因此自动成为旧 Goal 的来源证明。恢复、复核或新建并不改写已完成历史 Run。

## 验证与范围

- `node --test scripts/test-goal-run-duty-delegation.mjs`：2/2。隔离 Core 使用合成 Profile 与受控引擎，从真实内部能力租约发起交接，核对落盘证明、原会话、来源侧双向链接、接收侧隔离、同名手工交接未验证，以及错误 Profile/会话、不同交接 ID、旧 attempt 和旧验收不符合检查。原有用例覆盖恢复复用、旧 Run、授权撤销与 Goal 验收独立性。
- 定向组合：`node --test scripts/test-goal-run-duty-delegation.mjs scripts/test-handoff-human-authorization.mjs scripts/test-pr3c-handoff-task-trace.mjs scripts/test-unified-task-view.mjs scripts/test-unified-tasks-ui.mjs`：16/16。完成最后一次辅助函数提取后，Goal 集成另行复跑 2/2。
- 较宽的交接、授权、隔离及统一查询组合：37/37（在最后的小范围辅助函数提取和截断保护之前）；`./node_modules/.bin/tsc --noEmit` 通过；目标已跟踪文件的 `git diff --check` 通过。

未使用真实 Profile、线上模型或桌面发布包；未提交、推送或发布。共享工作树既有改动与暂存保留。本次验证不声称真实模型或桌面产品验收已完成。
