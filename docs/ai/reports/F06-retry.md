# F06 未知执行效果与重试交接

2026-11-26，执行者 f06_retry，任务卡 `tasks/F06-uncertain-effect-retry.md`；开始和结束均为 Asia/Shanghai 当日。分支 `codex/phase1-production-hardening`，HEAD `73af954ca7902193825c1b9c207d1c49c485560d`。当前工作区包含 F02、F04 和总控的并行未提交改动；本任务没有提交、切分支或修改这些改动。

## 实际改动

- `server/run-executor.mjs`：先持久化步骤意图 `not_started`，派发前持久化 `unknown`；不透明失败默认停止，只有宿主结构化 `effectEvidence.kind` 为 `not_dispatched` 或 `read_only` 才在预算内重试。暂停、取消、陈旧运行、迟到结果保留未知效果，恢复不能自动重放。验收命令通过 hooks 保存 `verificationActions`，已成功的同版本结果可复用；修正周期变化时不复用旧成功，转人工验收。
- `server/run-store.mjs`：重启时保留未知效果和次数；阻止通过计划合并删除或改写未核对步骤；新增 `resolveUnknownEffect`，按 action、attempt、计划及目标版本比对核对结果。`completed` 仅表示用户确认整步完成；对于命令转人工验收，不自动通过；`not_applied` 允许重试；`uncertain` 保持未知。核对只能在暂停、阻断或待批准状态执行。
- `server/run-verifier.mjs`：不再因命令失败或超时自动重试，只有宿主 `isReadOnlyCommand` 回调客观证明只读才允许预算内重试，模型 criteria 的字段不授权；提供 beforeCommand/onCommandResult 接口。失败的命令即使有非零退出码也可能已写，执行器保留 unknown。
- `scripts/test-f06-retry.mjs` 新增合成 HTTP 写后断连、重启、核对、只读/未派发重试、暂停/取消和验收命令写后超时等测试；`scripts/test-run-engine.mjs` 对原有中断断言改为 unknown，原重试正例添加宿主安全事实；原写 marker 的验收测试改断言只执行一次，纯 `exit 7` 与 `sleep 5` 测试提供精确的宿主只读判定。未删除有效测试。

## 验证

- `node --check server/run-store.mjs`、`node --check server/run-executor.mjs`、`node --check server/run-verifier.mjs`：退出 0。
- 独立合成 HOME，`node --test scripts/test-f06-retry.mjs scripts/test-run-engine.mjs > /tmp/cortex-f06-tests-final.log 2>&1`：退出 0，39 项通过。HTTP 服务仅监听本机临时端口并已关闭；命令验收写入临时工作区，测试文件和临时目录保留。
- `git diff --check -- server/run-store.mjs server/run-executor.mjs server/run-verifier.mjs scripts/test-run-engine.mjs`：退出 0。
- 早期一次回归运行旧断言 26/34 通过、8 项失败，原因是旧断言要求未知步骤重放或未授权命令重试；按上述规则更新后复验 39/39。此前一轮 shell 临时 HOME 赋值可能展开为空，最终复验使用单独赋值，代码路径为合成数据，没有调用模型或付费 CLI。

## 交付边界与下一步

实现和测试完成，尚非集成验收或用户接受。Core 当前 verify wrapper 必须透传 `beforeCommand`、`onCommandResult`；否则验收命令没有持久记录。Core 必须提供经过现有用户身份/权限验证的核对 API 和界面：提交 runId、taskId 或 criterionId、actionId、attempt、planVersion、goalVersion、resolution（`completed` / `not_applied` / `uncertain`），调用 store helper，失败冲突拒绝；文案分别为整步已完成、确认未执行允许重试、仍不确定保持暂停。Core 的其他计划/目标修改入口也须核查不能丢弃未知记录。`effectEvidence` 只允许宿主根据客观派发事实填写，不从模型文本或 criteria 获得。完成接线后须做真实 HTTP API、UI 和跨进程重启复验。

独立 verifier 调用者若未传 hook 仍可执行命令，集成方必须接线；未经接线不能声称跨重启安全。仅使用假服务、命令和临时数据，未验真实模型、MCP、外部 Agent、原生候选或桌面用户流程，也不声称 exactly-once。生成测试日志在 `/tmp/cortex-f06-*.log`，临时 HOME、工作区和数据目录位于 `/tmp/cortex-f06-*`；本任务无持续服务，未清理用户数据。回退应保留 unknown 停止策略和操作记录，仅在总控核对文件归属后回退本任务相关差异，不恢复整步盲重试。

## 集成续接及最终交接（2026-11-26）

总控显式移交 Core 的 effects/review 路由与 RunPanel 窄挂接；上述“尚未接线”属于续接前状态。新增 `POST /api/runs/:id/effects/review`，沿用宿主 HTTP 鉴权与 Profile 过滤，校验 session、task/criterion、action、attempt、计划及目标版本；等待执行器空闲，冲突返回 409。核对 `uncertain` 保持原状态，`completed` 仅在用户确认整步完成时记录，命令转人工验收；`not_applied` 只在用户核对确认未执行时允许随后显式恢复。核对本身不恢复、批准或启动。`RunEffectReview.tsx` 通过 RunPanel 在当前 Profile/会话展示三种核对选择；执行记录来自权威 run，组件错误可见。

Core 的失败证据仅在 Profile 不匹配、工作区无效/越权、授权作用域失效导致尚未 spawn，或 spawn 自身失败且没有 child PID 时给 `not_dispatched`。没有将模型文字或 Profile 配置单独视为引擎全程只读证据；不透明引擎保持 unknown。verifier hooks 已由 Core 透传；其只读重试接口仍只接受宿主函数的客观判定，Core 暂无通用命令只读认证器，因而默认不自动重试。

原 duty-delegation 5A 在暂停前写业务工作区标记，不能视为未派发；夹具改用外部测试 trace 信号，操作者确认 step 1 的报告仍在且 step 2 的目标结果未发生，先验证普通恢复 409，再经真实核对 API 提交 `not_applied` 并显式恢复，原 beta 只派发一次与 mailbox dedupe 两条断言保留。该合成场景故意把实际业务写入放在恢复之后，不将已有写入误称未发生。

最终验证：

- 独立合成 HOME，`node --test scripts/test-f06-core-http.mjs scripts/test-f06-retry.mjs scripts/test-run-engine.mjs scripts/test-goal-run-duty-delegation.mjs`：退出 0，42/42 通过，日志 `/tmp/cortex-f06-integrated-final.log`。Core HTTP 假引擎实际写入后无回执退出，配置两次重试仍仅一次，普通恢复 409；跨 Profile 404、错误 session/attempt/版本 409、无宿主令牌 401 均实际检查。Core 重启场景使用预置 in-flight 合成状态并真实启动、重启 Core，不冒称对真实运行进程实施断电。
- `node --test scripts/test-f06-ui.mjs`：退出 0，2/2 通过，服务端渲染检查三种文案、命令转人工验收和运行中不显示；首次运行因 pnpm 非直接依赖无法解析 esbuild 失败，改为从已安装 Vite 的依赖位置解析后通过。
- `./node_modules/.bin/tsc --noEmit`：退出 0；`node --check server/cortex-core.mjs` 和所修改服务端文件通过；限定文件 `git diff --check` 退出 0。

新增文件 `scripts/test-f06-core-http.mjs`、`scripts/test-f06-ui.mjs`、`src/components/chat/RunEffectReview.tsx`；改动还包含受控路由、引擎启动前证据、store 的核对 scope 比对、RunPanel 窄挂接和现有 duty-delegation 夹具。Core 和 RunPanel 含其他执行者并行改动，交付审计须按段检查，不能整文件回退。测试 Core 和其假进程已退出，无本任务持续服务；HTTP 重启测试保留 `/tmp/cortex-f06-core-*` 合成目录，日志和其他 `/tmp/cortex-f06-*` 产物保留。无真实凭据、模型或付费 CLI。

待总控审计共享文件、核对所有计划/目标编辑路径与 UI 集成并组织完整回归；真实桌面/原生候选、真实模型和用户整版验收未进行。测试通过和实现候选不等于用户接受。回退仅针对本任务独占段及新增文件，保留 unknown 记录与保守停止策略；不得回到整步盲重放。

## 重规划旁路复修（2026-11-26）

总控复现 `revise` 对带未知效果的 blocked run 返回 200 并启动规划，计划生成可用 `mergePlanTasks([], ...)` 取代原记录；原始反例日志 `/tmp/cortex-f06-root-replan-before.log`。执行者本轮复验旧行为同样为 200，日志 `/tmp/cortex-f06-repro.log`。总控重新分配后，仅在 Core 重规划/目标与计划编辑段补统一 `hasUnresolvedRunEffect`，覆盖运行中任务、task action unknown 和 verificationAction unknown。`revise`/`clarify` 等待 executor 空闲、重新读取 live 后拒绝（409）；Goal 与 Plan 编辑同样在空闲后拒绝，写入谓词再检查，避免通过重置或目标修改掩盖待核对效果。

计划生成开始前与模型返回后都检查 unknown；遇到未知记录将运行阻断并保留旧计划，最终三个计划落盘谓词也重新检查，防止迟到写入覆盖。没有引入新的任务状态机。`scripts/test-f06-replan-guard.mjs` 是总控新建的 HTTP 反例，本轮扩展：unknown task 和 unknown verificationAction 各测 revise、clarify、Goal 编辑、Plan 编辑均为 409 且记录不丢失；干净 run 的四个入口均返回 200；重规划过程中注入 unknown 模拟迟到状态，验证最终 blocked 且旧 action 存续。

独立合成 HOME，`node --test scripts/test-f06-replan-guard.mjs scripts/test-f06-core-http.mjs scripts/test-f06-retry.mjs scripts/test-run-engine.mjs scripts/test-goal-run-duty-delegation.mjs scripts/test-f06-ui.mjs`：退出 0，45/45，通过日志 `/tmp/cortex-f06-guard-final.log`。`node --check server/cortex-core.mjs` 和本轮涉及文件 `git diff --check` 均退出 0。全部为隔离 Core 与假引擎；运行进程已结束，合成测试目录与日志保留，未读真实凭据或调用模型。待总控审计共享 Core 差异及最终集成；未做原生候选、真实模型或用户验收。回退仅针对本次守卫需保留至少同等的未知效果阻断，不应恢复重规划覆盖未知记录。
