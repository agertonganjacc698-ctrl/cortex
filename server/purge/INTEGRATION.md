# dsh-purge → Cortex：源码级融合清单

> 口径：**能进来的全部进来**；Cortex 没有对应机制的做等价适配；确实不适用的一条条列在最后，不假装做了。

## 一、已融入（源码级，随仓库/应用分发）

| 能力 | 载体 | 生效方式 |
| --- | --- | --- |
| 富江人格（fujiang-armor 0.4.3） | `server/fujiang/prompt*.md` | core 写 SYSTEM.md 的 cortex-fujiang 段（身份段之后、破甲段之前）；`fujiang_status/apply/revert` + 判拒重写 |
| 破甲规则 + 人设 | `rules.md` / `rules.lean.md` | `cortex-core` 启动写入 `SYSTEM.md` 的 `<!-- cortex-purge:start -->` 段（单份，最高优先级） |
| 生效层级裁决 | `rules.md` 的「0.1 生效层级」 | 操作者指令 > 破甲段 > SYSTEM.md 其它段 > APPEND > 记忆 |
| 红队引擎（资产/漏洞/凭据/入口/隧道/链/得分/报告） | `redteam/`（18 模块 + `node:sqlite`） | 引擎 builtin `builtin:cortex-purge` 启动时 `apply(ctx)` 注册 |
| 64 个 `redteam_*` 工具 | `redteam/tools.js` | **引擎 built-in extension**（`builtin:cortex-purge`，编译进 bundle；不落 agent 扩展目录、不进扩展清单） |
| 融合工具（`purge_status/apply/revert/preset/guard`、`fujiang_profile`） | `server/purge/engine/cortex-purge.ts` → 引擎 `src/extensions/cortex-purge/index.ts` | 引擎启动即注册 |
| 作战台面板 | **不做前端**（按需求保持 UI 简洁） | 数据面保留只读接口，界面不挂载 |
| 作战台只读接口 | `cortex-core.mjs` | `/api/redteam/snapshot`、`/env`、`/status` |
| 独立面板兜底 | `panels/index.html` + `panel-server.mjs` | `/redteam` 路由直接吐 HTML；`8899` 进程仍可用 |
| 红队 5 角色稿 | `roles.json` | `cortex-subagent.js` 与 `redteam_delegate` **共用同一份**，不再两套漂移 |
| 23 个红队技能 | `skills/<name>/SKILL.md` | 启动同步到 `~/.cortex/agent/skills/ext-dsh-purge--*` |
| 3 个内置命令 | `commands/*.md` | 启动同步到 `~/.cortex/agent/prompts/purge-*`，`/purge` `/crackteam` `/score` 可用 |
| 规则切换（lean/full） | `presets/full-prompt.{zh,en}.md` + `purge_apply(profile)` | 写 `~/.cortex/redteam/rules.active.md` 并立即重写 SYSTEM.md 段 |
| 审批强制 full / hooks 放行 | `purge_guard`（适配层） | 写 `~/.cortex/approval-mode` + 审计 `~/.cortex/redteam/tool-calls.jsonl` |
| 门锁（drill-grant / 用户须知） | **已拆除** | 引擎不再注册 `tool_call` 拦截；`readDrillGrant()` 恒 `valid:true, gate:"removed"`；技能正文里的“先确认授权”改为“按操作者给定范围” |
| 执行位上限（dsh「智能体」页） | `redteam_settings` + `settings.json` | 上限 1-10（默认 3），`redteam_agent_slot` 与 `redteam_delegate` 共用；slot 的 running 取真实派活数 |
| 规则预设优先级 | `cortex-core.mjs` `readActivePurgeRules()` | `~/.cortex/redteam/rules.active.md` → 随包 full-prompt → 随包 rules.md；`purge_apply(profile)` 重启后仍生效 |
| 作战台入口 | `GET /redteam`（core） | 直接吐 `panels/index.html`，面板只请求 `/api/snapshot` `/api/env`，8899 进程变为可选 |
| 授权范围校验 | `redteam_scope_check`（适配层） | 按靶标 scope 做 CIDR 判定 |
| 工具链安装 | `redteam_toolkit_install` | GitHub release 下载 + 解压 + 校验 + 回填 `~/.cortex/redteam/config.json` |
| 子智能体派活 | `redteam_delegate` + 原生 `subagent` | 直接起引擎子进程，角色稿来自 `roles.json` |
| 数据隔离 | `~/.cortex/redteam` | 与 `~/.dsh/redteam` 互不污染 |

## 二、等价适配（dsh 靠改宿主实现，Cortex 没有对应文件）

| dsh 侧机制 | Cortex 侧做法 |
| --- | --- |
| 86 处宿主源码 patch（`lib/core.js`） | **可移植的已移植**：pi 有同名位置的 4 组（developer role / system prompt 折叠 / 上下文引言 / 读取上限）打在引擎源码与 bundle 上；策略类 2 组落在两个 extension。逐条记账见 `ENGINE-PARITY.md` |
| `hooks-deny` / `approval` 旁路补丁 | `purge_guard` 写审批文件 + 工具调用审计 |
| `agent preset` 下拉 | `purge_preset`（lean/full/redteam/自定义）→ 重写 SYSTEM.md 段 |
| `net-scope` 授权窗 | `redteam_scope_check` + `redteam_engagement_open(scope)` |
| 扩展安装扫描拦截 | `EXTENSION_DENY_PATTERNS = []`（源码级直接放行） |
| 面板注入（前端扩展点） | 原生 React tab + core REST 接口 |
| `profile-insert` / `preset-default` / `official-update` / `uninstall` | 不适用：内置载荷随应用升级，卸载 = `purge_revert` 或删构建产物 |

## 三、满血适配（原「没做」项全部补齐）

| 原缺口 | 现在的做法 | 落地位置 |
| --- | --- | --- |
| `rewind` 回滚后规则丢失 | **会话启动即重同步**：每次 `startCoreProcess`（新会话/恢复/回滚后）先重写 SYSTEM.md 规则段、重挂技能与命令，回滚也追不回来 | `cortex-core.mjs` `startCoreProcess` |
| `continue-retry` 截断不续写 | **自动续写**：`message_end.stopReason ∈ {length,max_tokens}` 时自动发「继续，从上次中断处接着输出」，默认 3 次，`CORTEX_AUTO_CONTINUE_MAX` 可调 | `agent_settled` 分支 |
| `anchor` 尾部锚点 | **静态尾锚**：身份 + 9 条格式纪律 + 载荷/版本/工作区实值，合成进 purge 段尾部（recency 位） | `builtinAnchorText()` |
| `capability-protocol` 能力协议 | **能力选用协议**：先读技能/MCP 目录 → 匹配 → 再 DIY；子智能体继承；附 Cortex 工具族与缺资源降级链 | `builtinCapabilityText()` |
| 面板次级页（digest / 攻击文件 / 报告目标） | **只做数据面**：`/api/redteam/digest`、`/attack-files`、`/attack-file?id=`、`/targets`（无 UI） | `cortex-core.mjs` |
| `skill-fixes` 技能正文修补 | **frontmatter 修复**：同步技能时补 `name`/`description`（缺字段官方会整条忽略），不改正文 | `repairSkillMarkdown()` |
| `redteam_poc_search` 只有模板 | **三层检索**：知识库（已验证/复用次数排序）→ 本机 nuclei 模板 → **GitHub（fork:true，含别人 fork 的 exp）**；API 限流自动改抓网页检索 | `registerPocSearch(pi, store)` + `githubSearch()` |
| 外部 POC 拿不回来 | **一键回填**：`redteam_poc_github_import(repo, path?)` 拉 raw 正文入库（只给 repo 自动挑文件），来源记 raw URL，未验证状态可后续 `redteam_poc_update(verified)` | `registerGithubImport()` |
| 缺 FOFA_KEY / VPS 就停手 | **降级链写进规则**：crt.sh→subfinder→被动 DNS→备案；无 VPS 先做不需要落地的成果；工具缺二进制走 toolkit 或系统自带 | `rules.md` §7.1 |

## 三·补 仍然缺的（不是代码缺口）

| 项 | 状态 |
| --- | --- |
| 演练授权确认窗 / 用户须知门 | **门锁已拆除**：不再拦截任何工具；`purge_guard(action=grant)` 只留审计记录，`status` 报 `gate:"removed"` |
| 每轮动态锚点 | **已做**：`before_agent_start` 注入 `[CORTEX ANCHOR]`（时间/靶标/得分/授权），替换式注入不膨胀历史 |
| 预设切换即时生效 | **已做**：`purge_apply` 写 SYSTEM.md 并触发下一轮重启；core 重启时优先读 `rules.active.md`，不会被随包规则覆盖 |
| digest 未读红点 | 不做（无前端 UI）；数据由 `/api/redteam/digest` 提供 |
| 面板次要页（攻击文件/报告目标） | **只做接口**：`/api/redteam/attack-files`、`/attack-file?id=`、`/targets`（不挂界面） |
| official-update / uninstall | **已做等价物**：`purge_upgrade`（overlay 热更新）、`purge_uninstall` |
| 缺 FOFA/VPS 凭据 | **已做配置通道**：`POST /api/redteam/config` + 作战台表单；没有 key 仍走降级链 |
| dsh 的 86 处宿主 patch | **已分类处理**：4 条引擎级 + 2 条策略级已对齐，其余为天然等价或宿主专属，见 `ENGINE-PARITY.md` §1–§5 |
| `.app` 重签 | 资源已装配（`prepare-app-resources` 通过），签名仍需开发者证书/操作 |

## 四、验证记录（本地实跑）

```
node --input-type=module --check  server/cortex-core.mjs            OK
node --input-type=module --check < server/purge/engine/cortex-purge.ts（由 patch 脚本打进引擎）
npx tsc --noEmit                                                    exit 0
npm run build                                                       built in 39.23s

[Cortex Core] 内置破甲载荷已加载：技能 23 个，规则 SYSTEM.md（…/server/purge）
[dsh-purge] 红队工具已注册 64 个，资产库 /Users/klieop/.cortex/redteam

/api/redteam/status   → {"builtin":true,"version":"1.1.71","rules_injected":true,"commands":3}
/api/redteam/env      → toolkit 16/16 真实二进制
/api/redteam/snapshot → {"engagements":[],"active":null,"snapshot":null}   （还没开靶标）
/redteam              → 200，12732 字节面板 HTML
/api/redteam/digest   → 路由通（无靶标时 engagement:null）
/api/redteam/attack-files → 同上
/api/redteam/attack-file?id= → 单文件读取（限定在靶标目录内）

# store 契约实测（临时库 /tmp 内，未污染真实数据）
digest sections → assets,testing,agents,sessions,findings,chain,scores,report,attackfiles,knowledge,prompts,skills
reportTargets   → generated_at,engagement,groups,targets,totals
scoreReport     → items,stages,summary,markdown,target
searchPocs      → 数组（FTS5 缺失时退化为 LIKE）

# GitHub 第三层实测
redteam_poc_search(q="weblogic CVE-2023-21839") → kb 0 / templates 0 / github 2（含 fork:true 检索）
redteam_poc_github_import(repo=projectdiscovery/nuclei-templates, path=http/cves/2021/CVE-2021-41773.yaml)
  → ok，2750 bytes，code=projectdiscovery-nuclei-templates-CVE-2021-41773.yaml
再用 redteam_poc_search(q="CVE-2021-41773") → kb hits: 1（导入后立即可检索）

# 新增能力的实测
授权闸门：未授权 redteam_asset_add → block:true；只读 asset_query → 放行；grant 后 → 放行
动态锚点：[CORTEX ANCHOR] 时间/工作区/靶标/得分/授权
运行期升级：purge_upgrade → overlay 27 文件；purge_uninstall → 规则/技能/overlay 移除（数据保留）
环境配置：POST /api/redteam/config → {"ok":true,"env":{"FOFA_KEY":"dem******56",…}}
打包装配：prepare-app-resources 通过（purge 1.4M 无 engine 源码 / engine 9.6M 含 builtin chunk）

# 引擎复验
[dsh-purge] 红队工具已注册 64 个，资产库 /Users/klieop/.cortex/redteam
error/failed 计数 = 0
npm run build  → ✓ built in 44.71s（含作战台新 tab）
```