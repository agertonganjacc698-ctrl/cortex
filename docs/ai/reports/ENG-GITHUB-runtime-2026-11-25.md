# ENG-GITHUB 运行时 CI 准备记录

执行者：runtime CI 子任务；开始 2026-11-25，记录完成 2026-11-26（Asia/Shanghai）。来源：`docs/ai/tasks/ENG-platforms` 中 ENG-GIT-CI 的运行时依赖；该历史任务中的其他云平台范围已被本会话指示替代。仓库 `/Users/zy/Desktop/cortex`，分支 `main`，HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`；工作区包含大量既有未提交内容，HEAD 不是完整产品基线。

本任务新增 `scripts/ci/prepare-runtime.mjs` 和 `scripts/ci/prepare-runtime.test.mjs`。脚本仅在 `CI=true` 或显式 `--root` 指向隔离 checkout 时运行，拒绝已有 model data 或 node_modules 的 runtime。它下载 lock.json 指定的 npm 包并校验 SHA-512，仅提取 catalog 的常规文件，拒绝目录穿越、链接及重复条目；针对确切 loader 输入和 patch 的 SHA-256 应用桌面兼容补丁，并验证补丁后 loader 的 SHA-256，再执行 `npm ci --ignore-scripts` 和 `npm run build:offline`。未修改活动 runtime。输出仍是未提交文件；其他并发文件和既有修改不属于本任务。

验证证据：

- `node --test scripts/ci/prepare-runtime.test.mjs`：退出 0，3 项通过，包括遍历/链接拒绝、隔离要求和补丁命令空操作拒绝。
- 在 `.cache/github-runtime-ci/checkout-final` 从当前 runtime 源码复制的隔离目录执行 `node scripts/ci/prepare-runtime.mjs --root .cache/github-runtime-ci/checkout-final`：退出 0，恢复 44 个 catalog 文件，安装依赖及 offline 构建通过，生成 RPC bundle；日志 `.cache/github-runtime-ci/prepare-final.log`。安装使用 Node 26.0.0、npm 11.12.1。该运行发生在添加补丁后哈希检查之前；随后在 `.cache/github-runtime-ci/git-fixture` 初始化真正的父级 Git 仓库，执行补丁函数退出 0，产出预期 SHA-256 `53e5dd03ff2ffc152387e218ea9cde629770f99ffa02efe7f6f994f0d430e1b0`，并独立测试空操作失败。输入 loader SHA-256 为 `4a42a4b546aede9d1bc42b4595818e2dcfe06bbfde9c0ffd598c031df4d4b34b`。
- 同一隔离副本执行 `pnpm install --frozen-lockfile`、`pnpm build`：均退出 0；Node 26.0.0、pnpm 11.20.0。日志分别为 `.cache/github-runtime-ci/pnpm-install.log` 和 `frontend-build.log`。Vite 提示大 chunk，构建成功。
- 加入项目 docs 后执行 `pnpm verify:core`：退出 1，630 项中 627 通过、3 失败，日志 `.cache/github-runtime-ci/verify-core-final.log`。`test-output-interaction.mjs:1022` 期望 App 源码包含 `transition-[transform,filter]`，当前没有；`test-profiles.mjs:163` 期望对象不含 `name`，实际包含空 `name`；`test-room-staged-workflows.mjs:72` 的 data URL fixture 没有替换 `bot-room-capabilities.mjs` 新增的 `./profile-capabilities.mjs` 导入。需要分别确定实际产品契约后修复测试或源码；不应通过删除测试伪造通过。加入 docs 前的首次运行还因隔离副本未复制 `docs/ai/START.md` 额外失败一次。
- 此次隔离 runtime 复制包含三个拟从 Git 发布排除的数据库 fixture；未验证移除它们后的精确源码集合。root 集成源码指纹与清单见 `.cache/github-runtime-ci/source-identity-final.sha256` 和 `source-manifest-final.sha256`；其中 package.json SHA-256 `e498988075fd5535d3750aa59b1fda6682c0f5cb5b9e7024171823360d0af49f`，pnpm-lock.yaml SHA-256 `0bd1068b1df656ec8979bf7d33b7d4eedddacf71213ae89a0c4a6dcc7f9f04f7`。清单捕获早于最后一次测试文件的小幅修正，运行时源码来自复制时的本地工作区，非 HEAD 单独快照。

未执行 GitHub Actions 实际远程运行、真实模型、桌面应用、发布签名或安装验收；没有用户接受结论。无已知仍在运行的本任务进程或端口；保留 `.cache/github-runtime-ci/` 下隔离副本、下载、日志和清单供复查，未清理用户数据。测试本身按各自现有逻辑处理其临时目录。下一步由总控处理三项既有 core 失败、确认排除数据库 fixture 后的 CI 并运行远程 Actions，并将 `node --test scripts/ci/prepare-runtime.test.mjs` 纳入 CI。回退仅删除本任务新增的两个脚本和本报告，不覆盖任何其他工作区文件。
