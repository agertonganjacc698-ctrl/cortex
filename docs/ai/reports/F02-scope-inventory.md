# F02-S 身份与任务授权只读盘点

2026-11-26（Asia/Shanghai）· 执行者 f01_server / GPT-6.1 Terra High；任务 `docs/ai/tasks/F02-task-scoped-authority.md`。F02 目前只读盘点，未修改 F02 生产源码，等待总控固定契约及放行；状态不是实现完成、候选验收或用户接受。

## 输入与执行边界

- [OBSERVED] `/Users/zy/Desktop/cortex`，分支 `codex/phase1-production-hardening`，HEAD `7d74051f4274bccd8cc7c5a995f0af428c92e697`，产品基线 `36f8b8c`。F01 及总控/客户端/测试改动未提交，不能从 HEAD 单独重建本输入。开始盘点 Core SHA-256 `1334419371647c7b7360cc86bd3a493f2046ebe19c63cb1ee22ca790d2ebdda0`；随后按总控要求评估 F01 Bot 补线：经实际调用核查无必要，已撤回补线及其独立测试，保留 health 标记；当前 Core SHA-256 `b226bf084ab5f3bf6c9bfc43d76372b6068269ef079663b8eb8931fe4a7ef431`。该 health 标记属 F01，不是 F02 实施。`workbench-capabilities.mjs` SHA-256 `e4a821106b7cbae9821af4d08b3c3df1fd2a744bdd660e3b2cc3ee8c91ded9bb`；`cortex-subagent.js` 为 `6c047208aae2f1e980c8ecb131d64cf64032104c8617b13f6c6ddedc5604fb7d`。
- 本报告及 F01 已授权补线外未改源码。静态命令 `rg`、`sed`、`shasum` 等用于逐链核查；运行 `node --input-type=module` 的能力租约纯函数探针退出 0，结果见下。未读取真实 ~/.cortex、未调用模型/外部 Agent CLI、未停止用户服务、未清理。无本次仍运行服务；F01 Bot 函数探针的假 engine 和测试进程已结束，其合成临时目录保留。旧的 `server/run-authorization.mjs` 假定路径不存在，已转查实际 `server/run-verifier.mjs`。

## 事实、影响与边界

1. **全局模式与跨聊天写回。** [OBSERVED] `src/store/useSettingsStore.ts:197` 将 `approvalMode` 存为全局持久设置；`src/store/useGoalRunStore.ts:200–247` 的 resume/编辑总是附加当前全局值。Core `server/cortex-core.mjs:11447` 和 `:12365` 在旧 `goalExecutionScope` 之前优先接收请求里的新值。交互 WS `:14525` 的 `updateApprovalMode` 将请求模式写入公共 `approval-mode`，且该连接的缺省值为 `full`。新 Goal 创建缺省时在 `:11130` 读取公共值；对于新建任务使用默认值与对既有任务恢复时重新读取是两个不同问题。
   - [INFERRED] 同 Profile 的 A 设 full，切回原 smart 的 B 并普通恢复/编辑，当前 UI 会把全局 full 发给 B，Core 会记录为 B 的新 scope；代码链支持该反例，但未执行 UI 端到端探针。单改 Core 的缺省回退不足以解决前端主动发送的值。B 的用户显式变更应与普通继续区分，且换窗口查看不能当新批准。
   - [OBSERVED] 正式 Plan 审批已有 `validateApprovalInput`（`:11888`）显式 planVersion/permissionMode，不使用全局回退；`server/run-verifier.mjs:294–430` 校验 Goal 的模式和规范 workspace、Plan 的授权记录/版本/标准；执行器 `server/run-executor.mjs:1114–1140` 每轮派发前再次校验，并在 `:1234` 对无交互通道的 ask 停止派发。这些已有约束不能丢。
2. **旧能力 token 可跨 turn 恢复。** [OBSERVED] `server/workbench-capabilities.mjs:246–256` 的 token 映射到函数，`cortex-core.mjs:14993` 在交互 engine 启动时 issue 一次，函数依据当前可变的 `isRunning/turnCapabilities/turnAbortController` 返回 scope，直到 engine close 才 revoke。新 prompt 会替换当前 turn 的 controller/scope（`:16308,16456`），但复用进程时没有更换 token；旧 token 在 idle 无效，在下一 turn 可重新映射到新 scope。
   - [VERIFIED, local synthetic] 纯函数探针创建真实 `createWorkbenchCapabilities({})`，将同一读取器从 turn-A → null → turn-B，再 revoke，输出 `{"first":"turn-A","idle":null,"second":"turn-B","revoked":null}`，退出 0；没有启动 Core 或模型。它验证同 token 的动态重绑定机制；未独立证明真实攻击者如何取得 token（此属 F03 进程隔离范畴）。
   - [OBSERVED] token 被 `server/extensions/cortex-workbench-capabilities.js:74–86` 在 extension 注册时从 env 捕获一次。仅在服务端轮换而不改变传递方式会让复用的 engine 持旧 token；要么明确安全传送新 token，要么利用现有 session 恢复机制换 engine，并验证会话、切聊天、上下文和性能。不能把 token 放模型消息、URL 或工具结果中。
3. **F01 工具 token 与子租约并非完整任务授权。** [OBSERVED] `cortex-core.mjs:6877–6930` 的交互 internal token 生命周期与 engine 而非 turn 绑定，scope 通过当前可变变量产生，未绑定不可变 turn/task/attempt、动作快照、策略 revision 或固定期限；只针对少量路径检查 Plan/read_only 和 Profile。Goal `:3934` 的 token 绑定 run 和会话，但没有 `context.task.id`、`context.attempt`，尽管执行器 `server/run-executor.mjs:1374–1459` 已有 task、attempt 和 actionId 并传给 `runTask`。capability scope `:4974` 同样缺 task/attempt。runTaskOnEngine 的取消/finish/close 确实撤销现有 token，但过期/旧 attempt 不能单凭当前字段证明。
   - [OBSERVED] 子租约 `:7550–7592` 保存父 token 并记录由父扩展上报的 taskId/attempt/cwd；只读 session search、30 分钟上限，父 token 失效或撤销失效。扩展完成/失败/取消时 best-effort 异步 revoke（`cortex-subagent.js:1532–1560`），通信失败且父仍存活时可继续至父失效/超时。请求体中的身份只是父进程报告，不是 Core 独立确认任务已运行的权威记录。
   - [INFERRED] 把 parent 动态 scope 直接展开给 child（`:7588`）会令未成功撤销的旧子 token 在下一 turn 跟随父 scope，而不仅是固定在原始 turn 的 30 分钟可读窗口；应绑定不可变父代标识并在每次读取核对，旧 turn 结束即拒绝。需以生产 Core 合成 engine 补旧子 token/下一 turn 反例，不能把纯函数探针当作该整链已复现。
4. **权限上限与审批不是同一层。** [OBSERVED] `server/extensions/cortex-profile-settings.js:240–285,450–480` 逐 tool_call 重新读 Profile 边界，并与 handoff overlay 同时校验；Core 的部分 capability 动作另做外调和 handoff 授权（`cortex-core.mjs:7340` 起）。不过 Goal 构建 capability scope 在 `:4982` 检查 `boundary.permissionLevel`，实际约束字段是 `boundary.toolMode`，两者不应混用。F01 internal tool 请求的 `readOnly` 会检查 live `toolMode`；当前没有对所有 capability 动作逐一绑定 live policy revision 的统一证据。现有代码中的 D001（named Profile 禁外调）与 D002 双侧授权必须保留。
   - [INFERRED] 权限快照与当前 Profile 上限取交集：一旦上限收紧可立即拒绝，放宽不应自动扩大已创建任务的原授权。不能把 Profile 设置 revision 不同一概等同拒绝所有读取，也不能让 task 提权成 Profile 上限；需明确版本变化后的粒度与原任务可恢复方式。
5. **其他入口不能用全局兜底冒充 scoped approval。** [OBSERVED] `APPROVAL_EXT_SOURCE`（`cortex-core.mjs:2430–2530`）若无有效 `CORTEX_RUN_APPROVAL_MODE`，每次读取全局文件并在缺失/异常时回退 full；存在 `CORTEX_SUBAGENT=1` 与 `CORTEX_RUN_APPROVED=1` 的旁路，Plan allowlist 先于旁路。`taskEngineEnv` 只有显式 mode 才写 scoped env，允许无值调用；Kanban `:2240` 当前以环境开关决定 approved；`runProfileSessionPrompt` 以 approved true 运行非 stateless Bot。未证明这些默认代表具体用户已批准的任务权限。
   - [OBSERVED] handoff `:1930` 接受 source 传入的有效 approvalMode，否则 smart，并交集目标 Profile 边界；不能因修 fallback 将 A→B→A 或 named Profile 外调禁令删除。stateless workflow/duty 运行 `--no-tools --no-extensions`，与有能力 Bot/worker 分开。独立外部 Bot 使用专有 trusted scope，不能替它凭空给 default Profile 权限。
   - [UNKNOWN] 现有 Bot/Kanban 是否有已持久化且可信的逐任务授权来源，需追踪创建配置与 UI/数据迁移后决定；不能把 `approved: true` 或固定 smart 当作已证实的用户授权，也不能直接将所有 Bot 拒绝而破坏既有任务。

## 建议最小实施与强反例

1. **权威 scope 和 UI。** 复用已有 `goalExecutionScope` / `authorization`、会话状态和 UI 消息，不新建通用权限平台。新建时捕获 Profile/session、规范 cwd、模式与初始 Profile 上限；显式用户针对该任务更新时才改变范围。修改 `src/store/useGoalRunStore.ts`、`src/lib/cortexEngine.ts`、必要设置/聊天存储与 `cortex-core.mjs` resume、edit、create 分支；已有 legacy 记录缺权限不可从另一个聊天的实时全局设置静默升级，可请求明确选择或拒绝执行，保留原记录。**反例：** A full、B smart；A 切换模式后普通恢复/编辑 B，B 保持 smart；同任务换窗口仍 smart；针对 B 显式改 full 才改变 B，Plan 仍只读。
2. **生命周期与身份。** 在 `workbench-capabilities.mjs` 与 Core 发租约的最小段，保存不可变 `{profileId, sessionId, runId, taskId, attempt, cwd, allowedActions, issuedAt, expiresAt, policyRevision}`，根据具体入口允许必要为空的字段；真实 turn/task 唯一值由 Core/执行器产生，调用参数只作匹配。沿现有 `runTask` context 已有的 `task.id/attempt/actionId` 传递，重试、取消、完成、重启与策略撤销立即失效；父子必须绑定父 generation 和实际生命周期。token 与宿主 secret 保持隔离。**反例：** 同一 engine A 结束后 B 开始，A token/子 token 依然必须拒绝；旧 attempt token 不能作用新 attempt；客户端伪造 Profile/session/cwd 均拒绝。
3. **令牌注入的实质决策。** 复用 engine 启动时的静态 env 与跨 turn 单 token 不能同时满足逐 turn 更新；待总控选定既有本地可信注入方式或证明每轮安全重启/恢复。无论哪种，必须测试上下文完整、实时事件、切聊天和异常重连；不借 F02 声称真实 shell 不能窃 token，F03 另验。
4. **实时收紧与子撤销。** 使用已有 Profile settings `revision` 与已持久任务身份，把创建/批准时上限与当前上限取交集；按目标 tool 动作检查，不能仅在新 turn 更新。子租约必须固定父 generation 并由权威父任务终止状态/信号控制；限定合理 TTL，恢复创建新租约，不依赖单次 best-effort revoke。需要通过既有状态机可信确认 childId/attempt，而非把 HTTP 自报字段变成授权；避免新 PID 监督或通用权限框架。**反例：** 改为 read_only 后旧写/委派 token 立即拒绝，回调重试与延迟子请求不能复活；父销毁/取消、错 task/attempt、超时/重启均拒绝。
5. **覆盖矩阵。** 普通聊天、Plan/Goal、handoff、Bot/群任务、Kanban、派生 subagent 和外部 Bot 分别核对身份与授权来源；无法确定授权的执行器明确拒绝相应受限操作并保留恢复说明，不能误改业务语义。测试覆盖 D001/D002、旧数据、取消/恢复、F01 健康认证与宿主 token 隔离；原生/真实执行器另验。

## RPC 注入可行性与打包

[OBSERVED] `runtime/packages/coding-agent/src/modes/rpc/rpc-types.ts:19–75` 和 `rpc-mode.ts:401` 无现成设置本进程 env 的私有控制命令；`before_agent_start` 是扩展可见的 prompt 事件，不是私密控制面；slash command 走 prompt，也不适合承载 token。最小方案是在 runtime 增加限 Cortex 使用的私有 RPC 命令：仅在 idle、无 compact 时接受窄 token 与 turn 标识并同步更新该引擎进程 env，返回不含 token 的 ACK；Core 撤销旧 scope，签发不可变新 scope，收到正确 ACK 后才发送 prompt，失败即阻断。`rpc-mode.ts:831` 的 JSONL 行处理异步并发触发，Core 必须等待 ACK，不能假设连续写 stdin 就严格完成上一条。要对复用 engine 的 capability、internal 和 browser scope 逐一轮换；`cortex-workbench-capabilities.js:76` 和 `cortex-workspace-browser.js:4` 当前启动时捕获常量，需改为每次调用读取当前值。已启动的子进程保留旧 env，旧 token 撤销后不可在下一轮使用；这不是对同 UID 可读取父进程的 OS 隔离证明，F03 仍需验证。

[OBSERVED] runtime 并非仅从工作区 TS 直接发布：`scripts/build-cortex-runtime.mjs` 校验 pinned source/patch SHA，应用 `scripts/cortex-runtime/engine.patch`（及可选 overlay）后重建 bundle；`scripts/prepare-app-resources.mjs:623,1137,1304` 复制并比对 extension/engine 清单。因此实现若涉及 RPC，要同步 patch/lock、运行时构建和打包清单、Core/扩展版本，不能只改 runtime 工作树或 dist。替代方案为每 turn 受控重启、通过 `findResumeSessionPath` 恢复；现有映射普通聊天绑定 window，换窗口恢复、自动压缩、重放、缓存及启动开销均需实测，不能假定无损。[INFERRED] 私有 RPC + ACK 可避免每轮重启，但引入运行时协议改动，必须验证并发命令、失败回滚、旧版拒绝和不泄露日志。具体实现由总控固定。

## F01 回撤及下一步

[OBSERVED] 曾按总控临时授权尝试为 `runProfileSessionPrompt` 添加工具租约；进一步核对所有调用，现有唯一非 stateless 生产入口为群任务，明确仅授权 generate_image/delegate_agent 并已由原 capability lease 覆盖；群讨论和 side turn 为 stateless/no-tools。此前“Bot session-search 必然失效”的假设无实际合法调用证据，已撤回 Bot 补线及只为补线所写的函数提取测试，未修改原有群 capability。保留 health 新增数字 `authProtocol:1`，原 `protocol:2` 不变；撤回后的 `node --check server/cortex-core.mjs`、`git diff --check -- server/cortex-core.mjs` 退出 0，Core SHA-256 `b226bf084ab5f3bf6c9bfc43d76372b6068269ef079663b8eb8931fe4a7ef431`。曾运行的假 engine 函数探针在被撤回的补线上 3/3，不能作为当前代码能力验证；相关临时目录保留，测试进程已结束。

等待总控审计 F01 门禁并固定 F02 注入、scope 及 UI 语义，再按分配范围实施；本报告建议不等于已决契约。回退只针对本窗口 health 标记和本报告，不覆盖其他窗口更改。
