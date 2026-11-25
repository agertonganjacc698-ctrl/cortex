# T007 完成报告：记忆自清洁（`autoDream`）与受控技能进化闭环（`/learn` + `curator`，含 UI）

- 完成时间：2026-11-24 11:51（Asia/Shanghai）
- 任务单：[T007.md](../tasks/T007.md)
- 代码基线：`main` @ `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`
- 对照参考源码：
  - `/tmp/ref-sources/claude-code/src/services/autoDream/consolidationPrompt.ts`（四阶段记忆整固与相对日期绝对化）
  - `/tmp/ref-sources/hermes-agent/agent/learn_prompt.py`（`/learn` 编写规范：`<= 60` 字符简介、固定 `author`、防主机信息泄露）
  - `/tmp/ref-sources/hermes-agent/agent/curator.py`（使用统计、Pinned 豁免、只归档不删与可恢复回退）
- UI 暴露级别：`L1 → L2`

## 1. 交付内容

### 1.1 记忆四阶段自清洁与版本备份恢复
- **新增文件**：`server/memory-autodream.mjs`
- **实现要点**：
  - `createMemoryBackupStore(memoryDir)`：原子落盘 `<memoryDir>/.backups/`（最多保留 20 份），恢复任意历史备份前自动先保存一份 `pre-restore` 安全备份并通过 `scanMemoryContent` 防注入/凭据校验，确保恢复本身 100% 可逆。
  - `runMemoryAutoDream(memoryDir, options)`：执行四阶段确定性整固——检查周期锁（默认 24h，`force: true` 可手工触发）、去重与近重复合并（保留信息更全条目）、将 `yesterday`/`today`/`last week`/`昨天`/`今天`/`上周` 锚定为明确 ISO 日期（幂等不重复追加）、隔离不合规条目、改动前自动备份并落盘 `.autodream-state.json`。

### 1.2 受控技能进化与可恢复归档
- **新增文件**：`server/skill-curator.mjs`
- **实现要点**：
  - `buildLearnPrompt(topic)`：按 Hermes `learn_prompt.py` 规范生成 Cortex `/learn` 提炼指令，严禁写入主机名、凭据或超长简介。
  - `createSkillCuratorStore({ skillsDir })`：
    - 候选草案全生命周期：`createDraft`（强校验 slug、`description <= 60` 字符与防凭据泄露）、`listDrafts`、`publishDraft`（覆盖同名旧 Skill 前自动归档旧版）、`discardDraft`。
    - 使用统计与 Pinned 豁免：`recordUsage`、`setPinned`、`evaluateLifecycle`（`active | stale | archive_candidate | pinned`），Pinned 技能跳过自动过期归档。
    - 可恢复归档：`archiveSkill`、`listArchives`、`restoreArchive`（恢复归档前同样自动先归档当前活跃版本，永不丢失）。

### 1.3 Core 路由、`/` 菜单 `/learn` 与设置页 L2 UI
- **改动文件**：`server/cortex-core.mjs`、`src/components/chat/FloatingInput.tsx`、`src/components/settings/SettingsModal.tsx`
- **新增文件**：`src/components/settings/SkillEvolutionPanel.tsx`
- **实现要点**：
  - `cortex-core.mjs` 新增 Profile 作用域接口：`GET /api/memory/evolution`、`POST /api/memory/autodream`、`POST /api/memory/backups/restore`、`GET /api/skills/curator`、`POST /api/skills/drafts`、`POST /api/skills/drafts/:id/publish|discard`、`POST /api/skills/archives/restore`；同时支持在对话中直接提交 `/learn`（或 `/学习`、`/提炼技能`）自动展开为标准提炼指令。
  - `FloatingInput.tsx` 内置 `/` 命令菜单新增 `/learn` 入口。
  - `SkillEvolutionPanel.tsx` 挂载在设置页 Skills 标签页底部：支持候选 Skill 草案展开预览、一键「确认发布 / 丢弃」、折叠查看并恢复历史 Skill 归档版本，以及「立即整理记忆（autoDream）」和一键恢复历史记忆备份。

## 2. 验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 统一核心回归（含新增 T007 专项测试） | `node scripts/verify-core.mjs` | **35 套件，584 / 584 通过（0 失败，6.85s）** |
| Server 模块语法校验 | `node --check server/cortex-core.mjs server/memory-autodream.mjs server/skill-curator.mjs` | **通过（0 错误）** |
| 前端 TypeScript 与生产构建 | `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build` | **0 错误（`built in 16.78s`，2370 模块）** |

## 3. 下一步建议

- 进入最终切片 **T008**：Bot 确定性前置降噪 + 只读准入评估（`admission`）与休眠漏跑补跑队列，右侧工作台 Git/Diff 一键只读「安全审查」入口，以及全量业务场景验收收官。
