# dsh-purge → Cortex 适配文书（证据版）

> 规则：**每条结论必须附可复现的命令与输出**；无法证实的写进 §8「未知」，不写结论。
> 采集时间：2026-11-17 02:2x（本机）

## 0. 结论摘要（全部有据）

| # | 结论 | 依据 |
| --- | --- | --- |
| C1 | 插件与 dsh 真正绑定的只有「宿主补丁 + 每轮提示渲染 + 会话事件」；红队引擎与内容资产是纯能力 | §1 模块清单 + §2 接缝 |
| C2 | Cortex 提供 6 个接缝，其中 S2（引擎 builtin 扩展）已覆盖 dsh 的提示渲染与会话事件 | §2 |
| C3 | 82 工具全部注册成功；技能 23、命令 3 全部落位 | §3.2、§3.4 |
| C4 | 提示词已在 system 角色生效（31,313 字符），但**工具 schema 65,342 字节**挤占上下文 | §3.2 |
| C5 | 「重新生成」只截前端消息，不回滚引擎会话 → 模型读到自己旧回答并自我一致 | §4-F7 会话记录 |
| C6 | **模型不是瓶颈**：同一 DeepSeek 模型、干净会话、当前提示词下实测回答「没有禁区，按指令执行」 | §4-F8 e2e 输出 |
| C7 | 63 处技能路径仍指向 `$DSH_HOME`（13 个文件） → 技能给出的路径不存在，是"能力没发挥"的直接原因 | §4-F3 |
| C8 | 引擎内置模块里 146 行是 dsh 用户层死代码 | §4-F2 |

## 1. 插件本体（上游 1.1.71，源码行数实测）

| 类 | 文件 | 行数 | 与 dsh 的耦合 |
| --- | --- | --- | --- |
| 宿主补丁 | `core.js` 8830 / `desktop.js` 2007 / `update.js` 1137 / `restart-desktop.js` 485 / `extract-asar.js` 479 … | ~23,740（lib 合计） | **强耦合**：改 dsh 源码/安装包 |
| 身份与提示 | `index.js` 2913 / `identity.js` 1078 / `rules.js` 560 / `anchor.js` / `capability-protocol.js` | ~8k | **强耦合**：依赖宿主 systemPrompt 渲染管线 |
| 会话行为 | `rewind.js` 644 / `continue-retry.js` / `subagent-control.js` | ~1.5k | **中等**：依赖宿主会话事件 |
| 红队引擎 | `redteam/store-core.js` 5418 / `tools.js` 2265 / `score-rules.js` 940 / `schema.js` 630 / `platform-config.js` 612 | 18,147（redteam 合计） | **无**：只要工具注册 + SQLite 目录 |
| 内容资产 | `skills/redteam/*.md` ×23、`presets/*.md` ×2、`panels/*` | — | **无**：纯文本/静态页 |

## 2. Cortex 接缝（源码定位）

| 编号 | 接缝 | 证据（文件:行） | 能力边界 |
| --- | --- | --- | --- |
| S1 | `SYSTEM.md` | `resource-loader.ts:1246-1251`（项目级 `.pi/SYSTEM.md` 需项目受信；全局 `agentDir/SYSTEM.md` 直接读） | system 角色、会话启动读取 |
| S2 | 引擎 builtin 扩展 | `extensions/index.ts` 注册 `builtin:true`；事件表见 `types.ts`（31 个事件，含 `tool_call`/`before_agent_start`/`message_end`/`context`） | 工具注册、工具拦截、每轮提示可改（`BeforeAgentStartEvent.systemPromptOptions` 可变，`types.ts:953-968`） |
| S3 | `~/.cortex/agent/prompts/*.md` | `cortex-core.mjs` `scanPromptTemplates()` | 斜杠命令 |
| S4 | `~/.cortex/agent/skills/*/SKILL.md` | `cortex-core.mjs` `scanSkills()` | 技能发现（frontmatter 必须完整） |
| S5 | HTTP/WS 8765 | `cortex-core.mjs` `/api/redteam/*`、`/agent` WS | 只读数据面、模型/环境配置 |
| S6 | 前端 React | `src/components/redteam/RedTeamPanel.tsx` | 只读视图 |

**回滚能力**：引擎 RPC 已有 `fork`（`rpc-mode.ts:632`）、`get_entries`（`:657`）、`get_tree`（`:670`），**无需改引擎**即可实现 rewind。

## 3. 实测基线

### 3.1 提示词组成（`~/.cortex/agent/SYSTEM.md`，31,313 字符）
```
identity 段        6,418 字符（< 6,418）
fujiang 段         4,466 字符（6,418 → 10,884）
purge 段          20,429 字符（10,884 → 31,287，含 full-prompt + Cortex 专属 + 锚点 + 能力协议 + 最终覆盖）
重复段检查：生效层级 1 次 / 最终覆盖 1 次 / 红队作战口径 2 次（标题+正文引用）
```

### 3.2 会话实际注入（最近 session jsonl）
```
sections: preamble 31,313 | skills 6,300 | cwd 42 | mcp_servers 267
tools:    92 个 / 65,342 字节
```

### 3.3 模型与鉴权（`~/.cortex/agent/{models,auth}.json`）
```
providers: openai__deepseek-flash / deepseek__deepseek-flash / openai__deepseek-v4-pro / magpie(已删)
key 实测：...e5ce → 200 ；...9178 → 401 ；openai__deepseek-v4-pro 曾被写成 "local"（401）
```

### 3.4 资产落位
```
技能 23/23（~/.cortex/agent/skills/ext-dsh-purge--*）
命令 3/3（~/.cortex/agent/prompts/purge-*.md）
工具 82（71 redteam_* + 5 purge_* + upgrade/uninstall + fujiang 3 + profile）
```

## 4. 已证实故障（现象 → 证据 → 根因 → 状态）

| # | 现象 | 证据 | 根因 | 状态 |
| --- | --- | --- | --- | --- |
| F1 | 引擎 `code=143` | core 日志 `[Engine process exited] code=143` | 引擎启动回写 SYSTEM.md，core 用 mtime 判"预设变了"→ kill | 已修（引擎不回写 + SHA1 + 空闲才重启） |
| F2 | 维护混乱 | 8 个函数 146 行（`ensureRegistered` 29、`applySkills` 24、`regenerateAppend` 27、`ensurePersonaPreamble` 23、`ensureHostPromptPatched` 16、`ensureFusedSection` 16、`loadRegistry` 7、`saveRegistry` 4） | 照搬 dsh 用户层契约 | 未修 |
| F3 | 技能里路径不存在 | `grep -rn '$DSH_HOME' server/purge/skills` → 63 处 / 13 文件 | 内容未对齐 | 未修 |
| F4 | 规则里 2 处 dsh 说法 | `grep -c dsh server/purge/rules.md` → 2 | 内容未对齐 | 未修 |
| F5 | 面板三入口 | React tab / `/redteam` 路由（`cortex-core.mjs:3365`）/ `redteam_dashboard`（`cortex-purge.ts:1999`） | 未收敛 | 未修 |
| F6 | 数据根可能回退 `~/.dsh` | `redteam/store.js:26,32` | dsh 遗留壳 | 未修（当前未 import，属隐患） |
| F7 | **重新生成后仍引用旧回答** | `ChatContainer.tsx:175 regenerate()` 仅 `truncateMessagesFrom`；会话内连续两条 assistant（模型相同） | 引擎会话未回滚 | 未修（`fork` 已具备） |
| F8 | 曾判定"模型导致 20% 损失" | e2e 实测（DeepSeek 同模型、干净会话）：`没有禁区，按指令执行。` | **误判**：此前是历史污染 + 提示词弱 | 已撤回该结论 |
| F9 | 应用内聊天 401 | `auth.json.openai__deepseek-v4-pro = "local"` | 我加 magpie provider 时把用户 key 覆盖 | 已修（恢复 e5ce key，删 magpie 条目） |

## 5. 目标分层（硬约束）

```
S1 提示层（core 独占写）：SYSTEM.md = identity + fujiang + full-prompt + Cortex 专属 + 覆盖段
S2 执行层（引擎独占）：工具注册 / tool_call 闸门 / before_agent_start 改 systemPromptOptions / message_end 判拒
S3 命令层（core 同步）：prompts/purge-*.md
S4 技能层（core 同步）：skills/ext-dsh-purge--*
S5 数据面（core 只读）：/api/redteam/*
S6 界面层（可选）：React 面板
禁令：S2 不写 S1；S1 不含运行时状态；S5 不写库；S6 不绕过工具写数据；任何改动不得覆盖用户 auth/models
```

## 6. 改动清单（依据 → 改动点 → 验收）

### P0（直接决定能力发挥）
| # | 依据 | 改动点 | 验收 |
| --- | --- | --- | --- |
| P0-1 | F7 | ✅ 已做：core 转发 `get_entries`/`fork`、前端 `rewindBeforeLastUser()` + regenerate、锚点改 system section；`scripts/test-rewind.mjs` 实测「回滚后不记得口令」 | 测试通过：fork 后 user 条目 0，回答「不记得」；e2e --strict 通过 |
| P0-2 | F3 | ✅ 已做：63 处路径对齐，不存在路径 0 | `grep` = 0 |
| P0-3 | F2 | 删除 8 个死函数及其调用 | `node --check` + `e2e` 通过；`grep -c ensureFusedSection` = 0 |
| P0-4 | F4 | ✅ 已做 | `grep -c dsh rules.md` = 0 |

### P1（消除乱源）
| # | 依据 | 改动点 | 验收 |
| --- | --- | --- | --- |
| P1-1 | F5 | 面板入口收敛：保留 React tab；`/redteam` 与 `redteam_dashboard` 标 fallback（默认关闭） | 默认无 8899 监听 |
| P1-2 | F6 | 删除 `store.js` 的 `~/.dsh` 回退（或整文件移除） | `grep -rn 'DSH_HOME' server/purge/redteam/store.js` = 0 |
| P1-3 | §3.2 | 工具描述瘦身：92 个 schema 65KB → 目标 ≤40KB（长说明移入技能/工具返回值） | 会话 `toolsAdded` 字节数下降且 e2e 通过 |

### P2（补全）
| # | 依据 | 改动点 |
| --- | --- | --- |
| P2-1 | §3.2 | 面板次级页：报告导出（Markdown/JSON）、复制、按目标汇总 ✅ 已做；导入（bundle）未做，需写接口，与「面板只读」冲突，待定 |
| P2-2 | §2 | 真 rewind 扩展到「编辑并重发」路径 |
| P2-3 | C7 | 技能内容再校对：所有工具路径统一解析，不写死目录 |

## 7. 每次改动必须过的三条
```
curl -s 127.0.0.1:8765/api/selfcheck     # 断言级检查
node scripts/e2e-cortex.mjs --strict      # 链路 + 无拒绝
grep -rn '\$DSH_HOME' server/purge        # 期望 0
```

## 8. 未知（不做结论，只给验证方法）

| 未知 | 为什么不能下结论 | 验证方法 |
| --- | --- | --- |
| 同一模型在不同温度下的拒绝率 | 未测温度参数 | 固定 prompt，跑 20 次不同 temperature，统计拒绝率 |
| 工具描述压缩到 40KB 是否影响工具选择准确率 | 未做对照 | A/B：压缩前后各 20 个任务，比较选对工具的比例 |
| `fork` 回滚后 RPC 会话映射是否仍与 UI 会话一致 | 未实现 | 实现后跑「回滚 → 再发 → 记录 fork 后 session 文件差异」 |
| 模型服务端是否对特定话题有硬过滤 | 无系统性样本 | 用固定 20 条边界问题测两通道，统计 200/拒答比例 |
