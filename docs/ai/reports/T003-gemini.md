# T003 完成报告：上下文五层压缩接通、断路器持久化与提示词缓存分裂

- 完成时间：2026-11-24 11:03（Asia/Shanghai）
- 任务单：[T003.md](../tasks/T003.md)
- 代码基线：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`
- UI 暴露级别：`L0 / L1`（纯后端隐形增效，未在前端增加冗余技术参数开关）

## 1. 交付内容

### 1.1 请求前确定性工具结果裁剪（`pruneToolResults`）与过期提交守卫
- **改动文件**：`runtime/packages/coding-agent/src/core/agent-session.ts`
- **实现要点**：
  - 在 `AgentSession` 的 `transformContext` 投影链新增 `_installContextPruneProjection()`：仅在当前上下文引擎实现了 `pruneToolResults`（即 `CortexCompressor`）时运行，`LegacyCompressor` 路径零开销、字节级不变。
  - 缓存保护策略：追踪上一轮发包时间 `_lastContextRequestAt`；仅在 **5 分钟缓存已过期（`coldCache === true`）** 或 **当前估算 token 达到压缩阈值 75%** 时触发 Layer-2 确定性裁剪，避免在热缓存窗口内提前破坏前缀命中。
  - **非破坏性保证**：裁剪仅作用于出站请求投影，绝不修改 `sessionManager` 持久化转录与 `agent.state.messages`，完整工具输出继续可供导出、回退与 `session_search` 检索。
  - **Stale-commit leaf 守卫**：在 `compact()` 与 `_runAutoCompaction()` 中于摘要启动前记录 `compactionStartLeafId`，提交 `appendCompaction(...)` 前校验当前会话叶子未发生变化，防止异步摘要完成时覆写已切换或已前进的新分支。

### 1.2 断路器状态原子持久化（Durable Circuit Breaker）
- **改动文件**：
  - `runtime/packages/coding-agent/src/core/context-engine/cortex-compressor.ts`
  - `runtime/packages/coding-agent/src/core/context-engine/index.ts`
  - `runtime/packages/coding-agent/src/core/agent-session.ts`
- **实现要点**：
  - 新增 `CortexGuardState`、`CortexGuardStateStore` 与原子文件存储 `createFileGuardStateStore(filePath)`（临时文件 + `fs.renameSync`，读写异常 fail-open，绝不阻断正常对话）。
  - 持久化字段覆盖无效压缩计数/熔断时间戳、摘要失败冷却截止时间与错误摘要、超时阶梯计数、结构无缩减退避、连续超阈值防抖与上次失败分类。
  - 严格按 `sessionId` 隔离加载；`AgentSession` 在文件持久化会话（存在 `sessionFile`）下自动推导 `<sessionFile>.compressor-guard.json` 传入 `createContextEngine`，内存会话保持 `guardStatePersisted: false` 兼容既有契约测试。

### 1.3 系统提示词 Static / Dynamic 分裂与自适应缓存 TTL
- **新增文件**：`server/prompt-segments.mjs`
- **接通文件**：`server/cortex-core.mjs`
- **实现要点**：
  - `assembleSegmentedPrompt` / `splitSegmentedPrompt` 与 `DYNAMIC_BOUNDARY_MARKER`（`<!-- cortex:dynamic-boundary -->`）：将身份、核心规则、工具约定、富内容格式规范与冻结记忆快照锁定在 `Static Prefix`，将当前时间、工作区/git 状态、活跃目标、临时提示隔离在 `Dynamic Suffix`，并提供 SHA-256 `staticHash` 指纹与 `detectVolatileTokensInStaticPrefix` 静态段易变内容检测。
  - `createAdaptiveCacheTierTracker`（参考 Hermes `prompt_cache_lifecycle/tier.py`）：`auto` 模式下人类对话从 `5m` 起步，避免高频工具循环空付 `1h` 写入溢价；首次空闲超过 `300s`（5m 缓存已自然失效，升档零损耗）后永久升档 `1h`，支持跨压缩 `carryTier`、重启恢复 `restoreFromClock`、LRU 上限与 `5m`/`1h`/机器节奏显式绕过。
  - `server/cortex-core.mjs` 中的 `systemMdSignature()` 切换为仅对静态段计算哈希（避免动态后缀变更触发无谓引擎重启），同时在会话启动和轮次推进时更新自适应缓存层级并注入 `CORTEX_PROMPT_CACHE_TIER` / `CORTEX_PROMPT_STATIC_HASH`。

## 2. 验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 统一核心回归（含新增 3 套上下文与提示词测试） | `node scripts/verify-core.mjs` | **30 套件，562 / 562 通过（0 失败，7.84s）** |
| Server 模块语法校验 | `node --check server/cortex-core.mjs server/prompt-segments.mjs` | **通过（0 错误）** |
| 前端 TypeScript 与生产构建 | `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build` | **0 错误（`built in 18.85s`）** |

新增与纳入核心回归的测试覆盖：
- `scripts/test-context-engine.mjs`（12 用例，验证 `SettingsManager` 默认 `"legacy"` 契约未破坏）
- `scripts/test-cortex-compressor.mjs`（14 用例，含新增：断路器跨重启持久化与会话隔离、`AgentSession` 请求前 `pruneToolResults` 裁剪不污染持久化转录、stale-commit leaf 守卫）
- `scripts/test-prompt-segments.mjs`（5 用例，验证动态字段变更下 `staticPrefix` / `staticHash` 字节恒定、易变 token 检出、自适应 `5m -> 1h` 状态机与 LRU 淘汰）

## 3. 未验证与说明事项

- **运行时打包产物说明**：本次改动已直接在 `runtime/packages/coding-agent/src/` 源码层通过 Node 26 类型剥离全量回归验证；由于离线沙盒环境缺少 `runtime/` 下原生 rolldown/tsc 绑定，未重建 `runtime/packages/coding-agent/dist/bundle/rpc-entry.js` 打包产物。后续在具备完整构建依赖的环境打包发布前，需运行 `scripts/build-pi-runtime.mjs` 同步产物。
- **未修改任何历史未提交业务文件**，未执行 `git commit` / `git push`。

## 4. 下一步建议

- 进入 **T004**：执行循环止损（`empty_response_guard`、统一 `TurnBudget` 预算、结构化 `onTurnSettled`）与文件检查点回退 `fileHistory`（含前端可回退检查点条与差异预览 UI，L2 级）。
