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
