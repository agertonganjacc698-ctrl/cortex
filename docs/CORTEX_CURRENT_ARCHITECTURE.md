# Cortex 当前真实架构报告（CORTEX_CURRENT_ARCHITECTURE）

- **审计任务**：T001（全项目架构现状排查，业务代码只读）
- **审计时间**：2026-11-24（Asia/Shanghai）
- **代码基线**：分支 `main`，Git HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（含工作区既有未提交增量改造）
- **状态口径**：所有结论均基于仓库真实源码核验，严格区分「已实现 / 部分实现 / 仅有设计 / 未发现 / 无法验证」。

---

## 1. 当前真实架构总览图

Cortex 当前是一个 **“桌面端 React + Tauri 2 壳层 → 本地 Node.js 单体控制面（`cortex-core.mjs`）→ 子进程执行引擎（Pi RPC + 外部 CLI/ACP）”** 的三层本地 Agent OS 架构：

```mermaid
flowchart TB
  subgraph UI["前端与桌面壳层（React 19 + Vite 6 + Zustand + Tauri 2）"]
    MainUI["Main Agent 对话界面<br/>ChatContainer / FloatingInput / RunPanel / GoalStatusStrip"]
    ProfileUI["Profile 切换与设置<br/>useProfileStore / workspaceProfileIsolation.ts"]
    BotsUI["Bots 私聊与群聊<br/>useBotsStore / useBotDirectChat"]
    KanbanUI["Kanban 看板与监管抽屉<br/>useKanbanStore / KanbanBoardModal"]
    Tauri["Tauri 2 桌面宿主<br/>src-tauri/src/lib.rs · workbench_terminal.rs"]
  end

  subgraph Core["本地控制面（Node.js :8765 — server/cortex-core.mjs ~533KB）"]
    WS["WebSocket /ws<br/>实时对话流与审批交互"]
    HTTP["HTTP REST API<br/>/api/runs · /api/profiles · /api/bots · /api/kanban · /api/mcp · /api/supervision"]
    Compaction["上下文压缩控制器<br/>context-compaction-controller.mjs"]
    RunEngine["Plan / Goal 执行引擎<br/>run-store.mjs · run-executor.mjs · run-verifier.mjs"]
    KanbanEngine["Kanban 调度与协调器<br/>kanban-store.mjs · kanban-dispatcher.mjs · kanban-goal-coordinator.mjs"]
    CollabEngine["房间与分阶段工作流<br/>bot-rooms.mjs · room-staged-workflows.mjs · staged-workflow.mjs · profile-handoff.mjs"]
    Gov["安全 / 护栏 / 记忆 / 学习<br/>security-policy.mjs · tool-guardrails.mjs · memory-store.mjs · memory-autodream.mjs · skill-curator.mjs"]
  end

  subgraph Runtimes["底层执行运行时（均由 Core 通过 child_process.spawn 驱动）"]
    PiRPC["嵌入式 Pi Agent RPC 子进程<br/>runtime/packages/coding-agent/dist/bundle/rpc-entry.js<br/>+ server/extensions/cortex-*.js 扩展插件"]
    ExtAgents["外部 Agent 进程适配器<br/>server/external-agents.mjs · external-agent-protocols.mjs<br/>Claude Code CLI / Codex CLI / ACP(dsh, opencode)"]
  end

  subgraph Storage["本地持久化存储（~/.cortex/）"]
    ProfileFS["物理按 Profile 隔离目录<br/>~/.cortex/profiles/&lt;id&gt;/<br/>agent/ · memories/ · skills/ · state/kanban.db · session-search.db"]
    SharedJSON["全局共享 JSON（字段逻辑隔离）<br/>~/.cortex/runs.json · bots.json · handoffs.json"]
  end

  UI -->|"WS + HTTP (src/lib/cortexEngine.ts)"| Core
  Core --> PiRPC
  Core --> ExtAgents
  Core --> ProfileFS
  Core --> SharedJSON
  PiRPC -->|"tool_call / memory / subagent / kanban 扩展"| Gov
```

---

## 2. 三个底层项目的真实融合关系

> 关键结论：**当前不存在三个并行的通用主循环在互相抢权**；真正的原生单轮执行控制权在 **Pi Agent RPC 子进程**，真正的会话/任务/权限/编排控制权在 **Cortex Node 控制面（`server/cortex-core.mjs`）**。

| 底层项目 | 在 Cortex 中的实际存在形式 | 源码复用/改造证据 | 承担的实际职责 | 真正控制权归属 |
| --- | --- | --- | --- | --- |
| **Pi Agent** | **完整嵌入式 monorepo 源码拷贝 + 轻度定制**（`runtime/`，`@earendil-works/pi-coding-agent` v1.5.2） | `runtime/package.json`（`pi-monorepo`）、`runtime/packages/{agent,ai,coding-agent,mcp,tui,chord,codemode,durable,env,evals,schema,telemetry}`；核心入口 `runtime/packages/coding-agent/dist/bundle/rpc-entry.js` 被 `server/cortex-core.mjs:166` 直接 `spawn`。 | 提供原生 LLM 调用、流式消息、工具调用（`read/write/edit/bash/grep/find/ls`）、会话树、Extension 插件挂载（`server/extensions/cortex-*.js`）。 | **原生工具调用循环的执行引擎**（受 `cortex-core.mjs` 生命周期与扩展钩子约束）。 |
| **Hermes Agent** | **非运行态接入；核心机制被原生重写为 Node `.mjs` 模块**（无 Python 进程） | `server/memory-store.mjs`（`MEMORY.md`/`USER.md` 冻结快照 + 敏感信息扫描）、`server/session-search.mjs`（SQLite FTS5）、`server/tool-guardrails.mjs`（循环/无进展护栏）、`server/security-policy.mjs`（命令/路径分级）、`server/learn.mjs`、`server/background-review.mjs`、`server/skill-curator.mjs`。参考映射文档 `docs/HERMES-REUSE-MAP.md`。 | 记忆管理、会话检索、工具防死循环护栏、危险命令策略、后台反思与技能草案提取。 | 完全由 `cortex-core.mjs` 与 Pi 扩展钩子调用，无独立 Runtime。 |
| **Claude Code** | **双重形态：① 外部 CLI 协议直连；② 核心工程模式在 `server/` 移植实现** | ① 直连：`server/external-agent-protocols.mjs:790`（`claudeCodeConnection`，驱动宿主机 `claude` CLI 并限制 `--tools`、会话续跑与沙箱）；② 模式移植：`server/context-compaction-controller.mjs`（6 层水位压缩、3 次失败断路器、reactive compact）、`server/memory-autodream.mjs`（24h 记忆整合）、`server/turn-loop-guards.mjs`（空响应/预算守卫）、`server/file-checkpoints.mjs`、`server/diff-security-review.mjs`。 | ① 作为外部 Agent/Bot/委派执行者；② 为原生执行面提供上下文压缩、止损、文件检查点、安全 Diff 审查能力。 | 外部连接由 `external-agents.mjs` 管控；移植模式由 `cortex-core.mjs` 直接调度。 |
| *补充发现：DSH Purge / Fujiang 资产包* | **内置规则/技能/提示词预设包** | `dsh-purge/`（根目录）与 `server/purge/`、`server/fujiang/`；由 `cortex-core.mjs:833-984` 的 `ensureBuiltinPurgePrompt` / `ensureBuiltinPurgeSkills` / `ensureBuiltinPurgeCommands` 复制进 `~/.cortex/agent/`。 | 默认系统提示词、内置技能与红队角色预设。 | 静态资产注入，非独立 Runtime（存在目录重复，详见重复性报告）。 |

### 需特别指出的源与产物漂移事实
- `runtime/packages/coding-agent/src/` 下的 TypeScript 源码已包含近期改造（如 `cortex` 压缩引擎），但 `runtime/packages/coding-agent/dist/bundle/rpc-entry.js` 因离线环境缺少 rolldown 原生绑定**尚未重新打包**（已验证于 `docs/ai/STATE.md` 备注与 `runtime/packages/coding-agent/dist/bundle/` 文件时间戳 `Nov 23 23:12`）。该漂移意味着 `server/` 下直接运行的 `.mjs` 逻辑实时生效，而 `runtime/.../src/` 的 TS 改动需在联网/原生构建环境下重打 `rpc-entry.js` 才能同步到桌面端内置引擎。

---

## 3. 真实运行调用链（代码级追踪）

### 链路 A：Main Agent 普通对话与工具执行（原生主链路）

1. **用户输入**：`src/components/chat/FloatingInput.tsx` 组装文本/附件/模式 → `src/lib/cortexEngine.ts` 通过 WebSocket (`ws://127.0.0.1:8765/ws`) 发送 `prompt` 指令（携带 `profile` 与 `sessionId`）。
2. **控制面接管与上下文预检**：`server/cortex-core.mjs` WebSocket 处理器（`WebSocketServer` 第 10908 行）解析目标 `ProfileContext`（`profileRegistry.resolve(...)`），经过 `context-compaction-controller.mjs` 检查 4 档水位、缓存过期微压缩与断路器状态。
3. **原生引擎子进程执行**：`cortex-core.mjs` 通过 `spawn(NODE_BIN, [ENGINE_ENTRY, ...])`（第 11680 行，指向 `rpc-entry.js`）启动或复用绑定该 Profile `agentDir` 的 Pi RPC 子进程，挂载 `server/extensions/` 下全部扩展：
   - `cortex-approval.js`（由 `APPROVAL_EXT_SOURCE` 动态写入，含 Plan 只读硬护栏 + `ask`/`smart`/`full` 审批）
   - `cortex-security.js`（`security-policy.mjs` 命令/路径/跨 Profile 访问拦截）
   - `cortex-guardrails.js`（`tool-guardrails.mjs` 重复调用与连续失败熔断）
   - `cortex-memory.js` / `cortex-session-search.js` / `cortex-subagent.js` / `cortex-kanban.js` / `cortex-workbench-capabilities.js`
4. **模型与工具闭环**：Pi RPC 内部执行 `Context → Model → Tool Call → Tool Result → Next Turn`，每个工具调用均经过 `tool_call` 钩子链校验；支持通过 `turn-loop-guards.mjs` 进行空响应降级与单轮预算硬止损，通过 `file-checkpoints.mjs` 记录文件变更检查点。
5. **事件流回传与后处理**：Pi RPC 输出 JSON 事件流 → `cortex-core.mjs` 过滤/整形并推送到 WS → `cortexEngine.ts` 更新 `useChatStore`；回合结束后触发 `onTurnSettled`（`turn-file-evidence.mjs` 交付证据、`background-review.mjs` 后台记忆反思、24h 机会式 `autoDream`）。

### 链路 B：Plan / Goal 模式执行链

1. **创建与调查**：`FloatingInput.tsx` → `cortexEngine.ts:startRun()` → `POST /api/runs`（`cortex-core.mjs:8021`）→ `createRunRecord`（`server/run-store.mjs`）写入 `~/.cortex/runs.json` → `schedulePlanGeneration` → `generateRunPlan` 通过 `runTaskOnEngine`（挂载临时 `planModeFile` 只读标志）调用 Pi RPC 执行只读项目调查与结构化方案生成。
2. **Plan 模式分支**：进入 `planState: CLARIFYING / REVIEWING`（`status: pending_approval`），用户可在 `RunPanel.tsx` 审阅、编辑（`PATCH /api/runs/:id/plan`，含 `validatePlanDependencies` 循环依赖检查）、澄清/修订（`POST /api/runs/:id/clarify|revise`），仅在显式 `POST /api/runs/:id/approve` 后构造不可变 `planHandoff` 快照、转 `HANDED_OFF` 并交给 `runExecutor.execute(id)`。
3. **Goal 模式分支**：前端默认带 `autoStart: true` + 当前 `permissionMode`；`smart`/`full` 权限下自动绑定规范工作区与 `criteriaHash` 授权直接进入 `running`；`run-executor.mjs` 持单跑互斥锁按优先级推进步骤、支持动态子任务补充、落盘 `lastCheckpoint` 与 `executionLog`；全部步骤完成后进入 `verifying`（`run-verifier.mjs` 确定性文件/命令/JSON 验收）；验收失败时在预算与重复签名守卫内自动创建 `self_correction` 修复任务并重验；全部通过后生成 `completionReport` 结束。

### 链路 C：外部 Agent（ACP / Codex / Claude Code）与 Bot 执行链

1. **外部连接管理**：`server/external-agents.mjs`（`createExternalAgentManager`）统一发现（`detectLocalAgentCommands` / `scanLocalAgentDisks`）并维护 `codex`、`claude-code`、`acp`（`dsh`、`opencode` 等）三类协议传输（`server/external-agent-protocols.mjs`）。
2. **Bot 路由**：`server/bots.mjs`（`createBotStore`）将 Bot 分为 `{ kind: 'profile', profileId }`（走 `runProfileSessionPrompt` → Pi RPC `--session-id`，保持长会话）与 `{ kind: 'external', agentId }`（走 `bot-external-turns.mjs` → `external-agents.mjs`）。
3. **群聊与协作**：`server/bot-rooms.mjs` 解析 `@mention` 并规划回合（`planRound`），先经 `bot-admission-guard.mjs` 做噪声过滤/指纹去重/速率冷却准入检查，再逐一派发到对应 Bot 执行并写回房间消息流。
