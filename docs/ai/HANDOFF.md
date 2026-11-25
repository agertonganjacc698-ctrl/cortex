# Cortex 当前接手交接

2026-11-26（Asia/Shanghai）· 私有 GitHub 与基础 CI 已接入；BRAND-01 Cortex 自有命名已完成实现与回归，交付 PR #2；下一产品任务是 V01 内容与原生构建输入核验。当前状态看 [STATE](STATE.md)，已验证的工程结果见 [远端核验](reports/ENG-GITHUB-VERIFIED-2026-11-26.md)。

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

1. 接手先 `git status`、核对 HEAD、远端和 [PR #2](https://github.com/agertonganjacc698-ctrl/cortex/pull/2) 的最新检查/合并记录，使用包含 BRAND-01 的最新 main。源码及已验范围见 [执行记录](reports/BRAND-01-2026-11-26.md)。此前工程文档 PR #1 已合并为 e5e1716；不能推送接管前旧 main，也不强推覆盖。
2. 从最新 main 建 `codex/<task>-<name>` 分支领取 [V01](tasks/V01-baseline.md)，复用已建立的源码基线、runtime 准备及构建证据，补完整原生资源与候选输入核验；不重复引入平台或替换运行框架。
3. 根据 V01 的实际内容输入分派 V02–V05；真实模型、桌面副作用与候选安装按具体任务范围执行。每个断点给复现、最小修复和复验标准，按范围估工期。
4. 工程 Backlog：后续工具链维护时更新发出 Node.js 20 弃用警告的固定 Action SHA；本次 runner 已用 Node.js 24 运行且通过，与应用 Node 26 工具链分开。

## 输入、产物与回退

仓库 `/Users/zy/Desktop/cortex`。首次基线保存了接管前未提交产品源码和 runtime；此前工程接入增加配置、runtime CI 准备、修正三个旧测试并更新文档，不声称全部产品代码本轮新写。工程改动见 [本地接管记录](reports/ENG-GITHUB-2026-11-26.md)；本次 BRAND-01 仅统一自有命名、开发入口及当前文档，不替换底层。

- `.cache/engineering-integration-20261125-08a09d45/`：源码归档、manifest、原 Git bundle/状态；deferred-platforms 保存本轮撤回的云平台草稿。
- `.cache/github-runtime-ci/`：隔离副本、下载、构建/测试日志、输入清单、排除的 fixture 副本及分支保护请求；原始附件仍在本机 sources，未上传。
- `/tmp/cortex-brand-01-4DJpwC/`：本次命名调整的隔离核心测试副本与日志；它不是完整桌面候选。旧缓存路径保留，当前构建入口为 `scripts/build-cortex-runtime.mjs`，详见 [来源与入口映射](../RUNTIME-PROVENANCE.md)。
- 当前无持续本地测试服务或授权等待进程。云端 CI 的进度看对应 run；不把已结束的执行窗口列为仍运行。
- 没有清理用户缓存、聊天或旧构建，未停止用户服务、替换安装包或调用真实模型。清理仍需用户另行同意。

回退使用小范围 revert/逐文件恢复，不 reset/clean 覆盖既有产品内容，不删除远端仓库。START/PROJECT/STATE/总规划由总控单独维护；执行者先写自己的报告和任务卡，再由总控核对，测试、实现、候选验收、用户接受分别记录。
