# T001 审计报告：Cortex 现状排查与最小改造切入点

- **任务 ID**：T001
- **作者**：Antigravity（Gemini Agent）
- **审计日期**：2026-11-24（Asia/Shanghai）
- **代码基线**：分支 `main`，HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（`21ce966`）
- **工作区状态**：只读审计；启动前仓库已存在 282 项既有未提交改动（86 `M` / 4 `D` / 192 `??`），本轮全部保留未触碰，仅新增 `docs/ai/` 协作文件与本报告。
- **报告性质**：仅陈述基于当前源码与隔离测试得到的事实与差距，不构成对 `Q01–Q08` 的实施定案或权限授予。

---

## 1. 结论摘要

1. **底层执行架构并非“多套重复引擎”，而是“Cortex 自研核心执行内核 + 吸收 Hermes 机制重写 + 外部 CLI/ACP 适配器”**：主对话与后台任务均由 `server/cortex-core.mjs` 通过 JSONL RPC 拉起 Cortex 自研运行时子进程（`runtime/packages/coding-agent/dist/bundle/rpc-entry.js`）；参考 Hermes（MIT）设计的 Profile、Memory、Kanban、Bot Rooms、Session Search、Guardrails、Background Review、`/learn` 等能力均在 `server/*.mjs` 以 Node/ESM 独立实现；外部 Claude Code、Codex 与 ACP v1 代理（`dsh`/`opencode` 等）统一走 `server/external-agents.mjs` + `server/external-agent-protocols.mjs` 子进程适配层。
2. **Profile 与 Bot 的数据模型已经解耦，但前端工作区与 MCP 视图存在作用域漂移**：后端 `Profile` 按 `~/.cortex/profiles/<id>/` 隔离状态/记忆/Skills/会话，`Bot` 独立登记在 `~/.cortex/bots.json`（以不可变 `source` 引用 `profile` 或 `external` 连接，不克隆 Profile）；但前端 `useWorkspaceStore` 将项目列表存在全局 `localStorage`（未按 Profile 隔离），且 `/api/mcp` 仅读取默认 `~/.cortex/agent/mcp.json` 与 `.cortex/mcp.json`，与 Cortex 运行时实际按 Profile 读取 `<profile.agentDir>/mcp.json` 不一致。
3. **多 Agent 协作与任务系统存在“四套并行状态机”与明显业务断点**：仓库内同时存在 **Goal/Plan Run**（`run-store/executor/verifier`）、**Kanban**（`kanban-store/dispatcher/goal-coordinator`）、**Staged Workflow**（`staged-workflow.mjs`，支持跨 Profile 授权与独立 Reviewer，但**节点禁工具**且禁用于私聊/计划模式）、**Room Tasks**（`room-tasks.mjs`）及 **Scheduled Tasks**（`tasks.json`）。对“调研 Profile 遇到专业选品时交接”的典型场景，目前**无专业边界检查点、无带工具执行能力的跨 Profile 交接协议，也无统一请求追踪链**。
4. **“学习闭环”和“持续值守”均停留在半成品/默认关闭状态**：`background-review.mjs` 默认关闭（需 `CORTEX_BACKGROUND_REVIEW=1`）且在 `cortex-core.mjs` 硬编码 `allowSkills: false`；`/learn` 仅有 3 个后端 HTTP 工具路由（`/api/learn/{parse,prompt,validate}`），前端无任何入口；Memory/Skills 写入无版本历史与回退；持续值守依赖本地常驻 `cortex-core.mjs` 进程内的 `setInterval`（定时任务 30s、Kanban 60s），无面向 Bot 的事件源或跨重启/休眠补跑机制。
5. **最先应该做的最小 T002（不抢跑未决架构）**：在 `Q01–Q08` 尚待拍板且当前验证与追踪存在明显缺口（`package.json` 仅注册 2 个测试命令、无 CI、根环境直跑 `test-memory-store.mjs` 因缺 `typebox` 直接报错、无代表性业务验收基准与统一追踪契约）的前提下，**唯一推荐 T002 为「建立统一核心验证入口、最小业务验收清单与跨模块追踪字段契约」**，先立住改动可验证、链路可追踪、验收有标尺的工程底盘，再进入 T003+ 业务改造。

---

## 2. 审计基线与范围

| 项 | 核对结果 |
| --- | --- |
| 目标仓库路径 | `/Users/zy/Desktop/cortex`（`package.json`: `name: "cortex"`, `version: "1.1.46"`） |
| Git 分支 / HEAD | `main` / `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（开始与结束两次核对一致） |
| 既有工作区改动 | 282 项（86 `M` / 4 `D` / 192 `??`），包含前期功能与打包迭代改动；本轮**零修改、零清理** |
| 已读取的项目规则 | 仓库根目录**无** `AGENTS.md`、`GEMINI.md`、`CLAUDE.md`；已读 `runtime/AGENTS.md`（仅适用 `runtime/` 子目录开发规范）与 `.claude/settings.local.json`（仅允许 `git check-ignore`/`git diff`） |
| 既有文档盘点 | `docs/` 下有 11 份历史规划/路线图文档（如 `AGENT-REFORM-MASTER-PLAN.md`、`HERMES-REUSE-MAP.md`、`PLAN-GOAL-RUN.md`），**均未作为现状证据**；无既有 `docs/ai/` 目录，已从交接包初始化 `docs/ai/{START.md,PROJECT.md,STATE.md,tasks/T001.md}` |
| 已读源码范围 | `server/*.mjs` 核心模块、`server/extensions/*.js`、`src/lib/cortexEngine.ts`、`src/store/*.ts`、`src/components/{chat,kanban,sidebar,settings,workspace}/*.tsx`、`runtime/package.json`、`runtime/packages/coding-agent/src/{core/mcp-servers.ts,extensions/mcp/cli.ts}`、`package.json`、`scripts/test-*.mjs`（抽查与运行 11 套） |
| 忽略/未深读范围 | `node_modules/`、`server/node_modules/`、`dist/`、`release/`、`src-tauri/target/`、`runtime/packages/*` 除 MCP 与打包入口外的上游源码、`server/purge/` 红队载荷内部实现、`~/.cortex` 本机真实用户数据与凭据 |
| 无法核实/未触碰项 | 真实外部模型调用、真实外部 ACP/Claude Code/Codex CLI 进程、Tauri 打包后跨休眠恢复表现、本机真实 `~/.cortex` 数据迁移状态 |

---

## 3. 实际调用图

> 仅绘制经当前源码证实的调用连接；断裂或未接入段显式标注。

```mermaid
flowchart LR
  subgraph UI["前端入口 (React + Zustand)"]
    MainUI["主对话 FloatingInput / ChatContainer"]
    ProfUI["ProfileSwitcher (?profile / currentProfileId)"]
    BotUI["BotsPage / BotChat / GroupChat"]
    KbUI["KanbanBoardModal / ScheduledTasksModal"]
  end

  subgraph Core["Cortex Core (server/cortex-core.mjs :8765)"]
    WSMain["WS 主连接 wss.on('connection')"]
    WSExtBot["WS 外部Bot私聊 connectExternalBotChat"]
    RoomOrch["群聊编排 /api/bot-rooms/:id/messages"]
    CapAPI["能力租约 /api/workbench/capabilities"]
    RunEng["Goal/Plan Run Engine (run-store/executor/verifier)"]
    KbDisp["Kanban Dispatcher (60s) + Goal Coordinator (2s)"]
    CronTick["定时任务 setInterval (30s)"]
    Staged["Staged Workflow Ledger (staged-workflow.mjs)"]
    ExtMgr["ExternalAgentManager (external-agents.mjs)"]
  end

  subgraph Exec["实际执行进程"]
    CoreRPC["Cortex 自研执行内核 RPC 子进程\nrpc-entry.js + extensions/*.js"]
    CoreSub["Cortex Subagent 子进程\ncortex-subagent.js (同Profile, 深度<=2)"]
    ExtProc["外部子进程\nACP v1 / claude CLI / codex CLI"]
  end

  MainUI -->|"WS prompt + workspacePath + projectKind"| WSMain
  ProfUI -.->|"切换 profileId"| WSMain
  WSMain -->|"spawn(NODE_BIN, rpc-entry.js)\nCORTEX_WORKSPACE / agentDir"| CoreRPC
  CoreRPC -->|"subagent 工具"| CoreSub
  CoreRPC -->|"HTTP + 租约 Token"| CapAPI
  CapAPI -->|"delegate_agent"| ExtMgr
  CapAPI -->|"run_staged_workflow\n(禁工具节点, 需 workflow-access.json)"| Staged
  Staged -->|"runNode (noTools)"| CoreRPC

  BotUI -->|"WS ?bot=<id> (source=profile)"| WSMain
  BotUI -->|"WS ?bot=<id> (source=external)"| WSExtBot
  WSExtBot -->|"只读私聊 runExternalBotTurn"| ExtMgr
  WSExtBot -->|"projectTask=true -> capabilities.delegate"| ExtMgr

  BotUI -->|"HTTP 群消息"| RoomOrch
  RoomOrch -->|"source=profile: runProfileSessionPrompt"| CoreRPC
  RoomOrch -->|"source=external (readOnly=true)"| ExtMgr
  RoomOrch -->|"CORTEX_TASK -> 人工确认 -> room-tasks"| CapAPI
  RoomOrch -->|"阶段协作草案 -> Token确认"| Staged

  KbUI -->|"HTTP /api/kanban"| KbDisp
  KbDisp -->|"普通卡片 runTaskOnEngine"| CoreRPC
  KbDisp -->|"goal_mode 卡片"| RunEng
  MainUI -->|"/目标 /计划 -> /api/runs"| RunEng
  RunEng -->|"runTaskOnEngine"| CoreRPC
  CronTick -->|"tasks.json -> runTaskOnEngine"| CoreRPC

  ExtMgr -->|"ACP JSON-RPC / stream-json / codex JSONL"| ExtProc
```

**已证实的断点/限制标注**：
- `Staged Workflow` 节点强制无工具（`staged-workflow.mjs:25`、`cortex-workbench-capabilities.js:151`），不能执行文件修改/命令/外部调用。
- `/api/learn/*`（`cortex-core.mjs:5404-5435`）无前端入口连接。
- `background-review.mjs` 在 `cortex-core.mjs:1303-1304` 默认关闭（`enabled: false`, `allowSkills: false`）。
- 根目录 `data.db`（含 `plugin/seting/shell/shellEnv/shellGroup` 表）在当前 `server/`、`src/`、`scripts/` 中**未发现任何代码引用**，属历史遗留文件。

---

## 4. 实体、归属、存储与权限关系表

| 实体 | ID 与核心字段 | 存储位置 | 作用域 / 隔离键 | 读写入口 | 关键边界与证据状态 |
| --- | --- | --- | --- | --- | --- |
| **Profile** | `id`（`^[a-z0-9][a-z0-9._-]{0,63}$`），`default` 不可删；含 `agentDir`/`memoryDir`/`skillsDir`/`stateDir`/`sessionDir` | `default`: `~/.cortex/`；命名 Profile: `~/.cortex/profiles/<id>/` | 按 Profile 根目录隔离；单写锁 `agent/engine.lock`；写操作禁符号链接逃逸 | `server/profiles.mjs`, `server/profile-scope.mjs` (`resolveRequestProfile`, `writeScopedFile`) | **已验证存在（运行验证 169 项含 `test-profiles.mjs`）**。但非 OS 沙箱（`profiles.mjs:10`）；命名 Profile 缺自有 `auth.json` 时会回退读取 `default` 的 `auth.json`（`cortex-core.mjs:161-165`） |
| **Bot** | `id`, `title`, `description`, `rolePrompt`, `avatar`, `model`, `workspacePath`, `archived`, 不可变 `source: {kind:'profile',profileId} \| {kind:'external',agentId}`, 不可变 `storageProfileId` | `~/.cortex/bots.json`（权威源）；兼容读 `<profileHome>/bot.json` | 全局 Bot 注册表；私聊会话固定为 `bot-<botId>`，存放在 `storageProfileId` 下 | `server/bots.mjs` (`createBotStore`, `canonicalChat`) | **已验证存在（运行验证 `test-bots.mjs`）**。Bot **不是** Profile、不复制 Profile 数据，仅引用 `source`；`profile` 型 Bot 运行时直接读写源 Profile 的记忆与模型 |
| **Bot Room（群聊）** | `id`, `name`, `members` (2–6), `leaderId`, `workspacePath`, `messages[]` (上限 5000) | `<owner.stateDir>/bot-rooms.json` + `.bot-rooms.lock` | 归属创建者 `owner` Profile；群消息含凭据扫描 | `server/bot-rooms.mjs`, `server/cortex-core.mjs:5755-5865` | **已验证存在（运行验证 `test-bots.mjs`）**。支持 `@mention`、最多 3–20 轮讨论、Leader 提议 `CORTEX_TASK` |
| **External Agent 连接** | `id`, `name`, `transport` (`acp`/`codex`/`claude-code`), `command`, `args`, 可选 `projects[]` | `~/.cortex/external-agents.json` (0600)；Profile 授权在 `<profile.stateDir>/external-agent-access.json` | 连接定义全局；调用权限按 Profile 白名单 + 连接级 `projects` 目录白名单双重门禁 | `server/external-agents.mjs`, `server/external-agent-protocols.mjs`, `server/profile-capabilities.mjs` | **已验证存在（运行验证 `test-external-agent-connections.mjs`, `test-local-agent-protocols.mjs`）**。`externalAgentEnv()` 剥离全部 `CORTEX_*` 与 API Key；Claude 写任务套 macOS `sandbox-exec` |
| **UI Thread / Session** | `sessionId`, `projectId?`, `messages[]`, `goal?`, `planMode?` | 前端 Zustand + 后端 `<profile.stateDir>/conversations.json`（及引擎 `<sessionDir>/*.jsonl`） | 按 Profile 隔离会话；按 `projectId` 区分 `code`（共享项目目录）与 `work`（隔离 `~/.cortex/work/<sessionId>/`） | `src/store/useChatStore.ts`, `server/cortex-core.mjs:4509-4515, 10050-10075` | **已验证存在（静态）**。UI Thread 与运行期 Engine Session 通过 `session-map.json` 映射（键含 `sessionId::windowId::cwd::projectId`），并非同一文件，但一个 UI Thread 同一时刻可关联多个 Run/Subagent |
| **Workspace / Project 列表** | `ProjectItem { id, name, folderPath, folderKind }` | 前端 `localStorage` 键 `cortex-workspace-clean-v4` | **全局共享，未按 Profile 隔离** | `src/store/useWorkspaceStore.ts:93` | **已验证存在（静态）**。切换 Profile 后左侧「项目」列表不切换，易导致跨 Profile 误操作同一代码目录 |
| **Goal / Plan Run** | `id`, `kind` (`goal`/`plan`), `status`, `goal`, `contract`, `subgoals[]`, `plan` (`version`), `approvedPlanVersion`, `tasks[]`, `verification`, `sourceMessageId` | `<profile.stateDir>/runs/` | Profile + `sessionId` + `workspacePath` | `server/run-store.mjs`, `server/run-executor.mjs`, `server/run-verifier.mjs` | **已验证存在（运行验证 `test-run-engine.mjs`）**。具备预算、重试、反思、人工/命令/文件验收与防过期批准（409） |
| **Kanban 卡片** | `id`, `status` (8 列), `assignee`, `workspace_kind` (`scratch`/`dir`/`worktree`), `claim_lock`, `goal_mode`, `goal_run_id`, `attempts` | `<profile.stateDir>/kanban.db` (SQLite, schema v3) | 按看板所属 Profile 隔离；可跨 Profile 指派 `assignee` | `server/kanban-store.mjs`, `server/kanban-dispatcher.mjs`, `server/kanban-goal-coordinator.mjs` | **已验证存在（运行验证 `test-kanban-goal.mjs`）**。SQLite CAS 认领、依赖门控、Worktree 绑定、失败熔断（2 次） |
| **Staged Workflow** | `workflowId`, `stages[]`, `tasks[]` (`workerProfileId`, `reviewerProfileId`, `inputs`, `output`, `criteria`), `artifacts` (`key@version`) | `<owner.stateDir>/staged-workflows/`；授权在 `<receiver.stateDir>/workflow-access.json` | 归属调用方 Profile + `sessionId` + `cwd`；跨 Profile 需接收方显式双向身份哈希授权 | `server/staged-workflow.mjs`, `server/profile-capabilities.mjs`, `server/room-staged-workflows.mjs` | **已验证存在（运行验证 `test-staged-workflow.mjs`, `test-workflow-access.mjs`, `test-room-staged-workflows.mjs`）**。节点**无工具** |
| **Room Task** | `id`, `kind` (`delegate`/`image`), `botId`, `cwd`, `status` (`pending`/`running`/`review`/`returned`/`failed`/`cancelled`), `attempt`, `changedFiles[]` | `<owner.stateDir>/bot-room-tasks/<roomId>.json` | 归属群 owner Profile + `roomId`；同目录互斥 | `server/room-tasks.mjs` | **已验证存在（静态 + `test-room-staged-workflows.mjs` 路由验证）** |
| **Subagent** | `id`, `role` (`worker`/`scout`/`planner`/`reviewer`/`security`/`orchestrator`), `status`, `depth` (<=2), `worktree` | `<profile.stateDir>/subagents/<sessionHash>.json` | 单 Profile、按父 `sessionId` 隔离；子进程禁 `subagent`/`memory`/`clarify` | `server/extensions/cortex-subagent.js`, `server/subagent-store.mjs` | **已验证存在（静态）**。仅限当前 Profile 内部派生，不可切 Profile |
| **Memory & Session Search** | `MEMORY.md` (2200 字), `USER.md` (1375 字), `PROJECT.md`, FTS5 索引 | `<profile.memoryDir>/`, `<profile.stateDir>/session-search.db` | Profile 级隔离；防注入/防凭据扫描；支持 `§` 分条与原子写锁 | `server/memory-store.mjs`, `server/extensions/cortex-memory.js`, `server/session-search.mjs` | **已验证存在（静态；`test-memory-store.mjs` 因根环境缺 `typebox` 未跑通）**。无版本历史/回退 |
| **Skills & MCP** | `SKILL.md` (user/project/builtin); `mcp.json` | `<profile.skillsDir>/`, `<profile.agentDir>/mcp.json` vs `CORTEX_AGENT_DIR/mcp.json` | Skills 按 Profile 隔离；**MCP 展示接口未按 Profile 隔离** | `server/cortex-core.mjs:2189-2220`, `runtime/packages/coding-agent/src/extensions/mcp/cli.ts:43` | **部分实现 / 配置冲突（静态）** |

---

## 5. 用户目标与代码现状差距表（R01–R10）

| ID | 用户目标 | 现状状态 | 当前代码事实与缺口 | 关联待定项 |
| --- | --- | --- | --- | --- |
| **R01** | 主 Agent 是完整的通用 Agent | **已验证存在（静态）** | `default` Profile 通过 Cortex 执行内核 RPC 拥有完整读写、命令、浏览器、生图、记忆、子 Agent 与外调工具，可独立规划与执行 | Q03 |
| **R02** | 主 Agent 能协调专业协作 | **部分实现（运行验证+静态）** | 已有 4 种机制：单 Profile `subagent`、跨 Profile 无工具 `run_staged_workflow`、外调 `delegate_agent`、后台 `kanban`；但**无统一编排入口**，且跨 Profile 无法带工具执行 | Q03, Q04 |
| **R03** | Profile 是专业 Agent | **部分实现（运行验证+静态）** | 可直接切换 Profile 工作，拥有独立 `SYSTEM.md`/模型/Skills/Memory/Sessions；但**无结构化“专业能力边界”模型**，前端项目列表也未隔离 | Q06 |
| **R04** | Profile 有独立环境与记忆 | **部分实现（运行验证+静态）** | 后端 `memoryDir`/`skillsDir`/`stateDir`/`sessionDir` 已按目录逻辑隔离；但非 OS 沙箱、默认共享 `default` 的 `auth.json`、`useWorkspaceStore` 全局共用、`/api/mcp` 读错作用域 | Q02, Q06 |
| **R05** | Profile 不能代替其他专业越权工作 | **未发现强制机制（静态）** | 搜索 `server/profiles.mjs`、`server/cortex-core.mjs`、`server/extensions/` 未发现“专业职责边界”元数据或工具/任务越界拦截器；`SYSTEM.md` 提示词软约束不可等同于权限检查 | Q06 |
| **R06** | 跨专业工作需要连续衔接（如调研→选品） | **部分实现，主路径断裂（静态）** | 仅 `staged-workflow.mjs` 支持受控 `key@version` 跨 Profile 传递，但其节点**无工具**且在私聊禁用；普通对话里不存在“调研 Profile 移交选品 Profile 并保留原对话连续性”的机制 | Q04, Q06 |
| **R07** | Bot 有独立联系身份与持续职责 | **部分实现（运行验证+静态）** | 独立身份（`bots.json`）、永久私聊（`bot-<id>`）、群聊（`bot-rooms.mjs`）已实现；但**缺少面向 Bot 的事件触发/定时自主值守、休眠恢复与主动发起协作** | Q01, Q08 |
| **R08** | 外部 ACP Agent 可作为 Bot | **已验证存在（运行验证）** | `bot.source.kind === 'external'` 已打通 ACP v1 / Claude Code / Codex，支持只读私聊、项目任务委派（`projectTask: true`）与群聊讨论 | Q01, Q03 |
| **R09** | 支持持久任务、looping 和学习 | **部分实现（运行验证+静态）** | Goal Run 与 Kanban 已有持久状态、预算、重试、反思、人工/自动验收；但**四套任务系统割裂**，且学习闭环（`background-review` 默认关、`allowSkills: false`、`/learn` 无 UI、无 Skill 生效验证/回退）尚未闭合 | Q05, Q07 |
| **R10** | 改造由多个开发 Agent 接力 | **本轮新建基础（静态）** | 原仓库无根 `AGENTS.md`/`GEMINI.md`/`CLAUDE.md` 与任务状态机制；本轮已按交接包落地 `docs/ai/`，后续可按需接入根入口引用 | — |

---

## 6. 发现清单（六组排查 + 补充 Agent 系统建设视角）

### 6.1 入口与真实执行链（Group A）及三大体系接入核实

- **F-A01（已验证存在 · 静态）原生主 Agent 与 Profile 完整调用链**：
  - 入口：`FloatingInput.tsx` → `src/lib/cortexEngine.ts:1479-1635`（携带 `sessionId`、`workspacePath`、`projectId`、`projectKind`、`profileId`、`approvalMode`）→ WS `ws://127.0.0.1:8765` → `server/cortex-core.mjs:9850-10340`。
  - 执行器：`spawn(NODE_BIN, [ENGINE_ENTRY, ...])`，其中 `ENGINE_ENTRY = runtime/packages/coding-agent/dist/bundle/rpc-entry.js`（Cortex 自研运行时 RPC 入口）。通过每 Profile 的 `agentDir`、环境变量（`CORTEX_MEMORY_DIR`、`CORTEX_WORKSPACE`、`CORTEX_CAPABILITY_TOKEN`）和 `--extension` 加载 `server/extensions/cortex-*.js` 工具扩展。
  - 结果回传：解析子进程 stdout JSONL → 经 `output-gate.mjs` 缓冲门禁与 `turn-file-evidence.mjs` 文件证据追踪 → WS 事件流 → `useChatStore` → `ChatContainer.tsx`。
- **F-A02（已验证存在 · 静态+运行验证）Bot 私聊与群聊调用链**：
  - **Profile 型 Bot 私聊**：`BotChat.tsx` → WS `/?bot=<botId>` → `cortex-core.mjs:9855-9870` 校验 `botStore.getBot(routeBotId)`，取得 `canonicalChat` (`bot-<botId>`)，复用同一 Cortex 执行内核主流程（但强制 `directChat` 独占槽位 `live-turn-queue.mjs`、强制 `approvalMode = 'ask'`、禁用 `run_staged_workflow`）。
  - **External 型 Bot 私聊**：`cortex-core.mjs:9780-9848`（`connectExternalBotChat`）→ 默认只读调用 `createExternalBotTurns` (`bot-external-turns.mjs:4-50`) → `externalAgents.start/followup/result`；当 `projectTask === true` 且绑定目录匹配时，转调 `capabilities.delegate`。
  - **Bot 群聊**：`GroupChat.tsx` → `POST /api/bot-rooms/:id/messages` → `cortex-core.mjs:5755-5865` → `bot-rooms.mjs:planRound()` 串行轮询发言者：`external` 成员在只读 scratch 目录走 `runExternalBotTurn`，`profile` 成员走无状态 `runProfileSessionPrompt`（60s 超时）。Leader 可输出 `CORTEX_TASK {...}` 提议任务，需用户在 UI 确认后由 `room-tasks.mjs` 派发。
- **F-A03（已验证存在 · 静态）Cortex 运行时与外部开源参考的实际关系**：
  - **Cortex 自研运行时**：代码位于 `runtime/` 与 `server/`，编译产出 `rpc-entry.js` 以本地 JSONL RPC 驱动，内置 `runtime/packages/coding-agent/src/core/context-engine/cortex-compressor.ts`（1,647 行）等自研上下文与工具扩展；但当前 `DEFAULT_COMPACTION_ENGINE` 仍为 `"legacy"`（`settings-manager.ts:60`），`pruneToolResults()` 在 `agent-session.ts` 尚无调用方，且压缩断路器状态仅存内存（`guardStatePersisted: false`）。
  - **Hermes Agent 参考机制**：无 Python 进程或依赖，其 MIT 协议的 Profile、Memory、Kanban、Bot Rooms、Session Search、Guardrails、Background Review、`/learn` 契约已在 `server/*.mjs` 用 Node/ESM 重写落地。
  - **Claude Code / Codex / ACP**：外部 CLI 子进程接入（`server/external-agent-protocols.mjs:123-128` 预设 `codex`、`claude-code`、`dsh`、`opencode` 及自定义 ACP v1）；仓库未直接拷贝 Claude Code 源码，仅在 `docs/AGENT-RUNTIME-COMPARISON.md` 做机制对照与洁净室设计参考。

### 6.2 实体、归属、存储缺陷与待定依据（Group B · Q01/Q02）

- **F-B01（运行/边界缺陷 · 静态验证）前端 `useWorkspaceStore` 未按 Profile 隔离**：
  - 位置：`src/store/useWorkspaceStore.ts:93`（持久化键固定为 `cortex-workspace-clean-v4`）。
  - 影响：用户切换到专业 Profile（如「调研」）后，左侧项目栏仍显示全部 Profile 的项目文件夹；与后端 Profile 独立工作区目标（R04）冲突。
- **F-B02（配置冲突 · 静态验证）MCP 配置视图与运行时读取路径不一致**：
  - 位置：`server/cortex-core.mjs:2189-2220`（`readMcpServers()` 硬编码读取 `CORTEX_AGENT_DIR/mcp.json` 和 `WORKSPACE_DIR/.cortex/mcp.json`，忽略请求 `?profile=`）；而实际执行 MCP 的运行时扩展（`runtime/packages/coding-agent/src/extensions/mcp/cli.ts:43`）按 Profile 读取 `<agentDir>/mcp.json` 及项目级配置。
  - 影响：命名 Profile 在设置页看到的 MCP 列表与运行时实际生效的 MCP 服务可能完全不同。
- **F-B03（待定依据 · Q01/Q02）Bot 与 Profile 绑定与记忆共享现状**：
  - 位置：`server/bots.mjs:454-525`、`server/cortex-core.mjs:5804-5809`。
  - 事实：一个 Profile 可支撑多个不同 Bot（已由 `test-bots.mjs` 运行验证）；`profile` 型 Bot 在私聊与群聊中直接以 `bot.source.profileId` 运行，**共享源 Profile 的 `MEMORY.md`/`USER.md` 与 Skills**，仅把私聊消息记录存在 `storageProfileId` 的 `bot-<botId>` 会话中；`external` 型 Bot **不读写任何 Cortex MemoryStore**。
  - 待用户决策：是否允许多个 Bot 共写同一源 Profile 记忆，还是需要 Bot 独立记忆层或只读快照。
- **F-B04（遗留冗余 · 静态验证）仓库根目录存在未被引用的 `data.db`**：
  - 位置：`/Users/zy/Desktop/cortex/data.db`（SQLite 表：`plugin`, `seting`, `shell`, `shellEnv`, `shellGroup`）。
  - 搜索范围：`server/`、`src/`、`scripts/`、`docs/` 全文 grep `data.db`，未发现业务引用。

### 6.3 外调：ACP、CLI、MCP（Group C · Q03）

- **F-C01（已验证存在 · 运行验证）ACP / Claude Code / Codex 外调复用同一安全适配层且作用域分离**：
  - 位置：`server/external-agents.mjs:600-669`、`server/external-agent-protocols.mjs:250-330`、`server/bot-external-turns.mjs:4-50`。
  - 事实：
    - **协议差异**：通用 ACP 走 JSON-RPC v1（`initialize` → `session/new` → `session/prompt` → `session/cancel`），写任务强制要求 `projects` 许可；Claude Code CLI 走 `--print --output-format stream-json --strict-mcp-config --mcp-config '{"mcpServers":{}}'`，禁用 hooks/MCP，且在非只读模式套 macOS `sandbox-exec` 限制只写目标目录且禁写 `.git`；Codex CLI 走 JSONL 线程协议且拒绝自动批准请求。
    - **双模式对比**：外部 Agent 作 **Bot**（私聊/群聊）默认 `readOnly: true`（群聊运行在隔离 scratch 目录），仅私聊勾选 `projectTask` 时切入 `capabilities.delegate`；主 Agent/Profile 通过 `delegate_agent` 工具外包时需 Profile 在 `external-agent-access.json` 显式授权且受连接 `projects` 根目录白名单约束。
    - **串话风险**：会话键包含 `[profileId, sessionId, cwd, agentId]`，且 `externalAgentEnv()` 剥离全部 Cortex 密钥；静态阅读与 45 项协议测试未发现跨会话串话缺陷。
- **F-C02（待定依据 · Q03）主 Agent 直接外调入口评估**：
  - 位置：`server/extensions/cortex-workbench-capabilities.js:205-223`（`list_external_agents`、`delegate_agent`），右侧工作台 `ExternalAgentsPanel.tsx`。
  - 事实：当前委派外部 Agent 已受 Profile 级白名单（`external-agent-access.json`）与单轮配额（`limits`）保护，且被 Bot 私聊 `projectTask` 与群任务 `room-tasks` 复用。若彻底删除主 Agent 外调会破坏现有工作台与用户外包流程；最小控制面可仅通过 Profile 授权开关隐藏，无需拆除底层 `external-agents.mjs`。

### 6.4 专业边界与多 Agent 协作（Group D · Q04/Q06）

- **F-D01（目标缺口 · 静态验证）追踪用例「调研 Profile → 专业选品」的完整断点**：
  1. **越界识别**：当前 Profile 仅有 `SYSTEM.md` 自由文本，**无**结构化专业领域/工具白名单定义，无法由系统检测“选品超出调研 Profile 边界”。
  2. **委派与交接**：在调研 Profile 的对话中：
     - `subagent` 工具（`cortex-subagent.js`）只能在**调研 Profile 自身**内派生子进程，不能切换到选品 Profile 的记忆与 Skills；
     - `delegate_agent` 只能调外部 CLI/ACP，不能调本地选品 Profile；
     - `run_staged_workflow` 虽支持指定 `workerProfileId: 'product-selection'`（需选品 Profile 在 `workflow-access.json` 预先反向授权），但：(a) 节点**禁工具**（不能查库、不能读文件、不能调脚本/MCP）；(b) 在 `directChat` 与 `planning` 模式被 `workbench-capabilities.mjs:127-128` 直接拒绝；(c) 需用户显式要求“阶段协作”并提交完整 JSON 计划，不能自动触发轻量专业交接。
  3. **原对话延续与责任归属**：尚无“把当前对话的受控材料包（摘要+产物引用）移交目标 Profile 执行、结果回传原对话并由原发起者/主 Agent 验收”的协议。
- **F-D02（重复职责 · 静态验证）群聊任务（`room-tasks.mjs`）与阶段协作（`room-staged-workflows.mjs`）在群内并存**：
  - 路径 1：`server/room-tasks.mjs`（支持真实 `delegate`/`image` 工具执行与人工 `review`/`returned`，但不支持多阶段依赖与独立 Reviewer 节点）。
  - 路径 2：`server/room-staged-workflows.mjs` + `server/staged-workflow.mjs`（支持多阶段屏障、跨 Profile 授权与严格 Reviewer，但节点不能调任何工具）。
  - 影响：用户在同一群聊里需要区分两种协作机制，且“既要跨 Profile 分阶段验收、又要真实工具产出文件”的场景目前两者都覆盖不了。

### 6.5 任务生命周期、Looping 与对象映射评估（Group E · Q05/Q08）

- **F-E01（架构现状与映射评估 · 运行验证+静态）现有机制对 `Ticket → Assignment → Executor → Report → Review` 的映射**：

| 目标职责 | 最接近的现有机制 | 已具备能力 | 明确缺口（避免另起炉灶） |
| --- | --- | --- | --- |
| **Ticket** | `run-store.mjs` (`Run.goal` + `contract` + `successCriteria` + `subgoals`) 与 `kanban-store.mjs` (`tasks` 表) | 持久目标、验收契约、依赖门控、状态机、单写锁 | 两套存储并存（`runs/` JSON vs `kanban.db` SQLite），仅在 `kanban.goal_mode=1` 时通过 `goal_run_id` 弱绑定 |
| **Assignment** | `kanban-store.mjs` (`claim_lock` + `attempts` + `assignee` + `worktree`) 与 `staged-workflow.mjs` (`workerProfileId`/`reviewerProfileId`) | CAS 互斥认领、尝试次数记录、失败计数、跨 Profile 指向 | Goal Run 内部 `tasks[]` 无跨 Profile 分派字段；`subagent` / `room-tasks` 各用独立 JSON，尝试历史不互通 |
| **Executor** | `runTaskOnEngine`（Cortex 执行内核 RPC）+ `external-agents.mjs`（ACP/CLI） | 统一支持本地自研引擎与外部 CLI/ACP、超时与取消信号 | `staged-workflow` 使用独立无工具 `runNode`，与带工具执行器割裂 |
| **Report** | `turn-file-evidence.mjs`（交互轮次文件证据）+ `run-executor.mjs` (`task.output`/`reflections`/`stopReason`) + `staged-workflow.mjs` (`key@version` 产物) | 均有结构化输出与防凭据过滤 | 三套报告格式不统一，交互轮次报告与后台 Run/Kanban 报告彼此无引用关系 |
| **Review** | `run-verifier.mjs`（`file_exists`/`command`/`json_field`/`manual`/`subgoal`）+ `staged-workflow.mjs`（独立 Reviewer 非空证据校验）+ `kanban-goal-coordinator.mjs`（禁未验收标 `done`） | **已具备真实的独立验收机制**（区别于执行者自报成功） | 普通 Kanban 卡片（非 `goal_mode`）与 `room-tasks` 仅靠人工点选或进程退出码流转，未复用 `run-verifier.mjs` |

- **F-E02（竞态与 Looping 核查 · 运行验证+静态）**：
  - 单 Agent 工具循环：`tool-guardrails.mjs` 已有重复调用预警（3 次）/阻断（5 次）、同工具失败熔断（8 次）与周期循环检测（最长周期 4）。
  - Goal Run 预算与恢复：`run-store.mjs:13-19`（`maxModelCalls: 40`, `maxRetries: 2`, `maxConsecutiveFailures: 3`, `maxWallClockMs: 45m`, `maxNoProgressMs: 15m`），重启后 `recoverInterruptedRuns` 标记 `needsRecheck` 防重复副作用；批准带 `planVersion` 409 防过期覆盖。
  - Staged Workflow：已由 `test-staged-workflow.mjs` 运行验证防晚到结果覆盖（取消/删除/孤儿重启均不可再发布）与去重幂等。
  - **潜在缺口（待验证）**：`Scheduled Tasks`（`cortex-core.mjs:3914` 30s `setInterval`）与 `Kanban Dispatcher`（60s 轮询）仅在 `cortex-core.mjs` 进程存活期间触发；**未发现**系统休眠/关机后错过周期的补偿队列策略，也**未发现**针对 Bot 的外部事件总线/Webhook 触发器（Q08）。

### 6.6 记忆、学习与开发协作（Group F · Q07）

- **F-F01（部分实现 / 默认关闭 · 运行验证+静态）学习闭环实际机制**：
  - `MemoryStore`（`server/memory-store.mjs`）：保存 `MEMORY.md`（2200 字）与 `USER.md`（1375 字），具备原子写锁、字符硬上限与 5 类安全扫描（prompt 注入、凭据外泄、SSH 后门、不可见字符、Token）。**但无历史版本与回退机制**；`cortex-memory.js:9` 的破坏性写入审批暂存（`CORTEX_MEMORY_APPROVAL=1`）默认关闭且前端无审批界面。
  - `Background Review`（`server/background-review.mjs`）：已在 `cortex-core.mjs:10989` 接入每轮结束钩子，**但默认关闭**（`CORTEX_BACKGROUND_REVIEW === '1'` 才开启），且 `cortex-core.mjs:1304` 硬编码 `allowSkills: false`。即使开启，也仅直接修改 `MEMORY.md`/`USER.md`，不写入 Skill 库。
  - `/learn`（`server/learn.mjs`）：仅提供纯函数提示词构造、请求解析与 Skill 草案格式/安全校验，暴露在 `/api/learn/{parse,prompt,validate}`（`cortex-core.mjs:5404-5435`）；**前端无 `/learn` 命令或 UI，且无“候选 Skill → 验证 → 发布 → 版本回退”的闭环存储**。
- **F-F02（开发协作入口盘点）**：
  - 原仓库根目录无 `AGENTS.md`/`GEMINI.md`/`CLAUDE.md`；`runtime/AGENTS.md` 仅约束 `runtime/` 子目录源码；`docs/` 均为历史架构方案而非活任务状态。
  - 本轮已在 `docs/ai/` 建立统一开发协作机制（`START.md`, `PROJECT.md`, `STATE.md`, `tasks/T001.md`, `reports/T001-gemini.md`），与产品运行记忆（`~/.cortex/**/MEMORY.md`）严格分离。

### 6.7 补充审计视角（Agent 系统建设流程三项检查）

1. **代表性业务用例与明确验收标准**：
   - **现状（部分实现 · 静态+运行验证）**：`scripts/` 目录下存在 **58 个 `test-*.mjs`** 单元/契约测试与 2 个 E2E 脚本（`e2e-cortex.mjs`、`e2e-run-engine.mjs`），对底层存储、协议、门禁、UI 渲染覆盖扎实。
   - **缺口（未发现 · 搜索范围：`scripts/`、`docs/`、`package.json`）**：未发现面向核心产品目标（R01–R09）的**代表性业务场景评测集与端到端通过标准**（例如“主 Agent 独立完成任务 vs 委派专家”、“调研 Profile 越界识别并移交选品 Profile”、“外部 ACP Bot 私聊/群聊”、“多轮返工与验收闭环”的固定业务用例及评分/通过门槛）。`runtime/package.json` 中的 `eval` 仅面向底层 coding-agent，不覆盖 Cortex 业务编排。
2. **请求 → 任务 → 执行 → 报告 → 验收的完整追踪关系**：
   - **现状（部分实现 · 静态）**：
     - 已有局部串联：普通对话 → Goal Run 有 `sourceMessageId`（`run-store.mjs:30-36`）；Kanban 目标卡 ↔ Run 有 `goal_run_id`（`kanban-goal-coordinator.mjs`）；Kanban Worker 子进程环境变量有 `CORTEX_KANBAN_TASK` / `CORTEX_KANBAN_RUN_ID`（`cortex-core.mjs:2762-2764`）；单轮聊天交付物绑定 `(runId, assistantMessageId)`（`turn-file-evidence.mjs`）。
   - **断裂点**：用户一条请求触发 `subagent`、`delegate_agent`、`run_staged_workflow`、`room-tasks` 或 `scheduled_tasks` 时，**缺少贯穿全链路的统一 `traceId` / `originRequestId`（`profileId + sessionId + messageId`）与上游-下游外键引用**，无法从一份报告或验收记录反查原始请求、各次尝试及关联子任务。
3. **改动验证、版本记录与回退机制**：
   - **现状（部分实现 · 运行验证+静态）**：
     - **验证入口断裂**：`package.json` 仅配置 `test:runs` 与 `test:e2e-runs`，无统一全量/核心验证脚本，且仓库**无 `.github/` CI 配置**（已核实 `NO_GITHUB_DIR`）。实际运行发现：`node --test scripts/test-memory-store.mjs` 在仓库根目录直接报错 `ERR_MODULE_NOT_FOUND: Cannot find package 'typebox' imported from server/extensions/cortex-memory.js`（因扩展依赖位于 `runtime/node_modules`，未对根测试暴露）。
     - **版本记录与回退**：Goal Run 计划有 `plan.version` + `approvedPlanVersion` 防过期批准；Staged Workflow 产物有不可变 `key@version`；交互对话支持 `rewindBeforeLastUser`；并行代码任务支持 Git Worktree 隔离。**但 Memory、Skills、Bot 配置与 Profile 配置均无版本号或回退快照机制**（仅原子覆盖写）。

### 6.8 三大开源参考项目（Hermes / `puppy-bai/claude-code` / `dsh-superagent-prototype`）深度对照与借鉴清单

- **`deepseek-ai/dsh-superagent-prototype`（MIT，Super-agent 原型）**：
  - **核心可借鉴**：(1) **Ticket 单一事实源 + 阶段状态机 + `latestReport` 结构化交付**（与 R09 高度契合）；(2) **确定性代码前置过滤噪声 + 显式准入规则（`prompts/admission.md`）**，减少昂贵模型空转；(3) **Worker 隔离上下文不直接打扰人类**，仅向协调者回传结构化报告；(4) **Supervision 集中监管面板**（把所有需人工拍板项收口在一处）；(5) **`tests/model-surface.spec.ts` 提示词/技能与代码接口防漂移测试**。
  - **与 Cortex 差异**：DSH 原型的 Router 偏向纯调度；Cortex（R01）要求主 Agent 既能独立干活、又能按需进入协调者角色，因此应吸收其 Ticket/Report/准入/防漂移机制，而非削弱主 Agent 执行能力。
- **`NousResearch/hermes-agent`（MIT）**：
  - **核心可借鉴（Cortex 仍未闭合项）**：(1) 接通 `CortexCompressor` 默认灰度 + `pruneToolResults()` 调用 + 压缩断路器持久化；(2) **`curator` 定期技能/记忆评审与可恢复备份归档**（`curator_backup.py`）；(3) **压缩回放门禁评测集（`replay_gates`）**；(4) **改动后 LSP 增量语义诊断**。
- **`puppy-bai/claude-code`（二开优化开源项目）**：
  - **核心可借鉴（Cortex 仍未闭合项）**：(1) **多级渐进减压**（`MicroCompact` → `SessionMemoryCompact` → `autoCompact`）与**严格静态前缀/动态后缀缓存分裂**；(2) **`autoDream` 四阶段后台记忆整固**（巡检→采信号→消冲突与相对时间绝对化→200 行索引瘦身）；(3) **声明式可配置角色（`loadAgentsDir`）+ `SendMessageTool` 持久化交接信箱 + `TaskCompleted` 质量门禁**；(4) **按消息 ID 绑定的 `fileHistory` 文件检查点与差异预览回退**。

---

## 7. 检查记录

### 7.1 已执行的只读/隔离检查

| 检查项 | 命令 | 结果 | 说明 |
| --- | --- | --- | --- |
| 仓库基线核对 | `git branch --show-current && git rev-parse HEAD && git status --porcelain` | **通过** | `main` @ `21ce966`；既有 282 项 dirty，未触碰 |
| 后端核心模块隔离测试（7 套） | `node --test scripts/test-profiles.mjs scripts/test-bots.mjs scripts/test-staged-workflow.mjs scripts/test-run-engine.mjs scripts/test-kanban-goal.mjs scripts/test-background-review.mjs scripts/test-workflow-access.mjs` | **169 / 169 通过** | 全部使用 `os.tmpdir()`，无真实 `~/.cortex` 读写、无真实模型调用 |
| 外部协议与群阶段协作测试（3 套） | `node --test scripts/test-external-agent-connections.mjs scripts/test-local-agent-protocols.mjs scripts/test-room-staged-workflows.mjs` | **45 / 45 通过** | 使用本地 mock ACP/Codex/Claude 假进程与 tmp 目录 |
| Memory Store 测试 | `node --test scripts/test-memory-store.mjs` | **失败（1/1）** | 实测报错：`ERR_MODULE_NOT_FOUND: Cannot find package 'typebox' imported from server/extensions/cortex-memory.js` |

### 7.2 未运行检查与原因

- `scripts/e2e-cortex.mjs`、`scripts/e2e-run-engine.mjs`：涉及启动真实服务/完整端到端运行环境，按 T001 只读边界未运行。
- 真实外部模型 / 真实 ACP / Claude Code / Codex CLI 实测：需外部凭据或触发真实外部进程，按 T001 规则未运行，标为**无法核实**。
- `scripts/test-security-policy.mjs`、`scripts/test-subagent-policy.mjs`：与 `test-memory-store.mjs` 同属依赖 `typebox` 的扩展测试，未单独重跑（已通过 `test-memory-store.mjs` 复现同类根环境依赖解析缺陷）。
- 其余前端交互测试与生产构建（`tsc --noEmit && vite build`）：本轮未修改任何业务代码，未重复执行构建。

---

## 8. 唯一最小 T002 建议

> 状态：`proposed`（待用户或授权协调者确认后方可进入实施）

- **建议任务**：`T002：建立核心改动验证入口、代表性业务验收清单与最小追踪契约`
- **为什么必须最先做**：
  1. **不抢跑未决设计**：`Q01–Q08`（Bot/Profile 归属、记忆共享、外调取舍、任务链统一）尚待用户确认；若在此时直接重构业务执行链，极易与最终拍板冲突。
  2. **先修“看不见、验不动、追不到”的工程底盘**：本轮运行验证已证实根环境测试解析断裂（`test-memory-store.mjs` 失败）、`package.json` 缺统一验证命令、无代表性业务验收标准、跨模块请求追踪字段断裂。先补齐这一最小基线，T003 起每次功能改造（如修复 Profile 工作区/MCP 作用域漂移、打通跨 Profile 交接）才能做到**有统一验证门禁、有可核对的业务验收标准、有明确回退边界**。
  3. **符合“不新增测试平台/监控系统/发布系统”约束**：100% 复用现有 `node:test`、现有 58 个 `scripts/test-*.mjs` 与 `docs/ai/` 共享文档。
- **前置决策**：无需等待 `Q01–Q08` 全部定案；仅需用户确认采纳本 T002 范围即可启动。
- **涉及模块/文件**：
  - `package.json`（新增只读/隔离的核心验证脚本入口，如 `verify:core`）
  - `scripts/verify-core.mjs`（轻量原生 Node 封装，零新依赖，串联核心无副作用测试并显式处理扩展测试的 `typebox` 模块解析路径，输出结构化通过/失败摘要）
  - `docs/ai/ACCEPTANCE.md`（代表性业务用例与明确验收标准清单：覆盖主 Agent、Profile 隔离与调研→选品交接、外部 ACP Bot、持久任务返工验收，并将用例映射到现有测试/待补测试）
  - `docs/ai/TRACE-CONTRACT.md`（最小只增不破的跨模块追踪字段契约，定义 `traceId` / `originSessionId` / `originMessageId` / `parentTaskId` 在现有 `run-store.mjs`、`kanban-store.mjs`、`staged-workflow.mjs`、`room-tasks.mjs`、`turn-file-evidence.mjs` 中的映射方案，**T002 阶段不改业务库表结构**）
- **可复用部分**：直接复用 `scripts/test-{profiles,bots,staged-workflow,run-engine,kanban-goal,background-review,workflow-access,external-agent-connections,local-agent-protocols,room-staged-workflows,memory-store,output-interaction}.mjs` 与 `docs/ai/` 协作目录。
- **不涉及范围**：不修改 `server/` 业务执行链、不改 SQLite schema、不引入新依赖/CI/测试框架/监控服务、不决定 `Q01–Q08`、不改动工作区已有未提交业务代码。
- **行为验收方式**：
  1. 在仓库根目录执行 `npm run verify:core`（或 `node scripts/verify-core.mjs`），核心隔离测试集（含先前报错的 `test-memory-store.mjs`）全部 `0 fail`，且验证结束后 `git status` 无新增运行时脏数据，真实 `~/.cortex` 未被修改；
  2. `docs/ai/ACCEPTANCE.md` 至少包含 4 条代表性业务场景（附前置条件、操作步骤、量化/可判定的验收标准与当前覆盖状态）；
  3. `docs/ai/TRACE-CONTRACT.md` 明确给出从用户请求到任务、执行、报告、验收的字段映射表及不破坏现有数据的向后兼容规则；
  4. 所有新增文件经另一位 Agent（如 Claude）复核通过并登记到 `docs/ai/STATE.md`。
- **回退方法**：
  - `git checkout -- package.json`
  - 删除新增的 `scripts/verify-core.mjs`、`docs/ai/ACCEPTANCE.md`、`docs/ai/TRACE-CONTRACT.md`
  - 零数据库迁移、零配置污染，完全无损回退。

---

## 9. 交接说明（给下一位 Agent）

1. **推荐阅读顺序**：
   1. `docs/ai/START.md`（核对协作与证据规则）
   2. `docs/ai/PROJECT.md`（核对 R01–R10 与 Q01–Q08）
   3. `docs/ai/STATE.md`（确认当前基线与任务状态）
   4. 本报告 `docs/ai/reports/T001-gemini.md`
2. **建议优先复核的关键证据**：
   - `src/store/useWorkspaceStore.ts:93`（全局共享项目列表，未按 Profile 隔离）
   - `server/cortex-core.mjs:2189-2220` vs `runtime/packages/coding-agent/src/extensions/mcp/cli.ts:43`（MCP 视图与运行时路径漂移）
   - `server/staged-workflow.mjs:25` 与 `server/workbench-capabilities.mjs:124-129`（跨 Profile 阶段协作无工具且在私聊/计划模式禁用）
   - `node --test scripts/test-memory-store.mjs` 的 `typebox` 缺失报错
3. **工作区未提交改动归属**：
   - 启动 T001 前仓库已有 282 项既有改动（`86 M / 4 D / 192 ??`），属先前的开发工作，**不要清理或覆盖**；
   - 本轮仅新增 `docs/ai/START.md`、`docs/ai/PROJECT.md`、`docs/ai/STATE.md`、`docs/ai/tasks/T001.md`、`docs/ai/reports/T001-gemini.md`。
4. **尚未完成与待用户确认事项**：
   - T001 停在 `review_ready`，等待指定验收者复核并确认是否采纳 T002；
   - `Q01–Q08` 尚未由用户定案，禁止在未获授权前擅自合并 Profile/Bot、删除主 Agent 外调或新建任务引擎；
   - 本轮零外部副作用，未启动真实外部 Agent、未改数据库、未执行 `git commit` / `git push`。
