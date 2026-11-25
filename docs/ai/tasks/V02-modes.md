# V02 三模式与成果验收

类型：当前快照核验；状态/负责人见 [STATE](../STATE.md)。执行模型：GPT-6.1 Terra High。依赖 V01 内容基线；原生桌面部分依赖完整候选。验收：B01、B05、B08、B09。

## 输入与范围

本轮固定产品提交为 `f6a838a`；按 [V01 报告](../reports/V01-baseline.md) 与 [基线索引](../baselines/v01-2026-11-26.json) 在自己的隔离目录恢复源码，活动仓库只写本卡与本报告。当前先做源码和受控验证；共享分支由总控管理。V02 先准备其测试依赖/运行时并回报准备完成，V03/V04 的重构建随后由总控错峰放行；不用真实模型补齐 mock 的证据层级。

先读 [ACCEPTANCE](../ACCEPTANCE.md)、[PR1](../reports/PR1-desktop-candidate.md)、[PR2C](../reports/PR2C-kanban-goal-entry.md)、[PR3A](../reports/PR3A-goal-chat-review.md)。本卡只写核验报告及任务专用隔离测试材料，不改产品行为。明确问题后给最小修复卡，不先重构模式或界面。

源码入口：`src/components/chat/FloatingInput.tsx`、`RunPanel.tsx`、`GoalReview.tsx`、`GoalStatusStrip.tsx`；`src/lib/cortexEngine.ts`、`goalEventStream.ts`；`server/cortex-core.mjs`、`run-store.mjs`、`run-executor.mjs`、`run-verifier.mjs`、`run-events.mjs`。

## 步骤

- [ ] 核对基线和候选身份，记录源码快照、buildId、资源指纹；若只有源码可用，先做受控检查，把原生部分保留为未验。
- [ ] 读下列测试的隔离与依赖设置后，运行相关现有测试。要求退出码 0，保留真实输出；失败先区分环境与产品，不修改断言来迁就结果。

```bash
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-chat-review.mjs scripts/test-goal-chat-review-api.mjs scripts/test-run-profile-scoping.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-run-engine.mjs scripts/test-goal-system.mjs scripts/test-conversational-goal.mjs scripts/test-plan-system.mjs scripts/test-goal-event-stream-ui.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-mode-chip.mjs scripts/test-chat-turn-actions.mjs scripts/test-plan-goal-logic.mjs
```

- [ ] 普通对话：在隔离工作区给一个明确文件任务，核对实际产物、工具记录与原会话结果。另做纯问答，验证没有无故引入多 Agent。
- [ ] Plan：调查允许读、业务写入被拒；修改计划为 v2 后旧版本批准拒绝；批准当前版本才执行。Goal 执行时切入显式 Plan 应暂停它，退出 Plan 后必须显式继续。
- [ ] Goal：从聊天发起两步文件任务，不出现内部计划批准；验证首段真实文本在结束前到达，工具 start/finish 按实际事件呈现；零子代理和真实创建子代理各一例，不把步骤数当子代理数。
- [ ] 控制：运行中暂停、继续、取消；断线重连和重启后核对实际产物再恢复，取消后的晚到结果不改终态。失败样例分别区分模型、工具、验收和预算原因。
- [ ] 成果验收：文件故意缺失/内容错误时不能完成；修复后按原标准复验。判断类要求关键结论对应来源，证据不足则阻塞或请求最终验收。人工驳回后记录实际继续行为，不能据现有 PR3A 承诺自动返工。
- [ ] 按任务累计首个真实活动、首个有效动作、最终交付时间及真实 usage；没有 usage 的部分标未知，不拿步骤数代替 Token。

`scripts/verify-goal-real-stream.mjs` 会读取真实模型配置并调用模型；先核对本轮授权、隔离路径和候选引擎一致性再决定使用。它不能替代原生窗口操作。缺候选或模型条件时继续记录受控证据，不把未执行改写为通过。

## 输出与判定

输出 `docs/ai/reports/V02-modes.md`：逐验收项记录结果、基线、事件时间、产物及失败复现。既有实现通过就进入集成验收，禁止重复实现 PR2C/PR3A。断点卡写触发、修改函数、预期行为、最小复验和剩余风险，分别归 PR3B 的候选验收或 PR3A 后续局部修复。

发现核心假完成、写权限旁路或失控循环时优先报告具体影响，停止该失败样例的继续消耗，其他独立检查照常推进。没有原生桌面/真实模型证据的用例保持未签收。

## 本轮执行记录 · 2026-11-26

执行窗口按 V01 归档在 `/tmp/cortex-v02.lzUNguQV/source` 独立恢复，5066 项检查 0 差异；固定 HEAD `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。根依赖和 runtime 准备均退出 0，指定测试 13/13、47/47、38/38，补充受控测试 19/19；日志、命令和边界见 [V02 报告](../reports/V02-modes.md)。

发现 P0-01（总控独立复现并定为发布阻塞）：`deliverable_ready` 在文件不存在或判断缺来源且错误时可根据步骤与文本长度错误完成；有定向执行器复现。人工驳回后显式继续的受控结果是回到待验收、未重新派发已完成步骤。B05 未通过；B01/B08/B09 仅部分受控核验，未完成本版候选、真实模型、实际子代理及桌面/用户验收。无持续进程，独立临时目录与日志保留。待总控审计报告并决定最小修复和复验；不领取其他任务。
