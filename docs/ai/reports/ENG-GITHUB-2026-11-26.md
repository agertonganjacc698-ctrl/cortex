# ENG-GITHUB：私有工程管理接入记录

> 后续状态：私有仓库、源码上传与远端 CI 已完成；分支强制保护受套餐限制。最新证据见 [远端核验](ENG-GITHUB-VERIFIED-2026-11-26.md)。以下保留接管阶段原始记录，不再作为当前阻塞状态。

2026-11-26（Asia/Shanghai）· 总控集成；来源 [ENG 任务卡](../tasks/ENG-platforms.md)。当前为**本地配置与验证完成，远端接入阻塞**，不是产品验收或用户接受。

## 范围与输入

用户将平台范围收口为 GitHub；仓库必须 private。电脑操作/新执行窗口使用 GPT-6.1 Terra High，Actions 不调用付费模型。此前 Langfuse/Sentry/Upstash 临时接入已撤出活动源码，新增 SDK 与锁文件变动恢复到接管前版本；草稿保存在被忽略的 `deferred-platforms/`。Supabase 未接入。

接管前分支 `main`，HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`，版本 `1.1.48`，109 个原跟踪文件；当前大量产品代码来自既有未提交内容，不能算成本轮实现。可恢复备份 `.cache/engineering-integration-20261125-08a09d45/` 包含源码归档、9,452 文件 manifest（约 132.6 MB 内容）、原 Git bundle 与状态；排除已安装依赖及用户主目录数据。当前工程分支 `codex/github-engineering`。

## 实际改动

| 范围 | 改动与目的 |
| --- | --- |
| Git 输入 | `.gitignore` 纳入 runtime 源码，继续排除依赖/编译/安装包/缓存；排除上游会话 DB/JSONL fixture 和原始用户附件，内容本机保留 |
| 工具链与 CI | package 固定 pnpm 11.20.0、Node 26.x，workflow 使用 Node 26.0.0；固定 Action SHA、只读 token、45 分钟超时、同分支取消旧运行；执行锁定安装、runtime 恢复、前端构建、核心回归 |
| runtime 准备 | `scripts/ci/prepare-runtime.mjs` 及测试；受控恢复 catalog、校验来源与既有桌面补丁，仅在隔离目录构建，不改活动 runtime |
| 三处测试 | Profile 列表期望补实际缺省 `name`；数据 URL fixture 补 Profile capabilities 导入；UI 断言保留防卡顿目的，移除要求恢复旧 filter 动画的条件 |
| 工程管理 | CODEOWNERS、PR 模板、AGENTS、工程规范 v2、README 入口及 START/PROJECT/STATE/HANDOFF/任务卡；v1 保留归档并失效标注 |

首次提交意在保存完整当前源码。此前产品文件和图标的大量变更属于已有工程，本轮没有重新实现它们。

## 验证证据

| 验证 | 实际结果 | 证据 |
| --- | --- | --- |
| runtime 准备单测 | 退出 0，3/3；覆盖隔离、危险归档条目和补丁空操作拒绝 | [最终复验](ENG-GITHUB-validation-2026-11-26.md)，`.cache/github-runtime-ci/prepare-runtime-validation-2026-11-26.log` |
| runtime 干净恢复与构建 | 退出 0，恢复 44 个 catalog 文件，offline build 成功 | [runtime 报告](ENG-GITHUB-runtime-2026-11-25.md)，`prepare-final.log`；后续补丁 hash 检查另有真实父 Git fixture 与单测 |
| 根锁定依赖安装 | `pnpm install --frozen-lockfile` 退出 0 | `pnpm-install.log`；未在每次文档编辑后重复安装 |
| 前端类型/构建 | `pnpm build` 退出 0；大 chunk 提示仍在 | `frontend-build.log`；前端及依赖未因最终三处测试修正改变 |
| Cortex 核心回归 | `pnpm verify:core` 退出 0，645/645，0 失败/跳过/取消 | [最终复验](ENG-GITHUB-validation-2026-11-26.md)，`verify-core-validation-2026-11-26.log` |
| 上传排除检查 | node_modules、缓存、生成物、原始附件和会话 DB/JSONL 快照不进入候选清单 | `.gitignore` 与首次提交前清单核对；未删除原文件 |
| GitHub / Actions | **未通过 / 未执行**：创建未成功，目标 GET 404；无远端 Actions 运行 | CLI 创建曾 504/空 JSON；原浏览器校验失败；6.1 Terra 执行窗口只读再次确认 404，浏览器不可用 |

最终拟上传源码复验：补回两份 shim、移出另外 3 个 JSONL 会话快照并同步当前文档后，`pnpm verify:core` 再次退出 0，645/645，日志 `.cache/github-runtime-ci/verify-core-publication-final-2026-11-26.log`。这次复验只因拟提交输入集合改变而执行。源码清单（5,061 个现存文件，约 67.5 MB）记录在 `.cache/github-runtime-ci/publication-inputs-2026-11-26.json`；该本机清单用于审查，最终源码版本以 Git 提交为准。

上述结果是本机隔离运行，不是 Ubuntu Actions、完整上游测试、原生桌面或真实模型效果验收。原先 630 项中 3 处旧 fixture/断言失败；修正导入后整个文件正常加载，因此最终计数增加到 645。没通过删除失败用例来获得绿色结果。

最终清单另外排除 3 个 upstream JSONL 会话 fixture，仅上游对应测试引用，Cortex 脚本/业务代码未引用。隔离副本的这些文件移入本任务 excluded-fixtures 保留；不改活动 runtime。发布前对照源码时补回副本遗漏的两份受版本管理的 purge 依赖 shim，除 loader 的预期兼容补丁外，活动源码与隔离副本一致。

输入审查中的密钥模式命中来自合成安全测试、模板占位符和 upstream 的一次性 localhost 测试证书；未发现已确认的真实凭据。该检查不是无泄漏的绝对保证。首次 Git 历史仅一个旧提交，文本高置信模式未命中，历史二进制未做语义审查。二进制当前纳入的是产品图标/资源；原始用户 ZIP/PNG 与数据快照另行排除。

## 提交、远端与下一步

本地完整源码基线保存在 `codex/github-engineering`，首次源码提交为 `a8c8db7`，摘要 `chore: capture Cortex source baseline and GitHub engineering workflow`；后续文档提交沿同一工程分支记录。尚未连接 origin 或推送；只有成功读回目标为 private 后才上传。私有库创建后以该确切提交实跑 Actions，核实保护规则支持并配置 `ci-gate`；不支持时记录人工约束，不把规则文档当服务端生效证据。

电脑操作执行窗口已按用户指定创建，标题“Cortex 私有 GitHub 接入”，模型 GPT-6.1 Terra High；该窗口报告 IAB/Chrome 不可用且仓库仍 404，任务已结束，不是仍在后台重试。没有请求购买套餐或将仓库公开。

## 产物、回退与未验项

保留 `.cache/engineering-integration-20261125-08a09d45/`、`.cache/github-runtime-ci/`；隔离副本的数据库 fixture 已移入本任务 `excluded-fixtures/`，活动源数据未清理。输入审查曾触及六个 SQLite shm 文件，已从接管前归档恢复原字节和时间戳；后续只读检查使用 immutable 模式。

没有本任务已知仍运行的测试进程或服务端口；没有模型调用、用户会话上传、旧缓存删除、已安装 App 替换或服务停止。未完成 GitHub 私有创建/上传、远端 CI、保护规则、原生候选、真实模型和用户验收。

回退基于归档逐文件核对，仅恢复本轮的工程配置/测试/文档；不使用整仓 reset 或 clean 覆盖既有未提交产品。V01–V05 保持原产品核验状态，当前 GitHub 创建阻塞不意味着需要重构产品。
