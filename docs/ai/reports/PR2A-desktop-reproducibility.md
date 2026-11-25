# PR2A 桌面构建输入与隔离验证

2026-11-25（Asia/Shanghai）· 结论：**部分完成，候选源码可复现仍未闭环**。

固定 Pi 入口和 PR1 的桌面 runtime 不是同一输入。已交付独立的桌面 flag 类型兼容补丁及输入边界声明；从同一份当前忽略 runtime 副本分别重建并验证了两份资源，但这不是从固定源码和固定依赖的干净重建，也不是新 `.app` 的验收。不能据此解除 PR1 的 no-go。

## 输入和并发边界

- HEAD 为旧快照 `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`。固定入口的 `lock.json` SHA-256 `1cbe2fcaeca0283e23e00e27e6512970f24a3406cbd6003859d1370b128e7c8e`，锁定的源归档 SHA-256 `a9d0405d286359555ce6bb6bc546c901fb9ba9d0e19d75b27dbb71ce0e425f0d`，`engine.patch` SHA-256 `a73e347bd7f62d8ac2b3a100867a6501ebab74b1bfcc800f082cdde0506e295c`。该补丁的 guard 状态是内存态；其普通入口不编入桌面内置扩展。
- 17:10 前后复制工作区忽略的 `runtime/` 到 `/tmp/cortex-pr2a-20261125.o0ltCV/runtime`；复制后用 `diff -qr` 比较原树与副本，排除 `.git`、`node_modules`、`dist`、`.cache`，未发现差异。随后在副本应用兼容补丁；第二副本也包含相同的补丁后源码。它包含既有本地 `node_modules`、其他包的 `dist` 与生成数据，这些不是本次固定源码归档构建的产物。复制不构成全树原子快照；比较也不覆盖排除目录。
- 同时段 Core 确实变化：17:10 初次 `server/cortex-core.mjs` SHA-256 为 `3cc839ba082c4c0597c8b9f05e0902d3c209e68e23d7904890b1f8d5b7b7c3bd`；17:11 复制完整 `server/` 后，副本与当时工作树 `diff -qr` 无差异，核心文件均为 `4622d316d95522f17216cca8ef7cfd43364d244b8ba6ad0ef203b49f4ba060ea`。资源验证使用该副本及同期复制的打包脚本、`package.json`、已安装 `ws`，不表示其等同 PR1 的 Core，也不保证包含之后其他窗口的变更。
- 辅助识别：补丁后 runtime 副本中排除 `.git`、`node_modules`、`dist`、`.cache` 和符号链接，按遍历路径排序生成 `sha256  相对路径` 加换行 的文件列表，再对列表求 SHA-256，4,661 个文件的摘要为 `9f162313281f8c9cf67d4f1e2af8feb881fa81fae3fd181b5ea027fe3baf9666`；同法 server 副本为 135 个文件、`fec85b9e68ea19f41d8d209c198365a341906a07b1f2b4a19c1c6ca823b842c1`。这只是该排除规则下的标识，不能替代完整构建输入锁定。

## 可交付改动

- `scripts/pi-runtime/desktop-flag-compat.patch` 针对未修正 loader SHA-256 `4a42a4b546aede9d1bc42b4595818e2dcfe06bbfde9c0ffd598c031df4d4b34b`；补丁 SHA-256 `9639f760405110305015dafabf8cdfb49336a5c613ddef6588ba231c6ed050fd`。在隔离副本 `git apply --check` 后应用，未更改工作区忽略 runtime。断言只解决联合类型无法表达旧 `settings.register` 接口的问题，参数仍原样进入 `registerFlag`；其原有类型校验和无效默认值报错保留。与 PR1 临时丢弃不匹配默认值的处理不同。
- `scripts/pi-runtime/README.md` 明确普通固定入口与桌面候选的区别、补丁适用的输入哈希及局限。补丁没有被接入普通构建，也没有把不足以代表候选的来源写进现有锁文件。

## 验证和结果

1. 在两个独立副本中使用工作区已有 TypeScript 编译器执行 `tsc -p packages/coding-agent/tsconfig.build.json`，再执行该副本的 `node scripts/build-coding-agent-bundle.mjs`；均成功，84 个 bundle 文件用 `diff -qr` 比较全部一致。两份 `rpc-entry.js` SHA-256 均为 `74d2310ccda61dbf203a200ecd0f96e5ad332331231647d1ec8e27c18e68a630`。第二副本复制了已补丁源码，独立编译；不是两次从原始固定归档构建。
2. 对复制的稳定 server 输入，分别以两个 runtime、固定 Node 26.0.0 arm64 归档和不同输出目录调用 `prepare-app-resources.mjs`；两次生成及各自 `--check --arch arm64` 通过：57 个 Core 模块、16 个扩展、84 个引擎文件，内置载荷标记、清单、哈希及现有凭据/缓存扫描均通过。归档 SHA-256 `dcee8564c1a9342f9594dd5e52d533894dfef6b85aa771bbbb870baa3c403235`，Node 二进制 SHA-256 `7d7b6664e04723d372ad5a6565616b77f401f76f3e3aaa12ba09b7ff7ca636e9`。
3. 两份资源清单的 `output` 对象完全一致，资源树逐文件比较仅 marker 和 manifest 不同：记录了不同生成时间和 runtime 输入路径。manifest SHA-256 分别为 `f65e7d71bf9dd675c5cdf10c45a0c378b742245de95021d7f3f103b9b3589677` 和 `9c3fc8a113718767042f3ca8315dfac3ba04b220d92ddf12d110108a9d178c27`。以资源内 `desktopCoreBuild` 算法计算的 buildId 均为 `141585458a83d3b358baf7eac0923fab6b926909fa51fd841ddabf2ebce63a63`，这是离线计算，不是运行中 `/health` 的实测值。
4. 两份资源中 T003 的 `_lastContextRequestAt`、`pruneToolResults`、`persistGuardState`、`guardStatePersisted` 均位于 `chunks/chunk-2BQ24OXI.js`，该文件 SHA-256 均为 `a0b7a36fc7f5f558be5b887ff8f3f591d48a3a0f85306a58db84ba4005247653`。标记证明代码存在，不能证明长会话裁剪或重启持久化行为。
5. 两份资源均以包内 Node 和 Pi、临时 HOME、临时 agent 目录执行无模型 RPC `get_commands`，只加载临时良性测试扩展：布尔和字符串默认值可读，类型不匹配默认值抛错，测试命令成功注册。未执行内置扩展的工具或任务。`node --test scripts/pi-runtime/build-pi-runtime.test.mjs` 8/8 通过。现有 runtime Vitest 的单条 flag 测试尝试启动失败：本地 Rolldown 原生绑定缺失；未安装依赖。

## 尚需完成

把候选的实际 runtime 源码差异纳入可审阅、带哈希的固定输入，再固定或由锁定依赖干净生成所有参与打包的 `dist`、生成数据和支持包。将已批准的内置扩展源码和注册步骤接入固定构建，并从两个全新目录复验其清单、T003 行为、Core/Pi 身份和标记。固定归档加现有 `engine.patch` 与复制的候选 `packages/` 树（排除 `node_modules`、`dist`、`.git`、`data`）比较有 16 项差异：agent 循环、三个 AI 提供方文件、session、compressor 及其 index、扩展 loader/types/index、system prompt、truncate、operation-assembly 新文件、内置扩展目录和两个测试文件。目录差异可能包含多个文件；不能把计数当作完整补丁规模。

本次用户禁止安装，现有固定构建入口会运行 `npm ci`，因此没有调用该入口重建；没有把现有依赖或 `dist` 冒充锁定输入。也没有生成新的完整 `.app`，因此没有对本次产物执行严格签名验证或包内 Core 烟测。候选的固定来源和完整应用仍需后续补齐；隔离目录位于系统临时目录，可能被清理。
