# PR2C · 看板 Goal 新建入口收口

2026-11-25 · 工作区现有未提交内容为基线 · 状态：本地实现，待审阅

## 范围与结果

按 D003 收口 `KanbanBoardModal` 的新建任务表单：移除「目标模式（Goal Run）」及其验收条件、最大轮次、专属状态和校验；普通任务提交不再携带 Goal 创建字段。普通任务的字段、校验及创建后打开详情流程保留。新 Goal 使用既有聊天入口。

本次没有改动卡片详情、旧 Goal 卡片渲染及处置、聊天入口、显式 Plan、后端、Run 核心或旧数据。后端旧 Goal 能力仍保留，此变更是正常 UI 入口收口，不是后端接口禁用。聊天人工验收属于独立后续工作。

## 验证

- 修改前：`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-kanban.mjs scripts/test-kanban-goal.mjs scripts/test-kanban-goal-flow.mjs`，52/52 通过。
- 修改后：上述三套加 `scripts/test-conversational-goal.mjs`、`scripts/test-plan-system.mjs`，61/61 通过；覆盖普通卡生命周期、旧 Goal 持久化和处置、对话 Goal 执行及 Plan 生命周期。
- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-mode-chip.mjs`，15/15 通过，覆盖 `/目标`、`/计划` 解析和模式切换。
- `./node_modules/.bin/tsc --noEmit` 通过。检查新建组件已无 Goal 表单状态或提交字段，旧卡片组件及详情中的 Goal 分支仍存在。

这些测试不等于桌面 UI 人工验收：未在候选桌面包中操作新建表单、旧卡片或真实聊天 Goal。未提交、推送、安装或发布；共享工作树已有内容与暂存状态未作清理。
