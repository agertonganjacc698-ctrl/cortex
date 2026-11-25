# Cortex Agent 能力升级修改计划（历史版）

> **已被 `docs/AGENT-REFORM-MASTER-PLAN.md` 取代。** 新总纲修正了多 Agent（Profile/Kanban/Bot Mode）、ContextEngine、缓存、子 Agent 等评估；本文件只保留作历史任务清单。
>
> 状态：**历史归档，不再按本文件执行**
> 创建：2026-11-22
> 用途：本文件是后续修改的**唯一执行清单**。上下文被压缩后，先读本文件，再按 Phase 顺序执行；每完成一项把 `[ ]` 改成 `[x]`，并在"实施记录"追加时间、改动文件、测试结果。
>
> 外部参考边界：
> - `NousResearch/hermes-agent` 是 MIT，可学习/复用算法和设计。
> - `puppy-bai/claude-code` 是基于泄露 Claude Code 源码的修复仓库，**无许可证，禁止复制其代码**；Claude Code 侧只使用官方公开文档与公开行为做 clean-room 对照。

---

## 0. 结论修正：两家各强在哪

之前对照里"上下文压缩 Hermes 更强"需要修正为：

| 维度 | 更完善的一方 | 说明 |
| --- | --- | --- |
| 上下文生命周期 / 压缩产品行为 | **Claude Code** | 自动 compaction、压缩后重新注入 CLAUDE.md/auto memory/skills/最近文件/plan、工具结果清理、cache-first 布局、thrash 停止、checkpoint/rewind、queue/steer 更成熟 |
| 压缩失败防护 / 可观测性 | **Hermes** | 2 次无效压缩熔断、300s 恢复探测、60/300/900s cooldown、deterministic fallback、lean handoff + session_search 恢复指针、压缩遥测更明确 |
| ReAct / Agent Loop 产品化 | **Claude Code** | gather → act → verify、工具反馈、权限、checkpoint、后台/队列、子 Agent 协作更完整 |
| Agent Loop 显式工程约束 | **Hermes** | 500 iteration budget、phase 拆分、interruptible API、fallback、grace call、并行工具更显式 |
| 长期记忆 / 学习闭环 | **Hermes** | MEMORY.md/USER.md、FTS5 session_search、background review、curator、/learn、独立 GEPA 仓库 |
| 单会话内读写分离 | **Claude Code** | 内置只读 Explore/Plan vs 读写 general-purpose，工具 allowlist/deny 运行时执行 |
| Agent 隔离 / 独立 Profile | **Hermes** | 每个 Profile 独立 config、API key、memory、sessions、skills、cron、state；`hermes -p <name>` |
| 多 Agent 任务编排 | **Hermes** | Kanban：SQLite 持久任务板，按 Profile 指派 worker，依赖/认领/评论/评审/worktree |
| 多 Agent 协作 UI | **Hermes** | Bot Mode：Profile 具名 Bot、永久 Bot Chat、group chat、bot-to-bot 消息、routines |
| 多 Agent 会话内协作 | **Claude Code** | Agent Teams：共享 task list、mailbox、peer messaging；实验性、session-scoped |
| 安全边界 / 安全审查 | **Claude Code** | sandbox、权限模式、security-guidance 插件、/security-review 更完整 |

### 0.1 “多 Agent”要拆成三层，不能混为一谈

| 层 | Hermes | Claude Code | Cortex 现状 |
| --- | --- | --- | --- |
| **隔离单元** | Profile（独立 home/config/auth/memory/sessions/skills/cron/state） | session/subagent/worktree；没有独立认证/profile | 只有 project/session；所有会话共享 `~/.cortex/agent` 的配置、认证、技能 |
| **任务编排** | Kanban 持久任务板 + Gateway dispatcher + 按 Profile 的 worker | Agent Teams 的 task list + mailbox | run 引擎的 plan.tasks 有依赖/顺序，但不是跨 Profile 的任务板 |
| **交互/协作** | Bot Mode：roster、永久 Bot Chat、group chat、bot-to-bot、routines | Agent Teams：lead/teammate，peer messaging | 单会话 subagent 工具；无 roster/群聊/bot 消息 |

因此本计划采用：

- **Claude Code 作为"上下文生命周期 + ReAct/Agent Loop + 单会话读写分离 + 安全审查"的主参考**；
- **Hermes 作为"压缩失败防护 + 记忆/检索 + 反思/学习 + Profile 隔离 + Kanban/Bot 多 Agent + 目标续跑"的主参考**；
- 我们已有的 **run 引擎确定性验收** 保留并强化，不改成纯 LLM judge。

---

## 1. 目标与非目标

### 目标

1. 长会话在成本、稳定性和连续性上接近 Claude Code 的产品行为。
2. 压缩失败不会反复重试/死循环；有熔断、退避、确定性 fallback 和可观测记录。
3. 跨会话有可检索的记忆，而不是只靠当前上下文和 project brief。
4. 普通任务结束后能沉淀记忆/技能；但不做运行时自动改代码/系统提示词。
5. 子 Agent 有真正的只读/读写隔离，并支持结构化输出与隔离工作区。
6. 安全审查成为运行时能力，而不是只靠提示词。
7. 所有改动可测试、可回滚、可灰度，不破坏现有 Plan/Goal run 引擎。

### 非目标

- 不复制泄露版 Claude Code 源码。
- 不把 Cortex 改造成 Hermes 的 Python gateway / 多平台 bot。
- 不在第一版做 GEPA 在线自我进化、自动改核心代码。
- 不替换我们已有的确定性验收引擎。
- 不为了"五层记忆"标签强行增加抽象层。

---

## 2. 当前架构速览

```
Tauri (Rust) → Cortex Core (server/cortex-core.mjs, Node)
  → WebSocket /agent → PI engine (runtime/packages/coding-agent, Node)
       ├─ agent loop: runtime/packages/agent/src/agent-loop.ts
       ├─ session loop/compaction: .../core/agent-session.ts
       ├─ compaction: .../core/compaction/compaction.ts
       ├─ system prompt: .../core/system-prompt.ts
       ├─ cache warmer: .../core/cache-warmer.ts
       └─ tools: read/write/edit/bash/grep/find/ls
  → HTTP APIs: conversations, runs, models, RAG, tasks, subagents, workspace
  → Run engine: server/run-store.mjs + run-executor.mjs + run-verifier.mjs
  → Subagents: server/extensions/cortex-subagent.js
Frontend: src/ (React 19 + Tailwind + Zustand)
```

关键文件：

- `server/cortex-core.mjs`：prompt 组装、模型配置、会话持久化、runs/tasks API、子进程管理。
- `runtime/packages/coding-agent/src/core/compaction/compaction.ts`：`shouldCompact()`、`compact()`、summary prompt、文件操作记录。
- `runtime/packages/coding-agent/src/core/agent-session.ts`：自动 compaction、overflow compact-and-retry、retry。
- `runtime/packages/coding-agent/src/core/system-prompt.ts`：system prompt sections。
- `runtime/packages/coding-agent/src/cli/args.ts`：`--tools` / `--exclude-tools` / `--no-mcp` 已支持。
- `server/extensions/cortex-subagent.js`：`subagent` 工具、角色 prompt、并行 4。
- `src/components/chat/RunPanel.tsx`：Goal/Plan 展示与操作。
- `src/lib/cortexEngine.ts`：WS 连接、prompt 元数据、run 创建。

---

## 3. 实施原则

1. **先行为，后算法**：先用测试固定"压缩后必须重新注入什么、什么不能丢、失败时怎么停"，再改算法。
2. **配置先行**：阈值、预算、开关全部可配置，默认值保守。
3. **单一事实源**：记忆、会话、run 状态都落盘；UI 只展示真实事件。
4. **缓存优先**：动态内容只能追加在 user message/tool result；不在会话中重建 system prompt、不改工具定义。
5. **可回滚**：每个 Phase 独立提交；核心路径加 feature flag；失败可退回旧路径。
6. **测试要求**：每个 Phase 至少包含单元测试 + 一个可重复的集成/E2E 场景。

---

## 4. Phase 1：ReAct / Agent Loop 与上下文生命周期（Claude Code 主导）

### 1.1 显式轮次预算

- [ ] `runtime/packages/coding-agent/src/core/agent-session.ts`
  - 增加可配置 `maxTurns`（默认建议 100，普通任务 30 可配）。
  - 达到预算后不再发起新 API 调用，输出"预算用尽 + 已完成/剩余"收尾，而不是静默停止。
  - 与现有 auto-retry / overflow compact-and-retry 共用预算，避免"压缩-重试"绕过上限。
- [ ] `server/cortex-core.mjs`
  - 把用户设置里的 `agentMaxTurns` 通过 env/参数传给 engine；默认值写进 `settings-defaults` 或 core 默认。
- [ ] 前端 `SettingsModal`：增加"单轮最大步数"设置（可放高级设置）。
- 测试：构造连续 tool_call 的 mock engine，断言第 N 步后停止并返回收尾文本。

### 1.2 压缩阈值提前

- [ ] `runtime/packages/coding-agent/src/core/compaction/compaction.ts`
  - 把 `shouldCompact()` 从 `contextTokens > contextWindow - reserveTokens` 改为可配置比例：
    - `compactionThreshold` 默认 0.60（范围 0.45–0.80）；
    - 保留 `reserveTokens` 作为输出预留，不单独作为唯一阈值；
    - 小窗口（< 128K）至少 0.75 下限，避免过早压缩。
  - 阈值配置来源：`settingsManager.getCompactionSettings(model)` 增加字段。
- [ ] `runtime/packages/coding-agent/src/core/settings-manager.ts` / `settings-defaults.ts`
  - 增加 `compaction.threshold`、`compaction.protectLastN`、`compaction.keepRecentTokens`。
- 测试：
  - 128K 窗口、60% 阈值，模拟 80K tokens → 触发；40K → 不触发。
  - 压缩后 token 估算低于阈值。

### 1.3 压缩后重新注入（Claude Code 行为）

- [ ] `runtime/packages/coding-agent/src/core/agent-session.ts` 或 core prompt 组装：
  - 压缩完成后重新注入：
    - 项目根 `CLAUDE.md` / `AGENTS.md` / Cortex 项目 brief；
    - 记忆快照（Phase 3 引入的 MEMORY.md/USER.md）；
    - 技能描述（不重新注入完整技能体，除非当前会话已加载）；
    - plan mode 当前 plan；
    - 最近修改/读取的少量文件引用（最多 5 个，带路径，不整文件回灌）；
    - 仍在运行的背景任务提示。
  - 注入位置必须是压缩后的 **新的上下文头部/系统提示重建**，不能 mid-turn 改 system prompt。
- 测试：压缩前设置上述内容，压缩后断言新上下文包含它们；对话历史中旧消息被摘要替换。

### 1.4 工具结果清理与 thrash 停止

- [ ] `compaction.ts`：
  - 阶段 1 前先做旧工具结果清理：超过 N 字符且不在受保护尾部的工具结果替换为一行 stub + 可恢复引用（文件路径/说明）。
  - 记录 `toolResultsPruned` 计数。
- [ ] `agent-session.ts`：
  - 连续自动压缩 M 次（建议 3）仍超过阈值 → 停止循环，报 `compaction_thrashing`，不要无限重试。
  - 该错误回传 core，RunPanel/聊天显示"上下文压缩无法腾出空间，请 /compact 或新建会话"。
- 测试：mock 一个永远超阈值的会话，断言 3 次后停止并返回错误，不进入死循环。

### 1.5 缓存/成本可观测（前后端）

- [ ] `server/cortex-core.mjs`：usage 事件已带 `cacheRead/cacheWrite`；补齐 `cacheCreation`、`promptTokens`、`compactionCount`。
- [ ] `src/store/useSettingsStore.ts` / `src/components/chat/RunPanel.tsx` / 设置面板：
  - 会话级 cache 命中率 = cacheRead / (cacheRead + cacheWrite + input)；
  - 压缩次数/最近一次压缩前后 token；
  - 子 Agent 单独显示 token。
- [ ] 不在 UI 显示虚假百分比；没有数据时显示"未报告"。
- 测试：构造 usage 事件，断言计算值；无 usage 不显示。

### 1.6 Checkpoint / Rewind（可选，Phase 1.5）

- [ ] 文件编辑前 snapshot（可先用现有 session rewind 覆盖对话；文件级 checkpoint 需要新增 `~/.cortex/checkpoints`）。
- [ ] `/rewind` 或 UI 回滚到上一轮，不重建缓存前缀。
- 评估：如果实现成本高，第一阶段只做"会话级 rewind"并在计划中标记限制。

---

## 5. Phase 2：压缩失败防护（Hermes 主导）

### 2.1 Anti-thrash 熔断

- [ ] `compaction.ts` / 新增 `compaction-policy.ts`：
  - `ineffectiveCompressionCount`：连续无效压缩计数（压缩后 token 下降 < 10% 或消息数未减少）。
  - 连续 2 次无效 → 熔断（状态持久化到 session entry 或 core sidecar）。
  - 熔断后 300s 恢复窗口；到期允许 1 次探测；探测失败立即重新熔断。
  - 结构上无可压缩内容（no-op）只做 300s 退避，不计无效。
- [ ] 把熔断状态写入 `SessionEntry`/`CompactionEntry` 或 `~/.cortex/compaction-state.json`，重启不丢。
- 测试：
  - 连续 2 次无效压缩 → 第 3 次 blocked；
  - 300s 后（注入时钟）允许一次探测；
  - 重启后状态恢复。

### 2.2 Summary 失败 cooldown

- [ ] `compaction.ts`：
  - timeout/stall：60s → 300s → 900s 退避，持久化。
  - JSON decode/empty content：30s 固定退避。
  - provider 返回 context-length/overflow：允许一次 bypass cooldown，避免卡死。
- [ ] core/RunPanel 显示"上下文已超阈值但压缩被冷却/熔断阻止"。
- 测试：模拟 summary 失败，断言冷却时间递增；手动 `/compact` 强制绕过。

### 2.3 确定性 fallback

- [ ] `compaction.ts`：
  - summary 模型连续失败/超时 → 生成 deterministic fallback summary（保留：目标、约束、已完成、文件路径、错误、下一步、最近用户消息）。
  - fallback 不允许把上下文变得更大；否则拒绝压缩（保留原 transcript）。
  - 记录 `method: deterministic_fallback`、`itemsDropped`。
- 测试：summary 模型不可用，断言压缩仍发生且关键字段保留。

### 2.4 Lean handoff + 恢复指针

- [ ] `compaction.ts`：
  - 尾部预算：`2.5% × contextWindow`，夹紧 10K–25K（与 Hermes lean 对齐）；保留最近 1 条真实 user 消息。
  - summary 中增加：
    - 机械提取的锚点索引（文件路径、命令、错误字符串、PR/SHA）；
    - 每条真实 user 消息的原文引用（按预算，最新优先）；
    - `session_search` 恢复指针（Phase 3 提供工具后启用）。
  - 旧工具结果在尾部降级为一行 stub + 恢复引用。
- 测试：构造 200K 级会话，断言压缩后关键路径/错误/user 指令仍在 summary 中。

### 2.5 压缩遥测

- [ ] 新增 `compaction_attempt` 事件/日志：
  - trigger_source（manual/idle/turn_start/pre_api/post_tool/overflow）
  - messages_before/after, tokens_before/after, reclaimed
  - method（llm/fallback/none）
  - commit_status（committed/aborted/blocked/skipped）
  - failure_class（cooldown/ineffective/structural/timeout/...）
  - 不记录消息文本/summary 文本。
- [ ] core 写入 `~/.cortex/logs/compaction.log`，UI 可在运行面板展开查看。

### 2.6 Micro-compaction（可选，默认关闭）

- [ ] 每 N 轮吸收最老的一个 exchange 到滚动 summary；用户消息永不压缩；summary 超过 2K tokens 时 defrag。
- [ ] 默认 `micro_compact=false`；开启时提示会每轮破坏 prompt cache。
- 测试：N 轮后旧 exchange 被吸收，user 消息仍在；defrag 后 summary 不膨胀。

---

## 6. Phase 3：长期记忆与会话检索

### 3.1 MEMORY.md / USER.md

- [ ] 新增 `server/memory-store.mjs`
  - 路径：`~/.cortex/memories/MEMORY.md`、`USER.md`。
  - caps：MEMORY 2,200 字符；USER 1,375 字符；超限返回明确错误，不静默丢弃。
  - operations：`add` / `patch` / `remove`，支持批量，最终结果校验 cap。
  - 写入前安全扫描：prompt injection / credential exfiltration / SSH backdoor / 不可见 Unicode；命中拒绝并返回原因。
- [ ] 新增 `server/extensions/cortex-memory.js`
  - 注册 `memory` 工具（add/patch/remove，target=memory|user）。
  - 写入只落盘；当前会话不重载，下一次会话生效（frozen snapshot）。
- [ ] `server/cortex-core.mjs`
  - 会话启动时读取 MEMORY/USER，生成冻结快照，注入 engine 的 startup system prompt/context 文件；不在会话中修改。
  - 与现有 `<project_brief>` 并存：project brief 管项目事实，MEMORY/USER 管跨项目偏好/环境。
- [ ] 前端设置页显示记忆使用量、最近更新、手动编辑/清空入口。
- 测试：
  - 超限、patch/remove 唯一匹配、重复、注入扫描、冻结快照（会话中写入后当前会话不变，新会话可见）。

### 3.2 FTS5 会话搜索

- [ ] 新增 `server/session-search.mjs`
  - 使用 Node 26 内置 `node:sqlite`（已验证可用）。
  - DB：`~/.cortex/session-search.db`
    - `sessions(id, title, source, started_at, updated_at)`
    - `messages(id, session_id, role, content, entry_id, created_at)`
    - `messages_fts USING fts5(content, content='messages', content_rowid='id')`
  - 索引来源：`~/.cortex/conversations.json` + `~/.cortex/sessions/*.jsonl`（engine sessions）。
  - 增量：启动时全量/增量；写入时更新；隐藏 subagent/tool/cron 会话或降权（对齐 Hermes）。
- [ ] 新增 `POST /api/sessions/search`：
  - 入参：`query`、`sessionId?`、`limit?`、`before?`、`after?`
  - 出参：`{ hits: [{sessionId,title,role,entryId,createdAt,snippet}] }`，不返回整段无限内容。
- [ ] 新增 `server/extensions/cortex-session-search.js`：
  - 注册 `session_search` 只读工具，调用 core API；支持 discovery / scroll / read。
- [ ] `compaction.ts` summary 中加入 `session_search` 恢复指针（Phase 2.4）。
- 测试：写入 3 个会话，搜索关键词命中正确；压缩后旧消息仍可检索；subagent 会话默认不可见。

### 3.3 RAG 与记忆的边界

- [ ] 明确：
  - MEMORY/USER：跨会话稳定事实/偏好；
  - project brief：项目级事实；
  - session_search：历史对话；
  - RAG/BM25：文档知识；
  - compaction summary：当前工作上下文；
  - skills：程序性知识。
- [ ] UI/文档写清楚，避免模型重复保存同一事实。

---

## 7. Phase 4：反思与自我进化（Hermes 主导，克制版）

### 4.1 After-turn background review

- [ ] 新增 `server/background-review.mjs`
  - 触发条件（不全量每轮）：
    - 本轮有工具调用且完成；
    - 或用户纠正/表达偏好；
    - 或 run 引擎完成/失败；
    - 且当前无用户排队输入、无进行中工具、无待审批。
  - 独立低优先级 engine 子进程（或 runTaskOnEngine），使用当前模型/小模型。
  - 严格 tool whitelist：只允许读文件/读记忆；写操作只能通过 core 的 memory/skill 存储 API。
  - 预算：max 1–3 iterations，input token 上限，超时 60s；用户新消息/新 turn 直接取消。
  - 输出 JSON：`{memory:[{target,action,content}], skill:{...}|null, reason}`；core 校验后写入，不直接改代码/系统提示词。
  - 失败 fail-open，不阻塞主 turn。
- [ ] 记录 review 日志（不记录完整对话内容；只记录建议/写入结果）。
- [ ] 设置项：`backgroundReview: off|memory|memory+skills`，默认 off 或 memory。
- 测试：
  - 复杂 turn 后写入一条 memory；
  - 用户插话取消 review；
  - review 不能调用 write/edit/bash；
  - 预算耗尽/超时不阻塞主流程。

### 4.2 `/learn` 生成技能

- [ ] 新增 `cortex-learn` 命令/技能：
  - 把当前会话流程、目录、文档蒸馏成 `SKILL.md`（name/description/trigger/prerequisites/procedure/pitfalls/verification）。
  - 写入 `~/.cortex/agent/skills/<name>/SKILL.md`；不修改已有技能除非显式确认。
  - 大文档采用 lean SKILL.md + `references/` 分章。
  - 安全扫描 + 大小上限（建议 15KB）。
- [ ] UI 提供"保存本次流程为技能"入口。
- 测试：从 mock 会话生成技能、超限拒绝、注入内容被清理。

### 4.3 Curator（技能生命周期）

- [ ] 可选：后台 curator 按活动时间 pin/archive/prune；LLM 合并默认关闭。
- [ ] 只操作 curator 管理的技能；从不删除，只归档；可 restore。
- [ ] 默认关闭 LLM 合并，避免成本和误改。

### 4.4 暂不做

- GEPA/DSPy 在线自我进化：离线、人工 PR 审核，不接运行时。
- 自动修改系统提示词/核心代码/权限策略/长期知识规则。

---

## 8. Phase 5：多 Agent / 读写分离 / 协作

> 执行顺序建议：**5.1 → 5.2 → 5.3 → 5.4 可以先做**（不依赖 Profile，立刻提升现有 subagent 的安全性）；
> **5.0 Profiles 必须早于 5.6 Kanban / 5.7 Bot Mode**，因为后两者都以 Profile 为隔离单元。
> 5.5 Agent Teams 与 5.6/5.7 是三条不同路线，先选一条，不要同时铺开。

### 5.0 Agent Profiles（Hermes 主导，最高优先级的基础设施）

> 不做 Profile，后面的 Kanban/Bot Mode 都没有隔离单元可挂。

- [ ] 新增 `server/profile-store.mjs`
  - 目录：`~/.cortex/profiles/<name>/`
    - `config.json`（模型、审批模式、工具集、SOUL/提示词覆盖）
    - `auth.json`（可选独立 key；默认继承 root `~/.cortex/agent/auth.json`）
    - `memories/MEMORY.md`、`USER.md`（Phase 3）
    - `skills/`
    - `sessions/`（engine session 目录）
    - `state/`（run、task、subagent 状态）
  - Profile 身份文件存在才识别；拒绝把两个 Agent 指向同一个 Profile。
  - Profile **不是 sandbox**：文件系统边界仍由 Phase 6 处理；文档/UI 必须写明。
- [ ] `server/cortex-core.mjs`
  - 增加 `profile` 概念：每个 WS 会话绑定一个 profile；`CORTEX_PROFILE` / `P?I_CODING_AGENT_DIR` / 会话目录 / memories / skills 指向 profile 目录。
  - `GET/POST /api/profiles`、`/api/profiles/:name/...`；`/api/agent` 连接可带 `profile` query。
  - 每个 profile 一个 engine 进程；切换 profile 不共享上下文。
- [ ] 前端
  - 左侧/设置增加 Agent 切换器（当前 profile、模型、memory、skills、sessions）。
  - “新建 Agent”最小字段：name/description/model；高级：独立 auth、SOUL、技能集。
- [ ] 迁移
  - 现有 default profile 映射为 `default`；不移动现有 `~/.cortex/agent`，先做只读兼容层。
- 测试：
  - 两个 profile 的 memory/skills/sessions/auth 互不串；
  - 同一 profile 不允许两个 writer；
  - profile 删除有确认，默认 profile 不可删。

### 5.1 角色工具集强制（P0）

- [ ] `server/extensions/cortex-subagent.js`
  - `READ_ONLY_ROLES = new Set(['scout','planner','reviewer'])`。
  - 子进程 args 增加：
    - `--tools read,grep,find,ls`
    - 只读角色再加 `--no-mcp`（或 `--exclude-tools write,edit,edit_diff,apply_patch,bash,powershell`）。
  - `worker` 保持继承默认工具；新增 `orchestrator` 角色时允许 `subagent`（需深度限制）。
  - env 增加 `CORTEX_SUBAGENT_ROLE`，日志/UI 可审计。
- [ ] 子 Agent 只能使用父 Agent 拥有的工具（当前默认继承，显式 allowlist 时取交集）。
- 测试：
  - scout/planner/reviewer 调 write/edit/bash 必须被工具层拒绝；
  - worker 可以写；
  - 只读角色仍能 read/grep/find/ls。

### 5.2 结构化输出

- [ ] `subagent` 工具支持 `output_schema`（JSON Schema）：
  - 子 Agent 首轮收到输出契约；
  - 父进程校验；失败给一次 bounded correction turn；
  - 结果保留 raw summary + `schema_valid` / `schema_errors`；
  - 不因 schema 失败丢弃工作。
- 测试：合法/非法/包裹代码块的 JSON；一次修正后仍失败保留 raw。

### 5.3 隔离工作区

- [ ] `subagent` 支持 `isolation: 'worktree'`：
  - 在 git repo 中 `git worktree add` 临时目录；
  - 子进程 cwd 指向 worktree；
  - 返回补丁/commit 供父会话合并；
  - 非 git 项目回退普通目录并明确提示。
- 测试：两个 worker 并行修改同一文件不冲突；临时 worktree 清理。

### 5.4 Durable / background completion

- [ ] 子 Agent 状态从内存 Map 升级为持久化 `subagents.json` / SQLite：
  - `queued/running/completed/failed/interrupted`；
  - 崩溃后标记 `interrupted/unknown`，不假装仍在运行；
  - 结果可恢复投递；
  - 父 turn 结束后结果以新消息回到会话。
- [ ] 用户停止/会话删除时取消子进程树。
- 测试：kill 父进程后重启，状态正确；旧完成事件不重复投递。

### 5.5 Agent Teams（Claude Code，后续）

- [ ] 共享 task list（文件锁/DB 锁），teammate 可 claim/complete；
- [ ] mailbox（JSON 文件或 DB），agent 间消息；
- [ ] lead/teammate 权限继承；
- [ ] 最多 1 个 team/session，禁止嵌套 team。
- 说明：这一层工作量大，先完成 5.1–5.4，再评估。

### 5.6 Kanban 任务板（Hermes，跨 Profile 编排）

> 这是 Hermes 对比 Claude Code 最独特的一层：不是“调用一个 subagent”，而是“把任务放进持久板子，由 dispatcher 派给不同 Profile 的 worker”。

- [ ] 新增 `server/kanban-store.mjs`（SQLite，`~/.cortex/kanban.db`）
  - `tasks(id, board, title, body, assignee, status, tenant, idempotency_key, workspace, created_at, updated_at)`
  - `task_links(parent_id, child_id)`；`comments(task_id, author, body, created_at)`
  - 状态：`triage / todo / ready / running / blocked / review / done / archived`
  - 认领：原子 UPDATE + run ownership；stale claim 回收
- [ ] `server/kanban-dispatcher.mjs`
  - 每 N 秒（默认 60）扫描 ready → claim → 按 assignee 启动 profile worker；
  - 依赖：所有 parent done 才 promote；
  - 崩溃/超时：PID + spawn fingerprint 校验，回收/标记 unknown；
  - spawn 连续失败 N 次自动 blocked，防止 thrash；
  - worker 通过 `kanban_*` 工具读/写board，不 shell 调 CLI。
- [ ] `kanban_*` 只读/写入工具集（给 orchestrator/worker）：
  - `kanban_show/list/create/link/comment/complete/request_review/request_changes/block/heartbeat`
  - worker 只能看自己 board；orchestrator 可跨 board 路由。
- [ ] 工作区：
  - `scratch`（临时，完成即清理；artifacts 声明才保留）
  - `dir:<abs path>`（共享目录）
  - `worktree`（git worktree，用于编码任务）
- [ ] Goal-mode card：卡片可绑定 run/goal，复用我们的 run 引擎 + 验收；验收失败/阻塞回到 board，不标记 done。
- [ ] UI：看板视图（列、卡片、依赖、评论、评审、阻塞原因、worker 状态）；最小版本先只读，再开放拖拽/认领。
- 测试：
  - 两个 Profile worker 并行处理不同卡片，互不串 memory/session；
  - parent 未完成时 child 不被派发；
  - worker 崩溃后不重复副作用、状态可恢复；
  - 卡片验收失败不会 done；
  - 同一卡片不会被两个 dispatcher 同时 claim。

### 5.7 Bot Mode（Hermes，UI/协作层，最后做）

> Bot Mode 是 Profile 的 UI 层，不是新 primitive；先有 5.0 Profiles + 5.6 Kanban，再做 Bot Mode 才有意义。

- [ ] Bots roster：每个 Bot = 一个 Profile；显示头像、最新消息、未读、运行状态。
- [ ] 永久 Bot Chat：每个 Bot 一条持久会话；`/new` 压缩而不是 fork。
- [ ] Bot-to-bot messaging：持久 Bot Chat + 来源归属；跨机器通过 gateway relay（我们第一版仅本机）。
- [ ] Group chat（2–6 Bot）：
  - 用户消息触发最多 3 轮成员回合；
  - @mention 指定；无 mention 时所有成员可回复；
  - 每轮最多 10 条消息、3 轮后 settle；
  - `@user` 升级需要人介入；
  - 每个 Bot 保留自己的 `Group: <name>` 会话。
- [ ] Routines：复用现有 scheduled tasks，按 profile 命名空间 `[bot:<name>]`。
- [ ] 头像/宠物/主题：最后做，不影响能力。
- [ ] 非目标（第一版）：跨机器 relay、AI 生成头像、hosted room authority。
- 测试：
  - group chat 轮次/消息上限生效；
  - bot-to-bot 消息不丢失、不重复；
  - routine 只在该 bot 的 profile/session 里运行；
  - 用户 @user 升级可见。

---

## 9. Phase 6：安全审查与沙箱（Claude Code 主导）

### 6.1 只读 security-review Agent

- [ ] 新增 `security-review` 子 Agent 角色/技能：
  - 只读工具：read/grep/find/ls；
  - 检查清单：注入、反序列化、路径遍历、SSRF、弱加密、权限绕过、硬编码密钥、危险 DOM API、CI workflow 权限；
  - 输出：`{findings:[{severity,file,line,issue,evidence,fix}], summary}`；
  - 只审当前 diff/指定目录，不修改。
- [ ] UI：`/security-review` 命令/按钮；结果可展开。

### 6.2 自动安全检查钩子

- [ ] 每编辑后：正则/字符串扫描（eval、new Function、os.system、child_process.exec、pickle、dangerouslySetInnerHTML、.innerHTML=、document.write、.github/workflows）。
- [ ] 每轮结束：独立只读 Agent 审 git diff（最多 N 文件、最多 3 次重试）；
- [ ] commit/push 前：更深 review，读取调用方/消毒器；
- [ ] 发现只作为 finding 回给主 Agent，不自动阻断写操作；需要硬阻断时用 hook。
- 测试：注入一个 `dangerouslySetInnerHTML` 变更，断言 finding；只读 Agent 不能修改文件。

### 6.3 权限与沙箱

- [ ] 评估并接入：
  - macOS `sandbox-exec` 或容器后端限制 bash 文件系统/网络；
  - 工作目录外读写需要显式授权；
  - 网络命令（curl/wget/ssh）默认审批；
  - 密钥文件（.ssh/.env/credentials）硬拒绝；
  - 权限模式与 Hermes/Claude Code 对齐：manual / auto / acceptEdits / plan / full。
- [ ] run 子进程默认继承最小权限，不因 run 批准而无限扩大；记录 authorization（planVersion/用户/时间）。
- 测试：只读子 Agent、plan mode、run task 分别验证写/网络/密钥访问被拦住。

---

## 10. Phase 7：Goal 与 Run 引擎增强

- [ ] 保留确定性验收作为完成依据；仅对 `manual`/不可自动判定项使用 judge（独立小模型）。
- [ ] 增加 `wait` 状态：当目标依赖后台进程/子 Agent 时，不重复调用模型；等待条件满足再继续（对齐 Hermes `/goal`）。
- [ ] 增加 `subgoal`/追加验收条件（保留版本），不重置原目标。
- [ ] 会话 goal 与 run 引擎统一：
  - `/目标` 仍创建 run；
  - chat 侧 `<session_goal>` 只作为上下文，不再冒充自动续跑；
  - run 进展/停止原因回写会话；
  - 进入 plan mode 时暂停 run 自动执行（若产品希望）。
- [ ] 质量门：run 验收 command 已经是确定性 gate；补充"后台进程 wait"和"失败 gate 重试上限"。
- 测试：验收失败不完成；wait 期间不重复调用；subgoal 追加后重新验收。

---

## 11. 测试与验收总表

| Phase | 必测场景 | 通过标准 |
| --- | --- | --- |
| 1.1 | 连续工具调用到 maxTurns | 停止并收尾，不无限循环 |
| 1.2 | 40K/80K tokens @128K | 60% 阈值触发/不触发正确 |
| 1.3 | 压缩后重注入 | CLAUDE.md/project brief/memory/skills/plan/文件引用存在 |
| 1.4 | 永远超阈值 | 3 次后停止，报 compaction_thrashing |
| 1.5 | usage 事件 | cache 命中率/压缩次数正确，无数据不显示 |
| 2.1 | 连续无效压缩 | 2 次熔断；300s 探测；重启恢复 |
| 2.2 | summary 失败 | 60/300/900s 退避；手动可绕过 |
| 2.3 | summary 不可用 | deterministic fallback 保留关键字段 |
| 2.4 | 200K 会话 | 关键路径/错误/user 指令保留 |
| 3.1 | memory 超限/注入 | 明确错误/拒绝；冻结快照 |
| 3.2 | 搜索历史 | 正确命中；压缩后仍可搜；只读工具 |
| 4.1 | 复杂 turn 后 review | 只写 memory/skill；用户插话取消 |
| 5.0 | 两个 Profile 隔离 | memory/skills/sessions/auth 不串；同 Profile 不允许双 writer |
| 5.1 | 只读角色写文件 | 工具层拒绝 |
| 5.2 | output_schema | 合法通过；非法一次修正；失败保留 raw |
| 5.3 | worktree 并行 | 不冲突；清理 |
| 5.4 | 崩溃恢复 | 状态不假运行；不重复投递 |
| 5.6 | Kanban 依赖/并发/恢复 | 依赖未完成不派发；同卡不双 claim；崩溃可恢复；验收失败不 done |
| 5.7 | Bot group chat/bot-to-bot | 轮次/消息上限生效；消息不丢不重；routine 落在正确 Profile |
| 6.1 | security-review | 发现注入；不能改文件 |
| 7 | 验收失败/wait/subgoal | 不假完成；wait 不重复调用 |

现有回归必须保持：

```bash
npx tsc --noEmit
node --test scripts/test-run-engine.mjs   # 18 tests
node scripts/test-output-gate.mjs
node scripts/e2e-run-engine.mjs
node --check server/cortex-core.mjs ...
```

---

## 12. 风险与回滚

| 风险 | 处理 |
| --- | --- |
| 改 runtime compaction 影响所有会话 | feature flag + 默认保守阈值；先灰度到设置开关 |
| 压缩后重新注入导致 prompt 变大/变慢 | 注入内容全部有 cap；最近文件只给路径；测量 token |
| 记忆被 prompt injection 污染 | 写入前扫描；不自动执行记忆内容；UI 可编辑/清空 |
| background review 成本/延迟 | 默认 off 或 memory-only；1–3 iterations；用户输入取消 |
| 只读角色误伤正常任务 | 角色显式声明；worker 不受影响；错误信息清晰 |
| Profile 改动迁移风险 | 默认 profile 只读兼容；原 `~/.cortex/agent` 不搬迁；feature flag |
| Kanban 变成第二个状态机 | 先复用 run 引擎的 goal/acceptance；Kanban 只做“任务板 + 派发”，不复制执行逻辑 |
| Bot Mode 过度开发 UI | 先 Profiles + Kanban；Bot Mode 只做 roster/群聊/消息，不做头像/宠物/跨机 relay |
| 沙箱影响现有工具 | 分阶段：先审批/路径拒绝，再 sandbox-exec/容器 |
| 改动 engine bundle 后未重新打包 | prepare 脚本 + CI 校验 engine hash；文档记录 |

---

## 13. 实施记录（每完成一项追加）

| 日期 | Phase | 改动文件 | 测试 | 备注 |
| --- | --- | --- | --- | --- |
|  |  |  |  |  |

---

## 14. 参考

- Hermes Agent（MIT）：https://github.com/NousResearch/hermes-agent
  - 压缩/缓存：`website/docs/developer-guide/context-compression-and-caching.md`
  - Prompt Assembly：`website/docs/developer-guide/prompt-assembly.md`
  - 记忆：`website/docs/user-guide/features/memory.md`
  - 委派：`website/docs/user-guide/features/delegation.md`
  - Agent Loop：`website/docs/developer-guide/agent-loop.md`
  - Goals：`website/docs/user-guide/features/goals.md`
  - Profiles：`website/docs/user-guide/profiles.md`
  - Kanban：`website/docs/user-guide/features/kanban.md`
  - Kanban tutorial：`website/docs/user-guide/features/kanban-tutorial.md`
  - Bot Mode：`website/docs/user-guide/bot-mode.md`
  - Multi-profile gateways：`website/docs/user-guide/multi-profile-gateways.md`
  - 安全：`SECURITY.md`
- Hermes Agent Self-Evolution（MIT）：https://github.com/NousResearch/hermes-agent-self-evolution
- Hermes Bot Mode（已归档，能力已并入 Desktop）：https://github.com/NousResearch/Hermes-Bot-Mode
- Claude Code 官方文档：
  - Subagents：https://code.claude.com/docs/en/sub-agents
  - Memory：https://code.claude.com/docs/en/memory
  - Context Window：https://code.claude.com/docs/en/context-window
  - Prompt Caching：https://code.claude.com/docs/en/prompt-caching
  - How it works：https://code.claude.com/docs/en/how-claude-code-works
  - Permissions：https://code.claude.com/docs/en/permissions
  - Security：https://code.claude.com/docs/en/security
  - Security Guidance：https://code.claude.com/docs/en/security-guidance
  - Agent Teams：https://code.claude.com/docs/en/agent-teams
  - Goal：https://code.claude.com/docs/en/goal
- Anthropic Prompt Caching：https://platform.claude.com/docs/en/build-with-claude/prompt-caching
