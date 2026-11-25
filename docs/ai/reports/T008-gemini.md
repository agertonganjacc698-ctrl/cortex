# T008 完成报告：Bot 确定性准入值守、休眠补跑与只读 Diff 安全审查深化

- **日期**：2026-11-24
- **执行者**：Antigravity（Gemini Agent）
- **状态**：`done`（全栈融合蓝图 `T002 → T008` 正式收官）
- **源码对照依据**：
  - `/tmp/ref-sources/dsh-superagent-prototype/src/admission.ts` & `src/policy.ts`
  - `/tmp/ref-sources/claude-code/src/commands/security-review.ts`

## 1. 核心变更摘要

### 1.1 Bot 确定性前置降噪、准入矩阵与休眠漏跑补偿（[bot-admission-guard.mjs](../../../server/bot-admission-guard.mjs)）
- **零模型调用前置降噪**：拦截自循环消息（`self_loop`）、时间窗内重复指纹事件（`duplicate_within_window`）、空文本及未点名的纯寒暄/确认/纯表情噪声（如 `收到`、`ok`、`👍`），避免无谓唤醒 Agent 消耗 Token。
- **3 格准入矩阵 + `evalMode`**：
  - 对照 DSH 实现 `ADMISSION_DEFAULTS = { listedUnaddressed: 'inferred', unlistedAddressed: 'ignore', unlistedUnaddressed: 'ignore' }`，白名单 + 直接点名归为 `explicit`。
  - 支持 `evalMode: 'off' | 'observe' | 'auto'`，`observe` 模式下只产出 `would_accept` 观察日志而不真正唤醒执行。
  - 持久化 Profile 级审计环（默认上限 100 条），预览摘要自动脱敏密钥（`sk-`/`ghp_`/`AKIA`/`Bearer`）。
- **休眠/离线补跑队列（`createCatchupSchedulerStore`）**：
  - 原子落盘 `<stateDir>/bots/catchup-queue.json`，扫描休眠期间漏跑的周期任务。
  - 默认 `maxCatchupPerJob = 1` 自动合并同一任务多次漏跑（防止恢复瞬间出现“补跑风暴”）；超龄触发（默认 `maxLateMs = 24h`）自动淘汰；每条补跑携带 `idempotencyKey = "<jobId>:<scheduledFor>"` 杜绝重复执行。

### 1.2 确定性只读 Git/Diff 安全审查（[diff-security-review.mjs](../../../server/diff-security-review.mjs)）
- 对照 Claude Code `security-review.ts` 实现纯静态只读审查器：
  - **严格新增行作用域**：仅扫描 `+` 新增代码行（支持标准 Unified Diff 及未跟踪文件 `+` 视图），完全忽略 `-` 删除行与历史上下文，避免存量噪音。
  - **6 类高置信度（`>= 0.8`）规则**：命令注入（`execSync` 插值 / `shell: true` / `os.system`）、动态代码执行与不安全反序列化（`eval` / `new Function` / `pickle.loads` / `yaml.load`）、DOM XSS（`dangerouslySetInnerHTML` / `innerHTML` / `document.write`）、SQL 拼接注入、未校验请求参数路径遍历、TLS 校验关闭（`rejectUnauthorized: false`）与硬编码密钥/弱 PRNG（`Math.random()` 生成安全令牌）。
  - **假阳性抑制与脱敏**：跳过注释与占位符凭证（如 `sk-example-placeholder`），测试文件置信度自动降权（默认不打扰，支持 `includeLowConfidence: true` 查看），命中密钥在返回片段中自动打码。

### 1.3 Core 路由与右侧工作台 L2 UI 接线
- [cortex-core.mjs](../../../server/cortex-core.mjs)：
  - 新增 `GET/PATCH /api/bots/admission`、`POST /api/bots/admission/evaluate`
  - 新增 `GET /api/bots/catchup`、`POST /api/bots/catchup/scan`
  - 新增只读 `POST /api/workbench/security-review`（支持直接审查传入 Diff 或在规范化工作区内用 `execFileSync('git', ...)` 无 shell 执行提取 Diff）
- [WorkbenchViews.tsx](../../../src/components/workspace/WorkbenchViews.tsx)：
  - 右侧工作台 Diff 视图顶部工具栏新增一键 **「安全审查」** 按钮（L2 渐进式披露，不影响纯文件阅读界面）。
  - 审查结果以折叠式结构化卡片展示：无风险时呈绿色通过横幅；发现风险时按 `HIGH` / `MEDIUM` 分级展示 `文件:行号`、风险标题、脱敏代码片段与修复建议。

## 2. 验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 服务端语法检查 | `node --check server/cortex-core.mjs server/bot-admission-guard.mjs server/diff-security-review.mjs` | **PASS（0 错误）** |
| 核心隔离测试总回归 | `node scripts/verify-core.mjs` | **PASS（36 套隔离测试，591 / 591 通过，0 失败，7.3s）** |
| 前端类型检查与生产构建 | `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build` | **PASS（0 错误，2370 模块，17.98s）** |
