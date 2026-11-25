# T003-3 执行报告：Goal Run 接入现有 Profile 职责与委派完成约束

- **日期**：2026-11-24
- **执行者**：Gemini（Antigravity）
- **状态**：`review_ready`（**执行已完成**；**用户验收状态**：待确认）
- **基线**：仓库 `/Users/zy/Desktop/cortex`，分支 `main`，HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（保留全部原有未提交改动；未触碰 `~/.cortex` 真实 Profile、运行中的前序开发实例或 `/Applications/Cortex.app`；未改动目标/计划模式前端界面或产品交互）

---

## 一、接入的执行入口与改动文件

本轮沿用现有 Goal / Plan 统一执行主链，未新建任务数据库、执行器、恢复系统或工作流引擎。所有 Goal Run 启动、批准、恢复及目标更新续跑入口（`POST /api/runs` 直接目标 `autoStart`、`POST /api/runs/:id/approve`、`POST /api/runs/:id/resume`、`PATCH /api/runs/:id/goal` 续跑、`POST /api/runs/:id/replan`）全部汇入单一执行循环 `runExecutor.execute(runId)`。

| 文件 | 核心改动 |
| --- | --- |
| [profile-duty-admission.mjs](file:///Users/zy/Desktop/cortex/server/profile-duty-admission.mjs) | 1. 在 `buildDutyAdmissionPrompt` / `evaluateProfileDutyAdmission` 支持 `sourceKind: 'goal_run'`（允许 Goal Run 按已授权目标进入 `delegationExpected`，而 `handoff` 仍禁止递归委派）；<br>2. 新增纯函数 `computeRunDutyScopeFingerprint(run)`、`buildGoalRunDutyTaskText(run)`、`canReuseGoalRunAdmission(stored, opts)` 与 `formatGoalDelegationGuard(obligation, satisfiedHandoff)`，确保目标/计划/职责配置/授权或执行 Profile 任一变化时自动失效重判，未变化时跨步骤复用有效结论避免每步重复调用分类器。 |
| [run-executor.mjs](file:///Users/zy/Desktop/cortex/server/run-executor.mjs) | 1. 在 `createRunExecutor` 增加向后兼容的可选钩子 `checkDutyAdmission` 与 `verifyDelegationObligations`（未传时保持原行为）；<br>2. 在派发任何业务步骤与扣减步数预算前执行 `checkDutyAdmission`，拦截 `handoff_required` / `clarify_required` / `profile_unavailable` 并落盘 `blocked` 停止原因（保留结构化 `stopReason.details`）；<br>3. 在单步结束后立即核验 `after_task` 委派状态（若目标 B 已触发并拒单/失败/超时/阻塞/取消，立即阻止步骤与 Goal 成功）；<br>4. 在全部步骤结束进入 `runVerification` 前执行 `before_verification` 活体核验，未满足委派义务时阻止进入验收与完成。 |
| [cortex-core.mjs](file:///Users/zy/Desktop/cortex/server/cortex-core.mjs) | 1. 新增 `resolvePersistedRunProfile(run)`：严格从持久化的 `run.profileId` 解析执行 Profile（历史无 `profileId` 沿用既有 `default` 兼容规则；显式 `profileId` 缺失/已删除/非法时 fail-closed，绝不回退到 `default` 或当前 UI 选中 Profile），接入 `runExecutor`（准入、执行、核验、验收）与 `generateRunPlan`；<br>2. 扩展 `runTaskOnEngine` 支持可选 `capabilityScope` 租约（非只读规划且非 `CORTEX_HANDOFF_CHILD` 时注入 `cortex-workbench-capabilities.js`、`CORTEX_CAPABILITY_TOKEN`/`URL`，并在子进程结束/中止时自动撤销），使 Goal Run 步骤可通过既有 `delegate_profile` 工具委派给已授权 B；<br>3. 实现 `checkGoalRunDutyAdmission`、`reconcileGoalRunDelegationFromStore`、`recordGoalDelegationHandoff`、`verifyGoalRunDelegationObligations`，将 `dutyAdmission` 与 `delegationObligation` 持久化在现有 `runStore` 记录中（不依赖 WS 内存 `turnDelegationObligation`）；<br>4. 在 `delegateProfileFromWorkbench` 对 Goal Run 增加防重复派发去重：同一 `(fromProfileId, toProfileId, sourceRunId)` 若在权威 `mailbox.json` 中已有 `running` 或已满足（`in_review`/`completed` 且 `report.status === 'ready'`）的交接单，则直接复用返回，暂停/恢复不会重复派发 B，同时传递来源 `readOnly` 约束。 |
| [security-policy.mjs](file:///Users/zy/Desktop/cortex/server/security-policy.mjs) | 修复 macOS `/var` → `/private/var` 符号链接环境下 `profileHomesFor` / `otherProfileCategory` 仅将 `homes` 做了 `realpathSync` 而 `active` 未同时比对 `activeResolved` 导致隔离测试中 Profile 访问自身工作区被误判为 `another-profile` 的真实边界 bug。 |
| [test-goal-run-duty-delegation.mjs](file:///Users/zy/Desktop/cortex/scripts/test-goal-run-duty-delegation.mjs) | 新增 T003-3 隔离端到端自动化测试套件，并注册到 [verify-core.mjs](file:///Users/zy/Desktop/cortex/scripts/verify-core.mjs)。 |
| [verify-t003-3-real-goal.mjs](file:///Users/zy/Desktop/cortex/scripts/verify-t003-3-real-goal.mjs) | 新增基于真实引擎 `rpc-entry.js` 与真实配置模型的 Goal Run 端到端实测验证脚本。 |

---

## 二、复用的已有机制

1. **职责配置与准入**：直接复用 `readProfileSettings`、`getDutyPolicyStatus`、`authorizedHandoffTargetsFor`、`evaluateProfileDutyAdmission`、`runDutyAdmissionForProfile`（无工具 `workflowIsolation: true`）、`formatDutyGateResponse`。
2. **委派义务与权威核验**：直接复用 T003-2 的 `createTurnDelegationObligation`、`evaluateHandoffAgainstObligation`、`recordDelegationOutcome`、`evaluateTurnDelegationCompletion`、`formatDelegationUnmetNotice` 及权威 `mailbox.json`（`sharedHandoffStore`）。
3. **跨 Profile 隔离执行与回传**：直接复用 `capabilities.issue`、`delegate_profile`、`delegateProfileFromWorkbench`、`executeProfileHandoff`、`computeEffectiveHandoffBoundary`、`stageHandoffInputs` 与受控交付物读取入口 `/api/handoffs/:id/deliverable`。
4. **Run 存储与总目标验收**：直接复用 `runStore`（`runs.json` + `updateRunIf` 原子更新）、`recoverInterruptedRuns`、`stopBlocked`、`verifyRun`（`run-verifier.mjs`）；B 返回 `in_review` + `accepted: false` 时允许 A 读取并汇总以解除委派义务，不把执行完成写成人工验收 `PASS`，整体目标完成仍完全由 `verifyRun` 决定。

---

## 三、验证结果（严格区分确定性测试与真实执行器实测）

### 3.1 确定性程序约束与受影响回归测试（14 套 / 137 项全通过）

执行命令（临时隔离 `HOME` + 随机端口，不触碰 `~/.cortex` 与真实 API）：

```bash
node --import ./scripts/runtime-deps-hook.mjs --test \
  scripts/test-goal-run-duty-delegation.mjs \
  scripts/test-delegation-constraint.mjs \
  scripts/test-profile-duty-isolation.mjs \
  scripts/test-dual-profile-handoff.mjs \
  scripts/test-handoff-supervision.mjs \
  scripts/test-run-engine.mjs \
  scripts/test-run-authorization.mjs \
  scripts/test-plan-guard.mjs \
  scripts/test-goal-system.mjs \
  scripts/test-plan-system.mjs \
  scripts/test-kanban-goal.mjs \
  scripts/test-profile-isolation-boundary.mjs \
  scripts/test-security-policy.mjs \
  scripts/test-workflow-access.mjs
```

结果：**137 / 137 通过，0 失败（耗时 31.1s）**。其中新增 [test-goal-run-duty-delegation.mjs](file:///Users/zy/Desktop/cortex/scripts/test-goal-run-duty-delegation.mjs) 完整覆盖：
1. **本职 Goal 正常执行并复用准入结论**：`alpha` 两步本职 Goal 正常完成并通过 `verifyRun`，步骤 2 复用步骤 1 缓存的 `dutyAdmission`（分类器仅调用 1 次）；范围/配置/授权变更时 `computeRunDutyScopeFingerprint` / `canReuseGoalRunAdmission` 准确失效重判。
2. **越职 Goal 在业务执行前被拦截**：`alpha` 越职 Goal 审批后被阻断为 `blocked`（`stopReason.code === 'duty_handoff_required'`），业务步骤调用次数为 `0`。
3. **合法委派 Goal 闭环与验收分离**：`alpha` 经能力租约调用 `delegate_profile` → `beta` 在 `beta` 独立 `stateDir`/工作区执行并返回 `in_review`（`accepted: false`）→ `alpha` 消费受控交付物写出 `final-report.md` → `delegationObligation.status === 'satisfied'` → `verifyRun` 通过；且验证当 B 成功但 `verifyRun` 缺少目标交付物时，Goal 仍被阻断为 `acceptance_failed`（不会因 B 成功跳过总目标验收）。
4. **未满足委派、B 拒单与旧 Run 交接单不能放行成功**：A 跳过 B 并自写交付物即使 `mailbox.json` 中存在前序 Run 的合法交接单，仍被阻断为 `delegation_unmet`；B 判定越职拒单（`DUTY_OUT_OF_SCOPE`）立即阻断为 `delegation_failed` 并记录权威 `failureCode`。
5. **切换界面 Profile 不改变 Goal 执行归属 + 非法 Profile fail-closed**：WS 切换活动 Profile 到 `gamma` 后，`alpha` 的 Goal 全部步骤仍以 `CORTEX_PROFILE=alpha` 执行；不存在的 Profile 请求返回 4xx 拒绝，不回退到 `default`。
6. **暂停/恢复不丢义务、不重复派发 B、不沿用撤销授权**：两步 Goal 在步骤 1 完成 B 委派、步骤 2 中途 `POST /api/runs/:id/pause` 再 `POST /api/runs/:id/resume` 后，即使步骤 2 再次调用 `delegate_profile`，权威 `mailbox.json` 去重返回 `deduplicated: true`，`beta` 真实执行次数严格为 `1`；撤销 `beta` 对 `alpha` 的入站授权后重审/恢复，立即重判并阻断为 `duty_handoff_required`。
7. **兼容与 Plan 只读保护**：未启用职责约束的 `default` 通用主 Agent 跳过分类器（`decision: 'unconstrained'`）正常执行；`mode: 'plan'` 阶段保持 `CORTEX_PLAN_MODE_FILE` 只读标志、无能力租约、停在 `pending_approval`，不触发业务执行。

### 3.2 真实引擎（`rpc-entry.js`）+ 真实模型 Goal Run 端到端实测

执行命令（临时 `/tmp` 隔离 `HOME`，仅只读复制 `~/.cortex/agent/{models.json,auth.json}`，不修改真实 Profile，真实走 `POST /api/runs` + `POST /api/runs/:id/approve`）：

```bash
node scripts/verify-t003-3-real-goal.mjs
```

结果：**`REAL_GOAL_LOOP_PASSED`**（引擎：`/Users/zy/Desktop/cortex/runtime/packages/coding-agent/dist/bundle/rpc-entry.js`，模型：`openai__nex-n2.6-2026-11-05 / nex-n2.6-2026-11-05`）：

- **越职拦截实测**（`runId: run-1795524663550-5lchj`）：
  - 真实分类器判定 `dutyDecision: "handoff_required"`；
  - Goal Run 在派发步骤前即进入 `status: "blocked"`、`stopCode: "duty_handoff_required"`、`taskAttempts: [0, 0, 0]`。
- **双 Profile 委派 Goal 闭环实测**（`runId: run-1795524718893-a33tm`）：
  - 真实分类器判定 `dutyDecision: "execute"`, `delegationExpected: true`；
  - `role-a` 通过 Goal Run 能力租约调用 `delegate_profile`，创建并执行 `handoffId: "ho_mwup4osb_1e274985"` / `attemptId: "att_mwup4osb_688b6a"` / `executionId: "exec_mwup4osh_9c8877ea"`；
  - `role-b` 通过自身职责准入（`targetAdmissionDecision: "execute"`），在 `role-b` 隔离工作区读取受控输入 `input-metrics.txt`（`15, 25, 60`），产出 `outputs/sum-result.txt`（总和 `100`），返回 `handoffStatus: "in_review"`、`accepted: false`；
  - `role-a` 基于 `role-b` 结果生成 `goal-final-summary.md`（含 `100` 与 `ho_mwup4osb_1e274985`）；
  - 宿主活体核验 `obligationStatus: "satisfied"`，随后 `verifyRun` 通过（`verificationStatus: "passed"`），Goal Run 进入 `status: "completed"`。

---

## 四、用户自测步骤

1. **一键复跑确定性隔离验证**（不触碰 `~/.cortex`）：
   ```bash
   cd /Users/zy/Desktop/cortex
   node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-run-duty-delegation.mjs
   ```
2. **复跑真实引擎与真实模型 Goal Run 验证**（使用已配置模型的只读副本，在 `/tmp` 隔离运行并自动清理）：
   ```bash
   cd /Users/zy/Desktop/cortex
   node scripts/verify-t003-3-real-goal.mjs
   ```
3. **如通过当前桌面/Web 界面手动体验**：
   - 因本轮未重启前序 T002 启动的常驻开发进程（Core PID `40521`），需重启工作区 `node server/cortex-core.mjs` 后新建两个临时 Profile（均启用职责约束并配置单向入站授权），在 Profile A 中创建目标：
     - 发起明显越职且未指定委派的目标 → 确认批准后在步骤执行前即被阻断并显示职责边界说明；
     - 发起明确委派给 B 的目标 → 确认 B 实际执行并返回 `in_review` 结果后，A 续跑完成并通过目标验收。

---

## 五、程序保证边界与仍未覆盖范围（诚实说明）

### 程序保证 vs 模型判断边界
- **宿主程序硬保证**：Run 执行 Profile 严格来自持久化 `run.profileId`（不读 UI 当前选中 Profile，解析失败 fail-closed）；启用职责约束后 `handoff_required` / `clarify_required` 在 `runTask` 前硬阻断；委派义务与关联记录持久化在 `runStore`；完成前活体核验权威 `mailbox.json` 匹配本次 `runId`、已授权目标、当前 `attemptId` 与 `executionId`；暂停/恢复不丢未满足义务、不重复派发已运行或已满足的 B、不沿用已撤销授权；总体完成仍受 `verifyRun` 约束。
- **仍依赖模型语义判断的部分**：职责准入初始分类（本职/周边/越职/明确委派）仍由无工具分类模型给出结构化 JSON；A 在合法步骤执行过程中是否在普通文本回复中夹带越职草稿，不宣称能从语言层绝对杜绝。

### 仍未覆盖的入口（留待后续）
- **群聊（Bot Rooms）**：未接入本轮 Goal Run 职责与委派完成约束（TODO）。
- **定时任务（Cron / Scheduled Tasks）**：未接入职责准入与持久化委派完成门禁（TODO）。
- **Kanban**：普通看板卡片独立派发器（`kanban-dispatcher.mjs`）未接入职责准入；看板关联 Goal 卡片虽复用 `runStore`/`runExecutor`，但尚未针对看板协调器状态同步做专项 E2E 职责阻断与委派恢复验证（TODO）。
- **多人并行委派、自动选专家、递归委派与桌面端 `.app` 重打包**：不在本轮范围内（TODO）。
