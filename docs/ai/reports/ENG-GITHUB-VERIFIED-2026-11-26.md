# ENG-GITHUB：远端接入核验

2026-11-26（Asia/Shanghai）· 总控集成核验 · 状态 `review_ready`：私有源码仓库和基础 CI 已接入；服务端强制分支保护受套餐限制未启用。不是产品候选验收或用户接受。

## 已验证的交付

| 项目 | 实际证据 |
| --- | --- |
| 私有仓库 | [agertonganjacc698-ctrl/cortex](https://github.com/agertonganjacc698-ctrl/cortex)，ID `1472057959`；创建 HTTP 201，独立读回 private=true、visibility=private；当前账号 admin |
| 完整源码上传 | 本地 `origin` 指向上述私有仓库；工程提交 `bc6f2bfc0223be3688ac7a5d0618987f25297422` 推送 remote main 成功，读回 SHA 完全一致。包含原源码基线 `a8c8db7`，不能将既有产品内容都归为本轮开发 |
| OAuth 授权 | 首次推送因缺 workflow scope 被拒绝；用户通过标准设备流程补授权，原授权进程退出 0；gh auth status 已读回 workflow。未保存 token 或设备码到仓库 |
| 远端 CI | [run 45656801531](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45656801531)，同一 SHA，ci-gate job `139355551636`，completed / success；总控通过 GitHub 连接器独立读取所有 step 和日志 |
| 干净构建 | Node 26.0.0、pnpm 11.20.0；锁定依赖安装、runtime 准备脚本、runtime 构建、前端类型/构建均成功 |
| 确定性回归 | 远端 runtime 准备 **3/3**；Ubuntu 核心套件 **645 项：643 通过、2 跳过、0 失败**。两项为源码中显式限定 macOS 的桌面 Codex 探测及 OS 写入沙箱测试，非本轮删改或临时屏蔽；本机 macOS 同版核心套件 645/645 已通过，见 [本地证据](ENG-GITHUB-validation-2026-11-26.md) |
| 管理文件 | 根 AGENTS、工程规范、CODEOWNERS、PR 模板、STATE、任务卡与 HANDOFF 同版入库；电脑/执行窗口 GPT-6.1 Terra High；Actions 不调用付费模型 |

本次只接 GitHub。Langfuse/Sentry/Upstash 草稿已撤出活动源码，Supabase 不迁移。源码、Prompt/Schema、锁文件和必要 runtime 一起入库；真实会话、上游会话快照、凭据、原始附件、依赖、构建产物及缓存继续排除。

## 分支保护的明确限制

CI 成功后，按准备好的配置一次请求 main 保护：严格必需 ci-gate、管理员适用、PR 流程、禁止强推/删除，单人维护不要求非作者批准。GitHub 返回 **HTTP 403**：`Upgrade to GitHub Pro or make this repository public to enable this feature.` 随后读回 main 的 `protected=false`。

因此，当前 **PR + 最新提交绿色 CI + 人工审核** 是团队执行规范，**不是 GitHub 服务端强制门禁**。不能声称“CI 失败时平台必然禁止合并”或“强推已被服务器阻止”。仓库保持私有；未升级套餐，未转公开，未通过换入口绕过限制。当前限制不阻碍源码管理和自动 CI；如以后要求服务器强制，再单独决定套餐。[GitHub 保护分支说明](https://docs.github.com/en/rest/branches/branch-protection)

## 交付收尾与日常使用

本核验文件、STATE/HANDOFF 和工程规范通过工程分支的文档 PR 同步到 main；该 PR 的最终检查与合并状态以 GitHub 的 [PR 列表](https://github.com/agertonganjacc698-ctrl/cortex/pulls?q=is%3Apr) 和 [Actions](https://github.com/agertonganjacc698-ctrl/cortex/actions) 为准，不预填尚未发生的运行结果。首次源码接管允许空仓库初始推送；后续使用 `codex/<task>-<name>` → PR → 绿色 CI → 审核合并。

当前源码从最新远端 main 接手，不能再使用接管前 `21ce966b`。本轮合并后应将本地 main 快进到 origin/main，不强推、不清理既有文件。工程队列完成后进入 V01，继续核验完整原生构建输入；V02–V05 和用户产品验收不因基础 CI 通过自动完成。

## 遗留项、产物与回退

- P1 / 能力限制：私有仓库强制分支保护未生效，暂按人工流程；原生包与真实模型验证仍属 V01–V05。
- Backlog：固定的部分 Actions 有 Node.js 20 声明弃用警告，本次 runner 已使用 Node.js 24 且通过；应用构建使用的 Node 26.0.0 不受此注记影响。后续工具链维护 PR 再更新 Action SHA，不扩大本次交付。
- 原授权进程已经结束；本轮无持续本地测试服务或监听端口。新 CI 运行属 GitHub 上的短期任务，完成状态看对应 run。
- 保留 `.cache/engineering-integration-20261125-08a09d45/` 及 `.cache/github-runtime-ci/` 的源码备份、下载、日志、隔离副本和排除 fixtures；未删除用户缓存、聊天或旧构建。
- 未运行真实模型，未替换安装包或停止用户服务。回退工程改动使用小范围 revert/逐文件恢复；不 reset/clean 覆盖产品内容，不删除远端仓库。

详细过程见 [远端续办记录](ENG-GITHUB-remote-resume-2026-11-26.md)，此前 [本地接管报告](ENG-GITHUB-2026-11-26.md) 保留其当时阻塞状态，当前接入结论以本报告和 STATE 为准。
