# Cortex T002-3 交付报告：统一任务记录界面最小接入

- **任务编号**：T002-3
- **状态**：`review_ready`（已完成最小可用前端界面接入、自动化测试、生产构建与隔离/只读联调核验，等待用户实机浏览器/桌面端验收，未自动推进到下一模块）
- **日期**：2026-11-24（Asia/Shanghai）
- **代码基线**：分支 `main` / Git HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`（保留仓库既有未提交改动，未改动数据库、调度或执行逻辑，未增加任何写操作）
- **前序依据**：[docs/ai/reports/T002-2-gemini.md](T002-2-gemini.md)

---

## 一、新入口位置与交互边界

1. **顶部任务入口直达**：顶部栏（[TopBar.tsx](../../../src/components/chat/TopBar.tsx)）的当前 Profile 任务入口组中，在「任务板」右侧新增 **「任务记录」** 按钮。
2. **复用现有任务板弹窗与详情侧栏样式**：[KanbanBoardModal.tsx](../../../src/components/kanban/KanbanBoardModal.tsx) 顶部新增 **「看板 | 任务记录」** 切换标签，点击任一记录打开与 `KanbanCardDrawer` 视觉一致的只读右侧详情抽屉。
3. **打开「任务记录」严守只读零副作用**：仅在 `看板` 视图打开时调用 `useKanbanStore.setBoardOpen(true)`；从顶部直接点击「任务记录」不会请求 `/api/kanban/*`，不会触发建库、`dispatcher.tick()` 或 2 秒后台轮询，且不提供派发/取消/重试等写操作。

---

## 二、实际改动与新增文件

| 文件 | 操作 | 说明 |
| --- | --- | --- |
| [src/lib/unifiedTasks.ts](../../../src/lib/unifiedTasks.ts) | 新增 | `GET /api/tasks/unified` 类型契约与请求封装、Profile 隔离控制器（切 Profile 同步清旧数据 + `AbortController` 中止 + 序号丢弃慢响应）、5 种视图状态分类、`recordKey` 索引、状态诚实映射与 `verifiedLinks` 解析 |
| [src/components/kanban/UnifiedTaskRecordsView.tsx](../../../src/components/kanban/UnifiedTaskRecordsView.tsx) | 新增 | 最小可用「任务记录」列表（标题、中文来源类型、执行状态、验证状态、最近更新时间、来源筛选条、截断/单源受限提示）与只读详情侧栏（基本信息、已确认关联、实际返回证据 `assignment`/`report`/`review` 与 `meta`，缺省显示“未知/暂无”，不生成虚假链接） |
| [src/store/useUIStore.ts](../../../src/store/useUIStore.ts) | 最小修改 | 新增 `kanbanView: 'board' | 'records'`、`setKanbanView`、`openKanbanView`（完全向后兼容原 `isKanbanOpen`/`setKanbanOpen`） |
| [src/components/chat/TopBar.tsx](../../../src/components/chat/TopBar.tsx) | 最小修改 | 在现有当前 Profile 任务入口组新增「任务记录」按钮，原「任务板 / 定时任务 / 待处理」保持可用 |
| [src/components/kanban/KanbanBoardModal.tsx](../../../src/components/kanban/KanbanBoardModal.tsx) | 最小修改 | 增加「看板 / 任务记录」切换，隔离 Kanban 轮询仅在 `board` 视图生效；`records` 视图仅保留「含归档 / 手动刷新 / 关闭」只读控件与记录数注脚 |
| [scripts/test-unified-tasks-ui.mjs](../../../scripts/test-unified-tasks-ui.mjs) | 新增 | 6 项前端控制器/状态分类/诚实展示测试（含第 6 项：前端控制器直连隔离工作区 `server/cortex-core.mjs` 真实 HTTP 联调） |
| [scripts/verify-core.mjs](../../../scripts/verify-core.mjs) | 最小修改 | 注册 `scripts/test-unified-tasks-ui.mjs`（总套数 42 → 43） |

---

## 三、验证结果（明确区分模拟测试、隔离 Core 联调与宿主机实机状态）

### 1. 已通过（自动化测试与构建）
- **模拟数据 + 隔离工作区 Core HTTP 联调**：`node --test scripts/test-unified-tasks-ui.mjs` → **6/6 通过**
  - 正常加载/手动刷新/URL 作用域与按 `recordKey` 选中详情及缺失关联目标提示；
  - 快速切换 Profile（`alpha → beta → gamma`）同步清旧数据、`AbortController` 中止旧请求、慢响应与失败均不回写覆盖新 Profile；
  - 5 种状态分类（整体请求失败、全部来源未初始化、合法空列表、单源部分失败含 `WAL_COMPANION_MISSING` 只读受限提示）；
  - 状态诚实性（`completed`/`done` 仅显示“执行已完成”，与“验证状态：未知 / 自动验证通过 / 人工验收通过”分离）；
  - 同 `rawId` 跨来源按 `recordKey` 防碰撞 + 截断提示保留；
  - 真实 HTTP 联调：前端 `createUnifiedTasksController` 直连独立临时目录启动的工作区 `server/cortex-core.mjs`，验证 `alpha` 真实记录返回、`fresh` 零建库读取、不存在 Profile 返回 404 不残留旧数据。
- **后端与相关回归**：
  - `scripts/test-unified-task-view.mjs`：**6/6 通过**
  - `scripts/test-kanban.mjs`：**30/30 通过**
  - `scripts/test-run-profile-scoping.mjs`：**10/10 通过**
  - `scripts/test-profile-isolation-boundary.mjs`：**4/4 通过**
- **TypeScript 与 Vite 构建**：`npx tsc --noEmit`（**0 错误**）与 `npm run build`（**0 错误**，15.71s 完成打包）。

### 2. 宿主机真实版本对齐与真实浏览器界面验证（T002 收尾）

- **切换前活动任务检查**：核验旧版 8765 进程（原 PID `519`，来自 `/Applications/Cortex.app/Contents/Resources/resources/core/cortex-core.mjs`，`buildId: dd625264...`）无 `Cortex.app` 前台窗口、无子进程、无运行中 Run/Kanban/Subagent；已优雅停止 PID `519`（未覆盖 `/Applications/Cortex.app`）。
- **当前运行的工作区开发实例（使用真实 `~/.cortex`，非隔离临时目录）**：
  - **Core**：`npm run core:server` → `node server/cortex-core.mjs`（工作目录 `/Users/zy/Desktop/cortex`，PID `40521`，`http://127.0.0.1:8765`，`version: "dev"`，`buildId: 5ae9f2340e5fd110335fb9584d1a63acc79963c5a3f69ce2b6b4d32ea6518c3f`），`GET /api/tasks/unified` 返回 **HTTP 200**。
  - **前端**：`npm run dev` → Vite 6.4.6（工作目录 `/Users/zy/Desktop/cortex`，PID `40730`，访问地址 **`http://localhost:1420/`**）。
- **真实浏览器内测验证（Agent 自测通过，不等同于用户验收）**：
  1. **打开「任务记录」（`default` Profile）**：顶栏「任务记录」入口正常打开只读视图；列表展示中文来源（`计划/目标运行`）、分列显示执行状态与验证状态（未验证为「未知」），无新建/调度/取消/重试写按钮；点击首条记录打开右侧详情抽屉，核实 `recordKey`、`rawId`、已确认关联（0 条提示）及实际证据字段（缺失显示「暂无」）；点击「刷新」时间戳正常更新。
  2. **Profile 切换与无记录/未初始化 Profile**：切至 `beta` 后打开「任务记录」，立即显示 `0 条记录`、`当前 Profile 暂无任务记录` 与 `看板 未初始化`，无任何 `default` 旧记录残留；实测验证 `/Users/zy/.cortex/profiles/beta/state/` **未新建 `kanban.db`**（仅既有聊天持久化写入了 `conversations.json`，与只读任务视图无关）。快速切换 `default → diaoyan-agent → default` 后重新打开「任务记录」，`default` 记录正常显示且无旧数据覆盖（切换过程中旧请求触发 `AbortController` 取消，无可见报错，Console 0 报错）。
  3. **返回原功能**：弹窗内切回「看板」标签正常显示各列；关闭弹窗返回聊天页，顶部栏、侧边栏会话与底部输入框均正常（已核验恢复后的页面截图，未新建/执行/删除任何真实业务任务）。

---

## 四、遗留问题、停止与恢复方式

- **是否使用隔离数据**：否，当前运行中的开发实例直连真实 `~/.cortex`（单 Core 独占读写，不存在新旧 Core 并发读写）。
- **待用户验证项**：
  1. 用户本人打开 `http://localhost:1420/` 实际体验并确认交互与文案是否符合预期（当前仅完成 Agent 自测，未标为用户已验收）。
  2. 真实场景下出现 `WAL_COMPANION_MISSING` 或大规模截断时的目测体验（此前已在单元测试与隔离 Core 中验证）。
  3. 本次按要求「不封包」，`/Applications/Cortex.app` 仍为旧版打包应用；如需桌面安装包更新，待后续单独决定。
- **如何正常停止开发实例并恢复原启动方式**：
  1. 停止当前开发版前端与 Core：`kill -TERM 40730 40521`（或在前台终端按 `Ctrl+C` 停止 `npm run dev` 与 `npm run core:server`），并用 `lsof -nP -iTCP:8765,1420 -sTCP:LISTEN` 确认两端口已释放。
  2. 恢复原启动方式：直接重新打开 `/Applications/Cortex.app`（桌面应用会自动拉起内置 Core），或后续在项目目录重新执行 `npm run core:server` + `npm run dev`。
- **下一步**：等待用户实机体验确认后，再决定下一模块（当前停止，不继续扩展任务记录页面）。
