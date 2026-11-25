# T003-2 交付报告：将“需要委派”落实为宿主可检查的执行约束

- 完成时间：2026-11-24 20:15（Asia/Shanghai）
- 代码基线：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（保留全部原有未提交改动；未新建任务数据库或工作流引擎，未修改真实 `~/.cortex` Profile）
- 当前状态：`review_ready`（**执行已完成**：程序约束单测、隔离 Core 端到端与针对性真实执行器复验全通过；**用户验收状态**：待用户确认）

## 1. 原来已有哪些宿主约束，本轮实际补了什么

### 1.1 原来已有的宿主约束（直接复用）
- **准入前拦截与目标授权**：`runDutyAdmissionForProfile` 无工具判定、`suggestedHandoffTargets` 按服务端 `authorizedHandoffTargetsFor`（`workflow-access.json` + `boundary.handoffTargets`）过滤、直接越职请求在启动业务引擎前阻断。
- **不复用委派前置回合**：`shouldReusePriorAdmission` 对 `delegationExpected === true` 的前序回合默认不复用。
- **A 自身边界保持生效**：`cortex-profile-settings.js` 工具边界、`cortex-security.js` 跨 Profile 私有路径硬拦、`authorizeExternalDelegateFromWorkbench` 外部执行器前检（`sourceKind: 'handoff'` 下 `delegationExpected` 强制为 `false`）。
- **交接与结果关联底座**：`sharedHandoffStore`（`mailbox.json`）已记录 `fromProfileId`、`toProfileId`、`sourceSessionId`、`sourceRunId`、`attemptId`、`execution.executionId`、`status`、`report`、`review` 与 `resultDelivery`。
- **原缺口**：`delegationExpected === true` 放行 A 后，宿主只向提示词注入了 `<duty_delegation_guard>`，缺乏服务端待委派义务状态与回合完成核验闸门——若 A 跳过 `delegate_profile`、引用旧交接单、或 B 拒单/失败后 A 自行宣称完成，宿主在 `agent_settled` 仍会正常发出 `done`。

### 1.2 本轮实际补了什么（最小修改）
1. **服务端待委派义务状态机与核验函数（`server/profile-duty-admission.mjs`）**
   - 扩展准入输出可选字段 `delegatedWork`，记录本次待委派工作的服务端摘要。
   - 新增 `createTurnDelegationObligation`：仅在服务端校验存在合法已授权目标时创建，严格绑定当前 `(profileId, sessionId, runId)` 与 `requiredTargets`（无合法目标时 fail-closed 返回 `null` 并在宿主侧阻断）。
   - 新增 `evaluateHandoffAgainstObligation`：依据持久化 `sharedHandoffStore` 记录做 7 项确定性校验——来源 Profile、来源会话、**当前 `sourceRunId`**（拒绝历史运行的旧交接单/旧 `idempotencyKey`）、服务端授权 `requiredTargets`、存在真实 `attemptId` 与 `executionId` 且非 `queued/running`、状态为 `in_review` 或 `completed` 且 `report.attemptId === attemptId && report.status === 'ready'`（允许 `in_review` + `accepted: false` 供 A 汇总，保持执行完成与验收分离，不额外加人工步骤）、以及 B 启用职责约束时 B 自身准入为 `execute`/`adjacent`。
   - 新增 `recordDelegationOutcome` 与 `evaluateTurnDelegationCompletion`：在回合结束时向持久化信箱**活体复核**，决定宿主终态动作：
     - `allow_complete`：有效 B 结果已满足，正常完成并在 `done.delegation` 返回关联标识与 `accepted` 状态；
     - `reject_unmet`（`DELEGATION_REQUIRED_UNMET`）：A 跳过 B、委派了错误目标、或仅引用旧单/受理态 → 清空已流式输出的未证实文本（`text_replace: ''`），发 `delegation_status` + `error`，**不发正常 `done`**；
     - `reject_false_success`（`DELEGATION_UNMET_AFTER_FAILURE`）：B 拒单/失败/超时/取消/阻塞后 A 仍宣称完成或未如实说明失败 → 宿主替换为权威失败说明并拒绝完成；
     - `complete_with_unmet_status`：B 拒单/失败/超时/取消/阻塞且 A 如实解释原因并提出后续处理 → 保留 A 的解释并追加宿主权威状态行，且 `done` 显式标 `completed: false, delegation.satisfied: false`（绝不标成已完成）。
2. **宿主回合上下文与 `agent_settled` 完成闸门（`server/cortex-core.mjs`）**
   - 在 WS 回合上下文中挂接 `turnDelegationObligation`，通过 `turnCapabilities.onHandoffSettled` 仅接收服务端 `delegateProfileFromWorkbench` 落盘后的权威 Handoff 记录（调用方或模型自报“已委派”无法解除）。
   - 在 `agent_settled` 发送 `done` 前执行 `evaluateTurnDelegationCompletion`；未满足时同步清零会话准入缓存（`dutyAdmissionSessions.clear`）。
   - 全程不把 A 锁死为仅可调委派工具，不统一禁用 Shell 或写文件，A 仍可准备资料、执行本职工具和汇总 B 的交付物。

## 2. 哪些保证由程序执行，哪些仍依赖模型语义判断

### 2.1 由程序确定性执行（不依赖提示词自觉）
- **目标授权不可伪造**：`requiredTargets` 仅来自服务端 `workflow-access.json` + `boundary.handoffTargets` 校验结果；请求体伪造 `delegationExpected: true` 或模型建议未授权目标均无效，无合法目标时 fail-closed 阻断。
- **回合完成核验**：`agent_settled` 必须从持久化 `mailbox.json` 活体核验匹配当前 `(profileId, sessionId, runId, attemptId, executionId)` 且目标实际执行完成的记录；跳过 B、仅收到 `queued`、复用旧运行交接单、旧尝试迟到结果、或 B 拒单/失败/超时/取消均无法满足 `satisfied: true`。
- **禁止静默标完成**：未委派或 B 失败后强行宣称完成时，宿主清空/替换输出并拒绝正常 `done`；B 失败且 A 如实汇报时，宿主强制输出 `completed: false` + `delegation.satisfied: false` + 宿主状态行。
- **权限与隔离不豁免**：`delegationExpected` 不放宽 A 的工具边界（`cortex-profile-settings.js`）、跨 Profile 私有文件阻断（`cortex-security.js`）或外部执行器准入检查（`authorizeExternalDelegateFromWorkbench`）。

### 2.2 仍依赖模型语义判断（如实说明，不宣称模型绝对不会产生越职内容）
- **初始分类判定**：某条自然语言请求究竟属于“纯本职”“直接越职（`handoff_required`）”还是“明确要求委派给 B（`delegationExpected: true`）”，依赖工具隔离分类模型的语义判断。
- **回合中途工具语义**：因本轮按要求不按工具名称猜测专业范围、不禁用 A 的写文件/Shell 能力，若模型在 `delegationExpected` 回合内仍于文本或本职工具中夹带部分越职草稿，宿主无法在每个字符/每次合法读写工具调用上静态判定其业务语义（只能确保未拿到真实 B 有效结果前绝不接受完成，且不得越过 A 的工具权限与数据隔离边界）。
- **B 失败后 A 解释文本的判定**：`evaluateTurnDelegationCompletion` 用确定性正则识别 A 是否如实提及失败/拒单/超时并拦截明显宣称成功的回复，但极端隐晦措辞仍可能落入边界（无论如何，`done.completed` 与 `delegation.satisfied` 均由程序强制为 `false`）。

## 3. 测试结果

### 3.1 确定性程序约束与受影响回归测试
| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 服务端语法检查 | `node --check server/profile-duty-admission.mjs server/cortex-core.mjs` | **通过（0 错误）** |
| T003-2 专项 + 受影响 5 套回归 | `node --test scripts/test-delegation-constraint.mjs scripts/test-profile-duty-isolation.mjs scripts/test-dual-profile-handoff.mjs scripts/test-handoff-supervision.mjs scripts/test-workflow-access.mjs` | **27 / 27 通过（0 失败，10.24s）** |

覆盖场景（`scripts/test-delegation-constraint.mjs`）：
- A 准备自有输入文件（`prep-note.md`）、调用 `delegate_profile`、B 返回 `in_review`（`accepted: false`）后 A 读取并汇总正常完成，且下一轮不重复续跑；
- A 跳过 B 直接宣称已完成 → 宿主 `text_replace: ''` 并以 `DELEGATION_REQUIRED_UNMET` 拒绝完成（无正常 `done`）；
- 请求体伪造 `delegationExpected: true` 的直接越职请求 → 仍在启动业务引擎前被宿主拦截；
- A 通过旧 `idempotencyKey` 复用历史运行交接单 → `SOURCE_RUN_MISMATCH`，宿主拒绝完成；
- B 拒单（`DUTY_OUT_OF_SCOPE`）后 A 伪称已完成 → 宿主以 `DELEGATION_UNMET_AFTER_FAILURE` 拒绝完成；
- B 执行失败且 A 如实解释并给建议 → 宿主附带 `[宿主委派状态]` 且 `done.completed === false`、`delegation.satisfied === false`；
- 单元测试覆盖未授权目标 fail-closed、`queued` 受理态不满足、旧尝试 `attemptId` 不匹配不满足、以及落盘后被取消的活体复核拦截。

### 3.2 针对性真实执行器复验（因修改涉及 `agent_settled` 真实路径）
- 命令：`node scripts/verify-t003-1-real-loop.mjs`
- 真实模型与引擎：`openai__nex-n2.6-2026-11-05/nex-n2.6-2026-11-05` + `runtime/packages/coding-agent/dist/bundle/rpc-entry.js`
- 结果：**`REAL_LOOP_PASSED`**
  - Flow 1：A 自行做越职统计被真实拦下（`handoff_required`）；
  - Flow 2：A 获准委派（`delegationExpected: true`）→ 委派 `role-b`（`ho_mwunnxhn_4051b33a` / `att_mwunnxho_2d53fb` / `exec_mwunnxir_eed5b6a6`）→ B 在 `profiles/role-b/workspace` 产出 `stats.md`（384 bytes，`sum=500, count=3, max=280`）→ 满足 T003-2 宿主完成闸门（`in_review`, `accepted: false`, `deliveryCount: 1`）→ A 读取交付物完成最终简报；
  - Flow 3：B 拒接来自 A 的越职委派（`ho_mwunou88_2e60e8a6`, `DUTY_OUT_OF_SCOPE`）。

## 4. 未覆盖范围
- **多目标拆分委派（一次请求须同时委派给多个不同 B）**：当前按单串行委派闭环核验（任一匹配 `requiredTargets` 的有效执行即可解除单次委派义务），多人并行/多阶段义务留待后续。
- **`subagent` 内部语义审核**：A 在本轮若擅自拉起本地 `subagent`，虽无法解除 `turnDelegationObligation`（回合结束仍会被宿主拒收完成），但宿主未对 `subagent` 提示词单独做二次职责分类。
- **异步 HTTP 发起后跨回合续跑的义务绑定**：当前 `turnDelegationObligation` 绑定于同一 WS 回合内的同步 `delegate_profile` 闭环；群聊房间、定时任务、Kanban 与 Plan/Goal Run 仍保持待办。
- **前端专用 `delegation_status` 视觉组件**：前端已兼容既有 `text_replace` / `error` / `done` 事件流，未新增额外 UI 面板；桌面端 `/Applications/Cortex.app` 未重打。
