# Cortex 当前接手交接

2026-11-26（Asia/Shanghai）。第一阶段已按GPT-6.1 Terra High实施，但 **F03未整体接受，不能发布**。分支 `codex/phase1-production-hardening`、私有 [Draft PR #4](https://github.com/agertonganjacc698-ctrl/cortex/pull/4)；代码和报告保存为待验候选，未合并、未替换用户App。当前源码/提交以git状态及下列指纹核对，不能从旧HEAD覆盖现场。

- F01/F02/F04/F05/F06/F07接受代码工程范围；原生CSP/窗口/剪贴板、真实模型和用户接受没有由测试替代。
- F03已支持实际受限文件/shell、Goal验收、Profile范围和Subagent共享/真实Git worktree；已授权外部假ACP/Codex/Claude协议有合成正反例。最新总控核心783项：782通过、1非macOS专项跳过、0失败；构建守卫12/12。`5a7f541` 的 Linux CI 10项失败后修正夹具，并修复混合验收中 blocked 被 failed 覆盖导致多一次模型修复的真实问题；`2474e2b` 的远端 CI 已通过（核心762通过/21平台专项跳过/0失败）；最终文档提交的状态从PR最新检查读回，不能混用SHA。完整日志与限制在[总控审计](reports/PHASE1-control-review.md)。
- **不能关闭的问题：** 外部原账号登录（OAuth/钥匙串）不能安全复用，用户是否接受本轮降级尚未答复；MCP、扩展exec、purge/codemode及改写shell前缀当前拒绝；主动setsid脱组后代在engine强杀后仍可能运行。底层测试13通过/1失败原样保留，不能宣称全树停止。临时外部凭据正常收尾可清除，强杀/断电残留未解决。
- 实际desktop源与固定上游runtime功能不等价，后者原本没有purge builtin，不能拿它替换产品。desktop产物 `/tmp/cortex-f03-desktop-check/runtime`，entry SHA `2c67d0461b89c4e4e417017bc4808dad841d3a4092135293b671ba50f628a4d1`；资源 `/tmp/cortex-f03-desktop-stage-final2`、manifest SHA `579e86d772b28d0060c1c52a3941dc527372c7ba3d68ac8730bd76259ea4c2e7`。Core SHA `2f9b27c1777178167c91a3affd36b294e57eab2e1216e056eb34b805b3e7e557`。
- 上条 final2 是混合验收优先级修复前的真实运行证据。最新资源 `/tmp/cortex-f03-desktop-stage-ci` 已重新生成并通过 `--check`；内置 `core/desktop-build-manifest.json` SHA `badbce5f7aa18bb73025af9a93d857af264c124ce23e1258b881d312f38e1b6b`。源码与 stage 的 run-verifier SHA 同为 `f7810316a1688205aa285295cba9bdb196a81012534faf164135ef79d74c56f9`；该补修定向61/61及最新783项核心已测。资源检查仍不是原生App验收。
- 子窗口已交报告；总控维护共享文档/Git，运行时/helper由f01_client，Core/外部/Subagent由f01_server，verifier由f06_retry，真实链/fixture由f01_tests负责。后续先补F03原登录/MCP/工具兼容，再补同版原生验收；整树停止按既定F11接手、联动F09/F12，未解决前不承诺强停后零残留。不因阶段节点重做F01，也不把F03扩成新权限/凭据或系统常驻平台。
- 无真实模型/付费CLI调用、真实凭据/用户会话读取、安装包替换或用户缓存/聊天清理。本轮合成HOME、日志、构建资源保留；当前无本轮持续测试服务。清理仍需用户另行同意。

以下为前序规划与交付追溯，历史“仅文档”不是当前授权。

## 先读与生效边界

AGENTS → [START](START.md) → [PROJECT](PROJECT.md) → [STATE](STATE.md) → 分配的任务卡。架构/里程碑见 [总规划](PLAN-GOAL-AGENT-DELIVERY.md)，产品标准见 [ACCEPTANCE](ACCEPTANCE.md)，日常 PR 见 [工程规范 v2](../AGENT_ENGINEERING_GUIDE.md)。

- 只接 GitHub + Actions + AGENTS；Langfuse/Sentry/Upstash 草稿已撤出活动源码，Supabase 不接入，沿用 SQLite/JSON 与现有鉴权。
- 电脑操作、新执行窗口用 GPT-6.1 Terra High，Actions 不调用付费模型；superpowes/superpowers 禁用。
- 产品决定不变：普通/只读 Plan/自主 Goal 分开；主 Agent 按需自执行或调度专业 Profile、Subagent、授权外部 Agent。Profile 的外调禁止与内部 A→B→A 同时保留，临时专家团复用 Profile。
- Bot 按已安排任务工作，手动启动，有有效任务才在 App 退出后保留后台；按成果类型验收。工程接入不等于产品签收。

## 前序 GitHub 交付追溯

前序 V01–V06 交付代码提交 `6e6550f58006d862d983c26be27eb6012f9ec475`，只包含 37 项已审核源码/测试/管理文件。[CI 45672382138](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45672382138) 已成功：运行时准备守卫 12/12、运行时及前端构建、核心 661 通过/2 macOS 专项跳过/0 失败。最终文档提交须再次查看 [PR #3](https://github.com/agertonganjacc698-ctrl/cortex/pull/3) 最新检查；不要沿用旧 SHA 绿灯直接合并。分支保持 private；未改分支保护套餐限制。

前序品牌交付：用户确认 D013，仅改 Cortex 自有命名，继续复用底层。任务卡见 [BRAND-01](tasks/BRAND-01-cortex-naming.md)，来源及命名边界见 [运行时来源说明](../RUNTIME-PROVENANCE.md)。代码由 cortex_branding_code（6.1 Terra High）执行，总控审查并维护公共文档；代码提交 `8e033d8` 已通过本地测试及 [远端 CI](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45663062453)。最新提交与合并状态看 [PR #2](https://github.com/agertonganjacc698-ctrl/cortex/pull/2)，这些结果不代替桌面或用户验收。

| 项目 | 当前证据 |
| --- | --- |
| 仓库 | [agertonganjacc698-ctrl/cortex](https://github.com/agertonganjacc698-ctrl/cortex)，ID 1472057959，private=true；origin 已配置 |
| 源码 | 首次完整源码基线 a8c8db7；初始上传 main 的工程提交 bc6f2bfc0223be3688ac7a5d0618987f25297422，独立读回一致；后续文档通过 PR 同步 |
| Actions | [首次 CI](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45656801531) completed/success；runtime 与前端构建通过；Ubuntu 核心 643 通过、2 个 macOS 专项跳过、0 失败。本机 macOS 645/645，runtime 准备 3/3 |
| 分支保护 | 配置 API 返回套餐限制 403，main protected=false；PR + 最新提交绿 CI + 人工审核为当前流程，未由服务端强制。仓库不改公开，不自动购买套餐 |
| 授权 | workflow scope 已补齐；原设备授权进程退出 0，无需重复授权，不在文档保存 token/设备码 |
| 原生/模型验收 | 尚未完成，仍按 V01–V05 验证；不能拿普通 CI 当同版桌面或真实模型验收 |

历史 T/PR 批次仅代表当时范围；最新决策和上述远端结果覆盖早期“未建库/等待授权”的现场记录。后续 PR/合并状态看 [GitHub PR](https://github.com/agertonganjacc698-ctrl/cortex/pulls?q=is%3Apr) 和 [Actions](https://github.com/agertonganjacc698-ctrl/cortex/actions)，不要把旧任务号当真实 GitHub PR 编号。

## 前序评估的下一步（已由本轮授权接替）

ASSESS-02 当时明确先出清单，不开始业务修改；当前实施授权和窗口以本文顶部及 STATE 为准。原计划从 [F01–F17](PRODUCTION-REMEDIATION-CHECKLIST.md) 建窄范围任务卡；旧 A/B 编号只作来源映射，不双重派工。F01/F02/F03 关闭控制面与最小隔离，F04–F07 补保存、损坏、未知效果和真实回答；随后接权威聊天、真实断线恢复、同 Profile 并行、全树预算、Core/Bot 恢复。只加 token 不关闭 P0；并行不能退回全 Profile 串行，局部迁库/池化没有预先批准为技术路线。实际窗口/会话/身份、授权与共享资源边界先读 PROJECT D015–D017。

三只读子代理已结束，总控新增一次 output-gate 纯函数验证，无 Core/模型/原生运行或残留进程。参考清单的“40 字假完成”和“test:runs 未进 CI”等已纠正；新增事实多为静态观察，修复卡须补受控证据。抽样次数/完成率目标仍是待候选卡确认的建议，不能把用户认可范围当成接受全部数字或具体数据库方案。

上一轮 V01–V06 固定产品提交 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`，任务分支 `codex/v01-v05-verification`。V01 快照与全部首轮模块报告已收回，总控独占公共上下文与 Git 集成。具体回报和验收规则已写入 STATE；旧 worktree `/Users/zy/.claude/jobs/03b6b0a6/tmp/g1-worktree` 的历史输入为 `21ce966`，不是当前产品输入，不修改或清理。

V01 源码基线已经总控独立审计通过，见 [报告](reports/V01-baseline.md) 与 [索引](baselines/v01-2026-11-26.json)；后续窗口从归档各自恢复，不直接共写 `.cache/v01-baseline-20261126/restored`。V02/V03 隔离运行时均已完成；V05 已放行准备，其他修复复用自己的已准备副本，不并发重构建。B12 完整候选尚未签收。

最新修复：[R01](tasks/R01-goal-verification.md) 已阻断弱自述自动完成，绑定最终确认的版本与完整验收快照；[R02](tasks/R02-dynamic-dependencies.md) 已让原待执行下游等待新必要子任务。两者经总控独立复验、同一混合快照及代码提交远端门禁，见 [总控审计](reports/V00-control-audit-2026-11-26.md)。R01 两例测试覆盖误报已纠正并实际补测；不能引用早期报告冒充最终证据。V05 入口对照已收回，只确认宿主自动装配差异，不冒充真实模型效果。

1. 接手先 `git status`、核对 HEAD、远端和 [PR #3](https://github.com/agertonganjacc698-ctrl/cortex/pull/3) 的最新检查/合并记录，使用包含本轮修复的最新 main；若 PR 尚未合并，先沿其交付分支完成门禁。BRAND-01 的 PR #2 与工程文档 PR #1 属前序交付，不能代替本轮输入。不能推送接管前旧 main，也不强推覆盖。
2. 不重做已通过的 V01/R01/R02/V06。接手先读 PR #3 最新 CI/合并状态：未合并则完成该门禁；已合并从最新 main 领取下一张最小实施卡。不要只从旧 f6a838a 新建工作树遗漏本轮修复。
3. 先按 ASSESS-01 新证据建立身份/隔离和保守恢复任务，完成前不以旧 M3 排程跳过 P0。后续 M3 后台/补跑按现有任务状态接线；V05 装配差异先验实际影响。V04 原 scratch 夹具仍缺历史生产者证据，不升级为真实会话丢失。原生候选需同版指纹，真实模型/安装操作按具体范围执行。
4. 工程 Backlog：后续工具链维护时更新发出 Node.js 20 弃用警告的固定 Action SHA；本次 runner 已用 Node.js 24 运行且通过，与应用 Node 26 工具链分开。

## 输入、产物与回退

仓库 `/Users/zy/Desktop/cortex`。首次基线保存了接管前未提交产品源码和 runtime；此前工程接入增加配置、runtime CI 准备、修正三个旧测试并更新文档，不声称全部产品代码本轮新写。工程改动见 [本地接管记录](reports/ENG-GITHUB-2026-11-26.md)；本次 BRAND-01 仅统一自有命名、开发入口及当前文档，不替换底层。

- `.cache/engineering-integration-20261125-08a09d45/`：源码归档、manifest、原 Git bundle/状态；deferred-platforms 保存本轮撤回的云平台草稿。
- `.cache/github-runtime-ci/`：隔离副本、下载、构建/测试日志、输入清单、排除的 fixture 副本及分支保护请求；原始附件仍在本机 sources，未上传。
- `/tmp/cortex-brand-01-4DJpwC/`：本次命名调整的隔离核心测试副本与日志；它不是完整桌面候选。旧缓存路径保留，当前构建入口为 `scripts/build-cortex-runtime.mjs`，详见 [来源与入口映射](../RUNTIME-PROVENANCE.md)。
- `.cache/v01-baseline-20261126/`：本轮固定源码归档/清单；`.cache/v00-audit-20261126/`：总控正反复验、提交清单；`/tmp/cortex-v06-integration-20261126/`：最终混合副本、manifest、663 项日志与前端产物。其他 V/R 临时目录看各自报告，均不进入源码提交。
- `.cache/assess-01-root-20261126/`：本轮合成 HTTP/SSE 探针；`/tmp/cortex-assess-root-glogg886` 与 `/tmp/cortex-assess-http-root-s3Aysi`：总控独立失败反例和日志。三窗口各自目录见 ASSESS 报告；仅合成数据，无真实凭据，产物保留。原生/浏览器利用链、真实模型效果和跨平台隔离尚未验收。
- 前序评估结束时无持续测试服务；本轮 F03 仍在执行，临时进程以负责人当次报告为准。云端 CI 看对应 run，不把已结束窗口列为仍运行。
- 没有清理用户缓存、聊天或旧构建，未停止用户服务、替换安装包或调用真实模型。清理仍需用户另行同意。

回退使用小范围 revert/逐文件恢复，不 reset/clean 覆盖既有产品内容，不删除远端仓库。START/PROJECT/STATE/总规划由总控单独维护；执行者先写自己的报告和任务卡，再由总控核对，测试、实现、候选验收、用户接受分别记录。
