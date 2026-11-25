# Cortex 生产级改造评估与目标方案

2026-11-26（Asia/Shanghai）· ASSESS-01 · `review_ready / proposed`

后续补充：用户提供参考清单后，已完成 [ASSESS-02 对照与范围对齐](reports/ASSESS-02-checklist-comparison.md)。最新实施粒度见 [F01–F17 执行清单](PRODUCTION-REMEDIATION-CHECKLIST.md)；本文保留原始评估证据和目标设计，不能把旧 A/B 编号或容量估算直接当新派工。

**结论：Cortex 已有较完整的产品能力和回归基础，但当前不能据此承诺生产级隔离、恢复和长期执行可靠性。应先修复已确认的本机控制面 P0，再补齐任务状态和执行约束；没有证据要求整套引擎、桌面框架或全部存储推倒重来。**

本轮产品输入为 `36f8b8c2a3b3584dca2a7809d801f93d42efb61c`，包含已合并的 R01 成果验收与 R02 动态依赖修复。分析分支 `codex/production-architecture-assessment`。三个 GPT-6.1 Terra High 窗口只读检查，总控独立复验关键问题；没有修改业务代码。详见 [总控证据](reports/ASSESS-01-control-audit.md)、[运行状态](reports/ASSESS-01-runtime-state.md)、[安全与 Bot](reports/ASSESS-01-security.md)、[桌面与上下文](reports/ASSESS-01-desktop-context.md)。

这是一份目标设计与实施建议，不覆盖 [PROJECT](PROJECT.md) 的已接受决定。普通对话、显式只读 Plan、聊天 Goal 保持不同语义；专业 Profile、Subagent、独立外部 Bot 保持既定边界；临时专家团按需形成；Bot 仍按有效任务条件后台。当前工程平台仍只有私有 GitHub。本轮不安装、接入或购买新平台。

## 一、Cortex 现状全面检查与隐患评估

### 1. 当前架构与已有保护

桌面是 Tauri 2 / Rust 宿主，React 19 / Zustand 前端；Node Core 通过 HTTP、WebSocket、SSE 连接 UI，调度现有工具型 Agent 运行时、Profile 交接、Subagent、外部 ACP 和 Bot 任务。会话、Run、交接及记忆分别持久化，Core 持有运行中的进程与状态。现有机制包含 Profile 路径约束、部分入口能力租约、Plan 版本授权、Goal 结果检查、失败次数与局部超时、压缩工具配对、会话删除墓碑和构建资源指纹。

问题不在于缺少功能名称，而在于这些保护没有在所有入口和故障时序上形成一致约束。上轮 663 项本地确定性回归通过、远端 661 通过加 2 项平台跳过，是代码基线证据；不等于原生候选、实际模型效果或生产负载验收。

### 2. 严重度口径

- **P0 致命隐患：** 有实际可达路径导致敏感数据/凭据越界或核心控制权突破，发布前必须封闭。出现条件和已验证层次必须写清。
- **P1 核心短板：** 可导致核心任务重复执行、状态/消息丢失、错误恢复、失去控制或产品核心承诺无法兑现；需进入本版可靠性里程碑。
- **P2 后续优化：** 未证实影响核心链路的体验、性能、扩展和条件风险；先测量，避免理论风险扩大为重构。

### 3. 风险清单

| ID / 级别 | 当前证据与具体位置 | 真实用户后果 | 最小处理及验证 |
| --- | --- | --- | --- |
| **P0-01 控制面未统一认证** | **总控真实 HTTP 复现**：`cortex-core.mjs:7377` 允许任意 localhost 端口来源，`:9648` 的模型 key 读取未校验宿主身份；合成 key 返回 200 且 CORS 反射。`:14035` WS 也允许本机来源/无 Origin。A12 另以合成 Profile 子进程自报 default 读会话、写禁用任务。 | 被另一开发服务/本地预览页面控制的脚本，或能够访问 loopback 的工具进程，可触及未受保护接口。保存的模型 key、会话及任务边界受到影响。 | 普通接口不返回明文 key；生产来源收紧；敏感 HTTP/WS 全部验证宿主或任务能力，身份由服务端确定。合法 UI、跨 Profile、无/伪 Origin、过期/撤销能力均做正反例。 |
| **P1-01 结果未知仍自动重试** | **当前 executor 合成复现**：`run-executor.mjs:1608` 的重试只按 error/次数；先产生效果再返回错误后，第二次再次执行，最终 completed。 | 用户授权发送、创建记录或远端变更后，回执丢失会造成重复效果；最终产物正确也无法排除重复发送。 | 效果未知先停下对账；只自动重试只读、幂等或能确认未执行的动作。测试“服务已成功、客户端断线”。 |
| **P1-02 损坏状态被空库覆盖** | **当前 store 合成复现**：`run-store.mjs:880` 将读取/解析错误变空列表，随后 create 重写；原损坏文件被覆盖。 | 文件异常后新建任务会破坏最后的原始恢复材料，旧进度消失。触发前提是文件损坏/读取异常，未证明正常写入必然损坏。 | 仅 ENOENT 可初始化；其他错误可见且禁止写，保留原件/上一有效版本；故障注入验可恢复性。 |
| **P1-03 预算未约束实际调用树** | **代码确认＋时钟复现**：`run-executor.mjs:1321,1393` 按宿主步骤计数；一步可含多轮模型和子任务。末步 120 秒超过 60 秒预算仍完成。 | 展示的“模型调用”不能作为真实费用上限；嵌套/重试累计消耗可能超过用户理解，停止时限也不是硬截止。 | 明确当前计数含义；实际请求事件计量、父子预算预留、deadline 传播和取消。保留已有单步超时，不声称当前完全无限制。 |
| **P1-04 重启后事件游标失效** | **总控两次真实 Core＋SSE 复现**：`run-events.mjs:13` 序号归零，Core `:10843` 沿用旧 afterSeq，`goalEventStream.ts:744` 不识别实例换代。旧游标 1 漏掉新实例 seq=1，对照收到。 | 窗口仍开着而 Core 重启后，用户看不到新工具、文本或终态，可能误以为卡死并重复操作。任务本身不一定丢失。 | 游标带 epoch；换代清游标/去重、拉权威快照；ring 缺口显式提示并补历史。 |
| **P1-05 同会话快照覆盖** | **总控真实 HTTP 复现**：`cortex-core.mjs:10546` 按整个 session 的时间戳覆盖。两个过期客户端分别追加 left/right，读回只剩 base/right。 | 同会话多客户端输入或更新时可静默丢消息、计划状态或元数据。原生双窗口入口未测，不能称已复现原生 UI 事故。 | 服务端 revision/CAS＋消息 ID 追加；冲突不能静默覆盖。初期同一会话仅一个执行所有者，多窗口可观察/排队。 |
| **P1-06 Bot 条件后台未闭环** | **代码确认，原生未验**：manager detached；`coreBusyReasons` 未覆盖未来有效任务；孤儿退出取决父 PID 时序，而非 D009 的任务状态。 | 有定时安排却退出了 Core，或无任务仍残留；“进程存活”不证明定时工作会执行。 | Tauri—manager—Core 明确退出协商和有效任务保活；验无任务/运行中/未来任务/最后结束/休眠恢复五场景。 |
| **P1-07 Bot 去重/补跑未接通** | **代码＋既有同文件组件证据**：每次 event 新建去重 store；稳定 eventId 另有保护。catchup scan/claim/complete 未找到生产自动消费者；running claim 无恢复，失败 complete 被记已处理。 | 无稳定 ID 的重复触发可能重复消耗；当前组件不能证明离线后会补跑。若直接接消费者，崩溃 claim 会卡住。 | 真实配置任务驱动持久 admission；稳定事件键、租约/attempt、失败保留、有限合并补跑。不能先宣传后台闭环已经完成。 |
| **P1-08 执行隔离能力不统一** | **代码事实**：`security-policy.mjs:1` 明确不是 OS sandbox；通用 ACP 只有 writable；各外部适配器隔离能力不同。 | 用户误以为 Profile 工作区或工具黑名单能限制任意 shell/插件，实际进程可能拥有更大文件/网络权限。并非所有外部执行器都已被证明越权。 | 每执行器声明读/写/网络/子进程边界；受限任务不落到不能兑现限制的执行器；对工具进程实施并验证 OS 边界。 |
| **P1-09 同版原生交付未验** | **验收证据缺口**：已有资源 hash/buildId 和 release 内置资源检查，但没有本轮同版桌面包完整现场验收。 | CI 测过的逻辑和用户运行包可能无法建立可核验对应；退出/恢复、真实工具和效果仍未知。 | 候选包身份绑定前端/Core/runtime/扩展/策略；冷启动、升级、故障恢复及真实任务验收绑定同版日志。不是已发现包损坏。 |

P0-01 的边界：普通公网 Origin 在本次对照中返回 403；Core 只监听 loopback。本轮没有读取真实 key、没有打开攻击网页、没有运行完整模型诱导链，也没有证明跨 OS 用户提权。**HTTP 身份缺口已成立，不需要先发生真实泄漏才修；但不能把它写成任意互联网远程攻击已成立。** 外部 Agent lease 和人工交接等已加固入口仍有独立保护，不能泛称全部失效。P1-08 中防止工具冒充宿主的最小隔离，是 P0-01 的关闭依赖，已前移 A2b；其余执行器/平台扩展不重复计为新的 P0。

### 4. P2 与暂缓项

| 项目 | 本轮判断 | 进入实施的条件 |
| --- | --- | --- |
| 上下文入口差异 | 普通聊天自动注入记忆/项目材料，Goal/定时/部分 Bot 路径不同。当前代码已确认；尚未证明特定真实任务因此失败。 | 先测必需事实仅在记忆、较早会话、知识库中的用例；有影响才补对应接线，不复制全部历史。 |
| 窗口 ID 心跳 | reload 早退路径不重新注册心跳；替身测试可使 ID 复用。 | 原生多窗口可达并影响同步后提升；与 P1-05 的服务端写入协议分别解决。 |
| 长历史/知识搜索性能 | 全量会话序列化、文档重复 tokenize、普通会话快照上限 500；没有规模化 p95/内存证据。 | 100/500/1000 合成会话基准、历史保留与恢复试验；只改实际瓶颈。不得把上限解释为已授权清理。 |
| CSP/IPC 条件攻击面 | CSP 为 null、窗口能力较宽；未找到并复现具体脚本注入利用链。 | 生产构建做无害内容注入/导航/IPC 反例，收窄能力；不能仅凭配置判定已 XSS。 |
| 双 Core / 跨进程写 | store 函数无跨进程 CAS，但已有实例锁；正常启动能否出现双写未证实。 | 验正式启动/升级/崩溃接管路径；先守单写者，不预建分布式系统。 |
| 学习资产与微优化 | 记忆/Skill 有部分生产、版本和回退机制；尚无完整效果改进证据。 | 选一类资产证明收益后推广；Prompt 字句、长尾参数、无瓶颈成本优化进 backlog。 |

私有 GitHub 已有 PR/CI；当前套餐未启用强制分支保护，这是工程控制限制。继续最新提交绿 CI＋总控审核，不把仓库公开或接新平台作为默认解决方案。

## 二、五大 Agent 桌面端深度对比与打分

### 1. 对比口径与资料范围

全部按**本机桌面客户端＋本机执行**比较，以 macOS 为共同参考环境；不把云端无人值守集群能力算进本机桌面，也不把模型智力当架构分。比较采用各产品可配置的受限运行方案，同时注明非默认设置。没有五产品同机实测，不能给真实任务成功率、延迟、费用或稳定性统计。

| 对象 | 本次采用的形态/版本依据 | 不混入的对象 |
| --- | --- | --- |
| Cortex | v1.1.48，当前源码 `36f8b8c`；源码/受控运行证据 | 旧报告的未实现设想、旧 App 包 |
| Codex | 当日官方 Codex 本地 harness / 桌面文档；部分当前文档以 ChatGPT desktop 命名承载 Codex 本地工作 | ChatGPT Work 云端隔离、未公开桌面内部实现 |
| Claude Code | Claude Desktop 的 Code 界面及公开共享核心说明 | Cowork、纯 CLI 特有 UI、泄露源码 |
| Hermes | NousResearch 官方 Hermes Desktop＋共同 gateway/core；当日上游 HEAD `22facbc` | 社区同名壳、Hermes Cloud 的主机常驻能力 |
| DSH | DeepSeek 官方 Harness Desktop 预览版＋当日上游 HEAD `4b399c3`；源码 Desktop package 为 0.2.3-alpha.2，非实测安装器版本 | 社区 Desktop 壳；`dsh-superagent-prototype` 仅作另列研究参考 |

来源、文件级 SHA 和范围见 [来源索引](reports/ASSESS-01-sources.md)。Codex/Claude 的未公开细节不作实现断言；官方文档说有机制，也不等于本轮验证了其所有失败路径。

### 2. 底层运行逻辑

| 产品 | Agent Loop 与状态持久化 | 长任务/异步调度 | 上下文压缩与记忆 | 沙箱与权限 |
| --- | --- | --- | --- | --- |
| Cortex | 工具型 loop 外加 Run 计划/执行/验证；JSON/会话文件和进程内运行表；局部版本绑定已存在 | Goal、Subagent、交接、ACP、定时/群任务各有路径，统一预算/恢复语义仍不完整 | 有冻结记忆、检索、摘要/工具配对保护；不同入口装配不一致 | Profile/工具策略和部分能力租约；OS 隔离覆盖不足，存在 P0 控制面缺口 |
| Codex | 公开 harness 由模型与工具循环组成；富客户端契约分 Thread/Turn/Item，保存会话日志、支持 resume/fork | 独立 chats、子代理、Goal、后台命令；编码并行可使用 worktree | 自动压缩；持久项目规则与会话历史；压缩不替代项目状态和成果验证 | OS sandbox 与 approval policy 分层；工作区/网络限制和受管理策略。用户扩大权限后边界随配置变化 |
| Claude Code | 共享“取上下文—行动—验证”循环；核心有 transcript/resume；桌面维护自己的会话列表 | 桌面并行会话、可选 worktree、后台任务观察和中途纠偏；本地长任务依赖主机可用 | 自动摘要、项目规则和 auto memory；恢复并不重跑所有中断工具 | shell sandbox 可配置，macOS 使用 Seatbelt；**默认关闭**，文件工具/MCP/hooks 不都被该 shell 边界覆盖 |
| Hermes | Python conversation loop；gateway 统一执行，SQLite state.db 保存会话/消息/用量 | 同会话由 gateway 队列接收；Profile/Bot/routine 和委派；客户端断开与 gateway 崩溃区分 | 有界 MEMORY/USER 冻结快照、会话检索、压缩和可复用 Skills | 危险操作审批与隔离 backend 分层；local 脚本可绕过命令级规则，强约束要配置隔离 backend |
| DSH | Cordis 组合默认 loop；append-only SessionEvent，JSONL provider，单 writer handle / flush 边界 | inbox、子代理、owner job registry、Goal continuation；作业结束与 turn 结束不同 | 可替换 compaction capability，保留日志、summary 与选区；记忆可经插件/MCP | scoped tool pipeline、one-shot approval、按调用 OS sandbox；当前 sandbox 主要约束文件效果，网络/进程可见性不能凭同一字段推断 |

Codex 的上述公开机制见 [Agent Loop](https://openai.com/index/unrolling-the-codex-agent-loop/)、[App Server](https://learn.chatgpt.com/docs/app-server)、[安全分层](https://learn.chatgpt.com/docs/agent-approvals-security)。Claude 的共享核心与边界见 [运行方式](https://code.claude.com/docs/en/how-claude-code-works)、[sandbox](https://code.claude.com/docs/en/sandboxing)。Hermes 的执行所有权/状态见 [sessions](https://hermes-agent.nousresearch.com/docs/user-guide/sessions)、[安全](https://hermes-agent.nousresearch.com/docs/user-guide/security)。DSH 的事实分别见 [架构](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/architecture.md)、[持久化](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/persistence.md)、[作业](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/jobs.md)、[沙箱](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/sandbox.md)。

### 3. 桌面人机协同与反馈

| 产品 | 人机协同、审批与介入 | 窗口/会话与过程呈现 | 主要取舍 |
| --- | --- | --- | --- |
| Cortex | 三模式、Profile/外包授权、Goal 最终成果验收，交互语义贴合当前目标 | 聊天/任务/工具事件已有；重连、状态一致性和原生多窗口尚未闭环 | 产品语义丰富，可靠执行契约的完成度落后于界面能力 |
| Codex | 任务中继续指导、Goal 暂停/恢复、动作审批；工作范围与权限单独控制 | project/chat、可见子代理、worktree/Handoff、过程事件与变更审查 | 并行工作和代码交接清楚；worktree 仍需环境配置，不是安全隔离 |
| Claude Code | 编辑 diff、Manual/Accept edits/Plan 等模式；stop 或运行中发送纠偏 | 多会话、分屏/独立窗口、工具/后台任务及预览；worktree 默认不开启 | 人工检查修改方便；用户仍需明确哪些会话共享目录 |
| Hermes | 同一 gateway 接收用户输入和审批；崩溃中的 turn 显示未知并等待处置 | tabs/panes/窗口、Bot 固定私聊、routine、产物预览、共享队列 | 长期助手和 Bot 联系关系强；长期对话/记忆边界需要管理 |
| DSH | UI 是共享工具/审批/问题能力的消费者；桌面 Host 管认证与生命周期 | 官方 Electron 壳加载同一 Web 工作区，展示会话流/工具/任务；具体交互流畅度未测 | 插件一致性强；预览版迭代快，兼容与安全成熟度不能按稳定发行版推断 |

交互事实来源：[Codex worktrees](https://learn.chatgpt.com/docs/environments/git-worktrees)、[Goal](https://learn.chatgpt.com/docs/long-running-work)、[Claude Desktop](https://code.claude.com/docs/en/desktop)、[Hermes Desktop](https://hermes-agent.nousresearch.com/docs/user-guide/desktop)、[DSH Desktop](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/desktop/README.md)。表中的优劣是据这些契约作出的架构判断，不是帧率/易用性实验结果。

### 4. 六个共有功能的实现差异

| 功能 | Cortex | Codex | Claude Code | Hermes | DSH |
| --- | --- | --- | --- | --- | --- |
| **规划与完成判定** | Plan 批当前版本；Goal 自主内部计划，结果类型 verifier/必要时人工验收。优势是显式验收；不能退回字数判断。 | Plan/Goal 服务于同一任务上下文；Goal 不扩大权限。缺少领域事实时仍需外部检查。 | Plan 收敛方案后执行，循环中运行测试/检查；计划/权限分开看。 | 模型分解、任务进度、委派与技能复用；步骤完成不能当所有业务结果正确。 | plan 状态可持久化，但官方明确是**软指引**；sandbox/approval 独立。Goal 有 revision/round cap。 |
| **代码与文件操作** | 直接操作工作区、已有文件/命令验收；并行写入隔离需补。 | 工具修改＋diff，Git worktree 和 Handoff 支持独立代码分支；必须带上所需未提交输入。 | 文件编辑＋diff/checkpoint，worktree 可选；checkpoint 不覆盖所有外部/并行修改。 | terminal/file tools＋artifact，Profile 归属和 worktree 可用于分工；Profile home 本身不是 OS 沙箱。 | scoped tools → capability provider → 文件/进程权限；插件可替换 provider，维护成本转到组合契约。 |
| **工具调用与审批** | 安全扩展和部分 capability 校验，普通 HTTP/WS 存在身份断点。 | 工具执行策略、OS sandbox 与审批请求共同控制；允许提升权限不等于永久放行所有操作。 | permission rules＋可选 shell sandbox；MCP/hooks 等必须单独考虑。 | 危险命令、人工/辅助评审与隔离 backend；命令匹配不是任意 Python/shell 的完整边界。 | `allowed-once/rejected/cancelled/unavailable` 闭合结果；没有回答者不放行，审计绑定 call/agent。 |
| **并发与长任务** | 多执行路径可用，但根预算、任务所有权与 Bot 有效任务保活还需统一。 | chats/subagents 分工，worktree 解决文件版本隔离；每个子任务有额外模型成本。 | 独立会话和后台任务，用户可检查与纠偏；同目录不自动避免冲突。 | gateway 队列将视图与执行分开，Bot routine/委派适合持续职责；子代理独立 iteration cap 不等于根总预算。 | job owner 与 session 生命周期关联，支持背景作业；turn 结束不代表后台作业已停止。 |
| **中断、恢复与错误** | 已有 abort、恢复暂停、版本保护；未知副作用自动重试、事件换代有缺口。 | thread resume/fork 与 turn interrupt 是明确协议；恢复对话不保证远端动作回滚。 | 核心恢复保留历史；CLI 明确不自动重跑中断工具，桌面具体路径另按其契约验；rewind 有范围限制。 | 客户端断开可重附；gateway 崩溃的执行记 unknown，队列等待用户处置，避免默默重放。 | 日志/flush、writer 所有权及取消生命周期明确；未记录作业 settlement 时不能发明成功结果。 |
| **压缩与长期记忆** | 现有压缩可保工具配对；需要把授权事实装配覆盖到 Goal/Bot 并实测。 | 自动压缩减上下文，项目规则/文件承接持久事实；不能将摘要当验收账本。 | compaction＋项目规则/auto memory，保持任务推进；Git 与验收仍独立。 | 小而有界的记忆快照＋检索历史＋Skills；会话内新记忆不会自动替换冻结前缀。 | compaction 独立 capability，有开始/摘要/结束及选区信息；实现选择多，但需组合测试。 |

以上差异的补充证据：[Claude session 恢复](https://code.claude.com/docs/en/sessions)、[checkpoint 限制](https://code.claude.com/docs/en/checkpointing)、[Hermes memory](https://hermes-agent.nousresearch.com/docs/user-guide/features/memory)、[Hermes iteration budget](https://github.com/NousResearch/hermes-agent/blob/main/agent/iteration_budget.py)、[DSH Plan](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/plan.md)、[Goal](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/goal.md)、[approval](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/approval.md)、[compaction](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/compaction.md)。

### 5. 桌面形态下最鲜明的区别

- **Cortex：** 通用主 Agent、专业 Profile、Subagent、外部 Agent/Bot 的关系是自身价值；优先让这些关系可靠，而不是改造成纯编程壳。
- **Codex：** 独立任务、可检查执行过程与代码 checkout 交接形成完整工作单元；值得学习的是工作归属与控制协议。
- **Claude Code：** 以代码变更为中心的人机反馈很直接，审批、diff、验证和回退相互配合；回退范围仍有限。
- **Hermes：** 长期联系身份、持久记忆、Bot 和 routine 与桌面视图结合紧密。其“Bot 就是 Profile”不应强行替换 Cortex 已保留的独立外部 Bot。
- **DSH：** 从 loop 到持久化/工具/交互都可组合，扩展面宽；官方仍声明 developer preview、未经安全审计，不能把灵活性等同生产安全。[官方安全说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/SAFETY.md)

### 6. 量化评分

**以下是 1–10 的工程成熟度判断，不是实测排行榜。** 1–3 为关键边界缺失或有明确高危通路；4–6 为核心功能可用但恢复/隔离/交付缺口明显；7–8 为主要机制完整且有可核验公开契约；9 为产品与工程闭环较成熟；10 留给相同负载下长期独立验证，本轮不给。交互分仅衡量可见控制与反馈设计，流畅度实测缺失，可信度低于源码项。约 1 分差异不应用来决定替换底座。

| 产品 | 架构稳定性 | 工程完成度 | 交互流畅/可控设计 | 并发/长任务 | 安全可控性 | 扩展性 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Cortex 当前版 | **4** | **6** | **5** | **4** | **3** | **7** |
| Codex Desktop | 8 | 9 | 8 | 8 | 8 | 8 |
| Claude Code Desktop | 8 | 9 | 8 | 8 | 7 | 8 |
| Hermes Desktop | 7 | 7 | 7 | 8 | 6 | 9 |
| DSH 官方 Desktop 预览版 | 7 | 6 | 6 | 7 | 6 | 9 |

| 产品 | 给分理由与置信边界 |
| --- | --- |
| Cortex | 稳定/并发被已复现的写入、重连、重试问题拉低；功能面和 CI 支撑工程 6；UI 未做原生基准所以 5；P0 使安全为 3；多模型/扩展/ACP 支撑扩展 7。源码/受控证据较强，真实效果/体验证据不足。 |
| Codex | 公开 Thread/Turn、审批/沙箱、worktree、可见并行工作支撑各项 8；完整桌面工作流程支撑工程 9。闭源桌面内部和线上可靠性没有本轮独立数据，不能给安全/稳定 10。 |
| Claude Code | 同核心跨界面、成熟代码审查/恢复/扩展支撑 8–9；安全受默认未开 shell sandbox、MCP/hooks 范围差异影响为 7。没有把云 VM 隔离计入本地桌面。 |
| Hermes | 统一 gateway/队列/SQLite 与 Bot 调度支持长任务 8；长期助手与多 provider/skills 支撑扩展 9；本地脚本/命令审批边界及组合复杂性压低安全为 6，原生性能未测。 |
| DSH | writer/flush/事件与 scoped capability 契约支撑架构 7；插件可替换支撑扩展 9；developer preview、兼容变化及公开安全限制使工程/交互/安全保守为 6。源码机制不等于发行包已经稳定。 |

不求总分：Cortex 的价值由自身业务闭环决定，P0 也不能被扩展性高分平均掉。

## 三、标杆优点拆解与学习方向

| 学习来源 | 值得吸收的机制 | Cortex 的具体落点 | 不照搬的部分 |
| --- | --- | --- | --- |
| Codex | UI 与执行协议分离，任务/回合/工具项有稳定身份，取消/审批有明确响应 | 统一 Core 命令入口与事件 envelope；UI 只显示权威状态，窗口不是任务所有者 | 不重写 Rust 引擎，不把云端编排搬进桌面 |
| Codex | 沙箱与审批分层，Goal 不扩大权限，worktree 用于文件版本隔离 | 主 Agent/专业 Profile/子代理权限取交集；代码并行可独立 checkout，含未提交输入清单 | 不把 worktree 或 0600 token 误当安全沙箱；不以多窗口数量衡量能力 |
| Claude Code | diff/审批/验证紧邻用户动作，限定范围的 checkpoint | 关键操作可预览；停止和成果验收显示明确状态；文件任务关联真实 diff/命令证据 | 不承诺通用撤销 shell、发送、支付等外部副作用；不把可选 sandbox 当默认保证 |
| Hermes | 执行由 gateway 持有、视图可重附；崩溃执行未知时明确处置 | Core 持有任务，窗口断开不隐式判成功；Bot 有效任务保活；unknown 不自动重试 | 不无条件常驻、不登录自启；不复制全套消息平台；不把子代理各自限额当总限额 |
| Hermes | 有界记忆、冻结前缀、可检索历史和可复用 Skills | 复用现有记忆/Skill，补上下文来源清单；先验证一种学习资产 | 不因“自学习”扩大自动写权限或自动修改核心 Prompt/Tool Schema |
| DSH Harness | 持久事实与临时流分开、writer/flush/owner 明确、调用按作用域执行 | 有代际的事件/快照、单写者 RunStore、任务 attempt 与取消所有权 | 不把一切都插件化，不新增通用事件平台、服务发现或热替换框架 |
| DSH Super-agent 研究原型 | 工作项、执行尝试、报告和等待人的状态分开；人类介入优先得到执行槽 | 复用现有 Run/Handoff/Report，明确“工作中/等待人/等待触发/交付待验” | 原型明示非生产；worker 以 OS 用户运行、部分合并纪律靠 Prompt，不能当权限或合并保证 |

DSH 研究参考的边界见 [原型 README](https://github.com/deepseek-ai/dsh-superagent-prototype) 和 [Execution](https://github.com/deepseek-ai/dsh-superagent-prototype/blob/main/docs/003-execution.md)。它的 Ticket/Assignment 命名不是新增一套 Cortex 数据库的理由。

**Agent 与确定性流程的分工：** 未知资料调查、跨领域判断、动态拆解、代码生成适合模型循环；鉴权、预算、排队、状态提交、去重、恢复、权限升级和结构化验收必须由确定性宿主控制。固定定时检查/格式转换不必启动多 Agent；当规则和工具足够时走确定性任务，遇到语义判断再调用模型。

暂不复制：全能多 Agent 组织、所有任务强制专家团、多个物理 Profile 数据库、分布式调度集群、全量事件溯源重写、自动学习全资产、额外观测 SaaS。它们没有解决本轮已证实的关键断点，还会扩大回归面。

## 四、Cortex 改造评估与落地修改方案

### 1. 可行性：保留什么、必须改变什么

| 模块 | 判断 | 理由与风险 |
| --- | --- | --- |
| 工具型 Agent runtime / 模型适配 | **保留、增量约束** | 尚无证据证明 loop 本身无法支撑目标；先补实际请求事件、取消和沙箱启动边界。若某 provider 无法观测/取消，只替换或降级该 adapter。 |
| HTTP/WS/IPC 授权 | **必须重做信任契约，保留传输** | Origin/固定 header/自报 Profile 不能决定身份；统一能力校验替代匿名高权限路径。最大风险是漏路由或把宿主 secret 泄给工具进程。 |
| 会话写入协议 | **必须替换整快照时间戳胜出语义** | 服务端 revision、显式命令和追加消息，避免合法并发静默丢失；可保留 JSON 格式和现有 UI 模型，设置兼容读层。 |
| RunStore 与恢复 | **渐进加固** | 首先 fail closed、单写者、原子提交/备份与 revision。JSON 本身不是缺陷；只有故障注入证明不能完成跨对象一致提交时，才迁移执行账本到本地事务存储。Profile/记忆文件不随之迁移。 |
| Run executor / Bot scheduler | **收口执行契约，分批迁移** | 同一套 admission、attempt、预算、取消、结果状态，复用已有 Run/任务记录；不新建并行 Task/Ticket 世界。共享 Core 段落单 owner。 |
| 事件与前端状态 | **增量升级协议** | epoch/revision/snapshot/gap 比整套前端替换成本低；先稳定恢复，再决定是否需要持久化更多流内容。 |
| 上下文与压缩 | **保留压缩，统一授权材料入口** | 已有工具配对/stale guard；缺的是可审计材料选择和跨执行路径验证，而非必然需要新记忆引擎。 |
| Tauri / React / 构建器 | **保留** | 当前没有证据表明这些技术是瓶颈；收窄 IPC、补生命周期、同版候选和真实性能基准。 |

必须淘汰的是四个假设：**本机请求天然可信；较新时间戳代表完整会话；错误返回意味着动作没发生；宿主步骤数等于真实模型费用。** 这是协议级改造，不是整仓重写。

### 2. 目标架构：一个可信宿主、多个受约束执行器

```mermaid
flowchart TD
    UI[桌面窗口：输入、审批、进度、成果] --> Gate[Core 命令入口：验证身份与作用域]
    Gate --> State[权威任务状态：单写者、revision、提交记录]
    State --> Scheduler[准入与调度：依赖、并发、预算、deadline]
    Scheduler --> Context[授权上下文包：来源、版本、预算]
    Context --> Workers[执行器：主 Agent / Profile / Subagent / ACP]
    Workers --> Tools[工具边界：OS 权限、操作意图、回执]
    Tools --> Verify[结果核验：真实产物、来源、必要时人工]
    Verify --> State
    State --> Events[快照与事件：epoch、seq、缺口恢复]
    Events --> UI
    Bot[用户已安排的 Bot 触发] --> Gate
```

这些是职责边界，不要求新增九个进程/服务。第一版仍可在现有 Core 中实现为少量模块；窗口和执行子进程不可直接修改权威账本。

### 3. 关键机制与取舍

**A. 身份、权限与工具边界**

宿主拥有管理能力；工具进程仅获任务能力。能力绑定 `profileId/sessionId/runId/attemptId/cwd/operations/policyRevision/expiry`，由服务端校验并可撤销。委派权限只能缩小：执行能力取用户授权、Profile 职责、任务范围和执行器可兑现能力的交集。命名 Profile 禁止外部委派的 D001 继续硬性执行，不能经 default 代发。UI 输入的 Profile 等字段只供选择或匹配，不能自行建立执行身份。

宿主级凭据不经普通 API 返回、不进入模型上下文/工具环境；重启换代时使旧能力失效。OS 同 UID 的任意进程隔离不能只靠 0600：工具 sandbox 必须限制读取宿主凭据及访问控制面；授权子能力由窄接口传入。不支持所需隔离的通用 ACP 返回能力不足，或仅在明确的可信执行模式使用。审批绑定动作参数/资源/作用域版本，拒绝、失联、超时都不默默放行。批准文件编辑不自动授权发送、发布或新增外部调用。

**P0 的完整退出依赖最小执行隔离，不能只完成加 token。** 第一版威胁模型覆盖不可信网页/渲染内容和 Cortex 启动的受限工具进程；要实测这些进程不能通过文件、继承环境、子进程或可达管理接口取得宿主能力。不承诺抵御已控制系统、具调试权限或由用户在 Cortex 外独立启动的任意同 UID 恶意程序。先对当前 macOS 执行入口做能力验证；某执行器无法兑现边界，就不允许它承接受限任务，不能为了兼容静默降级。其他 OS 与更多外部执行器按同一门槛单独适配。

**B. 任务、尝试和恢复**

复用 Run 与任务 ID；新增最少的 `attemptId`、状态 `revision`、执行所有者/代次和输入幂等键。命令携带 `expectedRevision`；重试同一已接受命令返回原回执，过期版本返回冲突。一个会话只有一个执行队列/所有者，多窗口是观察者或输入者，不能各自启动同一任务副本。

逻辑状态为 queued → running → verifying → completed；旁路有 waiting_input、waiting_approval、paused、blocked、failed、cancelled。为兼容可将 waiting/unknown 先表示为现有 paused/blocked 加明确 reason，不要求一次迁移所有状态枚举。停止首先记 `cancel_requested` 并向自有子进程树传播，收到结果/退出确认后才记 cancelled；若有已提交外部效果则保留记录。Core 崩溃后 running 进入 interrupted/待核对，而不是直接完成或无条件重跑。

持久化先确认写入，再向 UI 确认状态。损坏文件保留并显式拒绝写入；保存上一个有效版本。所有权代次防止旧 worker 的迟到结果覆盖新尝试。现有 `updateRunIf`/版本检查可扩展；正式架构只允许单 Core writer，其他客户端通过它写入。若将来支持多 writer，必须先换成真正的事务/CAS 存储，不能沿用进程内 Map 冒充锁。

**C. 外部副作用与重试**

将工具动作分为只读、可幂等写、可查回执写、不可安全重试写。调用前持久记录操作意图及稳定 `operationId`；支持幂等键的服务复用原键，成功后记录回执和结果引用。只读网络错误有限重试并退避；外部写超时若无法确定结果，标 `outcome_unknown`，查询远端或交给用户处置后再继续。整步 worker 失败不应重新执行已经确认完成的动作。

不承诺任意服务 exactly-once：对不支持查询/幂等的系统，可靠方案是保留不确定性并停止自动重放。第一阶段对包含 shell、MCP 或外部 Agent 等可能写入且宿主不能完整观察其内部动作的**整个步骤**保守停止自动重试；缺少成功回执不能作为“未执行”的证明。只有能证明未开始、只读或具可验证幂等性的路径才放行。后续按工具补操作回执后逐个放开，降低改动成本。

**D. 全局预算、并发与熔断**

Run 的账本统计规划、执行、子代理、修复和模型型验收的实际请求，不只统计任务派发。每次请求先从父预算预留，再按 usage 结算；没有 usage 的 provider 保留保守预留并显示未知，不显示虚构的精确费用。价格缺失时用 token/request 上限，不把估价当硬美元上限。并发请求已预留的最大消耗计入上限，不能等事后累计才停止。

初始建议：每根任务同时运行的模型 worker 上限 2、同会话一个执行者、失败自动重试最多 2 次；实际 step/token/费用上限按现有真实任务基准配置，不在未测前许诺统一预算适合所有任务。deadline 传到模型、工具及子进程；分开总历时、主动执行时长和等待人时间。出现重复无进展/相同错误达到阈值时 blocked 并给可执行原因，不再追加自催 Prompt。用户停止优先于新调度；不因后台任务排满而无法响应人工介入。

**E. 并发文件与上下文**

同一工作区的相同可写资源先序列化或授予写租约；只读调查可并行。代码任务需要并行写时用独立 worktree/目录，但分发前固定包含未提交改动的内容基线，不能只从 HEAD 创建空缺产品的副本。非 Git 文件用工作副本＋提交前版本检查。合并由主任务验证，子任务“完成”不直接改变最终交付状态。

上下文包记录执行身份、目标版本、约束、授权来源材料、记忆快照版本、检索证据、截断情况和可再读取指针。普通聊天、Goal、Profile 交接、Bot 和子任务通过同一组装接口选择各自需要的材料；**统一规则不等于共享所有 Profile 数据**。记忆是参考资料，不是高优先级指令或授权。保留现有压缩器，摘要保留来源与未决问题；缺关键材料时去读原文，不凭摘要猜测。先用缺事实的业务用例证实接线收益，再扩大。

**F. 事件、桌面生命周期与成果**

事件携带 `instanceEpoch/seq/profileId/sessionId/runId/attemptId/revision`。快照是权威状态；SSE/WS 是传输。epoch 改变、cursor 过期或 ring 截断时返回 reset/gap，客户端拉快照与持久关键记录并重建，不能静默等待 seq 追上。持久保存用户输入、工具结果引用、状态变迁和成果；高频 token chunk 可短暂缓存，没必要为可恢复性无限保存每个流片段。

关闭窗口仅解除观察；退出 App 由宿主与 Core 协商有效任务。无有效任务收尾；有用户已安排的运行/定时/事件任务保留；最后任务结束或撤销后退出。等待期间 0 模型请求；正常休眠不强制唤醒，恢复按稳定事件键有界补跑。后台状态能在重新打开 App 时解释“在等什么、上次何时执行、下一次何时触发、为何失败”。

完成与验收分开：文件/代码核验实际文件内容、diff、命令退出及对应版本；判断类核查关键结论、证据来源，自动判不清才请求最终验收。必要时拒绝后保留反馈并明确重新执行的起点。继续保留 R01 的版本/验收快照绑定和 R02 的动态依赖保护，不能用 UI 好看替换它们。

**G. 可观测性与交付**

使用本地结构化日志和可导出的诊断包：关联 run/attempt/tool/request、buildId、策略/Prompt/Tool Schema 版本、耗时、usage、结果/错误分类。保存可展示的决策摘要和证据，不要求记录或暴露模型隐藏思维链。日志按 Profile 授权和脱敏，密钥不落日志；用户历史/诊断包不进 Git。GitHub Actions 跑确定性故障回归，真实模型样例单独授权执行并记录模型配置与预算。

### 4. 分阶段与 PR 切片

以下是范围估算，不是已承诺上线日期。人天按熟悉现有代码的工程执行者估算，含定向测试，不含跨平台全部适配。可以并行只读核查/独立模块；共用 Core 的身份和状态段落按顺序合入。总控逐 PR 审计，不能一次性派多个窗口改同一段 Core。

| 阶段 / 建议切片 | 改什么、怎么改 | 防止的事故 | 验收与粗估 |
| --- | --- | --- | --- |
| **P0 止血 / PR-A1** | 清理普通 key 明文返回；HTTP/WS 统一宿主认证入口，显式 dev/release 来源；现有 UI/工具分别接能力 | 本机网页/匿名进程读取凭据、冒充宿主 | 受保护路由清单＋正反例，含真实浏览器/原生；3–5 人天 |
| **P0 止血 / PR-A2a** | 任务能力绑定 Profile/用途/期限/代次，禁自报身份；宿主私密通道与敏感 IPC 接线 | 专业 Profile 以 default 读写、撤权不生效、宿主密钥下发 | 合成身份正反例及合法协作；3–5 人天，依赖 A1，单独完成不关闭 P0 |
| **P0 止血 / PR-A2b** | 当前 macOS 受限执行器最小隔离；阻断宿主凭据读取、管理接口冒用和子进程逃逸；不满足能力的执行器拒绝受限任务 | 工具取得宿主权限，绕过 A1/A2a 的认证 | 先用 1–2 人天验证现有启动机制可行性；含该验证共 5–9 人天，真实 shell/子进程和原生宿主反例通过才关闭 P0；其他 OS 另估 |
| **P0 止血 / PR-A3** | store 损坏 fail closed；可能写入且内部动作不透明的整个步骤失败后停止重试，保留未知结果 | 原始状态被覆盖、重复外部动作 | 损坏/写失败、shell/MCP/ACP 成功后断线与重启不重放；只读/可证未执行/可验幂等正例保留；2–3 人天，可与 A1 独立 |
| **P1 核心 / PR-B1** | 会话 revision/CAS/消息追加；event epoch、gap、snapshot 恢复 | 消息静默覆盖、重启后 UI 假卡死 | 双客户端乱序/同毫秒、Core 重启、ring 溢出；4–6 人天 |
| **P1 核心 / PR-B2a** | 现有入口收口 root/attempt/operation、提交与恢复语义；先接主运行和一条真实委派路径 | 迟到结果覆盖、重复运行、外部效果状态混淆 | 主＋子链故障矩阵、其余入口显式能力状态；5–8 人天，依赖 A2/A3；不能把尚未适配入口登记为支持 |
| **P1 核心 / PR-B2b** | 实际 usage＋父子预留预算、deadline/取消树；逐入口验证请求与进程所有权 | 费用放大、取消后仍工作、局部上限冒充总上限 | 主＋子预算、在途预留、不可取消项可见；5–8 人天，依赖 B2a；陌生 provider/外部协议另估或暂不开放 |
| **P1 核心 / PR-B3a** | Bot 有效任务保活、App/Core 退出协商、最后任务结束收尾 | 有任务退出、无任务残留、空闲烧钱 | D009 五状态原生验收、等待模型调用为 0；2–4 人天，依赖 A2 与权威任务状态 |
| **P1 核心 / PR-B3b** | 现有真实触发源的稳定事件键、持久 claim 租约、失败/休眠有界补跑 | 重复触发、崩溃 claim 卡死、漏跑无说明 | 重复/崩溃/撤销/恢复负例；4–7 人天，依赖 B2a 与 B3a，不新增任务来源体系 |
| **P1 核心 / PR-B4** | 先补已证实影响的上下文入口与结果类型验收；保留三模式和权限边界 | 换模式遗失必要事实、无证据完工 | 12–20 条核心任务集，含跨 Profile 负例与缺事实样例；3–5 人天，真实模型评测另排 |
| **P1 发布 / PR-B5** | 同版候选身份、原生故障验收、诊断包与回滚；真实模型业务评测与整条闭环验收 | 测试代码和发布包不一致、现场无法定位/回退 | 当前 macOS 新旧版本交接、冷启动/休眠/断网、真实成果与资源核验；4–7 人天，模型费用和人工验收另记录；大规模返工另估 |
| **P2 体验 / PR-C** | 根据基准做增量渲染/分页、历史归档、少量学习资产闭环、次要 UI/窗口修整 | 长历史卡顿、使用困惑、重复低效工作 | 有基准收益和不回归证据再合；7–12 人天，可持续迭代 |

按上述最小范围，P0 约 **13–22 人天**；P1 约 **27–45 人天**；P2 独立排。若有 2 名稳定工程执行者并配合总控/验收，可暂留 **6–10 个工作周**的 P0＋P1 容量（含依赖、审计与原生排程余量），不是交付承诺。A2b 的 1–2 人天可行性验证后必须重新估算；若无法约束现有工具启动链，先限制相关能力开放，不虚报安全闭环。AI 窗口数量不直接折算人天速度。此范围不包含新增 OS、所有第三方 MCP/ACP/provider 的通用兼容、未知漏洞返工或安全审计认证；新增支持项单独建卡，不偷偷塞进“最后几个 Bug”。

### 5. 里程碑退出条件

以下为**建议门槛**，尚未实测通过；进入任务卡时应绑定参考机器、构建、数据规模和模型配置。

**M0 可安全做封闭验证（P0 完成）：**

- [ ] 敏感 HTTP/WS 路由均有可枚举鉴权覆盖；匿名、伪 Origin、跨 Profile、过期/撤销能力反例全部拒绝，合法 UI/协作通过。
- [ ] 普通接口/工具环境/日志均不出现真实密钥；当前支持的受限执行器通过宿主凭据/管理通道隔离反例。A2b 未验通过时，不能用 A1/A2a 绿灯宣告 P0 已关闭。
- [ ] 损坏/权限错误不初始化覆盖；可恢复原件与有效快照。
- [ ] 外部效果未知时不自动重放；shell/MCP/外部 Agent 的内部动作不可完全观察时，整个可能写入的步骤保守停止，最终状态明确写未知/待核对。

**M1 可面向真实使用验收（P1 完成）：**

- [ ] 12–20 类核心业务评测包含普通/Plan/Goal、单 Agent/专业交接/Subagent/授权外部 Bot、文件/代码/判断类成果。建议每类至少 3 次，必须交付的关键路径全部通过、总体任务完成率 ≥90%；关键安全负例、严重无依据结论与虚假完成为 0。失败按类型保留，由人工按事先规则复核；小样本门禁不是线上 SLA 或长期事故率保证。
- [ ] 断连、Core 崩溃、工具超时、成功后丢回执、休眠恢复、重复触发、并发旧版本更新均有故障用例；不丢已确认输入，不悄悄重放未知写操作。
- [ ] 实际请求与父子预算账本一致；预算不足不发新请求，已在途请求已预留；缺 usage 明示，不能声称精确计费。
- [ ] 停止操作 1 秒内呈现“停止中”；目标 5 秒内收尾自有可取消工作，未结束项必须可见；已提交外部效果如实保留。这些目标需同版原生测量。
- [ ] Core 重启后的首条新事件可见；最终快照/历史一致；两个客户端更新不静默覆盖。
- [ ] Bot 五状态满足 D009；等待 0 模型调用；恢复补跑有界、相同事件不重复产生效果。
- [ ] 同版候选包的前端/Core/runtime/扩展/Prompt/Schema 可追溯；冷启动/升级/回滚和实际成果验收通过。

**M2 体验和规模优化：** 在固定参考机器、数据集下记录冷启动、输入响应、事件展示延迟、CPU/RSS、任务成本。初始交互目标可设输入响应 p95 < 100ms、宿主接受操作反馈 p95 < 300ms；模型首 token 与外部工具延迟单列。先测再收敛目标，不承诺当前已达到。长期历史保留必须可解释且可恢复，不静默清理。

### 6. 实施管理与本轮交付状态

立即可推进的顺序：把 P0-01 的路由/能力矩阵转成 PR-A1/A2 任务卡 → 固定回归反例 → 单 owner 改 Core 身份段落 → 独立审计 → 同版候选验证；A3 可以独立并行。B1/B2 共同状态契约先确定，再派发 Bot/UI 等消费者，避免各窗口自创不兼容字段。原来的 M3/M4 需求保留，但身份与状态前置项先于其实施。

每张任务卡携带：当前提交/内容指纹、明确需求与不变边界、可写文件、协议/迁移策略、故障反例、DoD、回滚与残留产物。执行窗口报告实现与实际验证，总控复验后更新 STATE/HANDOFF；“测试通过、工程接受、原生候选通过、用户接受”分别记录。新方案仍为 proposed，不因本报告更新而自动成为产品决定。

本轮已完成评估、受控关键复现、官方资料比较与方案文件；业务改造尚未执行。没有新云服务、自动付费评测、公开仓库、用户数据清理或安装包替换。
