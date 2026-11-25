# T004 完成报告：执行循环止损、统一轮次收口与文件检查点回退（含 UI）

- 完成时间：2026-11-24 11:12（Asia/Shanghai）
- 任务单：[T004.md](../tasks/T004.md)
- 代码基线：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`
- UI 暴露级别：`L1`（止损/预算温和提示） + `L2`（文件检查点回退与差异预览 UI）

## 1. 交付内容

### 1.1 执行循环止损、统一预算与结构化 `onTurnSettled`
- **新增文件**：`server/turn-loop-guards.mjs`
- **接通文件**：`server/cortex-core.mjs`
- **实现要点**：
  - `createEmptyResponseGuard`：连续 2 次同 `(model, provider, finishReason)` 确定性空回复直接跳过剩余重试并触发止损提示；单次空回估算成本 `>= $0.25` 时重试预算从 `3` 降为 `1`；含思考 token、证据混杂或未知定价时 fail-open。
  - `createTurnBudget`：统一轮次迭代/工具调用预算计数器，支持 `consume`/`refund` 并在达到 `warningRatio`（默认 `0.80`）时发出一次性温和收敛提醒（L1，不刷屏）。
  - `runTurnSettledPipeline` / `runTurnSettledPipelineSync`：结构化轮末收口管道；在 `cortex-core.mjs` 中按 `fileEvidenceAndCheckpoint → doneEvent → backgroundReview` 同步收口，单段异常完全隔离，保证终端 `done` 事件与轮次锁释放永不被阻塞。

### 1.2 按轮次绑定的文件检查点与冲突感知安全回退 API
- **改动文件**：`server/turn-file-evidence.mjs`、`server/cortex-core.mjs`
- **新增文件**：`server/file-checkpoints.mjs`
- **实现要点**：
  - `turn-file-evidence.mjs` 新增非破坏性只读 `exportSnapshots()`，导出本轮写/改/删前后的有界文本快照（完全沿用规范工作区路径、符号链接逃逸拦截与敏感文件黑名单，零改动 `toTurnFileReportEvent` 既有线协议）。
  - `file-checkpoints.mjs` 按 `(profileId, sessionId)` 原子落盘至 `<stateDir>/checkpoints/<safeSessionId>.json`（有界环形缓冲：单会话最多 30 个检查点、单检查点最多 50 文件、单快照上限 256KB）。
  - `previewRestore()` 逐文件比对当前磁盘内容与轮末 `afterHash`，精准识别**本轮结束后用户手动修改冲突**并生成精简行级 diff 预览。
  - `restoreCheckpoint()` 默认自动保护并跳过冲突文件，仅在显式 `forceConflicts: true` 时覆盖，支持还原修改、删除本轮新建文件与重建本轮误删文件。
  - `cortex-core.mjs` 新增 profile+session 强隔离 HTTP 路由：`GET /api/checkpoints`、`POST /api/checkpoints/preview`、`POST /api/checkpoints/restore`，并在轮末 `turn_file_report` 事件附带可选 `checkpointId`。

### 1.3 前端 L2 轻量文件回退与差异预览 UI
- **改动文件**：`src/types/index.ts`、`src/lib/turnDeliverables.ts`、`src/components/chat/TurnDeliverables.tsx`
- **新增文件**：`src/components/chat/CheckpointRestoreModal.tsx`
- **实现要点**：
  - `MessageFileReport` 与 `normalizeTurnFileReport` 向后兼容保留可选 `checkpointId?: string`（未提供时不输出字段，既有单测完全不受影响）。
  - 在「已编辑 N 个文件」卡片头部右侧按需出现克制的 **`回退修改`** 按钮（无检查点时不渲染，零视觉噪音）。
  - 点击后弹出轻量差异预览确认框：逐文件勾选、操作类型与冲突警示标签、可展开 `-`/`+` 等宽差异视图、轮后手动修改默认取消勾选且需二次确认方可覆盖；还原完成后回显简洁状态并标记「已回退」。

## 2. 验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 统一核心回归（含新增 2 套 T004 专项测试与源码复核补强） | `node scripts/verify-core.mjs` | **32 套件，575 / 575 通过（0 失败，7.07s）** |
| Server 模块语法校验 | `node --check server/cortex-core.mjs server/turn-loop-guards.mjs server/file-checkpoints.mjs server/turn-file-evidence.mjs` | **通过（0 错误）** |
| 前端 TypeScript 与生产构建 | `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build` | **0 错误（`built in 18.40s`，2366 模块）** |

新增并纳入 `scripts/verify-core.mjs` 的测试覆盖：
- `scripts/test-turn-loop-guards.mjs`（5 用例：2 次确定性空回止损、思考 token fail-open、高成本 `$0.25` 削减重试预算、`TurnBudget` consume/refund 与一次性 80% 提醒、`onTurnSettled` 同步/异步错误隔离）
- `scripts/test-file-checkpoints.mjs`（3 用例：新增/修改/删除三类文件快照与完整还原、轮后手动修改冲突检测与默认保护 + 强制覆盖、环形缓冲上限与跨 Profile 隔离）

## 3. 未验证事项

- 浏览器实机交互点击「回退修改」弹窗未在桌面 Tauri 窗口中人工点验；前端组件与接口契约已通过 `tsc --noEmit`、`vite build` 与 `verify:core` 覆盖。
- 未修改历史未提交业务文件，未执行 `git commit` / `git push`。

## 4. 下一步建议

- 进入 **T005**：Profile 真隔离（修复 `src/store/useWorkspaceStore.ts` 按 Profile 分片存储 + 修复 `/api/mcp` 按当前 Profile 视图对齐）与 Profile 结构化专业边界声明（角色职责 / 工具权限 / 交接目标白名单 + 前端 Profile 设置页配置卡片）。
