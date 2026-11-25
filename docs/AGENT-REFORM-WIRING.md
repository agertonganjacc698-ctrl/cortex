# Cortex Agent 改造接线契约（Wiring Contract）

> 用途：防止“模块写完了，但 core/runtime/前端没接上”。任何模块交付必须满足本文件的接口与调用方。
> 配套：`docs/AGENT-REFORM-MASTER-PLAN.md`（架构）、`docs/AGENT-REFORM-EXECUTION.md`（任务/ownership）。
> 版本：v1（Batch 1）。实现可以扩展字段，但不能破坏这里的必填字段/函数语义。

---

## 0. 总数据流

```
Frontend
  └─ WS /agent { profile, sessionId, workspacePath, prompt, ... }
      └─ Cortex Core
          ├─ ProfileRegistry.resolve(profile) -> ProfileContext
          ├─ MemoryStore.snapshot(profile) -> memory-snapshot.md
          ├─ SessionSearch.index(...)
          ├─ TaskBoard.claim/spawn (later)
          └─ spawn PI engine
              env: PI_CODING_AGENT_DIR, CORTEX_SESSION_DIR,
                   CORTEX_PROFILE, CORTEX_MEMORY_SNAPSHOT,
                   CORTEX_SESSION_SEARCH_URL
              args: --session-dir ... --append-system-prompt <snapshot>
              └─ ContextEngine (legacy|cortex)
                  ├─ shouldCompress/compress/prune
                  ├─ compaction telemetry -> core
                  └─ session JSONL
```

---

## 1. ProfileContext

### 1.1 类型（`server/profiles.mjs` 导出）

```ts
export interface ProfileContext {
  id: string;                 // "default" | /^[a-z0-9][a-z0-9._-]{0,63}$/
  home: string;               // ~/.cortex 或 ~/.cortex/profiles/<id>
  agentDir: string;           // config/models/auth/skills/extensions
  sessionDir: string;
  memoryDir: string;
  skillsDir: string;
  stateDir: string;           // runs/tasks/kanban/subagents
  authPath: string;
  modelsPath: string;
  systemPath: string;         // SYSTEM.md
  appendSystemPath: string;   // APPEND_SYSTEM.md
  isDefault: boolean;
}
```

### 1.2 必选 API

```js
createProfileRegistry({ rootDir }) -> {
  resolve(id?: string): ProfileContext;       // 不存在则抛错；default 永远存在
  list(): ProfileInfo[];                      // 含 default
  create({ id, description?, model? }): ProfileContext;
  remove(id, { confirm }): void;              // default 不可删；tombstone
  exists(id): boolean;
}
```

### 1.3 路径规则

- default：
  - `home = ~/.cortex`
  - `agentDir = ~/.cortex/agent`
  - `sessionDir = ~/.cortex/sessions`
  - `memoryDir = ~/.cortex/memories`
  - `skillsDir = ~/.cortex/agent/skills`
  - `stateDir = ~/.cortex`
- named：
  - `home = ~/.cortex/profiles/<id>`
  - `agentDir = <home>/agent`
  - `sessionDir = <home>/sessions`
  - `memoryDir = <home>/memories`
  - `skillsDir = <home>/agent/skills`
  - `stateDir = <home>/state`
- 身份文件：`config.json` / `auth.json` / `SYSTEM.md` 至少一个存在，才在 `list()` 显示；否则视为残留目录。
- 名称只允许 `[a-z0-9][a-z0-9._-]{0,63}`；禁止 `.`/`..`/`/`/`\`。
- 两个 writer 共用一个 home：`resolve()` 不做进程锁；由 core 在 engine 启动时写 `engine.lock`，第二个 writer 拒绝。
- **Profile 不是 sandbox**；路径边界另由安全模块负责。

### 1.4 调用方

- `cortex-core.mjs` WS connection：`profileRegistry.resolve(data.profile)`。
- `taskEngineEnv()`：用 `ProfileContext` 替换 `CORTEX_AGENT_DIR`。
- `runStore`/`tasks`/`subagents`/`kanban`：用 `stateDir`。
- 测试：`scripts/test-profiles.mjs`。

---

## 2. ContextEngine（Runtime）

### 2.1 文件

```
runtime/packages/coding-agent/src/core/context-engine/
  types.ts
  legacy-compressor.ts
  cortex-compressor.ts
  index.ts
```

### 2.2 接口

```ts
export interface CompressionDecision {
  should: boolean;
  reason?: "threshold" | "manual" | "overflow";
  blockReason?: "cooldown" | "ineffective" | "structural" | "thrashing";
  detail?: string;
}

export interface CompressionInput {
  messages: AgentMessage[];
  currentTokens: number;
  contextWindow: number;
  phase: "preflight" | "post_response" | "manual" | "overflow";
  focusTopic?: string;
  force?: boolean;
  signal?: AbortSignal;
}

export interface CompressionResult {
  messages: AgentMessage[];
  summary: string;
  firstKeptEntryId?: string;
  tokensBefore: number;
  tokensAfter: number;
  method: "llm" | "deterministic_fallback" | "none";
  usage?: Usage;
  details?: unknown;
}

export interface PruneInput {
  messages: AgentMessage[];
  currentTokens: number;
  coldCache: boolean;
  turnStart?: number;
}

export interface PruneResult {
  messages: AgentMessage[];
  pruned: number;
}

export interface ContextStatus {
  name: string;
  lastPromptTokens: number;
  contextWindow: number;
  thresholdTokens: number;
  compressionCount: number;
  lastMethod?: string;
  blockReason?: string;
}

export interface ContextEngine {
  readonly name: string;
  updateFromResponse(usage: Usage): void;
  shouldCompress(input: CompressionInput): CompressionDecision;
  compress(input: CompressionInput): Promise<CompressionResult>;
  pruneToolResults?(input: PruneInput): Promise<PruneResult>;
  selectContext?(input: {
    requestMessages: AgentMessage[];
    conversationMessages: AgentMessage[];
    budgetTokens: number;
  }): AgentMessage[] | null;
  onTurnComplete?(input: {
    messages: AgentMessage[];
    usage?: Usage;
    turnId?: string;
    failed?: boolean;
    interrupted?: boolean;
  }): void;
  onSessionStart?(input: { sessionId: string; contextWindow: number; model: string }): void;
  onSessionEnd?(input: { sessionId: string; messages: AgentMessage[] }): void;
  getStatus(): ContextStatus;
}
```

### 2.3 必选行为

- `LegacyCompressor`：直接调用现有 `shouldCompact` / `compact`；默认行为逐字节不变。
- `CortexCompressor`：阈值默认 0.60；小窗口 <128K 最低 0.75；lean tail；保护 user 消息；anti-thrash（2 次/300s）；summary cooldown（60/300/900s）；deterministic fallback；压缩后不增大。
- `AgentSession`：
  - `_exceedsCompactionThreshold` 改为 `engine.shouldCompress(...)`；
  - `_compactBeforeNextAssistantResponse` 调用 `engine.compress(...)`；
  - 手动 `/compact` 调用 `engine.compress({ phase: "manual", force: true })`；
  - 现有 `session_compact`/`compaction_start/end` 事件保持，增加 `engine`, `method`, `blockReason`。
- 配置：`settings.compaction.engine = "legacy" | "cortex"`，默认 `legacy` 直到验收。

### 2.4 调用方

- `runtime/packages/coding-agent/src/core/agent-session.ts`
- `runtime/packages/coding-agent/src/core/settings-manager.ts`
- `runtime/packages/coding-agent/src/core/compaction/compaction.ts`（Legacy 复用）
- 测试：`runtime/.../context-engine/*.test.ts` 或 `scripts/test-context-engine.mjs`

---

## 3. MemoryStore（Core）

### 3.1 文件/路径

- `server/memory-store.mjs`
- `server/extensions/cortex-memory.js`
- 文件：
  - `<profile>/memories/MEMORY.md`
  - `<profile>/memories/USER.md`
  - `<profile>/memories/.memory.lock`

### 3.2 API

```js
createMemoryStore({ memoryDir, limits? }) -> {
  read(target: "memory" | "user"): { entries: string[], raw: string, usage: number, limit: number };
  add(target, content): Result;
  patch(target, oldText, content): Result;   // oldText 必须唯一
  remove(target, oldText): Result;
  batch(target, operations): Result;
  snapshot(): string;                        // 注入用文本（带 header/cap）
  buildEntry(target, operation): { summary, detail, matchedEntry? };
  applyStaged(payload): Result;              // 审批后 replay
}
```

`Result`：

```ts
{ success: boolean; error?: string; usage?: { used: number; limit: number }; entries?: string[]; staged?: boolean; pendingId?: string }
```

### 3.3 规则

- cap：MEMORY 2200 字符，USER 1375 字符；超过返回错误，不截断。
- `old_text` 必须唯一；不唯一返回当前 entries，让模型重试。
- add 的内容不能为空；patch 的 content 不能为空。
- 原子写：临时文件 + rename；失败不破坏原文件。
- 扫描：prompt injection / credential / SSH key / 不可见 Unicode；命中拒绝并说明。
- 破坏性操作（remove/replace）可 staging：`memory` 工具返回 `{staged:true,pending_id}`，审批后 `applyStaged`；审批时 pin 住完整 entry，old_text 变更则拒绝。
- 快照：`MEMORY` + `USER` 两段，带“当前会话冻结”说明；总长度 cap（建议 4K 字符）。

### 3.4 注入

- core 在 engine 启动前生成 `<sessionDir>/<sessionId>.memory.md`。
- engine args：`--append-system-prompt <snapshotPath>`。
- **不在会话中重写** snapshot；写入只影响下一次会话。
- `CORTEX_MEMORY_SNAPSHOT` env 指向该文件，便于调试。
- 工具：
  - `name: "memory"`
  - `action: "add" | "patch" | "remove" | "batch"`
  - `target: "memory" | "user"`
  - `content?`, `old_text?`, `operations?`
  - 只读调用返回当前 entries/usage。

### 3.5 调用方

- core engine 启动（主控后续接线）
- `server/extensions/cortex-memory.js`（Agent D 交付）
- 测试：`scripts/test-memory-store.mjs`

---

## 4. SessionSearch（Core）

### 4.1 文件

- `server/session-search.mjs`
- `server/extensions/cortex-session-search.js`
- DB：`<stateDir>/session-search.db`
- 使用 `node:sqlite`（`DatabaseSync`）。

### 4.2 Schema

```sql
CREATE TABLE sessions (
  id TEXT PRIMARY KEY, title TEXT, source TEXT, started_at INTEGER, updated_at INTEGER
);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL, role TEXT, content TEXT,
  entry_id TEXT, created_at INTEGER
);
CREATE VIRTUAL TABLE messages_fts USING fts5(
  content, content='messages', content_rowid='id'
);
```

### 4.3 API

```js
createSessionSearch({ dbPath, conversationsPath, sessionsDir }) -> {
  indexAll(): { sessions, messages, errors };
  indexSession(sessionId): void;
  search({ query, sessionId?, limit?, before?, after? }): {
    hits: Array<{ sessionId, title, role, entryId, createdAt, snippet }>
  };
  read({ sessionId, aroundMessageId?, head?, tail? }): {
    session: {...}, messages: Array<{ entryId, role, content, createdAt }>
  };
  browse({ limit? }): { sessions: [...] };
  close(): void;
}
```

### 4.4 规则

- 索引来源：`conversations.json` + `<sessionsDir>/*.jsonl`；包括 compaction/context_edit 中的旧消息（保留 entry）。
- hidden sources：`subagent`、`kanban`、`tool`；默认不出现在 discover/browse。
- demoted：`cron`；仍可搜到，但排在 interactive 后。
- read：每条内容 cap 2000 字符；head/tail 限制条数。
- 搜索：FTS5 MATCH；空 query 走 browse；时间过滤 before/after。
- 失败：DB 损坏/锁冲突 → 返回错误，不阻塞聊天；core 可降级为无搜索。
- 工具 schema：

```json
{
  "name": "session_search",
  "description": "Search and read past sessions. No LLM; returns actual stored messages.",
  "parameters": {
    "type": "object",
    "properties": {
      "query": { "type": "string" },
      "session_id": { "type": "string" },
      "around_message_id": { "type": "integer" },
      "limit": { "type": "integer" }
    }
  }
}
```

### 4.5 调用方

- core `POST /api/sessions/search`（主控后续接线）
- `cortex-session-search.js` extension（Agent E 交付）
- 压缩 summary 恢复指针（Agent B 后续）
- 测试：`scripts/test-session-search.mjs`

---

## 5. 子 Agent v2

### 5.1 工具 schema（`cortex-subagent.js`）

```json
{
  "name": "subagent",
  "parameters": {
    "type": "object",
    "properties": {
      "tasks": {
        "type": "array",
        "items": {
          "type": "object",
          "properties": {
            "agent": { "type": "string", "enum": ["scout", "planner", "worker", "reviewer", "orchestrator"] },
            "task": { "type": "string" },
            "context": { "type": "string" },
            "output_schema": { "type": "object" },
            "isolation": { "type": "string", "enum": ["shared", "worktree"] },
            "group": { "type": "string" }
          },
          "required": ["task"]
        }
      },
      "action": { "type": "string", "enum": ["spawn", "list", "steer", "stop", "continue"] },
      "subagent_id": { "type": "string" },
      "message": { "type": "string" }
    }
  }
}
```

### 5.2 策略

- 只读角色：`scout/planner/reviewer` → `--tools read,grep,find,ls` + `--no-mcp`。
- worker：继承父工具；不自动获得新工具。
- orchestrator：可再委派，但 `CORTEX_SUBAGENT_DEPTH < max`；默认 max=2。
- output_schema：父校验；失败一次修正；保留 `raw` + `schema_valid/schema_errors`。
- worktree：`git worktree add` 临时目录；子进程 cwd 指向；结果返回 patch/commit；清理。
- durable：`<stateDir>/subagents.json` 或 SQLite；状态 queued/running/completed/failed/interrupted；崩溃不假装运行；结果在父 turn 间投递。
- 预算：max concurrent 4、max depth 2、per-child timeout 300s、output cap 50K。
- 清理：stdin end + SIGTERM + SIGKILL；进程组。

### 5.3 调用方

- runtime `subagent` 工具；
- core `/api/subagents/status`（已有）。
- 测试：`scripts/test-subagent-policy.mjs`（纯函数策略测试）+ 手动 mock child。

---

## 6. Kanban（后续）

### 6.1 Schema（初版）

```sql
CREATE TABLE tasks (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, body TEXT,
  assignee TEXT, status TEXT NOT NULL,
  priority INTEGER DEFAULT 0,
  workspace_kind TEXT DEFAULT 'scratch',
  workspace_path TEXT, branch TEXT,
  run_id TEXT, goal_mode INTEGER DEFAULT 0,
  claim_lock TEXT, claim_expires INTEGER,
  worker_pid INTEGER, worker_started_at INTEGER,
  consecutive_failures INTEGER DEFAULT 0,
  block_kind TEXT, created_at INTEGER, updated_at INTEGER
);
CREATE TABLE task_links (parent_id TEXT, child_id TEXT, PRIMARY KEY(parent_id,child_id));
CREATE TABLE task_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, author TEXT, body TEXT, created_at INTEGER);
CREATE TABLE task_events (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, run_id TEXT, kind TEXT, payload TEXT, created_at INTEGER);
CREATE TABLE task_runs (id INTEGER PRIMARY KEY AUTOINCREMENT, task_id TEXT, profile TEXT, status TEXT, started_at INTEGER, ended_at INTEGER, summary TEXT, error TEXT);
```

### 6.2 API

```js
createKanbanStore({ dbPath }) -> {
  createTask(...), getTask(id), listTasks(filter), link(parent, child),
  claim(taskId, { ttlMs, owner }), complete(taskId, { summary }), block(taskId, {reason}),
  comment(taskId, {author, body}), listComments(taskId), events(taskId)
}
createKanbanDispatcher({ store, spawnWorker, now, tickMs }) -> {
  tick(): DispatchResult; start(); stop();
}
```

- 卡片执行：`spawnWorker` → core `runTaskOnEngine` 或 run 引擎；`run_id` 回写。
- 状态：triage/todo/ready/running/blocked/review/done/archived。
- 依赖：所有 parent `done` 才 promote。
- 双 claim：SQLite 事务 + claim_lock/expires。
- 崩溃：PID + start fingerprint；stale reclaim。
- 第一版单 board、单机。

---

## 7. Frontend contracts（后续）

### 7.1 Profile

- `GET /api/profiles` → `ProfileInfo[]`。
- `POST /api/profiles` `{id, description?, model?}`。
- `DELETE /api/profiles/:id` `{confirm}`。
- WS `profile` 字段；切换后重建 engine/session。
- Store：`useProfileStore`（currentProfile, profiles, switchProfile, create, remove）。

### 7.2 Metrics

- `usage_update` 增加：
  - `cacheRead`, `cacheWrite`, `input`, `promptTokens`, `compactionCount`, `lastCompactionTokensBefore/After`, `compactionBlockReason`.
- UI：
  - cache 命中率 = cacheRead / (cacheRead + cacheWrite + input)；
  - 无数据时“未报告”；
  - 压缩次数/最近一次/触发原因。

### 7.3 Board/Bots

- API 未定前不写孤儿 UI；先做只读列表/占位，等 server API 交付。

---

## 8. 事件/日志契约

| 事件 | 生产者 | 消费者 | 必填字段 |
| --- | --- | --- | --- |
| `usage_update` | engine/core | 前端 | input/output/cacheRead/cacheWrite/promptTokens |
| `compaction_attempt` | ContextEngine | core/log/UI | phase/trigger/status/method/tokensBefore/tokensAfter/failureClass |
| `memory_write` | memory tool | core/log | target/action/size/staged |
| `session_search` | extension | core | query/sessionId/hits/ms |
| `subagent_status` | subagent | core/UI | id/role/status/group/parentSession |
| `kanban_event` | board | UI | taskId/kind/payload |

所有日志不得包含：API key、token、密码、完整用户消息（除非显式调试开关）。

---

## 9. 集成检查清单（每个模块）

- [ ] 导出接口与本文一致。
- [ ] 有真实调用方（core/extension/runtime/UI），不是孤立文件。
- [ ] 有单测 + 一个集成/失败场景。
- [ ] 失败有可诊断错误，不静默吞。
- [ ] 不写错 Profile/路径。
- [ ] feature flag/回滚路径。
- [ ] 更新 `AGENT-REFORM-EXECUTION.md` 状态表。
- [ ] 文件头注明来源（如复制/改写 Hermes MIT）。
