# 「整理项目目录结构说明」目标与约束分析

整理对象：`/Users/zy/Desktop/cortex`（Cortex 桌面应用，自身即当前工作区）
分析日期：2026-11-24
性质：目标澄清文档，非最终交付物；最终目录说明将在后续步骤产出（建议 `docs/PROJECT-STRUCTURE.md`）。

## 1. 目标

产出一份与实际代码一致、可被人和后续开发 Agent 共用的项目目录结构说明，内容包括：

1. 顶层目录逐个说明「是什么、属于哪一层、是否入 Git、是否可清理」。
2. 应用代码按层次展开：前端（React）→ 本地服务（Node Core + 扩展）→ 桌面壳（Tauri/Rust）→ 运行时依赖（vendored runtime）→ 交付与产物（dist/release/src-tauri/target）。
3. 标注每层的入口文件、关键子模块职责、典型改动落点。
4. 指明「规划/历史文档」与「当前有效文档」的区分，避免后来者读错权威来源。

验收：人工确认结果符合预期（唯一验收条件，不自行增减）。

## 2. 范围

**纳入**

- 顶层 20 余个目录与关键根文件（`package.json`、`vite.config.ts`、`tsconfig*.json`、`index.html`、`.gitignore`、`README.md`、`data.db`）。
- `src/`（109 文件）：`components/`、`lib/`、`store/`、`types/`、`styles/`。
- `server/`（128 文件，不含依赖）：`cortex-core.mjs` 等业务模块、`extensions/`（14 个引擎扩展）、`purge/`、`fujiang/`。
- `src-tauri/`（436 文件）：`src/`（`lib.rs`、`main.rs`、`workbench_terminal.rs`）、`capabilities/`、`tauri.conf.json`、`icons/`、`resources*/`。
- `runtime/`（8929 文件）：Pi 上游运行时，`packages/*` 与 `apps/*`。
- `scripts/`（89 文件）：构建、打包、端到端与 `test-*.mjs` 单元测试。
- `docs/`（42 文件）与 `docs/ai/`（任务、报告、契约）。
- 产物/缓存类：`dist/`、`release/`、`src-tauri/target/`、`node_modules/`、`.logs/`、`.cache/`、`.pnpm-store/`、`output/`、`data.db`。

**不纳入**

- 逐文件级 API 文档、源码逐行解读。
- 重构、搬迁目录、删除文件、修改 `.gitignore` —— 本目标只做「说明」，不动代码结构（若发现必须修的缺陷，走末尾 DISCOVERED_TASKS 上报，不在本目标内动手）。
- 第三方依赖内部实现（`node_modules`、`runtime/node_modules`、`server/purge/node_modules`）。

## 3. 约束

| 约束 | 事实 | 对说明的影响 |
| --- | --- | --- |
| Git 只跟踪 109 个文件 | `git ls-files` = 109；`git status` 有 229 个 `??`、86 个 `M`、4 个 `D` | 不能写「已纳入版本管理」；说明中必须区分「在工作区存在」与「被 Git 跟踪」 |
| `runtime/`、`dsh-purge/` 被忽略 | `.gitignore` 明确列出 | 需说明它们是 vendored/上游源，升级方式与业务代码不同 |
| 体积巨大 | `runtime` 797M、`node_modules` 418M、`release` 3.0G、`src-tauri/target` 3.1G | 说明中必须标注「可再生/可清理」，避免后来者误当源码 |
| 双入口启动 | `node server/cortex-core.mjs`（`core:server`）与 `vite`（`dev`）/Tauri | 需讲清「前端开发实例 → 本地 Core → 引擎子进程」的启动链 |
| 运行期数据不在仓库 | `~/.cortex`（sessions、skills、redteam、profiles） | 目录说明必须点明「仓库内 ≠ 运行时全部」，否则会漏一半系统 |
| 文档存在多版本 | `docs/` 有 AGENT-REFORM-*、CORTEX_*、ADAPTATION-* 等多份规划稿；`docs/ai/STATE.md` 记录当前状态 | 需给出权威文档优先级，否则说明本身会误导 |
| 存在空目录 | `src/components/pipeline/` 0 文件 | 列为待确认项，不臆测用途 |

## 4. 关键假设

1. 「目录结构说明」的读者是接手改造的人/Agent，因此重点在「改哪里、别碰哪里」，而非百科式罗列。
2. `server/purge/`、`server/fujiang/` 属内置融合载荷，与主业务解耦，说明中单列一节，不混入核心架构描述。
3. `release/`、`dist/`、`src-tauri/target/` 是构建产物，不作为结构主线；只在「产物与清理」章节出现。
4. `data.db`（根目录 40K）按「历史/调试残留」处理，先标注待确认，不直接判定为运行时数据库（运行时数据在 `~/.cortex`）。
5. 不修改任何代码或目录，只新增 Markdown 文档。

## 5. 待确认问题（后续步骤可一并写入文档）

1. `src/components/pipeline/` 空目录是占位还是废弃残留。
2. 根目录 `data.db` 是否仍被任何代码读写（`rg "data.db"` 核实）。
3. `.claude/`、`.playwright-mcp/`、`.pnpm-store/` 是否属于个人环境残留，文档中标注为「本机环境，不入交付」。
4. `release/archive/`、`release/ordinary/` 的保留策略归谁决定。

## 6. 本步骤已完成的工作与证据

执行命令与结果：

```
find . -maxdepth 2 -type d -not -path '*/node_modules*' -not -path '*/.git*'    # 顶层结构
for d in src server scripts runtime src-tauri docs public dist release dsh-purge output; do
  find $d -type f -not -path '*/node_modules/*' -not -path '*/target/*' | wc -l; done
  # src 109 / server 128 / scripts 89 / runtime 8929 / src-tauri 436 / docs 42 …
du -sh runtime node_modules dist release src-tauri/target server src docs scripts dsh-purge
  # 797M / 418M / 12M / 3.0G / 3.1G / 9.5M / 2.3M / 624K / 1.9M / 3.9M
git ls-files | wc -l        # 109
git status --porcelain | awk '{print $1}' | sort | uniq -c   # 229 ?? / 86 M / 4 D
git ls-files server          # 只有 cortex-core.mjs 与 extensions/cortex-subagent.js
ls src/components/*/         # pipeline 为 0 文件
```

产物：本文件 `docs/PROJECT-STRUCTURE-ANALYSIS.md`。

## 7. 下一步建议（在本目标内）

1. 核实第 5 节 4 个待确认问题（只读命令即可）。
2. 产出 `docs/PROJECT-STRUCTURE.md`：顶层目录表 → 五层架构（前端/服务/桌面壳/运行时/产物）→ 典型改动落点 → 文档权威索引 → 清理与可再生清单。
3. 交付前用 `find`/`git ls-files` 抽样复核文中数字，避免写入过期结论。
