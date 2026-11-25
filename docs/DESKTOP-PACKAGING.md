# Cortex 桌面打包

`src-tauri/tauri.conf.json` 生成 `Cortex.app`，应用标识为 `com.zy.cortex`。安装镜像使用相同的配置。

## 构建

从仓库根目录运行以下命令。`CORTEX_RUNTIME_ROOT` 必须指向已经核验并包含 Cortex 内置扩展的完整运行时。

```bash
pnpm install --frozen-lockfile
export CORTEX_RUNTIME_ROOT="/absolute/path/to/verified-cortex-runtime"
pnpm tauri build
```

Cortex 运行时目录包含 `packages/coding-agent/dist/bundle/rpc-entry.js`、关联 chunk、`node_modules/jiti` 和 `node_modules/typebox`。构建从根目录锁文件安装的依赖中取用 `ws`。可以通过 `CORTEX_NODE_ARCHIVE` 指定已下载的官方 Node v26.0.0 macOS 归档。打包脚本会校验归档 SHA-256 与 Node 二进制架构。

`node scripts/build-cortex-runtime.mjs --out-dir .cache/cortex-runtime` 用于独立验证锁定的通用运行时；该子集不含完整桌面内置能力，不能直接替代上述候选输入。具体范围见[构建说明](../scripts/cortex-runtime/README.md)，第三方组件来源见[运行时来源说明](RUNTIME-PROVENANCE.md)。

直接构建的应用位于 `src-tauri/target/release/bundle/macos/Cortex.app`。指定 Rust target 时产物位于目标三元组对应的子目录。

## 生成安装镜像

```bash
scripts/build-clean-dmg.sh arm64
```

Apple Silicon 使用 `arm64`。Intel Mac 使用 `x64`，构建端需安装对应的 Rust target。默认镜像路径为 `release/Cortex-<version>-macOS-<arch>.dmg`。同名文件已存在时，可用 `CORTEX_DMG_OUT` 指定新的绝对路径。

脚本构建应用，验证 macOS 应用与内置 Node 的架构，再生成通过 `codesign` 和 `hdiutil verify` 校验的镜像。

## 校验资源

默认编译前会从当前源码生成 `src-tauri/resources-desktop`。应用包的 `Contents/Resources/resources` 包含独立 Node、Cortex Core、运行时、依赖、许可和用于验证的资源清单。

```bash
node scripts/prepare-app-resources.mjs --check
```

可用 `--out` 指向挂载镜像内的 `Contents/Resources/resources`。校验核对 Node、Core、扩展、引擎文件和依赖的哈希及版本，并检查打包目录。运行所需的入口为 `core/cortex-core.mjs` 和 `core/engine/rpc-entry.js`。

## 包内包含 / 不包含

外发包（`Cortex.app` + DMG）按「能力全带、数据不带」打包：

| 随包 | 路径 | 说明 |
| --- | --- | --- |
| Cortex Core | `core/*.mjs` | 多轮对话、工具、审批、Skills、RAG、会话 |
| 内置扩展 | `core/extensions/` | 子智能体、记忆、看板、安全策略等 |
| 破甲载荷 | `core/purge/` | `rules.md` / `rules.lean.md`、redteam 引擎、23 个技能、3 个命令、预设、作战台、`roles.json`、`node_modules` 兼容层 |
| 富江人格 | `core/fujiang/` | `prompt.md` / `prompt-compat.md` / `prompt-mirror.md` |
| 引擎 | `core/engine/` | Cortex 执行 bundle，必须包含 `builtin:cortex-purge`（`purge_apply` / `redteam_*` / `fujiang_*` 工具） |
| 运行时 | `node`、`core/node_modules/` | 独立 Node v26.0.0、jiti、typebox、ws |

| 不随包 | 原因 |
| --- | --- |
| `~/.cortex/agent/auth.json`、`models.json`、`.env`、`*.pem`、`*.key` | API Key / 模型凭据，属于接收电脑的用户数据 |
| `~/.cortex` 下的会话、`session-search.db`、`conversations.json`、`rag.json`、日志 | 用户缓存与状态 |
| `.cache/`、`node_modules/.cache`、`__pycache__`、`.DS_Store`、压缩包 | 构建缓存与临时产物 |

打包脚本默认拒绝：任何凭据文件、键值特征（`sk-*`、`ghp_*`、`AKIA*`、私钥头等）、缓存/归档文件、
以及缺少破甲载荷或引擎未编入 `cortex-purge` 的树。`--check` 会复验文件哈希、载荷新鲜度和密钥扫描结果。

引擎必须先带上破甲扩展再打包；干净 runtime 直接 `pnpm tauri build` 会得到没有红队工具的包：

```bash
node scripts/patch-engine-purge.mjs --build     # 把 cortex-purge 编进 rpc-entry.js
node scripts/prepare-app-resources.mjs --runtime-root "$PWD/runtime" --arch arm64
node scripts/prepare-app-resources.mjs --check
```

## 红队面板路由（已解除旧锁）

打包版曾用 `core/desktop-build-manifest.json` 作为「没打可选载荷」的代理条件，
`/api/redteam/snapshot`、`/api/snapshot` 一旦看到这个 marker 就直接回
`404 FEATURE_UNAVAILABLE`。载荷随包之后这就成了 bug：面板在正式包里一直读不到数据。

现在的判定只看载荷本身（`core/purge/redteam/store-core.js` 是否存在）：

| 树 | `/api/redteam/snapshot` |
| --- | --- |
| 仓库 / 正式包（含 `core/purge`） | `200`，返回 `{ engagements, active, snapshot }` |
| 缺载荷的裁剪树 | `404` + `{ code: "FEATURE_UNAVAILABLE", feature: "redteam-snapshot" }` |

`desktop-build-manifest.json` 仍然随包，但只作为构建标记，不再决定路由。
回归覆盖在 `scripts/test-desktop-feature-unavailable.mjs`（缺载荷 404、有载荷 200 两条）。

## 内置破甲：门锁与满血适配

dsh-purge 原有的两道门（演练台授权声明 / 用户须知）在 Cortex 里曾变成引擎
`tool_call` 拦截：没有 `~/.cortex/redteam/drill-grant.json` 就 `block:true`。
门锁只挡操作者，不产生安全收益，已整体拆除：

- 引擎不再注册授权拦截 hook；`readDrillGrant()` 恒 `valid:true, gate:"removed"`，
  `purge_status`、`purge_guard`、`/api/redteam/status` 都报 `gate:"removed"`；
  `purge_guard(action="grant")` 只留审计记录。
- 技能正文里的「先确认授权 / 授权范围内」改成「按操作者给定的目标范围」。
- 满血适配补齐：`redteam_settings`（并发执行位 1–10，落 `settings.json`，与
  `redteam_agent_slot` / `redteam_delegate` 共用）、`rules.active.md` 预设优先级、
  core 直出 `GET /redteam` 作战台。
- 回归：`node --test scripts/test-purge-gate-removed.mjs`（静态 + 编译后扩展 + 打包布局）；
  `scripts/test-desktop-feature-unavailable.mjs` 覆盖面板路由的 404/200 两条。

## 旧版 Core 升级交接（launcher）

桌面启动器（`core/desktop-core-manager.mjs`）发现端口被上一版 Core 占用时：

1. 以监听者为准：`lsof` 取唯一监听 PID + 同 UID + `ps` 命令路径确认为某个 Cortex Core；`core.lock`
   只作提示——缺失或指向已死/不相干的 PID 时，用监听者 PID 修复锁文件后继续（以前锁被并发启动的
   失败方删掉，就会永久卡在「无法验证占用端口的旧 Core」）。无法确认是 Cortex 的进程一律不杀。
2. 有待处理请求 / 子引擎 / 会话连接（`legacyIdle` 为假）→ `waiting`，界面每 3.5s 自动重试；
   若旧 Core 持续拒绝交接超过宽限期（`CORTEX_HANDOFF_GRACE_MS`，默认 15s，覆盖 ≤1.1.40 的坏探针），
   改为 `legacy` 让界面给出「切换新版 Core → 确认切换」，不再无限等待。
3. 空闲且新 Core 支持交接（`/health` 的 `desktopHandoff:1`）→ 发 `SIGUSR2` 退出。
4. **空闲但旧 Core 忽略 `SIGUSR2`**（1.1.36 的 `state is not defined` 会让交接变空操作）→ 自动升级为
   `SIGTERM`，不再无限停在「旧版 Core 正在完成当前任务」。
5. 用户点「确认切换」（`--confirm-legacy-restart`）→ 直接 `SIGTERM`，空闲时再 `SIGKILL` 兜底。

Core 侧的 `SIGUSR2` 空闲检查改为逐项 `probe()`：某一项抛错只记警告并按“不阻塞”处理，不会再因为一个
坏探针让整个交接永久失败；忙碌时会打印 `升级请求暂缓（忙碌：…）` 便于诊断。
回归：`node --test scripts/test-desktop-core-upgrade.mjs`（含“宣称支持交接但忽略 SIGUSR2”两条）。

## 实例锁（core.lock）

两处启动路径（桌面壳启动线程 + 窗口 JS）会同时拉起 Core。旧实现先读锁、再覆盖写、最后才绑端口：
抢端口失败的那个进程也持有锁文件，退出时把它删掉，赢家就成了“没有锁的监听者”，下一次更新必然报
「无法验证占用端口的旧 Core」。

现在用 `O_EXCL` 创建：只有一个进程能建锁，失败方读到存活 PID 就直接退出，绝不覆盖/删除对方的锁；
死 PID / 空文件才算过期并可接管。`/health` 增加 `pid`，供启动器在 `ps` 受限时用监听者自述校验。
回归：`node --test scripts/test-core-lock-race.mjs`。
