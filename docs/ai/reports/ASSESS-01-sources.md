# ASSESS-01：外部一手来源索引

读取日期：2026-11-26（Asia/Shanghai）。这些是比较设计机制的资料，不是五产品同机基准测试；公开文档未说明的内部机制不做事实断言。引用的默认分支文件记录 Git blob 指纹，避免日后将移动的 main/master 当成相同证据。没有引入源码依赖或安装任何对比产品。

## 公开产品文档

| 产品 | 来源 | 用途 |
| --- | --- | --- |
| Codex | [Agent Loop](https://openai.com/index/unrolling-the-codex-agent-loop/) | 公开的推理—工具循环、上下文压缩与共享 harness |
| Codex | [App Server](https://learn.chatgpt.com/docs/app-server) | Thread/Turn/Item、历史、事件、审批与取消契约 |
| Codex | [Worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees) | 并行 checkout、未提交改动和 Handoff；不是权限沙箱 |
| Codex | [Approvals & security](https://learn.chatgpt.com/docs/agent-approvals-security) | OS 沙箱与审批策略分层；默认与配置边界 |
| Codex | [Long-running work](https://learn.chatgpt.com/docs/long-running-work) | Goal、进度与介入；Goal 不自动扩大权限 |
| Codex | [Subagents](https://learn.chatgpt.com/docs/agent-configuration/subagents) | 委派、子会话可视化、读写并行取舍及额外用量 |
| Codex | [Configuration reference](https://learn.chatgpt.com/docs/config-file/config-reference) | 压缩与状态配置；通过官方手册阅读相关条目 |
| Claude Code | [How it works](https://code.claude.com/docs/en/how-claude-code-works) | 上下文—行动—验证循环、跨界面共享核心 |
| Claude Code | [Desktop](https://code.claude.com/docs/en/desktop) | Code 页、多会话/分屏/窗口、可选 worktree、审批和过程反馈 |
| Claude Code | [Sessions](https://code.claude.com/docs/en/sessions) | CLI transcript / resume 公开契约；不把 CLI 特有恢复行为直接当桌面承诺 |
| Claude Code | [Sandboxing](https://code.claude.com/docs/en/sandboxing) | shell 沙箱默认、读写/网络边界；MCP、hooks、原生 Windows 限制 |
| Claude Code | [Checkpointing](https://code.claude.com/docs/en/checkpointing) | 可恢复范围与不覆盖的外部操作，不等同事务回滚 |
| Hermes | [Desktop](https://hermes-agent.nousresearch.com/docs/user-guide/desktop) | 同核心/共享 gateway、窗口/分屏、队列与重启未知状态 |
| Hermes | [Sessions](https://hermes-agent.nousresearch.com/docs/user-guide/sessions) | SQLite 结构、operator 归属、崩溃恢复边界 |
| Hermes | [Security](https://hermes-agent.nousresearch.com/docs/user-guide/security) | 危险操作审批、工具脚本的绕行边界、隔离 backend |
| Hermes | [Memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory) | 冻结快照、有界记忆、工具写入与复用 |
| Hermes | [Bot mode](https://hermes-agent.nousresearch.com/docs/user-guide/bot-mode) | Profile/Bot 关系、固定私聊和 routine |
| DSH | [官方桌面产品](https://www.deepseek.com/harness/) | 确认本次采用官方 Desktop 预览版，排除社区壳混算 |
| DSH | [Architecture](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md) | 插件边界、durable/live 事件、Host 与 renderer |
| DSH | [Safety](https://github.com/deepseek-ai/deepseek-harness/blob/master/SAFETY.md) | developer preview、未经安全审计的公开限制 |
| DSH Super-agent | [Prototype](https://github.com/deepseek-ai/dsh-superagent-prototype) | 仅研究参考，不纳入官方 Desktop 已交付能力 |

## 通过 GitHub 连接器读取的上游文件

| 文件 | Git blob SHA |
| --- | --- | --- |
| [openai/codex/blob/main/codex-rs/app-server/README.md](https://github.com/openai/codex/blob/main/codex-rs/app-server/README.md) | `1ef896db864dc8400c9c1a6fd52926b0409852d2` |
| [NousResearch/hermes-agent/blob/main/pyproject.toml](https://github.com/NousResearch/hermes-agent/blob/main/pyproject.toml) | `5bd59c9bc50c976e25c8fa879f90e04480d6d346` |
| [deepseek-ai/deepseek-harness/blob/master/apps/desktop/package.json](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/package.json) | `bc3faafabbf221d80ef72a5bc20ca30f24627a62` |
| [deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md) | `eec53fd71e6b7a8eeb0ef14216078f9e03391aa7` |
| [NousResearch/hermes-agent/blob/main/website/docs/user-guide/sessions.md](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/sessions.md) | `c9debd3173606ed7ecc11c579f1287527e06799d` |
| [NousResearch/hermes-agent/blob/main/website/docs/user-guide/desktop.md](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/desktop.md) | `983fd4519b994de36a121862b132818b0a054092` |
| [NousResearch/hermes-agent/blob/main/agent/iteration_budget.py](https://github.com/NousResearch/hermes-agent/blob/main/agent/iteration_budget.py) | `d2e81ce12fa1033989ca1af4030c12772169feee` |
| [deepseek-ai/deepseek-harness/blob/master/docs/subsystems/goal.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/goal.md) | `a52ec08f6d99e22f7570b838052b4255109ea0dd` |
| [deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md) | `61eed81705cab72ecfb987d1146eca430773adef` |
| [deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md) | `5a2513775a5841819e1218a5dc0e30425af0d81c` |
| [deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md) | `af6f44dd177d452eef214f20de3ae784cd5612cd` |
| [deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md) | `474daa160bdca695eecc937098aee5fa6a44cdd9` |
| [NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/memory.md](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/features/memory.md) | `3d0291dc247d51bd5932745749685577ed28bb6d` |
| [NousResearch/hermes-agent/blob/main/website/docs/user-guide/bot-mode.md](https://github.com/NousResearch/hermes-agent/blob/main/website/docs/user-guide/bot-mode.md) | `297a2603c50f5ce3555743b6f0dfdd0050871d7d` |
| [deepseek-ai/deepseek-harness/blob/master/docs/subsystems/jobs.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/jobs.md) | `02cad8a1a7445a04f6205fcc455889819e8f034e` |
| [deepseek-ai/dsh-superagent-prototype/blob/main/docs/003-execution.md](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/003-execution.md) | `6cb33a88c5d728dd4c9e72cae5f8d5c22fd82d02` |
| [deepseek-ai/deepseek-harness/blob/master/docs/subsystems/plan.md](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/plan.md) | `2b4870ff542b5cb363301f25b8ccb5f8c734de42` |
| [NousResearch/hermes-agent/blob/main/agent/conversation_loop.py](https://github.com/NousResearch/hermes-agent/blob/main/agent/conversation_loop.py) | `0c2e904a691ff8b1b444a31a97c29b86625d531d` |

Codex 官方手册使用 `/Users/zy/.codex/skills/.system/openai-docs/scripts/fetch-codex-manual.mjs` 更新，返回缓存为 `/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/openai-docs-cache/codex-manual.md`。按主题读取，不依据当前对话工具权限推断产品默认权限。Hermes `features/planning.md` 请求返回 404，因此没有把该猜测路径当作规划模式证据。

Hermes 与 DSH 上游 HEAD 仅用于标识取证时间点；部分文档来自当日官网或默认分支，不能据此声称二进制安装器已经发布这些精确源码。DSH Desktop package 当日读取为 `0.2.3-alpha.2`，仅是源码 package 字段。Codex/Claude Code 没有在本轮安装或读取实际二进制版本。
