# V06 混合源码集成回归

2026-11-26（Asia/Shanghai）· V06 执行窗口 · [任务卡](../tasks/V06-integration.md)。本次为隔离回归证据，待总控审计，不等于原生候选验收或用户接受。

## 输入与范围

活动仓库 `/Users/zy/Desktop/cortex`，分支 `codex/v01-v05-verification`，HEAD `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`，另含 R01/R02、测试入口和 V01–V05 既有未提交内容。没有修改产品源码、共享状态、分支或 Git 提交。本窗口只新增本报告并追加 V06 任务卡记录。

隔离目录 `/tmp/cortex-v06-integration-20261126/source` 以 `cp -cR` 复制 `/tmp/cortex-r01-20261126/source`，复用其已经准备的依赖及 runtime，不重建 runtime。覆盖当前所有非 runtime 的 Git 跟踪文件并加入未跟踪的 `scripts/test-dynamic-task-dependencies.mjs`；另复制当时的 12 项未跟踪 `docs/ai` 材料。未复制用户主目录、真实凭据或会话。R01 最终 `scripts/test-goal-chat-review-api.mjs` SHA-256 为 `22048cebeda452f172d6bc5c92781f97f04d21b33d06fc3ddf8b04e27b04c801`；R02 测试为 `6c8d351e5ad42e0843c58d0c915d37eb60832dde25b8a18fbe2c9f5926715caf`；集成入口 `scripts/verify-core.mjs` 为 `275a9d8b6afa2c22b27cbe5c96168f68e7fe7377669a71550caa104c71a104b5`。

`/tmp/cortex-v06-integration-20261126/manifest.json` 记录 5,067 项跟踪输入与新测试的来源/副本 SHA-256，文件自身 SHA-256 `45161cc2cd5fd1aa1b503c12c8384b045a61829bf5e6701cc742a1b51adfa69f`。其中只有 `runtime/packages/coding-agent/src/core/extensions/loader.ts` 源/副本不同：隔离 CI 准备的 registerFlag 类型兼容补丁；差异索引 `differences.json` SHA-256 `0f8bd7e50bcc2ad2a9c6cc4f389c288ac1dbbaa9e65d93864817e1d0c92c17d8`。回归后对非文档、非 runtime 输入重新核对来源及副本，0 项变化。未跟踪文档清单 `untracked-docs-manifest.json` SHA-256 `aed602d8873929fec60a48044202555c539647f122c522dc254f9bbbcd2e3b31`，为报告写入前快照，不代表以后并行文档状态。

## 执行结果

使用同一副本、`env -i`、专属 HOME/TMPDIR 和受控测试入口，未注入模型凭据或调用真实模型。

- `npm run verify:core`：退出 0，663 项通过、0 失败、0 跳过；日志 `/tmp/cortex-v06-integration-20261126/logs/verify-core.log`，退出码文件 `verify-core.exit`。包含 R01 和 R02 测试入口。
- `npm run build`：退出 0，TypeScript 和 Vite 构建通过；日志同目录 `build.log`，退出码文件 `build.exit`。Vite 报部分分包超过 500 kB 的警告；构建产物只在隔离副本。
- 活动工作区 `git diff --check`：退出 0；当前已修改及未跟踪 Markdown 中检查 22 份文件的 212 个相对链接，0 个缺失。检查只验证路径存在，不验证锚点、外链或全部历史文档。
- 开始时 `git status` 核对：业务改动限 R01/R02 列出的服务端、客户端和测试文件及总控的核心测试入口；其余为并行任务文档。未将未跟踪测试遗漏。

## 未验与交接

未运行真实模型、实际桌面/安装包、原生同版候选或用户验收；CI 通过不代表这些通过。未重新构建 runtime，复用 R01 准备结果且保留上述 loader 差异；没有评估全部运行时生成物的重现性。本窗口测试命令已退出，无持续测试进程或端口；隔离副本、HOME/TMPDIR、manifest、日志及构建产物保留在上述 `/tmp` 目录供审计，未清理任何既有缓存、聊天或构建。回退仅删除本报告及任务卡中本窗口记录（若由总控决定）；不覆盖他人变更。下一步由总控审计该混合快照并明确 Git 提交清单。
