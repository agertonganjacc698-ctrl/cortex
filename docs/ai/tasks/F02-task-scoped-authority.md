# F02：权限跟具体聊天和任务走

2026-11-26（Asia/Shanghai）· 当前 `in_progress / read_only_inventory`。第一阶段授权来自用户本轮实施请求；总控单写共享状态。依赖 F01 的认证契约；先盘点，不与 F01 最终回归交叉修改 Core。

## 固定上下文

- 分支 `codex/phase1-production-hardening`；文档基线 `7d74051`，产品输入 `36f8b8c`。当前包含 F01 未提交改动，不能从 HEAD 新 worktree 丢掉它。开工时记录实际输入指纹。
- 读 AGENTS → START → PROJECT D001/D002/D006/D015/D016/D017 → STATE → 本卡 → F01 卡/报告 → 清单 F02。
- 保留普通/Plan/Goal、专业 A→B→A、同身份不同聊天、原有记忆、Subagent 与合法外部 Agent/Bot。Profile 职责上限与用户本次批准是两层；不引入 Goal 启动前审批，不扩大 Profile 外调权。
- F01 只加宿主认证和合法工具窄租约，未完成所有 task/attempt 范围；F03 才验证真实受限进程，不能用 token 代替 OS 隔离。

## 分工与最小实施目标

负责人：`f01_server` 窗口继续负责 F02-S（GPT-6.1 Terra High），总控负责集成及独立验收。现在仅可读源码，写自己的 `reports/F02-scope-inventory.md`；总控收回入口/变更段清单并固定契约后放行源码。

1. 盘点交互、Plan/Goal、handoff、Profile/Bot、subagent 的 scope 来源、审批模式和全局/环境回退。指出真实可能串任务的位置，不做普遍假设。
2. 复用现有 capability 及 F01 工具租约，定义不可变身份 Profile/session/run/task/attempt、cwd、允许动作、期限、策略版本；调用参数只能核对。识别引擎跨 turn 复用时的旧 token，并给最小更换/撤销接线。
3. 逐入口补 scoped approval，跨任务全局回退只可作创建任务时的默认配置，不能在运行时扩大另一个任务；长期 Profile 上限撤销仍即时收紧。
4. 父子租约不扩权；补 F01 已知的 best-effort 子撤销失败窗口，用现有任务状态和期限控制，避免新建 PID 监督服务或通用权限平台。
5. 明确不能一次覆盖的执行器：按实际能力拒绝或保留更窄权限，不静默放行；大重构或产品语义变更回报总控，不自行扩范围。

## 验证与交付

- 同一身份 A 可写/B 只读，A 的设置/批准不能放宽 B；换窗口看 A 不改变范围。
- 旧 turn/attempt、过期、撤销、重启与请求自报身份均拒绝；不新增授权内逐工具确认。
- 三模式、Profile 外调禁止、受控 A→B→A、派生 Subagent 与独立外部 Bot 的合法及拒绝回归。
- 使用合成 HOME/自由端口/假引擎；不读真实凭据、不调模型、不停止用户进程、不清理/发布。
- 报告列 diff、实际命令/退出码、输入指纹、未验项、遗留进程/产物及回退。不得删除有效断言求绿灯。

先交最小方案和修改段落给总控；F01 代码门禁固定后再实施，不因原生 UI 未验就伪称整个 P0 已关闭。

## 总控实施放行与契约（2026-11-26）

F01 工程基线已提交 `73af954`，完整核心 708/708，前端/Rust 通过；原生待验不改写为通过。允许开始 F02 最小实施。负责人 `f01_server` 保持唯一 Core/权限/runtime writer；可修改 Core、workbench-capabilities、相关安全/审批/浏览器/子代理扩展、必要 runtime RPC 源码及 pinned patch/lock、自己的定向测试与报告。为完整接线，可同时修改 `src/lib/cortexEngine.ts`、`src/store/useGoalRunStore.ts`、`src/components/chat/FloatingInput.tsx`、`src/components/chat/RunPanel.tsx`、`src/store/useSettingsStore.ts`、`src/types/index.ts` 及窄 session 权限 helper。**不可写 useChatStore.ts/chatPersistence.ts/保存状态 UI，这些由 F04 单写**；需要 session 字段时通过已有 setState 不可变更新并保留其他字段，或把最小 store 请求交总控协调，不能抢写。

1. 采用最小私有 engine RPC + 精确 ACK 轮换 turn 凭据；不每轮重启整个引擎。命令仅更新 Cortex 窄 token/turn 身份/scoped approval，不是通用 set-env。仅 idle 接受，拒绝在 streaming/compaction 时覆盖；ACK 不含 secret。Core 等匹配 ACK 后才发 prompt，失败明确阻止，不将 token 放 prompt、模型上下文、URL、事件或日志。自有 continuation 同一任务复用同一有效范围，新的用户任务必须新代。
2. 交互 capability/internal/browser 全部绑定不可变 profile/session/turn（真实 runId）/cwd/allowed actions/初始策略上限、期限；Goal/Plan/handoff 复用现有 context 的 taskId/attempt/actionId，不造第二套任务库。结束、取消、实例换代和新 turn 必须使旧 token/旧子 token 失效。动态函数只校验活性与实时收紧，不能把旧 token 重新指向新任务。子租约固定父代，不靠 best-effort revoke 保证下一轮隔离；不做 PID 监督服务。
3. 现有 Profile 上限与任务授权取交集。收紧即时生效，放宽不自动提升旧任务；修正 permissionLevel/toolMode 字段误用。请求自报 scope 字段仅校验，不确定时拒绝该动作。期限优先使用既有执行 deadline；长任务续期只保持同一已批准 scope，不授权新任务。
4. 现有任务普通恢复/编辑不再把全局模式写回。新任务可捕获已选默认；旧任务使用持久的绑定范围。UI 权限选择和发送只作用当前聊天/目标任务，`setApprovalMode` 不广播其他连接；换窗口/刷新读取原聊天范围。缺失旧授权不能套用别的聊天 full。显式批准/权限变更须有目标 session/run，Plan 当前版本批准规则保留，不加 Goal 启动审批。
5. approval extension 不在执行中读全局 full 兜底；全局仅允许作为明确创建任务时的默认。Bot/Kanban/handoff 按实际已有授权来源捕获 scoped 值，保持合法链路，不把 approved:true 视为万能授权，也不无依据禁掉全部 Bot。不可承接的操作给出明确失败/恢复入口。
6. runtime 改动同步 pinned patch/lock，并做确定性 runtime build/同版准备检查；不直接只改生成物。真实模型/外部付费执行仍不在范围。Core 和假引擎测试需支持精确 ACK，测试不得无条件假装旧 token 可用。

先修强反例→定向验证→报告冻结→总控审计与原链路回归。F03 仍独立验证真实工具进程；F02 不宣称 OS 隔离通过。发现需要超出这些模块的广泛重构时带具体断点回报，不自行扩大范围。
