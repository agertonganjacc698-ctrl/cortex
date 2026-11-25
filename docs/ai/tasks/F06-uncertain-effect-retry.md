# F06：未知执行结果不得自动重放

2026-11-26（Asia/Shanghai）· `in_progress / inventory_then_implementation`。用户第一阶段授权，F01 基线 `73af954`。负责人 `f06_retry` / GPT-6.1 Terra High；总控负责共享文件与审计。

## 范围与所有权

- 先读 AGENTS → START → PROJECT → STATE → 清单 F06 → 本卡。当前 F02 正在改 Core/权限/runtime/UI，F04 在改聊天保存，必须保留他们的修改。
- 独占 `server/run-executor.mjs` 的执行结果/重试/暂停恢复段、`server/run-store.mjs` 的 action 状态与中断恢复段、必要小型执行效果 helper、自己的 `scripts/test-f06-*.mjs` 和 `reports/F06-retry.md`。旧 `scripts/test-run-engine.mjs` 等有效重试用例需要适配时可改自己相关断言/fixture，但说明规则依据，不能直接删除。
- **不写 Core、run-verifier、客户端、runtime、共享文档或 Git。** 需要 Core 返回结构化真实执行事实时给总控列最小段/接口，由 Core owner 接线；F05 后续存储 IO 与 F06 状态段不重叠，先由总控分配。

## 最小目标

1. 现有 `actionId/taskId/attempt` 复用为操作记录，不新增通用任务平台。开始执行前持久记录意图与 unknown/not_started 状态；有可信回执再更新。模型说“未执行”不能作可重试证据。
2. 失败的 shell/MCP/外部 Agent/不透明引擎步骤默认效果未知，停止自动重试并说明核对办法；只有宿主证明尚未派发、明确只读或有可验证幂等/查询凭据才有界重试。保留现有预算/超时/取消及安全只读重试。
3. 检查暂停、Core 重启恢复、计划编辑和迟到结果是否会把 unknown 又变 pending 自动执行。旧 action/attempt 不能覆盖新状态。不能用提示词让模型自行判断后再次写，冒充已解决重放。
4. 给出能执行的恢复路径：用户核对已发生结果，或通过真正只读的状态查询消除不确定后继续；不把异常核对变成 Goal 启动计划批准。若需要小型 API/UI 接线，先给字段/身份/版本和界面提示方案，由总控协调当前 owner，不能只留下永久无法恢复的 blocked。
5. 同时盘点 verifier 的 command retry 是否也有未知写效果；不擅改该模块，先报告实际触发及最小方案，避免把显式已有测试命令当可无限盲重试。

## 证据与验收

- 用假服务先实际写一次后丢回执，执行器只调用一次；持久存储恢复后仍待核对，不重复写。
- 同 attempt 迟到结果/旧版本结果不会改新任务；取消后完整状态可解释。
- 宿主确认未派发/只读失败正例仍按既有重试预算推进；未知失败不会被 maxRetries 配置覆盖。
- 无幂等/查询能力时明确 unknown，不声称 exactly-once。
- 报告包含真实输入、命令/退出码、未验范围、产物/进程和回退；回退可更保守停止，不能恢复整步盲重放。全部合成数据，不读用户真实 HOME、不调用模型或外部付费工具。

开始先用短消息报最小设计与需要 Core 协作的字段，然后可在独占范围实施；不等与本项无关的原生 UI 验证。

## 执行交接 2026-11-26

总控补充分配 `server/run-verifier.mjs` 命令执行、重试相关段及相应测试。执行者完成状态机、命令持久记录 hooks、版本比对核对 helper 和合成测试；39/39 定向及既有 run-engine 通过。详见 [F06-retry.md](../reports/F06-retry.md)。Core 透传 hooks、用户核对 API/UI 和集成复验仍由总控协调；未完成候选/用户验收，不标记 accepted。

## 集成续接（总控放行）

- 先只读诊断 `test-goal-run-duty-delegation.mjs:878` 暂停后恢复 409：区分真正未知效果与宿主证实未派发。不能删除原有合法恢复断言，也不能绕过 unknown。
- 可新增独立 `src/components/chat/RunEffectReview.tsx`、窄 types/helper 及自己的测试；不写 `RunPanel.tsx`、`useGoalRunStore.ts`、Core，仍由 F02 单写，待显式交接再挂载。
- 核对操作复用 `resolveUnknownEffect`：绑定 profile、run、session、task/criterion、action、attempt、planVersion、goalVersion；过期返回冲突，不继续旧动作。不确定保持暂停。用户明确“这一步已完成”才能完成整个 task，不能由“已有部分效果”推导完成；验证命令的核对不是伪造自动 PASS。
- API 最小建议 `POST /api/runs/:id/effects/review`，宿主鉴权 + getRunForProfile + session 检查 + 版本核对。三项清晰文案，保留原有 resume 流程，不自动批准 Plan、不新增 Goal 启动审批。
- 把 Core 需要传出的可信 not_dispatched/read_only 证据列清楚，只取实际宿主执行事实，不能信模型文字；不透明步骤仍保守 unknown。
- 获得 Core/RunPanel 所有权后补真实 Core HTTP 故障、重启、核对和恢复正反例再交付。独立组件测试不代替接线验证。

## 集成续接交接 2026-11-26

按总控显式移交，Core effects/review、RunPanel 核对组件已窄接，原有真实委派去重断言保留；合成 HOME 集成回归 42/42、组件渲染 2/2、TypeScript 检查通过。测试与余项见 [F06-retry.md](../reports/F06-retry.md) 的集成续接节。交总控审计，未宣称原生候选或用户接受。

## 重规划旁路复修交接 2026-11-26

总控发现 revise/clarify 可绕过 unknown 状态重建计划，重派后已修复入口、等待后 live 检查和计划最终落盘守卫。原 HTTP 反例与 task/verification、四入口、正常修订及迟到落盘扩展均通过；合并回归 45/45。详见 [F06-retry.md](../reports/F06-retry.md) 重规划旁路复修节，交总控审计，不标记用户验收。
