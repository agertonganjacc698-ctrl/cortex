# V01 当前内容基线与构建输入

类型：核验与基线交接。状态/负责人以 [STATE](../STATE.md) 为准。执行模型：GPT-6.1 Terra High。关联验收：B12。

## 目标与输入

让后续窗口拿到同一份实际源码和明确的构建输入，分清完整桌面 runtime 与已验证的通用上下文子集。输入：[START](../START.md)、[规划基线](../reports/PLANNING-BASELINE-2026-11-25.md)、[57 项指纹](../baselines/planning-2026-11-25.json)、PR1、PR2A、PR2A2 报告。

只写自己的报告、基线清单及隔离交接目录。本卡不修改产品代码、依赖锁和用户安装包；缺少的构建能力转为明确的 PR2A 后续修复卡。

## 核查文件

- `scripts/build-cortex-runtime.mjs`、`scripts/cortex-runtime/lock.json`、`scripts/cortex-runtime/context-lock.json`、同目录补丁及说明。历史入口映射见 [运行时来源说明](../../RUNTIME-PROVENANCE.md)。
- `scripts/prepare-app-resources.mjs`、`server/desktop-core-build.mjs`、`server/desktop-core-manager.mjs`。
- `package.json`、`pnpm-lock.yaml`、`src-tauri/tauri.conf.json`、Cargo 配置与当前源码。
- `runtime` 源码已随 GitHub 工程基线入库，依赖和生成物仍被忽略：先读其 `AGENTS.md`，核对参与打包的源码、生成文件、内置扩展、数据与依赖来源。不要把其现有 node_modules/dist 当成已锁定来源。

## 执行步骤

- [ ] 核对分支和当前改动，保存开始记录；不要执行 reset/clean、全量暂存或把全部 dirty 内容归到本卡。

```bash
git rev-parse HEAD
git branch --show-current
git status --short
git diff --name-only
git ls-files --others --exclude-standard
```

- [ ] 对照 57 项指纹，列出本轮发生的变化。它只是局部指纹，不可当完整快照。核对 PR1/2A/2A2 的历史哈希与范围；临时产物不存在时明确记为历史证据不可重取。
- [ ] 核对工程接管已有的内容白名单：当前产品源码/测试/配置、runtime 源码及构建所需输入。核查新增未跟踪文件；逐项排除凭据、真实业务库、个人缓存、无关项目及不需要的生成产物，保留排除原因。
- [ ] 生成可恢复的隔离内容快照，记录路径、文件清单和内容哈希；捕获前后复核参与文件，出现变化就重取受影响文件或报告不一致。验证能从快照恢复同一白名单内容。仅有 status 哈希、diff 名单或当前工作目录路径不算通过。
- [ ] 为完整 runtime 列出“已锁定/仅本地存在/缺生成来源”的输入，至少覆盖 agent-loop、provider、loader/types、operation-assembly、system-prompt、truncate、extensions 和桌面内置模块。已有通用子集不重新开发。
- [ ] 给出完整候选的构建前置清单，以及最小 PR2A 后续范围；明确哪些问题阻塞源码隔离、哪些只阻塞最终候选。核验任务可在完整桌面包未就绪时继续源码/受控检查。
- [ ] 报告保存到 `docs/ai/reports/V01-baseline.md`，由总控登记基线 ID、后续任务使用路径和构建阻塞。

## 后续构建顺序

以下是前置输入齐备后使用的现有接口，当前核查不要求重复已签收的通用子集，也不运行缺输入的完整构建。路径变量由快照清单中真实存在的路径赋值，不凭空填写。

1. `node scripts/build-cortex-runtime.mjs --lock scripts/cortex-runtime/context-lock.json --source-archive "$CORTEX_VERIFY_SOURCE_ARCHIVE" --catalog-archive "$CORTEX_VERIFY_CATALOG_ARCHIVE" --out-dir "$CORTEX_VERIFY_RUNTIME_OUT" --cache-dir "$CORTEX_VERIFY_CACHE" --keep` 只能证明 context-lock 子集；不能直接拿它当完整桌面 runtime。
2. 完整 runtime 来源齐全后，在隔离源码副本执行 `node scripts/prepare-app-resources.mjs --runtime-root "$CORTEX_VERIFY_FULL_RUNTIME" --out "$CORTEX_VERIFY_RESOURCES" --arch arm64 --node-archive "$CORTEX_VERIFY_NODE_ARCHIVE"`，再以 `--check --out "$CORTEX_VERIFY_RESOURCES" --arch arm64` 核查。资源比较使用 manifest 的 output 指纹；输入路径和生成时间不同不等于产物不同。
3. 桌面构建在隔离源码副本设置 `CORTEX_RUNTIME_ROOT`、`CORTEX_NODE_ARCHIVE`、`CARGO_TARGET_DIR`，调用 `pnpm tauri build --target aarch64-apple-darwin`。需要的工具链、安装/网络和产物位置先记录；不覆盖已安装 App。

## 完成与交接

V01 通过要求：内容可恢复且前后指纹一致；完整 runtime 的所有输入有来源或明确阻塞；每项历史证据与本轮证据分开；后续核验者能找到同一源码副本。完整候选仍缺输入时，V01 可以交付基线核对报告，但 B12 继续未通过，不能签成可发布。

交接除 START 通用字段外，必须写清：白名单/排除项、runtime 及依赖/生成物来源、快照校验方式、当前缺口对应 PR、后续可用的路径和不能用的历史包。不要在报告里放凭据或未脱敏完整 diff。
