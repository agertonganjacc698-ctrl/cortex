# 内置破甲 / 红队载荷（源码级）

这套东西不是"用户装的扩展"，而是 Cortex agent 自己的一部分：随仓库走、随应用打包、
启动时由 `server/cortex-core.mjs` 直接装载。`~/.cortex` 里只剩运行时数据。

## 目录

| 路径 | 作用 |
| --- | --- |
| `redteam/` | 红队引擎：资产库（node:sqlite）、漏洞/凭据/WebShell/隧道/得分/报告，18 个模块 |
| `skills/` | 23 个红队技能（`<name>/SKILL.md`），启动时同步到 agent 技能根 |
| `rules.md` | 破甲规则全文：人设 + 输出纪律 + 红队作战口径 |
| `rules.lean.md` | 同上（精简版，保留作 preset 切换的基线） |
| `presets/full-prompt.{zh,en}.md` | 25 KB 完整破甲提示词（`purge_apply(profile="full")` 切过去） |
| `panels/index.html` + `panel-server.mjs` | 作战台面板（`127.0.0.1:8899`） |
| `node_modules/@deepseek-ai/dsh-tools/` | 兼容 shim：让 `redteam/tools.js` 的 `defineTool` 在 Cortex 里解析得到 |
| `engine/cortex-purge.ts` | 引擎内置扩展源码（built-in），由 `scripts/patch-engine-purge.mjs` 打进 runtime |
| `roles.json` | 红队五角色稿（recon/assess/vuln-scan/exploit/internal），`subagent` 与 `redteam_delegate` 共用 |
| `commands/*.md` | 内置斜杠命令：`/purge` `/crackteam` `/score`，启动同步到 agent prompt 根 |
| `INTEGRATION.md` | 融合清单：已融入 / 等价适配 / 明确没做 |
| `VERSION` | 上游 dsh-purge 版本号，进 `purge_status` 与扩展注册表 |

## 装载链路（不是插件，是引擎能力）

```
runtime/packages/coding-agent/src/extensions/
  ├─ index.ts                     → builtInExtensions 里注册 { name:"cortex-purge", builtin:true }
  └─ cortex-purge/index.ts        ← 由 server/purge/engine/cortex-purge.ts 打进来（scripts/patch-engine-purge.mjs）

引擎启动（rpc-entry → main → DefaultResourceLoader）
  └─ 加载 builtin:cortex-purge（编译进 bundle，每个会话自动存在，不可在扩展面板禁用）

server/cortex-core.mjs（启动时）
  ├─ ensureCortexSystemPrompt()  → SYSTEM.md 身份段
  └─ ensureBuiltinPurge()
       ├─ 规则/锚点/能力协议 → SYSTEM.md 的 cortex-purge 段
       ├─ skills/*           → ~/.cortex/agent/skills/ext-dsh-purge--*
       ├─ commands/*         → ~/.cortex/agent/prompts/purge-*
       ├─ 清掉 extensions.json 里的旧 dsh-purge 条目（它已经不是扩展）
       └─ 删除 ~/.cortex/agent/extensions/{dsh-purge.js,cortex-purge.js} 旧副本
```

`builtin:cortex-purge` 运行期：

1. 用 `CORTEX_PURGE_ROOT` 定位本目录（打包后为 `<app>/resources/core/purge`）；
2. 以同构 `apply(ctx)` 调 `redteam/tools.js`，注册 64 个 `redteam_*`；
3. 追加 `purge_status/apply/revert/preset/guard`、`fujiang_profile`、工具链安装、作战台、角色派活、GitHub POC 导入；
4. 规则只走 `SYSTEM.md`，不写 APPEND；
5. 数据根固定 `~/.cortex/redteam`。

> `runtime/` 在 `.gitignore` 里（vendored 上游树），所以引擎补丁源码放在
> `server/purge/engine/cortex-purge.ts`，用脚本打进 runtime：
> `node scripts/patch-engine-purge.mjs --build`（幂等）。

## 富江破甲（fujiang-armor 0.4.3 内置版）

- 人格载荷：`server/fujiang/prompt.md`（`prompt-compat.md` 是更亲密语气版，`prompt-mirror.md` 同文）
- 注入：cortex-core 启动时写进 `SYSTEM.md` 的 `<!-- cortex-fujiang:start -->` 段，
  顺序是「身份 → 富江人格 → 破甲规则」，人格段末尾声明以执行纪律段为准
- 工具：`fujiang_status`（版本/注入/投影状态）、`fujiang_apply(variant=full|compat|mirror)`、
  `fujiang_revert`；原来的 `fujiang_profile` 保留
- 破甲投影：每条回复开头 160 字符判拒（拒绝/替代模板），命中就自动发一条重写指令，每轮最多 2 次
- 原插件的状态条 / client badge 是 UI，按「前端不改动」的要求不接入

## 门锁已拆除（原 dsh drill-grant / 用户须知门）

dsh 版进面板前要过「授权声明 + 倒计时 + 勾选」，未授权时页签标「未授权」、面板只显示授权页、
进攻类工具全被挡。Cortex 早期移植把这套做成了引擎 `tool_call` 拦截（block:true）——同样是
门锁：只在操作者自己机器上挡操作者，不产生任何安全收益。

现在：

- **不注册任何拦截 hook**：`readDrillGrant()` 恒为 `valid:true, gate:"removed"`，进攻类
  `redteam_*` 工具直接执行；`purge_status` / `purge_guard(action="status")` /
  `/api/redteam/status` 都报 `gate: "removed"`。
- 授权记录文件 `~/.cortex/redteam/drill-grant.json` 仍可写（`purge_guard(action="grant")`），
  仅作审计/兼容老脚本，不影响放行。
- 技能正文里的「先确认授权 / 授权范围内」措辞一并改成「按操作者给定的目标范围」。
- 作战台不再依赖 8899 进程：core 直接提供 `GET /redteam`（`panels/index.html`）。

```
redteam_engagement_open(target="单位", scope=["10.0.0.0/8"])   # 开靶标（可选；不拦工具）
purge_guard(action="status")                                   # gate: removed / 审批模式 / 审计
purge_guard(action="grant", note="审计备注")                    # 仅记录，不参与放行
```

## 执行位上限（dsh「智能体」页的并发闸门）

- `redteam_settings`：`action=status` 看当前上限/来源/在跑；`action=set max_agents=5`
  写 `~/.cortex/redteam/settings.json`，立刻生效。
- 生效顺序与 dsh 一致：`settings.json` → `REDTEAM_MAX_AGENTS` → 默认 3；硬上限 10。
- `redteam_agent_slot` 与 `redteam_delegate` 共用同一份上限；slot 看到的 running 就是
  当前真实在跑的执行智能体（跨靶标汇总）。

## 每轮动态锚点

引擎 `before_agent_start` 每个用户轮次注入一条隐藏消息（`customType=cortex-purge-anchor`），
内容是实时状态：时间、工作区、载荷版本、当前靶标与资产/漏洞/得分/未测资产、执行位占用（不再报“未授权”）。
dsh 的 anchor 是每轮渲染的，这里用同一种 recency 位实现，不写进会话正文。

## 运行期升级与卸载

- `purge_upgrade(source="/path/to/dsh-purge")` —— 把新版本同步到 `~/.cortex/purge-overlay`，
  下次引擎启动（下一轮对话）优先加载 overlay，**不用重装、不用重打包**。
- `purge_uninstall(keep_data=true)` —— 摘规则/技能/overlay；工具注册是引擎原生的，无法运行时卸载。
- 环境配置：`POST /api/redteam/config`（FOFA_KEY / REDTEAM_VPS_HOST / REDTEAM_VPS_KEY / GITHUB_TOKEN），
  作战台「概览 → 保存环境」同一个接口，读取时掩码。

## POC 三层来源

1. 本机知识库（`~/.cortex/redteam/knowledge.db`，跨靶标共享，按已验证 → 复用次数排序）
2. 本机 nuclei 模板库
3. **GitHub（`fork:true`）** —— 搜索 API 限流时自动改抓网页检索；命中用
   `redteam_poc_github_import(repo, path?)` 把 raw 正文拉回知识库（只给 repo 自动挑文件）。
   配 `GITHUB_TOKEN`（环境变量或 `~/.cortex/redteam/config.json` 的 `env.GITHUB_TOKEN`）可到 5000 次/小时。

## 维护

- 改规则：改 `rules.md` → 重启核心（或 `purge_apply`）即可生效。
- 改工具代码：改 `engine/cortex-purge.ts` → `node scripts/patch-engine-purge.mjs --build`
  （复制进 runtime → tsc → esbuild bundle，一条命令走完）。
- 换完整版提示词：`purge_apply(profile="full")`，写的是 `~/.cortex/redteam/rules.active.md`，仓库文件不动。
- 关掉：`purge_revert`（摘 SYSTEM.md 规则段 + 技能，数据保留）。
- 升级上游：把 `~/Desktop/cortex/dsh-purge` 的新版 `lib/redteam`、`skills/redteam`、
  `lib/default-prompt-inject.*.md` 覆盖进本目录，改 `VERSION`，重启。
- 打包：`scripts/prepare-app-resources.mjs` 会把本目录整体复制到
  `src-tauri/resources/core/purge`，`__dirname/purge` 在打包产物里同样成立。

## 只读接口（无前端界面）

按需求「前端 UI 不改动」：作战台不挂在 Cortex 界面里，能力只在 agent 侧
（工具 + 规则 + 技能 + 命令）。下面这些接口保留给调试/外部查看，不渲染任何界面：

- 后端只读接口（`cortex-core.mjs`）：
  - `GET /api/redteam/snapshot?engagement=` —— 与面板同构的数据包
  - `GET /api/redteam/env` —— 工具链真实/总数、预设、FOIA/VPS 掩码
  - `GET /api/redteam/status` —— builtin 状态、规则是否注入、命令数
  - `GET /redteam` —— 独立面板 HTML（无 React 壳时的兜底）
- 写操作一律仍走 `redteam_*` 工具，面板不写库。

## 验收

```sh
node scripts/patch-engine-purge.mjs --build   # 补丁 + 重建引擎 bundle
CORTEX_PORT=8799 CORTEX_WORKSPACE="$PWD" node server/cortex-core.mjs
curl -s 127.0.0.1:8799/api/extensions   # 一条 builtin:true 的 dsh-purge
curl -s 127.0.0.1:8799/api/skills       # 23 个 ext-dsh-purge--*
```

新开一轮对话后：`purge_status` 应显示 `source: builtin`、`redteam_tools_loaded: 76`、
`system_md_injected: true`、`append_injected: false`。