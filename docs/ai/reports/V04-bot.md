# V04 Bot 任务与条件后台核验

2026-11-26（Asia/Shanghai）· V04 执行窗口 · [任务卡](../tasks/V04-bot.md) · 交总控审计；**B06、B11 均未验收**。首轮仅核验，未改产品代码、权限、数据库、Prompt、Schema 或断言；未调用模型或外部 Agent。

## 输入与现场

[OBSERVED] `/Users/zy/Desktop/cortex` 分支 `codex/v01-v05-verification`，HEAD 与固定输入均为 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。开始时 AGENTS、公共文档、V01–V05 卡已有未提交改动，V01 清单/报告未跟踪；其中 V04 卡已有总控派工修改，保留并仅追加执行记录。本窗口只新增本报告和追加卡记录。未切分支、提交或推送。

按 V01 恢复命令验证归档 SHA-256 `8ce2b8c58880720580251c79eab983dd199bc313ff026d14fc874d8c182fc89a` 和清单 `0c30b2d26525ff18bed24a98a04d8f779b842f9e6ca4efa788a6b9ca47f5c0a4`，各退出 0；解包并运行 `python3 .cache/v01-baseline-20261126/check-restored.py /tmp/cortex-v04.InYjQ22M/source`，退出 0，expected=actual=5066，errors=0。独立目录 `/tmp/cortex-v04.InYjQ22M`，合成 HOME `home/`，TMPDIR 为该目录；不使用共享 restored、旧 bundle 或安装 App。

## B06：身份、授权与结果归属

| 入口 | 静态事实与限制 |
| --- | --- |
| Profile Bot | `server/bots.mjs` registry `bots.json` 保存 source 与 storage；Profile source 的 storage 强制为 source Profile，可多个 Bot 指向同一 Profile。私聊通过 canonical session，Profile 引擎路径受其职责/外调边界约束。 |
| 独立外部 Bot | source 是 agentId，创建时必须指定 owner/storage Profile 并检查连接可用；私聊在该 storage Profile 的会话记录，`connectExternalBotChat` 重新读取 Bot 可用状态及工作区，使用仅服务端能赋值的 `TRUSTED_EXTERNAL_BOT_SCOPE`，经现有外部连接调用；WS close abort。 |
| 群任务 | `bot-room-capabilities.mjs` 的 `checkAssignment` 验群成员、Bot ready、项目及可用连接；外部 Bot 使用 owner 的可用连接中与 source agentId 一致者并以 trusted scope 执行；Profile Bot 走所属 Profile 的权限与临时 capability lease，命名 Profile 外调由 `profile-capabilities.mjs` 禁止。lease 在 finally 撤销。任务和事件写群 owner 的 `bot-room-tasks/<room>.json` 与群记录；执行 Profile 与存储 owner 不必相同。 |
| 群讨论 | `cortex-core.mjs` send 写 owner 群消息，按成员选择执行，基于稳定 eventId 的消息 ID/幂等键避免重复回合。普通用户消息不强制走事件准入；`source=event` 或 `enforceAdmission=true` 才走。 |

[OBSERVED] `test-bots.mjs` 的 registry、隔离、群消息去重等及 admission 测试共 35 项通过（完整命令及失败见下）。这是模块测试，非真实外部 Agent 或候选 UI；授权撤销后实际执行、私聊/群聊完整结果回正确会话尚未通过本轮端到端验证。V03 的主 Agent 和交接/派生边界仍需其独立证据。

## B11：状态源与真实接线

| 状态/入口 | 创建、拥有与状态 | 触发/退出相关事实 |
| --- | --- | --- |
| 手动群任务 | `RoomTasksPanel` → `/api/workbench/bot-rooms/:id/tasks` → `createRoomTaskManager`；owner 的 JSON 保存 pending、running、review、completed、returned、failed、cancelled；start 时检查授权并生成 attempt，执行异步，与页面轮询分离；cancel abort，review 才 completed。 | 页面卸载只停止轮询；解散群会 `cancelRoom`。Core 的 `coreBusyReasons` 包含 `roomTasks.hasRunning()`，但只表示当前运行，不含 pending/review。进程中断后下一次 list 把失联 running 标 failed 并保留原因，不自动恢复进度。 |
| Profile 定时任务 | `/api/tasks` 将 enabled、nextRun 和运行结果保存在 Profile `tasks.json`；可更新启停、删除、手动 run；`tickScheduledTasks` 每 30 秒遍历 Profile，有到期任务才 `runTaskOnEngine`；任务 running 全局串行，运行后记录结果并计算下次。 | 这是 Profile 调度任务，未查到其与 Bot registry/补跑队列的关联。重启 `recoverInterruptedTasks` 将 running 标 interrupted；等待期不进入 `runTaskOnEngine` 是静态事实，未实测模型调用数或资源。 |
| 事件群消息 | send 仅标记 event 或显式 enforce 才调用准入；持久审计文件 `bots/admission-audit.json`，去重 Map 是单次 store 实例内存。群消息自身另有 eventId 去重。 | 没找到持久事件订阅、已配置事件任务状态源或重启驱动；不能据此认定已安排事件任务完成。 |
| 补跑 | `bots/catchup-queue.json` 保存 queued/running、completedKeys；`/api/bots/catchup/scan` 的 jobs 来自请求 body，claim 和 complete 也是单独 HTTP API。 | 全仓检索生产源码仅发现这些路由调用，未发现 scheduler、启动或页面调用 scan/claim/execute/complete 的链路。模块可限默认最近一个时槽、丢超期、按键去重，不等于已接自动执行。 |
| 私聊及普通群回合 | 交互由 WS/请求发起，不是持久安排。Profile 私聊 WS close 会 abort 未完成回合、记录 stopped 并 retireEngine；外部 Bot WS close abort；群回合在内存 activeRoomTurns。 | 页面/WS 与 App 退出不可混同；没有把普通聊天存活算成任务存活。 |

[OBSERVED] Tauri `src-tauri/src/lib.rs` 通过 `start_cortex_core` 启动 manager，未发现 exit/close 的任务状态协商。`desktop-core-manager.mjs:spawnCore` detached + unref；Core `orphanWatch` 仅当启动时 `process.ppid > 1` 才建立，之后需 ppid=1 且 `coreBusyReasons()` 为空才经 SIGUSR2 退休。该 busy 清单检查正在执行的 task、room task 等，不检查 enabled 的等待中定时任务或事件安排；也不能用 detached 证明实际任务继续。manager 的亲缘关系可能使 Core 初始化时已被重父，静态代码不能确认实际 OS 时序。五种真实 App 状态与休眠均未运行。

## 断点与最小修复范围

1. **P1 候选：等待任务未纳入条件后台；原生复现待核。** 静态触发：存在 enabled、未来到期的 Profile 调度记录，Core 变为孤儿且没有当前 busy 项；`coreBusyReasons` 不读该任务，`orphanWatch` 可请求退休，后续 tick 无进程执行。相反若 Core 启动时 ppid 已为 1，watch 根本不建立，空闲收尾也无此机制。影响 D009 的等待任务保留/无任务收尾；该缺接线已见代码，实际 App 退出和时序仍未验。最小范围：`cortex-core.mjs` 的生命周期/有效任务判定及 `desktop-core-manager.mjs`、`src-tauri/src/lib.rs` 必要的壳生命周期接线，沿现有状态源判定有效安排与末任务收尾；不要新建平台。复验五状态、窗口关闭与 App 退出分别测，核对任务状态、执行及进程退出，不靠存活推断。
2. **P1：Bot 补跑未连自动执行且中断 claim 不恢复。** 静态调用搜索：`rg -n 'createCatchup|scanMissed|claimNextCatchup|completeCatchup|evaluateBotAdmission|admissionStore' server scripts src --glob '!scripts/test*'`，退出 0，仅路由调用；scan jobs 由 body 提供，未找到生产驱动、权限重查或执行回写。受控复现见 `logs/probe.log`：创建间隔作业、scan→claim→重建 store 后再 claim 返回 null，running=1；失败 complete 删除队列项并将 key 记 completed，同一时槽不重入。实际影响为现有 API 消费者中断后该项卡住或失败原因不再保存在队列；因生产执行链未接，不能称真实自动任务已损失。最小范围 `bot-admission-guard.mjs` 恢复/失败记录，以及 `cortex-core.mjs` 在现有已授权 Bot 任务源和启动/触发处接 scan→claim→执行→complete，执行前复查授权；限制补跑和幂等，不能凭空创建任务。复验正常、重复、超期、失败、claim 后重启及撤销授权。
3. **P1：事件准入跨请求去重失效；稳定 eventId 另有保护。** `cortex-core.mjs:8724` 每次 send 新建 `createBotAdmissionStore`，`bot-admission-guard.mjs:264` 每次新建 Map。`admission-probe.mjs` 对同一 stateDir、同一指纹在 1ms 间以两个 store 评估，结果 accept/accept，退出 0；真实事件执行未运行。若调用方稳定传相同 eventId，`send` 的消息幂等会挡重复；未传时随机 UUID，或上游重投不同 ID，同一内容可再次触发。最小范围为准入 store 的跨请求持久/有界去重与入口绑定可信事件标识，保持现有 room eventId 保护，复验同 ID、重启重投及独立事件不误拦。

**Backlog：** `evaluateMissedRuns` 先逐个构造所有遗漏时槽再 slice，长间隔或极小 interval 的大 missedCount 可能产生大量计算；属于当前未接自动驱动的理论资源风险，尚无产品路径复现。群任务进程中断恢复为 failed、需人工重新执行是否满足各类任务语义，待与原生证据一起评估，不视为已证明的自动恢复。

## 实际运行与限制

均从独立 source 运行，环境 `env -i PATH="$PATH" HOME=/tmp/cortex-v04.InYjQ22M/home TMPDIR=/tmp/cortex-v04.InYjQ22M`，未透传真实凭据。先读脚本：前两类测试用临时 fixture；direct 启动隔离端口与 fake engine；upgrade 使用临时 HOME、动态端口、模拟 Core，cleanup 仅针对其 fixture PID。最初未安装；总控随后放行隔离根依赖安装，runtime 构建仍未执行。

- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-bots.mjs scripts/test-bots-tasks.mjs scripts/test-bot-admission-security-review.mjs`：退出 1，35 通过、1 文件未启动；`typescript` 缺失导致 `test-bots-tasks.mjs` import 失败。日志 `logs/bots-tests.log`。不能把 35 项当成整个命令通过。
- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-bot-direct-chat.mjs`：退出 1，0/1，Core 启动缺 `ws`；`logs/direct.log`，未运行到真实回合断言。
- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-desktop-core-upgrade.mjs`：退出 1，1 通过、8 失败，候选 Core 返回 blocked 而非 ready；隔离树缺依赖，不能据此判产品升级回归，`logs/upgrade.log`。该测试即使通过也不证明 Bot 退出策略。
- `node /tmp/cortex-v04.InYjQ22M/probe.mjs`：最终退出 0，`logs/probe.log`；首轮因 macOS `/tmp` 与 `/private/tmp` realpath 不同导致项目校验失败，退出 1，保留 `logs/probe-first.log`，修正 fixture 为 realpath 后重跑。模块模拟，不是进程重启或桌面验收。
- `node /tmp/cortex-v04.InYjQ22M/admission-probe.mjs`：退出 0，`logs/admission-probe.log`。两份 store 模拟路由逐请求构造；没有网络或模型。

[UNKNOWN] 真正 App 退出、窗口关闭差别、休眠恢复、候选包、真实模型、授权撤销、等待期间模型调用次数及 CPU/内存均未验。缺同版原生构建；资源排程尚未放行 runtime 重构建。日志中失败不归因于产品，后续定位并修复私聊旧会话恢复后以同标准重测；再以同版候选执行 B06/B11 正常、失败、恢复及五状态原生场景。

## 遗留与交接

本窗口测试进程已结束；`ps -axo pid,ppid,command | rg 'cortex-v04.InYjQ22M|cortex-upgrade-'` 只显示检查命令自身，无本任务服务或端口。临时目录保留源码、合成 HOME、fixture、脚本及日志供审计，可在总控确认证据不再需要后仅清理本目录；未清理其他缓存、用户聊天或构建。未操作已安装 App，未更改系统自启。下一步总控独立复核 P1 调用链与受控失败，按排程放行依赖后重测；产品修复需另派最小切片并在同标准复验。回退本任务仅删除本报告及任务卡的本次追加段，不覆盖原有修改。测试通过、实现完成、候选验收、用户接受分别为：部分模块通过／未实施／未验／未接受。

## 放行根依赖后的复验（2026-11-26）

[OBSERVED] 总控放行后，在独立 source 执行 `env -i PATH="$PATH" HOME=/tmp/cortex-v04.InYjQ22M/home TMPDIR=/tmp/cortex-v04.InYjQ22M CI=true pnpm install --frozen-lockfile --ignore-scripts`，退出 0；日志 `logs/pnpm-install.log`。只安装根依赖，未重建 runtime。随后使用上节同一隔离环境、原始三条测试命令复跑：

- `logs/bots-retest.log`：退出 0，47/47 通过，包含原先因 typescript 缺失未运行的群任务测试。
- `logs/upgrade-retest.log`：退出 0，9/9 通过；仍只证明测试中的升级行为，不证明条件后台。
- `logs/direct-retest.log`：退出 1，私聊测试在 `scripts/test-bot-direct-chat.mjs:223` 失败，预期 `reply research context 1 model chosen`，实际 `context 0`。此后断言在原测试中未运行。此前缺 ws 的失败日志保留。

**P1 候选：旧 Profile Bot 私聊引擎上下文未按旧键恢复。** 原测试在 Profile sessionDir 写入旧引擎记录，并在 `session-map.json` 以 `bot-research::<旧 scratch>::standalone` 关联；真实 Core + 假引擎返回 context 0。`cortex-core.mjs:findResumeSessionPath` 只查当前 exact 和当前 workspace 的 stable key；`setWorkspaceFrom` 对命名 Profile 使用真实 Profile workspace，旧 scratch 键不命中。以原快照中测试样例复现，实际用户旧数据分布及真实模型未验。为辨别假引擎问题，独立诊断副本 `source/scripts/test-v04-diagnostic-direct.mjs` 仅将夹具中旧键的 workspace 改成当前 Profile workspace 的 realpath，未改断言；第一次未处理 macOS realpath 仍失败（`logs/direct-diagnostic.log`），处理后 1/1 通过（`logs/direct-diagnostic2.log`）。这证明当前键能恢复并通过后续夹具断言，不证明旧键恢复或原测试通过。最小复查/修复范围是 `findResumeSessionPath` 的旧 Bot session-map 迁移或安全回退，限制 Bot 身份、Profile sessionDir 与工作区授权，防止跨 Bot 或跨 Profile 串话；复验原测试、多个 Bot 同 Profile、重启、绑定工作区及越界拒绝。该发现与 V05 上下文核验相关，由总控决定归属。

复验后进程检查仅显示查询命令自身；无遗留本任务服务。依赖与诊断副本保存在隔离目录供审计，未写共享源码。

## 旧 Bot 会话键的历史补证（2026-11-26）

本节修正上文“P1 候选”的证据分级：**原测试失败和合成 scratch 键未命中已复现，但尚不能确认真实历史版本曾写出该键，也不能据此认定真实用户上下文丢失或要求立即迁移。** 这是待来源证明的兼容性测试假设；不删除原测试或降低断言。只读 Git、对应历史报告和固定快照源码，未访问真实用户会话。

- `git log --all --oneline --follow -- scripts/test-bot-direct-chat.mjs`、`git log --all --oneline -S 'stableSessionMapKey' -- server/cortex-core.mjs`、`git log --all --oneline -S 'oldScratch' -- scripts/test-bot-direct-chat.mjs`：均退出 0，首个可见提交均为 `a8c8db7`。`git log --all --oneline --graph` 和 `git reflog --all` 显示其前序是 `21ce966`，之后命名提交 `8e033d8` 和固定合并 `f6a838a`；`a8c8db7` 是一次性捕获大量既有未提交源码，并非这些特性最初开发的逐步历史。搜索范围是此仓库可见 refs/reflog，不证明不存在其他未保存版本。
- [OBSERVED] `git show 21ce966:server/cortex-core.mjs` 第 1621–1638、1857–1862 行：无 workspacePath 时用 `WORKSPACE_DIR`；写入的是 `sessionId::windowId::workspace`，无 stable alias 或 Profile stateDir。`git ls-tree -r --name-only 21ce966` 未找到 Bot 页面/后端，故不能把该版本的通用会话键当作 Bot scratch stable key 的写入证据。
- [OBSERVED] `git show a8c8db7:docs/AGENT-REFORM-EXECUTION.md` 第 235、257 行记载曾有旧 Bot UI：切全局 Profile 和 `bot-<id>` 会话。此为开发记录，不含当时服务端源码、工作区路径或 stable alias 写入证据。
- [OBSERVED] `git show a8c8db7:server/cortex-core.mjs` 第 14573–14624、15163–15170、16024–16043、16179–16183 行：普通/旧 UI 和 directChat 的 `get_state` 成功后均同时写窗口精确键及 `${sessionId}::${currentWorkspaceDir}::${projectId||'standalone'}` stable alias；directChat 仅查当前工作区精确键、stable alias，并检查 engine session realpath 在所属 Profile sessionDir。无显式工作区时命名 Profile 的 `setWorkspaceFrom` 选 `resolveProfileWorkspaceDir`（该函数 1556–1598 行返回配置工作区或 Profile home/workspace realpath），不是 `interactiveScratchDir`；default 的 work 对话才走该 scratch。directChat 入口将请求 Profile 重绑定到 Bot 的 source Profile。
- [OBSERVED] 同一 `a8c8db7:scripts/test-bot-direct-chat.mjs` 第 211–223 行却手写 `bot-research::<fixture>/.cortex/work/bot-research::standalone` 指向命名 Profile sessionDir 中的假旧文件。`f6a838a` 维持同一核心逻辑；重跑失败与诊断见上一节。源码注释说明预期旧 UI 的 stable alias 供 directChat 升级时恢复，但无法证明此前真实写入的工作区是这个 scratch。`docs/ai/reports/T001-gemini.md` 中 work=scratch 的概述没有区分命名 Profile 的当前分支，不能单独证明旧行为。

**精确兼容范围与后续：** 已有设计/代码支持旧 UI 曾在**同一 Profile、同一 session ID、同一工作区和 standalone project**写出的 stable alias 被 canonical directChat 使用；现有 sessionDir realpath 限制必须保留。不能从永久聊天目标推导跨工作区自动恢复，也没有证据可将任意 scratch 路径视为真实迁移来源。建议先以实际写入路径构造隔离的生产者→消费者回归：用旧 UI 等价的普通会话生产真实 exact/stable 键，再用同 Profile、同 workspace 的 directChat 恢复，并测试不同 Bot、不同 Profile、不同 workspace 和 sessionDir 外路径不能误用。保留 scratch 样例标为待验证历史兼容场景，不直接替换它来通过 CI。若找到可追溯的旧版源码/发布包能证明命名 Profile 曾写该确切 scratch alias，再单独评审仅针对该已证实来源的限定迁移与隔离反例；否则不得实现宽泛跨工作区搜索，也不应称已修复真实历史丢失。若总控确认该假设从未是兼容要求，应经审查把旧样例调整为由真实生产者生成的键并保留同等安全/连续性断言，而不是简单改预期。

本次只读补证命令均退出 0；未运行构建、测试进程或外部 Agent，无新进程、端口或临时产物。未修改产品代码；报告及任务卡以追加方式记录，现有其他窗口的工作区改动未触碰。
