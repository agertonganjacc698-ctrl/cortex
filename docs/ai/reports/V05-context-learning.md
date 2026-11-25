# V05 上下文与学习闭环：首轮隔离核验

2026-11-26（Asia/Shanghai）· V05 执行窗口 · [任务卡](../tasks/V05-context-learning.md)。本报告待总控审查，B02/B03/B07 均未完整验收；测试通过、实现完成、候选验收和用户接受不是同一状态。没有修改产品源码、Prompt、工具 Schema、权限、数据库或验收断言。

## 输入与执行边界

[OBSERVED] 共享仓库 `/Users/zy/Desktop/cortex`，分支 `codex/v01-v05-verification`；接手 HEAD 为 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。活动工作区已有总控及其他窗口文档改动，保留。所有产品源码事实来自 V01 归档独立副本 `$V05=/tmp/cortex-v05-gexb2grh/source`，不读取 R01 活动源码；它不含 R01 修复。归档 SHA-256 `8ce2b8c58880720580251c79eab983dd199bc313ff026d14fc874d8c182fc89a`，清单 `0c30b2d26525ff18bed24a98a04d8f779b842f9e6ca4efa788a6b9ca47f5c0a4`，各自 `shasum -a 256 -c -` 退出 0；`python3 /Users/zy/Desktop/cortex/.cache/v01-baseline-20261126/check-restored.py "$V05"` 退出 0，5,066 项、0 错误。初始恢复记录在工具输出，归档与清单仍可复核。

先读 `runtime/AGENTS.md` 和测试的临时目录、子进程及 hook；不运行默认上游全量套件。隔离 HOME、TMPDIR 和清空环境；独立根依赖以 `pnpm install --frozen-lockfile --ignore-scripts --store-dir /tmp/cortex-v05-gexb2grh/store` 安装，退出 0，日志 `/tmp/cortex-v05-gexb2grh/pnpm.log`。没有运行 runtime 准备或复用其他窗口依赖/旧 bundle。未调用真实模型、外部 Agent，未使用本机凭据或安装 App。

## B02：入口装配与压缩

下表为静态追踪；“未确认”不等于已证实漏资料。所有行的工具和系统规则还取决于 runtime 实际加载，未以源码路径冒充模型接收证据。

| 入口 | 生产、装配、作用域与执行器 | 未验或缺口 |
| --- | --- | --- |
| 普通对话、Profile Bot 私聊 | `cortex-core.mjs:14680` 的 `startCoreProcess` 初始化当前 Profile，`ensureMemorySnapshot` 按 Profile/session 冻结 `MEMORY.md`/`USER.md` 后以 `--append-system-prompt` 注入，环境限定 Profile、state、skills；`16520` 起装配身份、Bot role、当前用户内容、未投递的同会话 Subagent/Handoff，Goal 状态；启用时加入同 Profile project brief；`buildRagContext` 从该 Profile 的启用知识库 BM25 前 5 条、最多 6000 字符。附件另有限制，交给持续 engine session。 | 快照在同会话重启仍冻结，新会话才刷新；不是对后续每次记忆写入即时更新。真实接收、检索必要资料及跨身份反例未在运行时验证。 |
| Goal 规划/执行 | `schedulePlanGeneration` 和 `runExecutor` 各调用 `runTaskOnEngine`，指定持久 Run 的 Profile；`run-executor.mjs:223` 组合任务、已完成任务、反思和 `readRecentSessionContextForGoal`；任务 Profile 不匹配直接拒绝。工具授权与职责检查仍单独生效。 | [OBSERVED] 此两调用未传 `appendSystemPromptPath`，`runTaskOnEngine` 默认空值；也未调用普通聊天的 RAG/project brief 装配。环境包含 Profile memoryDir，不能据此推断模型自动读到记忆，也不能排除它自行调用工具读取；具体缺资料导致失败未复现。 |
| Profile 交接 | `executeProfileHandoff` 在目标职责准入后使用目标 Profile 的快照、目标工作区与 `buildHandoffWorkerPrompt`；后者包括目标、背景、受控 staged input 或参考路径、验收、限制、回答与 attempt。引擎禁止交接子上下文外调；结果按 mailbox/current attempt 回源会话。 | 没有验证所有授权资料在压缩后仍可用。V03 报告在同一提交的隔离 Core 合成引擎覆盖双侧授权、文件传递、旧 attempt 和回传；不等于真实模型效果，见 [V03](V03-coordination.md)。 |
| Subagent | `server/extensions/cortex-subagent.js:1510` 以独立 `--no-session` 子进程和子任务 prompt、角色、父 Profile 环境启动；剥离 capability token，禁止再次外调；memory extension 对子代理不注册。父会话从对应 Profile 的 subagent store 恢复未投递结果。 | 子进程参数没有追加父记忆快照，环境路径本身不证明注入；父任务必须携带所需材料，实际工具型端到端和授权材料完整性未验。 |
| Bot 群聊 | Core `8710–8890` 限制成员、轮次，提供群最近 16 条、每条 1500 字、总 5000 字，以及当前消息/角色；Profile Bot 以其 Profile 通过 `runProfileSessionPrompt` 的 stateless/no-tools 路径执行；外部 Bot 使用其专门受限适配器。 | 此路径未传记忆快照，也不经过普通聊天 RAG/brief；不能推断运行时以其他方式提供了这些资料。群身份授权及真实模型未独立复验。 |
| 定时执行 | `tickScheduledTasks` 以所属 Profile 加载任务，检查 Profile 目录身份，`runTaskOnEngine(task,{profile})`；结束前重新核对身份并更新任务。 | 该调用不传记忆快照或普通聊天 RAG/brief；能否凭任务文本和工具完成需受控具体任务。计划/恢复及效果未验。 |
| 独立外部 Bot 私聊 | `connectExternalBotChat` 使用 Bot storage Profile、绑定工作区、角色提示；非项目路径以最近 8 条各 500 字作为 fallback，项目路径经 capabilities delegate。 | 不推断其与 Profile 记忆共享；真实外部 Agent 禁止调用，未验其上下文消费。 |

[OBSERVED] `context-compaction-controller.mjs` 计算阈值并追踪压缩后重附，Core 在请求前、回合后调用；固定提交 runtime `cortex-compressor.ts:462` 的尾部选择向前补齐工具调用/结果配对，`838` 提供 session_search 原文恢复提示。静态代码与控制器单元测试不证明实际候选上的旧摘要不覆盖新状态、原文可恢复、模型预算在每入口生效。

受控命令（均在 `$V05`，`env -i PATH="$PATH" HOME=/tmp/cortex-v05-gexb2grh/home TMPDIR=/tmp/cortex-v05-gexb2grh/tmp`）：

- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-compaction-controller.mjs scripts/test-prompt-segments.mjs` 退出 0，12/12，日志 `/tmp/cortex-v05-gexb2grh/compaction-tests.log`。覆盖阈值与分段等单元行为，不是 runtime 压缩端到端。
- 任务卡的 `test-cortex-compressor.mjs` 依赖 runtime TypeScript 及其依赖，未运行；本目录尚未获 runtime 重构建放行。未用其他窗口产物替代。

## B03：授权边界

`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-memory-store.mjs scripts/test-memory-skill-evolution.mjs scripts/test-profile-isolation-boundary.mjs` 在上述隔离环境退出 1，日志 `/tmp/cortex-v05-gexb2grh/memory-tests.log`：6 项通过，`test-memory-store.mjs` 导入时缺 `typebox` 未执行；不是产品行为失败。通过项包括 Profile 工作区分片及边界规则、记忆整理及 Skill 生命周期单元，不证明所有跨身份召回安全。V03 同版受控测试补充了授权交接及旧 attempt 账本证据，仍非真实桌面验收。

合成材料：`node /tmp/cortex-v05-gexb2grh/synthetic.mjs` 退出 0，日志同目录 `synthetic.log`。在独立 A 记忆写入一条成功经验和一条失败教训；A 的 `store.snapshot()` 同时包含二者，B 的独立 store 快照不含二者；恢复先前备份后失败教训不再出现在新 A 快照。这只验证直接 store 快照/备份与两个目录隔离；没有执行 Core 的自动召回、跨身份注入攻击、已完成会话历史或后续任务，也未验证失败教训是否正确，不能证明 B03/B07 通过或学习效果。

## B07：五类资产和实际消费者

[OBSERVED] `background-review.mjs` 的回合反思按配置、冷却与触发条件运行；它以格式和扫描校验记忆操作并可应用，Skill 建议仅待处理；Core 有显式 `/learn` 草案提取与人工发布入口。`autoDream` 对已有记忆去重、日期处理、扫描并在修改前备份。没有在已查任务终态调用链中证明统一消费 Assignment/Report/Review、成本及成功/失败并进行效果评价；“没有发现”不是对整个仓库不存在功能的证明。

| 类型 | 已观察到的生成/检查/消费/回退 | 缺接线与未验 |
| --- | --- | --- |
| 记忆 | Profile memory tool、可配置后台 review 与 store；安全扫描、容量和去重；普通聊天新 session 快照消费，autoDream 备份/restore。 | 任务结束/终止到经过 outcome、权限、版本及效果校验的经验发布未证明；后台 review 能直接应用记忆，格式安全不是效果证明。其他入口自动注入见上表。 |
| Skill 草案 | `/learn` 模型响应抽取至 Profile curator；格式、长度与秘密/注入扫描，人工 publish/discard；同名发布归档旧版并可恢复；Profile skills 供 runtime 加载。`test-memory-skill-evolution` 测了发布和回滚。 | 没有证明按任务结果自动产生、对照测试有效性、来源/attempt 授权版本校验；实际后续任务使用和禁用效果未验。 |
| 工作流模板 | 现有 staged workflow 执行机制不等同学习出的模板。 | 未在已查学习入口发现从报告提炼、验证、发布和回退的生产到消费链；不据此断言所有模板能力不存在。 |
| 路由候选 | 已有职责准入与路由相关逻辑。 | 未找到从经验生成路由候选、效果验证和发布/撤销的学习链；不要求另建通用框架。 |
| Eval 用例 | 已有开发测试与 verifier；不能等同从经验生成的产品 Eval。 | 未找到经验候选转可执行用例、版本管理和反馈消费者的链路；实际效果比较未验。 |

成功/失败合成材料只是人工注入，未从真实任务的过程、验收或失败记录生产；没有后续相似任务有/无经验的实际交付、错误和用量对照，也没有消费后的停用/回退比较。故 B07 未通过，无法声称学习提升效果。没有证明失败输出可直接作为正确知识；也没有证明该风险已被所有生产入口防住。

## 断点分级、最小后续

- **P0：本轮未复现新增项。** V02 总控已登记的 P0-01 属于同基线 Goal 验收弱假完成；本报告未复验 R01，也不把 R01 新源码混入。
- **P1 候选，待复现而非已确认发布阻断：** Goal/定时/群聊上述确定的自动记忆、知识装配差异，只有当具体必要且授权的资料不可通过该入口实际取得并影响核心任务时才升级。最小复现：独立 Profile 放置任务必需的合成事实，以同一受控假引擎记录各入口收到的完整 prompt/可用工具，给出有资料/无资料的任务结果及越界反例；在确认缺口后，仅在对应 `runTaskOnEngine` 调用或 `runProfileSessionPrompt` 装配处复用现有按 Profile 快照/授权资料函数，按身份及会话约束复验，不先统一重写 Prompt。
- **PR6B 待定切片：** 首先选一条既有记忆或 Skill 消费路径，将当前 attempt 的完成或失败报告和验收映射为待审候选，隔离权限及来源，验证后再发布；在相似合成任务测有/无候选、错误、用量及回退。仅按证据补所缺链路；其他三类先核对具体消费者与需求，不因缺通用框架而立项重建。是否属 P1 需总控依产品核心范围及复现决策。
- **Backlog：** 细粒度 Prompt 排序、缓存策略优化；本轮不作为核心断点。

## 交接与剩余工作

下一步由总控审查并明确 runtime 构建排程。获放行后仅在本快照按 V01 准备 runtime，复跑任务卡原两组（含 compressor、memory-store），保存退出码及日志；随后以受控假引擎验证各入口资料、交接未授权反例和真实消费者，补成功/失败后续任务与回退对照。还须同版原生候选、授权真实模型与用户接受；当前均未执行。不能以静态或合成数据取代。

无本任务遗留服务或进程；保留 `/tmp/cortex-v05-gexb2grh/`（独立源码、根依赖、隔离 HOME/TMP、合成数据、脚本和日志），供审计，可在审计后由总控决定清理。活动仓库本窗口仅新增本报告并追加任务卡执行记录，未提交；回退仅移除本报告和本任务卡追加段，不覆盖他人改动。没有替换安装 App、停止用户服务或清理既有数据。

## 总控放行后的 runtime 与入口补验（2026-11-26）

本节更新并替代上文 runtime 未准备、两组原命令未完整运行及 Goal 自动装配仅静态的状态；其余未验项和 B02/B03/B07 未签收不变。总控在 V03 runtime 准备结束后明确放行本目录。仍以 V01 `f6a838a` 解包源码为输入，不读取 R01 活动源码。重新读本快照 `scripts/ci/prepare-runtime.mjs`：检查干净输入和锁/patch 哈希，下载并校验 catalog，在本快照应用桌面兼容补丁，运行 `npm ci --ignore-scripts` 与 `npm run build:offline`；只写本目录及指定 npm cache。实际命令在 `$V05`：

```sh
env -i PATH="$PATH" HOME=/tmp/cortex-v05-gexb2grh/home TMPDIR=/tmp/cortex-v05-gexb2grh/tmp npm_config_cache=/tmp/cortex-v05-gexb2grh/npm-cache CI=true node scripts/ci/prepare-runtime.mjs
```

退出 0，完整日志 `/tmp/cortex-v05-gexb2grh/runtime-prepare.log`、退出码 `runtime-prepare.exit`；catalog 44 项，bundle 84 项，`runtime/packages/coding-agent/dist/bundle/rpc-entry.js` SHA-256 `4ceec832e39bfa6aa955d2f16002cb600d273d55c851438e1e88f1edec0ac762`。构建警告为 npm 不认识项目 `min-release-age-exclude` 配置；脚本继续成功。这是定向测试 runtime，非桌面候选。

同一隔离 HOME/TMP 和 `env -i PATH="$PATH"` 下，从 `$V05` 执行任务卡两条原命令：

1. `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-memory-store.mjs scripts/test-memory-skill-evolution.mjs scripts/test-profile-isolation-boundary.mjs`：退出 0，35/35，`/tmp/cortex-v05-gexb2grh/memory-retest.log`、`memory-retest.exit`。补齐此前 `typebox` 导入缺失；包括 store、快照、扫描、版本恢复与 Profile 边界单元。合成数据不证明所有真实召回路径隔离。
2. `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-cortex-compressor.mjs scripts/test-compaction-controller.mjs scripts/test-prompt-segments.mjs`：退出 0，26/26，`/tmp/cortex-v05-gexb2grh/compressor-retest.log`、`compressor-retest.exit`。包含受控 runtime AgentSession 的压缩路由、工具结果修剪不改持久历史、摘要期间会话叶变化拒绝过时提交、工具配对与回退。测试使用 faux/injected 压缩条件；不等于真实模型、原生候选或所有入口预算均已验。

### 同 Profile 实际入口对照

[OBSERVED，受控执行] `env -i PATH="$PATH" HOME=/tmp/cortex-v05-gexb2grh/home TMPDIR=/tmp/cortex-v05-gexb2grh/tmp node /tmp/cortex-v05-gexb2grh/entry-probe.mjs` 退出 0；日志 `entry-probe-retest.log`、退出码 `entry-probe-retest.exit`，测试脚本同目录，隔离 fixture `/tmp/cortex-v05-gexb2grh/entry-fixture-kKpuMc/`，真实 Core 的假引擎输入记录 `trace.jsonl`、Core 输出 `core.log`。脚本使用本机临时 loopback 端口、合成 Profile/模型配置及纯合成标记，假引擎只记录命令参数、追加系统文件内容及接收 prompt，返回固定文本/计划，不调用模型。结束时关闭 socket 和 Core 子进程。

- alpha 与 beta 分别写独有合成记忆；普通聊天走真实 Core WS，alpha 假引擎收到 `--append-system-prompt` 的 alpha 标记且没有 beta 标记；beta 收到 beta 标记且没有 alpha 标记。
- alpha Goal 走真实 Core 的 `/api/runs` 创建、计划和批准执行，假引擎记录规划与任务 prompt 和追加系统材料，两者均没有 alpha 标记。该事实没有放在任务文本中，故不能解释为用户主动交接；追踪也未发现 beta 标记。此前静态发现的自动装配差异在此受控路径得到证实。
- 此实验不运行真实 runtime 模型，也没有让假引擎调用可用的 memory 工具或执行必须依赖该事实的工作；因此不能断言 Goal 无法通过其他授权方式取得事实，也没有复现核心任务失败或泄漏。P1 仍为待判定候选，而非已确认 P1。最小后续是构造确须该事实的授权任务，并检查现有工具实际可否获取及结果，必要时仅修对应 Goal 装配并复验。

构建与实验完成后进程检查未发现本任务 Core、假引擎或 runtime 准备进程；隔离源码、构建产物、测试数据及日志保留。未替换安装 App、访问真实凭据、付费模型或外部 Agent。仍由总控审查；合成成功/失败经验的后续任务效果对照、真实模型、同版桌面及用户接受均未完成。
