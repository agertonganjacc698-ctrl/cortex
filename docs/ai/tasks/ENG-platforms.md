# ENG-GITHUB：私有工程管理接入

2026-11-26 · 状态 `review_ready`（私有源码与 CI 已验证；强制保护受套餐限制） · 总控负责公共文件、源码基线与最终集成。

## 生效范围

用户最新决定仅接 GitHub，且必须私有；GitHub Actions 做确定性构建/测试，AGENTS 管理编码边界。Langfuse、Sentry、Upstash 的临时接入代码及依赖已撤出活动源码，Supabase 不接入。旧 ENG-OBS/REDIS/UI 报告保留追溯，不能当作当前功能。电脑操作与新执行窗口使用 GPT-6.1 Terra（High）；不使用 6 Luna。

缓存、聊天和既有构建清理未获批准。本任务不调用真实模型、不替换安装包、不停止用户服务、不上传私人会话。

## 基线与范围

修改前来源为 `main` / `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc` 加既有未提交源码。可恢复输入在本机忽略目录 `.cache/engineering-integration-20261125-08a09d45/`：`source-before.tar.gz`、逐文件 `manifest.json`、`git-status.txt`、`history-before.bundle`。归档覆盖现有源码/runtime，排除已安装依赖和用户主目录数据，不等于原生候选验收。

活动改动限于 Git/CI 配置、工具链声明、三个与现有实现失配的测试、工程文档。runtime 源码首次纳入版本管理；兼容补丁只应用于隔离 CI 副本。产品运行源码中的云平台草稿已恢复到上述输入，草稿移至忽略备份中的 `deferred-platforms/`。

## 执行分工与结果

| 子任务 | 责任范围 | 实际结果 |
| --- | --- | --- |
| 输入审查 | 待上传清单、会话 DB 与原始附件排除、敏感模式分类 | 原始附件、62 个上游 DB fixture 文件与 3 个 JSONL 会话快照留本地；不上传 node_modules/dist/缓存；模板/合成测试命中已分类 |
| runtime CI | 新增 scripts/ci 两个文件；隔离安装与构建 | 准备测试 3/3；runtime 构建、根依赖安装、前端构建通过，见运行时报告 |
| 核心复验 | 同步三处测试修正，移出隔离副本的排除 fixture | `pnpm verify:core` 645/645，见验证报告；未改活动业务源码 |
| GitHub 账号端 | GPT-6.1 Terra High 执行窗口；私有库、上传与远端核验 | 私有属性和源码 SHA 已读回，Actions 成功；保护配置因套餐限制返回 403，当前人工约束 PR/绿色 CI |
| 公共规范与交接 | 总控单独写 AGENTS/guide/START/PROJECT/STATE/HANDOFF | 已收口 GitHub-only；最终提交与远端状态见总报告 |

## DoD 与下一步

- [x] 可恢复源码备份与上传排除规则。
- [x] CI 配置、固定工具链、PR 模板、CODEOWNERS、协作入口。
- [x] 隔离本地构建与核心回归证据。
- [x] 私有仓库创建成功并读回 `private=true`，证据见 [续办报告](../reports/ENG-GITHUB-remote-resume-2026-11-26.md)。
- [x] 完整源码提交上传，远端 Actions 对 bc6f2bfc0223be3688ac7a5d0618987f25297422 通过，见 [远端核验](../reports/ENG-GITHUB-VERIFIED-2026-11-26.md)。
- [x] 核实私有库保护规则支持：PUT 返回 403，protected=false；已明确人工 PR/绿色 CI 约束。
- [ ] 服务端强制分支保护未启用，属于当前套餐能力限制，不宣称已实现。

下一步：通过文档 PR 同步最终工程记录，按最新提交绿 CI 再合并；后续领取 V01 原生构建输入核验。保持仓库 private，不自动购买套餐，不将上述基础 CI 当产品签收。

证据：[远端核验](../reports/ENG-GITHUB-VERIFIED-2026-11-26.md)、[接管前阶段报告](../reports/ENG-GITHUB-2026-11-26.md)、[runtime 准备](../reports/ENG-GITHUB-runtime-2026-11-25.md)、[最终本地复验](../reports/ENG-GITHUB-validation-2026-11-26.md)。遗留本任务隔离副本、下载与日志位于 `.cache/github-runtime-ci/`，未清理。
