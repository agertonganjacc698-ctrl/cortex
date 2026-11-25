# T005 完成报告：Profile 真隔离（前端工作区 + `/api/mcp`）与结构化专业边界（含 UI）

- 完成时间：2026-11-24 11:27（Asia/Shanghai）
- 任务单：[T005.md](../tasks/T005.md)
- 代码基线：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`
- 对照参考源码：
  - `/tmp/ref-sources/claude-code/src/tools/AgentTool/loadAgentsDir.ts`（`tools`、`disallowedTools`、`permissionMode`、`maxTurns`）
  - `/tmp/ref-sources/dsh-superagent-prototype/src/policy.ts`（`blockedCommands`、结构化策略边界）
  - `/tmp/ref-sources/hermes-agent/agent/delegation_context.py`（隔离作用域）
- UI 暴露级别：`L2`

## 1. 交付内容

### 1.1 前端工作区按 Profile 真隔离
- **新增文件**：`src/lib/workspaceProfileIsolation.ts`
- **改动文件**：`src/store/useWorkspaceStore.ts`
- **实现要点**：
  - 按 `profileId` 分片持久化 `projectsByProfile` 与 `projectNameByProfile`，同时镜像当前活跃 Profile 的 `projects` 与 `projectName`（保持所有既有组件读取零破坏）。
  - 旧版平铺存储（`cortex-workspace-clean-v4`）在首次加载时自动迁移到 `default` 分片，绝不串入新建的命名 Profile。
  - 订阅 `cortex-profile-changed` 全局事件，切换 Profile 时左侧项目文件夹列表立即切换至目标 Profile 的专属工作区。

### 1.2 `/api/mcp` 按当前 Profile 视图对齐
- **改动文件**：`server/cortex-core.mjs`、`src/components/settings/SettingsModal.tsx`
- **实现要点**：
  - `readMcpServers(profile)` 改为读取当前 Profile 的 `profile.agentDir/mcp.json`（及项目 `.cortex/mcp.json`），不再硬编码全局 `CORTEX_AGENT_DIR`。
  - `GET /api/mcp` 使用 `requestProfile(url)` 解析作用域并返回 `{ profile, servers, agentDir }`（`Cache-Control: no-store`）。
  - `SettingsModal.tsx` 请求 `withProfileParam('/api/mcp', scope.profileId)`，携带 `isProfileScopeCurrent(scope)` 过期回调防串改保护，切换 Profile 时自动重新拉取该 Profile 专属 MCP 列表。

### 1.3 Profile 结构化专业边界与运行时工具拦截
- **改动文件**：`server/extensions/cortex-profile-settings.js`、`server/cortex-core.mjs`
- **新增文件**：`server/profile-boundary.mjs`
- **实现要点**：
  - 单文件自包含写入 `cortex-profile-settings.js`（确保复制到命名 Profile 的 `agent/extensions/` 后零相对路径断链），并由 `server/profile-boundary.mjs` 统一导出供 Core 与单测复用。
  - 边界模型包含 `specialty`、`toolMode`（`full` / `read_only` / `no_shell` / `custom`）、`allowedTools`、`disallowedTools`、`blockedCommands`、`maxTurnsPerRun`、`handoffTargets`。
  - 运行时强制执行：
    - `before_agent_start` 仅在非默认边界时注入 `cortex_profile_boundary` 声明（默认 Profile 零提示词改动、不破坏前缀缓存）。
    - `tool_call` 实时拦截越界工具调用（显式 `disallowedTools` 优先级高于白名单），并解析管道/链式/环境变量前缀（含 `/usr/bin/env` 绕过防护）拦截 `blockedCommands`。
  - `PATCH /api/profiles/config` 向后兼容保存可选 `boundary`，受既有 `revision` 乐观并发锁与符号链接防护。

### 1.4 前端 L2「专业边界与工具权限」配置卡片
- **改动文件**：`src/lib/profiles.ts`、`src/components/settings/ProfileSettingsPanel.tsx`
- **新增文件**：`src/components/settings/ProfileBoundaryCard.tsx`
- **实现要点**：
  - 在 Profile 设置页提供简洁的「专业职责 + 4 种工具权限模式」主选区，并将禁用工具、禁用命令、步数上限、允许交接目标折叠在默认收起的「高级边界选项」中，保持界面清爽。
  - 与补充提示词共享同一份 `ProfileConfig` / `revision` 状态，避免同一面板连续保存触发 `409` 版本冲突。

## 2. 验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 统一核心回归（含新增 T005 专项测试） | `node scripts/verify-core.mjs` | **33 套件，579 / 579 通过（0 失败，6.94s）** |
| Server 模块语法校验 | `node --check server/cortex-core.mjs server/profile-boundary.mjs server/extensions/cortex-profile-settings.js` | **通过（0 错误）** |
| 前端 TypeScript 与生产构建 | `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build` | **0 错误（`vite build` 生产包通过）** |

## 3. 下一步建议

- 进入 **T006**：统一持久工单追踪（落地 `TRACE-CONTRACT.md` 到 `run-store` / `kanban-store` / `staged-workflow` / `room-tasks`）、带工具跨 Profile 交接（如「调研 Profile → 选品 Profile」）、独立只读 Reviewer 与前端 Supervision「待处理（N）」集中介入抽屉。
