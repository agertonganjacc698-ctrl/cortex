# PR1 桌面候选包与主链验收基线

2026-11-25（Asia/Shanghai）· PR1 基线已交付 · 发布结论：**no-go**

[OBSERVED] 已构建并本地签名隔离 `.app`，资源清单和严格签名校验通过。包内 Core、Pi 和本机测试模型服务完成了普通对话、显式 Plan、两轮 Goal 三条链路。发布仍受候选构建可复现性、跨 Profile 人工交接写入的身份绑定，以及线上模型提供方和桌面渲染验收所限。

## 候选来源与指纹

- 工作区 HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc` 为旧快照；候选取自当时工作树（包括未提交和未跟踪源码）及忽略的 `runtime/`，不是仅由 HEAD 重现。保留原暂存状态；已跟踪文件的状态列表构建前后 SHA-256 均为 `dec9ab832cbb66f2212339de07f175597c6750edf316eab751093ccd75ef2beb`，这只是状态列表校验，不是所有文件内容快照。
- 候选：`/tmp/cortex-pr1-20261125/cargo/aarch64-apple-darwin/release/bundle/macos/Cortex.app`。临时路径可能被系统清理；源码副本、构建输出、测试项目和 HOME 均位于 `/tmp/cortex-pr1-20261125/`。未生成 DMG，未安装、推送或发布。
- `package.json`、包 Info.plist 均为 `1.1.48`；app 与内置 Node 为 arm64。包内独立运行 `/health` 在端口 18766 返回版本 `1.1.48`、`buildId` **`3a70f7b6478934c6154cec7c0efa7c09930e35bffb216fea587abc04c19118ac`**，与对包资源同内容的 staging Core 计算值一致。直接运行需设置 `CORTEX_APP_VERSION`，否则返回 `dev`；桌面启动器会设置该值。历史 8765 的 `1.1.48` / `f9919f900172…` 是用户提供的旧安装证据，本次未访问或操作该实例。
- 包内 manifest SHA-256 `596aa1a396800eef4e49cd8e6e610e97534da2c2e26efbf1f7ae106091770945`；Pi `rpc-entry.js` SHA-256 `c6b42d735932bcf13542c3ad8e2a5f80c859150ee434442a4dea8a6fbe8b5514`；相关 chunk `chunk-WLEYLUDD.js` SHA-256 `2ae29a7d67b384f581857fec8e8c9463b93f7c1ea6c2e3de8a6e8811188fceac`；桌面可执行文件 SHA-256 `8d787513f9d795f969188efb9d8e8350382fc272e57b1d8335708a37d0eb1c34`。前端主 chunk `index-Cik115JA.js` SHA-256 `b6f06156447a3164ffc7955f50f99e895d46bec43e84667dd71a11c0179049d8`，来自同次独立构建，尚未通过运行时 UI 验证。
- `prepare-app-resources.mjs --check --out <包内 resources> --arch arm64` 通过：57 个 Core 模块、16 个扩展、84 个引擎文件；Node 26.0.0、jiti 2.7.0、typebox 1.3.27、ws 8.23.0；内置 purge 1.1.71 与 fujiang 0.4.3。脚本报告凭据与缓存扫描通过。manifest 中记录各文件哈希。

## 按证据的验收矩阵

| 项目 | 结果 | 实际证据与边界 |
| --- | --- | --- |
| Pi、前端、桌面构建 | 通过（有候选差异） | 固定输入 Pi 构建及扩展加载 RPC 烟测通过；独立 `pnpm build` 通过；`pnpm tauri build --target aarch64-apple-darwin` 构建 app，Rust release 1m05s。打包使用另行重建的工作区 runtime，原因见下。 |
| 包内 Core / Pi 基础启动 | 通过 | 包内 Core 用独立 HOME、空项目、18766 启动并取得上述 health；包内 Pi `get_commands` 返回 success，退出码 0。两实例均已停止。没有真实模型回合。 |
| 本地候选签名 | 通过（签名副本） | 原始 `.app` 报 `code has no resources but signature indicates they must be present`。总控在 `/tmp/cortex-pr1-sign-check.Ehh5CK/Cortex.app` 复用 `build-clean-dmg.sh` 的 `ditto`、`xattr`、本地 `codesign --force --sign - --timestamp=none` 步骤后，`codesign --verify --deep --strict` 通过。资源清单哈希一致，以同一隔离构建源码复检通过。主工作区的内置载荷新鲜度检查仍报告差异，正式 DMG 与分发签名待验。 |
| T003 请求前裁剪、断路器 | 通过（产物标记及源码测试层） | 包内 chunk 包含 `_lastContextRequestAt`、`pruneToolResults`、`persistGuardState` 和 `guardStatePersisted`；工作区源码的 session 接入 guardStatePath 和请求前裁剪；`test-cortex-compressor.mjs` 14/14，含重启持久化与非破坏裁剪。未在包内用真实长会话验证效果或重启恢复。 |
| R1/R2 应用权限与合法身份 | 通过（源码及受控测试层） | 包内 Core、安全扩展和 subagent 与本次源码对应文件 SHA-256 一致；防御回归含主 Agent、交接子进程、Profile、独立 Bot 和合法内部交接正例。不是内核级隔离，也不是候选包内完整身份矩阵实测。未开发或运行自主攻击流程。 |
| 跨 Profile 交接人工写入 | 失败（源码审查） | `server/cortex-core.mjs` 的 `/api/handoffs/answer`、`/review` 处理段解析请求 Profile 后直接写账本，未在该处理段核对交接参与方和可信验收者；`requestProfile` 解析请求提供的身份。影响权威回传与验收；本次没有运行利用验证。按交付计划，修复可信身份与角色绑定，或关闭受影响入口后才可有限试用。 |
| 普通对话 | 通过（包内服务和测试模型提供方） | `/agent` WebSocket 回合读取 `calc.mjs`，收到 4 个文本增量并正常结束。桌面渲染和线上模型行为待验。 |
| Plan 调查、确认最新版本交接 | 通过（包内服务和测试模型提供方） | 实际读文件后进入待确认，业务文件内容和交付物状态无变化。编辑为 v2 后批准 v1 返回 `409 stale_plan`。显式确认 v2 后执行器收到修订计划，文件交付并通过核验。`test-plan-system.mjs` 另覆盖工具层只读门禁。 |
| 聊天 `/目标` 两轮及文件交付 | 通过（包内 API、Pi 与测试模型提供方） | 从已开启的会话 Plan 状态发起 Goal，内部规划实际读取，执行两轮实际写入。收到 28 个 SSE 事件及 8 个正文增量，首个文本增量早于首轮结束。`calc.mjs` 修正，`fix-summary.txt` 内容核验通过，终态 `completed`。本样例的 `read` 和 `write` 有开始和结束事件，命令输出增量仍用原 31 事件回归验证。 |
| 暂停、恢复、取消及终态 | 部分通过（受控测试层） | 六套测试覆盖暂停不再派发、恢复已完成步骤、迟到结果及验证；Plan 测试覆盖取消后不能交接。没有候选桌面真实 Goal 暂停／恢复／取消证据。正常取消与未授权应作为明确业务状态。 |
| 子代理与用量 | 部分通过 | 包内单 Agent Goal 样例记录 0 个子代理事件。31 事件源码回归包含模拟子代理。真正启动子代理的协作用例和线上模型 Token 用量待验。 |
| 用户桌面渲染和验收 | 未覆盖 | Rust 启动器和前端硬编码 8765，直接打开会触及已有实例；遵照隔离约束未启动窗口。需要安全隔离桌面环境及用户验收。 |

## 执行记录与局限

1. `node scripts/build-pi-runtime.mjs --out-dir /tmp/cortex-pr1-20261125/pi --cache-dir /tmp/cortex-pr1-20261125/cache` 成功，固定 Pi 输入、catalog 和补丁经构建脚本校验，RPC 扩展加载烟测通过；该普通引擎入口哈希 `acfb8f86ec92b0f547dd947db4749dbf8d03e6e6733a04939f5c7e259422bbc0`。但尝试将其传给 `prepare-app-resources.mjs` 时，脚本明确拒绝：缺少内置 `cortex-purge`。固定构建的补丁还描述 guard 状态仅驻内存，不能将它等同于后续打包引擎。
2. 按现有桌面说明，复制忽略的工作区 `runtime/` 到隔离副本并运行 `node scripts/patch-engine-purge.mjs --build`。首次失败于 `src/core/extensions/loader.ts:366` 的 TypeScript 联合类型。**仅在隔离副本**将 `settings.register` 按 boolean/string 分支构造匹配类型的 flag 默认值，重建通过；类型不匹配的默认值会被忽略，属于候选行为差异，需在正式源码路径审阅及验证。原工作区未修复此文件，候选不能仅由仓库 HEAD 和固定构建入口复现。
3. `pnpm build` 在隔离副本通过；首次使用指向原 `node_modules` 的链接时 pnpm 因非 TTY 拒绝处理模块目录，改为复制依赖后成功。`CORTEX_RUNTIME_ROOT=<隔离 runtime> CORTEX_NODE_ARCHIVE=<已有归档> CARGO_TARGET_DIR=<隔离目录> pnpm tauri build --target aarch64-apple-darwin` 成功。包内 `--check` 与架构检查通过。独立 Core 的 HOME、项目、端口及环境均隔离，无真实用户 Profile 或凭据。
4. 六套命令：`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-conversational-goal.mjs scripts/test-goal-system.mjs scripts/test-goal-live-stream.mjs scripts/test-goal-event-stream-ui.mjs scripts/test-plan-system.mjs scripts/test-turn-loop-guards.mjs`，22/22，4.79s；事件为受控引擎而非真实 LLM。`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-security-policy.mjs scripts/test-profile-no-external-agents.mjs scripts/test-dual-profile-handoff.mjs scripts/test-bots.mjs`，61/61，8.88s。首次遗漏 hook 的同组测试为 32 通过、2 个测试文件因缺 `typebox` 失败；补上项目 hook 后通过。`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-handoff-child-no-external-agents.mjs scripts/test-run-authorization.mjs`，18/18，2.97s。`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-cortex-compressor.mjs`，14/14，0.86s。以上是在工作区源码及测试夹具层，不是包内逐项运行。输出中的模拟子代理不代表真实委派。
5. 常见模型 API 环境变量在本进程均未设置；没有读取或迁移真实用户 Profile 配置来填补测试。真实首增量、工具时序、文件验收、取消、子代理和 Token 均未知。
6. 总控复用 `verify-goal-real-stream.mjs` 的隔离结构，改接包内 Node、Core 和 Pi。临时脚本 `node /tmp/cortex-pr1-packed-fixture.aSbjPR/three-modes.mjs` 通过，日志为同目录 `three-modes.log`，SHA-256 `28f6e0f139f9fae9cf3c073fb44d343920f972b21767ad820cb144e19e48da21`。使用临时 HOME、项目和随机端口，通过本机 OpenAI 兼容测试端点发出预先定义的增量及文件工具请求。候选 Core `buildId` 与前述包一致。该记录验证包内传输、工具、版本交接和确定性验收，线上模型的完成率、时延和 Token 仍需单独采样。

## 最小后续

1. 总控确定跨 Profile 人工交接受影响写入口的可信身份、参与方与角色绑定修复，或在有限试用中关闭入口，并对合法操作及拒绝情况复验；保留主 Agent、内部交接和已授权独立 Bot 的既定身份。
2. 将隔离 runtime 编译修正与固定 Pi 构建和内置扩展的来源差异纳入可复现构建方案；重建后核对 T003 及 R1/R2 的包内指纹，按现有发布机制单独验证签名和镜像。
3. 在不触及现有 8765 与真实 Profile 的桌面隔离环境中，使用明确授权的模型与临时项目执行普通对话、只读 Plan 和确认最新版交接、至少两轮 `/目标` 文件交付；记录首次真实增量、工具、停止/恢复或取消、验证终态、真实子代理数、耗时及可用 Token。完成人工桌面验收后再根据证据更新状态。

本报告没有改写 `STATE.md` 的历史验收结论；PR2/PR3 范围由总控决定。
