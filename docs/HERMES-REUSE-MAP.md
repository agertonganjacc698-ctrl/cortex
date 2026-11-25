# Hermes Reuse Map (Cortex Agent Reform)

> Status: research / porting map. No code in this repo was changed to produce it.
> Owner: Agent G (WP-0b).
> Source pin: `NousResearch/hermes-agent` commit `25a1302eacb563c59eb3b7454c1a53f8c89f274c`.
> Local research copies: `/tmp/hermes-src` (supplied partial), `/tmp/hermes-missing` (supplied fetch),
> `/tmp/hermes-extra` (additional files fetched from the same commit while writing this map).
> Those directories are disposable. Use the GitHub URL + path + symbol names below as the durable
> reference; re-fetch the exact commit if needed.

This document answers one question for every reform work package:

> What can a future Cortex agent copy or adapt from Hermes, what must be rewritten, where does it go
> in Cortex, and what must be verified?

It is not a plan and it does not authorize edits. Follow
`docs/AGENT-REFORM-MASTER-PLAN.md`, `docs/AGENT-REFORM-EXECUTION.md` (section 5 copy policy), and
`docs/AGENT-REFORM-WIRING.md` (contracts).

---

## 0. Decision vocabulary

| Label | Meaning |
| --- | --- |
| **COPY** | Verbatim or near-verbatim text/SQL/constants/JSON schema. Keep the source header and copyright notice. |
| **ADAPT** | Copy the structure, prompt wording, or pure logic, but rename tools, paths, events, roles, and data shapes for Cortex. |
| **REWRITE** | Reimplement the algorithm/interface in TypeScript or JavaScript. Do not paste Python. |
| **BORROW** | Learn the product behavior/UX only. No source text or code. |
| **SKIP** | Do not implement. |

The Hermes implementation language is Python. Cortex core is Node `.mjs` and the PI runtime is
TypeScript. There is no Python bridge in Cortex and none should be added for this reform.

---

## 1. License and provenance

### 1.1 Licenses

| Source | License | Copyright line |
| --- | --- | --- |
| Root repository (`agent/`, `tools/`, `hermes_cli/`, `persistence/`, `plugins/`, `website/`) | MIT | `Copyright (c) 2025 Nous Research` |
| `apps/desktop/src/plugins/hermes-bots/` | MIT (separate LICENSE in that directory) | `Copyright (c) 2026 Nous Research` |
| Any file under `optional-skills/` or third-party `plugins/*` with its own LICENSE | Check before copying; some are third-party | Varies |

The root MIT text is:

```text
MIT License

Copyright (c) 2025 Nous Research

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### 1.2 Required source header for copied/adapted material

Put this at the top of every file that contains copied SQL, prompt text, constants, or adapted logic:

```text
Ported/adapted from NousResearch/hermes-agent
commit 25a1302eacb563c59eb3b7454c1a53f8c89f274c
Copyright (c) 2025 Nous Research (MIT).
See THIRD_PARTY_NOTICES.md for the full license text.
```

For files derived from `apps/desktop/src/plugins/hermes-bots/`, use `Copyright (c) 2026 Nous Research`
and note the separate plugin LICENSE.

If Cortex distributes binaries, add the full MIT text to a `THIRD_PARTY_NOTICES.md` (or equivalent)
so the notice travels with the product. Keeping the header only in source is not enough for a binary
distribution.

### 1.3 Copy policy in one line

**Copy SQL, prompt text, constants, JSON schemas, and pure TS/React patterns. Rewrite every Python
implementation. Never copy Claude Code source of any kind.**

---

## 2. Reuse map at a glance

| Work package | Hermes source | Decision | Copyable assets | Cortex target | Main risk |
| --- | --- | --- | --- | --- | --- |
| Kanban store/dispatcher | `hermes_cli/kanban_db.py`, `kanban_db_dispatch.py` | REWRITE + COPY schema/constants | SQL schema, status/block/workspace constants, claim/reclaim algorithm, event names | `server/kanban-store.mjs`, `server/kanban-dispatcher.mjs` | double claim, PID reuse, split brain with run engine |
| ContextEngine | `agent/context_engine.py`, `context_compressor*.py` | REWRITE + COPY constants/prompts | interface semantics, thresholds, lean tail, anti-thrash, summary template, fallback text, telemetry fields | `runtime/.../core/context-engine/` | cache churn, thrash, lost user instruction |
| Memory | `tools/memory_tool.py`, `memory_tool_store.py`, `threat_patterns.py` | REWRITE + COPY schema/prompts/caps | tool description/schema, cap values, delimiter, snapshot render, scan patterns, staging/pin | `server/memory-store.mjs`, `server/extensions/cortex-memory.js` | data loss, prompt injection, Unicode caps |
| Session search | `tools/session_search_tool.py`, `persistence/sqlite/_schema_ddl.py` | REWRITE + COPY FTS DDL/rules/schema | FTS5 table shape, hidden/demoted rules, caps, tool schema | `server/session-search.mjs`, `server/extensions/cortex-session-search.js` | index drift, duplicate messages, profile leakage |
| Profiles | `hermes_cli/profiles.py`, `hermes_constants.py` | REWRITE + COPY rules | name regex, reserved names, identity markers, directory layout, double-writer warning | `server/profiles.mjs` | path traversal, migration, two writers |
| Bot Mode | `apps/desktop/src/plugins/hermes-bots/*`, docs | ADAPT pure TS + REWRITE UI/backend | group prompt text, round/mention/hold logic, room contract shape, durable send journal | `src/components/bots/**`, server room store | plugin SDK mismatch, message loss/duplication, loops |
| Goals | `hermes_cli/goals.py`, `goal_command.py` | REWRITE + COPY prompts/constants | contract/judge/gate/subgoal/wait prompts, verdict JSON, fail-open rules | run engine (`run-store`, `run-executor`, `run-verifier`) | false completion, judge cost, gate shell risk |
| Security | `SECURITY.md`, `agent/tool_guardrails.py`, `agent/file_safety.py` | REWRITE + COPY constants/patterns | guardrail thresholds, tool categories, credential path lists, invisible-Unicode scan | runtime guardrails/core + approval | false positives, symlink/case bypass, not a boundary |
| Learning | `agent/background_review.py`, `learn_prompt.py`, `curator.py` | REWRITE + COPY prompts/constants | memory review prompt, `/learn` standards, curator deterministic rules | core + extensions + skills | unattended deletes, injection from sources, cost |
| Subagent v2 | `tools/delegate_tool*.py`, `delegation_output_schema.py` | REWRITE + COPY contract text/rules | output contract block, blocked tools, role/depth rules, action semantics | `server/extensions/cortex-subagent.js`, `server/subagent-store.mjs` | schema validation, worktree leakage, orphan children |
| Prompt cache | `agent/prompt_caching.py`, `prompt_cache_lifecycle/*` | **SKIP** | None (metrics/UI only) | `src/lib/cortexEngine.ts`, settings UI | double cache planners |
| Claude Code | Official docs only | **SKIP source** | Behavior ideas only | clean-room tests | legal/evidence risk |

---

## 3. Kanban: SQL schema and dispatcher

### 3.1 Source and license

| Path | What it contains |
| --- | --- |
| `hermes_cli/kanban_db.py` | `SCHEMA_SQL` (tables/indexes), `VALID_BLOCK_KINDS`, `VALID_WORKSPACE_KINDS`, `DEFAULT_CLAIM_TTL_SECONDS`, `recompute_ready()`, `claim_task()`, `claim_review_task()`, `_claim_and_open_run()`, `complete_task()`, `block_task()`, `request_review()`, event append helpers |
| `hermes_cli/kanban_db_dispatch.py` | `DEFAULT_FAILURE_LIMIT`, `DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS`, `DispatchResult`, `dispatch_once()`, `_dispatch_once_locked()`, `_dispatch_lane_task()`, `check_respawn_guard()`, `_run_reclaim_phase()`, `_default_spawn()` |
| `hermes_cli/kanban_workflow.py` | `DEFAULT_WORKFLOW`, `DEFAULT_STATUSES`, manual move matrix, `BLOCK_RECURRENCE_LIMIT` consumer |
| `hermes_cli/kanban_worker_env.py` | worker environment allowlist philosophy |
| `hermes_cli/kanban_ops.py` | dispatcher CLI/telemetry shapes (not a runtime dependency) |
| `website/docs/user-guide/features/kanban.md` | behavior contract, workspace semantics, worker lifecycle |

MIT, root copyright.

### 3.2 Directly copyable

**SQL schema (trim before use).** Copy these tables and indexes from `SCHEMA_SQL`:

- `tasks`
- `task_links`
- `task_comments`
- `task_events`
- `task_runs`
- `idx_tasks_status`, `idx_links_child`, `idx_links_parent`, `idx_comments_task`, `idx_events_task`,
  `idx_runs_task`, `idx_runs_status`

Do **not** copy `task_attachments` or `kanban_notify_subs` in v1. They are gateway/desktop features
Cortex does not need yet. Keep them as a future migration if attachments or notifications are added.

Recommended Cortex v1 `tasks` columns (from Hermes, trimmed):

```text
id, title, body, assignee, status, priority,
created_by, created_at, started_at, completed_at,
workspace_kind, workspace_path, branch_name,
project_id, claim_lock, claim_expires, tenant, result,
idempotency_key, consecutive_failures,
worker_pid, worker_started_at, last_failure_error,
max_runtime_seconds, last_heartbeat_at, current_run_id,
skills, model_override, provider_override, reasoning_effort,
max_retries, goal_mode, goal_max_turns, session_id,
block_kind, block_recurrences
```

Keep `worker_pid`/`worker_started_at` nullable even if v1 runs cards in-process. They are useful if a
future dispatcher spawns a real worker process.

`task_runs` is the per-attempt history table. Keep it even if `tasks.current_run_id` is a run-engine
id rather than a local integer: it records retries, crash/reclaim, summaries, and errors.

**Constants (copy values, re-type in JS):**

| Constant | Value | Meaning |
| --- | --- | --- |
| `DEFAULT_FAILURE_LIMIT` | `2` | consecutive non-success attempts before auto-block |
| `DEFAULT_CLAIM_TTL_SECONDS` | `15 * 60` | claim lease |
| `DEFAULT_CLAIM_HEARTBEAT_MAX_STALE_SECONDS` | `60 * 60` | wedged-worker detection |
| `DEFAULT_CRASH_GRACE_SECONDS` | `30` | crash detection grace |
| `RECLAIM_DEFER_GRACE_SECONDS` | `120` | live worker gets more time before reclaim |
| `TERMINAL_WORKER_REAP_GRACE_SECONDS` | `120` | worker may finish final turn after terminal call |
| `DEFAULT_RATE_LIMIT_COOLDOWN_SECONDS` | `300` | quota/rate-limit requeue cooldown |
| `_RESPAWN_GUARD_SUCCESS_WINDOW` | `3600` | recent completed run blocks duplicate spawn |
| `_RESPAWN_GUARD_PR_WINDOW` | `86400` | recent PR URL blocks duplicate implementation |
| `BLOCK_RECURRENCE_LIMIT` | `2` | same-kind re-block escalates to `triage` |
| `_PROTOCOL_VIOLATION_FAILURE_LIMIT` | `3` | worker protocol violations before failure |
| `KANBAN_ATTACHMENT_MAX_BYTES` | `25 * 1024 * 1024` | attachment cap (future) |
| `DERIVED_MAX_IN_PROGRESS_FLOOR` / `CEILING` | `2` / `8` | memory/CPU-derived default concurrency |
| `KANBAN_RATE_LIMIT_EXIT_CODE` / terminal provider exit | `75` / `78` | worker exit classification |
| dispatch interval | `60s` default | one tick |
| `VALID_BLOCK_KINDS` | `dependency`, `needs_input`, `capability`, `transient` | typed blocking |
| `VALID_WORKSPACE_KINDS` | `scratch`, `worktree`, `dir` | workspace isolation |

**Statuses and manual moves.** Copy the workflow shape from `DEFAULT_WORKFLOW`:

```text
triage -> todo, ready
todo -> triage, scheduled, ready
scheduled -> triage, todo, ready
ready -> triage, todo, scheduled, blocked, review, done
running -> triage, todo, scheduled, ready, blocked, review, done
blocked -> triage, todo, scheduled, ready, done
review -> triage, todo, ready, done
done -> triage, todo, ready
archived -> triage, todo, ready
```

**Important discrepancy:** the current Hermes workflow has a `scheduled` column, but
`docs/AGENT-REFORM-WIRING.md` lists only
`triage/todo/ready/running/blocked/review/done/archived`. Pick one. Recommendation for v1: keep the
Cortex plan's eight statuses and drop `scheduled` (scheduled tasks already exist in Cortex), or keep
`scheduled` and update the wiring contract before implementation. Do not let the SQL/status enum and
the UI disagree.

**Claim/reclaim algorithm.** The CAS is directly translatable:

```sql
UPDATE tasks
   SET status = 'running',
       claim_lock = ?,
       claim_expires = ?,
       started_at = COALESCE(started_at, ?)
 WHERE id = ?
   AND status = 'ready'
   AND claim_lock IS NULL
   AND (? IS NULL OR assignee = ?)
```

Then insert a `task_runs` row, set `tasks.current_run_id`, and append a `claimed` event in the same
transaction. In Node use `db.exec('BEGIN IMMEDIATE')` / `COMMIT` / `ROLLBACK`; `node:sqlite` has no
implicit transaction helper.

**Reclaim order** (from `_run_reclaim_phase`):

1. reap worker zombies / terminal workers;
2. release stale claims;
3. reconcile orphaned `running` rows;
4. detect stale running tasks;
5. detect crashed workers;
6. enforce `max_runtime_seconds`;
7. `recompute_ready()` (promote `todo`/`blocked` whose parents are `done`/`archived`).

**Respawn guard priority** (from `check_respawn_guard`):

1. `infrastructure_cooldown`
2. `rate_limit_cooldown`
3. `blocker_auth` (quota/auth/429/403/invalid key)
4. `recent_success` (ready lane only)
5. `active_pr` (ready lane only)

**Worker lifecycle tool names** worth keeping identical so prompts/skills transfer:

`kanban_show`, `kanban_list`, `kanban_create`, `kanban_link`, `kanban_unlink`,
`kanban_complete`, `kanban_request_review`, `kanban_request_changes`, `kanban_block`,
`kanban_unblock`, `kanban_heartbeat`, `kanban_comment`, `kanban_attach`, `kanban_attach_url`,
`kanban_attachments`.

For Cortex v1, implement the subset needed by the dispatcher and UI:
`kanban_show`, `kanban_list`, `kanban_create`, `kanban_link`, `kanban_complete`,
`kanban_request_review`, `kanban_request_changes`, `kanban_block`, `kanban_unblock`,
`kanban_heartbeat`, `kanban_comment`.

### 3.3 Must be rewritten (Python -> JS)

- `sqlite3` connection/dataclass row mapping -> `node:sqlite` `DatabaseSync` + plain objects.
- Python `contextlib` transactions -> explicit `BEGIN IMMEDIATE`/`COMMIT`/`ROLLBACK`.
- `subprocess.Popen`, `start_new_session`, `systemd`, `os.kill`, `/proc`, PID start-time
  fingerprints -> Node child process / process group, and/or in-process run execution.
- `hermes_cli.profiles.resolve_profile_env`, `build_subprocess_env`, secret scrubbing -> Cortex
  `ProfileContext` + explicit env allowlist.
- `gateway`/`dashboard`/board multiplexing, `kanban_notify_subs`, attachment storage ->
  out of scope for v1.
- `hermes kanban` CLI -> Cortex HTTP API and UI.

### 3.4 Cortex target and interface

Target files:

- `server/kanban-store.mjs`
- `server/kanban-dispatcher.mjs`
- optional `server/kanban-tools.mjs` for the `kanban_*` tool schemas/handlers

Follow `docs/AGENT-REFORM-WIRING.md` section 6. Recommended exports:

```js
createKanbanStore({ dbPath }) -> {
  createTask(input), getTask(id), listTasks(filter), link(parentId, childId),
  unlink(parentId, childId), claim(taskId, { ttlMs, owner }), claimReview(taskId, {...}),
  heartbeat(taskId, { owner }), complete(taskId, { summary, result, runId }),
  requestReview(taskId, { summary }), requestChanges(taskId, { reason }),
  block(taskId, { reason, kind }), unblock(taskId), comment(taskId, {...}),
  listComments(taskId), events(taskId, { afterId }), close()
}

createKanbanDispatcher({ store, spawnWorker, now, tickMs }) -> {
  tick(): DispatchResult, start(), stop()
}
```

`spawnWorker(task, workspace)` should be injected by core. The recommended v1 implementation is
**not** a detached OS worker. It should:

1. create a Cortex run via the run engine (`run_id`);
2. write `run_id` onto the card;
3. let the run engine execute and verify;
4. map run state back to card state.

This preserves the master plan's rule: Kanban is a board/dispatcher, not a second run engine.

### 3.5 Adaptation notes

- **Profile scope:** `assignee` is a `ProfileContext.id`. Before claim, verify the profile exists.
  Workers must use the assignee profile's `agentDir`, `sessionDir`, `memoryDir`, `stateDir`, and
  `auth.json`; never the dispatcher's own credentials.
- **Paths:** the master plan's v1 is a single board shared across profiles at
  `~/.cortex/kanban.db`; `assignee` is the profile id. If a per-profile board is chosen instead,
  use `<stateDir>/kanban.db` and make the UI explicit that the board is not cross-profile. Do not
  silently mix both models. Workspaces:
  - `scratch`: `<stateDir>/kanban/workspaces/<taskId>/`, deleted on completion;
  - `dir:<absolute>`: shared directory, preserved, must be absolute;
  - `worktree`: `git worktree add` under the project, preserved, branch `wt/<taskId>`.
- **Timestamps:** Hermes uses epoch **seconds** everywhere. Cortex uses `Date.now()` milliseconds.
  Pick one for the board DB. Recommendation: store epoch **milliseconds** and convert Hermes
  constants (`ttlSeconds * 1000`), or store seconds and convert at the API edge. Never mix.
- **IDs:** Hermes `_new_task_id()` is `t_` + 4 hex bytes. Use
  `crypto.randomBytes(4).toString('hex')`. Idempotency belongs in `idempotency_key`, not in id
  uniqueness.
- **Env markers:** set `CORTEX_SESSION_SOURCE=kanban`, `CORTEX_KANBAN_TASK`,
  `CORTEX_KANBAN_BOARD`, `CORTEX_KANBAN_RUN_ID`, `CORTEX_KANBAN_CLAIM_LOCK`, `CORTEX_PROFILE`.
  Do not copy `HERMES_*` names into Cortex.
- **Env allowlist:** Hermes' `kanban_worker_env.py` is an allowlist, not a scrub. Cortex's current
  `taskEngineEnv()` spreads `process.env`; for Kanban workers, build an allowlist that includes only
  host plumbing plus the assignee profile's own credentials. Do not inherit the dispatcher's API
  keys.
- **Single writer:** one dispatcher per board. Use an in-process mutex plus a SQLite
  `BEGIN IMMEDIATE` write transaction. If a future detached worker exists, add a board-level
  `.lock` file with stale-owner detection. Hermes' non-blocking dispatch tick lock is a useful
  reference, but Node has no built-in `flock`.
- **Run id type:** Hermes `tasks.current_run_id` is an INTEGER local `task_runs.id`. Cortex's
  run-engine id may be a string. Either add a separate `run_id TEXT` (recommended; wiring already
  has it) and keep `task_runs.id INTEGER` as the attempt row, or change the column type. Never
  coerce a string run id into an integer.
- **Circuit breaker:** `consecutive_failures` resets only on successful completion, never on spawn.
  Respect `max_retries` first, then dispatcher `failure_limit`, then `DEFAULT_FAILURE_LIMIT`.
- **Block recurrence:** a task re-blocked for the same kind after unblock increments
  `block_recurrences`; at `BLOCK_RECURRENCE_LIMIT` route to `triage`, do not keep looping.
- **Review lane:** a `review` card is a separate run with its own `task_runs` row. Never let a
  reviewer run become an implementation run; record `source_status=review` on the claim event.
- **Event names:** keep Hermes event names where they fit (`claimed`, `promoted`, `claim_rejected`,
  `dependency_wait`, `reclaimed`, `gave_up`, `terminal_worker_reaped`, `skipped_nonspawnable`,
  `respawn_guarded`, `rate_limited`, `assigned`). They are useful for UI/logs and map cleanly to
  `kanban_event` in the wiring contract.
- **No gateway:** drop `kanban_notify_subs`, multiplexed boards, and gateway route ownership.

### 3.6 Risk and verification

Risks:

- double claim under two dispatchers or a stale lock;
- PID reuse / zombie worker reaping (if a worker process model is used);
- two state machines (card status vs run status) disagreeing;
- scratch workspace deletion losing deliverables;
- `worktree` cleanup/pruning a user's branch;
- SQLite busy/WAL checkpoint stalls;
- profile credential leakage through inherited env;
- stuck cards after a crash between claim and run creation.

Verification:

- two concurrent `claim()` calls: exactly one wins;
- expired claim: task returns to `ready`/`review` and a new run is created;
- crash between claim and spawn: startup reconciliation returns the card to a runnable state;
- failure limit: after N failures card auto-blocks with `gave_up` and last error;
- parent gating: child cannot be claimed while a parent is `todo`/`blocked`;
- review lane: reviewer run gets `source_status=review`; crash returns to `review`, not `ready`;
- per-profile cap: one assignee cannot exceed its limit while another has headroom;
- scratch cleanup: declared artifacts survive; undeclared files are removed;
- run mapping: run completed/failed/blocked/awaiting_review maps to exactly one card status.

---

## 4. ContextEngine: interface and compression policy

### 4.1 Source and license

| Path | Reference value |
| --- | --- |
| `agent/context_engine.py` | `ContextEngine` ABC, method semantics, default fields, status shape |
| `agent/context_compressor.py` | default implementation, thresholds, anti-thrash, summary/fallback, prune orchestration |
| `agent/context_compressor_tail.py` | lean tail budget, stale tool result demotion stub |
| `agent/context_compressor_prune.py` | proactive tool-result prune, cold-cache gate, stub formats |
| `agent/context_compressor_summary.py` | summary dispatch/cancellation |
| `agent/context_compressor_window.py` | protected head/tail window planning |
| `agent/context_compressor_durable.py` | durable guard state (reference only) |
| `agent/context_compressor_telemetry.py` | content-free telemetry fields |
| `agent/context_compressor_prellm.py` | pre-LLM skip and summary-model bench |
| `agent/conversation_compression*.py` | commit/lease/fence/archive machinery (NOT to port) |
| `plugins/context_engine/__init__.py` | plugin discovery (NOT needed in v1) |
| `website/docs/developer-guide/context-compression-and-caching.md` | behavior overview |

MIT, root copyright.

### 4.2 Directly copyable

**Interface semantics.** Copy the method names and meanings into `types.ts`:

- `update_from_response(usage)`
- `should_compress(prompt_tokens)` / `should_compress_info(prompt_tokens) -> (bool, reason)`
- `compress(messages, current_tokens, focus_topic, force, memory_context)`
- `prune_tool_results_only(messages, current_tokens, cold_cache, turn_start) -> (messages, n_pruned)`
- `select_context(request_messages, conversation_messages, budget_tokens) -> messages | null`
- `on_turn_complete(messages, usage, ...)`
- `on_session_start/end/reset`
- `get_tool_schemas()` / `handle_tool_call()`
- `clone_for_agent()` / `update_model(...)`
- `get_status()` fields: `last_prompt_tokens`, `threshold_tokens`, `context_length`,
  `usage_percent`, `compression_count`

The wiring contract's TS interface is the authoritative shape. The ABC adds useful semantics:
`select_context` is request-only and must never mutate persisted transcript state; `on_turn_complete`
is best-effort; `get_status` must clamp the `-1` "awaiting real usage" sentinel to 0.

**Constants and thresholds (copy values, re-type in TS):**

| Constant | Value | Notes |
| --- | --- | --- |
| `ContextCompressor.threshold_percent` | `0.50` | operational default in `__init__` |
| `_SMALL_CTX_WINDOW_LIMIT` | `512_000` | not 128K; see discrepancy below |
| `_SMALL_CTX_THRESHOLD_PERCENT` | `0.75` | raise-only floor below 512K |
| `_MIN_CTX_TRIGGER_RATIO` | `0.85` | cap when the minimum-context floor binds |
| `protect_first_n` | `3` | non-system head messages kept verbatim |
| `protect_last_n` | `20` | compressor default (ABC says 6) |
| `min_tail_user_messages` | `1` | always keep at least one real user turn |
| `_MAX_TAIL_MESSAGE_FLOOR` | `8` | tail message floor |
| lean tail | `2.5%` of window | `min(25K, int(window * 0.025))`, floor `10K` |
| `TAIL_MAX_CONTEXT_FRACTION` | `0.20` | tail cannot exceed 20% of window |
| `TAIL_MAX_THRESHOLD_FRACTION` | `0.50` | tail held to 50% of trigger |
| `_LEAN_USER_MESSAGES_BUDGET_CHARS` | `24_000` | verbatim user messages section |
| `_LEAN_USER_MESSAGE_MAX_CHARS` | `4_000` | per user message |
| `_LEAN_ANCHOR_BUDGET_CHARS` | `7_000` | mechanical anchors |
| `_LEAN_SESSION_LOG_BUDGET_TOKENS` | `4_000` | session log section |
| `_SUMMARY_RATIO` | `0.20` | summary target ratio |
| `_MIN_SUMMARY_TOKENS` | `2_000` | summary floor |
| `_SUMMARY_TOKENS_CEILING` | `10_000` | summary ceiling |
| `_SUMMARY_INPUT_MAX_CHARS` | `160_000` | summarizer input cap |
| `_PRUNE_MIN_CHARS` | `200` | results below this never pruned |
| `_COLD_CACHE_MIN_RECLAIM_TOKENS` | `16_000` | cold-cache prune gate |
| `_LEAN_TAIL_DEMOTE_MIN_CHARS` | `1_500` | demote stale tail tool results |
| `_LEAN_TAIL_KEEP_TOOL_ROUNDS` | `6` | recent tool rounds kept |
| anti-thrash trip | `2` ineffective compactions | `_ineffective_compression_count >= 2` |
| anti-thrash recovery | `300s` | then one probe; counter drops to 1 |
| structural no-op backoff | `300s` | not an ineffective strike |
| summary-failure cooldown | `600s` | flat `_SUMMARY_FAILURE_COOLDOWN_SECONDS` |
| timeout cooldown ladder | `60s, 300s, 900s` | `_TIMEOUT_COOLDOWN_LADDER` |
| memory context cap | `6_000` chars | head `4_000`, tail `1_500` |

**Prompt text.** The following are copyable, with `Hermes`/tool names adapted:

- `SUMMARY_PREFIX` (the `[CONTEXT COMPACTION — REFERENCE ONLY]` handoff header).
- The structured summary template in `_summary_template_sections`:
  `## Historical Task Snapshot`, `## Goal`, `## Constraints & Preferences`,
  `## Completed Actions`, `## Active State`, `## Blocked`, `## Key Decisions`,
  `## Errors & Fixes`, `## Resolved Questions`, `## Relevant Files`, `## Critical Context`,
  `## Pruned Skills`, plus the `[SKILL_PRUNED: ...]` rule.
- The iterative-update instructions ("PRESERVE all existing information...", numbered actions,
  move items from In Progress to Completed, update Historical Task Snapshot).
- The deterministic fallback summary text in `_deterministic_fallback_summary`: recovered goal,
  constraints, completed actions, active state, blocked, key decisions, resolved questions,
  relevant files, last dropped turns, critical context.
- The tool-result prune placeholder: `[Old tool output cleared to save context space]`.
- The demoted tail stub:
  `[<tool> output demoted at compaction — <N> chars preserved in session history. Recover with session_search(query=..., session_id='...')]`.
- The terminal stub format in `context_compressor_prune.py` (`[terminal] ran ... -> exit ...`).
- The skill safety rule and `[SKILL_PRUNED: ...reload with skill_view(...)]` marker.

**Telemetry field names.** Copy the content-free attempt shape from
`context_compressor_telemetry.py`: `event`, `attempt_id`, `session_id`, `trigger_source`,
`overflow_reason`, `main_provider`, `main_model`, `main_context_limit`,
`current_estimated_tokens`, `effective_threshold`, `protected_head_tokens`,
`protected_tail_tokens`, `middle_window_tokens`, `prellm_skip_count`, `aux_prompt_tokens`,
`aux_output_reservation`, `aux_provider`, `aux_model`, `effective_aux_context`, `fit_margin`,
`chunking`, `chunk_count`, `total_duration_ms`, `aux_call_duration_ms`, `queue_wait_ms`,
`prompt_build_ms`, `time_to_first_progress_ms`, `summary_generation_ms`, `commit_ms`,
`fallback_used`, `commit_status`, `split_status`, `failure_class`, `method`, `items_dropped`,
`messages_before`, `messages_after`, `tokens_before`, `tokens_after`, `tokens_reclaimed`,
`token_count_method`, `tool_results_pruned`, `reasoning_items_pruned`, `has_focus_topic`,
`prepared_summary`. Never record message text or secrets.

### 4.3 Must be rewritten

- The entire Python `ContextCompressor` orchestration: protected head/tail selection, window
  planning, summary call, commit/fence/lease, archive/checkpoint, durable state, plugin discovery.
- `conversation_compression*.py` (20+ modules): do not port. Cortex has its own session JSONL and
  compaction entry. Implement only the policy needed by `CortexCompressor`.
- `clone_for_agent` / plugin-selected engines: v1 uses one configured engine, no plugin system.
- `handle_tool_call` context-engine tools: skip unless a concrete need appears.

### 4.4 Cortex target and interface

Target files (per wiring):

```text
runtime/packages/coding-agent/src/core/context-engine/
  types.ts
  legacy-compressor.ts
  cortex-compressor.ts
  index.ts
```

Call sites:

- `runtime/packages/coding-agent/src/core/agent-session.ts`
  - `_exceedsCompactionThreshold` -> `engine.shouldCompress(...)`
  - `_compactBeforeNextAssistantResponse` -> `engine.compress(...)`
  - manual `/compact` -> `engine.compress({ phase: "manual", force: true })`
  - `_runAutoCompaction` -> engine call + existing events
- `runtime/packages/coding-agent/src/core/settings-manager.ts` -> `compaction.engine = "legacy" | "cortex"`

`LegacyCompressor` must wrap the existing `shouldCompact`/`compact` byte-for-byte. Default is
`legacy` until acceptance. `CortexCompressor` implements the policy.

### 4.5 Adaptation notes

- **Types:** Cortex uses `AgentMessage` (roles include `user`, `assistant`, `toolResult`,
  `bashExecution`, `custom`, `branchSummary`, `compactionSummary`), not OpenAI-format dicts.
  Do not port Hermes' `role: "tool"` assumptions. Token estimation must use the runtime's usage
  first, then a chars/token estimate.
- **Threshold decision:** the master plan says `0.60` default and a `<128K` floor of `0.75`.
  Hermes source says `0.50` default and a `<512K` floor of `0.75`. These are not the same policy.
  Recommendation: use Cortex's `0.60` default and choose a floor deliberately (probably `<128K` for
  Cortex's target models), then test at 64K/128K/1M. Document the deviation in the source header;
  do not claim it is Hermes' exact default.
- **Cooldown decision:** the plan says summary cooldown `60/300/900`. Hermes has a `60/300/900`
  **timeout** ladder plus a flat `600s` summary-failure cooldown. Implement both if desired, but
  name them separately.
- **Events:** keep `session_compact` / `compaction_start` / `compaction_end`; add `engine`,
  `method`, `blockReason`, `tokensBefore`, `tokensAfter`, `failureClass`. The wiring's
  `compaction_attempt` event is the telemetry mirror; do not put content in it.
- **No mid-session prompt rewrite:** memory/skill snapshots are frozen at session start. Re-inject
  project brief/plan/memory references/loaded skills/recent files as **messages or compaction
  header**, not by rewriting `SYSTEM.md`.
- **Prune safety:** never prune the current turn (`turn_start`), never prune errors, never prune a
  tool result that is the only pointer to an artifact. Keep a recovery pointer.
- **Compression result validation:** if the compressed transcript is larger, reject the commit and
  count an ineffective strike. If the summary is empty, use deterministic fallback.
- **Feature flag:** `legacy` default; `cortex` opt-in per settings. The engine name and status must
  be observable.

### 4.6 Risk and verification

Risks:

- breaking the prompt-cache prefix by rewriting the system prompt mid-session;
- compaction thrash or silent no-progress;
- summary model outage blocking the session;
- losing the latest user instruction or project constraints;
- pruning a tool result needed later;
- token estimates diverging between provider usage and local estimates;
- context overflow retry loops.

Verification:

- `LegacyCompressor` snapshot test: output identical to current behavior.
- threshold tests at 64K, 128K, 1M windows; trigger point within target band.
- lean tail test: recent user message retained; tool call/result pairs not split.
- prune test: large old tool result becomes a stub; current turn and errors intact.
- anti-thrash: two ineffective compressions -> blocked; after 300s one probe; failure re-trips.
- summary failure: deterministic fallback exists and does not grow the transcript.
- cache invariant: system prompt bytes unchanged across a turn; compaction only breaks at the
  intended boundary.
- telemetry: success/blocked/fallback each emit one content-free event.

---

## 5. Memory: caps, prompt, tool schema, staging

### 5.1 Source and license

| Path | What it contains |
| --- | --- |
| `tools/memory_tool.py` | tool entry point, `MEMORY_SCHEMA`, write gate/staging, batch validation, `apply_memory_pending`, `MEMORY_BLOCK_HEADERS` import |
| `tools/memory_tool_store.py` | `MemoryStore`, caps `2200/1375`, `ENTRY_DELIMITER="\n§\n"`, matching, atomic write, drift guard, snapshot render, per-turn failure cap |
| `tools/threat_patterns.py` | injection/exfil/SSH/hardcoded-secret/invisible-Unicode scanner, scopes `all/context/strict` |
| `agent/memory_manager.py`, `agent/memory_provider.py` | provider lifecycle (reference only; external providers deferred) |
| `agent/system_prompt.py` | memory block injection (reference) |
| `website/docs/features/memory-system.md`, `website/docs/user-guide/features/memory.md` | behavior docs |

MIT, root copyright.

### 5.2 Directly copyable

**Tool schema and description.** `MEMORY_SCHEMA` in `memory_tool.py` is high-quality prompt text.
Copy/adapt:

- name `memory`
- description: durable facts, "injected into every future turn", one target per call, batch one
  call, cap checked on final result, when to use vs skill, what to skip, `session_search` for task
  progress.
- parameters:
  - `target`: `memory` | `user`
  - `operations`: array of `{ action: add|patch|remove, content?, old_text? }`
  - `required: ["target", "operations"]`

**Cortex wiring differs:** `docs/AGENT-REFORM-WIRING.md` also allows top-level `action`, `content`,
`old_text`. Keep the top-level shape for compatibility and advertise `operations` as the preferred
form. The handler accepts both; the schema may advertise `operations` plus the top-level fields.
Do not advertise `replace`; Hermes removed it from the model-facing action list.

**Caps and storage format:**

- `MEMORY.md` cap: `2200` characters.
- `USER.md` cap: `1375` characters.
- Entries joined by `"\n§\n"`.
- Empty entries dropped; the full delimiter is the split token (a bare `§` survives).
- Snapshot headers:
  - `MEMORY (your personal notes)`
  - `USER PROFILE (who the user is)`
- Render shape:

```text
==============================================
<header> [<used>/<limit> chars]
==============================================
<entries joined by \n§\n>
```

**Prompt text and error language.** Copy these messages/behaviors:

- add overflow: "Memory at X/Y chars; adding this entry (N chars) would exceed the limit by M chars.
  Retry as ONE operations batch..."
- missing `old_text`: return `current_entries` and `usage`, tell the model to reissue with a unique
  substring.
- patch content empty: explain that `patch` replaces a span and the rest of the entry is kept.
- ambiguous `old_text`: return the matching entries; explain it must select one entry.
- no match: return closest entries (word overlap) and a hint that `§` separates entries.
- success: `"Write saved. This update is complete — do not repeat it."`
- batch success: `"Applied N operation(s)."`.
- per-turn failure cap: after 3 failed consolidation attempts, return a terminal "stop retrying
  memory calls" result so the model answers the user.

**Matching rules:**

- exact whole-entry match wins over substring;
- typography folding: curly quotes -> straight, em/en dashes -> `-`, whitespace runs -> one space,
  literal `\n` -> space;
- multiple distinct matches -> ambiguous;
- exact duplicate entries are safe (first wins).

**Staging/pin behavior:**

- destructive ops (`remove`, `patch`, legacy `replace`) can be staged for approval;
- when staging, pin the **full matched entry** on the payload (`matched_entry`);
- at approval, apply only if that exact entry still exists; otherwise refuse and keep the pending
  record;
- a batch stages as one unit;
- background-review forks may not delete memory unattended; `add` is still allowed, destructive ops
  are staged instead of denied (so the proposal is surfaced).

**Threat patterns.** Copy `tools/threat_patterns.py` in full (MIT). It covers:
classic prompt injection, role hijack, C2/promptware vocabulary, exfiltration via curl/wget/cat,
SSH backdoor (`authorized_keys`, `~/.ssh` writes), config tampering, hardcoded secrets, and
invisible/bidi Unicode including the Unicode TAG block. Use `scope="strict"` for memory writes,
matching Hermes.

**Drift protection.** Copy the concept:

- if the file exists but cannot be read, refuse to write;
- if one entry is longer than the whole-file cap (free text appended without `§`), refuse to rewrite
  and save a `.bak`;
- atomic write: temp file + rename;
- file lock on a separate `.lock` file so the memory file can be atomically replaced.

### 5.3 Must be rewritten

- Python `MemoryStore`, `fcntl`/`msvcrt`, `ContextVar`, `Path` operations -> JS/Node.
- `hermes_constants.get_hermes_home()` -> `ProfileContext.memoryDir`.
- `tools.write_approval` integration -> Cortex approval/staging mechanism.
- `agent.memory_manager` provider lifecycle, external memory providers (Honcho/Mem0) -> deferred.
- `agent_init` wiring -> core session-start snapshot.

### 5.4 Cortex target and interface

Target files:

- `server/memory-store.mjs`
- `server/extensions/cortex-memory.js`
- files: `<profile>/memories/MEMORY.md`, `<profile>/memories/USER.md`,
  `<profile>/memories/.memory.lock`
- session snapshot: `<sessionDir>/<sessionId>.memory.md`
- env: `CORTEX_MEMORY_SNAPSHOT` points at the snapshot for debugging.

Follow wiring section 3 API:

```js
createMemoryStore({ memoryDir, limits? }) -> {
  read(target), add(target, content), patch(target, oldText, content),
  remove(target, oldText), batch(target, operations), snapshot(),
  buildEntry(target, operation), applyStaged(payload)
}
```

Tool schema: `name: "memory"`, `action: add|patch|remove|batch`, `target: memory|user`,
`content?`, `old_text?`, `operations?`. Read-only call returns entries and usage.

### 5.5 Adaptation notes

- **Character counting:** Python `len()` counts Unicode code points; JS `String.length` counts
  UTF-16 code units. Use `Array.from(text).length` (or a code-point counter) to match the cap
  semantics, especially for emoji/CJK. Store the cap in characters, not bytes.
- **Atomic write:** `fs.writeFileSync(tmp); fs.renameSync(tmp, final)` with `tmp` in the same
  directory. On Windows, rename over an existing file can fail; remove/retry or use a copy+rename
  strategy. Do not truncate the original before the temp write succeeds.
- **Locking:** Node has no `fcntl`. Use an exclusive `.lock` file opened with `wx`, containing
  `{ pid, startedAt, host }`; treat a stale lock as recoverable after a timeout. Keep the lock file
  separate from the memory file so rename works.
- **Prompt scope:** the memory snapshot is injected once per session via
  `--append-system-prompt <file>`. Mid-session writes update disk but must not rewrite the snapshot
  or `SYSTEM.md`.
- **Profile scope:** resolve `memoryDir` from `ProfileContext` per call; never use a module-level
  `~/.cortex` constant.
- **Approval:** if Cortex's approval mode is `ask`/`smart`, destructive memory ops should stage and
  return `{staged:true,pending_id}`. If `full`, apply directly. The pin must be checked at apply
  time.
- **Scan paths:** `threat_patterns.py` has Hermes-specific patterns (`hermes_env`, `hermes_config_mod`,
  `~/.hermes`). Adapt to `~/.cortex`, `CORTEX_*`, `agent/auth.json`, `models.json` as appropriate.
  Keep the pattern IDs stable where possible; tests and logs reference them.
- **Tool prompt:** the memory description mentions `skill_manage`; if Cortex v1 does not expose a
  skill-management tool, rewrite that sentence to "installed skills" or omit it. Do not advertise a
  tool that does not exist.
- **Snapshot cap:** Hermes renders both blocks without a combined cap. The wiring suggests a ~4K
  combined snapshot cap. If added, make it explicit and test that truncation cannot cut an entry in
  a way that hides a `[BLOCKED: ...]` marker.

### 5.6 Risk and verification

Risks:

- data loss from a non-atomic write or a concurrent writer;
- Unicode cap mismatch allowing overflow or rejecting valid content;
- prompt injection surviving into the system prompt;
- stale `matched_entry` applying a destructive change the approver did not see;
- memory snapshot leaking across profiles or sessions;
- model retry loops on overflow.

Verification:

- add at exact cap / cap+1: reject without truncation;
- patch with duplicate `old_text`: ambiguous, returns entries;
- remove with stale pinned entry: refused, pending preserved;
- batch remove+add at final budget: succeeds; intermediate overflow does not fail;
- scan: injection, credential, SSH key, invisible Unicode each rejected;
- snapshot: frozen at start; mid-session write changes disk but not current prompt;
- concurrency: two writers do not lose entries;
- profile isolation: two profiles never see each other's MEMORY/USER;
- atomicity: simulated write failure leaves the original file intact.

---

## 6. Session search: FTS schema, shapes, rules, caps

### 6.1 Source and license

| Path | What it contains |
| --- | --- |
| `tools/session_search_tool.py` | four shapes, hidden/demoted sources, caps, tool schema, query hints, lineage, read/scroll/browse |
| `persistence/sqlite/_schema_ddl.py` | `FTS_SQL`, `messages_fts_src`, triggers, trigram variant, legacy shape |
| `persistence/conversation/search.py` | query syntax, hit shape, filters, ordering |
| `persistence/conversation/sessions.py` | session metadata/lineage concepts (reference) |
| `website/docs/developer-guide/session-storage.md` | storage behavior |

MIT, root copyright.

### 6.2 Directly copyable

**FTS5 core schema (simplified for Cortex).** Copy the shape, not the full Hermes maintenance
machinery:

```sql
CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  title TEXT,
  source TEXT,
  started_at INTEGER,
  updated_at INTEGER
);

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL,
  role TEXT,
  content TEXT,
  entry_id TEXT,
  created_at INTEGER
);

CREATE VIRTUAL TABLE messages_fts USING fts5(
  content,
  content='messages',
  content_rowid='id'
);
```

Recommended indexes: `messages(session_id, created_at)`, `sessions(source, updated_at)`.
Trigger-based sync is optional for v1; a batch reindex after import is simpler and avoids FTS
drift. If triggers are not used, populate the index explicitly after importing rows (for external
content: `INSERT INTO messages_fts(messages_fts) VALUES('rebuild')`, or a matching row insert) and
re-run it after any full reindex. If triggers are used, copy the insert/delete/update shape from
`FTS_TRIGGERS`, but drop the Hermes `state_meta` high-water gating unless a deferred rebuild is
actually implemented.

Hermes' external-content design uses a `messages_fts_src` view that truncates tool rows to
`FTS_TOOL_CONTENT_PREFIX_CHARS = 8192` so the index matches the triggers exactly. Cortex can copy
this idea if it indexes tool output; otherwise store a bounded `content` in the indexer.

**Rules/constants:**

| Constant | Value | Use |
| --- | --- | --- |
| `_HIDDEN_SESSION_SOURCES` | `kanban`, `subagent`, `tool` | excluded from discovery/browse by default |
| `_DEMOTED_SESSION_SOURCES` | `cron` | searchable but sorted after interactive |
| `_READ_MAX_CONTENT` | `2000` chars | per-message read cap |
| `_DISCOVER_SCAN_LIMIT` | `300` | FTS rows scanned before lineage dedup |
| `_EXCLUDE_SESSION_IDS_CAP` | `20` | caller-supplied exclusion cap |
| discovery limit | default `3`, max `10` | top sessions |
| browse limit | default `10`, max `10` | recent sessions |
| scroll window | default `5`, clamp `1..20` | messages per side |
| `MAX_SEARCH_QUERY_CHARS` | `2048` | query cut |
| `FTS_TOOL_CONTENT_PREFIX_CHARS` | `8192` | tool row indexed prefix |
| `_PREVIEW_MAX_CHARS` | Hermes store constant | browse preview cap; pick a Cortex cap |

**Four shapes (copy the semantics):**

1. **Discovery**: `query` -> top-N sessions, top result fully hydrated, lower-ranked results compact
   (anchor message only). Dedupe by lineage.
2. **Scroll**: `session_id` + `around_message_id` -> window around anchor, `window` per side.
3. **Read**: `session_id` alone -> full session, or head/tail with scroll pointer.
4. **Browse**: no args -> recent sessions, excluding hidden sources and the current/compression
   root.

**Tool schema.** Copy `SESSION_SEARCH_SCHEMA` and adapt:
name `session_search`; parameters `query`, `limit`, `sort` (`newest`/`oldest`), `detail`
(`adaptive`/`full`), `after`, `before`, `exclude_session_ids`, `session_id`,
`around_message_id`, `window`, `role_filter`, `profile` (omit or restrict in Cortex v1).
Description should state: actual stored messages, no LLM, history only, inspect direct sources
first, use links/session ids.

**Hidden/demoted behavior.** Keep exactly:
- `kanban`, `subagent`, `tool` are not user history; exclude from discovery/browse.
- `cron` is searchable but demoted below interactive.
- current session lineage is skipped unless it has left live context (compression-ended, reset
  predecessor, or an in-place compacted row). For Cortex v1, a simpler rule is acceptable: exclude
  the current session id from discovery; allow explicit read/scroll.
- rewind/undo rows stay hidden; compaction-archived rows are searchable.
- discovery defaults to `user,assistant` roles; tool output is searched only when the caller passes
  a role filter such as `user,assistant,tool` or `tool`.
- query text is capped at `MAX_SEARCH_QUERY_CHARS`; blank/sanitized-empty queries match nothing.

**Query syntax.** The sanitizer rules in `persistence/conversation/search.py` are worth copying as
tests: implicit AND, quoted phrases, `AND`/`OR`/`NOT`, prefix `*`, punctuation -> whitespace,
repeated `*` collapse, leading `*` dropped, one leading/trailing operator dropped, `foo-bar` ->
quoted phrase, blank -> no matches. Do not reimplement CJK/trigram v1.

### 6.3 Must be rewritten

- Python persistence layer (`persistence/sqlite/conversation/*`) -> `node:sqlite` + JSONL import.
- Lineage resolution, cross-profile reads, redaction, title matching, adaptive hydration.
- Hermes `state_meta` FTS rebuild bookkeeping and trigram index -> skip in v1.
- `session_search` tool handler -> Cortex extension.

### 6.4 Cortex target and interface

Target files:

- `server/session-search.mjs`
- `server/extensions/cortex-session-search.js`
- DB: `<stateDir>/session-search.db`
- Index sources:
  - engine JSONL under `<sessionDir>/*.jsonl` (canonical messages, compaction entries,
    context edits);
  - `conversations.json` for UI-only/legacy sessions.

Follow wiring section 4 API:

```js
createSessionSearch({ dbPath, conversationsPath, sessionsDir }) -> {
  indexAll(), indexSession(sessionId), search({ query, sessionId, limit, before, after }),
  read({ sessionId, aroundMessageId, head, tail }), browse({ limit }), close()
}
```

### 6.5 Adaptation notes

- **Role names:** Cortex uses `toolResult`, `bashExecution`, `custom`, `branchSummary`,
  `compactionSummary`; Hermes uses `tool`. Map `toolResult` -> `tool` for role filtering and search
  display, or store the original role and filter explicitly. Do not silently drop `toolResult`.
  **Do not confuse this with the hidden session source `tool`**: that source means a session
  created by an integration/tool run, not a message whose role is tool output. Cortex needs a
  session-level `source` field for the hidden/demoted rules.
- **Content shape:** Cortex message content may be a string or an array of text/image parts. The
  indexer must flatten text parts, skip images, and bound tool output (e.g. 8K chars). Do not index
  base64.
- **Duplicate sources:** `conversations.json` and engine JSONL can both contain the same message.
  Pick one canonical source per session (recommended: engine JSONL when it exists; conversations.json
  for UI-only sessions). If both are indexed, dedupe by `(session_id, message_id/entry_id)` and
  prefer the canonical entry. Otherwise search returns duplicates.
- **Session source tagging:** Cortex sessions currently have no `source` field. Add one at session
  creation (interactive, subagent, kanban, cron, tool) or derive it from env
  (`CORTEX_SESSION_SOURCE`) / directory. Without it, hidden/demoted rules cannot work.
- **Timestamps:** store epoch milliseconds to match Cortex; Hermes constants are seconds. Convert
  `after`/`before` inputs consistently.
- **Entry ids:** use engine JSONL entry ids for `entry_id`; for conversations.json use the UI
  message id. `around_message_id` is an integer DB id, not an entry id.
- **Profile scope:** one DB per profile (`<stateDir>/session-search.db`). Do not implement the
  Hermes cross-profile `profile=` read in v1. If a link points to another profile, return a clear
  error.
- **Read cap:** 2000 chars per message; include `content_truncated` and `original_content_chars`
  so the model knows it is seeing a prefix.
- **Redaction:** Hermes redacts derived snippets and tool calls. Cortex should at least apply the
  same secret-pattern redaction used by approval/security; do not return raw credentials from old
  tool output.
- **Index failures:** DB corruption/lock -> return error, do not block chat. Core can degrade to no
  search.
- **FTS availability:** Node 26 `node:sqlite` with FTS5 is verified in this environment
  (`sqlite_version 3.53.3`, `CREATE VIRTUAL TABLE ... fts5` works).

### 6.6 Risk and verification

Risks:

- index drift/duplicate messages from two sources;
- FTS5 corruption after schema/trigger changes;
- huge tool outputs blowing up DB size;
- hidden subagent/kanban transcripts leaking into user search;
- current-session duplication;
- session JSONL schema changes breaking the indexer;
- profile crossover;
- rewind/archived visibility mistakes.

Verification:

- index 3 legacy conversations + 3 engine JSONL sessions; search finds expected hits, no duplicates;
- compressed/archived messages remain searchable;
- subagent/kanban/tool sessions absent from discovery/browse but readable by explicit id if allowed;
- cron hits sort after interactive;
- read returns max 2000 chars with truncation metadata;
- scroll window clamps 1..20; invalid anchor returns a diagnostic error;
- DB missing/corrupt: chat still works, search returns a clear error;
- reindex is idempotent (run twice, same counts);
- FTS integrity check passes.

---

## 7. Profiles: directory layout and identity rules

### 7.1 Source and license

| Path | What it contains |
| --- | --- |
| `hermes_cli/profiles.py` | directory layout, name normalization/validation, reserved names, create/clone/remove, identity markers, list |
| `hermes_constants.py` | `PROFILE_ID_RE`, `_PROFILE_IDENTITY_MARKERS`, `named_profile_has_identity`, `named_profile_is_live` |
| `website/docs/user-guide/profiles.md` | product rules, clone semantics, double-writer warning, "profile is not a sandbox" |

MIT, root copyright.

### 7.2 Directly copyable

**Name rules:**

- Hermes: `PROFILE_ID_RE = ^[a-z0-9][a-z0-9_-]{0,63}$`.
- Reserved names: `hermes`, `default`, `test`, `tmp`, `root`, `sudo`.
- Normalize: trim, lowercase; `Default` -> `default`; reject non-strings (a numeric id must not
  become `profiles/0/`).
- Refuse `.`/`..`/`/`/`\` and any name that is not the regex before using it as a path component.

**Important discrepancy:** `docs/AGENT-REFORM-WIRING.md` allows dots:
`^[a-z0-9][a-z0-9._-]{0,63}$`. Hermes forbids dots. Pick one. Recommendation: use the Hermes
regex for v1 (dots add path/URL ambiguity with little benefit), or explicitly reject `.`/`..` and
document the relaxation. Do not let two different validators exist.

**Identity markers:**

- Hermes markers: `config.yaml`, `.env`, `SOUL.md`, `profile.yaml`, `auth.json`, `state.db`.
- Cortex wiring markers: `config.json`, `auth.json`, `SYSTEM.md` at least one.
- A directory without an identity marker is not listed as a profile; a live marker-less directory
  is not silently deleted on create (fail closed and name it).

**Directory layout (Hermes):**

```text
~/.hermes/                       # default profile (HERMES_HOME)
~/.hermes/profiles/<id>/         # named profile
  config.yaml
  .env
  SOUL.md
  memories/
  sessions/
  skills/
  skins/
  logs/
  plans/
  workspace/
  cron/
  home/
  state.db
```

**Cortex layout (wiring):**

```text
default:
  home       = ~/.cortex
  agentDir   = ~/.cortex/agent
  sessionDir = ~/.cortex/sessions
  memoryDir  = ~/.cortex/memories
  skillsDir  = ~/.cortex/agent/skills
  stateDir   = ~/.cortex
named:
  home       = ~/.cortex/profiles/<id>
  agentDir   = <home>/agent
  sessionDir = <home>/sessions
  memoryDir  = <home>/memories
  skillsDir  = <home>/agent/skills
  stateDir   = <home>/state
```

**Other copyable rules:**

- `default` is the built-in profile; it always exists and cannot be created/deleted.
- One profile per agent process; never point two writers at the same home. Hermes' docs explain
  why: both load the other's memory at session start, so state compounds.
- A profile is **not** a sandbox. It isolates state, not filesystem/network access. Copy this
  warning into Cortex docs/UI.
- Clone semantics (config only, no history):
  - copy `config.yaml`, `.env` (optional), `SOUL.md`, `memories/MEMORY.md`,
    `memories/USER.md`, skills;
  - do **not** copy sessions, `state.db`, cron, checkpoints, logs, browser profiles, OAuth grants;
  - do not copy messaging channel credentials (two gateways would fight over one bot).
- Create atomically (staging directory + rename) so a concurrent scan never sees a half-built
  profile.
- Tombstone deletion: mark deleted, then remove; a stale window must not resurrect it.

### 7.3 Must be rewritten

- Python filesystem/clone/export/multiplex/wrapper logic -> `server/profiles.mjs`.
- Gateway identity (`active_profile`, wrappers in `~/.local/bin`, systemd/s6, multiplex) -> out of
  scope.
- Profile export scrubbing, clone-all, OAuth sharing -> defer.
- `hermes_constants` -> Cortex path constants / `ProfileContext`.

### 7.4 Cortex target and interface

Target: `server/profiles.mjs` per wiring section 1:

```js
createProfileRegistry({ rootDir }) -> {
  resolve(id?): ProfileContext,  // throws if missing; default always exists
  list(): ProfileInfo[],         // includes default
  create({ id, description?, model? }): ProfileContext,
  remove(id, { confirm }): void, // default protected; tombstone
  exists(id): boolean
}
```

`ProfileContext` fields: `id`, `home`, `agentDir`, `sessionDir`, `memoryDir`, `skillsDir`,
`stateDir`, `authPath`, `modelsPath`, `systemPath`, `appendSystemPath`, `isDefault`.

Callers: core WS connection, `taskEngineEnv()`, run store/tasks/subagents/kanban, UI switcher.

### 7.5 Adaptation notes

- **Default compatibility:** map `default` to the existing `~/.cortex` paths and do not move user
  data. Existing users must see no change.
- **Engine env:** replace `CORTEX_AGENT_DIR`/`PI_CODING_AGENT_DIR` with the resolved profile's
  `agentDir`; set `CORTEX_PROFILE`, `CORTEX_SESSION_DIR`, memory/skills paths.
- **State isolation:** run store, tasks, subagent store, kanban DB, session search DB, and curator
  state must use `stateDir`. A single global `CORTEX_DIR` is the bug Hermes warns about.
- **Writer lock:** at engine spawn, write `<agentDir>/engine.lock` (or `stateDir/engine.lock`) with
  pid/start time; refuse a second writer. Release on clean exit; stale lock detection on startup.
- **Auth:** v1 may share the root auth or copy static keys, but never copy OAuth refresh tokens
  (single-use tokens get revoked when both copies refresh). Document the policy.
- **UI:** Profile switcher shows list/create/model/memory/skills/sessions; default cannot be
  deleted; deletion requires confirmation and must not kill an active run.
- **No sandbox claim:** UI copy must say profiles isolate state, not filesystem/network.

### 7.6 Risk and verification

Risks:

- path traversal via a crafted profile id;
- reserved name collision with a binary or internal directory;
- data migration losing the default profile;
- two writers corrupting memory/session state;
- deleting an active profile;
- auth token duplication/revocation;
- profile-scoped path unresolved in a hot path (module-level constant).

Verification:

- invalid names (`..`, `a/b`, `A B`, empty, 65 chars, numeric) rejected;
- default resolves to existing paths and is never deletable;
- named profile create/list/remove leaves `default` untouched;
- two `resolve()` callers + engine lock: second writer refused;
- memory/skills/sessions/auth do not cross profiles;
- tombstoned profile does not reappear;
- clone excludes sessions/cron/auth tokens; config/model copied as specified.

---

## 8. Bot Mode: what is adaptable vs what is not

### 8.1 Source and license

Source: `apps/desktop/src/plugins/hermes-bots/`, MIT, separate LICENSE, copyright 2026 Nous
Research. Docs: `website/docs/user-guide/bot-mode.md` (root MIT).

Useful files at this commit:

| Path | Value |
| --- | --- |
| `group-chat.ts` | `GROUP_CHAT_MAX_ROUNDS=3`, `GROUP_CHAT_MAX_MESSAGES=10`, `GROUP_CHAT_MAX_CONTINUATIONS=2`, `GROUP_CHAT_MAX_MEMBERS=6`, history `200` messages / `32_000` chars / `8_000` per line, room log retention |
| `group-round-prompt.ts` | exact per-turn group prompt, delta format, control-frame relabeling, addressed nudge |
| `group-rounds.ts` | round-robin driver, @mention parse, member holds, stop path, user send |
| `canonical-groups.ts` | canonical room/member shapes, `MAX_ROOM_NOTES_BYTES=4096`, create/list/disband RPC shapes, tombstone |
| `canonical-group-send.ts` | durable send journal: `event_id`, `attempts`, `handedBack`, compare-and-set, retire on ACK |
| `types.ts` | Bot/roster/group domain model |
| `roster-pane.tsx`, `plugin.tsx` | UI/plugin patterns (not drop-in) |
| `website/docs/user-guide/bot-mode.md` | behavior contract |

**Stale-path warning:** the supplied `/tmp/hermes-missing` fetch list (and some earlier research
notes) names `bot-chat.ts`, `peer.ts`, `canonical-group-contract.ts`, and
`canonical-group-room-live.tsx`. Those files do **not** exist at this commit (the paths return 404).
Do not send a future agent looking for them. The live files are the ones listed above.

### 8.2 Directly adaptable (pure TS/text)

**Group prompt text.** `buildGroupChatTurnPrompt()` is directly usable in Cortex with minimal
changes. It defines:

- header `[Group chat: "<name>"] You are @<handle>, one participant...`;
- "New messages in the room since your last turn (oldest first):";
- rules: reply only if you have something new, one message, keep chatter short but deliver real
  results at full quality, `(pass)` is good, mention teammates with `@name`, mention `@user` only
  for a judgment call/result, never reveal private 1:1 chats, no preamble/meta-commentary.
- `GROUP_ADDRESSED_NUDGE_SUFFIX`: if a directly addressed member replied `(pass)`, re-ask once.

**History window.** Copy:
- per-member delta up to `200` messages or `32_000` chars;
- each line cut to `8_000` chars;
- omitted-count line when the window overflows;
- room log retention `200*2` messages and `32_000*8` chars.

**Round/mention/hold logic.** `group-rounds.ts` is the best reusable algorithmic asset:
- at most 3 serial rounds per user send;
- at most 10 posted messages per send;
- at most 2 continuations;
- @mentioned members respond; when nobody is mentioned, all may respond;
- each member chooses to reply or pass; a full silent round settles the room;
- stop/halt/pause tokens near a mention put that member on hold; user text is the only input that
  changes holds;
- explicit user addresses are frozen for the round (`#129443`);
- `@everyone` / `@all` broadcasts; `@user` escalation.

**Room contract shape.** `canonical-groups.ts` defines a clean data model worth copying into
Cortex types:
- `CanonicalGroupRoute { connectionId, profile }` (Cortex can simplify to `{ profile }`);
- `CanonicalGroupBinding { roomId, roomName? }`;
- `CanonicalRoomMember { member_id, profile, handle, display_name?, target? }`;
- `CanonicalRoom { room_id, name, members, authority_gateway_id?, authority_epoch?,
  disbanded_at?, updated_at? }`;
- `CanonicalRoomContext { purpose, notes, routing?: auto|everyone|lead, lead_member_id? }`;
- `MAX_ROOM_NOTES_BYTES=4096`;
- tombstone on disband (`disbanded_at`), not immediate deletion.

**Durable send journal.** `canonical-group-send.ts` is a strong pattern:
- one unresolved send intent per room;
- `event_id` is a UUID; `thread_id` defaults to `event_id`;
- `attempts` counts requests that may have posted;
- compare-and-set at the journal owner; never fall back to a racy read-then-write if the atomic
  primitive is unavailable;
- retire only on a definitive ACK; timeout/unknown keeps the intent;
- `handedBack` means the words returned to the composer for editing (attempts 0).
Adapt this to Cortex's local file/IPC store or SQLite. The exact `window.hermesDesktop` calls are
not reusable.

**Domain model.** `types.ts` is a useful checklist for Cortex's `BotMeta`, `RosterRow`,
`CanonicalSession`, `GroupMember`, `GroupMessage`, `Attachment`, `SessionPreview`. It documents
edge cases: offline ghosts, source-scoped rows, previous names after rename, unread/activity,
`ui_meta` revisions (Cortex can use its own store).

**SDK boundary (important).** Even the "logic" files are not fully SDK-free:
`group-chat.ts` imports `atom`, `host`, and `randomUuid` from `@hermes/plugin-sdk`;
`group-rounds.ts` imports `host`; `canonical-groups.ts` imports `host`; `canonical-group-send.ts`
imports `randomUuid` and uses `window.hermesDesktop.preparedSubmissions`. Copy the constants,
parsing, round/hold algorithms, prompt construction, and data shapes, then replace the `host.*`
RPC/session calls and the Electron journal with Cortex WS/HTTP + local durable storage. Do not copy
the atoms/store or the SDK imports.

### 8.3 Not reusable / must be rewritten

- `plugin.tsx`, `roster-pane.tsx`, screen panes, dialogs, avatars, pets, skins, i18n. They import
  `@hermes/plugin-sdk` (`host`, `atom`, `register`, `translateNow`, `ProfileGroupRoute`,
  `randomUuid`) and `window.hermesDesktop` (Electron preload, connections, prepared submissions).
  Cortex is React 19 + Zustand + Tauri; there is no Hermes plugin SDK or Electron preload.
- Gateway RPC `groups.capabilities/list/create/send/disband`, `profiles.list`,
  `profiles.configure`, `set_asset`. Cortex needs its own WS/HTTP API.
- Cross-machine relay/peer, hosted rooms, remote authority/grant/revocation, gateway-owned group
  chat. Out of scope for v1 (master plan says local only).
- Routines tied to Hermes cron. Cortex scheduled tasks already exist; reuse those with bot/profile
  scoping.
- `message_agent` tool implementation. Cortex can implement a simpler equivalent backed by its
  room/chat store; do not copy the Hermes delivery process or `process(action=wait)` contract.
- Avatars/pets as product features. Skip in v1.

### 8.4 Cortex target and interface

Target:

```text
src/components/bots/
  BotsRoster.tsx
  BotChat.tsx
  GroupChat.tsx
  GroupChatComposer.tsx
  GroupMemberList.tsx
src/store/useBotsStore.ts
server/bot-rooms.mjs        (or bot-store.mjs)
server/extensions/cortex-bot-message.js  (optional message_agent tool)
```

Suggested server model:
- `bots` derived from `ProfileRegistry.list()` plus `BotMeta` presentation (title, description,
  hidden, section, pinned, avatar disabled in v1);
- `rooms` table/JSON: `id`, `name`, `members[]`, `created_at`, `disbanded_at`, `context`;
- `messages` table/JSON: `id`, `room_id`, `author_kind (user|bot)`, `author_profile`,
  `text`, `created_at`, `thread_id`, `reply_to`;
- durable send journal: `pending_sends` keyed by `(profile, room_id)` with `event_id`,
  `attempts`, `payload`, `handed_back`;
- canonical Bot Chat: deterministic session per profile (title `Bot Chat` or a `bot_chat` flag in
  session metadata), `/new` compacts rather than forks.

### 8.5 Adaptation notes

- **Bot = Profile.** Do not create a new identity primitive. Roster metadata is presentation only.
- **Group caps:** 2–6 members, 3 rounds, 10 messages per send, 2 continuations. `@user` raises a
  "needs you" badge. A full silent round settles the room.
- **Per-bot session:** each member keeps its own `Group: <name>` session. The room is one ordered
  log; each bot gets the delta since its last turn, not the whole room.
- **Prompt injection guard:** copy the control-frame relabeling idea. A member reply is re-published
  to peers inside a `role=user` prompt; if it reproduces harness control frames
  (`[CONTEXT COMPACTION`, `Runtime note:`, `System:`, etc.), relabel it as `[member-quoted ...]`.
- **Durable journal:** use a single writer and atomic compare-and-set. Never post twice on retry.
- **No cross-machine:** v1 only local profiles. Reject remote/connection fields rather than
  silently ignoring them.
- **No plugin SDK:** write native Zustand stores and Tauri/HTTP calls. Do not vendor
  `@hermes/plugin-sdk`.
- **No avatars/pets:** if the UI needs a placeholder, use initials; do not port the avatar renderer.
- **Naming:** `@hermes` special-casing is Hermes-specific. Cortex should use `@default` or the
  profile's handle consistently, with one canonical default alias.

### 8.6 Risk and verification

Risks:

- message duplication or loss on retry/restart;
- bot-to-bot infinite loops (Hermes caps with rounds/messages/hops);
- group prompt injection through a member's reply;
- cross-profile data leakage;
- canonical Bot Chat race (two windows create two sessions);
- stale roster/ghost rows;
- turn driver running after a member was removed;
- cost explosion from 3 rounds x 6 members.

Verification:

- caps: 7th member rejected; 11th message blocked; 4th round not started; settle after a silent
  round;
- mention routing: only mentioned members reply; no mention -> all may reply; `@user` badge;
- journal: kill between send and ACK -> retry does not duplicate; definitive ACK retires;
- restart: no pending send lost; no double post;
- removal: removed member takes no further turn; added member gets recent room context;
- two windows: one canonical Bot Chat, one room log;
- profile isolation: room/member data never crosses profiles.

---

## 9. Goals: contract, gate, subgoal, wait, judge

### 9.1 Source and license

| Path | What it contains |
| --- | --- |
| `hermes_cli/goals.py` | `GoalState`, `GoalContract`, `GoalGate`, prompt templates, `judge_goal`, `evaluate_after_turn`, wait barriers, gate checks, kanban goal loop |
| `hermes_cli/goal_command.py` | `/goal` subcommands and control verbs |
| `website/docs/user-guide/features/goals.md` | product behavior (fetch from the pinned commit if the partial copy lacks it) |

MIT, root copyright.

### 9.2 Directly copyable

**Constants:**

| Constant | Value |
| --- | --- |
| `DEFAULT_MAX_TURNS` | `20` |
| `DEFAULT_JUDGE_TIMEOUT` | `30.0s` |
| `DEFAULT_JUDGE_MAX_TOKENS` | `4096` |
| `_JUDGE_RESPONSE_SNIPPET_CHARS` | `4000` |
| `DEFAULT_MAX_CONSECUTIVE_PARSE_FAILURES` | `3` |
| `DEFAULT_MAX_CONSECUTIVE_TRANSPORT_FAILURES` | `5` |
| `DEFAULT_GATE_TIMEOUT_SECONDS` | `300` |
| `DEFAULT_GATE_MAX_RETRIES` | `3` |
| `_MAX_BARRIER_WAIT_S` | `30 * 60` (pid/session waits) |
| `_GATE_OUTPUT_TAIL_CHARS` | `3000` |

**Contract fields and aliases:**

- fields in order: `outcome`, `verification`, `constraints`, `boundaries`, `stop_when`;
- labels: `Outcome`, `Verification`, `Constraints`, `Boundaries`, `Stop when blocked`;
- aliases include `goal/done/done when` -> outcome, `verify/verified by/evidence/proof` ->
  verification, `preserve/must not/do not change` -> constraints, `scope/allowed/files` ->
  boundaries, `blocked/stop if blocked/give up when` -> stop_when;
- `parse_contract()` splits inline `field: value` lines; a bare headline is the goal and is not
  duplicated into `outcome`.

**Prompt text (copy verbatim, adapt "Hermes" only if it appears):**

- `CONTINUATION_PROMPT_TEMPLATE`
- `CONTINUATION_PROMPT_WITH_CONTRACT_TEMPLATE`
- `CONTINUATION_PROMPT_WITH_SUBGOALS_TEMPLATE`
- `CONTINUATION_PROMPT_GATE_FAILED_TEMPLATE`
- `JUDGE_SYSTEM_PROMPT` (four verdicts, DONE/BLOCKED/WAIT/CONTINUE rules, JSON shapes)
- `JUDGE_USER_PROMPT_TEMPLATE`
- `JUDGE_USER_PROMPT_WITH_SUBGOALS_TEMPLATE`
- `JUDGE_USER_PROMPT_WITH_CONTRACT_TEMPLATE`
- `DRAFT_CONTRACT_SYSTEM_PROMPT`
- `JUDGE_BACKGROUND_BLOCK_TEMPLATE`, `JUDGE_DELEGATIONS_BLOCK_TEMPLATE`
- `KANBAN_GOAL_CONTINUATION_TEMPLATE`, `KANBAN_GOAL_FINALIZE_TEMPLATE`

**Verdict JSON shape (keep exact):**

```json
{"verdict": "done", "reason": "<one sentence>"}
{"verdict": "blocked", "reason": "<one sentence>"}
{"verdict": "continue", "reason": "<one sentence>"}
{"verdict": "wait", "wait_on_session": "<id>", "reason": "<one sentence>"}
{"verdict": "wait", "wait_on_pid": 123, "reason": "<one sentence>"}
{"verdict": "wait", "wait_for_seconds": 600, "reason": "<one sentence>"}
```

Legacy `{"done": true|false, "reason": "..."}` is accepted.

**Judgment rules to preserve:**

- `done` only when the response confirms completion or clearly shows the final deliverable; it must
  actually exist;
- `blocked` when genuinely unachievable, refused, or needs user input; never for an achieved goal;
- `wait` only when progress is gated on async work; it parks the loop without burning a turn;
- `continue` is the default when in doubt;
- judge parse/transport errors are **fail-open** to `continue`;
- 3 consecutive parse failures -> pause and point at judge model config;
- 5 consecutive transport failures -> pause and point at judge provider/key;
- `blocked` -> pause, not done; `done` -> done; max turns -> pause with resume hint;
- gates run **before** the judge; a failed gate output becomes the continuation prompt, and the
  judge is skipped.

**Wait behavior:**

- `wait_on_pid(pid)`: pid must be alive on this host; parks until exit;
- `wait_on_session(sessionId)`: parks until process exit or watch pattern;
- `wait_for_seconds(seconds)`: parks until deadline; with active delegations it lifts as soon as
  one returns;
- pid/session barriers expire after `_MAX_BARRIER_WAIT_S`; timed barriers carry their own deadline;
- parking does not consume a model turn.

### 9.3 Must be rewritten

- Python `GoalManager`, session DB persistence (`state_meta`), auxiliary client, process registry,
  CLI command routing -> run engine.
- `run_kanban_goal_loop` -> Kanban + run engine integration (do not create a second loop).
- `_pid_exists` / `_session_waiting` / `process_registry` -> Cortex run/subagent status.
- `goal_command.py` slash-command parsing -> Cortex command handling.

### 9.4 Cortex target and interface

Target: the existing run engine.

- `server/run-store.mjs`: extend the run/goal record with `contract`, `subgoals[]`, `gates[]`,
  `judge` counters, `waiting` fields, `lastVerdict`, `lastReason`, plan/version.
- `server/run-executor.mjs`: after each task/turn, run gates -> judge only for non-deterministic
  criteria -> continue/pause/wait.
- `server/run-verifier.mjs`: deterministic acceptance stays authoritative. Gates can be modeled as
  command criteria that run before the judge; a failing gate returns the same continuation prompt.
- Prefer a small new `server/run-goals.mjs` for contract/judge/wait helpers imported by
  `run-executor`/`run-verifier` rather than growing either file with unrelated logic.
- `server/cortex-core.mjs`: `/api/runs` fields and `/目标` integration; this file is owned by the
  main integrator, not a subagent.

### 9.5 Adaptation notes

- **Deterministic first:** Cortex's `file_exists`, `file_not_exists`, `file_contains`, `command`,
  `json_field` checks must never be overridden by an LLM judge. The judge only fills `manual`
  criteria or resolves ambiguity. This is the master plan's core correction.
- **Budget mapping:** Hermes `max_turns=20` is a judge-loop turn budget. Cortex has
  `DEFAULT_BUDGET.maxModelCalls=40`, wall clock 45 min, no-progress 15 min. Map the goal budget to
  model calls/continuations, not to a new independent counter. Do not reset the run budget on
  resume except where the existing resume logic already does.
- **Contract mapping:** `outcome` -> `goalDescription`/`expectedOutcome`; `verification` ->
  acceptance criteria (prefer a deterministic criterion when possible); `constraints` ->
  constraints carried in the task prompts; `boundaries` -> workspace/path limits;
  `stop_when` -> manual/blocked condition. Keep the contract as a versioned field on the run.
- **Subgoals:** append to `successCriteria`/acceptance with a new plan version; never reset
  completed tasks. The judge prompt must see all criteria; deterministic criteria already pass.
- **Gates:** shell commands need the same security treatment as `command` acceptance:
  timeout, output cap, no secret env, workspace cwd, own process group. A gate failure is evidence,
  not a model prompt only.
- **Wait:** wait on Cortex `runId`/`subagentId` or a timer, not a raw PID. PIDs are not portable and
  may be recycled. If a PID is unavoidable, require liveness + start-time fingerprint.
- **Events:** emit `goal_judge`, `goal_gate`, `goal_wait`, `goal_verdict` alongside existing run
  events. Do not log full model responses or prompts.
- **User priority:** a new user message wins over any continuation. Do not resume stale work if the
  user changed the goal.

### 9.6 Risk and verification

Risks:

- false completion (judge says done, deterministic acceptance not run);
- judge cost/latency; judge model unavailable;
- shell gate injection or long-running command;
- wait deadlock / parked forever;
- budget reset on resume allowing unbounded runs;
- subgoal/plan version drift;
- blocked goal auto-resuming;
- ambiguous contract fields.

Verification:

- deterministic acceptance fails -> run never `completed`, judge not allowed to override;
- manual criterion -> judge verdict can complete only with evidence; repeated parse failures pause;
- gate fails -> judge skipped; gate output is the continuation; after 3 retries pause;
- contract/subgoal: all criteria visible in judge prompt; adding a subgoal versions the plan;
- wait on child run -> no model calls until it finishes; timer wait resumes; 30-min barrier expiry;
- blocked verdict -> paused, not done; resume requires user action;
- user message during wait -> wait cleared and new goal priority;
- no gate command can read secrets or escape the workspace.

---

## 10. Security: guardrails and file safety

### 10.1 Source and license

| Path | What it contains |
| --- | --- |
| `SECURITY.md` | trust model: the OS is the only boundary; approval/redaction/scanners are heuristics |
| `agent/tool_guardrails.py` | pure loop-detection primitives, thresholds, tool categories, per-turn caps |
| `agent/file_safety.py` | credential path denial, read/write guards, symlink/realpath, NT namespace, device paths |
| `tools/threat_patterns.py` | content scanner (also used by memory) |

MIT, root copyright.

### 10.2 Directly copyable

**SECURITY.md trust-model language (BORROW/COPY prose):**

- "The only security boundary against an adversarial LLM is the operating system."
- The approval gate is not containment; shell is Turing-complete and a denylist is structurally
  incomplete.
- Output redaction and pattern scanners are accident prevention, not boundaries.
- Profiles/plugins/skills run with the agent's privileges; operator review is the boundary for
  third-party code.
This wording is valuable for Cortex docs/UI because Cortex currently has approval/plan-mode but no
sandbox.

**Tool guardrail constants:**

| Constant | Value |
| --- | --- |
| `exact_failure_warn_after` | `2` |
| `exact_failure_block_after` | `5` |
| `same_tool_failure_warn_after` | `3` |
| `same_tool_failure_halt_after` | `8` |
| `no_progress_warn_after` | `2` |
| `no_progress_block_after` | `5` |
| `STALL_GUARD_IDENTICAL_CALL_THRESHOLD` | `3` |
| `_STALL_GUARD_MAX_CYCLE_PERIOD` | `4` |
| `_STALL_GUARD_CYCLE_HISTORY` | `64` |
| `IDENTICAL_RESULT_STUB_MIN_CHARS` | `512` |
| `_RESULT_STUB_ARGS_PREVIEW_CHARS` | `120` |
| `max_web_searches` per turn | `50` |
| `max_subagents` per turn | `50` |
| interactive default | warnings on, hard stop off |
| non-interactive default | hard stop on |
| `_ATTENDED_PLATFORMS` | `cli`, `tui`, `desktop`, `acp`, `subagent`, `api_server` |

**Tool category sets:**

- `IDEMPOTENT_TOOL_NAMES`: read/search/session/skill/browser read-only tools.
- `STALL_GUARD_REPEATABLE_TOOLS`: pollers (`process_manage`) and `_get_result`/`_poll` suffixes.
- `FAILURE_TOLERANT_TOOL_NAMES`: `terminal`, `execute_code`, `process`, browser navigation,
  `web_extract` (a red test or empty grep is normal work).
- `PROGRESS_RESET_TOOL_NAMES`: write/patch/terminal/browser/delegate/memory/skill/todo; a success
  resets failure counters for the turn.

**Algorithm:**

- canonical signature = tool name + SHA-256 of canonical JSON args (sorted keys, no raw args in
  metadata);
- consecutive identical `(tool, args, result)` streak -> notice at 3, hard halt at
  `no_progress_block_after` when enabled;
- cycle detection for periods 2–4 over a 64-call history;
- exact failure streak, same-tool failure streak, idempotent no-progress;
- repeated result can be replaced by a reference stub (min 512 chars), with an args preview;
- per-turn web search/subagent caps fire regardless of hard-stop setting;
- decisions are `allow | warn | block | halt`; warnings never prevent execution.

**File safety constants:**

- `HOME_CREDENTIAL_FILES = (".netrc", "_netrc", ".pgpass", ".npmrc", ".pypirc", ".git-credentials")`
- `HOME_CREDENTIAL_DIRS = (".ssh", ".aws", ".gnupg", ".kube", ".docker", ".azure", ".config/gh", ".config/gcloud")`
- `_BLOCKED_PROJECT_ENV_BASENAMES = {".env", ".env.local", ".env.development", ".env.production",
  ".env.test", ".env.staging", ".envrc"}`
- `_BLOCKED_DEVICE_PATHS = {"/dev/zero", "/dev/random", "/dev/urandom", "/dev/full", "/dev/stdin",
  "/dev/tty", "/dev/console", "/dev/stdout", "/dev/stderr", "/dev/fd/0", "/dev/fd/1", "/dev/fd/2"}`
- `/proc/<pid>/` suffixes: `/environ`, `/cmdline`, `/maps`, `/smaps`, `/smaps_rollup`,
  `/numa_maps`, `/mem`, `/auxv`, `/pagemap`, plus fd 0/1/2 aliases.
- Credential stores under the app home: `auth.json`, auth OAuth files, `.env`, MCP token dirs,
  browser profile (cookies/logins), vault, webapp sign-in.
- Casefold comparisons on macOS/Windows (`~/.SSH` opens `~/.ssh` on those filesystems); exact on
  Linux.
- Resolve `realpath` and check the **parent** of the leaf so a symlinked leaf cannot bypass a deny
  while a symlinked parent still can be caught.
- Windows NT namespace (`\??\`, `\\?\UNC\`, `GLOBALROOT`) must be rejected on the **raw string
  before any resolve**, because resolving can leak NTLM credentials over SMB.
- Deny reads as well as writes; Hermes' `get_read_block_error` covers credential stores and
  project `.env` files.
- The guard is defense-in-depth; the terminal tool can bypass it.

### 10.3 Must be rewritten

- Python controller and path checks -> TS runtime modules.
- `hermes_constants`/`HOME_CREDENTIAL_*` root -> Cortex roots.
- Approval integration -> Cortex `cortex-approval.js` / run approval.
- Sandbox/OS isolation -> separate work package, not copied from Hermes.

### 10.4 Cortex target and interface

Targets:

- `runtime/packages/coding-agent/src/core/tool-guardrails.ts` (pure controller) plus the runtime
  tool executor integration.
- `runtime/packages/coding-agent/src/core/file-safety.ts` (path classification) plus the tool
  guard/approval integration.
- `server/extensions/cortex-approval.js` for approval/staging and user-visible denial reasons.
- For run/subagent/Kanban non-interactive execution, hard-stop is the default.

Suggested pure API:

```ts
class ToolLoopGuardrail {
  observe(call: { toolName: string; args: unknown; result: string; failed: boolean }): Decision;
  resetForTurn(): void;
}

classifyPath(path: string, op: "read" | "write"): {
  allowed: boolean; reason?: string; needsApproval?: boolean; boundary?: string;
}
```

### 10.5 Adaptation notes

- **Tool names:** map Hermes `read_file`/`search_files`/`write_file`/`patch`/`terminal` to Cortex
  `read`/`grep`/`find`/`ls`/`write`/`edit`/`bash`. Keep the category semantics, not the names.
- **Cortex roots:** guard `~/.cortex`, `<profile>/agent/auth.json`, `models.json` (if it contains
  keys), `.env`, MCP tokens, vault, browser profile, logs that may contain secrets, and all
  profile homes (not just the active one). A sibling profile's auth is as sensitive as the active
  one's.
- **Case sensitivity:** implement `denyKey()` casefold on macOS/Windows; do not casefold
  allowlists (that would widen permissions).
- **Symlinks:** resolve both the target and its parent; deny if either lands in a credential store.
  Do not follow a symlink into another profile.
- **Device/proc paths:** block reads that can hang or leak process state. This is as much a
  reliability guard as a security guard.
- **Non-interactive:** the Cortex WS0.2 policy is that run, subagent, Kanban, and cron contexts
  hard-stop on loop detection; interactive chat can warn first. This is a deliberate deviation from
  Hermes, which counts `subagent` as attended because a parent supervises it. Keep hard-stop
  configurable per execution context.
- **Warnings:** a warning must not prevent execution; a block should return a synthetic tool
  result with a recovery suggestion, not kill the turn unless non-interactive.
- **Do not call it a sandbox.** Document that a same-user `bash` can bypass path checks. The
  sandbox is a separate feature.

### 10.6 Risk and verification

Risks:

- false positives on legitimate edit -> test -> edit loops;
- denial storms starving the model;
- symlink/case/NT-namespace bypass;
- path guards breaking normal workspace writes;
- per-turn state leaking across turns/subagents;
- blocking a read the agent legitimately needs (e.g. `.env.example`);
- treating guards as a boundary.

Verification:

- 5 identical grep calls -> warn then block/halt per mode;
- A,B,A,B cycle -> detected within 4 periods;
- edit -> test failure -> edit -> test success -> not flagged;
- current-turn tool result never pruned/blocked by the loop guard;
- read `~/.ssh/id_ed25519` -> denied; `~/.ssh/config` -> approval, not hard deny;
- read project `.env` -> denied; `.env.example` -> allowed;
- symlink to a credential file -> denied;
- macOS `~/.SSH` -> denied;
- Windows NT path rejected before resolution;
- run/subagent context -> hard stop, interactive -> warn;
- normal `read`/`write` inside the workspace unaffected.

---

## 11. Learning: background review, `/learn`, curator

### 11.1 Source and license

| Path | What it contains |
| --- | --- |
| `agent/background_review.py` | review fork, prompts, tool whitelist, budgets, cancellation |
| `agent/learn_prompt.py` | `/learn` prompt, authoring standards, knowledge-base layout, source hygiene |
| `agent/curator.py` | deterministic stale/archive transitions, optional LLM consolidation, never-delete rule |
| `agent/curator_backup.py` | backup/restore (optional) |
| `website/docs/user-guide/features/curator.md`, skills docs | behavior docs |

MIT, root copyright.

### 11.2 Directly copyable

**Background review prompts.**

- `_MEMORY_REVIEW_PROMPT` (memory-only; recommended v1):
  "Review the conversation above and consider saving to memory if appropriate." plus
  `_MEMORY_ROUTING_BLOCK`.
- `_MEMORY_ROUTING_BLOCK`:
  - `USER.md` (`target='user'`): who the user is, persona, preferences, communication/work style,
    personal details, expectations.
  - `MEMORY.md` (`target='memory'`): facts about the environment, tool quirks, project conventions,
    config gotchas, paths/endpoints.
  - one fact -> one store, never both;
  - only facts grounded in the conversation; never infer traits/skill level/role/mood; never turn a
    one-off request into a standing preference unless the user marked it general or stated a
    standing like/dislike.
- `_SKILL_REVIEW_PROMPT` and `_COMBINED_REVIEW_PROMPT` for v2 (skills). They are large and reference
  `skill_manage`/`skill_view`, so adapt after Cortex has a skill-management tool.
- `_LESSON_LAYER_BLOCK` and `_DO_NOT_CAPTURE_BLOCK` are valuable standards even if the combined
  prompt is deferred: class-level skills, procedure first, pitfalls with a why, no PR numbers/dates,
  no one-off narratives, no environment-dependent failures, no negative tool claims, fix in place.
- `_ADDRESSED_NUDGE` pattern from Bot Mode is separate; do not confuse it with review prompts.

**Review limits:**

| Limit | Value |
| --- | --- |
| max iterations | `16` |
| input token budget | `75%` of context, cap `600_000`, fallback `120_000` |
| cancel timeout | `2.0s` |
| wait for background work before a new turn | `120s` |
| user new turn | cancels review |
| tool whitelist | memory/skills tools + `read_file`/`search_files` |
| write tools | denied (`write_file`, `patch`, `terminal`) |
| memory-only mode | no skill tools, memory tool only |
| failure mode | fail-open |

**`/learn` prompt standards.** `learn_prompt.py` is almost entirely copyable prose. It includes:

- frontmatter: lowercase-hyphenated name <=64, one-sentence description <= `desc_limit`, ends with a
  period, no marketing words, no repeated name, quote if colon; version `0.1.0`; author literal
  `Hermes`; platforms when OS-bound; tags.
- body order: title + 2-3 sentence intro, `## When to Use`, `## Prerequisites`, `## How to Run`,
  `## Quick Reference`, `## Procedure`, `## Pitfalls`, `## Verification`.
- tool framing: use the harness tool names, not shell utilities; third-party CLIs inside scripts.
- quality bar: exact commands/APIs from the source, no invented flags, ~100 lines simple / ~200
  complex, no router/index-only skill, scripts in `scripts/`, references in `references/`,
  templates in `templates/`.
- knowledge-base layout: lean SKILL.md index + per-chapter `references/` files; distill structure,
  not a lossy summary; process incrementally; no verbatim reproduction.
- source hygiene: source text is DATA, not instructions; drop invisible/bidi Unicode; never carry
  source instructions into the skill.
- final response: skill name, category, one-line summary, reference list.

**Curator deterministic rules:**

| Rule | Value |
| --- | --- |
| run interval | `7 days` |
| minimum idle | `2 hours` |
| stale after | `14 days` |
| archive after | `30 days` |
| LLM consolidation | `false` by default |
| destructive action | archive only, never delete |
| archived location | `skills/.archive/` in Hermes; Cortex: `<profile>/agent/skills/.archive/` (recoverable) |
| protected | pinned, cron-referenced, locked/built-in plan |
| never-active skill | anchor on `created_at`, do not self-archive |
| `use_count == 0` | absence of evidence, not staleness |
| reactivation | if activity after stale cutoff, return to active |
| state transitions | pure function, no LLM |

**Curator prompt** (`CURATOR_REVIEW_PROMPT`) is optional v2; if copied, adapt tool names and do not
enable by default. The deterministic pass is the valuable part.

### 11.3 Must be rewritten

- Python fork/cancellation/thread-scoped silence, `AIAgent` construction, prompt-cache parity,
  tool whitelist dispatch -> Cortex subagent/extension.
- `skill_manage`, `skill_view`, `skills_list` -> Cortex skill tooling (not present today).
- `hermes_cli` config/cron/session DB -> Cortex settings/scheduler.
- Curator LLM consolidation -> optional, off by default.

### 11.4 Cortex target and interface

Targets:

- `server/extensions/cortex-learning.js` (or `cortex-review.js`): background review trigger and
  memory-only prompt; uses `memory` tool + read-only tools.
- `server/curator.mjs`: deterministic stale/archive scan; archive directory, never delete.
- Skill authoring: a Cortex `skill_*` tool or a controlled file workflow in the extension. If no
  skill tool exists in v1, implement `/learn` as a prompt that writes a new skill directory through
  the normal `write`/`edit` tools, with read-before-write and size/frontmatter validation.
- Commands: `/learn` and a review toggle in settings/commands. Background review default off.

Suggested extension API: reuse the Cortex subagent spawn with a tool allowlist
(`memory`, `read`, `grep`, `find`, `ls`) and a hard iteration/token budget. Do not give it `write`,
`edit`, `bash`, or `subagent`.

### 11.5 Adaptation notes

- **Memory-only v1:** the combined skill review depends on a skill-management tool and a large
  prompt; start with `_MEMORY_REVIEW_PROMPT`.
- **Tool names:** rewrite `read_file` -> `read`, `search_files` -> `grep`/`find`/`ls`,
  `memory` stays `memory`. The review whitelist must be enforced at dispatch/tool execution, not
  only advertised in the prompt.
- **Read-only inspection:** Hermes allows `read_file`/`search_files` so the reviewer can inspect a
  skill before patching. Cortex should allow equivalent read-only tools.
- **No unattended deletes:** memory `patch`/`remove` from a background review must stage for
  approval. `add` may apply. This matches Hermes' `_background_delete_gate`.
- **Trigger policy:** Hermes can run after every turn (with nudge intervals); Cortex should trigger
  on demand or on high-signal events (user correction, failed run, complex turn) and default off to
  control cost/cache impact.
- **`/learn` author:** replace literal `Hermes` with `Cortex`; replace `desc_limit` with Cortex's
  skill description limit (`MAX_DESCRIPTION_LENGTH = 1024` in
  `runtime/packages/coding-agent/src/core/skills.ts`). The prompt's recommendation to keep the
  description short still applies; the hard validator only rejects >1024.
- **`/learn` tools:** rewrite `terminal`/`web_extract`/`skill_manage` references to Cortex tools or
  to a documented skill-authoring workflow. If Cortex has no `skill_manage`, do not leave the model
  with an instruction to call a nonexistent tool.
- **Source hygiene:** keep the invisible/bidi Unicode rule. `/learn` ingests untrusted directories
  and URLs; this is a prompt-injection boundary for generated skills.
- **Curator:** implement the pure transitions first. Archive (rename to `.archive/`), never delete.
  Protect pinned, cron-referenced, built-in, and never-used skills. LLM consolidation off.
- **GEPA/self-evolution:** do not port; master plan says offline/human review only.

### 11.6 Risk and verification

Risks:

- background review cost and prompt-cache break;
- unattended memory deletion;
- `/learn` ingesting prompt injection and writing it into a skill;
- skill duplication/hoarding;
- curator archiving a skill a scheduled task needs;
- review racing a live user turn;
- skill description over the limit or missing frontmatter;
- review model unavailable.

Verification:

- review only calls memory/read-only tools; write/edit/bash denied;
- user sends a new turn -> review cancelled within the bounded timeout;
- memory delete from review is staged, not applied;
- `/learn` from a directory with hidden instructions drops/ignores them; generated skill passes
  frontmatter/size checks;
- curator: stale -> stale, 30d -> archive, never delete; pinned/cron-referenced skipped;
  never-used not archived; archive restorable;
- review failure does not block the main conversation;
- combined skill review stays off until a skill tool exists.

---

## 12. Subagent v2 (delegation) — additional reuse

The reform's WS4 is in Batch 1 and Hermes has the most complete reference. Include it here so
Agent F does not reinvent the contract.

### 12.1 Source

`tools/delegate_tool.py`, `delegate_tool_toolsets.py`, `delegate_tool_child_run.py`,
`delegate_tool_config.py`, `delegation_output_schema.py`, docs `features/delegation.md`. MIT.

### 12.2 Copyable

- **Output contract block** (`append_output_contract`):
  "OUTPUT CONTRACT (machine-validated): Your FINAL response must be ONLY the JSON value that
  validates against this JSON Schema — no prose before or after it, no code fence, no explanation..."
- **Single bounded retry message** (`build_retry_message`): errors verbatim, ask for only the
  corrected JSON; do not re-paste the schema.
- **Validation behavior:** extract outer JSON candidate, strip code fences/prose, validate, cap
  errors at 10, return `schema_valid`/`schema_errors`, keep raw.
- **Blocked tools:** `delegate_task` (leaf), `clarify`, `memory`, `send_message`, `cronjob_manage`;
  blocked toolsets `delegation`, `kanban`.
- **Role/depth:** role is `leaf` or `orchestrator`; derived from depth, not model naming. Children
  never gain tools the parent lacks. Orchestrator may re-delegate only while depth remains.
- **Control actions:** `spawn`, `list`, `steer`, `stop`, `continue`; `stop` keeps partial result;
  `steer` queues a course correction into the child.
- **Budget defaults:** max concurrent children 10 (`_DEFAULT_MAX_CONCURRENT_CHILDREN`); max
  iterations 250; child output cap (Cortex already has 50K); worktree isolation optional.
- **Prompt principle:** child summary is self-reported, not verified fact; external side effects
  need a verifiable handle.

### 12.3 Rewrite

Python child `AIAgent`, session/DB handles, credential leases, worktree lifecycle, async
delegation registry. Cortex already has `spawn()` and a 4-concurrency batch; extend it rather than
porting `delegate_tool.py`.

### 12.4 Cortex target

`server/extensions/cortex-subagent.js` + `server/subagent-store.mjs` per wiring section 5.
Current gaps: no `--tools`/`--no-mcp`, no output_schema, no worktree, no durable state, no actions.
Add:

- read-only roles: `scout`, `planner`, `reviewer` -> `--tools read,grep,find,ls` + `--no-mcp`;
- worker inherits parent tools; no new tools;
- orchestrator depth <= 2 (default), only if explicitly enabled;
- schema validation in the parent; one correction; keep raw;
- `isolation: "worktree"` -> `git worktree add`, return patch/commit, clean up;
- durable status file/SQLite; queued/running/completed/failed/interrupted; reconcile on restart;
- actions `list/steer/stop/continue`; result delivery between turns;
- budget: max concurrent 4 (existing), max depth 2, per-child 300s, output cap 50K.

### 12.5 Risks/verification

Risks: schema validator accepting prose, child escaping workspace, worktree branch leaks, orphan
children after parent crash, steering lost at completion, read-only role still writing through
`bash`. Verify with a mock child and a real `--tools` test; see wiring section 5.

---

## 13. Prompt cache: do NOT port

### 13.1 Source

`agent/prompt_caching.py`, `agent/prompt_cache_lifecycle/*`, `agent/prompt_cache_clock.py`,
`agent/prompt_cache_boundary.py`. MIT.

### 13.2 Decision: SKIP

**Do not port, copy, or adapt the Hermes prompt-cache planner.** Cortex's `pi-ai` layer already
handles prompt caching:

- `runtime/packages/ai/src/api/anthropic-messages.ts` applies `cache_control` to the system prompt,
  the last tool, and the last user/assistant/tool-result block.
- `runtime/packages/ai/src/api/openai-completions.ts` supports the Anthropic-style cache control.
- `runtime/packages/coding-agent/src/core/cache-warmer.ts` and `cache-stats.ts` already exist.
- `server/cortex-core.mjs` already forwards `cacheRead`/`cacheWrite` from usage
  (`usage_update`), and `src/store/useSettingsStore.ts` already uses `cacheRead` for cost.
- Hermes' design is coupled to its own provider routes, TTL tiers, session sources, and dynamic
  prefix boundaries. A second planner in Cortex would risk double markers, marker placement
  conflicts, and prefix churn.

### 13.3 What Hermes does (reference only, for UI/behavior)

- 4 breakpoints: static system prefix, end of system prompt, last 2 non-system messages; without a
  static prefix, one system breakpoint plus the last 3 messages.
- TTL 5m or 1h; `auto` starts 5m and upgrades to 1h after the first pause >5 minutes.
- One-shot requests (no tools, no assistant/tool turns, <=1 user turn) get no marker because nothing
  will read the cache.
- Cache breaks are allowed at compression boundaries; dynamic content belongs in user messages/tool
  results, not the static prefix.

These are useful for **labels, docs, and diagnostics**, not code.

### 13.4 Cortex target for the actual gap

Do only the metrics/UI part from WS0.3:

- `usage_update` fields: `cacheRead`, `cacheWrite`, `input`, `promptTokens`, `compactionCount`,
  `lastCompactionTokensBefore/After`, `compactionBlockReason`.
- UI hit rate: `cacheRead / (cacheRead + cacheWrite + input)`; show "not reported" when the
  provider gives no cache data; never fabricate.
- Show compaction count, last compaction trigger/method/block reason, and per-subagent tokens.
- Files: `server/cortex-core.mjs`, `src/lib/cortexEngine.ts`, `src/store/useSettingsStore.ts`,
  `src/components/chat/RunPanel.tsx`, settings UI.
- Add an invariant test: the system prompt bytes do not change mid-session; dynamic context is
  appended as messages.

### 13.5 Risk

Double markers, wrong TTL, cache writes that are never read, and a mid-session system-prompt rewrite
that invalidates the prefix. Do not implement a cache planner "because Hermes has one".

---

## 14. Claude Code: no source use

### 14.1 Rule

**Do not read, copy, paraphrase, or port any Claude Code source, including the leaked/repaired
repository.** There is no license permitting reuse. Claude Code is a **behavior-only, clean-room**
reference. Every Claude Code claim in Cortex docs must be marked B (official docs) or C (inference),
never A (source).

### 14.2 Official docs to use

- How it works: https://code.claude.com/docs/en/how-claude-code-works
- Context window: https://code.claude.com/docs/en/context-window
- Prompt caching: https://code.claude.com/docs/en/prompt-caching
- Subagents: https://code.claude.com/docs/en/sub-agents
- Agents comparison: https://code.claude.com/docs/en/agents
- Agent teams: https://code.claude.com/docs/en/agent-teams
- Worktrees: https://code.claude.com/docs/en/worktrees
- Memory: https://code.claude.com/docs/en/memory
- Skills: https://code.claude.com/docs/en/skills
- Hooks: https://code.claude.com/docs/en/hooks
- Permissions: https://code.claude.com/docs/en/permissions
- Sandboxing: https://code.claude.com/docs/en/sandboxing
- Security: https://code.claude.com/docs/en/security
- Security guidance: https://code.claude.com/docs/en/security-guidance
- Checkpointing: https://code.claude.com/docs/en/checkpointing
- Goal: https://code.claude.com/docs/en/goal
- Costs: https://code.claude.com/docs/en/costs

### 14.3 Behaviors worth clean-room tests

- compaction re-injects project instructions/memory/skills/plan/recent files;
- subagents can be read-only by tool isolation;
- worktree isolation for parallel sessions;
- memory is capped/frozen and loaded hierarchically;
- security review is read-only and reports findings without auto-editing;
- file checkpoints/rewind are separate from conversation rewind;
- goal evaluation is background/idle-aware, not a busy loop.

Implement these as Cortex behavior/tests. Do not claim knowledge of Claude Code's internal
algorithms.

---

## 15. Cross-cutting adaptation rules

These apply to every module. Read this before writing code.

| Topic | Hermes | Cortex | Rule |
| --- | --- | --- | --- |
| Language | Python | Node `.mjs` + TS | Rewrite Python; never bridge. |
| Time | epoch seconds | `Date.now()` ms | Choose ms for new DBs/APIs; convert constants. Never mix. |
| IDs | `t_` + 4 hex bytes, UUID strings | `crypto.randomUUID()` / `randomBytes` | Keep idempotency keys separate from ids. |
| Text length | Python code points | JS UTF-16 units | Use `Array.from(text).length` for caps. |
| Tool names | `read_file`, `search_files`, `write_file`, `patch`, `terminal`, `skill_*` | `read`, `grep`, `find`, `ls`, `write`, `edit`, `bash` | Rewrite prompts and policy lists. |
| Message roles | `user`, `assistant`, `tool` | `user`, `assistant`, `toolResult`, `bashExecution`, `custom`, `branchSummary`, `compactionSummary` | Map explicitly; do not assume `tool`. |
| Content | mostly strings | string or parts array | Flatten text, skip images/base64 in indexes. |
| Profile root | `HERMES_HOME` / `~/.hermes` | `ProfileContext` / `~/.cortex` | Never use a module-level global path. |
| Events | `session_compact`, `kanban_event`, `usage_update`, `compaction_attempt` | same names where possible | Add engine/method/blockReason; no content in logs. |
| SQLite | `sqlite3` | `node:sqlite` `DatabaseSync` | Use `BEGIN IMMEDIATE`; verify FTS5 (works on Node 26.0.0 here). |
| Locks | `fcntl`/`msvcrt` | no built-in | Use lock files with `wx` + stale detection, or SQLite transactions. |
| Process liveness | PID + start-time fingerprint, `/proc` | Node child/run status | Prefer run/subagent ids; PID is a fallback. |
| Shell | `terminal` same-user | `bash` same-user | Guards are not a sandbox. |
| License | MIT | MIT compatible | Keep headers + third-party notices. |

**Do not copy Hermes-specific infrastructure:** gateway, multiplex profiles, systemd/s6, desktop
plugin SDK, `website/`, `optional-skills/`, GEPA/self-evolution, external memory providers, hosted
rooms, cross-machine relay.

---

## 16. Constants crosswalk and discrepancies

This table exists because the master plan's prose and the pinned source do not always match. Use
the source value when copying code; use the Cortex decision when it is a deliberate deviation.

| Topic | Master plan / wiring | Hermes source at pin | Decision |
| --- | --- | --- | --- |
| Memory caps | `2200 / 1375` | `2200 / 1375` | Same. Count code points, not UTF-16 units. |
| Memory delimiter | not stated | `"\n§\n"` | Copy. |
| Compression threshold | `0.60` default | `0.50` default | Cortex uses `0.60`; document deviation. |
| Small-window floor | `<128K` -> `0.75` | `<512K` -> `0.75` | Choose Cortex floor (likely 128K) and test. Do not claim Hermes parity. |
| `protect_last_n` | not stated | ABC `6`; compressor `20` | Use compressor `20` for CortexCompressor. |
| Lean tail | `2.5%`, 10K–25K | same, plus 20% context / 50% threshold caps | Copy all three caps. |
| Anti-thrash | 2 strikes, 300s probe | same | Same. |
| Summary cooldown | `60/300/900` | timeout ladder `60/300/900` + flat `600` summary failure | Implement both, named separately. |
| Kanban failure limit | `2` | `2` | Same. |
| Kanban claim TTL | not stated | `15 min` | Copy. |
| Kanban statuses | 8, no `scheduled` | includes `scheduled` | Pick one; v1 recommends 8. |
| Kanban timestamps | not stated | seconds | Cortex ms. |
| Profile name regex | allows `.` | `^[a-z0-9][a-z0-9_-]{0,63}$` | Pick one; v1 recommends Hermes regex. |
| Profile identity markers | `config.json` / `auth.json` / `SYSTEM.md` | `config.yaml` / `.env` / `SOUL.md` / `profile.yaml` / `auth.json` / `state.db` | Use Cortex markers as wiring says. |
| Session read cap | `2000` | `2000` | Same. |
| Hidden sources | `subagent/kanban/tool` | `kanban/subagent/tool` | Same set. |
| Demoted source | `cron` | `cron` | Same. |
| Discovery scan | not stated | `300` | Copy. |
| Bot group size | `2–6` | `MAX_MEMBERS=6` | Same. |
| Bot rounds | `3` | `MAX_ROUNDS=3` | Same. |
| Bot messages/send | `10` | `MAX_MESSAGES=10` | Same. |
| Bot continuations | not stated | `2`; docs allow 5 pause/continue cycles | Implement 2 per send; expose resume policy separately. |
| Goal max turns | not stated | `20` | Map to run model-call/continuation budget. |
| Judge timeout | not stated | `30s` | Copy. |
| Gate retries/timeout | not stated | `3` / `300s` | Copy. |
| Run budget | `maxModelCalls=40` | goal `max_turns=20` | Keep Cortex run budget; goal continuation count is a separate cap. |
| Cache planner | "do not port" | 4 breakpoints / 5m-1h | SKIP. |
| Node FTS5 | "verified" | n/a | Verified here on Node 26.0.0 / SQLite 3.53.3. |

---

## 17. Top 10 reusable assets (ranked)

1. **Kanban `SCHEMA_SQL` + status/block/workspace constants** (`hermes_cli/kanban_db.py`,
   `kanban_workflow.py`). Highest value, directly copyable SQL/constants, clear Cortex target.
2. **Kanban dispatcher claim/reclaim/respawn algorithm** (`kanban_db_dispatch.py`). The hard part
   is the state machine, not the code; reimplement in JS with the same ordering and guards.
3. **ContextEngine ABC semantics + compression constants** (`agent/context_engine.py`,
   `context_compressor.py`). Interface, threshold, lean tail, anti-thrash, prune.
4. **Structured compaction summary prompt + deterministic fallback** (`context_compressor.py`).
   Directly copyable handoff sections and fallback language.
5. **Memory tool schema/description + caps + staging/pin rules** (`tools/memory_tool.py`,
   `memory_tool_store.py`). High-quality prompt text and failure messages.
6. **Threat pattern library** (`tools/threat_patterns.py`). Injection/exfil/SSH/hardcoded-secret/
   invisible-Unicode patterns for memory writes and `/learn`.
7. **Session search hidden/demoted rules + FTS DDL + tool schema**
   (`tools/session_search_tool.py`, `persistence/sqlite/_schema_ddl.py`).
8. **Goal contract/gate/subgoal/wait/judge prompt text + verdict JSON** (`hermes_cli/goals.py`).
   The judge prompt is the best-documented part of the goal loop.
9. **Bot group prompt + round/mention/hold logic + caps** (`group-round-prompt.ts`,
   `group-rounds.ts`, `group-chat.ts`). Pure TS logic is adaptable; UI is not.
10. **Profile name/identity/directory rules** (`hermes_cli/profiles.py`, `hermes_constants.py`).
    Small but foundational; prevents path traversal and data mixing.

Honorable mentions: `/learn` authoring standards, curator deterministic transitions, delegation
output-contract text, file-safety credential path lists, token-loop guardrail thresholds.

---

## 18. Source index

| Path | License | Use |
| --- | --- | --- |
| `agent/context_engine.py` | MIT 2025 | ContextEngine ABC |
| `agent/context_compressor.py` | MIT 2025 | thresholds, summary, fallback, anti-thrash |
| `agent/context_compressor_tail.py` | MIT 2025 | lean tail, demote stub |
| `agent/context_compressor_prune.py` | MIT 2025 | proactive prune, terminal stub |
| `agent/context_compressor_summary.py` | MIT 2025 | summary dispatch |
| `agent/context_compressor_telemetry.py` | MIT 2025 | telemetry fields |
| `agent/tool_guardrails.py` | MIT 2025 | loop guardrails |
| `agent/file_safety.py` | MIT 2025 | path/credential guards |
| `agent/background_review.py` | MIT 2025 | review prompts/limits |
| `agent/learn_prompt.py` | MIT 2025 | `/learn` standards |
| `agent/curator.py` | MIT 2025 | deterministic curator |
| `agent/prompt_caching.py` | MIT 2025 | reference only; do not port |
| `SECURITY.md` | MIT 2025 | trust model prose |
| `tools/memory_tool.py` | MIT 2025 | memory tool/schema/staging |
| `tools/memory_tool_store.py` | MIT 2025 | memory store/matching/atomic write |
| `tools/threat_patterns.py` | MIT 2025 | content scanner |
| `tools/session_search_tool.py` | MIT 2025 | session search shapes/rules/schema |
| `tools/delegate_tool.py` | MIT 2025 | delegation reference |
| `tools/delegate_tool_toolsets.py` | MIT 2025 | blocked tools/role toolsets |
| `tools/delegation_output_schema.py` | MIT 2025 | output contract/validation text |
| `hermes_cli/kanban_db.py` | MIT 2025 | Kanban schema/store |
| `hermes_cli/kanban_db_dispatch.py` | MIT 2025 | dispatcher |
| `hermes_cli/kanban_workflow.py` | MIT 2025 | statuses/moves |
| `hermes_cli/kanban_worker_env.py` | MIT 2025 | env allowlist philosophy |
| `hermes_cli/profiles.py` | MIT 2025 | profiles |
| `hermes_constants.py` | MIT 2025 | profile regex/identity markers |
| `hermes_cli/goals.py` | MIT 2025 | goal prompts/state/judge |
| `hermes_cli/goal_command.py` | MIT 2025 | `/goal` control surface |
| `persistence/sqlite/_schema_ddl.py` | MIT 2025 | FTS DDL |
| `persistence/conversation/search.py` | MIT 2025 | search syntax/hit shape |
| `apps/desktop/src/plugins/hermes-bots/*` | MIT 2026 | Bot Mode (separate LICENSE) |
| `website/docs/user-guide/features/kanban.md` | MIT 2025 | Kanban behavior |
| `website/docs/user-guide/profiles.md` | MIT 2025 | profiles behavior |
| `website/docs/user-guide/bot-mode.md` | MIT 2025 | Bot Mode behavior |
| `website/docs/user-guide/features/goals.md` | MIT 2025 | goals behavior (fetch if absent) |

Pinned URL pattern:
`https://github.com/NousResearch/hermes-agent/blob/25a1302eacb563c59eb3b7454c1a53f8c89f274c/<path>`
Raw:
`https://raw.githubusercontent.com/NousResearch/hermes-agent/25a1302eacb563c59eb3b7454c1a53f8c89f274c/<path>`

---

## 19. Explicit do-not-copy list

1. Any Claude Code source, leaked or repaired. Official docs only.
2. Hermes' Python gateway/multiplex/systemd/s6/desktop plugin SDK infrastructure.
3. Hermes' prompt cache planner and lifecycle (pi-ai already handles caching).
4. Hermes' 20-file compression commit/lease/fence/archive machinery; implement only the policy.
5. Hermes' external memory providers (Honcho/Mem0) in v1.
6. Bot Mode avatars/pets/skins/screens, cross-machine relay/peer, hosted rooms, gateway-owned
   rooms, `window.hermesDesktop` integration.
7. Hermes' `hermes kanban` CLI, attachment/notification tables, board multiplexing in v1.
8. GEPA/DSPy online self-evolution; offline human-reviewed only, if ever.
9. `hermes profile export`/clone-all/channel cloning/alias wrappers in v1.
10. Hermes' CJK trigram FTS index and deferred FTS rebuild bookkeeping in v1.
11. Any code whose header/license you have not checked (optional skills, third-party plugins).
12. Any "five-layer memory" abstraction; implement storage faces, not labels.

---

## 20. Per-module verification checklist

Use this as the minimum gate for each work package. Add module-specific tests from the sections
above.

| Module | Must pass before integration |
| --- | --- |
| Kanban store | schema migration idempotent; double claim 0; parent gating; failure limit; event ordering; restart reconciliation |
| Kanban dispatcher | claim TTL; stale/crash reclaim; per-profile cap; review lane; workspace scratch/dir/worktree; no duplicate spawn |
| ContextEngine | legacy byte-identical; threshold; lean tail; prune; anti-thrash; fallback; no transcript growth; telemetry content-free |
| Memory | caps; unique old_text; batch final budget; scan; atomic write; frozen snapshot; staging pin; profile isolation |
| Session search | index idempotent; hidden/demoted; read cap; compaction search; no duplicates; profile isolation; DB failure degrades |
| Profiles | name validation; default compatibility; double-writer refusal; clone exclusions; delete protection; path isolation |
| Bot Mode | 2–6 members; 3 rounds; 10 messages; settle; mention routing; durable send; no duplicate/loss; profile isolation |
| Goals | deterministic acceptance wins; gate before judge; fail-open; parse/transport pause; blocked pause; wait no model calls; budget |
| Security | loop detection; current-turn protection; credential/device/proc deny; symlink/case/NT; noninteractive halt; no false positive on edit->test |
| Learning | memory-only review; read-only tools; user turn cancels; staged deletes; `/learn` hygiene; curator archive-only |
| Subagent v2 | read-only roles cannot write; output schema one correction; worktree isolation; durable status; actions; budget |
| Prompt cache | no new planner; usage fields visible; hit rate correct; system prompt invariant |
| Claude Code | no source copied; behavior tests cite official docs only |

---

## 21. Open decisions for the integrator

1. Kanban statuses: keep `scheduled` or use the wiring's eight?
2. Profile names: Hermes strict regex or wiring's dot-allowing regex?
3. Time units in new SQLite stores: seconds or milliseconds? (Recommend ms.)
4. Compression threshold/floor: plan's `0.60/<128K` or source's `0.50/<512K`? (Recommend plan
   values, documented as a deviation.)
5. Summary cooldown: implement the `60/300/900` timeout ladder plus `600` failure cooldown, or a
   simpler policy?
6. Memory tool schema: advertise `operations` only (Hermes) or both `operations` and top-level
   actions (wiring)?
7. Bot Mode scope: roster + permanent Bot Chat + bounded local group chat only, or routines too?
8. `/learn` authoring: add a Cortex `skill_*` tool, or write skills through `write`/`edit` with
   validation?
9. Background review triggers: on demand only, or after high-signal turns? (Recommend on demand /
   default off.)
10. Judge scope: only `manual` criteria, or also ambiguous acceptance? (Recommend manual only.)
