# dsh-purge → Cortex 适配矩阵（能力 × 接缝 × 颗粒度）

> 目的：先把"插件本体是什么、Cortex 有哪些接缝、每个能力该落在哪一层"钉死，
> 再谈实现。现有代码里凡是越层、双写、写死的，都在第 4 节列出来。

## 1. 插件本体能力拆解（上游 1.1.71）

| 类别 | 文件 | 行数 | 它真正需要宿主提供什么 |
| --- | --- | --- | --- |
| 宿主补丁 | `core.js` `host.js` `reapply.js` `update.js` `uninstall.js` `profile-insert.js` `preset-default.js` `official-update.js` | ~14k | **能改宿主源码/配置**：系统提示注入点、审批策略、扩展扫描、预设下拉、安装生命周期 |
| 身份/提示 | `index.js` `identity.js` `anchor.js` `capability-protocol.js` `rules.js` | ~8k | **能在每轮渲染 system 段**（section/context 两种槽位，order 排序） |
| 会话行为 | `rewind.js` `continue-retry.js` `settle-policy.js` `subagent-control.js` | ~1.5k | **会话事件**：回滚、截断续写、子智能体角色注入 |
| 红队引擎 | `redteam/store-core.js`(5.4k) `tools.js`(2.3k) `score-rules.js`(940) `schema.js` `platform-config.js` `role-section.js` `skill-availability.js` | ~12k | **只要进程内工具注册 + 一个 SQLite 根目录**（零外部依赖） |
| 内容资产 | `skills/redteam/*.md`(23) `presets/*.md`(2) `panels/*` `client.js` | — | **技能目录、命令目录、可选只读面板** |

结论：**红队引擎与内容资产是纯能力，和 dsh 无关**；真正绑 dsh 的只有"宿主补丁 + 每轮提示渲染 + 会话事件"这三块。

## 2. Cortex 可用接缝（源码事实）

| 编号 | 接缝 | 位置 | 能力边界 |
| --- | --- | --- | --- |
| S1 | `SYSTEM.md`（system 角色） | `~/.cortex/agent/SYSTEM.md`，core 启动写入 | 静态文本，会话启动时读取；**不能每轮变** |
| S2 | 引擎 builtin 扩展 | `runtime/.../extensions/cortex-purge/index.ts`，`builtInExtensions` 注册 | 工具注册 + 全事件（`tool_call` 可拦截、`before_agent_start`、`message_end`、`context`…） |
| S3 | prompts 目录 | `~/.cortex/agent/prompts/*.md` | 斜杠命令（`/purge` 等） |
| S4 | skills 目录 | `~/.cortex/agent/skills/<name>/SKILL.md` | 技能发现（frontmatter 必须完整） |
| S5 | HTTP / WS | core `8765` | 只读数据面、环境配置、引擎桥 |
| S6 | 前端 | React 面板（可选） | 只读视图，不写库 |

## 3. 对齐矩阵（选层结论）

| 能力 | dsh 机制 | Cortex 应落层 | 现状 | 颗粒度问题 |
| --- | --- | --- | --- | --- |
| 破甲规则全文 | `systemPrompt.section(order 100)` | **S1**（core 合成） | 已做（25KB full + 层级 + 覆盖段） | rules.md 里仍有 2 处 dsh 专属说法 |
| 富江人格 | 同上（另一 section） | **S1** | 已做（cortex-fujiang 段） | 无 |
| 每轮锚点（recency） | section 每轮渲染 | **S2** `before_agent_start` | 已做（只留状态事实） | 规则不能再放这里（模型会识别为"注入"） |
| 能力协议 | `capability-protocol.js` | **S1** | 已做 | 无 |
| 82 个红队工具 | `ctx.tools.register` | **S2** | 已做（builtin 注册） | 引擎里还留着 user-layer 分支死代码 |
| 判拒重写 | 无（dsh 靠 prompt） | **S2** `message_end` | 已做（3 次，含元问题启发式） | 词表仍需按实际拒答持续补 |
| 授权闸门 | `drill-grant` 弹窗 | **S2** `tool_call` 拦截 | 已做（TTL 12h，持久化） | 无 |
| 角色稿 | `subagent-control` | **S2**（`subagent`/`redteam_delegate` 共用 roles.json） | 已做 | 无 |
| 截断续写 | `continue-retry` | **S2** `message_end` + **core** 自动续写 | 已做（core 侧） | 引擎侧没有独立判定 |
| 回滚重注入 | `rewind` | **core**（每次 spawn 前重写） | 已做（等价） | 不是真 rewind |
| 技能 23 个 | `skills.js` 写入 skills 目录 | **S4**（core 同步） | 已做 | **13 个技能 66 处 `$DSH_HOME` 路径** |
| 命令 3 个 | 宿主命令注册 | **S3** | 已做 | 无 |
| 规则预设 lean/full | `preset-default` | **S1** + 运行时开关 | 已做 | profile 切换需下一轮重启引擎 |
| 升级 / 卸载 | `official-update` / `uninstall` | **S2** overlay + 持久开关 | 已做 | 无 |
| 只读面板 | `redteam/ui.js` + `client.js` | **S6** + **S5** | 已做（9 视图 + 环境） | 面板次级页缺导入导出/红点 |
| dsh 86 处宿主 patch | 改 `core.js` 等 | **不需要**（效果已在 S1/S2 源码实现） | 不移植 | 文档已说明 |
| 客户端 badge | `client.js` | 不接（UI 冻结） | 不做 | 无 |

## 4. 现有实现里的"乱源"（按严重度）

| # | 问题 | 影响 | 归属层错误 |
| --- | --- | --- | --- |
| 1 | 引擎启动曾回写 SYSTEM.md，与 core 抢写 | 143 自杀式重启 | S2 越权到 S1（已修，代码仍在） |
| 2 | 引擎里保留 `ensureRegistered/applySkills/regenerateAppend/ensurePersonaPreamble/ensureHostPromptPatched/ensureFusedSection` | ~200 行死代码，builder 误读 | S2 残留 dsh 契约 |
| 3 | 技能里 66 处 `$DSH_HOME` 路径 | 技能给出的路径在本机不存在 → "能力没发挥" | S4 内容未对齐 |
| 4 | `rules.md` 有 2 处 dsh 专属描述 | 模型按错误信息操作 | S1 内容未对齐 |
| 5 | 三套面板并存：React tab / `/redteam` HTML / `redteam_dashboard` 起 8899 | 维护面翻倍 | S6 重复 |
| 6 | `redteam/store.js`（Cordis 壳）仍回退 `~/.dsh/redteam` | 谁 import 谁踩坑 | S2 未清理 |
| 7 | 提示词分布在 core 常量 + rules.md + full-prompt + 锚点 4 处 | 改一处漏一处 | S1 未单一真相 |

## 5. 目标分层（硬约束）

```
S1 提示层（core 独占写）   SYSTEM.md = 身份 + 人格 + full-prompt + Cortex 专属 + 覆盖段
S2 执行层（引擎独占）      工具注册 / tool_call 闸门 / before_agent_start 状态 / message_end 判拒
S3 命令层（core 同步）     prompts/purge-*.md
S4 技能层（core 同步）     skills/ext-dsh-purge--*
S5 数据面（core 只读）     /api/redteam/*（写操作只走工具）
S6 界面层（可选）          React 面板；其余面板入口全部下线
```

**禁令**：S2 不写 S1；S1 不含运行时状态；S5 不写库；S6 不绕过工具改数据。

## 6. 重构清单

### P0（直接影响"能力发挥"）
1. 技能路径对齐：`$DSH_HOME/redteam` → `$CORTEX_HOME/redteam`（66 处，13 个文件），`~/.dsh/.env` → `~/.cortex/redteam/.env`。
2. `rules.md` / `rules.lean.md` 里 2 处 dsh 说法改掉（扩展注册 → 引擎内置）。
3. 删 S2 里的 user-layer 死代码（注册表/技能复制/APPEND/人设补丁/fused 段）。

### P1（消除乱源）
4. 面板三入口收敛：保留 React tab；`/redteam` 路由与 `redteam_dashboard` 标为 fallback（默认关闭）。
5. 删 `redteam/store.js` 的 `~/.dsh` 回退（或整文件移除，只留 `store-core`）。
6. 提示词单一真相：`server/purge/prompt/*.md` 为源，core 只做拼接，引擎零提示文本。

### P2（补全）
7. 面板次级页：导入/导出、未读红点、报告目标。
8. 真·rewind（等引擎提供回滚事件）。
9. 技能内容再校对：工具路径统一走 `platform-config` 解析，不写死目录。

## 7. 验收（每次改动必须过）
```
curl -s 127.0.0.1:8765/api/selfcheck    # 16 项断言
node scripts/e2e-cortex.mjs --strict    # 链路 + 无拒绝
grep -rn '\$DSH_HOME' server/purge      # 期望 0
```

## 8. 适配到第几层（回答）

| 层 | 覆盖度 |
| --- | --- |
| S1 提示层 | 90%（内容待对齐） |
| S2 执行层 | 95%（死代码待清） |
| S3 命令层 | 100% |
| S4 技能层 | 70%（路径未对齐） |
| S5 数据面 | 95% |
| S6 界面层 | 85% |

**整体：结构已通，颗粒度未收口。** "功能没发挥"的主因是 S4/S1 的内容错位，不是工具没注册。
