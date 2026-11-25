# Cortex Agent 改造总纲（Master Plan）

> 状态：**架构评审完成，未开始实施**
> 创建：2026-11-22
> 取代：`docs/AGENT-UPGRADE-PLAN.md`（旧版是任务清单，本文件是总纲；旧文件保留作历史记录）
> 使用方式：上下文被压缩后，**先读本文件第 0、2、3、6、7 节**，再按第 8 节的批次执行；每完成一项在对应工作流勾选，并在第 11 节追加实施记录。

---

## 0. 一页结论

### 0.1 最重要的 12 个判断

1. **Claude Code 的“上下文生命周期 + ReAct 产品化”确实更完整**；Hermes 更强的是**源码可见的压缩失败防护、记忆/学习、Profile/Kanban/Bot 多 Agent 基础设施**。两者不是同一层比较。
2. **不要整体移植 Hermes 的压缩器**。Hermes 的压缩不是一个文件，而是 `ContextEngine` 抽象 + 20 多个协作模块。我们应该学它的**接口和策略**，在 PI runtime 里做一个 TypeScript 版 `ContextEngine`，默认保留现有行为。
3. **不要移植 Hermes 的 prompt cache planner**。我们的 `pi-ai` 已经会在 system / 最后一个 tool / 最后一条消息上打 `cache_control`，已有 cache warmer 和 `cache-stats.ts`。缺的是**指标暴露、压缩交互、UI**，不是缓存实现。
4. **Hermes 的“多 Agent”是三层**：Profile（隔离身份）→ Kanban（跨 Profile 任务板）→ Bot Mode（Desktop 协作 UI）。`delegate_task` 只是函数级子 Agent。上一版只看了 `delegate_task`，这是评估失误。
5. **Profile 是 Cortex 多 Agent 的地基**。没有 Profile，Kanban 的 assignee、Bot Mode 的 bot、per-agent memory/skills/auth 都没有落点。但 Profile 是**状态隔离**，不是 sandbox；文件/网络边界仍要单独做。
6. **我们已有的 run 引擎是优势，不要替换**。它有确定性验收、证据、计划版本、暂停/恢复/预算/恢复；Hermes/Claude Code 的 goal 更偏“LLM judge 续跑”。正确方向是：**保留确定性验收，只对 manual/模糊条件加 judge**。
7. **子 Agent 的第一优先级不是“更多角色”，而是“运行时只读隔离”**。当前 `scout/planner/reviewer` 只是 prompt，仍能写文件；PI runtime 已支持 `--tools` / `--exclude-tools` / `--no-mcp`，可以直接修。
8. **压缩的第一优先级不是“更聪明的摘要”，而是“更早触发 + 不 thrash + 可观测 + 压缩后重注入”**。当前阈值是 `contextWindow - 16384`，对 128K 约 87.5%，对 1M 接近 98%，太晚。
9. **记忆要分面，不要追求“五层”标签**：MEMORY.md、USER.md、project brief、session_search、compaction summary、skills、RAG 各管一类；混在一起会互相污染。
10. **Kanban 不要复制 run 引擎的执行逻辑**。Kanban 只做“任务板 + 派发 + 认领 + 评论 + 评审 + workspace”；卡片执行复用现有 run 引擎。否则会出现两个状态机。
11. **安全优先做“运行时边界”而不是“更多审批弹窗”**：只读子 Agent、路径/密钥硬拒绝、工具循环 guardrail、内存写入审批、sandbox。Hermes 自己也说 approval gate 不是安全边界。
12. **Bot Mode 是最后一步**，且第一版只做本机：roster、永久 Bot Chat、有界 group chat、bot-to-bot、routines；不做跨机 relay、头像/宠物、hosted room。

### 0.2 推荐执行顺序（依赖关系）

```
阶段 0  安全/观测快赢（只读子 Agent、循环 guardrail、cache/压缩指标）
   ↓
阶段 1  ContextEngine 抽象 + 压缩 v1（阈值、剪工具结果、重注入、anti-thrash、遥测）
   ↓
阶段 2  Profile（隔离身份）──┬──> 阶段 3 记忆 + FTS 会话搜索
   ↓                        │
阶段 4  子 Agent v2（schema/worktree/durable/actions）
   ↓
阶段 5  Kanban（复用 run 引擎）
   ↓
阶段 6  安全边界（路径/密钥、内存写入审批、security review、sandbox）
   ↓
阶段 7  Bot Mode（最后）
   ↓
阶段 8  反思/学习（background review、/learn、curator）
   ↓
阶段 9  Goal 增强（contract/gate/subgoal/wait/judge）——可与 5–8 并行
```

### 0.3 明确不做

- 不从泄露版 Claude Code 复制任何代码；Claude Code 只按官方文档做行为级 clean-room。
- 不把 Cortex 改成 Hermes 的 Python gateway / 多平台 bot。
- 不做 GEPA 在线自我改代码；最多离线、人工审核。
- 不默认开启 micro-compaction、每轮 background review、LLM judge 自动完成。
- 不用 Profile 冒充 sandbox。
- 不为了“五层记忆”造抽象；按实际存储面实现。

---

## 1. 评审方法与边界

### 1.1 证据等级

| 等级 | 含义 | 用法 |
| --- | --- | --- |
| A | 直接读源码/接口确认 | Hermes 的模块、Cortex 的模块 |
| B | 官方文档确认 | Claude Code 的行为/边界 |
| C | 从行为/文档推断 | Claude Code 内部实现细节、性能数字 |
| D | 未知 | 泄露源码内部算法（不使用） |

### 1.2 边界

- `NousResearch/hermes-agent` 是 MIT；读了 `agent/`、`tools/`、`hermes_cli/`、`gateway/`、`apps/desktop/src/plugins/hermes-bots/`、`plugins/context_engine/` 的关键模块。
- `puppy-bai/claude-code` 是泄露版 Claude Code 的修复仓库，无许可证；**不读、不复制**。Claude Code 侧只使用 `code.claude.com/docs` 公开文档、公开行为。
- 因此 Claude Code 的**行为**可以学，**内部算法不可知**；总纲中涉及 Claude Code 的实现一律标为 B/C，不假装知道其源码。

### 1.3 模块适配评分

每个模块按五项打分：

- **价值**：正确性 / 成本 / 安全 / 新能力。
- **接缝**：Cortex 是否已有明确接入点。
- **依赖**：是否需要改 runtime bundle、数据库、Profile、前端。
- **风险**：数据迁移、缓存破坏、安全、回滚难度。
- **工作量**：S（<1 天）/ M（1–3 天）/ L（1–2 周）/ XL（>2 周）。

决策类型：

- **Port**：MIT 代码可复用/改写（保留版权声明）。
- **Reimplement**：按接口/行为在 TS 重写。
- **Borrow**：只学设计/产品行为，不复制代码。
- **Skip/Defer**：不做或延后。

---

## 2. 上一版评估的错误与遗漏（Correction Log）

| # | 上一版说法/遗漏 | 修正 |
| --- | --- | --- |
| 1 | “Hermes 压缩更强” | 改为分维度：Claude Code 的压缩**产品生命周期**更完整；Hermes 的**失败防护/算法可验证性**更显式 |
| 2 | 只把多 Agent 看成 `delegate_task` | Hermes 是多层：Profile 隔离、Kanban 任务板、Bot Mode 协作 UI、delegate_task 子 Agent |
| 3 | 建议移植 Hermes prompt cache 分层 | 不必要：`pi-ai` 已打 cache_control，已有 cache warmer / cache-stats；我们缺观测和压缩联动 |
| 4 | 把压缩当成单点改动 | Hermes 是 `ContextEngine` ABC + 20 多个模块；应先建接口，再实现策略 |
| 5 | 低估子 Agent 现状 | 已有批量并行、状态、4 并发；缺的是工具隔离、schema、worktree、durable、actions |
| 6 | 认为 Profile 需要重写整个 core | core 的 `coreProcess` 在 WS connection 闭包内，profile 可按连接隔离；真正要改的是全局路径常量和状态传递 |
| 7 | 记忆注入方式未核 | engine 支持 `--append-system-prompt <file>`，`resolvePromptInput` 会读文件；可用每会话快照文件，避免 mid-session 改 prompt |
| 8 | 会话搜索需要外部依赖 | Node 26 内置 `node:sqlite` 已验证可用；不需要 better-sqlite3 |
| 9 | Kanban 要重做执行 | run 引擎已有 plan tasks/acceptance/budget/recovery；Kanban 只做 board/dispatcher，执行复用 run 引擎 |
| 10 | 安全只列了审批/plan mode | 还缺：工具循环 guardrail、路径/密钥硬拒绝、内存写入审批、security review、sandbox |
| 11 | Goal 只想到 judge | Hermes 有 contract、quality gate、subgoal、wait、judge 五件套；我们应保留确定性验收，只补缺的 |
| 12 | 对 Claude Code 内部压缩算法下结论 | 源码不可用；只能按公开文档描述行为，不能声称知道其算法 |
| 13 | “五层记忆”当作既定架构 | 官方不是硬编码五层；实际是 memory 文件、provider、session_search、compaction、skills 等存储面 |
| 14 | 缓存前缀可能被动态内容破坏 | 我们的动态内容（goal/plan/project brief/RAG）在 user message，方向正确；风险主要是 mid-session 重建 system prompt，需要加不变量测试 |
| 15 | 把 cache 指标 UI 当成缺失项 | `SessionContextButton.tsx` 已展示上下文用量、cache 命中率、input/cacheRead/output 和成本；真正缺的是**压缩次数/触发原因/block reason/压缩前后 token** |

---

## 3. 两家工程的模块级事实

### 3.1 Hermes Agent（A 级，源码）

#### 3.1.1 Agent loop

- `agent/conversation_loop.py`：外层 turn loop + 内层 tool loop；`while (s.api_call_count < agent.max_iterations && iteration_budget.remaining > 0) or _budget_grace_call`。
- `agent/iteration_budget.py`：线程安全 `IterationBudget`；父 Agent 默认 500，子 Agent `delegation.max_iterations` 默认 50；`execute_code` 可 refund。
- 每轮 phase 拆分：`begin_iteration` → `prepare_iteration` → `assemble_api_request` → `run_preflight_gate` → API retry → normalize response → tool round / finish。
- 有 wall-clock `run_budget_seconds`，80% 时注入一次 wrap-up notice；有 stall/重复/空响应等 guard。
- API 可中断；工具并发；fallback model；预算 grace call。

**可学**：显式 `IterationBudget`、phase 化、预算 wrap-up、子 Agent 独立预算。
**不可直接抄**：Python 的 `run_agent`/gateway 生命周期。

#### 3.1.2 上下文压缩：不是单文件，是 ContextEngine 抽象

- `agent/context_engine.py`：`ContextEngine` ABC，方法包括：
  - `update_from_response(usage)`
  - `should_compress(prompt_tokens)` / `should_compress_info()`（返回 block reason）
  - `compress(messages, current_tokens, focus_topic, force, memory_context)`
  - `prune_tool_results_only(messages, current_tokens, cold_cache, turn_start)`
  - `select_context(request_messages, ...)`（请求级替换，不写 transcript）
  - `on_turn_complete(messages, usage, ...)`
  - `on_session_start/end/reset`
  - `get_tool_schemas()` / `handle_tool_call()`
  - `clone_for_agent()` / `update_model()`
- `plugins/context_engine/__init__.py`：bundled/user 插件发现；`context.engine` 选一个；默认 `compressor`。
- `ContextCompressor`（`agent/context_compressor.py`）是该接口的默认实现，拆成：
  - `context_compressor_prune.py`（旧工具结果）
  - `context_compressor_tail.py`（尾部预算/lean）
  - `context_compressor_summary.py`（摘要）
  - `context_compressor_window.py`（窗口规划）
  - `context_compressor_durable.py`（持久状态）
  - `context_compressor_telemetry.py`（遥测）
  - `conversation_compression.py` + 多个子模块（lease/fence/commit/checkpoint/archive）
- 触发：默认阈值 50%；小窗口下限 75%；`threshold_tokens` 可被辅助模型窗口/绝对 cap 夹紧。
- 尾部：lean 模式约 2.5% 窗口，10K–25K 夹紧；保护最近真实用户消息；旧工具结果降级 stub + 恢复指针。
- 失败防护：
  - `_ineffective_compression_count >= 2` 熔断；
  - 300s 恢复窗口，到期允许一次探测；
  - summary 失败平直 600s cooldown；timeout/stall 才是 60/300/900s 阶梯；
  - 结构 no-op 300s 退避，不计无效；
  - 确定性 fallback summary；
  - 压缩后 transcript 不能变大，否则拒绝提交；
  - 压缩提交有 fence/lease，防止并发/超时后 late worker 改写 live transcript。
- 压缩后：结构化 handoff（Goal/Constraints/Completed/Active/Blocked/Decisions/Errors/Resolved/Relevant Files/Critical Context）、机械锚点、user 原文、`session_search` 恢复指针。
- 遥测：`trigger_source`、`route`、`commit_status`、`failure_class`、`messages/tokens before/after`、`method`（llm/fallback/none）、`tool_results_pruned`；不记录正文。

**结论**：我们应学 **接口 + 策略 + 状态机**；不要在 Cortex 里复刻 20 个 Python 文件。

#### 3.1.3 Prompt cache

- `agent/prompt_caching.py`：默认 4 个 `cache_control` 断点：静态 system 前缀、system prompt 结尾、最后 2 条非 system 消息；无静态前缀时 1 个 system + 最后 3 条。
- TTL：5m/1h；`auto` 模式先 5m，首次 >5min 暂停后升 1h；有 `prompt_cache_lifecycle`（tier/economics/edge/replay/warmer）。
- 缓存断点只在压缩边界允许破坏；动态内容通过 user message/tool result 注入。
- 有 cache 经济学、warm 成本/收益、cache 命中统计。

**结论**：这套设计很完整，但**我们的 `pi-ai` 已有等价能力**：
- `anthropic-messages.ts` 对 system、最后 tool、最后 user/assistant/tool result 打 `cache_control`；
- `openai-completions.ts` 支持 Anthropic 风格 cache control；
- `cache-warmer.ts` + `cache-stats.ts` 已存在；
- core 已把 `cacheRead/cacheWrite` 发给前端，settings store 已用于成本估算。
**不要重写缓存层**；只补：UI、压缩阈值联动、mid-session system prompt 不变量、cache 命中率展示。

#### 3.1.4 记忆

- `agent/memory_provider.py`：`MemoryProvider` ABC；生命周期 `initialize → system_prompt_block / prefetch / sync_turn → tool dispatch → shutdown`；一次只启用一个外部 provider；profile 绑定；后台线程必须 `ctx_bound`。
- `agent/memory_manager.py`：多 provider 管理、prefetch、sync、tool schema、`on_pre_compress` checkpoint、`on_memory_write` 镜像、`on_delegation`、shutdown。
- `tools/memory_tool.py` + `tools/memory_tool_store.py`：
  - `MEMORY.md` 上限 2,200 字符；`USER.md` 上限 1,375 字符；
  - 会话开始冻结注入 system prompt；mid-session 写入磁盘但不改当前 prompt（保 prefix cache）；
  - 单 `memory` 工具：`add` / `patch` / `remove` / `batch`；
  - `old_text` 必须唯一；缺失时返回当前 entries 让模型重试；
  - 破坏性操作可走 write approval / staging，审批时 pin 住匹配的完整 entry，防止 old_text 重新匹配到新内容；
  - 内容扫描（prompt injection / credential / SSH backdoor / 不可见 Unicode）。
- `tools/session_search_tool.py`：
  - SQLite session DB + FTS5；
  - 四种形态：discovery（query）、scroll（session_id + around_message_id）、read（session_id，head/tail）、browse（无参）；
  - hidden sources：kanban/subagent/tool；demoted：cron（仍可搜但排在 interactive 后）；
  - 压缩归档消息可搜；rewind 隐藏；行内容 cap；lineage 去重；redaction。
- 外部 provider（Honcho/Mem0 等）是可选层，不是必需。

**结论**：记忆工具和 FTS 搜索都值得做；外部 provider 延后。

#### 3.1.5 Profiles

- `hermes_cli/profiles.py`：
  - `~/.hermes/profiles/<name>/`，独立 `config.yaml`、`.env`、`SOUL.md`、`memories/`、`sessions/`、`skills/`、`cron/`、`state.db`、`logs/`、`plans/`、`workspace/`、`home`；
  - `default` = `~/.hermes`；
  - 名称严格校验，防路径穿越；
  - 一个 Profile 一个 Agent 进程；禁止两个 writer 共用一个 home；
  - `create_profile` 支持 clone config / clone all / no credentials / independent auth；
  - multiplexed gateway 可服务多个 profile；每个 profile 独立 memory/session/auth；
  - **Profile 不是 sandbox**：不限制文件系统/网络；`terminal.cwd` 是 workspace；sandbox 是另一个维度；
  - Bot = Profile + roster metadata + canonical Bot Chat；不是新 primitive。
- `agent/system_prompt.py` 会注入 active profile/home 行；profile 切换需要新 session/新 agent。

**结论**：Cortex 要做 Profile，但可以先做“最小可用”：独立目录、config/model/auth 回退、memory/skills/sessions、UI 切换；不做 clone/export/多机 relay。

#### 3.1.6 Kanban

- `hermes_cli/kanban_db.py`：
  - SQLite 表：`tasks`、`task_links`、`task_comments`、`task_events`、`task_runs`、`task_attachments`、`kanban_notify_subs`；
  - tasks 字段：assignee、status、priority、workspace_kind/path、branch、project_id、claim_lock/expires、tenant、result、idempotency_key、consecutive_failures、worker_pid/started_at、max_runtime、heartbeat、current_run_id、skills、model_override/provider_override/reasoning_effort/max_retries、goal_mode/goal_max_turns、session_id、block_kind/recurrences；
  - 状态：triage / todo / ready / running / blocked / review / done / archived。
- `hermes_cli/kanban_db_dispatch.py`：
  - `dispatch_once` 单写者锁；claim TTL；stale/crashed worker 回收；PID + spawn fingerprint；连续失败 circuit breaker；max in progress；per-profile cap；review dispatch；failure limit。
  - worker 是完整 OS 进程，`HERMES_HOME` 指向 assignee profile；env 走 allowlist，不继承 dispatcher secrets；`HERMES_SESSION_SOURCE=kanban`。
  - 三种 workspace：scratch（完成清理）、dir:<abs>（共享）、worktree（git worktree）。
- `kanban_*` 工具集：show/list/create/link/comment/complete/request_review/request_changes/block/heartbeat/attach...
- `delegate_task` vs Kanban：前者是函数调用、匿名 child、无持久身份；后者是持久工作队列，任务是行、handoff 是行，任何 Profile/人可读写。
- goal-mode card：worker 内部跑 Ralph-style goal loop。

**结论**：Kanban 的价值是**跨 Profile 的持久任务板 + 派发/认领/评审**，不是又一个计划器。我们应只做 board/dispatcher，执行复用 run 引擎。

#### 3.1.7 Bot Mode

- `apps/desktop/src/plugins/hermes-bots/` + `website/docs/user-guide/bot-mode.md`：
  - Bot = Profile；roster 显示头像、最新消息、未读、运行状态；
  - 每个 Bot 永久 Bot Chat；`/new` 压缩而非 fork；
  - Group chat 2–6 bots；用户消息触发最多 3 轮成员回合；@mention；无 mention 时全体可回复；每轮最多 10 条消息；3 轮后 settle；`@user` 升级；每个 bot 保留自己的 `Group: <name>` 会话；
  - Bot-to-bot：持久 Bot Chat + 来源归属；底层是 CLI handoff `hermes -p <bot> chat --in ~ -c "Bot Chat"`；
  - routines：按 bot 的 cron，命名空间 `[bot:<name>]`；
  - 跨机 relay、hosted room、头像/宠物是附加层；
  - 发送有 durable journal / idempotency event_id，防重复/丢失。

**结论**：Bot Mode 是 Profile 的 UI 层；先 Profile + Kanban，再做有界 group chat/bot-to-bot。第一版不做跨机。

#### 3.1.8 Delegation

- `tools/delegate_tool.py`：
  - 单 `goal` 或批量 `tasks[]`；batch 并行，`max_concurrent_children` 默认 10（可配）；`max_spawn_depth` 控制嵌套；`role` 由 depth 派生（leaf/orchestrator），模型不能靠命名提权；
  - 顶层 delegation **总是后台**；`action=spawn/list/steer/stop/continue`；结果在 turn 之间投递；
  - `output_schema`：首轮告知 child，父进程校验，失败一次 bounded correction；保留 raw summary + `schema_valid`/`schema_errors`；
  - child toolsets = 父 toolsets 交集；屏蔽 `delegate_task`（leaf）、`clarify`、`memory`、`send_message`、`cronjob_manage`；
  - child 独立 terminal/session，不继承父 conversation；
  - `group` 控制结果投递粒度；
  - child 摘要自报，不当作已验证事实；外部副作用要可验证 handle；
  - durable work 应走 cron/terminal background，而不是 subagent。

**结论**：我们的 `subagent` 已有 batch/4 并发/状态，但缺 actions、schema、worktree、durable、工具交集、read-only 强制。

#### 3.1.9 Goals

- `hermes_cli/goals.py` + `goal_command.py`：
  - `GoalState`：goal/status/turns/max_turns/verdict/reason/parse_failures/transport_failures/subgoals/wait fields/contract/gates；
  - 每轮后 judge（aux model），verdict `done/blocked/continue/wait/skipped`；
  - fail-open：judge 错误 → continue；连续 parse/transport 失败有上限，最终 pause；
  - completion contract：outcome/verification/constraints/boundaries/stop_when；
  - quality gate：shell 命令，ALL pass 才允许 judge done；失败输出直接作为 continuation evidence；默认 3 retries、5 分钟超时；
  - subgoal：中途追加验收条件，judge 必须全部满足；
  - wait：等 pid/session/watch pattern/time，不烧 turn；
  - 持久化在 session state_meta；用户消息优先于 continuation。
- 我们的 run 引擎已有更强的确定性验收（file/command/json/manual），但缺 wait/subgoal/judge/quality gate 抽象。

#### 3.1.10 安全

- `SECURITY.md`：approval gate 不是安全边界；sandbox/容器/OS 权限才是；Skills Guard；egress redaction。
- `agent/tool_guardrails.py`：
  - 每轮工具调用签名（tool + canonical args hash）；
  - 相同调用/相同结果 streak、2–4 周期循环检测；
  - exact failure / same-tool failure / idempotent no-progress 阈值；
  - 交互式默认 warn-only；无人值守默认 hard stop；
  - 每轮 web_search/subagent 上限；
  - 重复结果可替换为 stub + 持久化路径。
- `agent/file_safety.py`：profile homes、credential stores、密钥文件、路径边界、symlink/realpath、MCP/工具读取拦截。
- 我们没有 sandbox；有 approval/plan-mode/origin 检查。

#### 3.1.11 反思/学习

- `agent/background_review.py`：
  - 每个 turn 后可 fork review agent；同一 cached prefix/tools；工具白名单（memory/skills + read-only 文件工具）；写工具拒绝；
  - `_REVIEW_MAX_ITERATIONS=16`；输入 token 预算（默认 75% context，cap 600K，fallback 120K）；用户新 turn 取消 review；
  - 写 memory/skill 通过受控工具，不直接改代码/系统提示词；
  - 失败 fail-open。
- `/learn`（`agent/learn_prompt.py`）：把目录/URL/“刚才做的事”蒸馏成 SKILL.md；严格 frontmatter/章节/大小/来源卫生/prompt injection 清洗。
- `agent/curator.py`：技能生命周期；默认只做确定性 stale/archive；LLM consolidation 默认关闭；只 archive 不 delete；pinned/cron 保护。
- `hermes-agent-self-evolution`：DSPy/GEPA 离线优化技能；Phase 1 已实现，工具描述/系统提示词/代码是计划；有测试/大小/cache/语义/人工 PR 护栏。

**结论**：先做 background review（memory-only）+ `/learn` + curator 确定性 prune；GEPA 不做运行时。

### 3.2 Claude Code（B/C 级，公开文档）

| 模块 | 公开行为 | 可学/不可学 |
| --- | --- | --- |
| Agent loop | gather → act → verify；模型驱动；工具反馈；checkpoints/rewind；queue/steer | 学 loop 状态与 UX；内部实现不可知 |
| 上下文 | 自动 compaction；`/compact`；压缩后重新注入 CLAUDE.md、auto memory、技能、最近文件、plan；工具结果清理；thrashing 停止 | 学生命周期/重注入；算法细节不可知 |
| Memory | CLAUDE.md/AGENTS.md 层级 + rules；auto memory `MEMORY.md` 只加载前 200 行/25KB；skills 按需加载 | 学 cap/冻结/层级；我们有 project brief，可融合 |
| Subagents | Explore/Plan 只读（Write/Edit denied）；general-purpose 读写；fresh context；parallel 20；nested 3；background；结果 summary/scan | 学运行时工具隔离；我们已有 `--tools` |
| Agent Teams | lead/teammates；共享 task list；mailbox；peer messaging；权限继承；实验性/session-scoped | 学任务板/mailbox；不做第一版 |
| Worktrees | 每个并行会话独立 git worktree；`.worktreeinclude`；清理 | 学隔离；我们 subagent/Kanban 需要 |
| Permissions/sandbox | 权限模式；sandboxed Bash（文件/网络）；trust；prompt injection 防护 | 学边界；我们缺 sandbox |
| Security review | security-guidance 插件：每次编辑正则、每轮 diff review、commit/push 深度 review；`/security-review` | 学 review 模式；我们只有 approval/plan mode |
| Prompt cache | system/project/conversation 三层；动态 plan/skills 作为消息；缓存失效规则；5m/1h；cache 统计 | 我们 `pi-ai` 已有 cache control；补指标/阈值 |
| Checkpointing | 跟踪/回滚文件与对话；`/rewind` | 我们有 session rewind；缺文件级 checkpoint |
| Goal | `/goal` evaluator；后台任务 defer；idle check-in；错误清空/暂停 | 学 wait/check-in；保留我们的确定性验收 |
| Skills/hooks | 技能按需加载；hooks 生命周期；插件 | 我们已有 skills/commands；可补 hooks/curator |

**注意**：Claude Code 的“更完善”主要是**产品行为/生命周期**；其内部压缩算法、缓存断点、agent loop 实现不可从合法来源确认。总纲只按公开行为设计验收标准。

### 3.3 Cortex 当前真实接缝

| 层 | 现状 | 关键文件 |
| --- | --- | --- |
| WS/Core | 每个 WS connection 一个 `coreProcess`；全局路径常量 `CORTEX_DIR/CORTEX_AGENT_DIR/CORTEX_SESSION_DIR` | `server/cortex-core.mjs:5269`、`:5406` |
| Engine spawn | `--session-dir`、`--session`、`--provider/--model`、`--thinking`；环境变量 `PI_CODING_AGENT_DIR` | `server/cortex-core.mjs:5421` |
| System prompt | `SYSTEM.md` + `APPEND_SYSTEM.md`；engine 支持 `--system-prompt` / `--append-system-prompt <file>`；`resolvePromptInput` 读文件 | `runtime/.../cli/args.ts:121`、`resource-loader.ts:195` |
| Dynamic context | runtime identity/output format/goal/plan mode/project brief/RAG 全部拼进 user message | `server/cortex-core.mjs:6160-6195` |
| Compaction | 硬编码：`shouldCompact(contextTokens > contextWindow - reserveTokens)`；默认 `reserveTokens=16384`、`keepRecentTokens=20000`；结构化 summary；无 anti-thrash | `runtime/.../compaction/compaction.ts:126,267` |
| Compaction integration | `AgentSession._compactBeforeNextAssistantResponse` / `_runAutoCompaction`；extension 只能观察 `session_compact`，不能控制阈值 | `runtime/.../agent-session.ts:830,3265` |
| Prompt cache | `pi-ai` 已打 `cache_control`；`cache-warmer.ts`；`cache-stats.ts`；usage 已含 cacheRead/cacheWrite | `runtime/packages/ai/src/api/*`、`core/cache-*` |
| Stats | `SessionContextButton.tsx` 已展示上下文用量、cache 命中率、input/cacheRead/output、成本；缺压缩次数/触发原因/block reason/压缩前后 token | `cortex-core.mjs:5666`、`SessionContextButton.tsx`、`useSettingsStore.ts` |
| Subagent | 批量并行 4；角色只是 prompt；`spawn(entry, --no-session, --thinking, --provider, --model)`；无 `--tools`、schema、worktree、durable、actions | `server/extensions/cortex-subagent.js` |
| Run engine | 持久 run、plan 版本、验收、预算、暂停/恢复、恢复、反思；任务 `agentRole` 仅元数据 | `server/run-store.mjs`、`run-executor.mjs`、`run-verifier.mjs` |
| Memory | project brief + BM25 RAG；无 MEMORY/USER、无 memory 工具、无 FTS | `cortex-core.mjs:6183`、`:2180` |
| Search | runtime `grep` 工具；无 session FTS | `runtime/.../tools/grep.ts` |
| Security | approval modes、plan-mode tool_call guard、Origin allowlist、redteam；无 sandbox/security review/loop guard | `cortex-approval.js`、`cortex-purge` |
| Sessions | engine JSONL 保留 message/compaction/context_edit 等 entry；core `conversations.json` | `runtime/.../session-manager.ts:91` |
| SQLite | Node 26 `node:sqlite` 可用（DatabaseSync/StatementSync/FTS5） | 已验证 |

---

## 4. 工程模块适配矩阵

> 这是本总纲的核心。每个模块单独判断“值不值得学/怎么学”。

### 4.1 P0：正确性、成本、安全

| 模块 | 来源 | 机制 | Cortex 接缝 | 决策 | 工作量 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| ContextEngine 抽象 | Hermes | `should_compress/compress/prune/select_context` 接口 + 插件 | runtime compaction/agent-session | **Reimplement (TS)** | L | 所有压缩改造的承接点；避免继续把逻辑塞进 `agent-session.ts` |
| 压缩阈值/尾部策略 | Hermes | ratio + lean tail + 用户消息保护 | ContextEngine | **Reimplement** | M | 当前 87.5% 触发太晚；lean 可显著降 token |
| 压缩失败防护 | Hermes | 2 次无效熔断、300s 探测、summary 失败 600s、timeout 60/300/900、确定性 fallback | ContextEngine | **Reimplement** | M | 当前没有；长会话会反复压缩/卡死 |
| 压缩后重注入 | Claude Code | 重新注入项目说明/记忆/技能/plan/最近文件 | ContextEngine + system prompt | **Borrow behavior** | M | 当前压缩后只靠 summary，容易丢项目约束 |
| 工具结果清理 | Hermes | 旧结果 stub + 恢复指针 | ContextEngine | **Reimplement** | M | 降 token，且不必等 LLM 压缩 |
| 压缩遥测 | Hermes | trigger/status/tokens/method/failure | runtime + core + UI | **Reimplement** | S | 没有指标就无法判断策略是否有效 |
| 显式 Turn/Iteration 预算 | Hermes | `IterationBudget` + wrap-up | agent-loop/agent-session | **Reimplement** | M | 当前没有统一上限 |
| 工具循环 guardrail | Hermes | 相同调用/循环/无进展检测 + 上限 | runtime tool executor | **Reimplement** | M | 防止死循环烧钱；比“更多提示词”有效 |
| 只读子 Agent | Claude Code | 工具 allowlist/deny | `cortex-subagent.js` + `--tools` | **Borrow/Implement** | S | 当前角色仅 prompt，能写文件 |
| 压缩指标（扩展已有 UI） | ours | `cache-stats.ts` + `SessionContextButton.tsx` | core + React | **Implement** | S | cache/上下文已展示；只补压缩次数/原因/block/前后 token |
| 路径/密钥硬拒绝 | Hermes | profile homes/credentials/symlink | core tool guard | **Reimplement** | M | 现有 approval 不足以阻止误读 |

### 4.2 P1：能力与多 Agent

| 模块 | 来源 | 机制 | Cortex 接缝 | 决策 | 工作量 | 理由 |
| --- | --- | --- | --- | --- | --- | --- |
| Profile 隔离 | Hermes | 独立 home/config/auth/memory/sessions/skills | core `ProfileContext` | **Reimplement minimal** | L | Kanban/Bot 的地基；先做最小 |
| MEMORY/USER + memory 工具 | Hermes | 冻结快照、cap、add/patch/remove/batch、写入审批 | core MemoryStore + extension | **Reimplement** | M | 跨会话长期记忆；与 project brief 分工 |
| FTS5 session_search | Hermes | discovery/scroll/read/browse；hidden/demoted | core SQLite + extension | **Reimplement** | M | 历史会话可检索；压缩后可恢复 |
| 子 Agent output_schema | Hermes/Claude | JSON Schema + 一次修正 + raw 保留 | `cortex-subagent.js` | **Reimplement** | S | 结构化结果，父 Agent 可验 |
| 子 Agent worktree | Claude/Hermes | git worktree 隔离 | subagent/board | **Reimplement** | M | 并行写同一文件会冲突 |
| 子 Agent durable/background | Hermes | 持久状态、结果在 turn 间投递、actions | subagent store | **Reimplement** | M | 当前进程内 Map，崩溃即丢 |
| 子 Agent actions | Hermes | list/steer/stop/continue | subagent tool | **Reimplement** | M | 运行中可控 |
| Kanban board/dispatcher | Hermes | SQLite board + claim + worker + comments/review | core + run engine | **Reimplement minimal** | L | 跨 Profile 任务编排；执行复用 run |
| Goal contract/gates/subgoals/wait | Hermes | contract、shell gate、subgoal、wait pid/session/time | run engine | **Reimplement** | M | 补我们 goal 的“等待/追加验收/质量门” |
| Security review | Claude Code | 只读 review + 每编辑/每轮 diff | subagent + extension | **Borrow behavior** | M | 我们只有审批，没有 review |
| Sandbox | Claude Code/Hermes | OS/容器边界 | terminal tool | **Borrow/Implement** | L | 先 macOS sandbox-exec，再跨平台 |
| File checkpoint/rewind | Claude Code | 文件快照/回滚 | core/session | **Reimplement** | M | 现在只有 session fork/rewind |

### 4.3 P2/P3：产品差异化/研究

| 模块 | 来源 | 机制 | Cortex 接缝 | 决策 | 理由 |
| --- | --- | --- | --- | --- | --- |
| Bot Mode roster/group chat | Hermes | Profile UI、group rounds、bot-to-bot、routines | React + core | **Reimplement subset** | 最后做；先 Profile/Board |
| Agent Teams task list/mailbox | Claude Code | lead/teammates、共享任务/消息 | board + subagent | **Borrow/Defer** | 与 Kanban 重叠，先 Kanban |
| Background review | Hermes | fork review、tool whitelist、预算 | core + engine | **Reimplement subset** | 先 memory-only，默认 off |
| `/learn` | Hermes | 技能蒸馏 prompt | skills | **Reimplement** | 低成本，价值明确 |
| Curator | Hermes | 确定性 stale/archive；LLM 合并可选 | skills | **Reimplement deterministic** | 先 prune/archive，不做 LLM 合并 |
| GEPA/DSPy | Hermes companion | 离线技能进化 | 独立流水线 | **Skip/Defer** | 不在运行时；人工审核 |
| Micro-compaction | Hermes | 每轮吸收最老 exchange | ContextEngine | **Defer/opt-in** | 每轮破坏 cache；默认关闭 |
| External memory provider | Hermes | Honcho/Mem0 等 | MemoryProvider | **Defer** | 第一版内置足够 |
| 跨机 Bot relay | Hermes | Desktop relay/DM | — | **Skip** | 单机桌面优先 |
| 4 断点 cache planner | Hermes | 静态 system/工具/消息断点 | pi-ai | **Skip** | 已有等价 cache control；不重复 |

---

## 5. 目标架构

### 5.1 分层图

```
┌──────────────────────────────────────────────────────────────┐
│ Frontend (React)                                             │
│  Profile switcher │ RunPanel │ Board │ Bots/Group │ Metrics   │
└───────────────────────────────┬──────────────────────────────┘
                                │ WS/HTTP
┌───────────────────────────────▼──────────────────────────────┐
│ Cortex Core (Node)                                           │
│  ProfileRegistry ─ SessionService ─ MemoryStore              │
│  SessionSearch(FTS5) ─ TaskBoard(SQLite) ─ RunEngine         │
│  Approvals/Security ─ Scheduler ─ Observability              │
└───────────────────────────────┬──────────────────────────────┘
                                │ JSONL RPC
┌───────────────────────────────▼──────────────────────────────┐
│ PI Runtime (Node)                                            │
│  AgentLoop + TurnBudget/Guardrails                           │
│  ContextEngine ─ LegacyCompressor / CortexCompressor         │
│  Cache (pi-ai cache_control + warmer + stats)                │
│  Tools: read/write/edit/bash/grep/find/ls/memory/search/...  │
│  Extensions: approval/subagent/memory/session_search/...      │
└──────────────────────────────────────────────────────────────┘
```

### 5.2 四个核心抽象

#### A. `ProfileContext`（Core）

```ts
interface ProfileContext {
  id: string;                 // "default" | custom
  home: string;               // ~/.cortex or ~/.cortex/profiles/<id>
  agentDir: string;           // config/models/auth/skills/extensions
  sessionDir: string;
  memoryDir: string;
  skillsDir: string;
  stateDir: string;           // runs/tasks/kanban/subagents
  authPath: string;
  modelsPath: string;
}
```

- 默认 Profile 映射现有路径，保证兼容。
- 每个 WS connection 解析一次；engine env、run store、memory、search、board 都从 context 取路径。
- 禁止两个 writer 共用一个 Profile home。
- Profile **不是 sandbox**；文档/UI 必须写明。

#### B. `ContextEngine`（Runtime）

```ts
interface ContextEngine {
  readonly name: string;
  updateFromResponse(usage: Usage): void;
  shouldCompress(input: {
    promptTokens: number;
    contextWindow: number;
    messages: AgentMessage[];
    phase: "preflight" | "post_response" | "manual" | "overflow";
  }): CompressionDecision;
  compress(input: CompressionInput): Promise<CompressionResult>;
  pruneToolResults?(input: PruneInput): Promise<PruneResult>;
  selectContext?(input: SelectInput): AgentMessage[] | null;
  onTurnComplete?(input: TurnCompleteInput): void;
  onSessionStart?(ctx: SessionContext): void;
  onSessionEnd?(ctx: SessionContext): void;
  getStatus(): ContextStatus;
}

interface CompressionDecision {
  should: boolean;
  reason?: "threshold" | "manual" | "overflow";
  blockReason?: "cooldown" | "ineffective" | "structural" | "thrashing";
  detail?: string;
}
```

默认实现 `LegacyCompressor` 包装现有 `shouldCompact` / `compact`，行为不变；新实现 `CortexCompressor` 逐步开启。

#### C. `TaskBoard`（Core）

- SQLite `~/.cortex/kanban.db`，按 Profile 共享（或 per-profile board，先单 board）。
- 表：tasks / task_links / task_comments / task_events / task_runs。
- 卡片可绑定 `run_id`；dispatcher 只负责 claim/spawn；执行调用 `runTaskOnEngine` 或 run 引擎。
- 状态：triage/todo/ready/running/blocked/review/done/archived。
- 先单机、单 board、无跨机。

#### D. `MemoryStore`（Core）

- `~/.cortex/memories/MEMORY.md`、`USER.md`（profile-scoped）。
- 会话启动生成 `memory-snapshot.md`，通过 `--append-system-prompt <file>` 注入；会话中写入磁盘但不改当前 prompt。
- `memory` 工具：add/patch/remove/batch；cap；old_text 唯一；破坏性操作审批；注入扫描。
- `session_search` 独立 SQLite FTS5，不塞进 MEMORY。

---

## 6. 工作流与详细任务

### WS0：安全/观测快赢（P0，先做）

#### 0.1 只读子 Agent 工具集

**文件**：`server/extensions/cortex-subagent.js`

- [ ] `READ_ONLY_ROLES = new Set(['scout','planner','reviewer'])`。
- [ ] 子进程 args：
  - 只读：`--tools read,grep,find,ls` + `--no-mcp`；或 `--exclude-tools write,edit,bash,powershell`。
  - worker：保持现有工具；orchestrator 后续加 `subagent` + 深度限制。
- [ ] 子进程 env 增加 `CORTEX_SUBAGENT_ROLE`；日志/状态可见。
- [ ] 子 Agent 只能使用父 Agent 拥有的工具（交集）；不因角色获得新工具。
- 测试：
  - 只读角色调 write/edit/bash → 工具层拒绝；
  - worker 可写；
  - 只读角色仍能 read/grep/find/ls。

**验收**：同一任务分别让 scout 和 worker 尝试写文件，scout 必须失败且错误可见。

#### 0.2 工具循环 guardrail

**文件**：runtime tool executor / 新 `core/tool-guardrails.ts`

- [ ] 记录每轮 `(toolName, canonicalArgsHash, resultHash)`。
- [ ] 检测：
  - 连续相同调用/相同结果（阈值 3）；
  - 2–4 周期循环；
  - 同工具失败次数；
  - 无进展的幂等调用。
- [ ] 交互式：先 warn，再 block；无人值守（run/subagent/kanban）：直接 halt。
- [ ] 每轮 `web_search` / `subagent` 上限。
- [ ] block 时返回 synthetic tool result + 恢复建议，不直接杀 turn（除无人值守）。
- 测试：
  - 构造连续 5 次相同 grep → warn/block；
  - A,B,A,B 循环 → 检测；
  - run 任务默认 halt；
  - 正常 edit→test 不被误判。

#### 0.3 压缩指标（扩展现有上下文面板）

**现状已确认**：`src/components/chat/SessionContextButton.tsx` 已经展示上下文用量、cache 命中率、input/cacheRead/output、成本；`getSessionStats()` 已返回这些字段。**不要重建 cache UI**。

**文件**：`runtime/.../agent-session.ts` 的 `getSessionStats`、`server/cortex-core.mjs` 的 compaction 事件转发、`src/components/chat/SessionContextButton.tsx`

- [ ] `getSessionStats` 增加 `compactionCount`、`lastCompaction?: { reason, tokensBefore, tokensAfter, method, blockReason }`。
- [ ] core 转发 `compaction_start` / `compaction_end`（或 stats 字段）到前端。
- [ ] 在现有 popover 增加“压缩次数 / 最近一次 / 触发原因 / block reason”；无数据显示“未报告”。
- [ ] 子 Agent token 在 subagent 面板单独显示（后续）。
- 测试：stats 无压缩时显示 0/—；压缩后计数和前后 token 正确；无 cache 字段不伪造。

#### 0.4 压缩后重注入的最小版

- [ ] `ContextEngine` 尚未就绪前，先在 `_compactBeforeNextAssistantResponse` 后把项目 brief/plan/最近文件路径重新拼到下一次请求；不 mid-turn 改 system prompt。
- [ ] 后续由 ContextEngine 接管，避免双份逻辑。
- 测试：压缩后请求包含 project brief/plan；旧消息被 summary 替换。

### WS1：ContextEngine + 压缩 v1（P0，基础）

#### 1.1 引入 ContextEngine 接缝

**文件**：
- 新 `runtime/packages/coding-agent/src/core/context-engine/types.ts`
- 新 `.../context-engine/legacy-compressor.ts`
- 新 `.../context-engine/cortex-compressor.ts`
- `agent-session.ts`：`_exceedsCompactionThreshold` / `_compactBeforeNextAssistantResponse` / `_runAutoCompaction` 改为调用 engine。
- `settings-manager.ts`：`compaction` 配置。

- [ ] 默认 `engine = "legacy"`，行为与现在逐字节一致；feature flag 切换 `cortex`。
- [ ] `LegacyCompressor` 直接调用现有 `shouldCompact` / `compact`。
- [ ] `CortexCompressor` 先实现阈值、prune、summary、guard；未完成部分回退 legacy。
- [ ] `session_compact` 事件携带 engine name/status。
- 测试：legacy 快照测试；cortex 开关；压缩结果可通过现有 session 读取。

#### 1.2 阈值与尾部

- [ ] `thresholdRatio` Cortex 初始取 0.60（Hermes 自身默认 0.50）；小窗口（<128K）最低 0.75；`reserveTokens` 仍作为输出预留。两者都可配置，不要把它写成“Hermes 默认 0.60”。
- [ ] per-model override（最长子串匹配，参考 Hermes）。
- [ ] `keepRecentTokens` 默认 20K；lean tail 2.5% 窗口，10K–25K 夹紧；至少保留 1 条真实 user 消息。
- [ ] 保护首 3 条非 system 消息；工具调用/结果对不拆。
- [ ] 估算 token 使用真实 usage 优先，无 usage 时 chars/4。
- 测试：40K/80K @128K；1M 窗口；压缩后低于阈值；user 消息仍在。

#### 1.3 工具结果 prune

- [ ] 每次请求前（或 turn 结束）对旧工具结果做 deterministic prune：
  - 超过 N 字符、非当前 turn、非受保护尾部；
  - 替换为一行 stub + 文件/摘要恢复指针；
  - 记录 `toolResultsPruned`。
- [ ] 成功且已持久化的结果可降级；错误结果保留。
- 测试：大工具结果被 stub；当前 turn 结果完整；错误保留；session_search 可找回。

#### 1.4 失败防护

- [ ] `ineffectiveCount`：压缩后 token 下降 <10% 或消息数未减少；连续 2 次 → 熔断。
- [ ] 熔断 300s 恢复窗口；到期一次探测；失败立即重熔断。
- [ ] summary 失败平直 600s；timeout/stall 走 60/300/900s 阶梯；结构 no-op 300s；手动 `/compact` 可绕过 cooldown。
- [ ] deterministic fallback summary（目标/约束/完成/文件/错误/下一步/最近 user 原文）。
- [ ] 压缩后 transcript 不能变大；否则拒绝提交并记录。
- [ ] 连续 thrash（3 次自动压缩仍超阈值）→ 停止并报 `compaction_thrashing`。
- 测试：2 次无效熔断；300s 探测；summary 不可用 fallback；重启恢复；thrash 停止。

#### 1.5 压缩后重注入

- [ ] summary 或 compaction entry 增加：
  - 项目 brief（路径 + 关键约束）；
  - plan mode 当前 plan；
  - 记忆快照引用（不整文件回灌）；
  - 技能描述（已加载的技能名）；
  - 最近 5 个文件路径；
  - 运行中的任务/子 Agent。
- [ ] 注入位置：压缩后的新上下文头部；不 mid-turn 改 system prompt。
- 测试：压缩后请求包含上述内容；旧消息不在；token 不超限。

#### 1.6 遥测

- [ ] `compaction_attempt` 事件：trigger/phase/status/method/tokens before/after/reclaimed/failureClass；不记录正文。
- [ ] core 写 `~/.cortex/logs/compaction.log`；UI 可展开。
- 测试：成功/blocked/fallback 各一条；无正文泄漏。

#### 1.7 Turn/Iteration 预算

- [ ] runtime `AgentSession` 增加 `maxTurns`（默认 100，普通任务可 30）。
- [ ] 达到预算：不再发起新 API 调用，输出已完成/剩余；不静默停止。
- [ ] 与 auto-retry/overflow compact-and-retry 共用预算。
- [ ] core/设置暴露；run 任务单独预算（已有）。
- 测试：连续 tool_call 到上限停止；retry 不绕过。

### WS2：Profile（P1，多 Agent 地基）

**文件**：新 `server/profiles.mjs`；`cortex-core.mjs`；前端设置/侧栏；`taskEngineEnv`；run store；subagent。

- [ ] `ProfileContext` 解析：
  - `default` → 现有 `~/.cortex/agent`、`~/.cortex/sessions`、`~/.cortex`；
  - named → `~/.cortex/profiles/<id>/{agent,sessions,memories,skills,state}`；
  - 名称正则防穿越；身份文件存在才算 Profile。
- [ ] `GET/POST /api/profiles`；WS `profile` 字段；每个 connection 绑定一个 profile。
- [ ] engine env：`PI_CODING_AGENT_DIR`、`CORTEX_SESSION_DIR`、`CORTEX_PROFILE`、memory/skills 路径。
- [ ] run store/tasks/subagents/board 按 profile 分目录或带 profile 字段。
- [ ] 前端 Agent 切换器：列表、创建、模型、memory/skills、会话；默认 profile 不可删。
- [ ] 迁移：现有数据归 default；不移动；只读兼容。
- [ ] 文档/UI 明确 Profile ≠ sandbox。
- 测试：两个 Profile 的 memory/skills/sessions/auth 不串；双 writer 拒绝；删除确认；默认兼容。

### WS3：记忆 + FTS 搜索（P1）

#### 3.1 MEMORY/USER

- [ ] `server/memory-store.mjs`：cap 2200/1375；add/patch/remove/batch；old_text 唯一；原子写；扫描。
- [ ] `server/extensions/cortex-memory.js`：`memory` 工具；profile-scoped。
- [ ] core 会话启动生成 `memory-snapshot.md`；engine `--append-system-prompt <file>`；会话中写盘不改当前 prompt。
- [ ] 破坏性操作（remove/replace）走 approval/staging；审批时 pin 匹配 entry。
- [ ] 前端设置显示用量/最近更新/清空。
- 测试：超限、唯一匹配、batch、注入扫描、冻结快照、审批 pin。

#### 3.2 FTS5 session_search

- [ ] `server/session-search.mjs`：`~/.cortex/session-search.db`；FTS5；索引 `conversations.json` + engine JSONL（含 compaction/context_edit）。
- [ ] schema：sessions(id,title,source,started_at,updated_at)、messages(id,session_id,role,content,entry_id,created_at)、messages_fts。
- [ ] hidden：subagent/kanban/tool；demoted：cron；lineage 去重；read cap。
- [ ] `POST /api/sessions/search`；`cortex-session-search.js` 工具；discovery/scroll/read/browse。
- [ ] 压缩 summary 加 `session_search` 恢复指针。
- 测试：关键词命中；压缩后仍可搜；subagent 不可见；cron 降权；read cap。

### WS4：子 Agent v2（P1）

**文件**：`server/extensions/cortex-subagent.js`、新 `server/subagent-store.mjs`、runtime args。

- [ ] 工具集强制（WS0 已完成；此处复用）。
- [ ] `tasks[]` 支持 `output_schema`；父进程校验；一次修正；保留 raw。
- [ ] `isolation: 'worktree'`：git worktree；返回 patch/commit；非 git 回退并提示。
- [ ] durable state：SQLite/JSON；queued/running/completed/failed/interrupted；崩溃不假运行；结果在 turn 间投递。
- [ ] actions：`list/steer/stop/continue`；`steer` 把消息追加到子 Agent 下一次工具结果；`stop` 保留 partial。
- [ ] `group`：同组结果一起投递；独立组单独投递。
- [ ] 顶层 delegation 默认后台；父 turn 结束后结果以新消息回到会话。
- [ ] 子 Agent 预算：max iterations、max concurrent、max depth。
- [ ] 子 Agent 摘要标记“自报”，外部副作用要求可验证 handle。
- 测试：schema 合法/非法；worktree 并行；kill 恢复；steer/stop/continue；组投递；预算。

### WS5：Kanban（P2，多 Profile 编排）

**文件**：新 `server/kanban-store.mjs`、`server/kanban-dispatcher.mjs`、API/UI。

- [ ] SQLite schema：tasks/task_links/task_comments/task_events/task_runs。
- [ ] 状态机；assignee=profile；`run_id` 绑定 run 引擎。
- [ ] dispatcher 60s tick；claim TTL；PID+fingerprint；stale/crash 回收；连续失败 block；max in progress；per-profile cap。
- [ ] worker spawn：profile env allowlist；`HERMES_SESSION_SOURCE=kanban` 类标记；workspace scratch/dir/worktree。
- [ ] `kanban_*` 工具；worker 只看自己 board。
- [ ] goal-mode card：复用 run 引擎；验收失败不 done。
- [ ] UI 看板：列、卡片、依赖、评论、阻塞、review、worker 状态。
- 测试：依赖；双 claim；崩溃恢复；验收失败；profile 隔离；worktree 清理。

### WS6：安全边界（P1/P2）

- [ ] 路径/密钥硬拒绝：`.ssh`、`.env`、credentials、profile homes、symlink/realpath；读取也要拦。
- [ ] 内存写入审批/staging（WS3 已做）。
- [ ] security-review 只读角色/技能：per-edit 正则、per-turn diff、commit/push 深度 review；只出 finding，不自动改。
- [ ] sandbox：先 macOS `sandbox-exec` 包装 bash（文件/网络限制）；Linux/Windows 后续；run/subagent 默认继承最小权限。
- [ ] 权限模式：manual/auto/acceptEdits/plan/full；run 批准不无限扩大。
- 测试：只读角色/plan/run 分别验证写/网络/密钥拦截；security review 发现注入；sandbox 不破坏正常命令。

### WS7：Bot Mode（P2，最后）

- [ ] Bots roster：Profile 列表 + 头像/最新消息/未读/运行状态。
- [ ] 永久 Bot Chat；`/new` 压缩而非 fork。
- [ ] group chat 2–6；最多 3 轮；每轮 10 条；@mention；@user 升级；每 bot 自己的 Group 会话。
- [ ] bot-to-bot：持久 Bot Chat + 来源归属；durable journal/event id；失败重试不重复。
- [ ] routines：复用 scheduled tasks，按 bot 命名空间。
- [ ] 第一版不做跨机 relay、头像/宠物、hosted room。
- 测试：轮次/消息上限；消息不丢不重；routine 落对 profile；@user 可见。

### WS8：反思/学习（P2）

- [ ] background review：触发条件（复杂 turn/用户纠正/run 完成失败）、tool whitelist、max 1–3 iterations、input budget、60s、用户插话取消；只写 memory/skill。
- [ ] `/learn`：技能蒸馏 prompt + 安全扫描 + 大小 cap。
- [ ] curator：确定性 stale/archive；LLM 合并默认关闭；只 archive 不 delete。
- [ ] GEPA：离线、人工审核，不接运行时。
- 测试：review 只写 memory；用户插话取消；/learn 生成/超限拒绝；curator 归档可恢复。

### WS9：Goal 增强（P1/P2，可并行）

- [ ] 保留 run 引擎确定性验收；新增 `manual`/模糊条件的 judge（aux model）。
- [ ] contract 字段：outcome/verification/constraints/boundaries/stop_when；映射到 plan/acceptance。
- [ ] quality gate：shell 命令，ALL pass 才允许完成；失败输出作为下一步证据；重试/超时上限。
- [ ] subgoal：追加验收条件，保留版本；不重置已完成任务。
- [ ] wait：pid/session/time/background；等待期间不烧模型预算；超时/进程退出恢复。
- [ ] judge：fail-open；连续 parse/transport 失败 pause；只对非确定性条件。
- [ ] session goal 与 run 统一：`/目标` 创建 run；`<session_goal>` 只作上下文；不冒充自动续跑。
- 测试：验收失败不完成；gate 失败不 judge；subgoal 追加；wait 不重复调用；judge 失败 fail-open。

---

## 7. 依赖、顺序与并行

### 7.1 依赖图

```
WS0 ──> WS1 ──> WS4 ──> WS5
 │        │        │
 │        └──> WS2 ─┴──> WS3
 │                 └──> WS7
 └──> WS0.3/0.4
WS6 依赖 WS0/WS4/WS5（边界覆盖所有执行路径）
WS8 依赖 WS3（memory）+ WS4（子 Agent 预算）
WS9 依赖 run 引擎（已有），可与 WS2–WS8 并行
```

### 7.2 批次建议

| 批次 | 内容 | 产出 | 风险 |
| --- | --- | --- | --- |
| 0 | WS0.1/0.2/0.3/0.4 | 只读子 Agent、循环 guardrail、指标、压缩后重注入最小版 | 低 |
| 1 | WS1.1–1.7 | ContextEngine、阈值/尾部/ prune/anti-thrash/遥测/预算 | 中高（runtime bundle） |
| 2 | WS2 + WS3.1 | Profile + MEMORY/USER；先 memory 后 Kanban/Bot | 中高（路径迁移） |
| 3 | WS3.2 + WS4 | FTS session_search + 子 Agent v2 | 中 |
| 4 | WS5 | Kanban board/dispatcher + UI | 高（并发/恢复） |
| 5 | WS6 | 安全边界 + security review + sandbox | 高（平台差异） |
| 6 | WS7 | Bot Mode 最小版 | 中高（UI/消息一致性） |
| 7 | WS8 + WS9 | 反思/学习 + goal 增强 | 中 |

### 7.3 每批必须有的门槛

- 现有回归：
  - `npx tsc --noEmit`
  - `node --test scripts/test-run-engine.mjs`（18）
  - `node scripts/test-output-gate.mjs`
  - `node scripts/e2e-run-engine.mjs`
  - `node --check server/*.mjs`
- 新增测试：每批至少 1 个单测 + 1 个集成/E2E。
- 运行时 bundle 改动：必须重新构建 `runtime/packages/coding-agent/dist`，并验证 `prepare-app-resources` 复制了所有 server `.mjs`。
- 数据迁移：先备份 `~/.cortex`；Profile/board 新目录不覆盖旧目录；feature flag 可关闭。

---

## 8. 验收指标

| 能力 | 指标 | 目标 |
| --- | --- | --- |
| 压缩 | 128K 模型触发点 | 60% ±10%，不再 ~87.5% |
| 压缩 | 连续无效压缩 | 2 次熔断；300s 后最多 1 次探测 |
| 压缩 | 压缩后关键内容 | 项目约束/user 指令/错误/文件路径保留率 ≥ 90%（人工样本） |
| 压缩 | thrash | 3 次自动压缩仍超限 → 停止并提示，不无限循环 |
| 缓存 | cache 命中率 | UI 可见；有数据时计算正确；无数据不伪造 |
| 子 Agent | 只读角色写文件 | 0 次成功 |
| 子 Agent | schema | 合法通过率 100%；非法一次修正；raw 保留 |
| 子 Agent | worktree | 并行写同一文件 0 冲突 |
| Profile | 串数据 | 0 次 memory/skill/session/auth 串 |
| 记忆 | cap/注入 | 超限拒绝；注入内容被扫描；当前会话冻结 |
| FTS | 压缩后检索 | 被压缩消息仍可搜到；subagent 默认不可见 |
| Kanban | 双 claim | 0 次；崩溃恢复不重复副作用；验收失败不 done |
| 安全 | 路径/密钥 | 拦截率 100%（测试样例） |
| Bot | 群聊 | 轮次/消息上限生效；消息不丢不重 |
| Goal | 假完成 | 验收失败 0 次 completed；wait 期间 0 次模型调用 |

---

## 9. 兼容、迁移与回滚

### 9.1 兼容

- 默认 Profile = 现有 `~/.cortex/agent`；现有用户无感。
- `ContextEngine` 默认 `legacy`；`cortex` 通过设置开关启用。
- 现有 run 引擎 API/数据结构不变；Kanban 只新增表/API。
- 现有 session JSONL 可读；新增 compaction/context_edit entry 向后兼容。
- 现有 `SYSTEM.md`/`APPEND_SYSTEM.md` 不 mid-session 改写；memory snapshot 用独立文件。

### 9.2 迁移

- 新目录：
  - `~/.cortex/profiles/`
  - `~/.cortex/memories/`
  - `~/.cortex/session-search.db`
  - `~/.cortex/kanban.db`
  - `~/.cortex/subagents/`
- 迁移策略：
  - 只读兼容旧路径；不在启动时搬动用户数据。
  - 首次创建 Profile 时复制必要 config/model（不复制 auth，除非显式）。
  - board/search 首次启动全量建索引；失败不影响聊天。
- 备份：改动前 `~/.cortex` 快照；提供 `--no-migrate`/feature flag。

### 9.3 回滚

- 每个 WS 独立 feature flag。
- `ContextEngine` 可切回 legacy。
- Profile 可切回 default。
- board/search 可停用，不影响聊天/run。
- 子 Agent 只读/schema 可配置关闭（但默认应开）。
- 安全 sandbox 可按命令/平台关闭，保留审批。

---

## 10. 不建议复制/学习的部分

1. **Claude Code 泄露源码**：法律风险；只按官方文档做行为级设计。
2. **Hermes 整套 Python/gateway/desktop 架构**：语言/运行时/产品形态不同；借接口和状态机，不搬框架。
3. **Hermes 的 20 个压缩子模块**：我们不需要 Codex/native/MoA/图片压缩等；只实现 ContextEngine + 核心策略。
4. **Hermes 的 prompt cache planner**：`pi-ai` 已有等价 cache control；重复实现会增加缓存破坏风险。
5. **Profile clone/export/多机 relay**：第一版最小 Profile；跨机不做。
6. **Bot Mode 头像/宠物/hosted room**：非能力核心；最后再说。
7. **每轮 background review**：成本/cache 代价高；按需触发、默认 memory-only。
8. **GEPA 在线自我改代码**：高风险；离线、人工审核。
9. **LLM judge 作为唯一完成依据**：保留确定性验收；judge 只补 manual/模糊条件。
10. **“五层记忆”标签**：按实际存储面实现，不造概念层。

---

## 11. 实施记录

| 日期 | 批次 | 改动文件 | 测试 | 结果/备注 |
| --- | --- | --- | --- | --- |
|  |  |  |  |  |

---

## 12. 待确认的产品决策

1. **多 Agent 的产品目标**：只做“更安全的子 Agent”，还是要做 Profile + Kanban + Bot Mode 的完整多 Agent 工作台？后者是数倍工作量。
2. **Profile 范围**：第一版是否允许独立 auth/API key，还是只隔离 config/memory/skills/sessions、共享 root auth？
3. **Kanban 范围**：单 board/单机，还是多 board/多机？第一版建议单 board。
4. **Bot Mode 范围**：只做 roster + 永久 chat + 有界 group chat，还是包含 routines/跨机？第一版建议不含跨机。
5. **Sandbox 平台**：先 macOS（`sandbox-exec`），还是同时 Linux/Windows？建议先 macOS。
6. **背景反思成本**：默认关闭、memory-only，还是 skills 也开？建议默认 memory-only、可关。
7. **Goal 统一**：`/目标` 是否强制走 run 引擎（推荐），还是保留纯聊天 goal 字符串？
8. **Provider 范围**：缓存/压缩阈值是否需要 per-provider 配置？建议先 per-model，provider 只做 cache TTL。

---

## 13. 参考

### Hermes（MIT）

- Repo: https://github.com/NousResearch/hermes-agent
- Agent loop: `agent/conversation_loop.py`, `agent/iteration_budget.py`
- Context engine: `agent/context_engine.py`, `agent/context_compressor*.py`, `agent/conversation_compression*.py`, `plugins/context_engine/`
- Prompt cache: `agent/prompt_caching.py`, `agent/prompt_cache_lifecycle/`
- Memory: `agent/memory_provider.py`, `agent/memory_manager.py`, `tools/memory_tool.py`, `tools/session_search_tool.py`
- Profiles: `hermes_cli/profiles.py`, docs `website/docs/user-guide/profiles.md`
- Kanban: `hermes_cli/kanban_db*.py`, `gateway/kanban_watchers_dispatcher.py`, docs `website/docs/user-guide/features/kanban.md`
- Bot Mode: `apps/desktop/src/plugins/hermes-bots/`, docs `website/docs/user-guide/bot-mode.md`
- Delegation: `tools/delegate_tool.py`, docs `website/docs/user-guide/features/delegation.md`
- Goals: `hermes_cli/goals.py`, `hermes_cli/goal_command.py`, docs `website/docs/user-guide/features/goals.md`
- Security: `SECURITY.md`, `agent/tool_guardrails.py`, `agent/file_safety.py`
- Learning: `agent/background_review.py`, `agent/learn_prompt.py`, `agent/curator.py`
- Self-evolution: https://github.com/NousResearch/hermes-agent-self-evolution

### Claude Code（官方文档，非源码）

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

### Cortex 内部

- `runtime/packages/agent/src/agent-loop.ts`
- `runtime/packages/coding-agent/src/core/agent-session.ts`
- `runtime/packages/coding-agent/src/core/compaction/compaction.ts`
- `runtime/packages/coding-agent/src/core/system-prompt.ts`
- `runtime/packages/coding-agent/src/core/cache-warmer.ts`
- `runtime/packages/coding-agent/src/core/cache-stats.ts`
- `runtime/packages/coding-agent/src/core/session-manager.ts`
- `runtime/packages/coding-agent/src/cli/args.ts`
- `server/cortex-core.mjs`
- `server/extensions/cortex-subagent.js`
- `server/run-store.mjs`, `server/run-executor.mjs`, `server/run-verifier.mjs`
- `src/components/chat/RunPanel.tsx`, `src/lib/cortexEngine.ts`, `src/store/useSettingsStore.ts`
