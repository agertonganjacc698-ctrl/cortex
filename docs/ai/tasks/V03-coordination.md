# V03 协作与共同任务契约

类型：调用链与组合核验；状态/负责人见 [STATE](../STATE.md)。执行模型：GPT-6.1 Terra High。依赖 V01 内容基线；验收口径复用 V02。验收：B03、B04、B10、B13。

## 目标与边界

本轮固定产品提交 `f6a838a`，按 [V01 报告](../reports/V01-baseline.md) 与 [基线索引](../baselines/v01-2026-11-26.json) 恢复自己的隔离目录。先做调用链与场景设计；V02 完成首轮依赖/运行时准备后，由总控放行本窗口重构建。活动仓库只写本卡与本报告，不切换共享分支、不改业务源码。

证明主 Agent 自执行、专业 Profile、Subagent 和授权外部执行者能按任务关系衔接；核查真实父子任务、当前尝试、产物、验收与取消/恢复，不把只读聚合页等同统一执行核心。专业 Profile 禁止外调；内部 A→B→A 保留。专家团是现有 Profile 的临时专业分工。

输入：[PR2B](../reports/PR2B-handoff-review-authorization.md)、[PR3C](../reports/PR3C-handoff-task-trace.md)、[PR3C2](../reports/PR3C2-handoff-provenance.md)、[追踪契约](../TRACE-CONTRACT.md)、[导图对齐](../reports/MINDMAP-ALIGNMENT.md)。

源码：`server/profile-handoff.mjs`、`profile-duty-admission.mjs`、`profile-capabilities.mjs`、`workbench-capabilities.mjs`、`cortex-core.mjs`、`run-executor.mjs`、`unified-task-view.mjs`、`staged-workflow.mjs`、`room-staged-workflows.mjs`、`extensions/cortex-subagent.js`、`external-agents.mjs`。只写本卡报告及专用隔离验证材料。

## 步骤

- [ ] 对本期开放入口列出真实创建者、授权点、状态写入者、派发/attempt、报告归属、验收与恢复入口；普通回合、Run、Handoff、Subagent、Staged/Room、Kanban、定时逐项映射，不先新建 Ticket 数据库。
- [ ] 读隔离设置后运行已有相关测试，记录实际结果。它们证明的是受控行为，不代表生产模型正确完成专业任务。

```bash
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-run-duty-delegation.mjs scripts/test-handoff-human-authorization.mjs scripts/test-pr3c-handoff-task-trace.mjs scripts/test-unified-task-view.mjs scripts/test-unified-tasks-ui.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-dual-profile-handoff.mjs scripts/test-handoff-supervision.mjs scripts/test-profile-isolation-boundary.mjs scripts/test-run-profile-scoping.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-subagent-policy.mjs scripts/test-profile-no-external-agents.mjs scripts/test-handoff-child-no-external-agents.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-staged-workflow.mjs scripts/test-room-staged-workflows.mjs scripts/test-goal-system.mjs
```

- [ ] A→B→A：用合成 Profile 配置不同职责，A 接收任务，B 只获得授权材料并在自身工作区产出，报告返回 A，原任务按真实成果验收。分别记录 Run、原会话、handoff、当前 attempt、execution、report、review，不能靠标题或自报 Run ID 建可信关联。
- [ ] 正反路径：合法 A→default 内部交接、主 Agent 已授权外调可行；命名 Profile 及其派生上下文外调拒绝；撤销授权后后续动作拒绝，旧 attempt/同名手工交接/接收方不能冒认父任务证明。
- [ ] 临时专业调度：主 Agent 从现有 Profile 临时选两项互不依赖的专项任务，按需异步派发、回收并汇总；如要补证，限制轮次和代价。核对 Staged 无工具节点与带工具 Profile 交接的实际差异，不能把文字角色当专业执行已完成。
- [ ] 动态依赖：设置已有“最终汇总”下游步骤，执行中发现必须先完成的新子任务。验证最终汇总是否会提前运行。现有追加只默认依赖发现它的步骤，未重写既有下游 `dependsOn`；用最小复现确认对真实任务的影响，再提出依赖接线修复。
- [ ] 失败处理：故意令一个子任务验收失败，验证有限修正或重新授权后改派，保留父任务和原验收标准；同一任务的重试不能伪装成多个并行任务。核对取消、重启恢复和晚到结果不能解除新尝试的义务。

历史 `verify-t003-1-real-loop.mjs` / `verify-t003-3-real-goal.mjs` 读取真实模型配置，并含早期 API/授权假设。先核对与 PR2B/PR3C2 的兼容性，不能默认原样运行或把其旧报告当当前通过。

## 输出

保存 `docs/ai/reports/V03-coordination.md`，按入口给共同契约映射、每条组合用例的实际证据和最小断点。明确区分“代码已证实缺下游依赖更新”与“端到端影响已复现”。局部修复进入 PR4A；主 Agent 临时专业调度的必要接线进入 PR4B；已有 PR3C 只复验，不重复开发。

候选不足不阻塞静态/受控核查。无关的通用调度框架、独立专家团管理产品、全库存储迁移不进入本卡。

## 执行记录（2026-11-26）

开始：V03 窗口；HEAD `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`，分支 `codex/v01-v05-verification`。共享文档及任务卡已有未提交改动，保留原状；本窗口仅写本卡、同名报告及专属隔离验证材料。独立恢复目录 `/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-v03-work.wepebMFW/source`；V01 归档与清单 SHA-256 校验通过，5066 项校验零错误。先静态核查及安全的定向测试，依赖安装与 runtime 重构建等待总控放行。

首轮交付：[V03 报告](../reports/V03-coordination.md)。发现动态追加任务可使原汇总先运行，建议 P1，未改源码；隔离测试 57/57，另有定向复现 2/2 与义务单元 1/1。缺 `ws`/`typebox`，完整宿主交接、外调与 Subagent 未验，依赖准备等待总控放行；真实模型、原生候选与用户接受均未验。无遗留服务；独立目录及日志保留。下一步按报告复跑受阻场景并由总控审查。

总控放行根依赖后：隔离 `pnpm install --frozen-lockfile --ignore-scripts` 退出 0；第一组复测 16/16、第二组 21/21、额外宿主义务 2/2 通过；第三组 2 项通过、2 个文件因 runtime `typebox` 缺失未运行。详情见报告末节。runtime 准备仍等待放行。

总控放行 runtime 后：独立准备/构建退出 0，第三组复测 30/30、退出 0；具体命令、日志和测试边界见报告末节。无遗留构建或测试进程；真实模型、原生候选、真实工具型 Subagent 及部分跨入口恢复仍未验。动态依赖断点未修复，待总控审查。
