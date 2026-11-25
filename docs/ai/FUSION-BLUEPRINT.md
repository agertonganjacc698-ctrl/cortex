# Cortex 全栈融合演进总规划（FUSION-BLUEPRINT）

> 2026-11-25：本文件是 T002–T008 阶段的历史规划。当前任务与读写分工以 [START](START.md)、[STATE](STATE.md) 和 [工程规划](PLAN-GOAL-AGENT-DELIVERY.md) 为准；下文的“当前执行”、逐步全量测试、Goal 抽屉与旧回退命令不作为新窗口的执行指令。已确定的产品交互见 PROJECT，保留此文供设计来源追溯。

- **版本**：v1.0
- **创建日期**：2026-11-24（Asia/Shanghai）
- **基线提交**：`main` @ `21ce966`（T001 审计报告见 [reports/T001-gemini.md](reports/T001-gemini.md)）
- **定位**：将 **Cortex 自研执行内核** 与 `NousResearch/hermes-agent`、`puppy-bai/claude-code`、`deepseek-ai/dsh-superagent-prototype` 的核心优势系统融合，按小步可验证切片（`T002 → T008`）逐项落地。
- **核心原则**：
  1. **只保留一套 Cortex 自研主循环与持久化骨架**，绝不引入第二套大管家或第五套任务库。
  2. **多 Profile 强作用域**：任何移植/增强能力必须绑定 `(profileId, sessionId, canonicalCwd)`，严防跨 Profile 串话与路径逃逸。
  3. **前端为最终用户服务**：避免把后端内部机制堆成满屏开关和噪音指标；每个后端能力在落盘前必须明确判定前端 UI 展示级别。
  4. **每步可验收、可回退**：每完成一个切片立即跑通 `verify:core` + `tsc --noEmit && vite build`，并更新 [STATE.md](STATE.md) 与对应 `tasks/Txxx.md`。

---

## 一、后端能力 ↔ 前端 UI 展示决策表（用户视角）

展示级别定义：
- **L0（纯后端静默）**：底层可靠性/工程防护，前端**不展示**，避免打扰用户与制造噪音。
- **L1（按需微提示 / 折叠诊断）**：仅在触发异常、需要告知结果或用户点开详情/上下文面板时轻量展示，平时零占位。
- **L2（明确用户界面）**：直接影响用户决策、掌控感、安全感或协作效率，必须提供清晰克制的前端交互。

| 编号 | 能力模块 | 后端核心机制 | UI 级别 | 前端展示决策与理由（以用户为中心） |
| --- | --- | --- | --- | --- |
| U01 | 统一验证入口 & `model-surface` 防漂移 | `scripts/verify-core.mjs`、`scripts/test-model-surface.mjs` | **L0** | 纯开发期质量门禁，不进入产品 UI |
| U02 | 全链路追踪字段（`traceId` / `originMessageId`） | 跨 Run / Kanban / Workflow / RoomTask 追踪关联 | **L0 → L1** | 平时隐藏；仅在任务/验收详情抽屉折叠区可复制 ID 供排查 |
| U03 | `CortexCompressor` 前置工具裁剪 (`pruneToolResults`) | 请求前自动裁剪陈旧大工具输出，保留原文 FTS5 恢复指针 | **L0 → L1** | 静默生效；上下文面板（`SessionContextButton`）仅保留压缩计数/命中率，不新增晦涩开关 |
| U04 | 压缩断路器持久化 & 自适应缓存 TTL (`5m→1h`) | 5 项熔断状态落盘、防晚到覆盖、按停顿自动选 TTL | **L0** | 纯底层稳定性与省费优化，对用户完全透明 |
| U05 | 提示词 `Static Prefix / Dynamic Suffix` 缓存分裂 | 静态规则与动态状态严格分段组装，稳住缓存命中率 | **L0** | 用户只需在现有「上下文用量」看到更高的「缓存命中 %」，无需暴露分段配置 |
| U06 | 空回复止损（`empty_response_guard`）& 统一 `TurnBudget` | 连续空回快速切兜底/止损、临近预算提醒收尾 | **L1** | 正常时不显示；仅在触发降级切换或接近预算收尾时给出一行温和状态提示 |
| U07 | 文件检查点（`fileHistory`）与回退预览 | 写/改文件前按消息 ID 记录快照，保护用户后续手动编辑 | **L2** | **强烈需要**：在用户点「编辑并重新发送 / 回退」或查看本轮交付物时，提供「预览受影响文件并选择是否同步还原」轻量确认，大幅提升安全感 |
| U08 | Profile 前端工作区与 MCP 视图真隔离 | 修复 `useWorkspaceStore` 按 Profile 隔离、`/api/mcp` 读当前 Profile | **L2** | **必须修复并直观体现**：切换 Profile 后，左侧项目文件夹与设置页 MCP 列表立刻切换为该 Profile 专属视图 |
| U09 | Profile 专业边界声明（角色职责 / 工具集 / 预算） | 结构化角色边界定义 + 运行时工具/越界拦截 | **L2** | 在 Profile 设置页提供简洁的「专业职责、工具权限（只读/读写/禁命令）、可交接目标」配置，默认折叠高级项 |
| U10 | 跨 Profile 带工具受控交接（如「调研 → 选品」） | 持久交接信箱 + 隔离 Worker 执行 + 结构化交付报告回传 | **L2** | 在对话过程流（`TurnActivity`）内呈现清晰的「已交接给 [选品 Profile] → 验收通过 → 结果已回传」卡片，保持原对话连续性 |
| U11 | 独立只读 Reviewer & 统一质量门禁（`run-verifier`） | 所有持久任务与交接统一过验收；Reviewer 拥有严格只读工具集 | **L1 → L2** | 在任务/交付卡片上展示清晰的「验收通过 / 需返工（附具体证据）」，不再靠模型口头自称完成 |
| U12 | Supervision 集中介入入口 | 汇总待审批、阻塞需输入、待人工验收的任务项 | **L2** | 在顶栏或侧栏提供一个轻量的「待处理（N）」徽标/抽屉，解决审批散落在 4 处的问题，只在需要人拍板时高亮 |
| U13 | 记忆定期整固（`autoDream`）与记忆待审 | 四阶段周期清理去重 + 破坏性写入审批 + 历史备份 | **L1 → L2** | 后台整固静默完成；在记忆管理页提供「待确认变更 / 最近整理记录 / 一键恢复上一版」 |
| U14 | `/learn` 技能蒸馏与 `curator` 版本归档回退 | 候选 Skill 草案 → 校验 → 确认发布 → 版本归档与回退 | **L2** | 在 `/` 命令列表接入 `/learn`，在技能设置页支持「候选草案预览确认」与「停用/回退旧版」 |
| U15 | Bot 确定性前置降噪、准入规则与休眠补跑 | 定时/事件触发先跑确定性过滤 + 准入评估 + 漏跑补偿 | **L1 → L2** | 过滤掉的噪声不打扰用户；在 Bot 详情页提供简洁的「值守触发规则与最近拦截/执行日志」 |
| U16 | Diff 安全审查模式与 OS 沙箱深化 | 一键分支/工作区 diff 安全审查 + 更严格的执行边界 | **L1 → L2** | 在右侧工作台 Git/Diff 视图增加「安全审查」快捷动作，结果以结构化风险清单展示 |

---

## 二、分期实施路线（T002 → T008）

每期均遵循：**设计/冲突确认 → 最小改动实现 → 自动化验证 (`verify:core` + `tsc` + `vite build`) → 报告与 `STATE.md` 打卡**。

### T002：工程验证底盘、业务验收清单、追踪契约与防漂移测试（当前执行）
- **目标**：建立一条命令可复跑的隔离验证入口，解决扩展测试 `typebox` 根解析报错；固化代表性业务场景验收清单、跨模块最小追踪契约及第一版 `model-surface` 防漂移测试。
- **改动范围**：`package.json`、`scripts/verify-core.mjs`、`scripts/test-model-surface.mjs`、`docs/ai/ACCEPTANCE.md`、`docs/ai/TRACE-CONTRACT.md`、`docs/ai/tasks/T002.md`、`docs/ai/reports/T002-gemini.md`。
- **UI 影响**：无（L0）。
- **回退**：`git checkout -- package.json` 并删除新增脚本/文档。

### T003：上下文五层压缩接通、断路器持久化与提示词缓存分裂
- **目标**：
  1. 在 Cortex 运行时 `agent-session.ts` 接通 `CortexCompressor.pruneToolResults()` 前置裁剪；
  2. 将 `CortexCompressor` 的 5 项断路器/冷却状态持久化到会话元数据（`guardStatePersisted: true`），加提交代数围栏防晚到覆盖；
  3. 灰度启用默认 `"cortex"` 压缩引擎并补充压缩回放回归测试；
  4. 将内置系统提示词拆分为清晰的 `Static Prefix / Dynamic Suffix`（并加字节稳定性回归），评估接入 `5m→1h` 自适应缓存 TTL。
- **UI 影响**：L0/L1（复用现有 `SessionContextButton` 命中率与压缩状态展示，不增加复杂开关）。

### T004：执行循环止损（`empty_response_guard` + 统一预算）与文件检查点回退（`fileHistory`）
- **目标**：
  1. 移植 Hermes `empty_response_guard`（确定性 2 次空回切兜底 + 成本感知重试削减）与 `TurnBudget` 临近耗尽收尾提醒；
  2. 整理 `onTurnSettled` 轮末收口管道；
  3. 基于现有 `turn-file-evidence.mjs` 升级按消息 ID 绑定的编辑前文件快照与安全恢复 API；
  4. **前端 UI（L2）**：在对话回退/重编辑流程中提供轻量文件影响预览与可选同步还原。

### T005：Profile 真隔离（前端工作区 + MCP 视图）与结构化专业边界
- **目标**：
  1. 修复 `src/store/useWorkspaceStore.ts` 按 `profileId` 分片存储项目列表（兼容迁移现有 `default` 数据）；
  2. 修复 `server/cortex-core.mjs` 的 `/api/mcp` 按 `?profile=` 与实际运行时路径对齐；
  3. 为 Profile 增加结构化能力边界声明（`specialty`、允许/禁止工具、只读模式、预算、可交接目标白名单）及运行时工具交集拦截；
  4. **前端 UI（L2）**：Profile 设置页增加简洁的「专业边界与工具权限」配置卡片。

### T006：统一持久工单追踪、带工具跨 Profile 交接与独立只读 Reviewer
- **目标**：
  1. 落地 `TRACE-CONTRACT.md` 追踪字段到 `run-store`、`kanban-store`、`staged-workflow`、`room-tasks`、`turn-file-evidence`；
  2. 打通带工具能力的跨 Profile 持久交接信箱（解决「调研 Profile → 专业选品」连续衔接），回传结构化 `Assignment Report`；
  3. 为独立 Reviewer 开放严格只读工具集（`read`/`grep`/`find`/`ls`/只读 `git diff`），所有持久任务统一接入 `run-verifier.mjs` 质量门禁；
  4. **前端 UI（L2）**：在 `TurnActivity` 展示清晰交接与验收状态卡片，并新增轻量「待处理（Supervision）」集中介入抽屉。

### T007：记忆自清洁（`autoDream`）与受控技能进化闭环（`/learn` + `curator`）
- **目标**：
  1. 实现 `autoDream` 四阶段后台记忆整固（去重、消冲突、相对日期绝对化、精简索引）与每次写入前的轻量版本备份；
  2. 打通 `/learn` 斜杠命令与技能草案审核发布流；
  3. 移植 Hermes `curator` 使用统计与可恢复归档回退机制；
  4. **前端 UI（L2）**：记忆页支持待确认变更与一键恢复上一版；`/` 菜单支持 `/learn`，技能页支持草案预览发布与回退。

### T008：Bot 确定性准入值守、休眠补跑与安全审查深化
- **目标**：
  1. 为 Bot 定时/事件触发接入确定性前置降噪 + 只读准入评估（`admission`）与休眠漏跑补偿队列；
  2. 在右侧工作台 Git/Diff 视图接入一键只读「安全审查」入口；
  3. 深化工具执行沙箱边界与全量业务场景验收回归。

---

## 三、防遗忘工作协议（跨会话 / 跨 Agent）

1. 每次开始新切片前，必须先读 [START.md](START.md) → [STATE.md](STATE.md) → 本文 [FUSION-BLUEPRINT.md](FUSION-BLUEPRINT.md) → 当前 `tasks/Txxx.md`。
2. 严禁跨切片混改未授权模块；每完成一个切片，必须跑通 `npm run verify:core` 与 `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build`，并立即更新 `STATE.md` 与 `reports/Txxx-*.md`。
3. 任何涉及 `PROJECT.md` 中 `Q01–Q08` 的产品决策若尚未拍板，在对应切片（主要是 T005/T006/T007）动手前须采用向后兼容默认策略并显式标明可配置开关，不硬写死不可逆合并。
