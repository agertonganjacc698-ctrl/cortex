# Cortex 当前工程状态

2026-11-26（Asia/Shanghai）· 总控维护。当前用户授权：从 F01 开始，以 GPT-6.1 Terra High 子窗口按依赖执行第一阶段 F01–F07，由总控审计、验收与交接；保留原链路，不做大重构。`superpowes/superpowers` 禁用。

## 当前结论

- **第一阶段仍未整体完成，F03未签收。** 分支 `codex/phase1-production-hardening`，私有 [Draft PR #4](https://github.com/agertonganjacc698-ctrl/cortex/pull/4)，未合并/发布。F01/F02/F04/F05/F06/F07接受代码工程范围。F03支持面已接线；最新本机核心783项：782通过/1非macOS专项跳过/0失败。正式desktop运行时与内置Node的真实工具/子代理/worktree链、构建守卫12/12和独立资源stage已有证据，不等于原生/真实模型验收。`5a7f541` 的 Linux CI 10项失败已逐项处理，`2474e2b` 远端CI已通过：核心762通过/21平台专项跳过/0失败；其中发现真实混合验收的阻塞优先级问题并修复。独立底层沙箱测试13通过/1真实失败：脱组后代仍可能继续运行和写工作区。MCP/特殊扩展与原外部账号登录存在明确降级，用户取舍待答，不能据整体回归绿灯关闭P0。详见[总控审计](reports/PHASE1-control-review.md)。
- 最新 [ASSESS-02 参考清单对照与颗粒度对齐](tasks/ASSESS-02-checklist-alignment.md) 已形成 [F01–F17 改造执行清单](PRODUCTION-REMEDIATION-CHECKLIST.md) 和[逐项对照](reports/ASSESS-02-checklist-comparison.md)，文档 `review_ready`，业务 `not_started`。用户 Q1–Q4 已确认保留原链路、同身份多聊天独立推进、切聊天继续、授权跟具体任务；已记 PROJECT D015–D017。该项“仅清单”属于前序任务记录，本轮新授权已开始 F01 实施。新增量化评测建议、局部迁库/池化方案均不能视为已接受决定。
- 前序 [ASSESS-01 生产级评估](tasks/ASSESS-01-production.md) 为 `review_ready / proposed`：[综合方案](PRODUCTION-ARCHITECTURE-ASSESSMENT.md)、[总控证据](reports/ASSESS-01-control-audit.md)、[官方来源](reports/ASSESS-01-sources.md) 已保存。产品输入为已合并 PR #3 的 `36f8b8c`，分支 `codex/production-architecture-assessment`。三个 GPT-6.1 Terra High 窗口完成分项核查，总控独立复验关键反例；仅有文档与合成探针，没有业务改造、提交或推送。新目标方案不自动覆盖既有产品决定。
- **本轮新增发布阻塞 ASSESS P0-01：本机控制面认证不完整。** 合成密钥经未鉴权 localhost 来源读取已复现，普通公网 Origin 对照被拒；未读取真实凭据。整步不确定效果重试、损坏存储覆盖、预算计量、Core 换代事件和同会话覆盖有受控证据。必须优先关闭身份/凭据/最小执行隔离边界，再推进原 M3/M4；本轮没有把原生、模型或跨平台验收记为通过。

- 上一轮 V01–V06 审计输入固定为 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`；交付分支 `codex/v01-v05-verification`。V01 内容基线经总控独立核对 5,066 个文件通过；[基线索引](baselines/v01-2026-11-26.json)。V02–V05 首轮及补证已收回，真实断点转 R01/R02 并通过总控独立复验；V06 同一混合快照核心 663/663、前端构建通过。代码提交 `6e6550f58006d862d983c26be27eb6012f9ec475` 的 [远端 CI](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45672382138) 成功，核心 661 通过、2 个 macOS 专项跳过、0 失败，运行时准备/构建和前端通过。交付为 [私有 PR #3](https://github.com/agertonganjacc698-ctrl/cortex/pull/3)，文档收尾提交的最新 CI 与合并状态以该 PR 为准；不以旧提交检查代替新检查。
- 总控于 2026-11-26 接受 R01/R02 的代码工程范围及 V06 的本地/代码提交门禁，不等于 B01–B13 整体通过、B12 原生候选或用户签收。下一阶段依 [总规划的执行切片](PLAN-GOAL-AGENT-DELIVERY.md#首轮核验后的执行切片2026-11-26) 推进；最多三个窗口并行、重叠源码单写。

- [BRAND-01](tasks/BRAND-01-cortex-naming.md) 实现与回归完成：按用户 D013 统一 Cortex 自有源码、开发入口和文档命名，保留第三方底层、协议与版权。代码提交 `8e033d8` 的 [远端 CI](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45663062453) 全部通过：构建器/准备脚本 12/12，runtime 与前端构建通过，核心 643 通过、2 个 macOS 专项跳过、0 失败；本机核心 645/645、额外工作流 7/7。交付为 [PR #2](https://github.com/agertonganjacc698-ctrl/cortex/pull/2)，最新提交检查及合并记录以该 PR 为准；用户尚未签收，产品候选另验。见 [执行记录](reports/BRAND-01-2026-11-26.md)。

- **私有 GitHub 已接入**：[agertonganjacc698-ctrl/cortex](https://github.com/agertonganjacc698-ctrl/cortex)。初始工程提交 `bc6f2bfc0223be3688ac7a5d0618987f25297422` 已上传 main，独立读回 SHA 与 private 属性。
- **远端 ci-gate 已通过**：[run 45656801531](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45656801531)。锁定依赖、runtime 准备/构建、前端构建通过；Ubuntu 核心测试 643 通过、2 个 macOS 专项跳过、0 失败。macOS 本地同版 645/645，runtime 准备 3/3。完整核验见 [远端核验报告](reports/ENG-GITHUB-VERIFIED-2026-11-26.md)。
- **强制分支保护未生效**：GitHub 对私有库配置返回套餐限制 HTTP 403，main 的 protected=false。当前以 PR、最新提交绿 CI、人工审核约束协作，不宣称服务器强制拦截；保持 private，未购买套餐。
- 本轮只接 GitHub；Langfuse/Sentry/Upstash 草稿及新增依赖已撤回，Supabase 未接入。工程规范和最终交接通过文档 PR 同步，实际合并状态看 GitHub。
- V01 仅接受源码基线；V02–V05 产品链路尚未整体签收，未运行本轮真实模型或原生候选验收，不能由 CI 通过推断产品可发布。
- 电脑操作与新执行窗口继续用 GPT-6.1 Terra High；Actions 不调用付费模型；superpowes/superpowers 禁用。
- 首次源码基线 `a8c8db7` 保存了接管前大量既有产品改动；接手使用最新远端 main，不能误用旧 `21ce966b`。可恢复旧输入在 `.cache/engineering-integration-20261125-08a09d45/`，其用途不等于 V01 候选验收。
- 缓存、聊天、旧构建清理未获批准，未删除。最新入口：[HANDOFF.md](HANDOFF.md)，共享状态仍由总控单独写入。

## 本轮队列

| 任务 | 状态 | 负责人/窗口 | 依赖 | 本轮实际进展 / 下一步 |
| --- | --- | --- | --- | --- |
| [F01 管理接口认证](tasks/F01-control-plane-auth.md) | `accepted`（代码工程）；原生待验 | 总控；f01_server / f01_client / f01_tests，GPT-6.1 Terra High | 7d74051 规划与 36f8b8c 产品 | [总控独立门禁](reports/F01-control-review.md)：核心 708/708、前端/Rust 检查通过；真实浏览器/原生未验，不作发布验收。F01 不代替 F02/F03。 |
| [F02 任务范围授权](tasks/F02-task-scoped-authority.md) | `accepted`（代码工程）；原生待验 | 总控；f01_server / GPT-6.1 Terra High | F01 | 定向12/12、Kanban52/52、runtime/前端/stage通过；总控混合760/760。[实施报告](reports/F02-implementation.md)、[总控记录](reports/PHASE1-control-review.md)。Core/runtime已移交F03。 |
| [F04 保存失败可见](tasks/F04-chat-save-failure.md) | `accepted`（代码工程）；原生待验 | 总控；f01_client / GPT-6.1 Terra High | F01 客户端接线 | [总控审计](reports/F04-control-review.md)：26/26 定向与相关回归；保留待保存内容/删除意图，Profile 同 envelope 隔离，8秒请求超时与真实确认。原生 UI/剪贴板未验；F08 CAS另项。 |
| [F06 未知效果不重放](tasks/F06-uncertain-effect-retry.md) | `accepted`（代码工程）；原生待验 | 总控；f06_retry / GPT-6.1 Terra High | F01 + F02身份 | 状态/核对API/UI已接；总控replan旁路和恢复接口误报已修。定向45/45、旧五组22/22、总控独立9/9与完整760/760；无真实模型/原生验收。 |
| [F05 损坏状态保护](tasks/F05-storage-corruption.md) | `accepted`（代码工程）；候选待验 | 总控；f05_storage / GPT-6.1 Terra High | 73af954 + F06 状态字段 | helper、runs/conversations/Bot/session-map接线完成；总控9/9，见[总控记录](reports/PHASE1-control-review.md)。旧Bot兼容假设/原生/实际断电另列，未称发布通过。 |
| [F03 工具进程隔离](tasks/F03-tool-process-boundary.md) | `in_progress`（不接受整体交付） | 总控；f01_client runtime/helper、f01_server Core/外部、f06_retry verifier、f01_tests 真实链 / GPT-6.1 Terra High | F02已移交 | 工具/Goal/子代理/真实Git worktree及外部假协议已接并局部验证；原账号登录/MCP等兼容仍未关闭；脱组后代停止的证据交F11并联动F09/F12，不在本片引入系统常驻服务。详见[总控记录](reports/PHASE1-control-review.md)，不关闭P0。 |
| [F07 真实失败输出](tasks/F07-truthful-output.md) | `accepted`（代码工程）；候选待验 | 总控；f05_storage / GPT-6.1 Terra High | Core不重叠输出段 | 取消清空/隐藏补催，六类Core假引擎正反例由总控复验；真实模型/原生未验。 |
| [ASSESS-02 对照与执行清单](tasks/ASSESS-02-checklist-alignment.md) | `review_ready` | 总控；三个只读 GPT-6.1 Terra High 子代理 | ASSESS-01、参考清单、Q1–Q4 | 逐项对照、遗漏补充和 17 项执行清单已写；业务未实施，后续另建 F 项窄范围卡。用户确认的是范围与颗粒度，不是代码已验收。 |
| [ASSESS-01 生产级评估](tasks/ASSESS-01-production.md) | `review_ready` | 总控；A11/A12/A13 为 GPT-6.1 Terra High | 已合并 PR #3 / 36f8b8c | 四阶段综合方案、三个分项报告与总控复验已完成；设计为 proposed，原生/真实模型未验。A1/A2a/A2b/A3 为建议下一批，尚未启动业务修改。 |
| [R01 Goal 弱验收假完成](tasks/R01-goal-verification.md) | `accepted` | 总控验收；原 6.1 Terra High 窗口 `01a213d3-1d4e-7921-9ba4-e441fa8d4ad9` | V02/总控 P0-01 复现 | 2026-11-26 接受局部代码修复：弱验收、当前版本/快照确认及正反例通过；测试误报已纠正并纳入 663 项混合回归和代码提交远端 CI。原生/用户另验。 |
| [R02 动态子任务依赖](tasks/R02-dynamic-dependencies.md) | `accepted` | 总控验收；原 V03 / 6.1 Terra High 窗口 `01a213c9-83c4-7f91-ba45-90535edc768a` | 总控独立确认 P1-01 | 2026-11-26 接受最小依赖修复：44/44 定向、总控正反复验与混合/远端门禁通过；未将全部协作链判定完成。 |
| [V06 集成回归与私有交付](tasks/V06-integration.md) | `accepted` | 总控验收；既有 GitHub / 6.1 Terra High 窗口 `01a21380-93ba-7c73-b4dd-f12f5c80df12` | R01/R02 收回与总控审查 | 2026-11-26 接受同版混合回归及代码提交门禁；私有 PR #3 已建立。文档最终提交/合并的实时状态仍查 PR，原生/模型未验。 |
| [BRAND-01 Cortex 自有命名](tasks/BRAND-01-cortex-naming.md) | `review_ready` | 总控；cortex_branding_code / GPT-6.1 Terra High | GitHub main e5e1716 | 实现、本地审查和远端构建/回归通过，交付 PR #2；未替代产品候选或用户签收。 |
| [ENG-GITHUB 私有工程管理](tasks/ENG-platforms.md) | `review_ready` | 总控；6.1 Terra High 执行窗口 | 私有库与基础 CI 已验证 | 上传与远端 CI 完成；套餐不支持强制保护，限制已记录。文档 PR 同步最终状态；未代替用户签收。 |
| 规划与文档治理 | `review_ready` | 总控 | 用户已授权 | 产品决定保持；工程规范、范围变化、验证与交接已更新。 |
| [V01 当前内容基线与构建输入](tasks/V01-baseline.md) | `accepted` | Cortex V01：内容基线与构建输入核验；GPT-6.1 Terra High；chat `01a213c2-d985-7fe2-91b6-a3862a57b2c5` | 固定产品提交 f6a838a | 总控于 2026-11-26 接受源码快照/输入清单；5,066 项独立复验通过。仅基线验收，不代表 B12 或用户签收。 |
| [V02 三模式与成果验收](tasks/V02-modes.md) | `review_ready` | Cortex V02：三模式与成果验收核验；GPT-6.1 Terra High；chat `01a213c9-559e-7aa0-8ec2-fff5c6f73a87` | V01 已通过；原生验收需同版候选 | 报告交回：98 项指定 + 19 项补充受控测试通过；总控确认 P0-01，转 R01。B01/B05/B08/B09 未整体签收。 |
| [V03 协作与共同任务契约](tasks/V03-coordination.md) | `review_ready` | Cortex V03：协作与共同任务契约核验；GPT-6.1 Terra High；chat `01a213c9-83c4-7f91-ba45-90535edc768a` | V01 已通过；复用 V02 验收口径 | runtime 准备完成，受阻组 30/30 通过；总控确认动态必要子任务令原汇总提前运行，转 R02。原生与真实工具型 Subagent 未验。 |
| [V04 Bot 任务与条件后台](tasks/V04-bot.md) | `review_ready` | Cortex V04：Bot 任务与条件后台核验；GPT-6.1 Terra High；chat `01a213c9-b37e-7f41-b50c-aeb99098752f` | V01 已通过 | 首轮 47 项模块 + 9 项升级通过；总控复验恢复/去重组件现象，M3 缺接线。旧 scratch 键缺历史生产者证据，暂不能认定真实旧会话丢失；原测试失败保留。 |
| [V05 上下文与学习闭环](tasks/V05-context-learning.md) | `review_ready` | Cortex V05：上下文与学习闭环核验；GPT-6.1 Terra High；chat `01a213d2-cc94-72a0-9be1-93127c4091e5` | V01；复用 V02/V03 可信任务证据 | runtime 准备完成，35/35 记忆及 26/26 压缩通过；入口装配差异已由总控复验，尚未证明实际核心任务失败，B02/B03/B07 未整体验收。 |

GitHub 强制保护的套餐限制不等于产品 P0；不以新增 SaaS 或公开仓库绕开。V01 内容基线确认后，V02–V05 可按文件范围并行核查；候选运行必须同版。测试通过、实现完成、候选验收、用户接受分别记录，不把执行代理的自报升级为签收。

## 执行与审计规则

- 窗口需回执任务 ID、产品提交、可写范围、验证目录和报告路径。共同要求读 PROJECT D001–D017、自己的验收项与必要历史报告，不把整个历史目录塞进每个窗口。
- V01–V05 首轮只核验；各自只写任务卡、同名报告和隔离材料。已确认问题另建 R01/R02 卡，按不重叠源码范围实施；总控接核心测试入口并集成。现各模块源码写入已结束，后续修改须新卡分配，不以旧 owner 字段继续占写。总控独占 STATE/PROJECT/总规划/HANDOFF 和 Git 集成，新源码与 f6a838a 审计分开记录。
- 子窗口交付必须含逐项结果、实际命令与退出码、日志/产物、未验原因、P0/P1 的真实影响及最小修复建议、残留进程和下一步。发现核心越权、泄漏、失控或假完成，立即停止该失败场景并回报；其余独立检查继续。
- 总控独立审查关键调用链/断言，复验会改变决策的失败样例。报告验收、代码合并、同版候选验收、用户接受分别记录；不再用“测试全绿”代替产品链路达标。
- 未有证据的理论风险、Prompt 文字、长尾工具参数和微观优化只入 Backlog。真实桌面/模型条件不足时列清所缺条件，并继续不受影响的核验。

## 现有变更批次

| 批次 | 可以沿用的历史证据 | 当前签收缺口 |
| --- | --- | --- |
| [PR1 候选](reports/PR1-desktop-candidate.md) | 隔离旧候选、包内 Core/Pi、受控模型的普通/Plan/Goal；历史构建标识可追溯 | 不含后续全部修复，未完成真实桌面/线上模型/子代理完整验收；原报告 no-go。 |
| [PR2A](reports/PR2A-desktop-reproducibility.md) / [PR2A2](reports/PR2A2-runtime-inputs.md) | 复制 runtime 的一致性；后续干净锁定的通用上下文子集 | 完整桌面 runtime、内置扩展/资源与同版候选仍待闭环；子集通过不代表整包通过。 |
| [R1](reports/T003-4-R1-gemini.md) / [R2](reports/T003-4-R2-gemini.md) / [PR2B](reports/PR2B-handoff-review-authorization.md) | 外调身份、Profile 派生限制、交接人工写授权的隔离修复报告 | 合法路径、原生 IPC 与最新候选回归待验。 |
| [PR2C](reports/PR2C-kanban-goal-entry.md) | 新建 Kanban Goal UI 收口，保留普通卡片与旧数据 | 最新候选交互待验。 |
| [PR3A](reports/PR3A-goal-chat-review.md) | 聊天最终人工验收；驳回 blocked | 驳回后继续不保证自动重做；实际修正和同标准复验待查。 |
| [PR3C](reports/PR3C-handoff-task-trace.md) / [PR3C2](reports/PR3C2-handoff-provenance.md) | 验收映射、可信内部来源、当前 attempt 核查 | 真实任务的回传、旧尝试隔离及总目标验收待验。 |
| 历史 T001–T008 | 见各任务/报告的原始范围与当时测试 | 不能直接算作本版核心链路已签收。 |

## 优先级和排程

上一轮 V00 的 **P0-01 弱交付验收假完成及旧确认绑定**由 R01 修复并接受代码工程范围；**P1-01 动态依赖缺失**由 R02 修复并接受。本轮 ASSESS 的风险 ID 属于新的评估，不代表这些旧问题复发；引用时带报告前缀。旧 Bot scratch 夹具缺历史生产者依据，不据此扩大恢复权限。旧轮证据见 [V00 总控审计](reports/V00-control-audit-2026-11-26.md)。

本轮按用户新授权实施 [F01–F17 清单](PRODUCTION-REMEDIATION-CHECKLIST.md) 的第一阶段，使用 F 项新卡派工。先 F01/F02/F03 的控制面、任务授权与最小隔离；F04–F07 在不冲突文件范围内补保存、损坏、未知效果和真实回答。F08/F09 建状态与重附，F11 准入后开放 F10 真正同 Profile 并行，再接 F12–F15 的 Core/Bot 恢复和必要上下文；F16 随修复补门禁，F17 同版验收。旧 A/B 编号的映射写在清单，不能重复派工。ASSESS-01 容量区间未覆盖所有本轮新增范围，须在隔离可行性与共享写盘点后重估，不承诺一周完成或固定发布日期。

权限越界、数据泄漏、严重假完成或失控循环一旦在核心路径复现，立即优先处置。P1 聚焦完整候选、模式/验收、动态协作和 Bot 任务存活；上下文遗漏影响核心交付时同样优先。微观优化与非核心长尾进入 Backlog。

日期按已查实范围估算。V01 给出环境/构建输入阻塞；V02–V05 每发现明确断点就给改动范围、受影响验收、实现与复验工作量区间，允许独立修复先推进，不等全部调查结束。总控汇总关键路径及并行资源后给日期，当前不承诺整版工期。

## 历史入口

被替代的 [R2 时代 STATE 原文](archive/STATE-2026-11-25-R2.txt) 已原样归档；其“等待 R2 后再开始目标 UI”不是当前指令。历史报告不覆盖重写。最新产品决定见 [PROJECT.md](PROJECT.md)，当前里程碑见 [工程规划](PLAN-GOAL-AGENT-DELIVERY.md)。
