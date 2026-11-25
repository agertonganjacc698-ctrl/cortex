# T006 完成报告：统一持久任务追踪、带工具跨 Profile 交接、独立只读 Reviewer 与 Supervision 抽屉（含 UI）

- 完成时间：2026-11-24 11:39（Asia/Shanghai）
- 任务单：[T006.md](../tasks/T006.md)
- 代码基线：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`
- 对照参考源码：
  - `/tmp/ref-sources/dsh-superagent-prototype/prompts/handoff-worker.md`（结构化人工提问升级与显式清零语义）
  - `/tmp/ref-sources/dsh-superagent-prototype/src/app/outbox.ts`（持久化交接回执）
  - `/tmp/ref-sources/claude-code/src/tools/AgentTool/built-in/verificationAgent.ts`（独立只读验收官工具禁令、`VERDICT: PASS|FAIL|PARTIAL` 实证解析与反敷衍降级）
- UI 暴露级别：`L1`（折叠诊断 `traceId` 复制） + `L2`（顶栏「待处理」Supervision 抽屉与跨 Profile 交接/验收轨迹）

## 1. 交付内容

### 1.1 全链路最小追踪契约落地
- **新增文件**：`server/trace-context.mjs`
- **改动文件**：`server/run-store.mjs`
- **实现要点**：
  - 实现 `generateTraceId`（`tr_<12 hex>`）、`generateAttemptId`、`normalizeTraceMeta`（仅接受安全不透明短标识，拒绝路径/空格/控制字符）与 `createChildTrace`（根 `traceId`/`originProfileId`/`originSessionId`/`originMessageId` 单向透传不可伪造，派生时轮换 `attemptId`）。
  - `run-store.mjs` 的 `createRunRecord` 向后兼容保留可选 `trace` 字段（未传入时省略，历史数据零破坏）。

### 1.2 带工具跨 Profile 持久交接信箱
- **新增文件**：`server/profile-handoff.mjs`
- **实现要点**：
  - 原子落盘 `<stateDir>/handoffs/mailbox.json`（有界 100 条环形缓冲），支持全生命周期状态机：`queued → running → awaiting_human | in_review → completed | needs_rework | failed | cancelled`。
  - 双重授权校验：校验来源 Profile 的 T005 `handoffTargets` 白名单与可选目标授权钩子，严禁自交接。
  - 防陈旧覆盖：提交执行报告与验收结论均强制校验 `attemptId`，过期尝试返回 `409 STALE_ATTEMPT`。
  - 显式人工提问/应答（参考 DSH `handoff-worker.md`）：执行者提出具体决策问题时挂起为 `awaiting_human`，只有用户通过 `answerHumanQuestion` 显式作答后才清除问题并恢复执行。

### 1.3 独立只读 Reviewer 与反敷衍质量门禁
- **新增文件**：`server/readonly-reviewer.mjs`
- **实现要点**：
  - 冻结 `REVIEWER_BOUNDARY`（`toolMode: 'read_only'`，显式禁用 `write`/`edit`/`bash`/`powershell`/`agent`/`spawn_subagent` 等）与运行时 `assertReviewerToolAllowed`。
  - `buildReadOnlyReviewPrompt` + `parseVerificationVerdict`：强制解析终行 `VERDICT: PASS|FAIL|PARTIAL`；对缺少 `VERDICT`、无实证的口头敷衍 `PASS`、明细含 `FAIL` 的自相矛盾 `PASS`、以及存在失败机械核验项的 `PASS` 一律自动降级为 `FAIL` 并生成可操作返工说明。

### 1.4 Core 统一接口与前端 L2 Supervision「待处理」抽屉
- **改动文件**：`server/cortex-core.mjs`、`src/components/chat/TopBar.tsx`
- **新增文件**：`src/components/chat/SupervisionDrawer.tsx`
- **实现要点**：
  - `server/cortex-core.mjs` 新增 profile 作用域路由：`GET /api/supervision`（聚合待审批/待验收/阻塞 Run + 待确认/待验收/需返工跨 Profile 交接）、`GET/POST /api/handoffs`、`POST /api/handoffs/answer`、`POST /api/handoffs/review`。
  - `TopBar.tsx` 在任务板/定时任务旁新增克制的 **`待处理`** 入口：无待处理项时静默融入顶栏，有项时亮起琥珀数字徽标；点开 `SupervisionDrawer` 支持内联答复跨 Profile 交接提问、一键跳转待处理会话/任务板、查看最近交接与 Reviewer 验收状态，并在折叠区支持一键复制 `traceId`。

## 2. 验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 统一核心回归（含新增 T006 专项测试） | `node scripts/verify-core.mjs` | **34 套件，582 / 582 通过（0 失败，7.18s）** |
| Server 模块语法校验 | `node --check server/cortex-core.mjs server/trace-context.mjs server/profile-handoff.mjs server/readonly-reviewer.mjs server/run-store.mjs` | **通过（0 错误）** |
| 前端 TypeScript 与生产构建 | `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build` | **0 错误（`vite build` 生产包通过）** |

## 3. 下一步建议

- 进入 **T007**：记忆自清洁（`autoDream` 四阶段整固 + 写入前版本备份与恢复）与受控技能进化闭环（`/learn` 草案蒸馏 + Hermes `curator` 使用统计与可恢复归档回退，含前端 L2 UI）。
