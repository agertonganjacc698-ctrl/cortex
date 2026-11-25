# V06：本轮混合快照回归与私有 GitHub 交付

2026-11-26 · 总控创建 · GPT-6.1 Terra High。使用已有 GitHub 执行窗口，当前只授权隔离回归及自身报告；提交/推送按总控后续明确的文件清单执行，不自行合并。

## 输入和范围

工作区 `/Users/zy/Desktop/cortex`，分支 `codex/v01-v05-verification`，HEAD `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。本轮 V01–V05 固定该旧产品输入核验，R01/R02 为经总控独立复验后的新改动。先读 START/PROJECT/STATE/HANDOFF、R01/R02 报告和总控审计，不从旧 GitHub 对话假设当前工作树干净或品牌任务仍在实施。

R01/R02 源码已收回。总控向 `scripts/verify-core.mjs` 加入 R02 的新测试入口；核对报告列出的文件哈希，核心入口以新集成值为准。隔离副本可以复制 R01 的已准备源码/依赖/runtime，再逐项同步活动仓库当前跟踪源码和本轮白名单的新测试/管理文档；不能同步缓存、真实用户资料、凭据或用户会话。记录副本来源、完整源码与固定基线的允许差异、当前改动 manifest。临时产物留存审计，不清理既有文件。

## 动作与验收

1. 固定所有本轮业务源码与测试指纹，复用既有已核验构建输入，不再无必要重建 runtime。独立 HOME/TMPDIR、清空真实凭据环境，动态端口、受控引擎。
2. 在同时含 R01 与 R02 的同一副本运行 `npm run verify:core` 及 `npm run build`，记录计数、退出码、日志；不能把两个旧副本各自通过拼成集成通过。不要删除/跳过有效断言。
3. 核对分配文件无越界、`git diff --check`、当前文档相对链接可解析；不要给全量历史资料重新修风格。
4. 写 `docs/ai/reports/V06-integration.md` 和本卡的执行记录，说明源码 manifest、允许的 runtime 准备差异、失败/修复、未验、残留进程与产物。任何新业务失败回报总控，不擅自修改别人的源码。
5. 本阶段不提交推送、不改分支、不改 STATE/PROJECT/HANDOFF/总规划。总控完成记录后，再给显式提交清单。后续只能上传已审文件至既有 private 仓库，不改 visibility、不购买服务、不调用付费模型。

集成回归不代表 B12 原生候选、真实模型或用户接受。当前 App 保持原样，禁止停用户服务、替换安装包、删除聊天/缓存/构建。

## 总控交付放行

本地混合源码 663/663、前端构建通过，总控读回日志/退出码并独立复核 5,067 项 manifest。现允许执行窗口按总控随消息给出的逐文件白名单暂存、检查、提交并推送 `codex/v01-v05-verification` 到既有私有 origin；不要 `git add -A`、切分支、重置、强推或合并。提交后回报精确 SHA、文件清单和远端读回。PR 创建、最新 CI 判定及合并由总控负责。原生/模型/用户验收仍未授权顺带执行。

## 总控接受（2026-11-26）

37 项白名单已提交为 `6e6550f58006d862d983c26be27eb6012f9ec475`，远端一致且 [私有 PR #3](https://github.com/agertonganjacc698-ctrl/cortex/pull/3) 已建立。总控读回 [CI 45672382138](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45672382138) 为 success：准备守卫 12/12、runtime/前端构建成功、核心 661 通过/2 macOS 专项跳过/0 失败。接受同版集成与该代码提交的工程门禁；文档收尾提交由总控给第二份显式清单，最新检查通过后才合并。原生/模型/用户验收仍未完成。

## 执行记录（2026-11-26）

混合副本 `/tmp/cortex-v06-integration-20261126/source` 同时包含当前 R01/R02、集成测试入口和已准备 runtime；5,067 项输入仅隔离 runtime loader 准备补丁一项与活动源码不同。`npm run verify:core` 退出 0：663 通过、0 失败、0 跳过；`npm run build` 退出 0，Vite 有分包体积警告。当前文档相对链接 212 项无缺失，`git diff --check` 退出 0。指纹、日志、复验边界及未验项见 [V06 报告](../reports/V06-integration.md)。待总控审计；不代表原生候选或用户接受。
