# V01 源码快照与桌面构建输入

2026-11-26（Asia/Shanghai）· 执行窗口 V01 · 来源：[任务卡](../tasks/V01-baseline.md)。完成源码快照交付，待总控独立审计；**B12 未通过，未构建本版桌面候选，未进行用户验收**。

## 固定输入与恢复证据

[OBSERVED] 仓库 `/Users/zy/Desktop/cortex`，分支 `codex/v01-v05-verification`；开始和检查结束的 HEAD 均为 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`，tree `6436965d6e565777495668ec93e84e36603f4658`。归档来自不可变提交，不读工作树变化；开始时已修改 AGENTS、START、PROJECT、STATE、HANDOFF、总规划和本任务卡，属于总控执行上下文，本窗口只追加任务卡记录。初始无非忽略未跟踪文件。结束时新增本报告和 JSON，任务目录在被忽略的 `.cache` 内。没有覆盖其他修改。

- 归档：`/Users/zy/Desktop/cortex/.cache/v01-baseline-20261126/source-f6a838a.tar`，SHA-256 `8ce2b8c58880720580251c79eab983dd199bc313ff026d14fc874d8c182fc89a`。
- 清单：同目录 `source-manifest.json`，SHA-256 `0c30b2d26525ff18bed24a98a04d8f779b842f9e6ca4efa788a6b9ca47f5c0a4`；每项含路径、模式、Git blob 和归档实际字节 SHA-256。索引见 [baseline JSON](../baselines/v01-2026-11-26.json)。
- 已恢复副本：同目录 `restored/`；验证日志 `verification.log`、`restore-check.log`。共 5,066 条，包括 4,535 条 runtime；逐项验证 Git blob、可执行位、文件类型，复原清单比对实际内容，缺失/多余/不符均为 0。Git archive 按 `runtime/.gitattributes` 把 `runtime/pi-test.bat`、`runtime/pi-test.ps1` 转为 CRLF；对 blob 比较前仅对这两项还原 LF，清单仍记录归档 CRLF 原始哈希。首次未考虑转换的对比退出 1、报告两处 blob 不符；修正比较规则后退出 0，未修改归档；首次失败输出仅保留在本窗口工具记录，最终 `verification.log` 已被成功结果覆盖。
- 白名单精确定义为该提交 `git ls-tree -r` 的所有跟踪文件，包括产品、测试、配置、文档、runtime 源码及 Git 中的夹具；不含工作树未提交内容、忽略的依赖目录与生成的 `dist`、真实用户 `~/.cortex`、聊天、业务数据库及本机缓存。例外：提交中跟踪的 `server/purge/node_modules/@deepseek-ai/dsh-tools/` 两个内置 shim 文件按 Git 白名单保留；其他本机依赖目录没有复制。路径关键字检查发现的 session/credentials 命名项为代码、文档或测试路径，路径检查不是秘密扫描证明；归档来源受 Git 提交边界约束。
- 根目录原 runtime 中的本机 `node_modules`、provider data、bundle 和根 `node_modules/ws` 确实存在，但没有复制、未证明同版，不能用作锁定构建输入。无源码隔离阻塞。

### 后续每窗口独立恢复

每个窗口在自己的 shell 执行以下命令（`mktemp` 会创建不同目录；不复用本报告的 `restored/` 作为可写 runtime）：

```sh
V01_BASE=/Users/zy/Desktop/cortex/.cache/v01-baseline-20261126
printf '%s  %s\n' 8ce2b8c58880720580251c79eab983dd199bc313ff026d14fc874d8c182fc89a "$V01_BASE/source-f6a838a.tar" | shasum -a 256 -c - || exit 1
printf '%s  %s\n' 0c30b2d26525ff18bed24a98a04d8f779b842f9e6ca4efa788a6b9ca47f5c0a4 "$V01_BASE/source-manifest.json" | shasum -a 256 -c - || exit 1
V01_WORK=$(mktemp -d "${TMPDIR:-/tmp}/cortex-v01-work.XXXXXXXX") || exit 1
mkdir "$V01_WORK/source" || exit 1
tar -xf "$V01_BASE/source-f6a838a.tar" -C "$V01_WORK/source" || exit 1
python3 "$V01_BASE/check-restored.py" "$V01_WORK/source" || exit 1
printf '独立工作目录: %s\n' "$V01_WORK"
```

恢复后在该目录各自准备依赖、runtime、资源、HOME、端口和日志；不得把运行时输出写回归档或共享的恢复副本。该归档不含 `.git`；如某项测试需要 Git 仓库，应在独立工作区按测试要求准备 Git fixture，不能将快照误称为 Git checkout。

## 输入矩阵与最小后续

| 输入 | 当前证据及状态 |
| --- | --- |
| agent-loop、三类 provider、loader/types、operation-assembly、system-prompt、truncate、extensions | [OBSERVED] PR2A2 列出的候选差异路径在本次固定提交 `runtime/` 被跟踪，内容逐项见 manifest；历史“只在本机”的状态已改变。它们是否与上游/补丁全量等价及本版行为正确尚未逐项评审。`runtime/packages/coding-agent/src/extensions/index.ts` 注册内置 `cortex-purge`，相关源码随提交。 |
| 上下文子集 | `context-lock.json` 锁定 Pi `c1d4b0ac3e35dc4eb1c5d00d90bf54003cf517c0`、源 SHA-256 `a9d0405d286359555ce6bb6bc546c901fb9ba9d0e19d75b27dbb71ce0e425f0d`、catalog SRI 和两补丁；这是另一个通用子集路径，不代表完整桌面。历史源归档 `/tmp/cortex-pr1-20261125/cache/pi-source-c1d4b0ac3e35dc4eb1c5d00d90bf54003cf517c0.tar.gz` 本轮哈希与锁一致，临时路径可能消失。 |
| 完整 runtime 准备 | `runtime/package-lock.json` SHA-256 `b59e7bf5e6f6e86aa1024954281ef795486e913658ae0ce25a2420f457bafe01`；`scripts/ci/prepare-runtime.mjs --root <隔离源码>` 校验 catalog、loader 和 patch，生成 provider data、应用兼容补丁，执行 `npm ci --ignore-scripts` 和 `npm run build:offline`。该脚本联网下载 catalog、依赖 registry，并写入指定隔离树；本轮只读脚本，未执行。本机 `.cache/github-runtime-ci/catalog.tgz` SHA-512 SRI 与锁一致；脚本自身仍会下载，不能假设自动使用该文件。loader SHA-256 `4a42a4b546aede9d1bc42b4595818e2dcfe06bbfde9c0ffd598c031df4d4b34b` 与脚本要求一致，补丁 SHA-256 `9639f760405110305015dafabf8cdfb49336a5c613ddef6588ba231c6ed050fd`。生成的 bundle、jiti、typebox、provider data 必须独立构建核验。 |
| Core 和桌面内置模块 | `server/*.mjs`、`server/extensions`、`server/purge`、`server/fujiang` 在固定提交；资源脚本要求 purge/fujiang 文件、技能数及 bundle 内置标记。`ws` 从隔离源码根的 pnpm 安装解析。资源准备会移除并重建其指定输出目录，缓存位于隔离源码的 `.cache/b1b-node`；必须指定专用目录并先审脚本。 |
| 应用依赖、前端 | 固定提交 `pnpm-lock.yaml` SHA-256 `0bd1068b1df656ec8979bf7d33b7d4eedddacf71213ae89a0c4a6dcc7f9f04f7`，`packageManager` pnpm 11.20.0，Node 26.x；CI 固定 Node 26.0.0、`pnpm install --frozen-lockfile`。本机版本 Node 26.0.0、pnpm 11.20.0；本轮未在快照安装、构建或验证依赖。 |
| Node 与原生工具 | 资源脚本固定 Node 26.0.0 macOS arm64 归档 SHA-256 `dcee8564c1a9342f9594dd5e52d533894dfef6b85aa771bbbb870baa3c403235`、x64 `f488ab543fe202d8a2d56e661682117d3c56903a2bf64f2ec1ff7bd421cfd875`；在 `.cache` 和两个指定旧临时树搜索未找到 arm64 归档，不代表整机不存在。脚本可下载并验哈希。本机 cargo/rustc 1.97.1，已安装 arm64/x86_64 Apple targets；Cargo.lock SHA-256 `93d85c57d931eb85a740a5d4860b38e8d16b03213b60892f17647c7af2c38cf1`，实际 SDK、依赖可获得性、签名和工具链可复现性未验证。 |

[INFERRED] 最小 PR2A 后续不再以“把 runtime 源码纳入 Git”为前提；应在两份本快照的独立目录准备锁定依赖和完整 runtime，记录网络来源、工具链、patch 与产物哈希，运行资源 `--check` 并比较清单 `output`，再各自构建桌面包，绑定 Core buildId、前端、引擎、扩展及验收日志，解释差异并进行同版真实桌面验收。若编译、标记或资源校验失败，保留失败日志并只修对应输入/构建问题后重做两份；目前没有本轮运行失败证据证明某段源码需修改。上述未完成阻塞 B12，不阻塞 V02–V05 的源码/受控检查。禁止使用本机旧 bundle、PR1 或通用子集冒充同版候选。

## 历史指纹与本轮执行

57 项规划指纹比较详见隔离目录 `planning-comparison.json`：49 项相同，4 项内容变化（`package.json`、`server/cortex-core.mjs`、`server/workbench-capabilities.mjs`、`scripts/prepare-app-resources.mjs`），3 个 `scripts/pi-runtime`/旧构建器路径因更名不在提交，另一个历史生成的 `runtime/.../dist/bundle/rpc-entry.js` 未跟踪。旧路径到新入口的映射见 `docs/RUNTIME-PROVENANCE.md`，不能只把改名当成内容一致。PR1 的旧候选 buildId `3a70f7b6478934c6154cec7c0efa7c09930e35bffb216fea587abc04c19118ac`；PR2A 的两份资源来自旧本机 runtime 副本；PR2A2 的 `rpc-entry.js` SHA-256 `1425aafe45f377151e89e0b5df6eab957963812ee642d39a922330eb6cec9f20` 是旧通用子集。上述 `/tmp` 历史目录本轮可见但未重新验证历史产物或认定同版。

本轮实际命令及结果（均在仓库根目录；日志/清单位于 `.cache/v01-baseline-20261126/`）：

1. `git rev-parse HEAD`、`git branch --show-current`、`git status --short`、`git diff --name-only`、`git ls-files --others --exclude-standard`：退出 0；开始状态见上。
2. `git archive --format=tar --output=.cache/v01-baseline-20261126/source-f6a838a.tar f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa` 和 `tar -xf ... -C .../restored`：各退出 0。
3. `python3 .cache/v01-baseline-20261126/verify.py`：首次退出 1，两个 CRLF 转换不符；修正对比后退出 0，结果在 `verification.log`；同脚本写 57 项差异。`python3 .cache/v01-baseline-20261126/check-restored.py .cache/v01-baseline-20261126/restored`：退出 0，日志 `restore-check.log`。另按交接命令在 `.cache/v01-baseline-20261126/window-test.wqUleQuF/source` 独立解包并复核归档、manifest 和 5,066 项，退出 0；输出保存在 `window-test.log`。验证脚本仅写任务目录，未改固定源码。
4. `shasum -a 256` 核对锁、补丁、loader、锁文件、旧源归档和 catalog；`openssl dgst -sha512 -binary .../catalog.tgz | openssl base64 -A` 比对 catalog SRI；退出 0。`node --version`、`pnpm --version`、`cargo --version`、`rustc --version` 和 `rustup target list --installed` 读取本机版本，退出 0。`find .cache /tmp/cortex-pr1-20261125 /tmp/cortex-pr2a-20261125.o0ltCV -name node-v26.0.0-darwin-arm64.tar.gz -type f` 未输出；搜索仅限这些路径。

未运行完整构建、App、测试服务、真实模型、外部 Agent、包内行为或桌面验收；未替换安装 App。无本任务遗留服务或进程；隔离目录保存归档、恢复副本、脚本及日志供审计，未删除任何已有产物。回退仅移除本任务三个交付文件的本次新增内容及该专属目录，操作前应保留审计所需证据，不影响其他修改。

## 总控审计与基线验收

2026-11-26，总控独立重跑 `git archive --format=tar f6a838a...` 并计算流的 SHA-256，与交付归档 `8ce2b8c...fc89a` 一致；复核 manifest SHA、Git tree 和全部 5,066 项路径、实际字节 SHA-256、Git blob、文件类型及执行位，退出 0，无遗漏或额外文件。Git blob 比较仅按上述两条既有 CRLF 属性转换处理，归档原始字节未变。此复核未复用执行者的验证脚本。

[VERIFIED] V01 的源码可恢复性及输入清单已由总控接受，可作为 V02–V05 的共同输入；工作窗口各自解包及准备依赖。B12 的完整桌面候选、原生运行和用户接受继续未验，不从源码一致性推导产品可发布。
