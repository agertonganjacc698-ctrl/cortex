# V03 协作与共同任务契约：首轮隔离核验

2026-11-26（Asia/Shanghai）· V03 窗口 · [任务卡](../tasks/V03-coordination.md)。本报告待总控审查；测试通过不等于实现完成、候选验收或用户接受。首轮未改产品源码、Prompt、权限、数据库、Schema 或验收断言。

## 输入和环境

[OBSERVED] `/Users/zy/Desktop/cortex`，`codex/v01-v05-verification`，HEAD 与固定产品输入均为 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。接手时 AGENTS、START、PROJECT、STATE、HANDOFF、规划与任务卡均已有未提交修改；保留。归档及清单 SHA-256 分别为 `8ce2b8c58880720580251c79eab983dd199bc313ff026d14fc874d8c182fc89a`、`0c30b2d26525ff18bed24a98a04d8f779b842f9e6ca4efa788a6b9ca47f5c0a4`，均校验通过；独立解包和 `check-restored.py` 退出 0，5066 项、0 错误。目录记为 `$V03=/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-v03-work.wepebMFW`，产品输入在 `$V03/source`；日志、脚本与隔离 HOME/TMP 在其父目录。误将本任务卡开始记录也追加进独立快照的文档副本，不涉及产品源码；快照初始校验发生在此操作之前。

测试在 `$V03/source` 执行，使用 `env -i PATH="$PATH" HOME="$PWD/../home" USERPROFILE="$PWD/../home" TMPDIR="$PWD/../tmp"` 清除继承环境。先检查脚本：涉及 Core 的测试使用临时 HOME、loopback 临时端口及受控引擎；部分会清理自己创建的临时目录，未调用真实模型。未安装依赖、重构建 runtime、触及用户 HOME 或服务。独立快照不包含 `ws` 与 `typebox`，不能以旧缓存充当本版依赖。

## 新断点：P1，动态依赖导致汇总提前

[OBSERVED，受控执行] `$V03/v03-dynamic-repro.mjs` 使用真实 Run store/executor 和合成 `runTask`：初始高优先级步骤“发现缺项”，下游高优先级“最终汇总”依赖它；前者返回必要的新任务“必要补证”，同为高优先级。`node --test ../v03-dynamic-repro.mjs` 退出 0（两项断言通过），`$V03/logs/dynamic.log` 记录顺序 `发现缺项 → 最终汇总 → 必要补证 → 修复验收失败项`，汇总内容 `STALE`，最后 `blocked`。这实际复现了原汇总遗漏必要结果；本例文件验收发现错误并阻止完成，未证明任何此类任务必然假完成。发现任务时 `server/run-executor.mjs` 的 `extractDiscoveredTasks` 将新任务依赖设为发现步骤；追加逻辑只拼接数组，`findNextTask` 按已有依赖/优先级选择，未为原下游补依赖。影响 B10：可能提前使用不完整结果、留下过时产物。

最小修复范围建议仅限 Run 动态任务追加及其依赖关系（`server/run-executor.mjs`，必要时计划规范化处）；需定义发现项与哪些下游存在真实必要依赖，避免盲目改变全部并行关系。复验以上具体场景应为发现 → 补证 → 汇总，汇总产物含补证，再按原标准验收；并回归无关并行与取消/恢复。该发现尚未修复，分类建议由总控审查。

## B03/B04/B10/B13：逐项证据与缺口

- **B03 Profile 隔离**：`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-staged-workflow.mjs scripts/test-room-staged-workflows.mjs scripts/test-goal-system.mjs scripts/test-pr3c-handoff-task-trace.mjs scripts/test-handoff-supervision.mjs scripts/test-profile-isolation-boundary.mjs` 在上述隔离环境退出 0，57/57；`$V03/logs/isolated.log`。包括目录作用域、授权撤销、交接账本双方授权和旧 attempt。属于合成数据、模拟节点；真实 Profile 工具执行和原生 UI 未验，B03 不能签收。
- **B04 A→B→A**：同批账本及只读追踪测试通过；`$V03/v03-obligation-unit.mjs` 从现有 `test-delegation-constraint.mjs` 原样提取单元测试并指向本快照，`node --test ../v03-obligation-unit.mjs` 退出 0，1/1（`logs/obligation.log`）：拒绝无授权目标、排队凭据、旧 Run、旧 attempt、B 失败；有效当前交接允许义务门禁，取消后复核不允许。这里测试对象是义务函数，不能代替 Core 对可信来源的完整验证。静态上 `delegateProfileFromWorkbench` 从当前 Goal scope 验证唯一运行中 Run、Profile、会话，内部传 `sourceRun` 写服务端 `runProvenance`；`handoffHasCurrentRunEvidence` 核对证明与当前 attempt/execution；完成前重读 mailbox。正常带工具 A→B→A、伪造父来源与接收方冒认的完整宿主路径由于 `ws` 缺失未运行；不能以旧 PR3C2 报告替代。人工批准、回到原会话及工作区产物未在本轮证明。
- **B10 临时协作与失败**：57 项中 Staged 两个独立 worker、审核和阶段屏障、授权撤销、失败与有界重试、取消和晚到结果受控测试通过；Staged 顶部明确其节点无工具、shell、MCP 或文件写入，不能等同带工具 Profile 交接。Run 失败专属复现同样在 `dynamic.log`：必要子任务返回错误，结果 `blocked/task_failed`、汇总未执行、最终 verifier 调用次数 0；这只覆盖子任务返回 error 的一种失败，不等于所有交接失败路径。动态依赖 P1 如上；主 Agent 实际两 Profile 异步调度与汇总未验证。普通交接 `delegate_profile` 在 Core 中 `wait: true` 同步等待，不能从宿主其他异步接口或 Staged 并行推断该入口异步能力。
- **B13 共同契约**：Run 的 `run-store` 保存 plan/task、attempt 与 checkpoint，`run-executor` 执行、验收并处理暂停恢复；Handoff 的 mailbox 保存来源、attempt、execution、报告、review 与回传；Subagent extension/store 维护独立子任务及其结果，完整运行未验；Staged/Room 自有状态记录、审核屏障与取消，受控测试通过，节点无工具；Kanban 及定时入口另有各自状态/调度，尚未完成端到端对应与恢复核查；`unified-task-view.mjs` 是读取聚合而非执行器。普通回合与主 Agent 自执行由 V02 主责，本轮未证明。表内映射不表示各入口都具备 Run 的验收与恢复能力，不新增 Ticket 数据库。

## 实际命令与未完成项

1. 初次任务卡第一组命令完整运行结束退出 1，`$V03/logs/group-1.log`：11 通过、3 失败、1 取消。`test-goal-run-duty-delegation` 导入缺 `ws`；Core HTTP 场景未启动，含 human authorization 超时、两个 HTTP 测试失败。测试输出不足以把这些失败都归因为同一依赖，须依赖准备后复跑并检查 Core stderr；不能当产品失败或通过。第二组已启动后为避免等待缺依赖的 Core 在测试超时前按 Ctrl-C 中止；`logs/group-2.log` 不完整，不能计组结果，其中 dual-profile 导入缺 `ws`。没有运行原任务卡第三、四组完整组合；第四组中三个文件已包含在 57 项命令。单独 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-subagent-policy.mjs` 退出 1（`logs/subagent.log`）：缺 `typebox`，无行为结论。
2. 剩余：总控放行后在**本独立目录**准备锁定依赖和 runtime，先审准备脚本，再复跑四组及可信来源、正常授权交接、受限外调、真实独立 Subagent 和执行中撤销；记录每条状态、日志和退出码。真实模型、桌面同版候选、用户接受均未执行。主 Agent 合法外调与命名 Profile/交接接收 default 禁止外调目前仅静态核查，未宣称通过。Kanban/定时共同契约与正常/失败/恢复仍需验证。
3. 未发现其他经复现 P0/P1；理论风险和长尾暂不升级。没有修复已存在 PR3C/PR3C2 工作。原生候选 buildId 不适用。

## 交接与回退

无本任务遗留服务或进程；测试子进程受测试控制，已结束。保留 `$V03` 及其测试日志、脚本、隔离 HOME/TMP 供审计；未删除用户数据。活动仓库仅新增本报告并追加本任务卡执行记录，未提交；其他未提交改动均保留。回退仅删除本报告及本卡本窗口追加段，不覆盖他人内容；隔离目录是本次可回收产物，审计前保留。下一步由总控审查 P1 并放行本窗口依赖准备，再完成受阻用例；本报告是首轮交付，非 V03 完整验收。

## 总控放行根依赖后的复验（覆盖上述对应未验状态）

总控随后放行本目录根依赖安装，runtime 重构建仍未放行。在 `$V03/source`、前述隔离环境执行 `pnpm install --frozen-lockfile --ignore-scripts` 退出 0；`$V03/logs/pnpm-install.log`，pnpm 11.20.0，安装历时约 101 秒，锁文件供给链检查通过，下载曾重试；未复用旧缓存，也未运行生命周期脚本。

- 任务卡第一组原命令复跑退出 0，16/16，`logs/retest-1.log`。包括受控 Core Goal A→B→A（B 的隔离环境和文件产物、A 消费、Goal verifier）、服务端 runProvenance 和原会话、同名手工来源不受信、旧 attempt、撤销后恢复阻断、主 Agent 直接执行、人工交接身份和当前尝试约束。合成引擎及测试用本地服务，非真实模型、原生候选或用户接受；交接执行完成也不等于人工通过。
- 第二组原命令复跑退出 0，21/21，`logs/retest-2.log`。含受控 Core 双 Profile 串行交接、双侧授权、受控文件传递及返回、重复和超时、Profile Run 作用域；不推断真实模型理解职责。
- 第三组原命令退出 1，`logs/retest-3.log`：A→default 合法工具交接、禁止交接子上下文 shell/MCP 外调、保留主 Agent 的合成外调两项通过；`test-profile-no-external-agents.mjs` 与 `test-subagent-policy.mjs` 在导入时均缺 runtime `typebox`，未执行，不能计入行为失败或通过。真实外部 Agent 未调用。
- 追加 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-delegation-constraint.mjs` 退出 0、2/2，`logs/delegation.log`；隔离 Core 合成引擎路径覆盖必要委派、旧记录/虚假成功阻断和合法循环。第一轮提取的单元结果保留供追溯。

本节替代上文将第一、第二组及主 Agent 合成外调称为未验的旧状态；第三组另外两文件、真正工具型 Subagent、真实模型/桌面候选仍未验。下一步等待总控对 runtime 准备放行，再复跑第三组；P1 的已证实影响仍为汇总过时、此例最终阻塞，未证明假完成。无本任务遗留进程或服务。

## Runtime 放行后的第三组复验

总控确认 V02 构建结束后放行本窗口的 runtime 准备。重新读取活动仓库 `scripts/ci/prepare-runtime.mjs`：指定隔离 root、校验 catalog 与补丁，向隔离树写 catalog 和补丁，执行 `npm ci --ignore-scripts --no-audit --no-fund` 与 `npm run build:offline`；不清理已有用户文件。以隔离 HOME/TMPDIR 和 `env -i`，从 `$V03/source` 执行：

```sh
env -i PATH="$PATH" HOME="$PWD/../home" USERPROFILE="$PWD/../home" TMPDIR="$PWD/../tmp" CI=true node /Users/zy/Desktop/cortex/scripts/ci/prepare-runtime.mjs --root "$PWD" > ../logs/prepare-runtime.log 2>&1
```

退出 0（`$V03/logs/prepare-runtime.exit`），完整日志 `prepare-runtime.log`；记录 catalog 44 个文件，runtime bundle 84 文件，隔离 `rpc-entry.js` SHA-256 `4ceec832e39bfa6aa955d2f16002cb600d273d55c851438e1e88f1edec0ac762`。这是定向测试环境中的构建，不是桌面候选或 B12 验收。

在相同隔离环境实际执行 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-subagent-policy.mjs scripts/test-profile-no-external-agents.mjs scripts/test-handoff-child-no-external-agents.mjs`：退出 0，30/30，日志 `$V03/logs/retest-3-runtime.log`，退出码 `retest-3-runtime.exit`。覆盖隔离 Core 中合成 ACP 外调：命名 Profile 在直接、HTTP、Goal 受限，A→default 交接子上下文阻止外调，主 Agent 与独立外部 Bot 路径保留；Subagent 策略、作用域、状态、恢复及结果投递单元测试通过。这些测试使用受控假引擎和外部适配器；**没有真实外部 Agent、真实模型或原生候选执行**，策略单元通过不证明实际工具型 Subagent 端到端可用。上文第三组因 `typebox` 阻塞的状态由本节取代；此前 57 项覆盖第四组的全部三个文件，按总控指示未重复。

运行结束后检查本任务准备及第三组测试进程均已退出，无遗留服务；独立目录、依赖、构建产物和日志保留。动态依赖 P1 仍未修复；最终假完成没有由该复现证明。普通回合、主 Agent 按需两专业 Profile 异步分发后汇总、实际工具型 Subagent、Kanban/定时跨入口完整恢复及真实模型/原生候选仍未由本轮验证。报告待总控审查，未签收。
