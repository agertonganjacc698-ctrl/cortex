# V02 三模式与成果验收核验

2026-11-26 01:38–01:44（Asia/Shanghai）· V02 执行窗口 · [任务卡](../tasks/V02-modes.md)。**有 P0-01 发布阻塞，不能签收 B05；B01/B08/B09 仅部分受控核验，未进行本版候选、真实模型或人工桌面验收。** 测试通过、候选验收和用户接受分别记录；本报告不是后两者。

## 输入、隔离和变更

[OBSERVED] 活动仓库 `/Users/zy/Desktop/cortex`，分支 `codex/v01-v05-verification`，HEAD `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`；接手时 AGENTS、共享 AI 文档及多任务卡已有未提交修改，V01 索引和报告未跟踪，均保留。本窗口仅写本报告和 V02 任务卡；没有改产品源码、权限、数据库、Prompt、Tool Schema 或验收断言，没有切分支、提交或推送。

独立目录 `/tmp/cortex-v02.lzUNguQV`，源码 `source/`。V01 tar SHA-256 `8ce2b8c58880720580251c79eab983dd199bc313ff026d14fc874d8c182fc89a`，manifest SHA-256 `0c30b2d26525ff18bed24a98a04d8f779b842f9e6ca4efa788a6b9ca47f5c0a4`；`shasum -a 256 -c` 均退出 0；`python3 /Users/zy/Desktop/cortex/.cache/v01-baseline-20261126/check-restored.py /tmp/cortex-v02.lzUNguQV/source` 退出 0，5066 项、0 差异，日志 `logs/restore.log`。仅此为源码身份，**没有本轮候选 buildId 或资源指纹**；未复用旧包或安装 App。

准备前阅读 `scripts/ci/prepare-runtime.mjs`、根 package 和 `runtime/AGENTS.md`；脚本下载锁定 catalog、校验后仅修改独立 runtime，执行 npm ci 和离线构建。根目录以隔离 HOME 和专属 store 运行 `pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/cortex-v02.lzUNguQV/pnpm-store`，01:38:41–01:39:24，退出 0，`logs/pnpm.log`。`HOME=/tmp/cortex-v02.lzUNguQV/home npm_config_cache=/tmp/cortex-v02.lzUNguQV/npm-cache node /Users/zy/Desktop/cortex/scripts/ci/prepare-runtime.mjs --root /tmp/cortex-v02.lzUNguQV/source`，01:39:30–01:41:14，退出 0，`logs/runtime.log`。有 npm 配置及弃用警告，未降级或修改断言。

## 验收项与证据

命令均在隔离 `source/` 执行，以 `env -i PATH="$PATH" HOME=/tmp/cortex-v02.lzUNguQV/home TMPDIR=/tmp/cortex-v02.lzUNguQV/tmp` 隔离环境。阅读测试的临时路径、mock、随机本地端口、子进程和清理逻辑后运行；无真实凭据或付费模型。

| 验收 | 结果及实际证据 | 未验与限制 |
| --- | --- | --- |
| B01 普通对话 | [OBSERVED] `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-live-stream.mjs scripts/test-turn-file-evidence.mjs scripts/test-turn-loop-guards.mjs` 退出 0，19/19；`logs/extra.log`。后两套分别检查文件变更证据和预算/空回复保护，属于组件级受控测试。 | 未执行普通聊天端到端文件任务、原会话结果和简单问答无委派；不能据组件测试签收 B01。 |
| B05 按成果验收 | [OBSERVED] `node /tmp/cortex-v02.lzUNguQV/v02-probe2.mjs` 退出 0，`logs/probe2.log`：`file_contains` 对缺失与错误内容均阻塞，外部修复原文件后显式恢复并按原标准通过；相同执行器的 `deliverable_ready` 对不存在的文件和无来源错误判断却完成，见下方 P0-01。`scripts/test-goal-system.mjs` 另用夹具先写 BUG、自动修正 PASS 并复验。 | 判断来源的实际可靠性和最终人工体验未验；现有自动检查不能证明正确性。 |
| B05 人工驳回 | [OBSERVED] 第 1 组的隔离 Core HTTP 测试对预置待验收记录验证通过→completed、驳回→blocked。专属 probe 调用同一 `applyManualReview` 并模拟状态写入、显式恢复执行：`awaiting_review → blocked → awaiting_review`，派发次数保持 1；没有新任务或自动返工。 | probe 的恢复不是完整 HTTP/UI 路径；用户实际修正后端到端交互未验，不能承诺自动返工。 |
| B08 显式 Plan | [OBSERVED] 第 2/3 组中 `test-plan-system.mjs`、`test-plan-goal-logic.mjs` 测试读取允许、业务写入拒绝、v1 过期拒绝、v2 交接执行；第 1 组 `test-run-profile-scoping.mjs` 测试进入 Plan 暂停及显式继续。 | 这些是函数/隔离 Core 夹具，未验同版原生窗口及真实模型工具。 |
| B09 Goal 和事件 | [OBSERVED] 第 2 组检查聊天 Goal 不需内部计划批准、权限与工作区绑定；`extra.log` 中隔离 Core + 受控 JSONL 引擎从 API 发起两步文件任务，31 个事件：首文本 seq 11 早于第一步结束 seq 20，工具 seq 13–16 开始/两次增量/结束，第二步 seq 24–25 写入 `step2.txt` 并经 file_exists/file_contains 通过；测试同时验证零子代理时无伪造事件、重连只重放新事件且不重复执行。 | 引擎模拟工具事件、直接写夹具文件并向内部 API 上报子代理状态；**没有实际创建子代理**，不代表真实模型或原生渲染。测试结束清理该临时产物；事件顺序在日志，单次首活动/有效动作/最终交付的绝对时间和真实 usage 未输出，均未知；测试总耗时不替代交付延迟。 |
| B09 停止和恢复 | [OBSERVED] 第 2/3 组覆盖暂停、继续、持久记录恢复、预算阻塞、取消及 Plan 暂停期间迟到结果；`node /tmp/cortex-v02.lzUNguQV/late-cancel.mjs` 退出 0，`logs/late-cancel.log`：执行中取消后忽略停止的 worker 返回成功，最终 `cancelled`、任务 `cancelled`、无 output/verification。 | 未在重启后的真实文件产物检查与恢复、实际外部进程迟到写入、原生交互及真实模型故障分类上取证；终态未覆盖不等于已撤销外部文件副作用。 |

指定三组命令的实际输出（完整文件列表见任务卡）：

1. `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-chat-review.mjs scripts/test-goal-chat-review-api.mjs scripts/test-run-profile-scoping.mjs`：退出 0，13/13，`logs/test-1.log`。
2. `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-run-engine.mjs scripts/test-goal-system.mjs scripts/test-conversational-goal.mjs scripts/test-plan-system.mjs scripts/test-goal-event-stream-ui.mjs`：退出 0，47/47，`logs/test-2.log`。
3. `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-mode-chip.mjs scripts/test-chat-turn-actions.mjs scripts/test-plan-goal-logic.mjs`：退出 0，38/38，`logs/test-3.log`。

## P0-01：交付自述被当成成果验收

[OBSERVED] 在隔离 workspace 创建直接 Goal，目标是生成 `report.txt` 且包含 `RESULT=PASS`，标准使用 `deliverable_ready`（与 `server/cortex-core.mjs` 的直接 Goal 无有效验收条件 fallback 同形），worker 只返回“已生成并确认正确”的 64 字符文本，**不创建文件**。`v02-probe2.mjs` 运行结束为 `completed`，检查 `passed`，磁盘文件不存在。另一条同类检查输出无来源且明显错误的“地球是平的”，55 字符，也标 `completed`。该复现使用受控 worker、真实 run store/executor/verifier，不声称真实模型一定产生此计划，也不能用该模拟输出估算模型幻觉率。

入口证据：`server/cortex-core.mjs` 的 `generateRunPlan` 规划段在用户及规划器均没有有效 criteria 时为直接 Goal 选 `deliverable_ready`；同段 prompt 对说明、调研、分析类主动建议该类型。`server/run-verifier.mjs` 的 `verifyOne` 在该类型只检查任务全部 completed、输出非空白字符至少 40、可选关键词；`server/run-executor.mjs` 在 verification passed 时写 completed。即使文件目标的规划器被要求优先选择文件检查，fallback 或不恰当的规划输出仍可触发；判断类无需来源也可触发。影响是 B05 核心假完成，阻塞发布验收；不据此推断所有 Goal 都错误。

最小修复范围建议：`server/cortex-core.mjs` 的验收条件落地及 `server/run-verifier.mjs` 的 `verifyOne`／`deliverable_ready` 分支，覆盖新生成及既存弱验收记录，保留用户定义的强验收标准并沿用现有文件/命令检查；只有弱交付就绪证据或无法确定正确性时进入最终人工验收，不把长度作为充分条件。保持 D006/D010、聊天自主执行与现有权限，不引入内部计划批准或看板 Goal。修复后同一真实入口复验缺失文件、错误内容、正确文件，和无来源/有对应来源的判断；人工驳回后再测显式继续与停止边界。具体来源可验证机制仍需总控确定最小实现，不能将模拟来源格式当成事实正确证明。

## 剩余、现场和回退

P0：上述成果假完成由总控独立复现并定为 P0-01，见 [总控审计](V00-control-audit-2026-11-26.md)；P1：本轮无其他经复现项；Backlog：本轮无其他经证实需要单列的非核心问题。D006/D010 与看板入口保持原状，未重做 PR2C/PR3A。模型、工具、验收、预算四类失败尚未全部从真实执行入口分别取证；缺本版原生候选与明确模型授权，真实模型、实际子代理、桌面交互、用户最终验收均未执行。下步由总控审计本报告，建立最小修复与同版复验；B01/B08/B09 补齐上述缺口后再判定。

本任务无持续构建/测试服务进程或端口；`/tmp/cortex-v02.lzUNguQV/` 留存隔离源码、依赖、生成 runtime、专属 probe、测试日志及 probe 产物，供审计，未清理旧缓存、用户数据或安装包。测试引擎可能在专属 `tmp/` 留有测试目录，均属本任务；无不可逆外部副作用。回退仅删除本任务报告及任务卡追加记录和经确认不再需要的专属临时目录，不覆盖他人修改。
