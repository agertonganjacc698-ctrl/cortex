# Cortex 当前源码链路核查（CHAIN-CURRENT-DEEPSEEK）

- 核查日期：2026-11-25（Asia/Shanghai）
- 仓库：`/Users/zy/Desktop/cortex`
- 分支：`main`；HEAD：`21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（仓库仅一个初始快照提交）
- 工作区：保留全部未提交改动，未 commit / stash / clean；审计开始时 `git status --porcelain` 为 333 项，00:28 快照为 335 项，01:05 为 338 项（并发写入仍在继续；`server/cortex-core.mjs` / `run-executor.mjs` 的 hash 自 00:26 未变）
- 审计性质：只读静态核查。未修改业务代码/配置/真实 Profile/业务数据，未启动或重启 Core，未派发任务，未调用真实模型或外部 Agent，未运行测试与服务。
- 审计快照时间：**2026-11-25 00:28:03（Asia/Shanghai）**。窗口内仍有另一会话在写：`docs/ai/reports/T003-4-gemini.md` 于 00:23:42 落盘，`server/cortex-core.mjs` 最后 mtime 为 00:26:31。本报告行号以该时点读到的文件状态为准；若继续有人改动，行号可能漂移。
- 核查方法：6 个只读 Agent 并行分链路追踪 + 主核查者独立核对文档、运行版本与并发基线；旧报告仅作线索，不作证据。

> 状态标签约定：
> - **静态可达**：从真实入口/注册点/调用方能追到实现，本轮只读代码确认。
> - **部分接通**：主路径存在，但关键环节缺一环，或仅部分入口覆盖。
> - **仅配置/提示词**：只有配置项、提示词或模块导出，未见宿主调用方。
> - **旧报告声称**：仅出现在既有报告中，本轮未在源码重新确认。
> - **本轮观察**：本轮实际执行的只读命令/读取结果（非业务运行）。
> - **未发现**：按入口与关键词追踪后无实现。
> - **无法核实**：缺少可安全观察的证据（如无运行进程）。

---

## 0. 结论速览（交接先读）

1. **当前源码基线**：`main` @ `21ce966` + 全部未提交改动；审计窗口内另一会话刚落地 T003-4（Profile 禁调外部 Agent），`server/cortex-core.mjs` 最后写入 00:26:31。**当前没有运行中的 Core/Vite**；旧报告的 PID 已失效。
2. **运行产物漂移**：T003 的 `_installContextPruneProjection` / `CortexGuardStateStore` 只在 `runtime/.../src` 源码层，**不在当前 `rpc-entry.js` bundle**；`/Applications/Cortex.app` 是 11-24 21:46 的中间构建，旧于 T003-4 与 00:26 的 Core 修改。开发态 Core 从源码生效，但引擎不会执行 T003 的新裁剪/断路器持久化。
3. **聊天与身份**：主 Agent 与命名 Profile 走同一引擎；身份由服务端 `profileRegistry.resolve(requestedId)` 决定，**不认显示名/自报字段**；请求缺失 profile 回落 `default`。Plan 只读由 flag 文件 + 引擎 `tool_call` 白名单强制，优先于 subagent/approve 旁路。
4. **D001**：命名 Profile 在外部 Agent 管理器/工具面被程序强制拦截，且与 duty/read_only/no_shell 解耦；但存在**显式绕行与静态边界**：A→default 交接后由 default shell 外调（需 default 入站授权）、命名 Profile 名下外部 Bot、`npm exec/yarn dlx/pnpm dlx/pipx`、xargs/find -exec/eval/make/docker run/osascript、未登记改名脚本、远程/项目 `.pi/mcp.json`。**无 OS 沙箱。**
5. **Goal**：状态机、预算、暂停/恢复/取消、迟到结果谓词、SSE 真实流式（文本/思考/工具/子代理/委派）静态可达；聊天 `/目标` 不强制计划批准；**Kanban Goal 卡片仍存在且仍强制批准**；聊天创建的 Goal 无 `awaiting_review` 人工通过 UI；默认 `deliverable_ready` 仅按输出 ≥40 字自动通过；`stopConditions` 未硬执行；无独立 `replan` 路由。
6. **工作流/Bot/外部 Agent**：Staged/Room/普通 Kanban/Cron 均**未接入**统一职责准入/委派完成门禁；只有 Kanban goal_mode 经 `runExecutor` 间接获得。三个“只读”入口确有写盘副作用。Bot 私聊/群聊/群任务真实；T008 准入未接普通 UI、去重跨请求失效、catchup 无执行器；外部 Agent 有 ACP/Codex/Claude Code 适配，**未发现 Gemini CLI/MCP 适配**。
7. **统一任务与学习**：统一任务视图是真只读五源聚合、不按标题/时间猜测；Handoff `verdict` 与 `approved` 错配导致 PASS/FAIL 都显示 unknown。学习有模块/路由/回退，但无“任务结果→候选经验”自动链路、无效果检查/淘汰；Memory 召回不覆盖 Goal/定时/群 Bot。
8. **最大冲突**：D003 “Goal 卡片已移除”与 Kanban Goal 卡片/coordinator 仍存在；D001 “无条件禁止”在显式 A→default 交接与命名 Profile 名下外部 Bot 等边界上需加限定；Ticket→Assignment→Report→Review 尚未形成共用契约（仅 Goal 卡↔Run 有明确外键）。
9. **专家团**：**未发现**独立“专家团”入口。最接近的是 Staged/Room 阶段协作：模型生成计划、host 校验拆分、stage 串行屏障、阶段内并行、`key@version` 依赖、独立 Reviewer 严格 PASS、调用工具者可拿已验证 artifacts；但无自动专家路由、统一团队面板、递归团队、群侧 artifact 回传。普通聊天仍以单次 `delegate_profile` / 并行 `subagent.tasks[]` 为主（3.3 E）。
10. **唯一最小后续任务**：把 `CORTEX_HANDOFF_CHILD=1` 的交接子进程纳入外部 Agent 硬边界，封堵 A→default 的 shell/MCP 外调；理由、复用点与验收见第 8 节。

---

## 1. 当前代码基线与阅读范围

### 1.1 工作区状态（本轮观察）

- `git diff --stat`（已跟踪文件）：90 个文件变更，33,784 行新增 / 4,662 行删除（含 `src-tauri/icons/*` 二进制图标变化）。
- 关键未提交业务改动集中在：`server/cortex-core.mjs`、`server/run-executor.mjs`、`server/profile-*.mjs`、`server/security-policy.mjs`、`server/extensions/cortex-*.js`、`server/workbench-capabilities.mjs`、`server/external-agents.mjs`、`server/bot-room-capabilities.mjs`、`src/lib/goalEventStream.ts`、`src/store/useGoalRunStore.ts`、`src/components/chat/*`、`scripts/test-*.mjs`。
- `docs/`、多数新增 `src/lib/*.ts`、`src/store/*.ts` 为未跟踪文件（`??`），不能在 `git diff` 中看到；必须直接读取文件。
- 审计窗口内另一会话（T003-4）于 00:07–00:26 写入：`profile-capabilities.mjs`、`external-agents.mjs`、`workbench-capabilities.mjs`、`extensions/cortex-workbench-capabilities.js`、`bot-room-capabilities.mjs`、`security-policy.mjs`、`extensions/cortex-security.js`、`extensions/cortex-subagent.js`、`run-executor.mjs`、`run-events.mjs`、`cortex-core.mjs`、`scripts/test-profile-no-external-agents.mjs`，以及 Goal 前端 `goalEventStream.ts` / `useGoalRunStore.ts` / `GoalStatusStrip.tsx` / `RunPanel.tsx` / `TurnActivity.tsx` 等。**T003-4 报告是线索，本轮仍对当前源码独立复核。**

### 1.2 本轮实际读取范围

已完整读取或逐段读取：

- 协作入口与决策：`docs/ai/PROJECT.md`、`START.md`、`STATE.md`（T003-3 版与 00:23:47 的 T003-4 版）、`ACCEPTANCE.md`、`TRACE-CONTRACT.md`、`runtime/AGENTS.md`（适用于 `runtime/` monorepo 的开发规则，不是 Cortex 产品协作文档）。
- 报告：`T002-gemini.md`、`T003-gemini.md`、`T002-1/2/3-gemini.md`、`T003-1/2/3/4-gemini.md`、`T004`–`T008-gemini.md` 全文；`T001-gemini.md` 仅读标题结构（未逐段全文）。
- 任务单：`docs/ai/tasks/T002.md`、`T003.md`（T003-4 无独立任务单）。
- 架构线索：`docs/CORTEX_CURRENT_ARCHITECTURE.md` 全文；`docs/ai/FUSION-BLUEPRINT.md` 仅标题与阶段划分。
- 运行版本：`src-tauri/src/lib.rs`、`src-tauri/tauri.conf.json`、`server/desktop-core-manager.mjs`、`server/desktop-core-build.mjs`、`runtime/packages/coding-agent/dist/bundle/rpc-entry.js`、`scripts/prepare-app-resources.mjs` 相关段、`package.json`、`/Applications/Cortex.app/Contents/Resources/resources/core/*` 文件清单与哈希、`server/cortex-core.mjs` 的 `ENGINE_ENTRY`/health 段。
- 业务源码：由 6 个 Agent 按入口追踪，覆盖 `server/cortex-core.mjs` 的 WS/HTTP/Run/Handoff/Workbench/Bot 路由、`run-executor.mjs`、`run-store.mjs`、`run-verifier.mjs`、`profile-duty-admission.mjs`、`profile-handoff.mjs`、`staged-workflow.mjs`、`room-staged-workflows.mjs`、`room-tasks.mjs`、`kanban-dispatcher.mjs`、`kanban-store.mjs`、`kanban-goal-coordinator.mjs`、`subagent-store.mjs`、`extensions/cortex-subagent.js`、`extensions/cortex-profile-settings.js`、`extensions/cortex-workbench-capabilities.js`、`extensions/cortex-security.js`、`bots.mjs`、`bot-rooms.mjs`、`bot-external-turns.mjs`、`bot-admission-guard.mjs`、`external-agents.mjs`、`external-agent-protocols.mjs`、`unified-task-view.mjs`、`memory-*.mjs`、`learn.mjs`、`skill-curator.mjs`、`turn-loop-guards.mjs`、`readonly-reviewer.mjs`、`src/lib/cortexEngine.ts`、`src/store/useChatStore.ts` 与 Goal 前端组件。具体到函数与行号的证据见各章节。

### 1.3 未读/未验证范围（诚实声明）

- 未逐行通读 `server/cortex-core.mjs` 全部 16,663 行；只读取了入口、路由、授权与执行器接入段。未读到的分支不得据此报告推断。
- 未读取 `src/` 全部组件与样式；前端结论限于与链路有关的事件消费、Goal/Run 渲染与入口。
- 未读 `docs/` 下除上列之外的旧文档（如 `ADAPTATION-*`、`AGENT-REFORM-*`、`CORTEX_MODULE_AUDIT.md`、`CORTEX_DUAL_*`、`DESKTOP-PACKAGING.md` 等）。
- 未运行任何测试；`scripts/verify-core.mjs`、`scripts/test-*.mjs` 仅作为“测试覆盖线索”阅读，不代表本轮测试通过。
- 未读取 `runtime/packages/coding-agent/src/` 的全部 TypeScript；仅定向核对与执行循环、上下文压缩、Plan/Subagent 有关的符号。
- 无运行中的 Core/Vite，无法做任何运行时验证；所有“运行态”结论均标注为无法核实。

---

## 2. 实际运行版本核查

### 2.1 当前是否有运行实例（本轮观察）

2026-11-25 00:25 左右执行 `lsof -nP -iTCP:8765 -sTCP:LISTEN` 与 `lsof -nP -iTCP:1420 -sTCP:LISTEN` 均无输出；`ps` 未见 `cortex-core`、`Cortex.app`、`vite` 进程。

结论：**当前没有正在运行的 Cortex Core/Vite 实例**。旧报告（T002-3 / T003-3）中的 Core PID `40521`、Vite PID `40730` 已不存在；不能据此判断当前界面实际加载的代码版本。任何“当前界面已运行某版本”的说法本轮都属于**无法核实**。

### 2.2 启动配置加载哪个 Core / 执行器（静态可达）

| 场景 | Core 脚本 | 执行引擎 | 证据 |
| --- | --- | --- | --- |
| 开发态桌面（Tauri dev） | 工作区 `server/cortex-core.mjs`（系统 Node） | 工作区 `runtime/packages/coding-agent/dist/bundle/rpc-entry.js` | `src-tauri/src/lib.rs:56-99`（`ensure_cortex_core` 开发分支；第 92 行 `project_root.join("runtime/.../rpc-entry.js")`；第 70-88 行候选路径） |
| 打包态 `.app` | App 内 `Contents/Resources/resources/core/cortex-core.mjs` | App 内 `Contents/Resources/resources/core/engine/rpc-entry.js` + App 自带 Node | `src-tauri/src/lib.rs:100-120`（不可回退到开发检出；第 116 行 engine 路径；第 118-121 行 Node 缺失即失败）；`src-tauri/src/lib.rs:125-133`（`desktop-core-manager.mjs` + `CORTEX_ENGINE_ENTRY`） |
| 浏览器/手动开发 | `npm run core:server` → `node server/cortex-core.mjs` | 默认 `CORTEX_ENGINE_ENTRY` 或工作区 bundle | `package.json:11`；`server/cortex-core.mjs:198-201`（`ENGINE_ENTRY` 优先 env，否则工作区 bundle）；`server/cortex-core.mjs:207`（`desktopBuildId`） |

补充：桌面启动并不是 Rust 直接 `spawn` Core，而是 Rust 调 `desktop-core-manager.mjs`（`src-tauri/src/lib.rs:125`），后者再 `spawn(process.execPath, [core])`（`server/desktop-core-manager.mjs:127-145`，core 路径在第 13 行），并通过 `/health` 的 `buildId` 判定是否切换旧 Core（同文件 141-145、181-190）。`buildId` 由 `desktopCoreBuild(directory, engineEntry)` 对 `server/` 与 `server/extensions/` 下 `.mjs/.js` 内容 + `desktop-build-manifest.json`（或引擎入口文件）哈希得到（`server/desktop-core-build.mjs:5-30`；调用 `server/cortex-core.mjs:207`；health 返回 `version/buildId` 于 `server/cortex-core.mjs:7174-7175`）。

### 2.3 源码与 `rpc-entry.js` 构建产物的关系（本轮观察）

- `runtime/packages/coding-agent/dist/bundle/rpc-entry.js` 只有 1,118 字节，是薄启动器：`import{configureHttpDispatcher,main}from"./chunks/chunk-XM6OSEBH.js"` 等 20 余个 chunk，随后 `main(["--mode","rpc",...])`。它不是完整引擎实现，真正的执行逻辑在 `runtime/packages/coding-agent/dist/bundle/chunks/*.js`。
- 时间戳：`rpc-entry.js` 与多数 chunk 为 `Nov 23 23:12`；主 chunk `chunk-XM6OSEBH.js` 被改为 `Nov 25 00:10`（大小 2,746,174 字节）。而 `runtime/packages/coding-agent/src/core/agent-session.ts`、`cortex-compressor.ts` 的 mtime 为 `Nov 24 10:57–10:58`。
- **T003 的源码改造未进入执行产物**：在 workspace 主 chunk 与 App 内主 chunk 中检索：
  - `_installContextPruneProjection`：0 次；`CortexGuardStateStore`：0 次；
  - `CortexCompressor`：2 次；`ineffectiveTrippedAt` / `structuralBackoffUntil`：各 9 次（旧压缩器字段）。
  - 这与 T003 报告自述（“未重建 `rpc-entry.js`，源码通过 Node 类型剥离回归”）和 STATE 备注一致。结论：**T003 的请求前裁剪投影与断路器文件持久化只存在于 `runtime/.../src/` 源码层，不在当前 `rpc-entry.js` 构建产物中；由 Core 实际 spawn 的引擎不会执行这两项**（静态可达 + 本轮观察；不等于 T003 报告造假，它明确声明了未打包）。
- 工作区引擎与 App 内引擎并不相同：两主 chunk 大小 2,746,174 vs 2,746,049 字节；首个差异位于计划模式工具名列表，工作区含 `workbench_read` / `workbench_list` / `workbench_git_status` / `workbench_git_diff`，App 内不含；对齐前缀共有 137,517 个差异字节。两者都含 `cortex-purge` 字样（各 4 次）。结论：**打包 App 的引擎比当前工作区引擎旧，且不是同一构建产物**（本轮观察）。
- 打包 App 与当前工作区 Core 也不同：App `cortex-core.mjs` 632,466 字节 / 16,062 行，mtime `Nov 24 21:46`；工作区 655,255 字节 / 16,663 行，mtime `Nov 25 00:26`。App 的 `profile-duty-admission.mjs` 与工作区哈希相同；`extensions/cortex-subagent.js` 哈希不同；App 内 Core 含 T003-3 符号（`resolvePersistedRunProfile` 等 10 处，工作区 11 处）。App 资源清单 `src-tauri/resources-desktop/core/desktop-build-manifest.json` 的 `generatedAt` 为 `2026-11-24T13:47:01.652Z`（= 21:47 CST），与 App 文件 mtime 吻合。结论：**App 是 2026-11-24 21:46–21:47 的中间构建，包含 T003-3 但晚于它的 T003-4 与 00:26 最终改动均未进入 App**；不能把它当作当前工作区版本。

### 2.4 运行版本结论

1. 当前无运行实例，无法核实“用户界面上正在跑哪一版”。
2. 若用户现在用开发态桌面/`npm run core:server` 启动，会加载**工作区 Core（源码 `.mjs` 实时生效）**与**工作区引擎 bundle（旧于 `runtime/src`，且比 App 引擎多一组 plan-mode 工具名）**。
3. 若用户打开 `/Applications/Cortex.app`，会加载 App 内的旧 Core 与旧引擎，**不含 T003-4 及 00:26 的 Core 修改**。
4. `rpc-entry.js` 源码与产物漂移是确定事实：`runtime/.../src` 的 T003 改造未进入 bundle；任何依赖 T003 上下文裁剪/断路器持久化的行为，在当前实际执行引擎中都**不可达**。

## 3. 链路覆盖（分批汇总）

### 3.0 真实链路图（精简，交接用）

```text
用户/事件
 ├─ Chat UI（FloatingInput/Chat）── WS prompt(profile, session, planMode, approvalMode) ─┐
 ├─ Goal UI（/目标、GoalStatusStrip、GoalFromMessage、Kanban Goal 卡）── HTTP /api/runs ──┤
 ├─ Kanban UI ───────────────────── HTTP /api/kanban/*（GET 也会建库/启动 tick ✗ 非只读）┤
 ├─ Bots UI（私聊/群聊/群任务）──── WS ?bot=<id> / HTTP /api/bot-rooms/:id/send、tasks ──┤
 └─ Settings/Workbench ──────────── HTTP /api/mcp、/api/workbench/*、/api/handoffs ───────┤
                                                                                          ▼
[Cortex Core :8765, server/cortex-core.mjs]
  profileRegistry.resolve(请求 profile) = 服务端身份；Plan flag + 引擎 tool_call 白名单
  ├─ runExecutor → runs.json → verifyRun → SSE /api/runs/events → Goal/Run 前端
  ├─ handoff mailbox → executeProfileHandoff → B 独立引擎 → in_review/人工 PASS → A 原 session
  ├─ workbench lease → subagent / delegate_profile / staged workflow（节点无工具）
  ├─ bots：Profile Bot（源 Profile 记忆/技能）| 外部 Bot（独立进程，无 Cortex 记忆）
  └─ spawn：
       ├─ engine bundle rpc-entry.js（开发态/工作区；T003 源码改动不在产物 ✗）
       ├─ subagent（同 Profile；CORTEX_SUBAGENT=1；ALLOWED=0；无 capability）
       ├─ external ACP/Codex/Claude（仅 default/外部 Bot；命名 Profile 403；例外见 B-4/H-2）
       └─ handoff child（命名 B 无工具；B=default 时 shell/MCP 外调未拦 ✗）

Storage：~/.cortex/runs.json · bots.json · handoffs/mailbox.json · profiles/<id>/{memories, agent/skills, state, sessions}
未接通/未发现：专家团独立入口 ✗ · Bot 定时/事件唤醒 ✗ · Staged/Room/普通 Kanban/Cron 未接职责/委派门禁 ✗ ·
打包 App 使用旧 Core/引擎（≠ 当前工作区）✗ · T003 引擎能力未进 bundle ✗
```

> 图例：`✗` 表示“未接通/未发现/无法核实”；实线箭头表示当前源码静态可达。所有“边界”均为应用层身份/路径约束，不是 OS 沙箱。

### 3.1 链路 A/B：普通聊天、Profile 独立执行、Plan 只读边界

核查时点：2026-11-25 00:40:41 CST。核心文件 mtime 与第 1 节一致。

#### A-1. 普通聊天链路（静态可达）

1. 前端发送：`src/lib/cortexEngine.ts:1640-1652` 的 WS `prompt` 携带 `profile`（来自 `useProfileStore.currentProfileId`，persist，缺省 `default`；`src/store/useProfileStore.ts:36,91,278`）、`sessionId`、`workspacePath`、`planMode`、`approvalMode` 等。显示名称不参与。
2. WS 升级：`server/cortex-core.mjs:13682-13698` 校验 Origin（`tauri://localhost`、`tauri.localhost`、`localhost/127.0.0.1`，空 Origin 放行）；**未校验路径 `/agent`，任何路径升级均接受；无同 UID 进程认证**。
3. 连接：`13932-13946`；非 Bot 时 `currentProfile = profileRegistry.resolve()`（默认 `default`，`14002`）。
4. 身份：`15659-15662` 从 `data.profile` 取 id（缺省/空 → `default`），`15691-15701` 用 `profileRegistry.resolve(requestedId)`；`server/profiles.mjs:777-811` 只接受严格 id（`PROFILE_ID_RE`、非符号链接、有身份文件），**不存在按显示名/描述解析**。`isTrustedMainAgentProfile` 只认 `isDefault===true && id==='default'`（`profile-capabilities.mjs:29-35`）。
5. Profile 切换：`15710-15741` 若请求 id 与当前不同，先 `ensureProfileSeeded`、杀掉旧 `coreProcess`、释放锁、切换 currentProfile；同连接不跨 Profile 复用 engine。缺失 profile 每轮回落 `default`，不粘滞。
6. 分叉点：命名 Profile 独占 engine 锁（`14445-14458`）与 live-turn 队列（`15692`；`server/live-turn-queue.mjs:1-36`）；命名 Profile 工作区默认限制在 `home/workspace`（`1540-1582`）；`CORTEX_EXTERNAL_AGENT_ALLOWED` 仅 `default` 为 `'1'`（`14383`、`3560`）。**聊天执行本体同一代码路径，都是同一个 engine bundle。**
7. Plan/职责预检：服务端 plan 标志（A-2）；职责准入在 `15834-15841`（无工具判定）。`turnCapabilities` 在 `15928-15935` 构造，`planning` 直接取自服务端 `currentPlanMode`，供 capability 端点二次拦截。
8. Engine 启动：`startCoreProcess`（`14325-14399`；报告中旧称 `spawnPi`，当前源码中**未发现** `spawnPi` 符号）。参数 `[ENGINE_ENTRY, '--session-dir', profile.sessionDir]`，**没有 `--no-tools/--no-extensions/--no-skills/--no-context-files`**；env 关键项：
   - `CORTEX_PROFILE`（14381）、`CORTEX_PROFILE_HOME`（14382）、`CORTEX_EXTERNAL_AGENT_ALLOWED`（14383）、`CORTEX_PLAN_MODE_FILE`（14390-14393）、`PI_CODING_AGENT_DIR`（14398）。
   - cwd=currentWorkspaceDir；两个 `--extension`（capability/browser，14463/14471）；`spawn` 于 14475-14479。
9. 消息派发：最终 `coreProcess.stdin.write(JSON.stringify(piReq))`（16392-16408）；plan 提示词在 16296-16299 仅作提示。
10. 结果回传：stdout JSONL → `handlePiRawEvent` → `sendEvent`；事件含 `text_delta`、`thought_delta/thought_finish`、`tool_start/tool_finish`、`steps_update`、`artifact_update`、`notice`、`context_compacted`、`error`、`done`。`done` 在 `agent_settled` 管线发出（15566-15581）；输出门禁拒绝草稿时 `text_replace:''`（15006）；职责委派未满足时也 `text_replace`（15448）；出错时只发 `error` 不发 `done`（15364）。Bot 直聊有拦截层（14571-14595），5 分钟硬超时（16403-16405）。
11. 其他执行器参数：`runProfileSessionPrompt`（3601-3638；stateless → `--no-session --no-tools`；workflowIsolation 追加 `--no-context-files --no-skills --no-extensions --no-prompt-templates`；强制 stateless+无 tools+无 capability，3607-3609）；`runTaskOnEngine`（3746-3869；`--no-session --thinking low`，可选 `--no-tools/--tools/--exclude-tools/--no-mcp`，capabilityScope 才加载 capability extension）；`taskEngineEnv`（3517-3571）。

**A 链路状态：静态可达。** 主 Agent 与命名 Profile 走同一执行器，身份由服务端 `profileRegistry.resolve` 按请求 id 决定，不信任显示名/自报字段；工作区、锁、队列、外部 Agent 环境边界按 Profile 区分。

#### A-2. 存储与结果归属

- 聊天 engine session 在 `profile.sessionDir`；恢复时要求 realpath 位于该 Profile sessionDir（`findResumeSessionPath 14250-14267`）；session map 在 Profile stateDir（14394）。
- Bot 消息写 `bot.storageProfileId` 的 conversations（`saveBotMessage 1285-1290`；连接处 resolve storage profile 13883）；外部 Bot 的 client `profile` 字段只校验 botId，服务端随后用 `source.profileId`/`storageProfileId` 覆盖（15663-15683）。
- Run/Plan 在 `~/.cortex/runs.json`（`runStore = createRunStore(CORTEX_DIR)`，`cortex-core.mjs:4193`；`run-store.mjs:877-894`），每条 `run.profileId` 严格过滤。
- Plan flag：会话 flag `<profile.stateDir>/plan-mode/<session>.flag`（5009-5015）；Plan Run 规划 flag `~/.cortex/plan-mode/run-<runId>-<gen>.flag`（5497-5503，按 run/generation 唯一）。
- Subagent 状态在 `profile.stateDir/subagents`（env `CORTEX_SUBAGENT_STATE_DIR`，3538）；未投递结果只注入同 Profile+session 的下一轮（16168-16209）。
- Handoff 共享 mailbox `~/.cortex/handoffs/mailbox.json`；结果只投给匹配 `fromProfileId+sourceSessionId` 的 WS client（1636-1654）。
- 交互结果按 runId 回同一 socket（14571-14595）；Plan/Goal SSE 按 profile+session 过滤（10470-10534；前端 `goalEventStream.ts:744-754` 带 `withProfileParam`）。
- 外部 Agent run key 含 `[profileId, sessionId, cwd, readOnly]`（`external-agents.mjs:497-503`）。

#### B-1. Plan 只读边界（静态可达，非 OS 强制）

- 进入方式 a：聊天 Plan 模式。WS `data.planMode` + 服务端 flag 权威（`15785,15799-15816`）：`isSessionPlanning` 读 flag；`setSessionPlanning` 写/删并回读验证（5036-5048）；进入时暂停同会话活跃 Goal。
- 进入方式 b：Plan Run `POST /api/runs mode:'plan'` 先写同一会话 flag、暂停活跃 Goal（10609-10621），`schedulePlanGeneration`（10737）。
- 强制点：引擎审批扩展的 `planModeDenial`（`cortex-core.mjs:2432-2482`）在每次 `tool_call` **最前面**执行，`PLAN_MODE_READ_ONLY_TOOLS` 白名单（read/grep/glob/ls/find/ast_*/lsp_*/session_search/memory_*/workbench_read/list/git_status/git_diff/web_search/web_fetch/purge_status/redteam_status）；非白名单直接 block，**先于** `CORTEX_SUBAGENT=1` 与 `CORTEX_RUN_APPROVED=1` 旁路。提示词 `<plan_mode>` 只是提示（16296-16299）。
- 计划生成：`generateRunPlan` 建 run 专属 flag（5497-5507），以 `runTaskOnEngine(... planModeFile, approved:true, profile)` 跑（5539-5554），finally 删 flag（5611）。`approved:true` 只设 `CORTEX_RUN_APPROVED=1`，plan 拒绝仍先执行；无 capabilityScope → 无 `delegate_profile/delegate_agent` 工具。
- 转执行：`POST /approve` 要求 `{planVersion, permissionMode}`（11417），拒绝并发/失败任务，先 `setSessionPlanning(false)` 且失败即 500 不启动（11579-11581），校验 plan 状态（11592-11611），生成 `planHandoff`、写 `running + HANDED_OFF + authorization`（11624-11649），最后 `runExecutor.execute(id)`（11679）。执行阶段 `planModeFile:''`（4846），`approved` 仅 `permissionMode==='full'`（4851），capabilityScope `planning:false`（4879-4893），Plan run 必须 `approvedPlanVersion===plan.version`（`run-executor.mjs:1097`）。
- 绕过逐项：
  - bash/write/edit/mcp__/subagent/delegate_*：不在白名单，tool_call 最先阻断（2451-2478）。
  - `delegate_profile`：规划子进程无 capability token，扩展早退（`cortex-workbench-capabilities.js:76-78`）；`runTaskOnEngine` 无 capabilityScope 不加载它；交互 Plan 下 capability `execute` 顶部 `if (scope.planning) throw`（`workbench-capabilities.mjs:427-429`）。
  - `delegate_agent`：同一 capability 通道 + 命名 Profile 引擎不注册；主 Agent plan 模式即使注册也被 tool_call 拒绝、服务端 planning 403。
  - `subagent`：父引擎调用前已被 planModeDenial 拒绝；子进程继承 `CORTEX_PLAN_MODE_FILE`、`CORTEX_BRIDGE=1`、`CORTEX_SUBAGENT=1`，同一 agentDir 审批扩展仍白名单拦截，子进程工具再受角色限制（171-197）。
  - staged workflow/image/publish_artifact/redteam_delegate：planning 拦截 + workflowScope 复查；purge 扩展自带 plan guard。
- 残余风险：依赖扩展成功加载（引擎 `resource-loader.ts:1026`、`extensions/loader.ts:862-866`；未运行验证失败语义）；用户自定义扩展注册的新 shell 工具名不在 security-policy 的 bash/powershell 分支；同 UID 本地进程可直接改 flag/state 文件（无 OS 沙箱）。
- **未发现**规划阶段被上述通道实际绕过的源码路径。

#### B-2. Subagent 身份（静态可达）

- 独立进程：`node <CORTEX_ENGINE_ENTRY> --no-session --thinking ... [role --tools/--no-mcp/--exclude-tools]`（`cortex-subagent.js:171-197`）。
- env（1544-1554）：继承父 env 后覆盖 `CORTEX_SUBAGENT=1`、`CORTEX_EXTERNAL_AGENT_ALLOWED='0'`，删除 `CORTEX_CAPABILITY_TOKEN/URL`、`CORTEX_WORKBENCH_BROWSER_TOKEN/URL`；保留 `CORTEX_PROFILE/PROFILE_HOME/PI_CODING_AGENT_DIR/CORTEX_PLAN_MODE_FILE/CORTEX_SECURITY_MODULE`。`...(extraEnv||{})` 位于 ALLOWED=0 之后，理论上调用方可覆盖，但当前调用方只传角色元数据（1988-1993），静态未发现可覆盖 `CORTEX_EXTERNAL_AGENT_ALLOWED` 的路径。
- 子进程内 subagent 扩展早退（2662-2664），不再嵌套；read-only 角色固定 `--tools read,grep,find,ls --no-mcp --exclude-tools bash,edit,write,powershell`（181-184）。
- **未发现** `scope.isSubagent` / `scope.isHandoffChild` 在 `server/` 任何位置被赋值；它们只是 `canScheduleExternalAgents` 的函数级防御判据（`profile-capabilities.mjs:48`）。实际防护靠 env ALLOWED=0 + 无 capability token + 扩展早退。T003-4 报告 Unit 1 的断言是单元级，不等于运行链路已设置这些 scope。

#### B-3. D001 复核：确定拦截 / 模型约束 / 未覆盖（本轮实际观察）

服务端统一判定 `canScheduleExternalAgents`（`profile-capabilities.mjs:45-67`）：trusted external bot scope → true；`default` 主 Agent 且非 handoff child/subagent → true；其余 false；命名 Profile 的 `externalAgentAccess` 恒 `[]`，磁盘遗留授权忽略。该边界**不读 dutyEnforcementEnabled/read_only/no_shell**；`authorizeExternalDelegateFromWorkbench`（`cortex-core.mjs:7004-7023`）先无条件 assert，之后才附加 boundary/duty（只能加严）。

| 入口 | 判定 | 依据 |
| --- | --- | --- |
| 命名 Profile 模型直接 `delegate_agent`/`list_external_agents` | **确定拦截** | 引擎不注册（`cortex-workbench-capabilities.js:236-241`）；capability 服务端 403（`workbench-capabilities.mjs:435-448,471-480`）；manager `authorizeStart` 再验（`external-agents.mjs:559-561`） |
| 命名 Profile Goal Run 外调 | **确定拦截** | runTask capabilityScope `limits.delegate=0`（`cortex-core.mjs:4829`）；env ALLOWED=0 |
| 命名 Profile → 命名 Profile 交接子进程 | **确定拦截（工具面）** | extraEnv `CORTEX_EXTERNAL_AGENT_ALLOWED='0'`（1919）；无 capability token；child 无 delegate 工具 |
| 命名 Profile 派生 Subagent | **确定拦截（工具面）** | env ALLOWED=0 + 剥离租约（1544-1548）；capability 扩展早退 |
| 命名 Profile bash 直调 `claude/codex/...` | **确定拦截（有静态边界）** | `security-policy.mjs:1862-1873` 仅在 `isNamedProfileContext`（1563-1570：`CORTEX_PROFILE` 非 default 或 home 在 profiles 根下）时 block；名单 1521-1533；wrapper/包 runner/shell -c 递归 1641-1709 |
| 命名 Profile MCP `mcp__*` 包装 | **部分拦截** | 名称模式/登记 id/`agent/mcp.json`、`cwd/.cortex/mcp.json` command/args（1749-1797）；**远程 URL MCP、项目 `.pi/mcp.json` 不在检查范围** |
| 别名工具 | **内建工具面覆盖，自定义扩展未覆盖** | 引擎内建工具仅 read/bash/powershell/edit/write/grep/find/ls；用户自装扩展注册的新 shell 工具名不在策略分支 |
| Shell 包装 `env/sudo/nohup/time/nice/command/exec/builtin/timeout`、`npx/pnpx/bunx/uvx`、`sh/bash/zsh -c`、`cmd /c`、`$(...)`、反引号 | **确定拦截** | `externalAgentInTokens 1641-1709`；`nestedCommandPayloads 1364-1384` 递归 |
| 包装器 `npm exec`、`yarn dlx`、`pnpm dlx`、`pipx run`、`uv tool run`、`xargs`、`find -exec`、`eval`、alias/function、`make`、`docker run`、`osascript`、`open -a Terminal` | **未覆盖（静态）** | 不在 `PKG_RUNNER_BINS`/`SHELL_WRAPPER_BINS`，无对应解析分支 |
| 未登记、改名的本地脚本/二进制内部再启外部 Agent | **未覆盖（静态）** | 只匹配登记 command/realpath/已知 basename；不解析脚本内容 |
| 主 Agent（default）直接/Goal/Subagent 外调 | **放行（D001 允许）** | env ALLOWED=1；extension 注册；access 白名单仍校验 |
| 外部 Bot（任意 storage profile）私聊/群聊 | **放行（显式例外）** | `bot.source.kind==='external'` 核实后贴不可序列化 `TRUSTED_EXTERNAL_BOT_SCOPE`（`cortex-core.mjs:13900,8522`；`bot-room-capabilities.mjs:54-59`） |
| 命名 Profile → `default` 交接，再由 default shell 启外部 CLI | **未拦截（显式转交主 Agent 的潜在绕行）** | 见 B-4 |
| OS 沙箱 | **不存在** | `security-policy.mjs:14-17` 自述非 OS sandbox；全部为应用层命令/工具位匹配 |

#### B-4. 关键追加：Profile A→default 交接后由 default 外调

**可行，但需 default（接收方）持久化入站授权；服务端没有自动转发。**

- `authorizedHandoffTargetsFor`（`cortex-core.mjs:1472-1484`）只过滤自身 id 与来源 `boundary.handoffTargets`，**未过滤 `default`**；`choices` 把任何已授权 receiver 加入（`profile-capabilities.mjs:530-586`），default 也在 registry 中且 `authorize` 无特判（462-520）。
- 创建/执行交接时 `workflowProfiles.allows/authorize` 校验；default 未授权 A 入站则创建 403 `HANDOFF_UNAUTHORIZED`（`cortex-core.mjs:1585-1599`；`profile-handoff.mjs:885-892`、1700-1715）。
- 用户可通过 `PATCH /api/workbench/capabilities/workflow-access?profile=default` 给 default 写入入站授权（`workbench-capabilities.mjs:569-585`；`profile-capabilities.mjs:451-455`；前端 `WorkflowAccessSettings.tsx` 候选包含 default）。
- 一旦授权，A 可 `delegate_profile{toProfileId:'default', ...}`；default worker 以 `CORTEX_HANDOFF_CHILD=1`、`CORTEX_EXTERNAL_AGENT_ALLOWED='0'`、**`CORTEX_PROFILE=default`** 运行（1917-1925）。工具面无 `delegate_agent`，但 **bash 工具存在**；`cortex-security.js` 的 named-profile 判定为 false（`CORTEX_PROFILE==='default'` 且 home 不在 profiles 根下，`security-policy.mjs:1563-1570`），审批扩展对 handoff 不特判（只对 subagent/approved 特判）；`smart` 下 `isRisky` 的 bash 正则不含 claude/codex（2429-2487），`full` 全放行。因此 default worker 的 bash 可执行 `claude/codex`，MCP 包装在 default 也被放行（1749-1755）。
- 这是“显式转交主 Agent 代为外包”的通道：直接外调仍 403，且不自动转发；但用户授权 default 入站后，A 可主动交给 default，由 D001 允许的 default 再启外部 CLI。**未发现**任何位置因 target=default 而拒绝。若来源 boundary.handoffTargets 非空且不含 default，或被授权未包含 default，则通道关闭。

**B 链路状态：静态可达。** Plan 只读边界在工具调用层是程序强制（依赖扩展加载成功）；D001 在外部 Agent 管理器/工具面基本落实，但明确存在：A→default 显式交接、命名 Profile 名下外部 Bot、未覆盖的包管理/包装器/远程 MCP/自定义脚本等边界。**不得宣称 OS 沙箱。**

（最终覆盖总表见第 4 节。）

### 3.2 链路 C：目标（Goal / “目标模式”）

核查时点：2026-11-25 00:41 CST。下列行号对应当前工作区文件。

#### C-1. 入口路由（静态可达）

| 入口 | 位置 | 实际行为 |
| --- | --- | --- |
| `/目标`、`/goal` 命令 | `src/components/chat/FloatingInput.tsx:1103-1113` → `1197-1208` → `src/lib/cortexEngine.ts:1300-1350` | `POST /api/runs`，body `mode:'goal'`、`autoStart:true`、当前 `permissionMode`/`workspacePath` |
| 消息“设为目标” | `src/components/chat/GoalFromMessage.tsx:247-285` | 同 `startRun('goal', ...)`，提交 `sourceMessageId` 与 `successCriteria:[{type:'manual'}]` |
| Kanban Goal 卡片 | `src/components/kanban/KanbanBoardModal.tsx:135,285-287` → `POST /api/kanban/tasks` (`server/cortex-core.mjs:12401-12424`) → `coordinator.ensureGoalRun` (`server/kanban-goal-coordinator.mjs:626-687`) → `createLinkedRun` (`:517-619`) | 仍可创建 Goal Run，但无 `autoStart`/`goalExecutionScope`，因此落 `pending_approval` |
| 状态条动作 | `src/components/chat/GoalStatusStrip.tsx:492-605` → `src/store/useGoalRunStore.ts:201-259,477-642` | pause / resume / cancel / edit goal |
| 服务端 | `server/cortex-core.mjs:10470-12326` | `GET /api/runs`、`POST /api/runs`、`PATCH /api/runs/:id/goal`、`POST /approve|pause|resume|cancel|review|revise|clarify|promote`、SSE `/api/runs/events` |

**未发现**独立的 `POST /api/runs/:id/replan` 路由；等效路径是 `PATCH /goal|plan`、`POST /revise|clarify`、无 plan 的 `POST /resume`、Kanban `retryGoal`（`server/kanban-goal-coordinator.mjs:826-1007`，`replanning` 标签在 `:898`）。

#### C-2. 执行循环与状态机（静态可达）

- 装配：`server/cortex-core.mjs:4807-4908` 注入 `runTask`、`verify`、`checkDutyAdmission`、`verifyDelegationObligations`；`createRunExecutor` 在 `server/run-executor.mjs`。
- 防重入：`active.has(runId)` 直接拒绝（`run-executor.mjs:1021-1028`）；启动时把遗留 `running` 任务回退 `pending`、`attempts-1`、`needsRecheck`（`:1032-1061`）。
- 单步派发：`findNextTask` 只选 `pending` 且依赖满足的最高优先级（`:464-481`）；派发前依次做 `ask` 拦截（`:1233-1276`）、职责准入（`:1278-1319`）、预算检查（`:1321-1370`）、attempt/action 写盘（`:1372-1408`）；任务返回后做版本/停止谓词校验（`:1467-1512`）、`after_task` 委派核验（`:1514-1532`）、重试/完成（`:1608-1816`）。
- 进入验收前：`verifyDelegationObligations({phase:'before_verification'})`，未满足直接 `stopBlocked`，不进入 `verifyRun`（`:1191-1222`）。
- 验收：`verifyRun`（`server/run-verifier.mjs:1124-1195`）聚合规则 `failed > blocked > manual > passed`；无验收条件时追加 `manual`（1173-1182）。`runVerification`（`run-executor.mjs:597-1019`）：passed → `completed`；blocked → `blocked`；manual → `awaiting_review`；failed → 在预算/签名守卫内创建 `self_correction` 返工任务（默认 `maxCorrectionCycles=2`），否则 `blocked('acceptance_failed')`。
- 状态：`planning/draft`、`pending_approval`、`running`、`verifying`、`awaiting_review`、`blocked`、`paused`、`completed`、`cancelled`、`failed`（`failed` 主要来自规划异常/Kanban 启动失败，不是执行器常规终态）。
- 预算：`maxModelCalls=40`、`maxRetries=2`、`maxConsecutiveFailures=3`、`maxWallClockMs=45m`、`maxNoProgressMs=15m`（`server/run-store.mjs:13-19`）；`MAX_TOTAL_TASKS=16`；动态发现子任务最多 16 步/每步 4 个（`run-executor.mjs:105-152,1678-1685`）。
- **`goal.stopConditions` 未被执行器读取**：只生成/存储/传入规划提示词（`run-store.mjs:837-847`、`cortex-core.mjs:5777-5792`）；实际停止靠预算/失败上限/任务状态/职责门禁。属于**仅配置/提示词**。

#### C-3. 暂停 / 恢复 / 取消 / 迟到结果 / 重复派发（静态可达）

- 暂停：`POST /pause` 先写 `paused` + `stopReason`（`cortex-core.mjs:11691-11712`），再 `requestStop`/`stopPlanning`（11723-11725）；`finalizeStop` 把运行中步骤回退 `pending`、`attempts-1`、`needsRecheck`（`run-executor.mjs:515-595`）。
- 恢复：`POST /resume` 分三支——无 plan → `planning` 重新规划（`cortex-core.mjs:11845-11884`）；会话式 Goal（`mode==='goal' && goalExecutionScope` 或请求带权限）→ 重置 running/failed 步骤、写新 scope、`running` + `execute`（11885-11960）；旧式 → 校验 `approvedPlanVersion` + `checkRunAuthorization` 后 `running`（11961-12022）。`ask` 权限下 resume 明确 409（11906-11915），执行器也不会在 `ask` 下派发（`run-executor.mjs:1238-1276`）。
- clarification 继续：聊天入口对 `blocked + clarification_needed` 的 Goal 写入 `goal.constraints`、goalVersion+1、回 `planning` 并重新规划（`cortex-core.mjs:16232-16281`）。
- 取消：`POST /cancel` 把 running 步骤置 cancelled、run/goal 置 cancelled、写 `stopReason`，`requestStop('cancelled')` + `stopPlanning`（12024-12097）；子进程 SIGTERM 进程组 → 1.5s/2s SIGKILL（`cortex-core.mjs:3955-3968,3880-3888`）。取消不会中止同一 UI session 的普通聊天 WS turn（`src/store/useGoalRunStore.ts:448-469`）。
- 迟到结果：`finalizeStop` 谓词排除 `completed/cancelled`（`run-executor.mjs:556-582`）；验收迟到结果先查 stop 再查版本（655-669）；任务完成用 `matchesDispatchedRun`（1723-1727）；版本变化时会话式 Goal 直接丢弃旧结果（1486-1497），旧式回 `pending_approval`（1498-1511）。SSE 转发前也再次校验 live run 与版本（`cortex-core.mjs:4854-4878`）。
- 重复派发：同 run `active` 锁；approve/resume 前 `rejectConcurrentExecution`；pause/PATCH 前 `waitForIdle`；Kanban `ensureGoalRun` 幂等 + `syncing` 单飞锁。
- 静态风险：`POST /approve` 调用 `waitForIdle` 但忽略返回值（`cortex-core.mjs:11460`），旧执行器 5s 未 drain 时存在“状态 running 但新执行器未启动”窗口；`POST /subgoals` 运行中可 planVersion+1（`run-store.mjs:1067-1071`），会话式 Goal 会丢弃在途结果并可能停在 `running`（`run-executor.mjs:1494-1497`）；该路由未发现前端调用方（仅 API 可达）。

#### C-4. 身份与职责门禁

- HTTP 身份：`requestedRunProfileId`/`resolveRunProfile` 从 query 解析（`cortex-core.mjs:4931-4955`），body profile 仅兼容且冲突 400；跨 Profile run id 当 404（4962-4964）；不可改 profile（4971-4985）。
- 执行身份：`resolvePersistedRunProfile` 只认 `run.profileId`；缺失/空 → `default`（唯一兼容回退）；非字符串 → 抛错；存在但 registry 解析失败 → 抛错，不回退 default 或 UI 当前 Profile（4319-4337）。执行、规划、验收、职责、委派均调用它。
- 职责准入：执行器派发前 `checkDutyAdmission`（`run-executor.mjs:1278-1319`）；未启用只写 `unconstrained`；启用且拒绝 → `duty_clarify_required`/`duty_handoff_required` → `stopBlocked`。委派义务在 `after_task` 与 `before_verification` 活体核验 mailbox。`in_review + accepted:false` 可解除委派义务（执行完成），但 `accepted` 仍单列为 `handoff.review?.verdict === 'PASS'`（`profile-duty-admission.mjs:527-529,583-596`），**不当作 Goal 最终验收通过**。
- 分类本身依赖模型输出（`runDutyAdmissionForProfile`），程序只保证结构、授权目标过滤与失败关闭。

#### C-5. 前端事件与展示（本轮实际观察）

- 普通聊天 turn 用 WebSocket（`src/lib/cortexEngine.ts:708-800`，事件处理 940-1153）；Goal/Plan Run 用 SSE：`RunPanel.tsx:1364-1379` → `src/lib/goalEventStream.ts:730-795` 订阅 `GET /api/runs/events`。即使 `RunPanel` 对 Goal 最终返回 `null`，订阅 effect 仍运行（`RunPanel.tsx:1329-1371,2161-2171`）。
- 真实流式：`text_delta` 直接追加到 `goal-run-<runId>` 消息 content（`goalEventStream.ts:484-496`）；`thinking_delta`、`tool_start/tool_output/tool_finish`、`subagent_event`、`delegation_event`、`task_start/task_finish`、`verification_*` 均有消费与渲染（`ToolCallGroup.tsx:398+,581+`、`TurnActivity.tsx:326-497`、`GoalStatusStrip.tsx:424-489`）。服务端 token/tool 来源为 `runTaskOnEngine` 的 `emitTaskEvent`（`cortex-core.mjs:3903-3908,3990-4111`），再由 `onEvent` 包装（4854-4878）。`subagent_event` 来自 `/api/subagents/status` 真实生命周期（10380-10443；`cortex-subagent.js:1437-1448`）。
- 规划阶段不显示模型原始文本：`generateRunPlan` 主动过滤 `text_delta/text_end`（`cortex-core.mjs:5555-5580`），只显示调研工具/思考/阶段摘要。
- `delegation_event` 仅 SSE 在线时写入消息 `delegations`；`GET /api/runs` 轮询不含该数组，持久化保留情况未验证。
- 完成/人工验收展示缺口：聊天创建的 Goal 若含 `manual` 验收项会进入 `awaiting_review`，但 `GoalStatusStrip` 只有 pause/resume/cancel/edit（`useGoalRunStore.ts:20`），`canResume` 不含 `awaiting_review`（`RunPanel.tsx:563-565`），`RunPanel` 对 Goal 返回 null（2161-2171），因此 `POST /review` 的人工通过/驳回按钮对聊天 Goal 不可达；Kanban Goal 抽屉有 `reviewRun`（`KanbanCardDrawer.tsx:614-634`），Supervision 只有“前往处理”链接（`SupervisionDrawer.tsx:223-237`）。**部分接通**。
- `POST /review` 成功后未发 SSE 生命周期事件（`cortex-core.mjs:12196-12210` 只 `updateRunIf`），前端需等 1.5s 轮询；且 review patch 不重写 `completionReport`，报告状态可能滞后。
- 事件总线是内存 ring buffer（每 run 600 条、最多 80 run；`run-events.mjs:10-11,47-60`），Core 重启后旧 token/tool/思考事件不可回放；状态可由 `GET /api/runs` 恢复。
- 旧 Goal UI 死代码：`RunPanel.tsx:2826,3351,3544` 仍有 `run.mode==='goal'` 分支，但组件已对 Goal 返回 null；`GoalFromMessage.tsx:337,395-407` 的“查看当前目标”调用 `openDetails`，对 Goal 无效果（`RunPanel.tsx:2086-2088`）。

#### C-6. 与用户决定的冲突/缺口

1. **Goal 卡片**：聊天侧 Goal 管理卡片/抽屉确实已移除（`GoalStatusStrip.tsx:153-157` 注释、`RunPanel.tsx:1025-1026,1095-1096,2159-2163` 对 Goal 返回 null）；但 **Kanban Goal 卡片仍完整存在**：创建（`KanbanBoardModal.tsx:135,285-287,720-738`）、卡片展示（`KanbanCard.tsx:102-121`）、抽屉操作（`KanbanCardDrawer.tsx:362,424-466,557-634`）、后端 coordinator（`kanban-goal-coordinator.mjs:517-619,626-687,694-783,785-813`）。若 D003 指“所有 Goal 卡片（含看板）已移除”，则与源码直接冲突；若仅指聊天侧，则看板 Goal 卡片与“原看板 Goal 卡片联动任务作废”仍冲突。**需要产品确认范围**（见第 6 节）。
2. **强制阶段批准**：会话式 Goal（有 `goalExecutionScope`）跳过计划批准，规划完直接 `running`（`cortex-core.mjs:5911-5948`；`run-executor.mjs:1071,1097-1110`）；但 Plan 模式和 Kanban Goal 仍要求显式 `approve`（Plan 生成后 `pending_approval`，`cortex-core.mjs:5954-5988`；Kanban coordinator 不传 `autoStart`，`kanban-goal-coordinator.mjs:544-555`，抽屉必须 `approveRunPlan`）。若用户决定是“Goal 模式不得强制阶段批准”，聊天 Goal 符合，Kanban Goal / Plan 不符合。
3. **自动验收偏弱**：会话式 Goal 无用户验收条件时默认 `deliverable_ready`，只检查任务全完成 + 合并输出长度 ≥40 字符（`run-verifier.mjs:790-821`；默认条件 `cortex-core.mjs:5692-5707`），可能自动标 `completed`，未要求人工接受。
4. **`stopConditions` 不硬执行**（见 C-2）。
5. **chat Goal 人工验收 UI 缺口**（见 C-5）。

**C 链路状态：部分接通。** 创建/执行/暂停/恢复/取消/验收状态机与 SSE 流式是真实静态可达的；但 Goal 卡片范围、强制批准范围、人工验收 UI、自动验收强度存在冲突/缺口。

---

### 3.3 链路 D/E：Subagent、Profile 委派、专家团

核查时点：2026-11-25 00:30–01:00 CST。

#### D-1. 主 Agent → Subagents（静态可达）

- 注册：`server/extensions/cortex-subagent.js:2674`（`bridge.registerTool('subagent', ...)`）；`2664` 在 `CORTEX_SUBAGENT==='1' || CORTEX_HANDOFF_CHILD==='1'` 时整个扩展直接返回。主 Agent 与命名 Profile 的主引擎都会从各自 `agentDir/extensions` 自动加载（Core 安装于 `cortex-core.mjs:2627-2662`、`2745`；命名 Profile seed 于 `523-588`）。
- 参数：`agent/task/context/output_schema/isolation(shared|worktree)/group/tasks[]/action(spawn|list|steer|stop|continue)/subagent_id/message`（2679-2738）；`tasks[]` 是同一次调用的并行独立任务（2844-2849）。
- 执行：`execute`（2739-2893）→ `collectTasks`（2200-2244）→ `resolveRolePolicy` → `store.create`（`queued`）→ `postStatus` → 以 `min(budget.maxConcurrent, tasks.length)` 个 worker 执行（2807-2849）。子执行器是 `spawn(CORTEX_NODE_BIN||'node', [CORTEX_ENGINE_ENTRY, ...])`（1526-1554），`--no-session --thinking <level>` + 角色工具参数（190-197），stdin 首条 JSONL `{type:'prompt'}`（1757-1764），stdout 解析 `text_delta/message_end/agent_settled`（1684-1725）。
- 角色与工具：只读角色 `scout/planner/reviewer/security/security_review` → `read,grep,find,ls` + `--no-mcp --exclude-tools bash,edit,write,powershell`（73-163,171-187）；`worker/orchestrator` 继承父工具交集并移除 `subagent/redteam_delegate/clarify/ask_question/memory/send_message/cronjob_manage`（86-94,124-135）；`orchestrator` 只在深度预算内可委派，否则降级 worker（110-115,147-151）。
- 环境隔离：强制 `CORTEX_SUBAGENT='1'`、`CORTEX_EXTERNAL_AGENT_ALLOWED='0'`，删除 `CORTEX_CAPABILITY_TOKEN/URL`、`CORTEX_WORKBENCH_BROWSER_TOKEN/URL`；传角色/深度/parent/session 元数据（1541-1548,1987-1994）。**子 Agent 无 capability 扩展、无 `delegate_agent`/`delegate_profile` 工具。**
- 持久化：`<profile.stateDir>/subagents/<sessionKey>.json`（`subagent-store.mjs:105`；Core `3538`/`14376`）；状态机 `queued→running→completed|failed|interrupted`，非法转换抛错（17-42,226-250）；缺失模块降级内存并告警（1403-1408,2864-2866）。
- 结果：同步工具结果 `buildResultReport`（681-697）+ `markDelivered`（2851-2861）；父引擎崩溃时 Core 在下一轮 prompt 注入 `store.listUndelivered`（16164-16177），在引擎真正 `agent_start/message_start` 后才标记投递（14603-14617,16408-16416）。
- 续跑/停止/转向：`continue`（2491-2658）创建新 id，保留 `continuedFrom/continuedBy/rootId`，复用 worktree binding，`--no-session` 只把前次摘要/错误/steer 写入新 prompt；`stop`（2432-2489）杀进程组并等终态；`steer`（2351-2430）对 live child 写 JSONL，否则排队到 `pendingSteer`。
- 预算：`maxConcurrent=4`、`maxDepth=2`、`timeout=300000ms`、`outputCap=50000`、`TTL=7d`（28-69）；schema 校正只允许一次额外子进程（2035-2089）。
- worktree：`isolation:worktree` 必须显式 `ctx.cwd` 且在 git 内；通过 Core 注入的 `worktree-binding.mjs` 绑定，失败 fail-closed，不回退共享 checkout；产物只生成 patch 不自动合并（911-1036,1916-1985,2096-2125）。
- Profile 边界继承：
  - 父引擎 `cortex-profile-settings.js` 的 `tool_call` 检查（246-307）：`read_only` 白名单（20-36）**不含 `subagent`**，因此只读 Profile 实际不能发起 subagent；`no_shell` 只禁 shell 与 `delegate_agent`（268-274），**允许** subagent；`custom` 需显式允许。
  - 子进程 `activeProfileSubagentToolArgs`（1474-1504）按 `boundary.toolMode` 与 `CORTEX_HANDOFF_CONSTRAINT_JSON` 注入 `--tools/--exclude-tools`；子引擎继续加载同一 Profile 的 settings/security 扩展，因此 custom/禁用命令在子进程内继续生效。
  - 【无法核实】角色只读参数与 Profile 注入参数重复时引擎的合并/覆盖语义。

**D-1 判定：静态可达。** 主 Agent 与命名 Profile 都能用 subagent；只读 Profile 被父边界阻断发起，`no_shell` 允许发起但子进程无 shell；子进程无外部 Agent 能力。

#### D-2. 主 Agent → Profiles（`delegate_profile`，静态可达）

- 租约：Core 为 UI 引擎签发一次性随机 token 并挂载 `cortex-workbench-capabilities.js`（`cortex-core.mjs:14468-14473`；`workbench-capabilities.mjs:246-250`）；每请求 `scopes.get(token)()` 取当前 scope（524-542）；UI scope 仅当前 turn 有效，Goal 租约在子进程结束 revoke（3829-3836,3928-3929），Bot turn 在 finally revoke（`bot-room-capabilities.mjs:61-79`）。
- 工具：`delegate_profile` 与 `list_workflow_profiles` 无条件注册（`cortex-workbench-capabilities.js:196-233`），参数含 `toProfileId/title/briefing/background/deliveryRequirements/artifacts/criteria/constraints/requireReview/idempotencyKey`；execute 只是 `POST /api/workbench/capabilities/tool {tool:'delegate_profile',...}`（81-91,232）。
- 服务端入口：`runProfileDelegation`（`workbench-capabilities.mjs:375-425`）拒绝 `kind` 群任务、planning、directChat；要求有效 session/profile、canonical cwd（realpath 相等）；`toProfileId` 必填且符合 Profile id；briefing/background/deliveryRequirements 凭据扫描；`limits.handoff` 递减（默认 UI 4 次，`cortex-core.mjs:15932`）；调用注入的 `delegateProfile`（409）。
- Core：`delegateProfileFromWorkbench`（`cortex-core.mjs:6937-7002`）先按 `(from,to,sourceSessionId,idempotencyKey)` 查重（6941-6948）；Goal Run 再按 `(from,to,sourceRunId)` 对 running/已 ready 的既有 handoff 去重（6952-6966）；`createHandoff`（6967-6985）写入来源边界/session/run/workspace/idempotency；`executeProfileHandoff(wait:true, markDeliveredOnReturn:true)`（6987-6995）。
- 创建交接单：`profile-handoff.mjs:840-974` 校验 to/from、来源 `handoffTargets`（871-883）、目标 `workflow-access.json` 反向授权（886-892；Core 回调 1590-1594；`profile-capabilities.mjs:462-477`）、idempotency（905-913）；写 `queued` + attemptId/trace/resultDelivery（915-965）。
- 执行 B：`executeProfileHandoff`（`cortex-core.mjs:1663-2026`）：
  1. 调用者必须是 from/to（1682-1688）；同 attempt `claimExecution` 去重（1690-1698,1764-1773）；
  2. 重新解析来源/目标、目标反向授权与来源白名单（1700-1727）；
  3. seed 目标 Profile（1729-1738）；
  4. `computeEffectiveHandoffBoundary`（`profile-handoff.mjs:232-316`）取 A/B 边界与本次 constraints 的单调收紧交集：read_only 优先、no_shell 禁 shell、custom 取交集、`maxTurns` 取最小；**总是禁用 `delegate_profile/run_staged_workflow/subagent/spawn_subagent/agent`**（递归工具 56-62）；
  5. 目标工作区 `resolveProfileWorkspaceDir` 并拒绝其他 Profile 私域（1748-1753）；
  6. `stageHandoffInputs`（389-472）只复制显式 artifacts 到 B 的 `.cortex-handoffs/<id>/inputs`，拒绝符号链接/越界/`.git/.ssh/.env` 等敏感路径，单文件 512KB、总 2MB、最多 12；
  7. `claimExecution` 原子写 running/executionId/workspace/effectiveToolMode/stagedInputs（1000-1058）；
  8. `enqueueLiveTurn` 对命名 B 独占、default 可并行（1791；`live-turn-queue.mjs`）；
  9. **B 自身职责准入** `runDutyAdmissionForProfile`（1808-1884）；拒绝则 failed/awaiting_human；
  10. B 记忆快照、worker prompt（staged inputs、交付要求、验收标准、边界、humanResponses、`handoff_report` 输出格式）（1886-1891；`profile-handoff.mjs:655-735`）；
  11. `runTaskOnEngine` 以 B 身份、目标工作区、`timeoutMs=max(5000,constraints.timeoutMs||180000)`、默认 `smart`、记忆快照；`read_only`/`no_shell` 传 `--tools`/`--exclude-tools`；extraEnv `CORTEX_HANDOFF_CHILD='1'`、`CORTEX_EXTERNAL_AGENT_ALLOWED='0'`、handoff id/attempt/execution、constraint JSON（1901-1936）；
  12. 结果：取消→`cancelHandoff`；error/timeout→failed；成功→`parseHandoffWorkerOutput` + `collectHandoffDeliverables` + `recordWorkerReport`（1938-1988）。
- 交付物：`collectHandoffDeliverables`（501-593）只收集 B 工作区 `.cortex-handoffs/<id>/outputs` 的真实文件 + 报告中真实存在且非符号链接/敏感路径的文件，sha256/大小/preview；最多 20 个/单文件 1MB；A 工作区可用时复制到 A 的 `.cortex-handoffs/<id>/deliverables` 并给 `returnedPath`；A 的 payload 含 `path/returnedPath/absolutePath/bytes/sha256`。
- 验收：`requireReview` 默认 true（`workbench-capabilities.mjs:420`）→ B 报告 ready 时 `in_review`，`accepted` 仅在 `review.verdict==='PASS'`；工具路径**不自动调用 reviewer**，人工 UI `SupervisionDrawer` POST `/api/handoffs/review` 写 PASS/FAIL/PARTIAL（`cortex-core.mjs:9228-9248`；`profile-handoff.mjs:1351-1391`）；`review-brief` 只返回只读 reviewer prompt/boundary（9175-9206）。
- 回 A：工具路径 `markDeliveredOnReturn:true` 在 settle 时立即 `markResultDelivered`（1990-1997），同一工具调用直接拿到最终 payload；非工具 HTTP 路径用 WS `handoff_result`（仅匹配当前 profile+session 的 live client，1636-1655,16581-16590）+ 下一轮 prompt 注入（16181-16200）。
- 一次性投递：`listUndeliveredResultsForSession` 严格按 `fromProfileId+sourceSessionId+attemptId` 且未 delivered（1272-1285）；`markResultDelivered` 只写第一次（1291-1316）；注入标记在引擎真正开始处理后（16418-16420,14619-14632）。
- 迟到/取消/恢复：`recordWorkerReport` 对旧 attempt/execution/已取消 handoff 抛 409（1096-1128），同 attempt 重复报告返回 duplicate 不覆盖（1133-1139）；`cancelProfileHandoff` 中止 inflight + `cancelHandoff`（2028-2051）；**Core 重启后 running handoff 无自动恢复**（见缺口），只能 `POST /api/handoffs/execute` 带 `startNewAttempt:true` 或人工取消/重建；Goal 恢复不传 `startNewAttempt`，遇到 running 会 dedupe 并把义务留在未满足。

**D-2 判定：静态可达。** 单次串行交接；`requireReview` 只保证“执行完成≠验收通过”，验收依赖人工/外部 PASS，不是自动闭环。

#### D-3. Profile A→B→A（静态可达，单跳）

- A 为命名 Profile 时仍持 capability 租约，`delegate_profile` 无条件注册，服务端 `runProfileDelegation` 不拒绝命名 Profile；但 `read_only` 的 A 侧边界会阻断该工具（`READ_ONLY_ALLOWED_TOOLS` 不含 `delegate_profile`），`custom` 非空白名单需显式包含，`no_shell` 不阻断。
- 目标 B 的授权由 B 的 `workflow-access.json` 对 A 的当前目录身份绑定（`profile-capabilities.mjs:301-311,462-477`）；A 的 `handoffTargets` 非空时额外限制（`profile-handoff.mjs:871-883`）。
- B 独立 `--no-session` 引擎、独立 stateDir/workspace/技能/记忆快照；A 只传显式声明文件，不传聊天历史/私有记忆。
- 递归阻断：B 子进程无 capability 租约（`executeProfileHandoff` 未传 `capabilityScope`，1901-1926）；`CORTEX_HANDOFF_CHILD='1'` 使 subagent 扩展（2664）与 capability 扩展（`cortex-workbench-capabilities.js:78`）直接不注册；overlay 显式禁用 `delegate_profile/run_staged_workflow/subagent/spawn_subagent/agent`（`profile-handoff.mjs:56-62,243-253`），`cortex-profile-settings.js:418-486` 每次 tool_call 执行。**B 不能工具递归 A→B→C。**
- 结果归属：固定 `(fromProfileId=A, sourceSessionId=A 的 UI session, attemptId)`；切换 UI Profile 不改归属；WS 即时通知按当前 profile/session 匹配，切走后可能错过，但回到 A 且同 session 的下一轮会注入；换新 session id 不会兜底，只能 `/api/handoffs` 查询。
- 暂停/恢复/取消：A 停止回合或 Goal 暂停通过 capability signal 中止 B 并 `cancelHandoff`；B 迟到报告 409。
- 约束缺口：`computeEffectiveHandoffBoundary` 计算 `maxTurnsPerRun`，但 `executeProfileHandoff` **未传给 `runTaskOnEngine`**，只在 overlay 提示词中显示（`profile-settings.js:344-345`）；`timeoutMs`、read_only/no_shell/disallowedTools/blockedCommands 有执行层。

**B=default 与 D001 残余绕行（本轮实际观察）**：

- `toProfileId` 只校验 Profile id，`default` 合法；`createHandoff` 只禁 `from===to`；`authorizedHandoffTargetsFor` 不过滤 default；`profileRegistry.list()` 包含 default；duty 分类器允许 default。**只要 default 的 `workflow-access.json` 给 A 入站授权，且 A 的 `handoffTargets` 允许，A 可显式把子任务交给 default；否则 403。**
- default 执行 handoff 时：工具层外调确定拦截（无 capability 租约 + `CORTEX_HANDOFF_CHILD=1` + `CORTEX_EXTERNAL_AGENT_ALLOWED='0'`）；但 Shell/MCP 外调**未被** named-context 规则覆盖：`security-policy.mjs` 的 external-agent shell 检测只在 `isNamedProfileContext`（`CORTEX_PROFILE!=='default'` 或 home 在 profiles 根下）时执行（1563-1569,1862-1874）；B=default 的 `CORTEX_PROFILE='default'`，`CORTEX_HANDOFF_CHILD` 不被安全策略读取，`claude/codex/npx @anthropic-ai/claude-code` 等硬阻断不生效；MCP `classifyMcpToolCall` 也只对命名 Profile 阻断（1754-1755）。提示词只写“禁止再次跨 Profile 委派或访问其他 Profile 私有数据”（`profile-handoff.mjs:713`），**没有禁止调用外部 Agent/CLI**。
- 因此这是“显式转交主 Agent 代为外包”的可达路径：工具层阻断，Shell/MCP 依赖 default 的模型行为/审批（`smart` 下 `isRisky` 不含 claude/codex；`full` 放行），**不是确定拦截**。它不是 host 自动转发，但若 D001 的意图是“任何 Profile 都不能借 default 完成外部自主 Agent 工作”，此路径是残余绕行（需 default 入站授权 + A 白名单允许 + 模型配合）。
- 同类 `run_staged_workflow` 目标 default 不构成外调：staged node 是 `workflowIsolation:true` 的无工具引擎（`cortex-core.mjs:3606-3622`；`runWorkflowNode` 6900-6920），不能执行 shell。

#### E. 专家团核查（未发现独立功能，但阶段协作具备部分能力）

**搜索范围**：`server/`、`src/`、`scripts/`、`docs/`、`README.md`（排除 node_modules），关键词“专家/专家团/team/expert/specialist/panel/roster/swarm/crew/multi-agent/并行/分工/任务拆分/汇总/验收”。**未发现**名为“专家团”的独立模块、工具、HTTP/WS 路由或 UI 入口。`docs/AGENT-REFORM-MASTER-PLAN.md:383` 把 Agent Teams 列为 Borrow/Defer；`scripts/test-output-interaction.mjs:980` 的“临时专家团”只是富输出渲染 fixture。

| 能力 | 是否存在 | 证据与边界 |
| --- | --- | --- |
| 专家选择 | **部分接通** | `run_staged_workflow` 计划可为每 task 指定 `workerProfileId/reviewerProfileId`（`cortex-workbench-capabilities.js:183-188`；`staged-workflow.mjs:747-830` 逐次授权）；群阶段协作由群主 Profile 模型从“已授权 roster”草拟计划，worker/reviewer 缺省轮转且必须不同、整体 ≥2 个不同 Profile（`room-staged-workflows.mjs:202-350,588-616,618-734`）；**无自然语言自动选专家路由器**；`list_workflow_profiles` 只列已反向授权的目标（`workbench-capabilities.mjs:276-293`）；duty admission 只判越职/该转交给谁（`profile-duty-admission.mjs:90-149`）。 |
| 任务拆分 | **有（模型写计划，host 校验）** | `validateStagedWorkflowPlan` 严格校验 stage/task/唯一 id/唯一 writer/criteria；上限 6 stages/12 tasks（`staged-workflow.mjs:33-56,333-617`）；群侧 `buildPlan` 由 leader 草稿解析、host 覆盖/校验且禁覆盖 `goal@1`（`room-staged-workflows.mjs:202-350`）；工具描述“仅当用户明确要求阶段协作”是提示词约束，host 未校验用户同意。 |
| 串行 | **有** | stage 屏障顺序执行，任何 required task 未 VERIFIED 则 stage BLOCKED（`staged-workflow.mjs:1637-1696`）。 |
| 并行 | **有（阶段内）** | `runPool(factories, plan.limits.maxParallel, stopped)`，默认 2（1401-1415,33-56,112-119）；`subagent.tasks[]` 也是并行池（默认 4），但无依赖/验收（`cortex-subagent.js:2844-2849`）。 |
| 依赖处理 | **有** | `inputs/output` 使用 `key@version`；只允许 seed 或更早 stage 的 required 且 VERIFIED 产物；版本 1..N 无缺口；新版本必须在更晚 stage 且显式输入上一版本；同/后续 stage 输入、可选举措输出输入均拒绝（`staged-workflow.mjs:512-617`）；执行时从已验证 artifacts 取（1385-1393）。 |
| 成果汇总 | **部分接通** | `run_staged_workflow` 工具返回 workflow 公共元数据 + 所有已发布 artifacts 的 `key/version/value`（1276-1316），值来自 PASS 后的 draft value；**群阶段协作 HTTP `start` 后台 `workflows.run` 后丢弃结果**，房间 UI 只读 `publicMetadata`（无 artifact 值，`room-staged-workflows.mjs:795-824`）；未发现 artifacts 写回群聊。 |
| 验收 | **有（自动 Reviewer）/ 交接另有人工验收** | staged 每 task worker 后独立 reviewer，必须严格 JSON `PASS` + 每条 criterion 带证据，vacuous evidence 拒绝（`staged-workflow.mjs:906-970,1544-1601`）；失败/引擎错误不算 verdict；最多 2 attempts；publish 前复验授权；只有 VERIFIED artifact 可见（1605-1632）。`delegate_profile` 默认 `requireReview=true` 只到 `in_review`，`accepted` 由人工/外部 PASS 决定。 |
| 递归专家/团队 | **未发现** | 无 lead/teammates task board、peer messaging、mailbox 编排、swarm 调度；handoff 子进程禁递归工具；staged 节点无工具。 |

**E 判定：不是“只有单次委派”，但也不是“专家团”。** 阶段协作把“拆分/依赖/并行/独立 Reviewer 验收/产物汇总”做进了受控工具与群聊 UI；但没有自动专家匹配、统一团队面板、递归团队、群侧 artifact 回传，staged artifact 是 JSON 值而非工作区文件，群侧需 ≥2 个已授权 Profile 且用户显式操作。主 Agent 普通聊天最接近“团队”的行为仍是并行 `subagent.tasks[]`（同 Profile、无验收）或串行 `delegate_profile`（一次一个目标、同步等待）。

#### D/E 缺口（本轮实际观察）

1. **未发现** handoff running 状态的启动自动恢复；Subagent 有 `recover()`（`subagent-store.mjs:306-331`），handoff mailbox 没有把死进程的 running 改 interrupted；崩溃后只能 `POST /api/handoffs/execute` 带 `startNewAttempt:true`（`cortex-core.mjs:9032`）或人工取消/重建；Goal 恢复路径不传 `startNewAttempt`，遇 running 会 dedupe 并把义务留在未满足。
2. **未发现** handoff worker 的 `maxTurnsPerRun` 硬执行（只在 overlay 提示词）。
3. **`/api/handoffs/review` 不校验参与方**（`cortex-core.mjs:9228-9248`）；`/answer` 同样（I-4）。`/deliverable` 与 `/review-brief` 有 from/to 校验（9089,9181）。
4. **`RECURSIVE_DELEGATION_TOOLS` 不含 `delegate_agent`**（`profile-handoff.mjs:56-62`）；当前 handoff 子进程无工具（不可达），但若未来注入 capability 租约，overlay 不会阻断 `delegate_agent`——防线不完整。
5. **`runProfileDelegation` 检查 `scope.directChat`**（`workbench-capabilities.mjs:381`），但 `turnCapabilities`（`cortex-core.mjs:15928-15982）`未写 `directChat/kind`；普通 UI 回合不受影响（planning 有值），直接 Bot 聊天是否真的拒绝 `delegate_profile` 取决于其它 scope 来源，**无法核实**；`run_staged_workflow` 由 `workflowEnabled:!directChat` 确实被拒。
6. **`canScheduleExternalAgents` 的 `isHandoffChild/isSubagent` scope 字段**在服务端无任何赋值，是未接线死防线（`profile-capabilities.mjs:45-52`）；实际防护靠 env/无工具/无租约。
7. **mailbox 全局单文件、最多 100 条，创建时截断旧记录**（`profile-handoff.mjs:44,968-971`）；未投递的极旧记录可能被挤出。
8. **本地 app HTTP 身份**：`/api/workbench/agents` 只做 `assertCanScheduleExternalAgents(profileFromRequest)`，**不校验 `external-agent-access.json`**；请求可自报 `profile=default`（`cortex-core.mjs:7231-7247,6759-6773`）。命名 Profile 的 shell 在 interactive/full 审批下可冒充 default 启动任意已登记外部 Agent（`full` 绕过 network warn：`cortex-security.js:344-366`）；`CORTEX_UNATTENDED` 的 Goal/task 子进程会硬阻断网络命令，但 UI 主回合是 interactive。
9. **Subagent 的 `read_only` 父边界阻断发起**是符合直觉的收紧，但意味着“只读 Profile 不能并行探查”；`no_shell` 允许发起 subagent（子进程仍无 shell）。这是产品语义，不是缺陷。
10. **结果一次性投递的窄窗口**：工具路径 `markDeliveredOnReturn:true` 在 settle 时立即标记；若“标记后、模型读到工具结果前”引擎崩溃，mailbox 视为已投递不会重投；不是双投，但可能丢一次呈现。

**D/E 状态：D-1/D-2 静态可达；D-3 单跳静态可达；E 为“阶段协作部分能力”，未发现专家团。**

### 3.4 链路 F：Staged Workflow / Room Workflow / 普通 Kanban / Cron（第一批核查结果）

核查时点：2026-11-25 00:27–00:38 CST。核心文件 hash 与 mtime 与第 1 节一致（`cortex-core.mjs b56a345d…`，00:26:31）。下文的“职责准入”指 `evaluateProfileDutyAdmission` / `checkGoalRunDutyAdmission`；“委派完成门禁”指 `createTurnDelegationObligation` / `evaluateTurnDelegationCompletion` / `verifyGoalRunDelegationObligations` / `mailbox.json` 活体核验。

#### F-0. 三个“读取”入口的真实副作用（本轮实际观察）

| 入口 | 副作用 | 证据 |
| --- | --- | --- |
| `getKanban(profile)` | **建库 + DDL 迁移 + 启动 coordinator(2s) + 首次 `dispatcher.tick()` 并启动 60s 轮询** | `server/cortex-core.mjs:2295-2333`；`server/kanban-store.mjs:586-638`（mkdir/建库/建表/ALTER/WAL）；`server/cortex-core.mjs:12376-12453`（任意 `/api/kanban/*` 会进入；GET tasks 还调 `coordinator.syncAll()`） |
| `stagedWorkflowService.list(scope)` | **写盘**：对磁盘 `RUNNING` 且不在内存 active 的记录调用 `interruptOrphan(file, state)` 改写为 `INTERRUPTED` | `server/staged-workflow.mjs:1827-1872`；`interruptOrphan` 在 `1318-1349`（`writeAtomic` 于 1341-1343）；调用点 `server/workbench-capabilities.mjs:296-303`、`server/room-staged-workflows.mjs:855` |
| `roomTaskManager.list(owner, room)` | **写盘**：把磁盘 `running` 且不在内存 active 的任务改为 `failed` 并 `save()` | `server/room-tasks.mjs:48-57`；`get()` 调 `list()`（58-62）、`create()` 也调 `list()`（72）；GET 调用点 `server/bot-room-capabilities.mjs:121-122` |

补充：`server/unified-task-view.mjs` 刻意不调用上述三者，而是纯 `fs.readFileSync` + 只读 SQLite；`GET /api/tasks/unified` 因此不触发建库/tick/interruptOrphan（`server/cortex-core.mjs:8817-8829`，`server/unified-task-view.mjs:1-12`）。这一点与 T002-1/T002-2 报告一致，但旧报告中的行号（如 `getKanban` 1671）已过期。

#### F-1. Staged Workflow（静态可达）

- 入口：模型工具 `run_staged_workflow`（`server/extensions/cortex-workbench-capabilities.js:148-193`）→ `POST /api/workbench/capabilities/tool`（需 lease token）→ `runStagedWorkflow`（`server/workbench-capabilities.mjs:258-268`）。只读列表 `GET /api/workbench/capabilities/workflows`（`workbench-capabilities.mjs:296-303`，543-546）；授权 `GET/PATCH /api/workbench/capabilities/workflow-access`（569-586）。**未发现**独立执行 staged workflow 的 HTTP 路由。
- 身份/scope：`turnCapabilities` 由服务端在 `cortex-core.mjs:15928-15940` 构造，`capabilities.issue` 绑定子进程与运行状态（`14468-14478`）。`workflowScopeFor`（`workbench-capabilities.mjs:124-148`）拒绝 planning/directChat/自报 cwd；scope = `profile.id + sessionId + realpath(cwd)`，进 hash 后落盘到 `<stateDir>/workbench/staged-workflows/<scopeHash>/<workflowHash>.json`（`staged-workflow.mjs:313-321`）。
- 执行：`runNode` 到达目标 Profile 前先 `requireWorkflowProfile`（`cortex-core.mjs:6900-6920`），再以 `runProfileSessionPrompt({ stateless:true, workflowIsolation:true, timeoutMs:90000 })` 无工具执行（`cortex-core.mjs:3607-3622` 的 `--no-tools --no-extensions --no-context-files --no-skills`）。worker/reviewer 节点见 `staged-workflow.mjs:1505-1514`、`1565-1574`。
- 验收/完成：reviewer 必须返回严格 JSON `{verdict:'PASS', checks:[每条 criterion 一条], summary}`（`staged-workflow.mjs:1589-1601`），`genuineEvidence` 拒绝空洞证据（898-907），发布 artifact 前复验（1605-1632）；每阶段 required 任务全部 VERIFIED 才推进，全部阶段 VERIFIED 才 `COMPLETED`（1655-1693）。超时/取消/孤儿：`applyCancellation`（1360-1373），`interruptOrphan`（1318-1349）。
- 权限/隔离：跨 Profile 需**接收方** `workflow-access.json` 授权来源 Profile，且每次重新解析双方 durable identity（`server/profile-capabilities.mjs:485-519`、227-299）。节点文本不可信、字段白名单、凭据扫描。`workerProfileId`/`reviewerProfileId` 默认 owner，账本层**不要求 worker ≠ reviewer**（只有 Room 适配器强制，`room-staged-workflows.mjs:307-308`）。服务端账本允许 `criteria=[]`（`staged-workflow.mjs:456-460`），当前唯一入口的工具 schema 强制 `minItems:1`（`cortex-workbench-capabilities.js:176-180`），故目前实际可达路径有验收条件；未来新增 HTTP 运行入口会出现空验收风险。
- **职责准入：未接入。委派完成门禁：未接入。** `runWorkflowNode` 只做 `requireWorkflowProfile`；全仓 duty 调用点只有 `cortex-core.mjs:1827`（handoff 目标 B）、`4513`（Goal Run）、`7023`（外部 Agent）。staged 不 import `profile-handoff.mjs`、不产生 `delegationObligation`。
- 前端：无 SSE；`StagedWorkflowStatus.tsx:137-190` + `src/components/workspace/stagedWorkflow.ts:283-287` 轮询（4s 起，失败退避至 20s），展示阶段/任务状态与 `key@version`，不展示 artifact 值。
- 状态：**部分接通**（有真实账本、授权、无工具 Reviewer，但无统一职责/委派门禁；Reviewer 只判文本证据，不做文件/命令复核）。

#### F-2. Room Workflow（静态可达）

- 入口：`GET/POST /api/workbench/bot-rooms/:id/workflows`（`server/room-staged-workflows.mjs:827-916`，外层路由 `cortex-core.mjs:7186` 交给 `roomTasks.handle`），POST `action: propose|start|cancel`；群任务 `GET/POST /api/workbench/bot-rooms/:id/tasks`（`server/bot-room-capabilities.mjs:102-140`）。前端：`RoomTasksPanel.tsx:89-200`（1.3s 轮询）、`RoomStagedWorkflows.tsx:159-240`（1.5s→15s 轮询），挂载于 `GroupChat.tsx:416`。
- 计划/启动：`propose`（`room-staged-workflows.mjs:618-733`）由 leader（必须是 Profile Bot、room 成员）无工具生成 JSON 草案；`buildPlan`（178-350）确定性重建并强制 ≥2 名不同成员、worker≠reviewer、每任务 ≥1 criteria；`workflows.prepare` 后生成一次性 64 位 token（TTL 2 分钟，内存 `pending`，每 room ≤3、全局 ≤32）。`start`（736-824）一次性消费 token、复核 room/owner/leader/cwd/participant 授权、15min abort，后台 `workflows.run`。
- 执行：复用共享账本 `workflows.run`，节点仍走 `runWorkflowNode` → 目标 Profile 无工具执行；`assertRoomParticipant` 由 `cortex-core.mjs:6883-6885` 再校验。
- 群任务执行：`room-tasks.mjs:96-147` 起任务，`bot-room-capabilities.mjs:43-79` 用 capability lease 让 Bot 仅能调用 `delegate_agent` 或 `generate_image`；若 Bot 未调用执行工具则报失败（防假成功）。完成必须人工 `review()`（`room-tasks.mjs:165-173`，`status==='review'` 且显式 `accepted`），不是模型自报。
- 去重/防循环：一次性 token、active Map、每任务 2 attempts、stage 屏障、15min 超时；群任务同一 cwd 仅一个 delegate、最多 8 active、publish 幂等键 `task:<attempt>:<status>`（`bot-room-capabilities.mjs:81-91`）。普通群聊 `planRound` 限轮次（默认 6、上限 20）与每轮 10 条（`bot-rooms.mjs:52-56,506-556`）。
- 准入注意：`cortex-core.mjs:8398-8425` 的 `evaluateBotAdmission` 仅在 `body.source==='event'` 或 `enforceAdmission===true` 时执行；普通 UI 群聊消息不带 `source='event'`（前端 `src/lib/bots.ts` / `GroupChat.tsx` 未设置），因此**普通 UI 群聊不经过确定性 admission**。`bot-admission-guard.mjs` 未见 rate/cooldown 实现；旧架构文档“先经 admission”只对事件源/显式要求成立。
- **职责准入：未接入。委派完成门禁：未接入。** Room staged 只走 `workflows.prepare/run`；room tasks 只走 `runBotTurn`/capability。
- 存储：Room staged 仍写 room **owner** 的 stateDir；room tasks 写 `<owner.stateDir>/bot-room-tasks/<room.id>.json`（`room-tasks.mjs:23-26`）；房间消息写 `bot-rooms.json`。
- 状态：**部分接通**（阶段协作/群任务/人工验收真实存在；未接统一职责与委派门禁；GET 会触发两个 list 的写盘副作用）。
- T003-4 相关静态不一致：`bot-room-capabilities.mjs:18-20` 的 `options(owner,...)` 用 `capabilities.available(owner)`，T003-4 后命名 Profile 的 `externalAgentAccess` 恒空，使命名 Profile 拥有的外部 Bot 在群任务选择阶段可能选不到已授权的 Agent；但 `execute` 的 directAgent 路径又用 `TRUSTED_EXTERNAL_BOT_SCOPE` 放行同一调用。产品意图无法从源码确认（**无法核实**）。

#### F-3. 普通 Kanban 派发（静态可达）

- 入口：进程内 dispatcher 60s tick（`server/kanban-dispatcher.mjs:658-670`）；手动 `POST /api/kanban/tick`（`cortex-core.mjs:12443-12453`）；**首次任意 `/api/kanban/*` 读取会经 `getKanban` 建库并自动 tick/start**（见 F-0）。看板卡片 CRUD/move/review/complete 在 `cortex-core.mjs:12376-12653`；goal 动作 `/goal/(retry|reopen|sync|run)` 在 12456-12528。
- tick 主流程：`tickOnce`（`kanban-dispatcher.mjs:501-628`）→ `recoverStale` → `recomputeReady` → 按 ready/review lane 派发；重入锁 `ticking`（630-642）。
- 认领：`store.claim` 仅接受 `status='ready' AND claim_lock IS NULL`，写 claim 租约并插入 `task_runs` 行（`kanban-store.mjs:1571-1627`、1551-1569）；review lane 用 `claimReview`（1629-1698）。
- 执行：`dispatchLaneTask`（363-499）→ `spawnWorker`（`cortex-core.mjs:2143-2278`）按 `task.assignee || boardProfileId` 直接 `profileRegistry.resolve`，`runTaskOnEngine`（2143-2219），默认 `approved: process.env.CORTEX_KANBAN_REQUIRE_APPROVAL !== '1'`，超时默认 180s（上限 1h）。
- 写回：引擎结束（2226-2259）成功 → `store.complete`；错误 → review lane `requestChanges` 或 `block`；取消 → `block(kind:'transient')`。
- 失败/恢复：`recordSpawnFailure`（1806-1829）→ `applyFailureTx`（880-937）累计 `consecutive_failures`，默认 2 次后 blocked；`recoverStale`（2890-3057）处理 orphan/expired/PID 死亡；`recomputeReady`（3060-3062, 939-964）。
- **Review lane 关键缺陷**：`requestReview`（2040-2121）后，review lane 用**同一个** `buildKanbanPrompt`、同样工具与写权限再跑一次引擎，成功即 `store.complete`；没有把 implementer 的 result/evidence 或独立只读 Reviewer 传入，也未调用 `run-verifier.mjs` / `readonly-reviewer.mjs`。与 T001 旧结论一致。
- goal_mode：`getKanban` 装配 `createKanbanGoalCoordinator`（`cortex-core.mjs:2299-2306`）；goal 卡由 `coordinator.ensureGoalRun`（`kanban-goal-coordinator.mjs:626-687`）创建/绑定 Run，**不自己执行**；coordinator 每 2s `syncAll`（785-813, 1082-1098），`syncTask`（694-783）按 Run 状态投影卡状态；Run `completed` 时 `completionEvidenceError`（341-394）要求 plan 已批准、G2 authorization 匹配、verification 全 passed、Profile/工作区身份一致，否则卡 blocked，绝不 done；全部通过才 `finalizeGoal`（2574-2715）。普通 `store.complete` 对 goal 卡直接抛 `goal_requires_evaluation`（1846-1851）。
- 职责/委派：**普通卡未接入**（spawn 仅解析 assignee；创建接口只校验 assignee 存在，`cortex-core.mjs:12410-12412`）；**goal_mode 卡经 `runStore/runExecutor` 间接获得两道门禁**（`cortex-core.mjs:4807-4814`；`run-executor.mjs:1284-1319`、1195-1222、1514-1602），前提是 Run 走到 executor 且职责策略启用/产生委派义务。
- 跨 Profile 执行：`task.assignee` 作为执行 Profile 真实切换模型/记忆/技能/工具；卡仍属 board Profile 的 `kanban.db`；**无入站授权/duty 检查**。`claim_lock` 只防并发，不防跨 Profile 越权。
- 其他缺口：`goal_max_turns` 只落库（`kanban-store.mjs:1028-1032,1225`），`createRunRecord` 未映射到 Run 预算，**未发现消费点**；`getKanban` 未注入 `isWorkerAlive/crashGraceMs`（`cortex-core.mjs:2307-2320`），默认 PID-only 探针（`kanban-store.mjs:560-575`）在 PID 复用下可能反复延长租约（静态风险，未运行验证）。
- 前端：Kanban 事件轮询（`useKanbanStore.ts:31,140-142,369-408`，2s）；Goal Run 另有 `/api/runs/events` SSE（`cortex-core.mjs:10470+,10525`，`run-events.mjs` 按 profile/session/run 过滤）。**Goal 卡片 UI 仍在 `KanbanBoardModal.tsx:723-790`（目标模式勾选/验收条件/最大轮次）**，与 `docs/ai/PROJECT.md:70` D003“Goal 卡片已移除”冲突；是否为未清理遗留无法核实。
- 状态：**部分接通**（普通卡端到端可派发，但 review 不是独立验收、无职责/委派门禁；goal_mode 有完整 Run 验收但与 D003 冲突且仍依赖旧卡片入口）。

#### F-4. Cron / 定时任务（静态可达）

- 入口：`/api/tasks` GET/POST、`/api/tasks/:id` DELETE、`/api/tasks/:id/run`（`cortex-core.mjs:12655-12816`）；前端 `TopBar.tsx:220-236` → `ScheduledTasksModal.tsx:68-454`（5s 轮询）。
- 调度：进程内 `setInterval(30_000)`（`cortex-core.mjs:6174-6178`）→ `tickScheduledTasks`（6099-6150）；`scheduledTaskProfiles`（5994-6019）逐 Profile 枚举，`taskBelongsToProfile` 过滤；`runTaskOnEngine`（3746-3866）校验 `task.profileId` 与执行 Profile 一致、workspace 不落入其他 Profile，`--no-session`，默认 3min 超时，`CORTEX_UNATTENDED=1`、`CORTEX_RUN_APPROVED=''`。
- 写回：`6135-6144` 重读 tasks.json，`running=false`、`lastRun/lastStatus/lastResult`、`nextRun=computeNextRun`，写入前再比对 Profile 身份。启动恢复 `recoverInterruptedTasks`（6152-6173，启动调用点 16637）把 running 改 interrupted。
- Catchup：`createCatchupSchedulerStore`（`bot-admission-guard.mjs:340-498`）可计算漏跑槽、幂等键 `${jobId}:${scheduledFor}`、`maxCatchupPerJob=1`、`maxLateMs` 淘汰、原子写 `bots/catchup-queue.json`；HTTP `GET/POST /api/bots/catchup{,/scan,/claim,/complete}`（`cortex-core.mjs:8099-8167`）。**但未发现自动扫描/执行者**：`evaluateMissedRuns` 的 jobs 由 HTTP 调用方提供，claim 只改队列状态，不启动 Bot 回合；前端也未调用。
- 权限/隔离：无职责准入、无委派完成门禁；只有 Profile 身份/workspace/安全边界；T003-4 注入 `CORTEX_EXTERNAL_AGENT_ALLOWED`（`cortex-core.mjs:3560`，命名 Profile 为 `0`）但这不是职责门禁。无次数/费用上限（仅 3min 默认超时 + 工具护栏）。
- 完成/停止：`enabled=false` 或未到 `nextRun`；失败只记 `lastStatus='failed'`，**不自动停用/不退避**；全局单循环顺序 `await`，一个长任务会阻塞后续任务与所有 Profile 的 tick。**取消语义缺口**：写回只按 `result.error`，未判 `result.cancelled`，被中止但无 error 会记 `completed`（静态风险）。
- 状态：**部分接通**（定时执行真实存在；无职责/委派门禁、无自动补跑执行、无预算）。

#### F-5. 四入口 × 职责准入 × 委派完成门禁（本轮实际观察）

| 入口 | 职责准入 | 委派完成门禁 | 证据 |
| --- | --- | --- | --- |
| Staged Workflow（`run_staged_workflow`） | 否 | 否（仅自有 artifact Reviewer） | `workbench-capabilities.mjs:258-268`；`cortex-core.mjs:6900-6935`；`staged-workflow.mjs:1605-1632` |
| Room 阶段协作（`/workflows`） | 否 | 否（复用 staged Reviewer + 房间入站授权） | `room-staged-workflows.mjs:618-824`；`bot-room-capabilities.mjs:96-105` |
| Room 群任务（`/tasks`） | 否 | 否（人工验收） | `bot-room-capabilities.mjs:43-79`；`room-tasks.mjs:96-147,165-173` |
| 普通 Kanban 卡 | 否 | 否 | `cortex-core.mjs:2143-2219`；`kanban-dispatcher.mjs:363-499` |
| Kanban goal_mode（Goal Run） | **是（Run 级，条件性）** | **是（Run 级，条件性）** | `cortex-core.mjs:4807-4814`；`run-executor.mjs:1284-1319,1195-1222,1514-1602`；`kanban-goal-coordinator.mjs:626-783` |
| 定时任务（30s tick） | 否 | 否 | `cortex-core.mjs:6099-6150,6174-6178` |
| Catchup 队列 | 否（队列本身不执行） | 否 | `bot-admission-guard.mjs:340-498`；`cortex-core.mjs:8099-8167` |

结论：**不能因为 Goal Run 接入职责/委派门禁就推断四入口已覆盖。** T003-4 增加的只是“命名 Profile 禁止调度外部 Agent”的角色边界，没有给群聊、定时任务、Kanban、Room/Staged 增加职责准入或委派完成门禁；这与 T003-3/T003-4 报告的自述一致，但 T003-4 没有明确声明 staged/room staged 的覆盖缺口。

### 3.5 链路 G/H：Bot 与外部 Agent

核查时点：2026-11-25 00:27–00:40 CST。

#### G-1. Bot 身份与数据模型（静态可达）

- 权威源 `~/.cortex/bots.json`（`server/bots.mjs:40-43,525-539,919-937`）；字段 `id/title/description/avatar/model/isDefault/source{kind:'profile',profileId}|{kind:'external',agentId}/storageProfileId/workspacePath/rolePrompt/archived`。`source`/`storageProfileId` 创建后不可变（`bots.mjs:996-1036,1158-1189`）；external 源必须是已登记 connection（`464-472,1038-1065`）。
- 原生 Bot 的执行身份 = `source.profileId`（共享该 Profile 的 `home/stateDir/memoryDir/skillsDir/agentDir`）；外部 Bot 的执行身份 = `source.agentId` 指向的外部进程，Cortex 只保存 transcript 到 `storageProfileId`。
- 创建/编辑入口：`POST /api/bots`（`cortex-core.mjs:8179-8191`）、`PATCH/DELETE /api/bots/:id`（8226-8251）；UI `CreateBotDialog.tsx:56-84,139-149`、`BotManagementSettings.tsx:121`。`removeBot` 只归档（`bots.mjs:1228-1249`）；服务端未阻止归档 `default`，UI 阻止。
- 存储：注册表全局 `bots.json`（所有 Profile 同一目录，`GET /api/bots` 不按 Profile 过滤）；聊天记录写 `storageProfileId` 的 `conversations.json`；私聊会话固定 `bot-<botId>`（`bots.mjs:433-440`）。

#### G-2. 私聊链路（静态可达）

- 原生：`BotChat.tsx` → `useBotDirectChat.ts:86-139` 建 WS `?bot=<id>` → Core `cortex-core.mjs:13932-13946` 取 Bot 与 `canonicalChat` → prompt 校验 `profile===botId`、`sessionId` 后把执行 Profile 改写为 `source.profileId`（15663-15683）→ `enqueueLiveTurn` 串行（15691-15696）→ Bot 模型/工作区覆盖（15703-15706）→ 普通引擎 turn；Bot 角色提示注入（16207）。强制 `approvalMode='ask'`（14023），5 分钟硬超时（16403-16405）。
- 外部：同一 WS 入口 `connectExternalBotChat`（`cortex-core.mjs:13849,13866-13921`）；按 Bot 单飞（`externalBotSockets`），scope 带 `readOnly:!projectTask` 与私有 `TRUSTED_EXTERNAL_BOT_SCOPE`；普通消息走 `runExternalBotTurn`（90s），`projectTask` 走 `capabilities.delegate`。
- 回传/持久化：原生用户/助手消息写 Bot 会话（14070-14103）；外部消息在调用前后保存（13892,13919-13921），远端会话只在 manager 内存，Core 重启后回落 `start` + 最近 8 条 `fallbackContext`。
- 去重/防循环：每 Profile live-turn 串行、同一连接单 prompt、`runId` 与消息 id；普通会话不得写入 `bot-*` 专属会话（1421-1426,15684-15687）；私聊没有 Bot 自发触发自身的路径（**未发现**）。

#### G-3. 群聊链路（静态可达）

- 房间存 `<owner.stateDir>/bot-rooms.json` + 锁（`server/bot-rooms.mjs:45-58,779-793,923-965`）；成员 2–6、消息上限 5000、单条 8000 字；文件内 `profile` 不匹配 fail closed（874-879）。
- `@mention` 解析只命中成员；`@user` 升级停止、`@all` 广播、未知忽略（`bot-rooms.mjs:453-492`）。`planRound` 是确定性路由：广播 → 全体；有 mention → 被点名者；无 mention → leader 或全体（506-557）。但 Core 在 `planBotDiscussion` 把 `leaderId` 置 null（`cortex-core.mjs:1412-1419`），因此真实路径中“无 mention 只 leader”fallback 不可达，实际为全体可讨论成员。**不是 Leader 模型逐轮选人**。
- 执行：native `runProfileSessionPrompt`（`stateless:true`，`--no-session --no-tools`，60s；`cortex-core.mjs:8526-8533,3601-3610`）；external 只读 scope + 群专属 scratch，走 `runExternalBotTurn`（8515-8524）。通用 ACP `supportsReadOnly=false` 会被拒，只有 Codex/Claude Code 外部 Bot 能进讨论；`taskOnly` 的 ACP Bot 默认被 `canDiscuss` 排除。
- 轮次/循环：默认 6、最多 20、每轮最多 10 条（`bot-rooms.mjs:51-53`）；`activeRoomTurns` 409；10 分钟 abort；用户消息 `eventId` 幂等、Bot 回复 `group:<eventId>:<round>:<botId>` 幂等；无异步 Bot→Bot 总线，静态无死循环。
- 群任务：`/api/workbench/bot-rooms/:id/tasks`（`bot-room-capabilities.mjs:102-140`）；任务文件 `<owner.stateDir>/bot-room-tasks/<roomId>.json`；native Bot 单工具（`delegate_agent` 或 `generate_image`），external 走 `capabilities.delegate`；完成必须人工 `review()`（`room-tasks.mjs:165-173`）。`roomTaskManager.list()` 有写盘副作用（48-57）。
- 群阶段协作只支持 `source.kind==='profile'` 的 Bot（`room-staged-workflows.mjs:565-585`），外部 Bot 被排除。

#### G-4. T008 准入与补跑的真实接入度（本轮实际观察）

- `/api/bot-rooms/:id/send` 仅在 `body.source==='event' || body.enforceAdmission===true` 时执行准入（`cortex-core.mjs:8398-8425`）；前端 `sendMessage` 只发 `{text,eventId}`（`src/lib/bots.ts:792-805`），全仓未发现传 `source:'event'`/`enforceAdmission` 的调用方，也未发现 webhook/事件总线。因此**普通 UI 群聊、私聊不经过 T008 准入矩阵**。旧架构文档“先经 admission”只对事件源/显式要求成立。
- `recentFingerprints` 在 `createBotAdmissionStore` 工厂内新建（`bot-admission-guard.mjs:262-264,290-298`），而每个 admission 路由都新建 store（`cortex-core.mjs:8050/8070/8089/8400`）→ **跨请求去重窗口实际失效**（静态缺陷）。
- 未发现 rate/cooldown 实现；旧 T008 报告“速率冷却”不成立。
- Catchup：`createCatchupSchedulerStore` 仅在 `/api/bots/catchup{,/scan,/claim,/complete}` 中新建（`cortex-core.mjs:8099-8167`），`scan` 的 jobs 来自请求体（8121）；**无真实 job 源、无自动扫描/执行器、无前端**。`completeCatchup(ok=false)` 也写入 `completedKeys`，失败不重试（`bot-admission-guard.mjs:466-478`）；`claimNextCatchup` 不处理崩溃残留（456-464）。
- 定时任务 `tasks.json` 无 `botId`，`runTaskOnEngine` 执行的是 Profile 引擎任务，不是 Bot 唤醒；**未发现 Bot 专用定时器/事件源**。

#### H-1. 外部 Agent 适配器（静态可达）

| 传输 | 实现 | 关键约束 |
| --- | --- | --- |
| 通用 ACP | `acpConnection`：`spawn(command,args,{shell:false})`，stdin 行分隔 JSON-RPC 2.0；`initialize/session/new/session/prompt/session/update/session/cancel`；权限请求一律拒绝；stdout 单行 1MB（`external-agents.mjs:306-406`） | `protocolVersion:1`、`session/new` 固定 `mcpServers:[]`；`supportsReadOnly=false`、`supportsWritable=true`（408-412）→ **ACP Bot 只能 taskOnly** |
| Codex CLI | `codex app-server` JSONL；`--sandbox read-only|workspace-write`、`--ask-for-approval never`、`network_access=false`；审批请求 deny（`external-agent-protocols.mjs:396-783`） | `thread/start` → `turn/start`；只读/可写均支持 |
| Claude Code CLI | `claude --print --output-format stream-json ... --strict-mcp-config --mcp-config '{"mcpServers":{}}'`；只读 `--permission-mode default --tools ''`；可写 `acceptEdits` + 工具白名单；macOS 可写套 `sandbox-exec`（246-318,790-1095） | 非 macOS 可写不支持（915-961）；MCP/hooks 禁用 |
| 本机预设 | `codex`、`claude-code`、`dsh`（ACP）、`opencode`（ACP）（123-128） | **未发现 Gemini CLI 适配器；未发现 MCP 适配器** |
| 环境隔离 | `externalAgentEnv` 最小 allowlist，删除全部 `CORTEX*` 与 provider key；spawn 均 `shell:false` + argv（20-35,306-310,999-1002） | 静态可达 |

#### H-2. 宿主授权与 D001 落实（静态可达 + 本轮实际观察）

- 可信身份：`TRUSTED_EXTERNAL_BOT_SCOPE` 是进程内私有 `Symbol`，不可从 JSON/HTTP/WS 伪造；服务端仅在确认 `bot.source.kind==='external'` 后设置（外部 Bot 群聊 `cortex-core.mjs:8515-8524`、私聊 13894-13901、群任务 `bot-room-capabilities.mjs:54-59`）。
- `canScheduleExternalAgents`：trusted external bot scope → true；`isTrustedMainAgentProfile`（`isDefault===true && id==='default'`）且非 `isHandoffChild/isSubagent` → true；其余 false（`profile-capabilities.mjs:45-52`）。`externalAgentAccess` 对命名 Profile 恒 `[]`，磁盘遗留授权忽略；`setExternalAgentAccess` 对命名 Profile 403（73-97）。
- `authorizeStart` 注入 manager，`start`/`followup` 前拦截（`cortex-core.mjs:6759-6773`；`external-agents.mjs:559-561,657-660`）。
- 命名 Profile：服务端 403 `PROFILE_EXTERNAL_AGENT_FORBIDDEN`；extension 在 `CORTEX_EXTERNAL_AGENT_ALLOWED=0` 时不注册 `delegate_agent`/`list_external_agents`；`taskEngineEnv` 对非 default 注入 `0`（`cortex-core.mjs:3560`）；Subagent 剥离 capability token 并注入 `0`（`cortex-subagent.js:1544-1548`）；handoff child 注入 `0`（`cortex-core.mjs:1919`）；Shell/MCP 安全策略阻断命名 Profile 及其 Subagent（`security-policy.mjs` + `cortex-security.js`，T003-4 专项测试静态文件存在）。**D001 在模型工具路径上基本落实。**
- **本轮实际观察的两个缺口**：
  1. **本地 HTTP 身份旁路**：`/api/workbench/agents`、`/api/bots`、`/api/bot-rooms` 的身份只按请求 `profile` 参数解析，不绑定进程/会话令牌；`/api/workbench/agents` 只要求固定头 `x-cortex-workbench:1`，`/api/bots*` 只依赖本机 Origin（空 Origin 放行）。静态上命名 Profile 的 shell/curl 可传 `profile=default` 让服务端以 default 身份启动外部 Agent。D001 的“不可伪造”只在 body 自报标志层面成立；是否可利用取决于 Profile 的 shell 权限/审批，未运行验证。
  2. **外部 Bot 白名单跳过**：`assertExternalAgentAccess` 对 trusted scope + 非 default Profile 直接 return，不查白名单（`profile-capabilities.mjs:99-115`）；因此“命名 Profile 名下”的外部 Bot 私聊只读、私聊项目任务、群讨论都可启动。若产品把外部 Bot 视为独立身份（D001 允许），这符合决策，但实现了“命名 Profile 拥有外部 Bot”这一未定关系。
- 其他静态缺口：Generic ACP 写任务在 `agent.projects === undefined` 时跳过项目根目录限制（`external-agents.mjs:574-577` legacy unrestricted）；`externalAgents.status().agents` 不过滤 Profile 授权（UI 展示不可启动项）；外部 Agent 无递归/自我派发专门防循环（只有 8 active、cwd 锁、单 Bot socket、群轮次上限）。

#### H-3. 启动入口与结果回收（静态可达）

- 主 Agent 工具：`delegate_agent` → `POST /api/workbench/capabilities/tool`（turn lease）→ `delegate` 分支校验 `assertExternalAgentAccess`、限额、secret、`authorizeExternalDelegate` → `externalAgents.start`（`workbench-capabilities.mjs:435-512`）。
- 工作台 UI：`ExternalAgentsPanel` → `POST /api/workbench/agents`（`external-agents.mjs:559-639`）。
- 外部 Bot 私聊/群讨论/群任务：分别走 `runExternalBotTurn`、`capabilities.delegate`、manager。
- 结果：manager 汇总 `output/status/error/stopReason/cwd/remoteSessionId/canContinue`，`result()` 每 250ms emit，默认 15 分钟；`runExternalBotTurn` 90s；`delegate` 返回 `runId/agentName/output(≤12000)/changedFiles`（git status 前后对比）；群任务 output/changedFiles/image 写任务 JSON + publish。
- 取消：ACP `session/cancel` → 3s 后 kill 进程组；Codex `turn/interrupt`；Claude 终止子进程；`stop` SIGTERM→2s SIGKILL；最多 8 active/80 总量、空闲 15 分钟关闭（`external-agents.mjs:578-587,641-655,889-894,918-929`）。

**G/H 链路状态：部分接通。** 私聊、群聊、群任务、外部 Bot 身份与服务端授权是真实静态可达的；T008 准入/补跑大多只有模块与 API、未接真实事件源；D001 模型工具路径已落实，但存在本地 HTTP 身份旁路与外部 Bot 白名单跳过两个未覆盖/待产品确认的边界。

---

### 3.6 链路 I：统一任务记录 + Looping/学习/记忆

核查时点：2026-11-25 00:30–00:45 CST。

#### I-1. 统一任务视图（静态可达）

| 来源 | 读取方式 | 作用域 | 显式关联 | 副作用/诚实性 |
| --- | --- | --- | --- | --- |
| Kanban | 已挂载 store 时复用其 `listTasks/listLinks/listRuns`；否则 `DatabaseSync(readOnly:true)` 纯 SELECT（`unified-task-view.mjs:246,288-373`） | 物理 `profile.stateDir/kanban.db`；挂载分支同 Profile | 只认 `tasks.goal_run_id` + `goal_run_profile===profile.id` 且目标 Run 存在（1200-1219）；父子只认 `task_links`（396-428） | 直接分支零建库/零 tick；挂载分支复用的是其他路由创建的读写连接（查询只 SELECT，但严格“零副作用”语义有折扣） |
| Runs | 纯文件 `~/.cortex/runs.json`，严格 JSON、8MB 上限（486-612） | 按 `run.profileId` 过滤；缺失归 `default` 并标 `legacy_default`（534-539） | 不建立跨源外键 | 只读；读 `verification/review`，`review.approved` 真/假映射人工通过/失败（551,583-597） |
| Staged Workflow | 纯 fs 扫描 `stateDir/workbench/staged-workflows/<scopeHash>/*.json`（614-805） | 校验 `owner.profileId`（729-732） | 无跨源外键 | 不把 RUNNING 改 INTERRUPTED；`verificationStatus` 恒 `unknown`（759,770-772） |
| Subagent | 扫描 `stateDir/subagents/*.json`（807-1008） | 校验 `profileId`（905-911） | 只认 `continuedFrom/continuedBy/rootId`（915-950） | 只读；`verificationStatus` 恒 `unknown` |
| Handoff | 共享 `~/.cortex/handoffs/mailbox.json`（1010-1140） | 仅 `fromProfileId===profile.id || toProfileId===profile.id`（1058-1065） | `verifiedLinks` 为空；**未使用已有 `sourceRunId`** 做 Handoff→Run 关联 | 只读 |
- 汇总：按 `updatedAt` 排序，默认每源 200/总 500；`readOnly:true`、`best_effort_non_atomic`（1146-1273）。
- 错误区分：`ENOENT`→missing、`ENOTDIR`/非目录/非普通文件/符号链接/越界→error，JSON 损坏 `CORRUPT_JSON`、SQLite 头 `INVALID_SQLITE_FILE`、缺表 `INVALID_SCHEMA`；WAL 库在缺 `-wal/-shm` 时返回 `WAL_COMPANION_MISSING` 而不创建伴随文件（84-230,316-384）。多文件源单损坏保留健康记录并标 `partial`（786-804,989-1007）。
- **未发现**按 title/session/traceId/rawId 猜测跨源关联；测试也覆盖“不猜”（`scripts/test-unified-task-view.mjs:157-295`）。
- **Handoff 验收字段错配（本轮实际观察）**：Handoff `review` 实际形状为 `{verdict: PASS|FAIL|PARTIAL}`（`profile-handoff.mjs:1363-1375`），统一视图检查 `review.approved`（`unified-task-view.mjs:1081-1092`）→ PASS/FAIL 都显示 `unknown`，`review.approved` 恒 null（1119-1125）。不会误报通过，但低报验收状态；测试未覆盖该形状。
- **未使用的显式关联**：Handoff 已有 `sourceRunId`（`profile-handoff.mjs:935`）但统一视图未连到 Run；Staged 的 `workerProfileId/reviewerProfileId` 未连到 Profile/Subagent。属于“缺关联”，不是猜测。
- 最新 Run 字段：统一视图读取 `status/verification/review/completionReport/mode/plan/goal/profileId`，不展示 `stopReason`、`goalExecutionScope`、`delegationObligation`，因此阻塞原因不可见（只能看到 blocked/awaiting_review）。

前端接入：`src/lib/unifiedTasks.ts:158-178,279-347` 请求带 `profile`、`no-store`、`profileScope` 不一致抛错；`createUnifiedTasksController` 用 `requestSeq + AbortController`，切 Profile 同步清空、旧响应丢弃（688-792），测试覆盖（`scripts/test-unified-tasks-ui.mjs:141-230`）。`UnifiedTaskRecordsView.tsx:128-171` 只 GET、无自动轮询；`KanbanBoardModal.tsx:532-542` “只读聚合查询 · 手动刷新”。状态分类区分 request_error/not_initialized/all_sources_error/partial_error/empty/ready；`completed/done` 只显示“执行已完成”，不显示“验收通过”（`unifiedTasks.ts:399-457,561-619`）。

#### I-2. Looping 实现表（静态可达 + 本轮实际观察）

| 循环 | 触发 | 位置 | 持久状态 | 停止/限制 | 判定 |
| --- | --- | --- | --- | --- | --- |
| 单 Agent 工具循环 | 每次 prompt/任务 | `runtime/packages/agent/src/agent-loop.ts:188-192` + `agent-session.ts:2048-2093` | 主聊天落盘；任务/子引擎 `--no-session` | 无工具/无排队消息结束；abort/error/压缩；错误重试最多 3；溢出压缩重试一次；宿主工具预算 60 步/Profile `maxTurnsPerRun` | 静态可达 |
| 空回复/预算止损 | `agent_settled` 且无文本/无工具；工具调用累计预算 | `cortex-core.mjs:15412-15427,15193-15206`；`turn-loop-guards.mjs:58-207,212-301` | 内存，随 prompt 重置 | 空回复 guard 只发 `notice`，`action:'fallback'` **未被执行**；成本阈值分支未收到 usage；TurnBudget 达上限向引擎写 `abort`；自动续写默认最多 3 | 部分接通：预算真止损，空回复只提示 |
| Goal 续跑/验收返工 | `runExecutor.execute()` | `run-executor.mjs:1062-1810`；自修正 `849-1019` | `runs.json` | 每任务 `maxRetries+1=3`；自修正默认 2 轮；连续失败 3；模型调用 40；墙钟/无进展预算；同失败签名重复即停；总任务 16 | 静态可达；无自动 replan |
| run-verifier | 任务完成/修正后 | `run-verifier.mjs:1124-1196,781-1196` | 写回 Run `verification` | 命令 0 重试/最多 3/1ms–600s；manual 转人工；人工通过必须 note | 静态可达 |
| 协作调整/Handoff 重试 | 手工 `POST /api/handoffs/execute` + review FAIL/PARTIAL | `cortex-core.mjs:9026-9038`；`profile-handoff.mjs:1021-1080,1351-1385` | `mailbox.json` | 新 attempt/旧 attempt 409；FAIL→needs_rework，PARTIAL→awaiting_human；**未发现自动重试/次数上限** | 部分接通 |
| Delegation obligation | 职责判定 `delegationExpected` | `profile-duty-admission.mjs:682-753`；Goal 持久化 `cortex-core.mjs:4418-4422,4725-4801`；任务后/回合完前 | 聊天回合内存；Goal `run.delegationObligation` | 严格匹配 from/session/run/target/attempt；B 失败/旧 attempt 不满足；完成时活体 mailbox | 静态可达 |
| Bot 唤醒/catchup | 群聊 `source=event` 或 `enforceAdmission`；补跑 HTTP | `bot-admission-guard.mjs:122-331,340-498`；`cortex-core.mjs:8398-8425,8099-8167` | `admission-audit.json`、`catchup-queue.json` | 自环/60s 去重/噪声/3 格矩阵；每 job 1 次、24h 淘汰、幂等键 | 部分接通：仅事件源；catchup 无自动执行器 |
| Bot 专用定时器 | — | 仅通用 Profile `setInterval(30s)` | `tasks.json` | 无 `botId` | **未发现** |
| 经验学习循环 | 后台 review（默认关）/autoDream（24h）/`/learn`/memory 工具 | 见 I-3 | MEMORY/USER、Skill、curator、backups | 见 I-3 | 部分接通，无效果闭环 |

补充：Goal 任务默认超时 3 分钟（`cortex-core.mjs:3759`）；Handoff 180s（1893-1896）；workflow node 90s（6910）；群 Bot turn 60s（8536）。Goal 执行不传 `appendSystemPromptPath`（4833-4896），Handoff 传目标 Profile memory snapshot（1886,1907,1924）。

#### I-3. 学习闭环逐环节（部分接通）

| 环节 | 证据 | 缺口/判定 |
| --- | --- | --- |
| 任务证据 → 候选经验 | 后台 review 只输入回合文本+最近工具名（`cortex-core.mjs:15626-15636`）；`/learn` 输入用户请求/当前对话；模型可主动 `memory` 工具（`cortex-memory.js:413-520`） | **Run 的 reflections/verification/completionReport 没有结构化转候选**；候选靠模型自觉或用户命令 |
| 候选产生 | 三条来源：memory 工具；后台 review（默认 `enabled:false`、`allowSkills:false`，`background-review.mjs:26-36`、`cortex-core.mjs:2076-2080`）；`/learn` 自动抽取（`cortex-core.mjs:15545-15559`、`skill-curator.mjs:70-139`） | 后台 Skill 建议只进内存 `pendingSkills`，无路由读取正文 |
| 宿主校验 | Memory `scanMemoryContent`（注入/凭据/SSH 后门/不可见 Unicode/secret；`memory-store.mjs:121-145`）；Skill slug/简介 ≤60/64KB/安全扫描（`skill-curator.mjs:164-193`）+ `learn.mjs:422-498` | 只校验安全与格式，不校验经验正确性/有效性 |
| 写入与隔离 | Memory → `profile.memoryDir`；Skill → `profile.skillsDir/.drafts` → `<name>/SKILL.md`；curator state/archive 同目录（198-444）；后台 review 按 `profile.id` 缓存且校验目录身份（`cortex-core.mjs:2066-2120,6060-6097`） | 写入均在本 Profile；**未发现跨 Profile 写路径** |
| 后续召回 | Memory 快照：主聊天/Handoff 目标 `ensureMemorySnapshot` + `--append-system-prompt`（`cortex-core.mjs:603-633,14353-14356,1907`）；Skill 由引擎 `resourceLoader.getSkills()` 注入 system prompt（`agent-session.ts:1861-1877`、`system-prompt.ts:178-180`） | **Goal 任务、通用定时任务、群 Bot（stateless）不注入 MEMORY.md**；Memory 工具说明“下个会话生效” |
| 使用统计/效果 | Skill `recordUsage`（读取 SKILL.md 或 `/skill:` 时；`skill-curator.mjs:228-240`；调用点 `cortex-core.mjs:15179-15186,16059-16067`）；Memory 无 | 只有“被调用次数”，没有与任务成功/验收关联，无效果对比或自动淘汰；`evaluateLifecycle/archiveSkill/setPinned` 无生产调用点/路由（242-333） |
| 回退 | Memory autoDream 写前备份 + `/api/memory/backups/restore`（`memory-autodream.mjs:298-304`；`cortex-core.mjs:7839-7851`）；Skill 发布前归档旧版 + restore（`skill-curator.mjs:410-444,335-361`；`cortex-core.mjs:7905-7919`） | 普通 `memory` 工具 patch/remove **不自动备份**；备份只由 autoDream/restore 产生 |
| 自动改写职责/权限 | Memory/Skill 只写 memoryDir/skillsDir；职责来自 settings + duty admission | **未发现**记忆/Skill 自动改 profile settings/boundary/授权的路径 |

#### I-4. 记忆隔离与泄露风险

- 目录：default `~/.cortex/{memories,agent/skills,state}`；命名 `~/.cortex/profiles/<id>/{memories,agent/skills,state}`（`profiles.mjs:274-310`）。Memory 路由按 `profile.memoryDir`、Skill curator 按 `profile.skillsDir`；引擎注入同 Profile 的 `CORTEX_MEMORY_DIR/SKILLS_DIR/STATE_DIR/P_CODING_AGENT_DIR`（`cortex-core.mjs:14385-14388,3561-3571`）。
- `ensureMemorySnapshot`：快照 `profile.sessionDir/<session>.memory.md`，内容为该 Profile MEMORY.md+USER.md；同 Profile 同 session 冻结复用、不同 session 各一份、不同 Profile 目录不同；Handoff 用目标 Profile + `handoff-<id>`，不注入 A 记忆（`cortex-core.mjs:603-628,1886`；测试 `test-dual-profile-handoff.mjs:712-735`）。写入后当前会话仍用旧快照，下个新会话生效（设计上的前缀冻结）。
- Bot 记忆：Profile 型 Bot 共享 source Profile 的 memory/skills/session；私聊使用该 Profile 记忆快照；群聊 `runProfileSessionPrompt` stateless，**不注入 MEMORY.md**；外部 Bot 无 Cortex memory/skills。同一 Profile 多个 Bot 共享记忆，无 per-bot memoryDir；Bot `rolePrompt` 只追加 prompt。
- **跨 Profile 泄露风险（本轮实际观察）**：`POST /api/handoffs/answer` 与 `POST /api/handoffs/review` 只解析请求 Profile，**未校验该 Profile 是否为该 handoff 的 from/to 参与方**（`cortex-core.mjs:9209-9219,9228-9254`）；同文件 `report`/`review-brief`/`deliverable` 有参与方检查（9133-9172,9175-9207,9082-9130）。任意已知 handoffId 的 Profile 可修改他人交接的人工回答/验收结论。这破坏跨 Profile 边界，但不是 MEMORY.md 泄露。
- Project 级 Skill：引擎还加载项目 `.pi/skills`（`skills.ts:457-463`、`config.ts:606`）；若两个 Profile 共用同一显式工作区，项目级 Skill/上下文会共享（默认工作区是 `<home>/workspace`，但 `profile.json` 可显式指定外部目录，仅校验不属于其他 Profile，`cortex-core.mjs:1540-1557`）。
- **未发现**：自动跨 Profile 复制记忆/技能、Memory 快照跨 Profile 复用、Bot 读取其他 Profile MEMORY.md、记忆/Skill 自动改权限。

**I 链路状态：统一任务视图静态可达且无跨类猜测；Looping 多数有实现与上限；学习闭环部分接通、无效果检查闭环。**

## 4. 链路覆盖总表（A–I）

> 每个链路的关键证据已在第 3 节对应小节展开；本表是交接索引。状态标签见文首。

| 链路 | 实际入口 → 关键调用 | 身份/权限检查 | 存储与结果归属 | 结束判断 | 前端展示 | 当前状态 | 证据 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| **A 普通聊天（主 Agent 自执行 / Profile 独立执行）** | WS `/agent` `prompt`（`cortexEngine.ts:1640-1652`）→ `profileRegistry.resolve(requestedId)`（`cortex-core.mjs:15659-15701`）→ `startCoreProcess`（`14325-14399`）→ stdout JSONL → `sendEvent` → `done`（15566-15581） | 服务端按请求 profile id 解析；不认显示名/自报字段；`default` 与命名 Profile 同引擎，分叉在锁/队列/workspace/`CORTEX_EXTERNAL_AGENT_ALLOWED` | profile `sessionDir`/`conversations.json`；结果回同一 WS；Bot 结果按 `storageProfileId` | 引擎 `done`；出错只 `error` 不发 `done` | `cortexEngine.ts` + `useChatStore` + `ChatContainer`；文本/思考/工具真实流式 | **静态可达** | A-1、A-2 |
| **B 规划（只读分析、计划生成、转执行）** | 聊天 `planMode`（`cortex-core.mjs:15785-15816`）；Plan Run `POST /api/runs mode:'plan'`（10609-10637）；`planModeDenial` 白名单（2432-2482）；`POST /approve`（11406-11679）；`runExecutor` | plan flag 为服务端权威；审批扩展在每次 `tool_call` 最先拒绝；规划子进程无 capability 工具；approve 先成功删 flag 再执行 | 会话 flag `<profile.stateDir>/plan-mode/<session>.flag`；Run flag `~/.cortex/plan-mode/run-<id>-<gen>.flag`；计划写 `runs.json` | 必须显式 approve（`planVersion+permissionMode`）；执行阶段 `planModeFile:''` | `RunPanel` 审批、`FloatingInput` Plan 开关、SSE 计划状态 | **静态可达**（依赖扩展加载成功；非 OS 强制） | B-1、A-2 |
| **C 目标（Goal / 目标模式）** | `/目标`/`GoalFromMessage`/`GoalStatusStrip`/Kanban Goal 卡片 → `POST /api/runs`、`PATCH /api/runs/:id/goal`、approve/pause/resume/cancel/review → `runExecutor` → `verifyRun` → SSE `/api/runs/events` | `resolvePersistedRunProfile` 只认 `run.profileId`，缺失回 default、非法 fail-closed；职责准入/委派义务在派发前与验收前 | `~/.cortex/runs.json`；任务级 attempts/action/checkpoint/verification；SSE 内存 ring buffer | `verifyRun` passed → completed；manual → awaiting_review（非完成）；failed → self-correction 或 blocked；cancel → cancelled | SSE 真实流式文本/思考/工具/子代理/委派；**聊天 Goal 无 awaiting_review 人工按钮**；Kanban Goal 卡片仍在 | **部分接通** | C-1–C-6 |
| **D1 主 Agent → Subagents** | `subagent` 工具（`cortex-subagent.js:2674`）→ `spawn(engine)`（1526-1554）→ 角色工具裁剪 → store → `markDelivered` | 父 Profile 身份；`read_only` 父边界阻止发起；`no_shell` 允许但子进程无 shell；子进程 `CORTEX_SUBAGENT=1`/`ALLOWED=0`/无 token | `<profile.stateDir>/subagents/<session>.json`；结果回父工具 + 崩溃后 `listUndelivered` | 角色/schema 校验；无独立 Reviewer；同步结果/续跑谱系 | `TurnActivity`/`RunPanel` 子代理块；`/api/subagents/status` 真实生命周期 | **静态可达** | D-1 |
| **D2 主 Agent → Profiles** | `delegate_profile`（`cortex-workbench-capabilities.js:196-233`）→ lease 端点 → `delegateProfileFromWorkbench` → `createHandoff` → `executeProfileHandoff` → B 引擎 → deliverables → `in_review` | 目标 `workflow-access.json` 反向授权 + 来源 `handoffTargets` + 有效边界交集 + B 自身职责准入；租约绑定服务端 scope | 共享 `~/.cortex/handoffs/mailbox.json`；输入暂存 B 的 `.cortex-handoffs/<id>/inputs`；产物回 A 的 `deliverables`；结果按 `(from,sourceSession,attempt)` 一次性投递 | `requireReview` 默认 true → `in_review`；`accepted` 需人工/外部 PASS；旧 attempt 409；取消；running 崩溃无自动恢复 | `SupervisionDrawer` 人工 review；A 原会话续跑 | **静态可达**（单次串行） | D-2、D-3 |
| **D3 Profile A→B→A** | A 持有租约调用 `delegate_profile` → B 独立无工具引擎 → mailbox → 回 A 原 session | B 的 `workflow-access` 授权 A；A 的 `handoffTargets`；B 无 capability/递归工具；overlay 禁递归 | 同 D2；归属固定 A 原 session；切 UI 不改归属，但即时通知可能错过 | B 职责准入 + 人工/外部 PASS；A 汇总 | A 原会话工具结果/`handoff_result`/下一轮注入 | **静态可达（单跳）**；B=default 时 shell/MCP 外调未覆盖 | D-3、B-4 |
| **E 专家团** | **未发现**独立“专家团”入口；最接近：`run_staged_workflow` 工具 + Room `propose/start` + UI | 目标 Profile 逐次授权；Room 成员/owner 校验；staged 节点无工具 | owner Profile 的 `workbench/staged-workflows/<scopeHash>`；artifact `key@version` | 每 task 独立 Reviewer 严格 PASS + criteria；stage 屏障；群任务人工验收 | `StagedWorkflowStatus`/`RoomStagedWorkflows` 轮询；群侧不回传 artifact | **部分接通 / 未发现专家团** | 3.3 E、F-1/F-2 |
| **F Staged / Room / 普通 Kanban / Cron** | `run_staged_workflow`、`/workbench/bot-rooms/:id/{workflows,tasks}`、`/api/kanban/*` + dispatcher、`/api/tasks` + 30s tick | 各入口有自己的授权/成员/看板 profile；**均未接入**统一职责准入/委派完成门禁；仅 Kanban goal_mode 经 `runExecutor` 间接获得 | owner stateDir ledger / `bot-room-tasks` / `kanban.db` / `tasks.json` | staged Reviewer/群任务人工；普通卡=引擎退出成功；goal_mode=Run verifyRun；cron=lastStatus | 看板轮询；Staged/Room 轮询；Cron 弹窗；无 SSE | **部分接通**；三个 GET 有写盘副作用 | F-0–F-5 |
| **G Bot 私聊 / 群聊 / 群任务 / 定时事件** | WS `?bot=<id>`（`cortex-core.mjs:13849-13946`）；`/api/bot-rooms/:id/send`（8389-8620）；`/workbench/bot-rooms/:id/tasks`；`/api/bots/catchup*` | `bots.json` 权威、source/storage 不可变；Profile Bot 执行身份=source Profile；外部 Bot=独立进程；T008 准入仅事件源/显式；普通 UI 不经过 | conversations 按 storageProfileId；`bot-rooms.json`；`bot-room-tasks`；admission audit / catchup queue | 私聊 `done`/超时；群聊轮次上限；群任务人工 review；catchup 无执行器 | `BotsRoster`/`BotChat`/`GroupChat`/`RoomTasksPanel`；无 admission/catchup UI | **部分接通** | G-1–G-4 |
| **H 外部 Agent（ACP/CLI/MCP）** | `/api/workbench/agents`、`delegate_agent`、外部 Bot私聊/群聊/群任务 → `externalAgents.start/followup` → ACP/Codex/Claude 子进程 | `TRUSTED_EXTERNAL_BOT_SCOPE` 私有 Symbol；default 主 Agent；命名 Profile 403/工具不注册/env 0；**本地 HTTP profile 参数可冒充** | 全局 `external-agents.json`；Profile 授权 `external-agent-access.json`（命名 Profile 恒空）；结果/远端会话内存 | 协议终态/超时/取消；最多 8 active/80 总量；无递归防循环专门实现 | `ExternalAgentsPanel`；Bots 来源；结果回传 | **部分接通**；无 Gemini CLI/MCP 适配 | H-1–H-3 |
| **I 统一任务记录** | `GET /api/tasks/unified`（`cortex-core.mjs:8817-8829`）→ `queryUnifiedTasks` 五源 | `requestProfile` 单一作用域；物理目录 + owner/profile 过滤；Handoff 仅 from/to | 五源原存储；只读聚合，不写 | 只读快照；verificationStatus 仅在证据存在时填；不伪造 | `UnifiedTaskRecordsView` 手动刷新、无轮询；`completed/done` ≠ 验收通过 | **静态可达**；Handoff `verdict/approved` 错配、`sourceRunId` 未连 | I-1、I-4 |

---

## 5. 职责与权限矩阵（主 Agent / Profile / Subagent / Bot / 协作执行者）

| 主体 | 身份来源（服务端） | 独立环境 | 工具/权限 | 可调度外部 Agent（D001） | 可发起内部委派 | 可被委派/协作 | 结果归属 | 验收 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **主 Agent（default）** | `profileRegistry.resolve('default')`，`isDefault===true && id==='default'` | `~/.cortex` home/state/memory/skills/session | 完整引擎（无 `--no-tools`）；`subagent`、`delegate_profile`、`delegate_agent`（需用户授权连接） | **允许**（ALLOWED=1 + 授权白名单）；Subagent 路径被 ALLOWED=0 关闭 | 是（subagent / delegate_profile / staged） | 是（作为 B 需其 `workflow-access` 授权来源） | 自己的 session/conversations | 聊天 done；Goal verifyRun；交接人工 PASS |
| **命名 Profile** | 请求 `profile` id 经 `profileRegistry.resolve`；非 default | `profiles/<id>/{home,workspace,agent,memories,skills,state,sessions}` | `boundary.toolMode`：`read_only` 不含 `subagent`/`delegate_profile`；`no_shell` 禁 shell/`delegate_agent`；custom 白名单/禁用 | **禁止**（工具不注册 + 服务端 403 + env 0 + named shell/MCP 启发式）。**例外/缺口**：A→default 交接后 default shell、命名 Profile 名下外部 Bot、未覆盖包装器/远程 MCP | 是（`delegate_profile`，A→B；B 不可递归） | 是（B 需授权；Goal/Kanban 可执行） | 自己的 session/state；交接回 A 原 session | B 自身职责准入；交接人工/外部 PASS；Goal verifyRun |
| **Subagent** | 父 Profile + role；独立进程 env | 独立 `--no-session` 上下文；可选 worktree；状态在父 Profile stateDir | 只读角色固定读工具；worker 继承父工具交集并移除 subagent/memory/delegate 等；`read_only` 父边界阻断发起；`no_shell` 允许发起但子无 shell | **禁止**（ALLOWED=0 + 无 capability token；命名 Profile shell 仍受 named 规则） | 仅 `orchestrator` 在深度预算内；默认深度≤2 | 不被跨 Profile 委派；只同 Profile | 父会话工具结果 + durable store；崩溃后补投 | 角色/schema 校验；无独立 Reviewer |
| **原生 Profile Bot（私聊/群聊/群任务）** | `bots.json` 的 `source.profileId`；`storageProfileId` 不可变 | 共享 source Profile 的 memory/skills/session；私聊用完整引擎，群聊 stateless 无工具，群任务单工具 | 私聊强制 `ask`、5 分钟；群聊 60s 无工具；群任务只 `delegate_agent` 或 `generate_image` | **禁止**（执行身份即命名 Profile；群任务 `available=[]`）；外部 Bot 例外不适用 | 私聊模型工具面同 Profile（受 directChat 限制待核实）；群聊无 | 群成员；群任务受 `checkAssignment` | 私聊 `bot-<id>` 会话；群聊房间消息；群任务 JSON | 私聊 done/超时；群任务人工 review；无 Reviewer |
| **外部 Bot（ACP / Codex / Claude Code）** | `bots.json` `source.kind==='external'` + connection id；服务端贴私有 Symbol | 无 Cortex memory/skills；transcript 写 owner；远端 session 仅内存 | ACP 只 `taskOnly`；Codex/Claude 可只读私聊/群讨论/可写项目任务；环境剥离 Cortex 密钥 | **按设计允许**（外部 Bot 自身身份，不是 Profile 模型外调） | 否 | 群讨论/群任务（directAgent）；群阶段协作不支持外部 Bot | transcript owner；外部进程结果内存 | 外部协议终态；无 Cortex 验收 |
| **Staged/Room worker/reviewer** | 计划指定的目标 Profile；Room 成员/owner 校验；接收方 `workflow-access` 授权 | 目标 Profile 环境，节点 `workflowIsolation` 无工具；artifact 在 owner ledger | 无工具；Reviewer 严格 JSON PASS + criteria 证据 | **禁止**（无工具；无 capability） | 否（B 级） | 是（受控 worker/reviewer） | owner `stateDir/workbench/staged-workflows`；群侧不回传 artifact | 独立 Reviewer PASS；stage 屏障；群任务另有 worker/ Reviewer |
| **Kanban worker** | `task.assignee` 经 `profileRegistry.resolve`；卡属 board Profile | assignee 的工作区（scratch/dir/worktree） | 按 assignee Profile 边界；默认 `approved:true`；无 capability 租约 | 命名 assignee：工具面不可；named shell 启发式；default assignee：shell 可外调（无 delegate 工具） | 否（无 delegate_profile 工具） | 是（看板派发） | board `kanban.db` 的 task_runs/result；执行身份 assignee | 普通卡=引擎成功/人工；goal_mode=Run verifyRun + binding evidence |
| **Cron 任务** | `tasks.json` 所属 Profile；`taskBelongsToProfile` + `runTaskOnEngine` profileId 交叉校验 | 拥有者 Profile；workspace 不落其他 Profile | `--no-session`；默认 3min；`CORTEX_UNATTENDED=1`；无 capability | 命名 Profile：工具面不可 + named shell 启发式；default：ALLOWED=1，shell 可外调 | 否 | 否 | 拥有者 `tasks.json` | `lastStatus` 按 error；无 verifier；取消可能记 completed |

> 说明：表中“可调度外部 Agent”只描述程序路径与已知边界，不代表运行时一定成功；外部进程内部行为、模型配合与审批设置无法静态核实。**所有隔离都是应用层路径/身份约束，不是 OS 沙箱。**

---

## 6. Looping、学习与记忆实现总表（详细证据见 3.6 I-2/I-3）

| 循环/能力 | 触发 | 执行位置 | 持久状态 | 停止/次数/时间/费用限制 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 单 Agent 工具循环 | 每次 prompt/任务 | `runtime/packages/agent/src/agent-loop.ts:188-192` + `agent-session.ts:2048-2093` | 主聊天落盘；任务/子引擎 `--no-session` | 无工具/无排队消息；abort/error/压缩；错误重试 3；溢出压缩重试 1；宿主工具预算 60 步/Profile `maxTurnsPerRun` | 静态可达 |
| 空回复/预算止损 | `agent_settled` 空文本/无工具；工具调用累计 | `cortex-core.mjs:15412-15427,15193-15206`；`turn-loop-guards.mjs` | 内存，随 prompt 重置 | 空回复 guard 只发 notice（fallback 未执行）；成本阈值未收到 usage；TurnBudget 超限写 abort；自动续写默认 3 | 部分接通 |
| Goal 续跑/验收返工 | `runExecutor.execute` | `run-executor.mjs` | `runs.json` | 任务重试 3；自修正 2 轮；连续失败 3；模型 40；墙钟/无进展预算；同签名重复即停；总任务 16；`stopConditions` 不硬执行 | 静态可达 |
| Goal 验收 | 每任务完成/修正后 | `run-verifier.mjs` | Run `verification` | 命令 0 重试/最多 3/1ms–600s；manual 转人工；人工通过必须 note；`deliverable_ready` 仅输出 ≥40 字 | 静态可达 |
| 协作/Handoff 重试 | 手工 `execute` + review FAIL/PARTIAL | `cortex-core.mjs:9026-9038`；`profile-handoff.mjs` | `mailbox.json` | 新 attempt/旧 attempt 409；FAIL→needs_rework，PARTIAL→awaiting_human；无自动重试/次数上限；running 无自动恢复 | 部分接通 |
| Delegation obligation | 职责判定 `delegationExpected` | `profile-duty-admission.mjs`；Goal 持久化；任务后/验收前 | 聊天内存；Goal `run.delegationObligation` | 严格匹配 from/session/run/target/attempt；B 失败/旧 attempt 不满足；完成时活体 mailbox | 静态可达 |
| Bot 唤醒/catchup | 群聊 `source=event`/`enforceAdmission`；catchup HTTP | `bot-admission-guard.mjs`；`cortex-core.mjs` | admission audit / catchup queue | 自环/60s 去重/噪声/3 格矩阵；每 job 1 次、24h 淘汰、幂等键；普通 UI 不经过、去重跨请求失效、catchup 无执行器 | 部分接通 |
| Bot 专用定时器 | — | 仅 Profile `setInterval(30s)` | `tasks.json` | 无 `botId` | **未发现** |
| 经验学习 | 后台 review（默认关）/autoDream（24h）/`/learn`/memory 工具 | 见 3.6 I-3 | MEMORY/USER、Skill、curator、backups | 后台 review 默认关、Skill 建议仅内存、无效果检查/淘汰、Memory 召回不覆盖 Goal/cron/群 Bot；回退可用 | 部分接通 |

**学习闭环一句话**：有“候选→校验→写入→回退”的零件，也有 Recall 注入（主聊天/Handoff），但**没有从任务结果自动生成候选、没有效果检查与自动淘汰**；Memory 快照不覆盖 Goal/定时任务/群 Bot。**未发现**记忆/Skill 自动修改职责或权限。

---

## 7. 与最新用户决定的冲突、真实缺口与待定产品问题

### 7.1 与用户最新决定的逐条对照

| 用户决定 | 当前源码事实 | 判定 |
| --- | --- | --- |
| 1. Goal 就是“目标模式”，产品统一称“目标”；Goal 卡片已移除，不恢复看板式目标或额外强制阶段批准；保留必要操作权限控制 | 聊天侧 Goal 管理卡片/抽屉已移除（`GoalStatusStrip.tsx:153-157`、`RunPanel.tsx:1025-1026,1095-1096,2159-2171`）；但 **Kanban “目标模式（Goal Run）”卡片仍完整存在**（创建 `KanbanBoardModal.tsx:135,285-287,720-738`、展示 `KanbanCard.tsx:102-121`、操作 `KanbanCardDrawer.tsx:362,424-466,557-634`、后端 `kanban-goal-coordinator.mjs:517-619,626-687`）。Kanban Goal 与 Plan Run 仍强制显式 `approve`；聊天 `/目标` 会话式 Goal 不强制 | **冲突（范围待确认）**：若“Goal 卡片已移除”含看板，则源码未完成移除；若仅指聊天侧，聊天侧已移除，但看板联动仍与“原看板 Goal 卡片联动任务作废”冲突。UI 文案仍混用“目标模式（Goal Run）” |
| 2. 目标负责持续推进与完成判断；专家团负责多 Agent 分工；工作流负责顺序/依赖/交接；三者可组合但不混为一个功能 | Goal Run 有自己的步骤循环/预算/验收（`run-executor.mjs`/`run-verifier.mjs`）；Staged/Room 有独立账本（`staged-workflow.mjs`/`room-staged-workflows.mjs`）；Profile 交接走 `profile-handoff.mjs` mailbox。**三者代码上是分离的**。**未发现独立专家团**；阶段协作（staged/room）具备拆分/依赖/串并行/Reviewer/工具侧汇总，但无自动选专家、统一团队、递归团队、群侧 artifact 回传（3.3 E） | 分离（部分）；专家团仅部分能力，缺自动路由/统一编排 |
| 3. 主 Agent 是完整通用 Agent，可自执行也可协调专业协作 | `default` Profile 走同一完整引擎（无 `--no-tools`，A-1），可自执行；有 `subagent`、`delegate_profile`、`delegate_agent`（默认允许）、workflow 等协调工具 | **符合（静态可达）** |
| 4. Profile 是有独立 Skills、工作区、文件、记忆的专业 Agent，可独立工作或参加受控协作 | 后端 `home/workspace/agentDir/skillsDir/memoryDir/stateDir/sessionDir` 按 Profile 派生（`profiles.mjs:274-310`）；前端工作区已按 Profile 分片（T005 `workspaceProfileIsolation.ts` / `useWorkspaceStore.ts`）；可独立聊天/Goal；A→B→A 走 `delegate_profile` + mailbox | **基本符合**；但 Goal、定时任务、群 Bot 不注入 MEMORY.md（I-3），记忆“召回”不覆盖这些入口；非 OS 沙箱 |
| 5. Profile 禁止调度 Claude Code、Codex CLI 等外部自主 Agent；不取决于 duty/read_only/no_shell；不能经主 Agent/子代理/Bot/包装工具默认绕过 | 命名 Profile：外部 Agent 工具不注册、capability 403、Goal `limits.delegate=0`、Subagent/handoff env ALLOWED=0、Shell/MCP 常见包装拦截（B-3）。**但**：(a) A→default 交接后由 default shell 外调（需 default 入站授权，B-4）；(b) 命名 Profile 名下外部 Bot 私聊/群讨论可启动（H-2）；(c) `npm exec/yarn dlx/pnpm dlx/pipx`、`xargs/find -exec/eval/make/docker run/osascript`、未登记改名脚本、远程/项目 `.pi/mcp.json` 未覆盖（B-3） | **部分落实**：无“服务端自动转发”，但存在显式可授权绕行与静态检测边界；不能称为“无条件绝对禁止” |
| 6. Profile 内部 A→B→A 协作保留；不能默认通过主 Agent、子代理、Bot 或包装工具绕过外调禁令 | `delegate_profile` 工具 + `executeProfileHandoff` + mailbox + 双侧授权 + 结果精确一次回传（T003-1/2/3 代码与 Agent 核查）；受控交接保留。Subagent 被剥离 capability token 且 ALLOWED=0；Bot 路径不替 Profile 外调 | **保留（静态可达）**；A→default 是显式可授权通道，不是“默认” |
| 7. Bots 有独立联系身份、私聊/群聊及持续职责；外部 ACP Agent 可作为独立 Bot；Bot 与 Profile 的绑定/记忆共享按实际实现 | `bots.json` 权威、`source/storageProfileId` 不可变；Profile Bot 执行身份 = source Profile，**共享该 Profile MEMORY/USER/Skills**；外部 Bot 独立执行者，**无 Cortex memory**；私聊/群聊/群任务真实存在；外部 ACP 可做 Bot（通用 ACP `taskOnly`，Codex/Claude 可只读私聊/群讨论）。**未发现 Bot 定时/事件唤醒**；T008 准入未接普通 UI 路径 | **实现与用户描述基本一致，但“持续职责/唤醒”未发现**；Bot/Profile 绑定与记忆共享是实际共享（Q01/Q02 仍需产品确认） |
| 8. “调研、选品”只是举例，不是固定业务角色 | 未发现 Profile 名称/行业关键词硬编码；职责配置是自由文本（`profile-boundary.mjs`、`ProfileBoundaryCard.tsx`） | **符合** |
| 9. Ticket→Assignment→Executor→Report→Review 是共用任务契约，复用现有实体 | 现有五源（Kanban/Run/Staged/Room/Subagent/Handoff）各自独立；仅 Goal 卡片↔Run 有 `goal_run_id` 明确外键；Handoff `sourceRunId` 未在统一视图连接；无统一任务库 | **未形成共用契约（部分）**：实体可复用，但关联/报告/验收格式未统一；统一只读视图已建立，不等于统一任务契约 |
| 10. 学习、复盘、looping 是底层能力；开发 Agent 共享项目文档与产品 Profile 私有业务记忆必须区分 | `docs/ai/**` 与 `~/.cortex/**`（Profile memory/skills/state）物理分离；代码无开发文档→产品记忆的自动写入；学习闭环部分接通、无效果检查 | **目录与写入分离符合**；学习闭环不完整（I-3） |

### 7.2 真实缺口及影响（按领域）

**身份与权限**
- A→default 交接后由 default shell 外调（B-4）；需 default 入站授权，属显式通道，但与“不能默认通过主 Agent 绕过”存在解释空间。
- 命名 Profile 名下外部 Bot 可启动（H-2）；若产品只允许“独立外部 Bot”而不允许 Profile 拥有外部 Bot，这是缺口。
- 本地 HTTP 身份旁路：`/api/workbench/agents`、`/api/bots*` 只按请求 `profile` 解析，未绑定进程/会话（A-1、F-0.4、H-2）；同 UID 本地进程可伪造 `x-cortex-workbench:1`/Origin 调用。不是 OS 沙箱。
- `POST /api/handoffs/answer` / `/review` 未校验参与方（I-4）；任意知道 handoffId 的 Profile 可改他人回答/验收。
- 未覆盖包装器（B-3）与远程/项目 `.pi/mcp.json`（B-3 缺口 6）。
- `scope.isSubagent/isHandoffChild` 运行链路未赋值（B-2），实际防护依赖 env/token，不是这两个字段。

**隔离与交接**
- Goal/Run 身份 `resolvePersistedRunProfile` fail-closed（C-4）；暂停/恢复/取消/迟到结果有版本谓词保护（C-3）；但 `POST /approve` 忽略 `waitForIdle` 返回值、`POST /subgoals` 运行中追加可导致会话式 Goal 停在 running（C-3 静态风险）。
- 普通 Kanban 跨 Profile `assignee` 无入站授权/职责检查（F-3）；群任务 workspace 未做 `assertWorkspaceNotInOtherProfile`（G-6），理论上可把群项目指向其他 Profile 私有目录（未运行验证）。
- Staged/Room Reviewer 可同 Profile（Workbench staged 账本层不要求 worker≠reviewer）；Reviewer 仅判文本证据，不做文件/命令复核（F-1）。
- Kanban review lane 不是独立只读 Reviewer，且不接收前次 result/evidence（F-3）。
- 统一视图 Handoff `verdict` 与 `approved` 字段错配，PASS/FAIL 都显示 unknown（I-1）；Handoff `sourceRunId` 未连 Run。
- Memory 召回不覆盖 Goal/定时/群 Bot（I-3）；同一显式工作区下项目级 `.pi/skills` 会共享（I-4）。
- `in_review/accepted:false` 可解除委派义务（执行完成），但不会被当作 Goal 最终验收通过（C-4）；若产品要求“必须 accepted:true 才算执行完成”，需调整。
- 人工验收与自动验收分离：`awaiting_review` 不等于完成（C-2/C-5）；但会话式 Goal 默认 `deliverable_ready` 仅按输出长度 ≥40 字自动通过，可能弱于“人工接受”预期（C-6）。
- 聊天创建的 Goal 无 `awaiting_review` 人工通过/驳回 UI（C-5）；后端 `POST /review` 与 Kanban 抽屉可用，但聊天 Goal 无法到达。
- **Handoff 生命周期缺口**：running handoff 无自动恢复（只能 `startNewAttempt:true` 或人工取消/重建；Goal 恢复遇 running 会 dedupe 并把义务留在未满足）；`maxTurnsPerRun` 只在 overlay 提示词、未硬执行；`RECURSIVE_DELEGATION_TOOLS` 未含 `delegate_agent`（当前 handoff 子进程无工具所以不可达，但未来若注入租约会漏防）；mailbox 最多 100 条、创建时截断旧记录，未投递旧记录可能被挤出（D/E 缺口 1/2/4/7）。
- **Subagent 语义**：`read_only` 父边界阻断发起 subagent（符合“只读”收紧，但意味着只读 Profile 不能并行探查）；`no_shell` 允许发起 subagent 且子进程无 shell；角色只读工具与 Profile 注入工具重复时引擎合并语义未验证（D-1）。

**Looping 与学习**
- 空回复 guard 只发 notice，不执行 fallback；成本阈值分支未收到 usage（I-2）。
- Goal `stopConditions` 不硬执行（C-2）。
- Handoff review FAIL/PARTIAL 有状态流转，但**未发现自动重试/次数上限**（I-2）。
- 普通 Kanban `goal_max_turns` 落库但执行器不消费（F-3）。
- Cron 取消不判 `result.cancelled`，可能记 completed；无费用/次数限制、无失败退避、全局串行（F-4）。
- Bot admission 仅事件源/显式要求触发；`recentFingerprints` 每请求新建，跨请求去重失效；未发现 rate/cooldown；catchup 无自动 job 源/执行器/前端（G-4）。
- 学习：后台 review 默认关、Skill 建议只进内存、`/learn` 需用户触发、无“任务结果→候选经验”自动链路、无效果检查/自动淘汰、Memory 备份仅 autoDream/restore、普通 memory patch/remove 不备份；Skill lifecycle 归档/置顶无生产调用点（I-3）。
- 无自动改写职责/权限的路径（符合用户边界）。

**工作流/任务入口**
- Staged、Room、普通 Kanban、Cron、Catchup 均未接入统一职责准入/委派完成门禁；只有 Kanban goal_mode 经 `runExecutor` 间接获得（F-5）。
- Staged/Room GET 有写盘副作用（`interruptOrphan` / room task failed 修复）（F-0）；Kanban 任意 GET 触发建库/启动 dispatcher/coordinator/自动派发（F-0）。只读视图已避开这些入口，但普通 UI/API 读取不保证只读。
- 统一任务视图不含 Room tasks、Cron tasks；只覆盖 Kanban/Run/Staged/Subagent/Handoff（I-1）。
- **未发现独立专家团**；阶段协作有拆分/依赖/串并行/Reviewer/工具侧汇总，但无自动专家路由、统一团队面板、递归团队；群侧 `start` 丢弃 run 结果、artifact 不回群（3.3 E、F-2）。
- 群聊 `planRound` 的 Leader 在真实路径被置 null（`cortex-core.mjs:1412-1419`），“无 mention 只 Leader”fallback 不可达；普通 UI 群聊不经过 T008 准入（G-3/G-4）。

**运行版本**
- T003 的 `_installContextPruneProjection` / `CortexGuardStateStore` 不在当前 `rpc-entry.js` bundle（2.3）；工作区 Core 是源码实时生效，但引擎产物未同步。
- App 内 Core/引擎是 2026-11-24 21:46–21:47 的中间构建，晚于它的 T003-4 与 00:26 最终 Core 修改未进入 App；App 引擎与工作区引擎主 chunk 不同（plan-mode 工具列表差异）。
- `STATE.md:15` 称“前序开发实例未被干扰/修改”，但本轮无监听进程（2.1）；该行是过期状态，不是运行证据。

### 7.3 未决定的产品问题（不能当作代码缺陷）

1. **D003 “Goal 卡片已移除”的范围**：仅聊天侧管理卡片，还是含 Kanban “目标模式（Goal Run）”卡片与后端 coordinator 联动？若是后者，当前源码未完成；若是前者，需明确看板 Goal 是否保留。
2. **Goal 强制计划批准的范围**：聊天会话式 Goal 已不强制；Kanban Goal 与 Plan Run 仍强制。是否应对 Kanban Goal 也去掉批准，还是仅对 Plan 模式保留？
3. **A→default 显式交接**：用户授权 default 入站后，Profile 可把任务交给 default，default 再外调。D001 只禁止“默认自动转发”，是否也要禁止这种显式授权通道？
4. **命名 Profile 名下外部 Bot**：外部 Bot 作为独立身份可被任意 Profile 拥有；这是否符合“Bot 与 Profile 的绑定”预期，还是应只允许 default/独立 bot owner？
5. **Bot 与 Profile 记忆共享（Q01/Q02）**：当前 Profile Bot 共享 source Profile MEMORY/USER/Skills；外部 Bot 无 Cortex memory。是否保留共享，还是需要 per-bot 记忆/只读快照？
6. **专家团的产品形态**：当前只有 Staged/Room 阶段协作的部分能力（模型生成计划、拆分、串并行、依赖、Reviewer、工具侧汇总），没有自动专家路由/统一团队入口/递归团队；是否建设统一专家团、如何与 Goal/Staged/Room 组合，需产品决定（3.3 E）。
7. **自动验收强度**：`deliverable_ready`（输出 ≥40 字）是否足以自动 completed？哪些目标必须强制 `manual`/人工接受？
8. **统一任务契约**：是继续五源独立 + 只读聚合，还是把 Ticket→Assignment→Report→Review 落到统一实体/字段（Q05）？现有实体可复用，但关联仅 `goal_run_id`。
9. **学习效果标准与回退策略**（Q07）：什么算“经验有效”，是否需要 A/B、任务成功率、自动淘汰/人工确认。
10. **主 Agent 外调权限是否保留**（Q03）：D001 允许 default 与独立外部 Bot；是否在未来收紧。

### 7.4 旧报告/旧文档与当前源码的主要差异（本轮实际观察）

- **T003-4 / D003**：报告称 Goal 卡片已移除；实际聊天侧管理卡片移除，Kanban Goal 卡片与 coordinator 联动仍在（C-6、F-3）。
- **T003-4 的“无条件禁止”**：对 manager/capability 工具面基本属实，但不覆盖 A→default 交接后的 default shell、命名 Profile 名下外部 Bot、未覆盖包装器/远程 MCP（B-3、B-4、H-2）。
- **T003-4 的 `spawnPi`**：当前源码未发现该符号；实际注入点是 `startCoreProcess`（14383）、`taskEngineEnv`（3560）、`handoff extraEnv`（1919）（A-1、H-2）。
- **T008 报告**：准入矩阵/噪声/自环代码存在，但普通 UI 群聊/私聊不调用；重复指纹跨请求失效；catchup 只有 API，无 job 源/执行器（G-4）。
- **T001/T002-1 行号**：`getKanban`、`stagedWorkflowService.list`、`roomTaskManager.list` 等旧行号已过期；本轮已按当前源码重新定位（F-0）。T001 声称的“前端工作区未隔离、/api/mcp 读错作用域”已由 T005 修复（当前源码：`workspaceProfileIsolation.ts`、`readMcpServers(profile)`），不能再作为现状。
- **T003-1/T003-3**：A→B→A 单跳在当前源码仍成立；T003-3 所列“多人并行委派、自动选专家、递归委派”仍是 TODO，与当前未发现独立专家团一致。
- **T001 “Staged 节点强制无工具”**：仍成立（F-1）。
- **T001 “外部写任务强制 projects 许可”**：不完全成立；Generic ACP 在 `projects === undefined` 时走 legacy unrestricted（H-2）。
- **STATE.md:15 运行实例**：无监听进程（2.1），该行过期。
- **T003 运行产物**：报告自述未重建 bundle，本轮确认 bundle 缺新符号（2.3）。

## 8. 唯一最小后续任务（建议，不直接实施）

### 建议任务：把“交接子进程”纳入外部 Agent 硬边界，封堵 A→default 的 shell/MCP 外调

**为什么选它**

- 这是本轮最具体、且可由最小改动封堵的 D001 实质绕行：`executeProfileHandoff` 已设置 `CORTEX_HANDOFF_CHILD='1'` 和 `CORTEX_EXTERNAL_AGENT_ALLOWED='0'`（`server/cortex-core.mjs:1917-1925`），工具面没有 `delegate_agent`；但 `server/security-policy.mjs` 的外部 Agent Shell/MCP 检测只在 `isNamedProfileContext`（`1563-1570`）时触发。目标 B=`default` 时 `CORTEX_PROFILE='default'`，`CORTEX_HANDOFF_CHILD` 不被安全策略读取，`claude/codex/npx @anthropic-ai/claude-code` 等已知 CLI 的硬阻断不生效（`1862-1874`）；MCP `classifyMcpToolCall` 也只对命名 Profile 阻断（`1754-1755`）。提示词只禁“跨 Profile 委派/访问其他 Profile”，未禁外部 CLI（`server/profile-handoff.mjs:713`）。
- 本轮核查的必查项明确要求判断 Profile 禁令是否覆盖“交接子进程”；用户决定 5/6 又禁止默认通过主 Agent、子代理、Bot 或包装工具绕过外调禁令。该路径不是 host 自动转发（必须 default 入站授权 + A 白名单 + 模型配合），但它正是“显式交给主 Agent 再外包”的可达通道，优先级高于纯展示类缺陷。
- 范围小：不改任务引擎、不改 mailbox、不改 Goal/UI；只在安全策略上下文判定与回归测试中收紧。

**复用点**

- `server/security-policy.mjs`：`isNamedProfileContext`、`classifyCommand`、`classifyMcpToolCall`、已知外部 Agent 名单（1521-1533）、wrapper/包 runner 递归（1641-1709）。
- `server/extensions/cortex-security.js:98-112,293-318`（bash/powershell/mcp__ 的 `tool_call` 接入）。
- `CORTEX_HANDOFF_CHILD` 已在 `executeProfileHandoff` 注入（1917-1919），无需新 env。
- 测试：`scripts/test-profile-no-external-agents.mjs`（Mock ACP + `ext-spawn.log` 启动计数）、`scripts/test-dual-profile-handoff.mjs`（A→B→A）、`scripts/test-delegation-constraint.mjs`、`scripts/verify-core.mjs`。
- 参考证据：本轮 D-3/B-4；T003-4 的专项测试骨架。

**建议实现边界（不实施）**

1. 在安全策略的“外部 Agent Shell/MCP”判定中，把 `CORTEX_HANDOFF_CHILD==='1'` 视为受限执行上下文，即使 `CORTEX_PROFILE==='default'`；只收紧外部 Agent CLI/MCP 包装这一类规则，不改变普通命令、普通 MCP、路径/网络规则。**不把 `CORTEX_SUBAGENT=1` 一律纳入**：default 主 Agent 的 Subagent 不在 D001 禁令内，命名 Profile 的 Subagent 已由 named-context 规则覆盖，避免误伤主 Agent 的正常工作。
2. 保持内部 A→B（B 为命名 Profile）与 default 主 Agent 直接 `delegate_agent` 不变；不自动转发、不改 mailbox/Goal 逻辑。
3. 若产品决定允许 handoff default 使用外部 CLI，则改为在交接单上显式授权字段，而不是全局放行；本轮不预设该产品决定。

**验收方式**

- 单元：`classifyCommand` 在 `{profile:'default', handoffChild:true}` 下对 `claude`/`codex`/`gemini`/`npx @anthropic-ai/claude-code`/`sh -c claude` 返回 block（`PROFILE_EXTERNAL_AGENT_SHELL_DENIED`），对 `git/node/python/grep claude/echo gemini` 返回 allow；`classifyMcpToolCall` 对命名的外部 Agent 包装 block，对普通 `mcp__rea__*`/`mcp__github__*` allow。
- 隔离 E2E：命名 Profile A（`dutyEnforcementEnabled:false`、`permissionLevel:'full'`）→ 给 default 写对 A 的入站授权 → `delegate_profile` 到 default，briefing 要求运行 mock `claude`；**外部适配器/进程启动计数必须为 0**，交接返回 blocked/failed 而不是外部输出；同一 A→B（命名 B）闭环仍成功；default 主 Agent 直接 `delegate_agent` 仍成功（mock 计数增至 1）。
- 回归：`node --test scripts/test-profile-no-external-agents.mjs scripts/test-dual-profile-handoff.mjs scripts/test-delegation-constraint.mjs` 全通过；`node scripts/verify-core.mjs` 0 失败；不新增 `~/.cortex` 写入、不启动真实外部 Agent。
- 报告：在 `docs/ai/reports/T003-5-gemini.md` 或新任务报告中记录程序保证与未覆盖（未登记改名脚本、远程 opaque MCP、B=default 之外的模型行为）。

**不选其他缺陷作为唯一任务的原因**

- 运行产物漂移（T003 源码未进 bundle）需要重建 `runtime` 并可能重打包桌面 App；本机 `runtime/node_modules/@rolldown` 只有 `binding-darwin-x64`（当前 arm64），且 T003 报告自述离线未重建、App 重打包涉及完整构建链。它不是一条“最小且可验收”的下一步。
- Handoff `/review`/`/answer` 参与方校验、统一视图 `verdict/approved` 错配、Goal `awaiting_review` UI、Kanban Goal 卡片去留等已列入 7.2/7.3；前两者是明确缺陷但优先级低于 D001 的残余外调通道；后两者需要产品决策。
- 专家团/统一任务契约是产品级建设，不是最小任务。

---

## 9. 核查方法与声明

- **静态可达**不等于运行时已验证；本轮未运行 Core/Vite、未派发任务、未调用模型/外部 Agent、未跑测试。
- 旧报告（T001–T003-4、T004–T008）只作线索；其行号、`spawnPi`、PID、部分结论已过期，正文已标注差异。
- 本轮不修改任何业务代码/配置/真实 Profile/业务数据；仅新增本报告。工作区全部未提交改动保留。
- 审计期间（00:24–01:05）有另一会话并发写入 T003-4 批次；本报告行号以第 1 节所述快照（Core 00:26:31）为准，若继续改动可能漂移。
- 未宣称“全部完成”“全局隔离”“自动进化”；所有隔离均为应用层约束，不是 OS 沙箱。

