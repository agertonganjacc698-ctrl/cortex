# ENG-GITHUB：隔离本地验证

- 执行者：GitHub CI 最终本地验证代理；日期：2026-11-26，Asia/Shanghai，约 00:17–00:19。
- 来源：总控派发的 ENG 平台接入任务。本轮用户最新范围为 GitHub，旧任务卡中的其他云平台不属本次验证。
- 工作目录 `/Users/zy/Desktop/cortex`，分支 `main`，HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`；活动目录存在大量既有未提交/未跟踪文件，HEAD 不是完整产品基线。本执行者未改活动源码或共享文档。
- 验证在 `.cache/github-runtime-ci/checkout-final` 运行，使用既有已安装根依赖和已构建 runtime；先同步三项测试、CI 脚本、package/锁和测试读取的文档。原隔离源码清单为 `.cache/github-runtime-ci/source-manifest-final.sha256`（该清单自身 SHA-256 `dcfca468c02ca11800bb944ef09680167a6575ce182c993c3191dfe72dc6b074`）；同步文件的实际输入哈希见 `.cache/github-runtime-ci/validation-inputs-2026-11-26.sha256`（该文件自身 SHA-256 `f587d146e0df6151eb80b36f684ddb9ed515c6b825035b2f04fba4cef35bc151`）。前者是同步前清单，结合后者识别本次输入，并非完整可恢复快照。

## 修正核查

对照隔离副本与活动文件：`test-profiles.mjs` 增加 `name: ''` 与 `server/profiles.mjs` 的默认名称一致；`test-room-staged-workflows.mjs` 为数据 URL 加载的模块映射真实 `profile-capabilities.mjs`，对应被测模块实际导入；`test-output-interaction.mjs` 不再要求已移除的 filter 动画，仍禁止 App shell 的 `transition-all` 和 width/height/filter 指定动画，并要求 opacity。没有通过删除测试掩盖失败。相关三文件 SHA-256 分别为 `994bbded78c61ada0e8843f61fb43af65b8286dc1ec7a894c7a9723bfca38980`、`882858da176df00dfd17f7c85118f4560d197e946f5496bfba524c972acb013a`、`302d7dd0655e78aaa4c8f9f8a860889920b388e4981bfba3976e23e15e86df5b`。

## 执行结果

- 环境 Node `v26.0.0`、pnpm `11.20.0`。从隔离副本运行 `node --test scripts/ci/prepare-runtime.test.mjs`，退出码 0，3 项通过，0 失败、跳过或取消；日志 `.cache/github-runtime-ci/prepare-runtime-validation-2026-11-26.log`。
- 从隔离副本运行 `pnpm verify:core`，退出码 0，645 项通过，0 失败、跳过或取消；日志 `.cache/github-runtime-ci/verify-core-validation-2026-11-26.log`。覆盖脚本列出的隔离核心测试，包括 Profile/Bot、工作流、运行引擎、安全、记忆和界面契约，不等于完整产品验收。
- 之前同一隔离副本的 `pnpm install --frozen-lockfile`、runtime 准备构建和 `pnpm build` 已由总控运行并报告通过，日志分别为 `.cache/github-runtime-ci/pnpm-install.log`、`prepare-final.log`、`frontend-build.log`；本轮未重跑。活动前端 `src`、`vite.config.ts`、`index.html` 与副本逐项一致，package 和锁一致；本轮变更为测试/CI/文档，未改变前端或依赖。上述旧日志的退出码未由本执行者独立捕获，不能把本轮通过推论为重跑了构建。
- 测试要求九份项目文档存在且内容超过 200 字符，并未核对文档措辞。复制时的版本以输入哈希为准；总控后续编辑共享文档不被本结果覆盖。

## 隔离、限制与交接

将副本内 `runtime/apps/p2/test/fixtures/pre-files-data`、`v1-data` 和 `runtime/packages/chord/test/schema/stored/store.db` 移至 `.cache/github-runtime-ci/excluded-fixtures/` 下保持相对路径，共 62 个文件；测试前确认原位置不存在，测试通过证明上述两项测试不依赖这些项。活动 runtime 未操作；未复制用户数据或依赖目录，未清理旧缓存。

没有执行远程 GitHub Actions、原生桌面候选验收或真实模型调用；本结果不是候选验收，也不是用户接受。没有新增持续运行的测试进程或端口。隔离副本、日志、指纹与移出的 fixture 均保留，后续如需清理另行处理。下一步由总控核对并更新状态/交接，再以拟提交源码在 GitHub Actions 实跑；如共享代码或测试输入随后变化，应针对变更复验。回退本任务仅需在获得清理授权后处理上述本次隔离产物和本报告，不覆盖活动目录既有内容。
