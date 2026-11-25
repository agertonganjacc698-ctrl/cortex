# Cortex 当前接手交接

2026-11-26（Asia/Shanghai）· 总控已派发 GPT-6.1 Terra High 子窗口并审计。V01 基线通过，V02–V05 首轮及补证已收回；R01/R02 已独立复验，V06 正做混合快照门禁与交付准备。当前负责人、窗口和证据看 [STATE](STATE.md)。私有 GitHub 与 BRAND-01 已完成工程接入，不能替代本轮产品核验。

## 先读与生效边界

AGENTS → [START](START.md) → [PROJECT](PROJECT.md) → [STATE](STATE.md) → 分配的任务卡。架构/里程碑见 [总规划](PLAN-GOAL-AGENT-DELIVERY.md)，产品标准见 [ACCEPTANCE](ACCEPTANCE.md)，日常 PR 见 [工程规范 v2](../AGENT_ENGINEERING_GUIDE.md)。

- 只接 GitHub + Actions + AGENTS；Langfuse/Sentry/Upstash 草稿已撤出活动源码，Supabase 不接入，沿用 SQLite/JSON 与现有鉴权。
- 电脑操作、新执行窗口用 GPT-6.1 Terra High，Actions 不调用付费模型；superpowes/superpowers 禁用。
- 产品决定不变：普通/只读 Plan/自主 Goal 分开；主 Agent 按需自执行或调度专业 Profile、Subagent、授权外部 Agent。Profile 的外调禁止与内部 A→B→A 同时保留，临时专家团复用 Profile。
- Bot 按已安排任务工作，手动启动，有有效任务才在 App 退出后保留后台；按成果类型验收。工程接入不等于产品签收。

## GitHub 真实状态

当前品牌交付：用户确认 D013，仅改 Cortex 自有命名，继续复用底层。任务卡见 [BRAND-01](tasks/BRAND-01-cortex-naming.md)，来源及命名边界见 [运行时来源说明](../RUNTIME-PROVENANCE.md)。代码由 cortex_branding_code（6.1 Terra High）执行，总控审查并维护公共文档；代码提交 `8e033d8` 已通过本地测试及 [远端 CI](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45663062453)。最新提交与合并状态看 [PR #2](https://github.com/agertonganjacc698-ctrl/cortex/pull/2)，这些结果不代替桌面或用户验收。

| 项目 | 当前证据 |
| --- | --- |
| 仓库 | [agertonganjacc698-ctrl/cortex](https://github.com/agertonganjacc698-ctrl/cortex)，ID 1472057959，private=true；origin 已配置 |
| 源码 | 首次完整源码基线 a8c8db7；初始上传 main 的工程提交 bc6f2bfc0223be3688ac7a5d0618987f25297422，独立读回一致；后续文档通过 PR 同步 |
| Actions | [首次 CI](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45656801531) completed/success；runtime 与前端构建通过；Ubuntu 核心 643 通过、2 个 macOS 专项跳过、0 失败。本机 macOS 645/645，runtime 准备 3/3 |
| 分支保护 | 配置 API 返回套餐限制 403，main protected=false；PR + 最新提交绿 CI + 人工审核为当前流程，未由服务端强制。仓库不改公开，不自动购买套餐 |
| 授权 | workflow scope 已补齐；原设备授权进程退出 0，无需重复授权，不在文档保存 token/设备码 |
| 原生/模型验收 | 尚未完成，仍按 V01–V05 验证；不能拿普通 CI 当同版桌面或真实模型验收 |

历史 T/PR 批次仅代表当时范围；最新决策和上述远端结果覆盖早期“未建库/等待授权”的现场记录。后续 PR/合并状态看 [GitHub PR](https://github.com/agertonganjacc698-ctrl/cortex/pulls?q=is%3Apr) 和 [Actions](https://github.com/agertonganjacc698-ctrl/cortex/actions)，不要把旧任务号当真实 GitHub PR 编号。

## 下一步

本轮固定产品提交 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`，任务分支 `codex/v01-v05-verification`。V01 快照与全部首轮模块报告已收回，总控独占公共上下文与 Git 集成。具体回报和验收规则已写入 STATE；当前旧 worktree `/Users/zy/.claude/jobs/03b6b0a6/tmp/g1-worktree` 仍在 `21ce966`，不是本轮产品输入，不修改或清理。

V01 源码基线已经总控独立审计通过，见 [报告](reports/V01-baseline.md) 与 [索引](baselines/v01-2026-11-26.json)；后续窗口从归档各自恢复，不直接共写 `.cache/v01-baseline-20261126/restored`。V02/V03 隔离运行时均已完成；V05 已放行准备，其他修复复用自己的已准备副本，不并发重构建。B12 完整候选尚未签收。

最新范围变化：总控独立复现 Goal 弱验收假完成及旧确认批准新版，见 [总控审计](reports/V00-control-audit-2026-11-26.md)；[R01](tasks/R01-goal-verification.md) 首轮弱验收行为已通过复验，现补 review 版本绑定。[R02](tasks/R02-dynamic-dependencies.md) 沿原 V03 窗口修已证实的动态依赖缺失，仅写 run-executor 与新测试，不与 R01 文件重叠。V05 继续用 f6a838a 做入口对照，不混用修复。总控复验后按 PR 最新 CI 集成；原生与模型验收另取证。

1. 接手先 `git status`、核对 HEAD、远端和 [PR #2](https://github.com/agertonganjacc698-ctrl/cortex/pull/2) 的最新检查/合并记录，使用包含 BRAND-01 的最新 main。源码及已验范围见 [执行记录](reports/BRAND-01-2026-11-26.md)。此前工程文档 PR #1 已合并为 e5e1716；不能推送接管前旧 main，也不强推覆盖。
2. 不重做 V01。接收 R01/R02 的源码与报告，独立复现正反例，核对最终混合快照并执行核心门禁/前端构建，再建立私有 PR。代码、测试、规划与交接同版。
3. V04 原 scratch 夹具缺历史生产者证据，不把失败升级为真实会话丢失，也不扩大跨工作区恢复。M3 后台/补跑按现有任务状态小步接线；V05 装配差异补入口证据后定局部修复。原生候选需新建任务和同版指纹，真实模型/安装操作按具体范围授权。
4. 工程 Backlog：后续工具链维护时更新发出 Node.js 20 弃用警告的固定 Action SHA；本次 runner 已用 Node.js 24 运行且通过，与应用 Node 26 工具链分开。

## 输入、产物与回退

仓库 `/Users/zy/Desktop/cortex`。首次基线保存了接管前未提交产品源码和 runtime；此前工程接入增加配置、runtime CI 准备、修正三个旧测试并更新文档，不声称全部产品代码本轮新写。工程改动见 [本地接管记录](reports/ENG-GITHUB-2026-11-26.md)；本次 BRAND-01 仅统一自有命名、开发入口及当前文档，不替换底层。

- `.cache/engineering-integration-20261125-08a09d45/`：源码归档、manifest、原 Git bundle/状态；deferred-platforms 保存本轮撤回的云平台草稿。
- `.cache/github-runtime-ci/`：隔离副本、下载、构建/测试日志、输入清单、排除的 fixture 副本及分支保护请求；原始附件仍在本机 sources，未上传。
- `/tmp/cortex-brand-01-4DJpwC/`：本次命名调整的隔离核心测试副本与日志；它不是完整桌面候选。旧缓存路径保留，当前构建入口为 `scripts/build-cortex-runtime.mjs`，详见 [来源与入口映射](../RUNTIME-PROVENANCE.md)。
- 当前无持续本地测试服务或授权等待进程。云端 CI 的进度看对应 run；不把已结束的执行窗口列为仍运行。
- 没有清理用户缓存、聊天或旧构建，未停止用户服务、替换安装包或调用真实模型。清理仍需用户另行同意。

回退使用小范围 revert/逐文件恢复，不 reset/clean 覆盖既有产品内容，不删除远端仓库。START/PROJECT/STATE/总规划由总控单独维护；执行者先写自己的报告和任务卡，再由总控核对，测试、实现、候选验收、用户接受分别记录。
