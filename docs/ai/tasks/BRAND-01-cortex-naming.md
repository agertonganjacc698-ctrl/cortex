# BRAND-01：Cortex 自有代码与开发入口命名

2026-11-26 · 状态 review_ready（实现、本地审查及远端回归通过，用户尚未签收）· 执行者 cortex_branding_code / GPT-6.1 Terra High；总控管理范围、公共文档和集成。

用户已确认：统一 Cortex 品牌与自有源码命名，保留现有底层。不是替换引擎或删除上游来源。本任务不改变权限、执行语义、存储或用户数据，不调用真实模型，不清理缓存/聊天/旧构建。

基线：main / e5e17160c1ea6fdd905fb3790432afafd668fe8c，工作区干净，私有 GitHub 与 CI 已接入。任务分支 codex/cortex-branding。Git 可恢复接管输入，不重建产品架构。

## 改动边界

- 自有构建入口统一为 scripts/build-cortex-runtime.mjs，配置/补丁目录 scripts/cortex-runtime/，默认构建缓存 .cache/cortex-runtime；只改名称，不改变补丁字节或完整性校验。
- Cortex 自有扩展的局部 pi 参数/调用变量、日志和开发说明改为 engine/runtime 或 Cortex；Math.PI、真实上游包名/URL、PI_* 环境协议、.pi 兼容路径和第三方许可证保留。
- 保留 runtime 源码、包名、锁定版本、SHA、LICENSE/Copyright 与打包许可证副本；运行时仍基于现有开源组件。
- 同步当前活跃 README、构建文档、任务卡与 CI 引用；历史报告/归档/旧指纹不改写，必要时提供当前入口映射。
- 不全仓机械替换、不重写 Git 历史、不混淆改名与引擎替换。

## 分工

代码执行者（GPT-6.1 Terra High）：scripts 内构建/准备/相关测试及 cortex-runtime README，.github/workflows/ci.yml，server 中自有扩展/相关注释，自己的报告。不得改 runtime/**、server/purge/**、src 中 Math.PI、package 依赖或公共项目文档；不提交/推送。

总控：README、docs 当前产品/构建说明、PROJECT/STATE/HANDOFF/任务卡、第三方来源说明、最终审查和集成。共享文件单一写入；无需另起 Agent 框架或把所有开发文件再搬一遍目录。

## 验证与交付

- 原有 runtime builder 单测与 CI 准备单测经新入口通过，补丁/来源校验值不变。
- Cortex 核心回归通过；源码参数改名不改变扩展注册、能力授权或回调行为。
- 当前调用与文档指向新路径，遗留 pi 引用逐类说明；历史材料不当作当前命令。
- 前端与完整 runtime 构建由现有远端 CI 验证；不在活动 runtime 默认输出路径重建，不替换安装 App。
- 经 PR、最新提交绿 CI、人工审核后合并；私有库强制保护仍受套餐限制。

报告必须记录实际文件范围、验证结果、保留项、未验项和遗留产物。状态从实现完成到候选验收/用户接受分开。

## 本地交回

实现与本地审查已完成：[执行与核验记录](../reports/BRAND-01-2026-11-26.md)。构建器/准备脚本 12/12，隔离核心回归 645/645，额外工作流回归 7/7。总控复核补丁字节和锁定来源不变、当前入口无旧路径、更新文档本地链接可解析。代码提交 `8e033d8` 的远端 runtime/前端构建与回归也通过：核心 643 通过、2 个 macOS 专项跳过、0 失败。交付及最新提交 CI/合并状态见 [PR #2](https://github.com/agertonganjacc698-ctrl/cortex/pull/2)；桌面候选和真实模型仍属于 V01–V05，不列为本次已验。
