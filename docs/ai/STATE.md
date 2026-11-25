# Cortex 当前工程状态

2026-11-26（Asia/Shanghai）· 总控维护。当前用户授权：以 GPT-6.1 Terra High 子窗口分批执行 V01–V05，向总控回报，由总控审计、按证据验收并组织最小修复；不做大重构。`superpowes/superpowers` 禁用。

## 当前结论

- 本轮审计产品输入固定为 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`；交付分支 `codex/v01-v05-verification`。V01 内容基线经总控独立重建归档、逐项核对 5,066 个文件后通过；索引 [v01-2026-11-26.json](baselines/v01-2026-11-26.json)。V02–V05 首轮及补证均已收回。R01/R02 实现经总控审查和独立复验，V06 开始同一混合快照的集成门禁。B12 完整候选尚未通过。最多三个模块窗口同时执行，重构建错峰，重叠源码不并写。

- [BRAND-01](tasks/BRAND-01-cortex-naming.md) 实现与回归完成：按用户 D013 统一 Cortex 自有源码、开发入口和文档命名，保留第三方底层、协议与版权。代码提交 `8e033d8` 的 [远端 CI](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45663062453) 全部通过：构建器/准备脚本 12/12，runtime 与前端构建通过，核心 643 通过、2 个 macOS 专项跳过、0 失败；本机核心 645/645、额外工作流 7/7。交付为 [PR #2](https://github.com/agertonganjacc698-ctrl/cortex/pull/2)，最新提交检查及合并记录以该 PR 为准；用户尚未签收，产品候选另验。见 [执行记录](reports/BRAND-01-2026-11-26.md)。

- **私有 GitHub 已接入**：[agertonganjacc698-ctrl/cortex](https://github.com/agertonganjacc698-ctrl/cortex)。初始工程提交 `bc6f2bfc0223be3688ac7a5d0618987f25297422` 已上传 main，独立读回 SHA 与 private 属性。
- **远端 ci-gate 已通过**：[run 45656801531](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45656801531)。锁定依赖、runtime 准备/构建、前端构建通过；Ubuntu 核心测试 643 通过、2 个 macOS 专项跳过、0 失败。macOS 本地同版 645/645，runtime 准备 3/3。完整核验见 [远端核验报告](reports/ENG-GITHUB-VERIFIED-2026-11-26.md)。
- **强制分支保护未生效**：GitHub 对私有库配置返回套餐限制 HTTP 403，main 的 protected=false。当前以 PR、最新提交绿 CI、人工审核约束协作，不宣称服务器强制拦截；保持 private，未购买套餐。
- 本轮只接 GitHub；Langfuse/Sentry/Upstash 草稿及新增依赖已撤回，Supabase 未接入。工程规范和最终交接通过文档 PR 同步，实际合并状态看 GitHub。
- 产品 V01–V05 未签收，未运行本轮真实模型或原生候选验收，不能由 CI 通过推断产品可发布。
- 电脑操作与新执行窗口继续用 GPT-6.1 Terra High；Actions 不调用付费模型；superpowes/superpowers 禁用。
- 首次源码基线 `a8c8db7` 保存了接管前大量既有产品改动；接手使用最新远端 main，不能误用旧 `21ce966b`。可恢复旧输入在 `.cache/engineering-integration-20261125-08a09d45/`，其用途不等于 V01 候选验收。
- 缓存、聊天、旧构建清理未获批准，未删除。最新入口：[HANDOFF.md](HANDOFF.md)，共享状态仍由总控单独写入。

## 本轮队列

| 任务 | 状态 | 负责人/窗口 | 依赖 | 本轮实际进展 / 下一步 |
| --- | --- | --- | --- | --- |
| [R01 Goal 弱验收假完成](tasks/R01-goal-verification.md) | `review_ready` | Cortex R01：修复 Goal 弱验收假完成；GPT-6.1 Terra High；chat `01a213d3-1d4e-7921-9ba4-e441fa8d4ad9` | V02/总控 P0-01 复现 | 弱验收及版本绑定已独立复验。原报告误报两项覆盖已纠正，最终 API/客户端 4/4 补验；混合门禁和远端 CI 待 V06。 |
| [R02 动态子任务依赖](tasks/R02-dynamic-dependencies.md) | `review_ready` | 沿用 V03 窗口；GPT-6.1 Terra High；chat `01a213c9-83c4-7f91-ba45-90535edc768a` | 总控独立确认 P1-01 | 局部实现和 44/44 定向通过；总控 2/2 独立复验，汇总 PASS、无返工，失败仍 blocked。总控已接核心入口，待 V06。 |
| [V06 集成回归与私有交付](tasks/V06-integration.md) | `in_progress` | 既有 GitHub 执行窗口；GPT-6.1 Terra High；chat `01a21380-93ba-7c73-b4dd-f12f5c80df12` | R01/R02 收回与总控审查 | 同一混合快照 663/663、前端构建通过，总控独立核对 5,067 项输入。现进入显式白名单提交与私有 PR，最新远端 CI 待验证。 |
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

- 窗口需回执任务 ID、产品提交、可写范围、验证目录和报告路径。共同要求读 PROJECT D001–D014、自己的验收项与必要历史报告，不把整个历史目录塞进每个窗口。
- V01–V05 首轮只核验；各自可写任务卡、同名报告、任务专属隔离验证材料。总控独占 STATE/PROJECT/总规划/HANDOFF 和 Git 集成；无具体修复卡分配时不修改共享业务源码。已确认问题转 R01/R02，当前允许两处不重叠源码并行：R01 写验收/Core review/对应 UI 与测试，R02 只写执行器动态依赖和新测试；核心入口现由 R01 写，R02 不碰。新源码与 f6a838a 审计分开记录。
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

本轮已确认 **P0-01 弱交付验收假完成**，R01 首轮行为已修复并经总控复验；验收请求缺版本绑定也已 HTTP 复现，追加同卡最小修复后再接受。**P1-01 动态依赖缺失**造成过早汇总与无效返工，转 R02。M3 的条件后台/补跑按既定需求补接线；上下文资料遗漏需入口证据后定具体改动。证据与限制见 [总控审计](reports/V00-control-audit-2026-11-26.md)，不因发现组件缺口重建底座。

权限越界、数据泄漏、严重假完成或失控循环一旦在核心路径复现，立即优先处置。P1 聚焦完整候选、模式/验收、动态协作和 Bot 任务存活；上下文遗漏影响核心交付时同样优先。微观优化与非核心长尾进入 Backlog。

日期按已查实范围估算。V01 给出环境/构建输入阻塞；V02–V05 每发现明确断点就给改动范围、受影响验收、实现与复验工作量区间，允许独立修复先推进，不等全部调查结束。总控汇总关键路径及并行资源后给日期，当前不承诺整版工期。

## 历史入口

被替代的 [R2 时代 STATE 原文](archive/STATE-2026-11-25-R2.txt) 已原样归档；其“等待 R2 后再开始目标 UI”不是当前指令。历史报告不覆盖重写。最新产品决定见 [PROJECT.md](PROJECT.md)，当前里程碑见 [工程规划](PLAN-GOAL-AGENT-DELIVERY.md)。
