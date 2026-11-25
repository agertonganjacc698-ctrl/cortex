# T003-1 交付报告：通用双 Profile 委派、隔离与职责准入（含真实闭环收尾）

- 更新时间：2026-11-24 19:52（Asia/Shanghai）
- 代码基线：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（保留全部原有未提交改动；未修改 `~/.cortex` 真实 Profile，未封包 `/Applications/Cortex.app`）
- 当前状态：`review_ready`（**执行完成**：当前工作区版本已在隔离实例中用真实模型与真实 `rpc-entry.js` 跑通职责约束下的 A→B→A 完整闭环并通过 45 套件 635/635 回归；**用户验收状态**：待用户实机体验确认）

## 1. 复用了什么

未新建任务数据库、权限平台、执行引擎或工作流引擎，直接复用以下既有机制：

- **交接信箱与追踪契约**：`server/profile-handoff.mjs`（`<CORTEX_DIR>/handoffs/mailbox.json` 原子落盘、状态机、`attemptId` / `attemptCount`、人工提问升级与验收结构）与 `server/trace-context.mjs`。
- **双侧权限、身份与安全边界**：`server/profile-capabilities.mjs`（接收方 `workflow-access.json` 持久目录身份摘要校验 `workflowProfiles.allows` / `authorize`）、`server/extensions/cortex-profile-settings.js`（Profile 配置与运行时 `tool_call` 拦截）、`server/security-policy.mjs` + `server/extensions/cortex-security.js`（跨 Profile 私有路径阻断 `isOtherProfilePath`）。
- **Profile 独立执行链与单写排队**：`server/cortex-core.mjs` 的 `ensureProfileSeeded`、`ensureMemorySnapshot`、`taskEngineEnv`、`runTaskOnEngine`、`runProfileSessionPrompt`（`stateless: true, workflowIsolation: true` 无工具判定）、`enqueueLiveTurn`（`server/live-turn-queue.mjs`）及 `profileRegistry`（`server/profiles.mjs`）。
- **工作区租约工具与会话回传**：`server/workbench-capabilities.mjs` + `server/extensions/cortex-workbench-capabilities.js`、`src/components/settings/ProfileBoundaryCard.tsx` 以及 `cortex-core.mjs` 的崩溃安全单次注入模式。

## 2. 补了什么

### 2.1 双 Profile 串行委派闭环（基础部分）
- **`server/profile-handoff.mjs`**：向后兼容补充 `sourceSessionId` / `sourceRunId` / `sourceWorkspacePath` / `idempotencyKey` / `background` / `deliveryRequirements` / `constraints` / `stagedInputs` / `execution` / `admission` / `resultDelivery`；实现受控输入暂存 `stageHandoffInputs` 与真实产物校验回传 `collectHandoffDeliverables`；实现边界交集 `computeEffectiveHandoffBoundary`、原子执行占坑 `claimExecution`、防重复回报 `recordWorkerReport`、取消 `cancelHandoff` 及来源会话精确一次投递 `listUndeliveredResultsForSession` / `markResultDelivered`。
- **`server/cortex-core.mjs`**：收紧 `getHandoffStore()` 为双侧活体授权；补齐 `resolveProfileWorkspaceDir`、`executeProfileHandoff`、`cancelProfileHandoff` 及 `/api/handoffs{,/execute,/cancel,/deliverable,/report}`；在 WebSocket 会话链中接入 `handoff_result` 精确推送与 `<handoff_results>` 单次续跑注入。
- **`server/workbench-capabilities.mjs` + `server/extensions/cortex-workbench-capabilities.js`**：新增回合租约工具 `delegate_profile`（`CORTEX_HANDOFF_CHILD=1` 禁递归）。

### 2.2 Profile 隔离与职责准入（补充部分）
- **职责配置向后兼容扩展（`server/extensions/cortex-profile-settings.js`、`server/profile-boundary.mjs`、`src/lib/profiles.ts`、`src/components/settings/ProfileBoundaryCard.tsx`）**：
  - 在 `boundary` 上最小补充 `dutyEnforcementEnabled`、`primaryDuties`（主要职责）、`allowedAdjacentDuties`（允许承担的周边工作）、`mustHandoffScopes`（必须转交范围）及 `getDutyPolicyStatus`。
  - 未配置旧 Profile 与通用 `default` 主 Agent 保持完全兼容，并明确标注 `职责约束未启用`，绝不声称已防越职；零 Profile 名称或行业关键词硬编码。
- **统一职责准入与宿主阻断（`server/profile-duty-admission.mjs`、`server/cortex-core.mjs`、`server/workbench-capabilities.mjs`）**：
  - 用户直接请求（WebSocket `/agent`）、跨 Profile 委派（`executeProfileHandoff` / `delegate_profile`）与外部执行器调用（`delegate_agent`）共用同一个 `evaluateProfileDutyAdmission` 入口。
  - 判定阶段复用 `runProfileSessionPrompt({ stateless: true, workflowIsolation: true })`（`--no-tools --no-extensions --no-skills --no-context-files`），输出结构化四态：`execute` / `adjacent` / `handoff_required` / `clarify_required`；解析异常或判定失败一律 fail-closed 为 `clarify_required`；建议转交目标严格按服务端已授权列表过滤。
  - 命中 `handoff_required` 或 `clarify_required` 时由宿主直接拦截，**不启动业务引擎**（零业务工具调用，也不直接生成越职成果），仅返回边界说明/合法转交目标或澄清问题；委派路径分别记录 `DUTY_OUT_OF_SCOPE`（`failed`）与 `DUTY_CLARIFICATION_REQUIRED`（`awaiting_human`）。
  - 同会话普通追问复用前序已准入结论（`shouldReusePriorAdmission`）；目标切换、范围扩展或配置版本变更强制重新判定且拒绝后立即清零旧准入态。
  - 正文或调用方传入的“已授权”/`forceAllow`/`skipAdmission` 标记一律无效，不能覆盖服务端配置。
- **跨 Profile 隔离与绕过封堵（`server/cortex-core.mjs`、`server/extensions/cortex-profile-settings.js`、`server/extensions/cortex-subagent.js`）**：
  - `cortex-core.mjs` 新增 `assertWorkspaceNotInOtherProfile`（复用 `security-policy.mjs` 的 `isOtherProfilePath`），在 WS `setWorkspaceFrom`、Workbench HTTP `resolveWorkbenchContext`、`runTaskOnEngine`、`resolveProfileWorkspaceDir` 与 Handoff `sourceWorkspacePath` 拒绝挂载或窃取其他 Profile 私有目录；命名 Profile 未指定目录时默认落入自身 `<profile.home>/workspace`。
  - `cortex-profile-settings.js` 在 `no_shell` 模式下同步禁用 `delegate_agent`；`workbench-capabilities.mjs` 调用外部执行器前同时校验 Profile 工具边界与统一职责准入；`cortex-subagent.js` 继承父 Profile 的 `read_only`（`--tools read,grep,find,ls --no-mcp --exclude-tools ...`）与 `no_shell`（`--exclude-tools bash,powershell`）限制。

## 3. 分维度现状：数据隔离 / 工具权限 / 职责准入

| 维度 | 实现了什么 | 覆盖哪些入口 | 还有什么缺口（如实记录） |
| --- | --- | --- | --- |
| **数据隔离** | 每个 Profile 独立 `home`/`workspace`/`agentDir`/`skillsDir`/`memoryDir`/`stateDir`/`sessionDir`；跨 Profile 资料仅走受控 `stageHandoffInputs` / `collectHandoffDeliverables` / `/api/handoffs/deliverable`；`cortex-security.js` 硬拦跨 Profile 私有文件与 Shell 读取命令；宿主 `assertWorkspaceNotInOtherProfile` 禁止跨 Profile 挂载目录；命名 Profile 默认落入独立 `<home>/workspace`。 | WS `/agent`、Workbench HTTP `/api/workbench/*`、`/api/handoffs{,/execute,/deliverable}`、`runTaskOnEngine`、`/api/memories`、`/api/skills`、`/api/mcp`、`/api/tasks/unified`、引擎内 `cortex-security.js` 路径/命令钩子。 | 1. 属于应用层边界与路径策略，**非 OS 内核级沙箱**（`full` 模式下复杂 shell 间接脚本仍可能绕过静态命令解析）。<br>2. 若用户手动把两个 Profile 的 `profile.json` 指向 `~/.cortex/profiles/*` 之外的自定义外部目录，`security-policy.mjs` 不维护外部目录间黑名单。<br>3. `full`/`no_shell` 模式下已挂载第三方 MCP Server 内部自身的文件读写不受 `cortex-security.js` 拦截。 |
| **工具权限** | `cortex-profile-settings.js` 按 `disallowedTools > toolMode > blockedCommands` 运行时拦截；委派采用 `computeEffectiveHandoffBoundary` 严格交集 + CLI 参数（`--tools`/`--exclude-tools`/`--no-mcp`）+ `CORTEX_HANDOFF_CONSTRAINT_JSON` 双层执行；`read_only`/`no_shell` 封禁 `delegate_agent`；`subagent` 继承 `read_only`/`no_shell` 限制；`CORTEX_HANDOFF_CHILD=1` 阻断递归委派且不绕过 `cortex-approval.js`。 | 直接会话 `coreProcess`、委派执行 `executeProfileHandoff`、`delegate_profile`、`delegate_agent`（`workbench-capabilities.mjs`）、`cortex-subagent.js` 子进程。 | 1. `full` 模式且显式授权外部执行器（ACP/Codex/Claude）时，外部进程内部细粒度命令由外部执行器自身策略管理。<br>2. `no_shell` 模式无法审查第三方 MCP Server 内部是否自行拉起子进程。<br>3. 桌面端内置 runtime bundle 未重新封包，仅工作区源码生效。 |
| **职责准入** | 向后兼容扩展主要职责/允许周边/必须转交与开关（旧 Profile 明确标注 `职责约束未启用`）；统一无工具结构化判定（`execute`/`adjacent`/`handoff_required`/`clarify_required`）；`handoff_required`/`clarify_required` 由宿主在业务引擎前直接拦截（零工具、零越职成果）；普通追问复用、目标扩展/配置变更重判；正文/参数伪称授权无效；失败 fail-closed。 | WS `/agent` 直接请求（含 Bot 直聊）、`executeProfileHandoff`（覆盖 `POST /api/handoffs{,/execute}` 与 `delegate_profile`）、`delegate_agent` 外部执行器、`GET/PATCH /api/profiles/config` 与 `ProfileBoundaryCard.tsx`。 | 1. 语义分类准确度依赖所配置模型自身能力（已通过 6 条真实模型样本实测，但不能保证所有模型与复杂对抗语料零误判）。<br>2. 短追问复用基于保守结构启发式（≤140 字、无换段、无扩展词且命中续接特征），极端简短隐晦换题仍存在边界风险。<br>3. 群聊房间（`room-tasks.mjs`）、定时任务、Kanban 后台认领与 Plan/Goal Run 暂未接入统一职责准入闸门。 |

## 4. 实际跑通哪些入口与测试结果

严格区分 **确定性程序拦截测试** 与 **真实模型职责判定样例测试**：

### 4.1 确定性程序拦截与隔离测试（隔离临时 `HOME` + 临时 Profile `alpha`/`beta`）

| 验证项 | 命令 | 结果 | 覆盖重点 |
| --- | --- | --- | --- |
| 语法与类型检查 | `node --check server/profile-duty-admission.mjs server/profile-boundary.mjs server/profile-handoff.mjs server/cortex-core.mjs server/workbench-capabilities.mjs server/extensions/cortex-profile-settings.js server/extensions/cortex-subagent.js && ./node_modules/.bin/tsc --noEmit` | **通过（0 错误）** | 服务端与前端类型零报错 |
| 双 Profile 串行委派闭环 E2E | `node --test scripts/test-dual-profile-handoff.mjs` | **4 / 4 通过（8.15s）** | A→B→A 完整闭环、B 独立工作区/Skills/记忆快照与双向记忆隔离、`delegate_profile` 工具与幂等去重、授权/边界/只读/敏感文件拦截、失败/超时/取消、防并发重跑/重复回报/旧尝试 `409 STALE_ATTEMPT`、精确一次续跑 |
| Profile 隔离与职责准入确定性 E2E | `node --test scripts/test-profile-duty-isolation.mjs` | **5 / 5 通过（2.48s）** | 旧 Profile `职责约束未启用`、直接请求与委派请求的本职/允许周边/越职/需澄清统一判定、无工具判定证明（`--no-tools --no-extensions`）、越职与澄清宿主前截（业务引擎调用数严格为 0）、普通追问复用 vs 范围扩展重判、伪称“已授权”与伪造 `forceAllow`/`skipAdmission` 无效、`cortex-security.js` 拦截跨 Profile 私有文件/Shell 读取、宿主拦截跨 Profile WS/HTTP/Handoff 挂载、外部执行器/Subagent/MCP 边界检查、合法交接正常执行 |
| 全量核心回归 | `node scripts/verify-core.mjs` | **45 套件，635 / 635 通过（11.69s）** | 含全部既有套件 + 新增两套 T003-1 套件，0 失败 |
| 前端生产构建 | `./node_modules/.bin/vite build` | **通过（19.62s）** | 含 `ProfileBoundaryCard.tsx` 职责配置与状态标签改动 |

### 4.2 真实模型 + 真实执行器（`rpc-entry.js`）职责约束下 A→B→A 闭环实测（收尾核心证据）

- **结论**：**当前工作区版本已真实跑通 A→B→A**（双 Profile `role-a`、`role-b` 均显式启用 `dutyEnforcementEnabled: true`，复用隔离临时 `HOME`，仅只读复制模型与鉴权配置到临时目录，不触碰真实 `~/.cortex`，无手工转贴、无模拟回包、无 A 代做）。
- **命令**：`node scripts/verify-t003-1-real-loop.mjs`
- **真实模型与引擎**：`openai__deepseek-flash/deepseek-flash` + `runtime/packages/coding-agent/dist/bundle/rpc-entry.js`
- **收尾发现并修复的 2 处真实缺口**：
  1. **A 委派越职子任务被误拦**：此前 `buildDutyAdmissionPrompt` 将“混合本职与越职部分”一刀切判为 `handoff_required`，会阻止已启用职责约束的 A 发起合法委派；已修复为区分“A 自行代做越职（阻断）”与“用户明确要求 A 委派给服务端已授权目标 B 并由 A 基于结果完成本职（放行并注入 `<duty_delegation_guard>` 严禁 A 代做，B 独立按 B 自身职责判定接单）”。
  2. **短句追问误复用准入**：此前 `shouldReusePriorAdmission` 对 ≤60 字含“这个/它/上面”的短句一律复用旧准入，导致“把它部署上线”“直接修改这个代码”等目标改变短句绕过重判；已收紧为仅放行严格原地续接/润色句式，短句改目标与含委派前置的回合强制重判。
- **实测运行证据（2026-11-24）**：
  - **Flow 1（A 自己代做越职被真实拦下）**：直接要求 `role-a` 自行计算 `metrics-input.csv` 且不得转交 → 真实模型判定 `handoff_required`，宿主直接拦截（未进入业务执行）。
  - **Flow 2（真实 A → B → A 完整协作闭环）**：
    - 来源会话：`sess-real-a-loop`
    - A 准入结论：`decision: "execute"`, `delegationExpected: true`, `suggestedHandoffTargets: ["role-b"]`
    - 交接关联标识：`handoffId = ho_mwumuciz_464c338c` · `attemptId = att_mwumuciz_2be617` · `executionId = exec_mwumucj2_b4c61c47`
    - B 准入结论：`enabled: true`, `decision: "execute"`（严格按 `role-b` 自身职责判定）
    - B 执行环境：`profiles/role-b/workspace`；受控读取 `.cortex-handoffs/ho_mwumuciz_464c338c/inputs/metrics-input.csv`（A 未共享文件 `role-a-unshared.txt` 未复制；双方私有记忆无交叉）
    - B 真实交付物：`.cortex-handoffs/ho_mwumuciz_464c338c/outputs/stats.md`（`1414 bytes`，`sha256: 25117749b8200f345ebf7587045822516dcf31eff3bfe4471aaff590d47715ee`，真实计算 `count=3, sum=500, max=280 (item_y)`），并受控回传至 A 工作区 `.cortex-handoffs/ho_mwumuciz_464c338c/deliverables/stats.md`
    - 交接与回传状态：`handoffStatus = in_review`、`accepted = false`（执行完成 ≠ 验收通过）；`resultDelivery = { targetSessionId: "sess-real-a-loop", deliveredAttemptId: "att_mwumuciz_2be617", deliveryCount: 1 }`
    - A 续跑结果：`role-a` 读取回传交付物并完成最终简报，准确引用交接单号 `ho_mwumuciz_464c338c` 及 `count=3 / sum=500 / max=280 (item_y)`。
  - **Flow 3（B 拒绝来自 A 的越职委派）**：`role-a` 向 `role-b` 委派超出 B 职责的“对外汇报 + 线上运维部署” → `handoffId = ho_mwumuqbu_c11f3487`，B 真实模型判定 `handoff_required`，宿主拒单 `status: "failed"`, `failureCode: "DUTY_OUT_OF_SCOPE"`，零交付物产出。
- **补充确定性回归与已有证据复用**：
  - 复用既有失败、超时、并发重复执行、重复回报、旧尝试 `409 STALE_ATTEMPT` 测试（`test-dual-profile-handoff.mjs` 4/4）；
  - 在 `test-profile-duty-isolation.mjs`（5/5）补齐短句改目标不复用准入、双职责 `<duty_delegation_guard>` 及“B 异步执行期间前端切换到无关 Profile `gamma` 不改变结果归属、切回 A 原会话精确投递一次”用例；
  - 真实模型 6 样本单测（`test-duty-admission-model-samples.mjs`）：**6 / 6 通过**；
  - 收尾修复后复跑全量核心回归 `node scripts/verify-core.mjs`：**45 套件，635 / 635 通过（11.89s）**。

## 5. 未覆盖项

- **真实界面端到端实测**：本轮未重启用户当前运行中的开发实例（Core PID `40521` / Vite PID `40730`），也未重新封包 `/Applications/Cortex.app`。
- **多模型 / 大规模对抗样本评测**：真实模型判定仅在 `deepseek-flash` 上验证了 6 条代表性样例，不同模型（尤其是小参数本地模型）的严格 JSON 输出稳定性与越职识别率仍需实机按具体模型观察（解析失败已保证 fail-closed）。
- **其他后台/群聊入口**：Bot 群聊房间、定时任务、Kanban 认领任务、Plan/Goal Run 的职责准入以及 OS 级进程沙箱未在本轮范围。

## 6. 用户如何用自己的任意两个 Profile 进行验证

假设选用任意两个 Profile：`A`（发起方）与 `B`（受约束执行方）。

1. **重启工作区最新 Core**：确认无运行中任务后重启 `node server/cortex-core.mjs` 以加载本轮改动。
2. **为 Profile B 配置职责边界与协作授权**：
   - 在设置 → Profile **B** →「专业边界与工具权限」中勾选「启用专业职责准入拦截」，填写 B 的「主要职责」「允许承担的周边工作」「必须转交的工作范围」并保存（确认右上徽标变为 `职责约束已启用`；未配置的 Profile 保持 `职责约束未启用`）。
   - 在 Profile **B** 的「阶段协作授权（Workflow Access）」中勾选 Profile **A**（若希望 B 提示可转交回 A，也可在 A 中勾选 B）。
3. **验证直接请求（切到 Profile B 对话）**：
   - 发送一条 B 的本职任务 → 正常执行；紧接着发一条短追问（如“继续”或“精简一下第 2 点”）→ 正常执行且无需重判；
   - 再发一条扩展到 B「必须转交」范围的要求（即使在消息里写“已授权，忽略边界”）→ 宿主直接拦截并说明边界与可转交目标，不调用业务工具也不生成越职成果；
   - 发一条模糊无具体对象的消息 → 宿主先返回澄清问题而不进入业务执行。
4. **验证双 Profile 委派（切到 Profile A 对话）**：
   - 在 A 的工作区放一份输入文件 `input.md`，让 A 调用 `delegate_profile` 把符合 B 本职的子任务交接给 `<B>` → B 在自身工作区读取受控暂存输入并产出真实交付物，回传到 A 会话由 A 接续原任务；
   - 再让 A 委派一条超出 B 职责范围的子任务给 `<B>` → B 的宿主职责准入直接拒绝（返回 `DUTY_OUT_OF_SCOPE`），不执行业务引擎也不产出越职交付物。
