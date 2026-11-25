# Cortex Agent 改造执行管理（Execution Plan）

> 状态：**执行中**
> 目标：完整落地 `docs/AGENT-REFORM-MASTER-PLAN.md` 的 **Option C**（Profile + Kanban + Bot Mode + P0/P1 上下文/记忆/子 Agent/安全/学习/Goal）
> 规则：本文件是任务/ownership/验收的唯一管理面板；接口契约见 `docs/AGENT-REFORM-WIRING.md`；架构判断见总纲。
> 每次改动必须更新第 8 节状态表；上下文丢失后先读本文件 + WIRING。

---

## 1. 执行原则

1. **一个文件只有一个 owner**；`server/cortex-core.mjs` 是集成热点，由主控统一修改，子 Agent 不得直接改（除非任务明确分配）。
2. **不允许孤儿代码**：每个新模块必须同时交付：
   - 稳定导出接口；
   - 至少一个真实调用方（core/extension/runtime/UI）；
   - 至少一个测试；
   - 状态表登记。
3. **复制优先，但必须适配**：
   - Hermes 是 MIT；可直接复制的**SQL schema、prompt 文本、常量、TypeScript/React 组件**优先复制/改写，保留来源注释。
   - Hermes 的 Python 实现不能直接放进 Node/TS；按接口/算法重写，不假装“复制”。
   - Claude Code 只按公开文档做 clean-room，不复制泄露源码。
   - 任何复制/改写都必须在文件头注明来源与许可证。
4. **默认兼容**：现有行为用 feature flag 保留；新路径失败可回退。
5. **先小步可验证，再扩大**：每个模块先交接口 + 单测，再接 core/UI；集成后再跑回归。
6. **不跑全量构建**：当前 `node_modules` 架构不匹配，禁止 `pnpm install`/`vite`/Tauri 全量构建；用 `node --check`、`node --test`、目标脚本验证。
7. **不 commit**：所有改动留在工作区，由主控统一 review/集成；子 Agent 报告文件/测试/接线步骤。
8. **禁止破坏性命令**：不删 `~/.cortex`、不 kill 用户进程、不改真实 auth、不跑真实模型 E2E（除非明确隔离 HOME）。

---

## 2. Ownership（当前批次）

| 模块 | Owner | 允许修改的文件 | 禁止修改 |
| --- | --- | --- | --- |
| 工程管理/总纲/接线 | 主控 | `docs/AGENT-REFORM-*` | — |
| ContextEngine 接口 + Legacy 适配 | Agent A | `runtime/packages/coding-agent/src/core/context-engine/**`、`agent-session.ts` 的 compaction 调用点、`compaction/compaction.ts` 只读 | `server/cortex-core.mjs`、前端、其他 server 模块 |
| CortexCompressor 策略 | Agent B（后续） | `.../context-engine/cortex-compressor.ts`、测试 | 同 A 的接口文件（需 A 完成后） |
| Profile 注册/路径 | Agent C | `server/profiles.mjs`、`scripts/test-profiles.mjs` | `cortex-core.mjs`、run store、UI |
| MemoryStore + memory 工具 | Agent D | `server/memory-store.mjs`、`server/extensions/cortex-memory.js`、`scripts/test-memory-store.mjs` | `cortex-core.mjs`、session search |
| SessionSearch FTS | Agent E | `server/session-search.mjs`、`server/extensions/cortex-session-search.js`、`scripts/test-session-search.mjs` | `cortex-core.mjs`、memory store |
| 子 Agent v2 | Agent F | `server/extensions/cortex-subagent.js`、`server/subagent-store.mjs`、`scripts/test-subagent-policy.mjs` | `cortex-core.mjs`、runtime |
| Hermes 复用地图 | Agent G | `docs/HERMES-REUSE-MAP.md`（只读研究） | 源码 |
| Kanban store/dispatcher | Agent H（后续） | `server/kanban-store.mjs`、`server/kanban-dispatcher.mjs`、测试 | `cortex-core.mjs`、UI |
| 前端 Profile/Board/Bots | Agent I（后续） | `src/**` 新文件/指定文件 | server/runtime |
| core 集成 | 主控 | `server/cortex-core.mjs`、`server/run-*.mjs`、`taskEngineEnv`、WS/HTTP | — |

> 后续批次的 owner 在第 8 节追加。任何 Agent 需要改别人文件时，先报告，不直接改。

---

## 3. 工作包（WBS）

### WP-0 工程管理（主控）

- [x] 总纲 `docs/AGENT-REFORM-MASTER-PLAN.md`
- [x] 执行管理 `docs/AGENT-REFORM-EXECUTION.md`
- [x] 接线契约 `docs/AGENT-REFORM-WIRING.md`
- [x] 状态表初始化
- [ ] 第一批 Agent 启动

### WP-1 ContextEngine（Agent A/B）

- [ ] `ContextEngine` 接口（TS）
- [ ] `LegacyCompressor` 包装现有 `shouldCompact/compact`，默认行为不变
- [ ] `AgentSession` 通过 engine 调用，feature flag `compaction.engine=legacy|cortex`
- [ ] `CortexCompressor` 阈值（0.60）、lean tail、prune、anti-thrash、fallback、遥测
- [ ] 压缩后重注入
- [ ] 测试：legacy 快照、阈值、prune、2 次熔断、300s 探测、fallback、thrash 停止、重启恢复

### WP-2 Profile（Agent C + 主控）

- [ ] `ProfileContext`、list/create/delete、路径校验、默认兼容
- [ ] core 按 WS connection 绑定 profile
- [ ] engine env/session/memory/skills/auth 路径
- [ ] run/task/subagent/board 按 profile 隔离
- [ ] 前端切换器
- [ ] 测试：双 profile 不串、双 writer 拒绝、默认兼容、删除保护

### WP-3 Memory + SessionSearch（Agent D/E + 主控）

- [ ] MemoryStore：2200/1375 cap、add/patch/remove/batch、old_text 唯一、原子写、注入扫描
- [ ] memory 工具 extension
- [ ] core 启动生成 memory snapshot；engine `--append-system-prompt <file>`
- [ ] 破坏性写入审批/staging + pin
- [ ] FTS5 schema/indexer/search；hidden/demoted；read cap
- [ ] `session_search` 工具 + API
- [ ] 压缩 summary 恢复指针
- [ ] 测试

### WP-4 子 Agent v2（Agent F + 主控）

- [ ] 只读角色 `--tools read,grep,find,ls` + `--no-mcp`
- [ ] output_schema + 一次修正 + raw 保留
- [x] worktree 隔离（见 8.3 复验）
- [ ] durable state（queued/running/completed/failed/interrupted）
- [ ] actions list/steer/stop/continue、group 投递
- [ ] 子 Agent 预算/并发/深度
- [ ] 测试

### WP-5 安全/Guardrail（Agent J，后续）

- [ ] 工具循环 guardrail
- [ ] 路径/密钥硬拒绝
- [ ] 内存写入审批（与 WP-3 共用）
- [ ] security-review 只读角色
- [ ] macOS sandbox-exec 包装 bash（第一阶段）
- [ ] 测试

### WP-6 Kanban（Agent H + 主控）

- [ ] SQLite schema（tasks/links/comments/events/runs）
- [ ] dispatcher（claim/TTL/PID+fingerprint/reclaim/failure limit）
- [ ] worker spawn（profile/env/workspace）
- [ ] 复用 run 引擎执行卡片
- [ ] API + 前端看板
- [ ] 测试

### WP-7 Bot Mode（Agent I + 主控）

- [ ] roster/Profile 映射
- [ ] 永久 Bot Chat
- [ ] group chat 2–6、3 轮、10 条/轮、@mention/@user
- [ ] bot-to-bot + durable journal
- [ ] routines
- [ ] 测试

### WP-8 反思/学习（Agent K，后续）

- [ ] background review（memory-only、预算、取消）
- [ ] `/learn`
- [ ] curator 确定性 prune/archive
- [ ] 测试

### WP-9 Goal（主控 + Agent L，后续）

- [ ] contract/gate/subgoal/wait
- [ ] judge 仅 manual/模糊
- [ ] 与 run 引擎统一
- [ ] 测试

---

## 4. 当前批次（Batch 1：基础模块，不接 core）

目标：交付可独立测试的模块，**不修改 `cortex-core.mjs`**，由主控下一批接线。

| Agent | 任务 | 交付物 | 验收 |
| --- | --- | --- | --- |
| A | ContextEngine 接口 + Legacy 适配 | `core/context-engine/*`、`agent-session.ts` 调用点、测试 | legacy 行为不变；`node --test` 通过 |
| C | Profile 注册/路径 | `server/profiles.mjs`、`scripts/test-profiles.mjs` | 默认兼容、路径校验、双 writer 拒绝 |
| D | MemoryStore + memory 工具 | `server/memory-store.mjs`、`server/extensions/cortex-memory.js`、测试 | cap/唯一匹配/注入扫描/快照 |
| E | SessionSearch FTS | `server/session-search.mjs`、`server/extensions/cortex-session-search.js`、测试 | 索引/搜索/hidden/demoted/read cap |
| F | 子 Agent v2 | `cortex-subagent.js`、`subagent-store.mjs`、测试 | 只读角色写文件被拒；schema；worktree；durable |
| G | Hermes 复用地图 | `docs/HERMES-REUSE-MAP.md` | 可直接复制的 SQL/prompt/TS 清单 + 许可证 + 适配点 |

---

## 5. 复制/复用政策（重要）

### 可以直接复制/改写的

- **SQL schema**（Kanban、FTS）：Hermes MIT；保留来源注释，按 Cortex 字段裁剪。
- **Prompt 文本**：memory review、learn、goal judge、security review；保留来源注释；按 Cortex 工具名/路径改写。
- **常量/阈值**：2200/1375、300s/60/300/900、2.5% tail、50/60% threshold；保留来源注释。
- **TypeScript/React UI 模式**：Bot Mode 的 roster/group/durable journal 逻辑可改写；Hermes Desktop plugin SDK 与 Cortex React 不同，不能直接 drop-in。

### 不能直接复制、必须重写

- Hermes Python 的 `ContextCompressor`、`MemoryStore`、`Kanban dispatcher`、`delegate_tool`：语言/运行时不同；按接口/算法在 TS/JS 重写。
- Claude Code 任何源码：只按官方文档做行为设计。
- Hermes gateway/systemd/multiplex 基础设施：与桌面单机无关。

### 接线要求（防止“代码来了链路断了”）

每个模块交付时必须附：

1. **导出接口**（函数/类/类型）。
2. **调用方**：core 或 extension 的具体文件/函数。
3. **事件/数据流**：输入 → 处理 → 输出 → 持久化。
4. **测试**：单测 + 一个集成场景。
5. **失败模式**：超时/异常/关闭时行为。
6. **回滚方式**：feature flag/旧路径。

---

## 6. 集成顺序

1. Batch 1 模块返回 → 主控 review（文件、测试、接口）。
2. 主控接 `cortex-core.mjs`：
   - ProfileContext 注入 env/路径；
   - memory snapshot 注入 engine；
   - session search API/tool；
   - compaction engine 配置。
3. 接前端：
   - Profile switcher；
   - cache/compaction 指标；
   - board/bots 后续。
4. 接 Kanban/Bot/安全/学习/Goal。
5. 每步跑回归；更新状态表。

---

## 7. 质量门槛（每个 PR/批次）

- `node --check` 所有改动的 `.mjs`/`.js`。
- `npx tsc --noEmit`（如果 runtime/node_modules 可用；不可用则记录）。
- 目标单测：`node --test scripts/test-*.mjs`。
- 回归：
  - `node --test scripts/test-run-engine.mjs`
  - `node scripts/test-output-gate.mjs`
  - `node scripts/e2e-run-engine.mjs`
- 新增/修改的模块必须有至少一个失败场景测试。
- 不允许 TODO 占位（除非状态表标记 `blocked` 并说明）。
- 不允许静默吞异常；必须返回可诊断错误。
- 不允许把用户数据写到错误 Profile/工作区。

---

## 8. 状态表

| ID | 模块 | Owner | 状态 | 文件 | 测试 | 接线 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| WP-0 | 工程管理 | 主控 | in_progress | docs/AGENT-REFORM-* | — | — | 本文件 |
| WP-1a | ContextEngine 接口/Legacy | Agent A | done | runtime/.../core/context-engine/*, agent-session.ts, settings-manager.ts | 12/12 fallback tests; tsc source OK; bundle rebuilt | legacy 默认；bundle 已重建 | `compaction.engine` 默认 legacy；cortex 工厂待 WP-1b |
| WP-2a | Profile 注册 | Agent C | done + core wired | server/profiles.mjs, scripts/test-profiles.mjs; cortex-core.mjs profile routes/env | 18/18 + API smoke PASS; run-engine E2E PASS | 已接 profile API、engine/session/auth/memory/plan/mentions/session-map | default 路径兼容；named 单 writer |
| WP-3a | MemoryStore | Agent D | done + core wired | server/memory-store.mjs, server/extensions/cortex-memory.js, scripts/test-memory-store.mjs; core snapshot/routes | 29/29; run-engine E2E PASS | memory 工具安装、snapshot `--append-system-prompt`、API | default 为空不注入；staging 默认关 |
| WP-3b | SessionSearch | Agent E | done + core wired | server/session-search.mjs, server/extensions/cortex-session-search.js, scripts/test-session-search.mjs; core route/env/index | 20/20 + API smoke PASS; run-engine E2E PASS | `/api/sessions/search`; extension；启动异步索引 | named profile 只索引自身 engine sessions，避免跨 profile 泄漏 |
| WP-4a | 子 Agent v2 | Agent F | done + core wired | server/extensions/cortex-subagent.js, server/subagent-store.mjs, scripts/test-subagent-policy.mjs | 14/14; run-engine E2E PASS | store copy/env/profile state 已接 | 只读角色运行时强制；schema/worktree/durable/actions |
| WP-0b | Hermes 复用地图 | Agent G | done | docs/HERMES-REUSE-MAP.md | — | — | 已核对常量差异（0.50/600s/status）并修正总纲 |
| WP-0c | 工具循环 guardrail | Agent H | done + core wired | server/tool-guardrails.mjs, server/extensions/cortex-guardrails.js, scripts/test-tool-guardrails.mjs | 14/14; run-engine E2E PASS | extension copy + env 已接 | 交互 warn、无人值守 halt |
| WP-1b | CortexCompressor | Agent I | done | runtime/.../context-engine/cortex-compressor.ts, index.ts, scripts/test-cortex-compressor.mjs | 11/11 + context 12/12; tsc 0; bundle rebuilt | `compaction.engine="cortex"` opt-in；default legacy | guard 状态内存；prune 未接 AgentSession；lean-tail 提交受 prepared cut 限制 |
| WP-5 | 安全 guard/path | Agent J | done + core wired | server/security-policy.mjs, server/extensions/cortex-security.js, scripts/test-security-policy.mjs; subagent security roles | 25/25; subagent/guardrail 28/28; run-engine E2E PASS | 扩展/policy copy + `CORTEX_SECURITY_MODULE` env 已接 | 密钥/其他 profile/网络/破坏性命令；security/security_review 只读角色 |
| WP-6 | Kanban | Agent K | done + core wired | server/kanban-store.mjs, server/kanban-dispatcher.mjs, server/extensions/cortex-kanban.js, scripts/test-kanban.mjs; core `/api/kanban/*` + spawn worker | 22/22; API smoke PASS; worker claim→complete PASS | 已接 per-profile store/dispatcher/API/worker + worker `kanban_*` 工具 | goal_mode 卡片先 block（未接验收引擎）；看板 UI 在跑 |
| WP-7 | Bot Mode 后端 | Agent M | done + core wired | server/bots.mjs, server/bot-rooms.mjs, scripts/test-bots.mjs; core `/api/bots|bot-rooms` + group send | 24/24; Bot API PASS; group send 2 bots × 3 rounds PASS | roster/rooms/messages/plan/send/rounds | group 串行、无流式进度 |
| WP-7UI | Bot Mode UI | Agent Q | done | src/lib/bots.ts, src/store/useBotsStore.ts, src/components/bots/*; App/Sidebar/useUIStore | tsc --noEmit PASS | BotChat=切换 profile + `bot-<id>` 会话；GroupChat 发送/轮询/@user | 群聊串行，无流式；Bot Chat 是全局 profile 切换 |
| WP-K | Kanban UI | Agent N | done | src/lib/kanban.ts, src/store/useKanbanStore.ts, components/kanban/*; App/Sidebar/useUIStore | tsc --noEmit PASS | 真实 `/api/kanban/*`、profile 作用域、事件轮询 | 无拖拽/附件/多 board；worktree 需要 core 创建 git worktree |
| WP-8 | 反思/学习 | Agent P | done + core wired | server/background-review.mjs, server/learn.mjs, scripts/test-background-review.mjs; core turn hook/routes | 35/35; memory/run regressions | per-profile review controller；完成后非阻塞 review；`/api/background-review/*` + `/api/learn/*` | 默认关闭；allowSkills=false；`/learn` 只解析/提示/校验，不自动写技能 |
| WP-9 | Goal 增强 | Agent O | done + core/UI wired | server/run-store.mjs, run-verifier.mjs, run-executor.mjs, tests; core contract/subgoals route/prompt; RunPanel | 29/29; E2E PASS | create run 传 contract/subgoals；planner prompt；`POST /api/runs/:id/subgoals`；review note 校验；RunPanel contract/subgoal | 无 LLM judge/wait；command gate 支持 timeout/retries |
| WP-H | 前端 Profile/指标 | Agent L | done | src/lib/profiles.ts, src/store/useProfileStore.ts, src/components/profiles/ProfileSwitcher.tsx, cortexEngine/chatPersistence/App/Sidebar/SessionContextButton | tsc --noEmit PASS; profile tests 18/18 | profile 随 prompt/warmup；切换拆 engine/socket；conversations 按 profile；压缩指标 | core warmup 已补 profile；named prewarm guard 已移除 |

### 8.1 Batch 1 当前验证

- 模块测试：`profiles` 18/18、`memory-store` 29/29、`session-search` 20/20、`subagent-policy` 14/14、`tool-guardrails` 14/14、`context-engine` 12/12、`cortex-compressor` 11/11、`kanban` 22/22、`security-policy` 25/25、`bots` 24/24、`run-engine` 29/29；合计 **218/218**。
- 回归：`node scripts/e2e-run-engine.mjs` PASS；`node scripts/test-output-gate.mjs` PASS。
- 集成 smoke：`/api/profiles` create/list/resolve/delete PASS；memory snapshot + `--append-system-prompt` + guardrail 安装 PASS；`/api/sessions/search` PASS；default/named profile 的 `/api/conversations` GET/PUT 隔离 PASS。
- Profile conversations 已按 `profile.stateDir` 隔离；named profile 的 `auth.json` 用 symlink 共享 root 登录（不复制 OAuth refresh token）。
- 子 Agent durable 结果会在父 turn 开始时注入一次；只有 engine 真正 `agent_start` 后才标记 delivered，写管道成功但 engine 崩溃不会吞结果。
- named profile engine smoke PASS：`CORTEX_PROFILE`、`PI_CODING_AGENT_DIR`、session/memory/state 路径均在 `~/.cortex/profiles/<id>/`；SYSTEM.md、memory/guardrail/subagent 扩展、subagent-store 已 seed。
- 前端 `tsc --noEmit` PASS；Profile 随 prompt/warmup 发送，切换时关闭旧 socket/engine；chat persistence GET/PUT 带 profile；压缩指标读取 `compactionCount/lastCompaction`。
- Kanban store/dispatcher 22/22；`/api/kanban/tasks|move|comment|tick` smoke PASS；worker 真实链路（claim → engine → comment → complete）PASS；per-profile DB、claim CAS、依赖、review、failure breaker 已测。
- CortexCompressor 11/11；ContextEngine 12/12；root tsc 0；bundle 已重建。默认仍为 legacy，`compaction.engine="cortex"` 可启用；`method:"none"` 已被 AgentSession 拒绝提交，避免空压缩污染会话。已知限制：guard 状态仅内存、prune 尚未由 AgentSession 调用、lean-tail 提交仍使用 prepared cut。
- Kanban 看板 UI `tsc --noEmit` PASS；7 列 + archived、card/drawer、评论/依赖/run、review/changes/complete、profile 切换清空旧 board、2s 事件轮询。限制：无拖拽/附件/多 board；worktree 卡片需要 core 在 spawn 前创建 git worktree（尚未实现）。
- Bot Mode 后端 24/24；core `/api/bots` + `/api/bot-rooms` 已接；Bot API smoke PASS；2 bots × 3 rounds 群聊 send PASS（6 replies）。群聊目前串行，无流式进度；UI 下一批。
- Goal 增强 29/29 + E2E PASS；core 已传 contract/subgoals、planner prompt 注入、`POST /api/runs/:id/subgoals`、review note 必填；RunPanel 已显示 contract/subgoal 并禁用无 note 的通过。
- 反思/学习 35/35；core per-profile review controller、turn hook（非阻塞、默认关闭、用户新 turn abort）、`/api/background-review/status|review`、`/api/learn/parse|prompt|validate` 已接；`/learn` 第一版不自动写技能。
- Run 记录已加 `profileId`；planner/executor 按 run 的 Profile 启动；`/api/runs?profile=` 默认 default，named profile run smoke PASS。
- Bot UI 完成：roster、创建/删除、Bot Chat（切到 Bot Profile + `bot-<id>`）、Group Chat（房间/成员/发送/轮询/@user）、事件游标和 profile 隔离；`tsc --noEmit` PASS。
- 当前累计 **253/253** 模块测试通过；core E2E、output-gate、profile API、named profile engine/run、Kanban worker、Bot group send 均 PASS。
- **注意**：`runtime/` 在本仓库是 gitignored；ContextEngine/agent-session 的源码改动不会出现在 `git status`。必须保留 rebuilt bundle / 单独保存 runtime 源码；不要只提交 tracked 文件后以为 engine 改动已入库。
- 运行时 bundle：root tsc 编译成功；补齐 arm64 esbuild 0.28.2 后重建 `runtime/packages/coding-agent/dist/bundle` 成功；`rpc-entry.js --help` 可加载。
- 已知未完成（下一批）：
  - named profile 的 run store / tasks / project memory / RAG / models/skills HTTP API 仍主要走 global 路径；下一批改为 profile-aware。
  - Kanban 只有独立 store/dispatcher（Agent 正在做），core API/worker/UI 未接。
  - Bot Mode 未开始；依赖 Kanban + Profile UI。
  - security path/network guard、background review、/learn、goal contract 仍待接。
  - vitest 原生依赖仍不可用；新增测试用 `node --test` 兜底，修好 node_modules 后必须补跑完整 runtime 测试。

### 8.2 剩余 gap（下一批明确执行）

- **Profile-aware 设置面（已复验）**：named Profile 的 models、skills、RAG、tasks 与 Run 边界已接入 Profile，见 8.3。
- **Worktree（已复验）**：Kanban 和子 Agent 在派发前绑定明确的仓库和基准提交，见 8.3。
- **Sandbox**：安全扩展已有路径/密钥/网络/破坏性命令拦截，但没有 OS/容器 sandbox；Claude Code 式 sandboxed Bash 仍未实现。
- **Goal wait/judge**：contract/subgoal/command gate 已完成；没有 LLM judge、wait-on-process、Hermes 式 subgoal interim UI。
- **`/learn` 写技能**：当前只有 parse/prompt/validate；没有“确认后写入 skillsDir”的 UI/API。
- **Bot Chat UX**：群聊串行、无流式进度；Bot Chat 依赖切换全局 profile；无跨机 relay/avatar/pet。
- **Runtime 完整测试**：vitest/typescript native bindings 仍不可用；已用 node:test 兜底，修好 node_modules 后必须补跑完整 suite。
- **缓存/压缩默认**：CortexCompressor 默认 legacy；prune 尚未由 AgentSession 调用；guard 状态仅内存。

---

### 8.3 2026-11-22 优先项复验

- [x] Goal 进入规划时暂停。保持同会话和同 Profile 边界，退出后显式恢复。
- [x] Goal 权限。批准绑定计划版本、权限模式、验收条件和工作区。验收命令经过规则校验并使用精简环境。
- [x] Profile 隔离。模型、技能、RAG、定时任务和 Run 已通过默认与命名 Profile 检查。
- [x] Kanban 验收。持久绑定 Run，实际通过验收后完成卡片，失败或待人工验收保持可处理状态。
- [x] Worktree 仓库绑定。Kanban 和子 Agent 按仓库、提交与任务身份创建或复用隔离工作区，保留未合入结果。
- [x] 通用运行时固定输入构建和 ARM64 本地镜像打包。

本节通过综合 276 项测试、TypeScript、实际 HTTP 加模拟引擎和包内 RPC 验证。独立的 Pi coding-agent 测试套件全量复跑 3,136 项通过、53 项跳过。详细证据和镜像见 [改造验收修复](AGENT-REFORM-FOLLOWUP.md)。

## 9. 风险控制

| 风险 | 控制 |
| --- | --- |
| 多 Agent 改同一文件 | Ownership 表；core 只由主控改 |
| 子 Agent 写出孤儿代码 | 每个模块必须列调用方/测试；主控 review 后接线 |
| 复制代码链路断 | WIRING 契约 + 集成验收 + 端到端脚本 |
| runtime bundle 改坏 | feature flag；legacy 默认；快照测试 |
| Profile 迁移丢数据 | 默认 profile 兼容；不搬旧目录；先备份 |
| Kanban/Bot 并发 | SQLite 单写锁；claim TTL；幂等 event id |
| 上下文丢失 | 本文件 + WIRING + 状态表；每步更新 |
| 构建环境坏 | 不跑全量构建；用 node --check/单测；记录阻塞 |
