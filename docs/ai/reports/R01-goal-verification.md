# R01：Goal 弱验收修复记录

2026-11-26 约 01:45–01:52（Asia/Shanghai）· R01 实施窗口 · [任务卡](../tasks/R01-goal-verification.md)。初次实施及后续版本绑定补充均已受控测试，**待总控独立审计；不等于候选验收或用户接受**。

## 输入与改动

工作区 `/Users/zy/Desktop/cortex`、`codex/v01-v05-verification`、HEAD `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。接手时其他窗口的 AGENTS、共享文档、任务卡及报告已有未提交改动，未覆盖；两处业务源码无原有 diff。未切分支、提交或推送。

- `server/run-verifier.mjs`：既有 `deliverable_ready` 的任务、文本长度和关键词未通过仍 failed；通过只表示交付文本就绪，返回 manual，不再自动 passed。保留类型、原证据和授权指纹，覆盖活动及恢复后重新验收的旧记录。
- `server/cortex-core.mjs`：Goal 规划提示优先使用现有文件/命令强标准，对不能可靠自动判断的结果使用 manual；空验收回退使用 manual。用户提供的标准仍优先，未增加启动审批。
- `scripts/test-conversational-goal.mjs`：保留执行、作用域及恢复断言，将原先充分长度自述即 completed 的期望改成 awaiting_review：该旧期望与 B05/D010 的成果验收冲突；增加检查状态与已执行任务断言。
- `scripts/test-run-engine.mjs`：检查缺失/错误文件与弱项并存时不可由人工批准覆盖强条件失败，正确文件强条件通过。
- `scripts/test-goal-live-stream.mjs`：在隔离 Core 和受控 JSONL worker 下，从 HTTP 创建弱条件/空回退 Goal，核对无启动审批、自述无文件时最终人工验收、批准和驳回，以及修改/取消后旧验收请求遭拒。
- `scripts/verify-core.mjs`：纳入上述聊天 Goal 与 HTTP 回归入口。

首次交付的历史 SHA-256（追加修改后的最新值见文末）：`run-verifier.mjs` `bdc2febca2a678b8aa653f539888558d18bcc74e72a0dd436bd528e123aa5e5b`；`cortex-core.mjs` `6378c99c6aa6154fbb8fc0477ccd872fde19857433bb5cce9a9c0b18873a3bf3`；测试依次为 `e914bb7626cdb4371f2c9eee3187d18fdd94ab4fd34b24acbdb8d0a4c8f5f593`（conversational）、`b74ca717b4d4a47a60bcfed9be0942fc8245861b64606f6fa6953cf5c04b3491`（run-engine）、`adee5d8b05f8d12e125d94758d7c12c3f8ba5f51ff15d32e5f5064563691a58e`（live-stream）、`b791ac14e3ea5885dc318c1f596c80955195864e2a52571a83089574206e49f5`（入口）。

## 验证

独立副本 `/tmp/cortex-r01-20261126/source` 从 `/tmp/cortex-v02.lzUNguQV/source` 复制，V02 已记录 5066 项基线一致、隔离安装及 `scripts/ci/prepare-runtime.mjs` 的锁定 runtime 构建；本次复用该准备成果，允许差异为隔离依赖、构建 runtime 及其 CI loader 准备补丁，然后仅同步上述六个本任务文件。未修改 V02 现场或 V01 restored，未并发重建 runtime。所有测试使用 `env -i`、专属 HOME/TMPDIR、随机本地端口及模拟 worker，不调用真实模型或外部 Agent。

- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-run-engine.mjs scripts/test-conversational-goal.mjs scripts/test-goal-chat-review-api.mjs scripts/test-run-profile-scoping.mjs scripts/test-goal-live-stream.mjs`：退出 0，51/51，`/tmp/cortex-r01-20261126/logs/targeted.log`。覆盖旧弱记录、暂停恢复、强检查正反例、跨 Profile review 拒绝、受控 HTTP 启动与批准/驳回。
- 增补修改/取消迟到 review 后单独重跑 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-live-stream.mjs`：退出 0，1/1，`logs/http-retest.log`。目标编辑至 v2 后清除 verification 并暂停，旧 review 返回 409；取消后 review 返回 409。原有 run-engine 测试另覆盖规划暂停时迟到 verifier 丢弃及取消运行状态。
- 最终 `npm run verify:core`：退出 0，652/652，`logs/verify-core-final.log`；包含新增两个入口。`git diff --check` 退出 0。未改前端源码，无需额外前端构建。另运行 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-chat-review.mjs`：退出 0，2/2，`logs/review-ui.log`；聊天 review 按 check.status 识别 manual。

## 首次交付时的未满足项（现已按文末补充修复）

当时现有 `/api/runs/:id/review` 接口未要求或检查请求所见的 goal/plan version，写入条件仅检查当前状态为 `awaiting_review`。因此目标修改后已暂停时拒绝旧请求已验证，但旧确认在**新版再次进入 awaiting_review 后**能否被识别并拒绝未满足；静态检查显示该接口没有足够的版本绑定来保证这一点。该路由及 UI 协议当时不在本卡允许写入范围，未擅自扩展。总控复现后已追加授权；见下文。未验证同版原生候选、真实模型、桌面交互及用户接受；人工驳回自动返工未纳入。

无本任务持续测试服务或端口，进程检查无匹配；临时副本、专属 HOME/TMPDIR 和日志保留供审计，部分测试自身清理了夹具；未清理用户缓存、聊天或旧构建，未替换 App。回退仅逐项撤回上述六个文件的本任务 diff 及本报告/任务卡记录，避免覆盖共享文档；总控核对后再决定集成。

## 追加修复与复验（2026-11-26 约 01:55–02:01）

总控在 `.cache/v00-audit-20261126/review-version-0nGzQ9/` 独立复现 v1 review 错误完成 v2。追加范围内，Core review 现要求请求携带用户所见 goalVersion、planVersion 和完整 verification 快照；读取请求体后重新获取当前 Run，核对原始及当前快照，并在 `updateRunIf` 中再次核对，任一不符或缺少绑定返回 409 并提示刷新。精确快照也使同毫秒、部分验收或检查内容改变不可被旧结果覆盖。聊天 RunPanel 发送当前显示 Run 的绑定；看板规范化保留完整验收快照和目标版本，由 Drawer 通过 `reviewRun` 发送。旧无绑定请求不能自动通过，历史记录读取未更改。没有新增启动审批、数据库或自动返工。

沿用 `/tmp/cortex-r01-20261126/source`，只同步本轮源码/测试，未重建 runtime；隔离 HOME、TMPDIR 与空白凭据环境同上。实际命令与结果：

- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-chat-review-api.mjs scripts/test-goal-live-stream.mjs scripts/test-run-profile-scoping.mjs scripts/test-run-engine.mjs scripts/test-conversational-goal.mjs`：退出 0，51/51，`logs/review-binding-targeted.log`。真实隔离 HTTP 覆盖 v2 待验收拒绝 v1 和无绑定、当前批准/驳回、修改及取消的迟到请求、强条件与跨 Profile。
- 当时的 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-chat-review-api.mjs`：退出 0，1/1，`logs/review-binding-race-final.log`。实际仅覆盖请求体读取时修改目标及顺序部分验收；此前误报了另两例，见下方纠正记录。
- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-chat-review.mjs`：退出 0，3/3，`logs/review-client.log`。对聊天和看板组件接线进行源码断言，实际调用并捕获看板客户端请求验证版本、完整快照和 Profile；并非桌面点击测试。
- `npm run build`：退出 0，`logs/review-binding-build.log`；TypeScript 与 Vite 通过，Vite 报大于 500 kB 的包体积警告。生成的 dist 留在隔离副本，未替换安装 App。
- 当时 `npm run verify:core`：退出 0，656/656，`logs/review-binding-core-final.log`，包含两个 review 测试入口，但不包含后来补入的两例；`git diff --check` 退出 0。

最新 SHA-256：

| 文件 | SHA-256 |
| --- | --- |
| `server/run-verifier.mjs` | `bdc2febca2a678b8aa653f539888558d18bcc74e72a0dd436bd528e123aa5e5b` |
| `server/cortex-core.mjs` | `bbd406acb60cc1fe20c7b400d6a7f4a942dd18e6ed92fa40ecdc67ca35f074cf` |
| `src/components/chat/RunPanel.tsx` | `151c06a32b9b295449842d662cc7a9303fb68e374710c59740768cd03d4052cc` |
| `src/lib/kanban.ts` | `9d76b192faa48f7b0cbe6b7ecbc83844889b82a0ce156bfe954899610f1c86f2` |
| `src/components/kanban/KanbanCardDrawer.tsx` | `d80b79dce44912c005fa5628dd8b9ee3f438344a5b8ca5b370f63f3dfdab9216` |
| `scripts/test-conversational-goal.mjs` | `e914bb7626cdb4371f2c9eee3187d18fdd94ab4fd34b24acbdb8d0a4c8f5f593` |
| `scripts/test-run-engine.mjs` | `b74ca717b4d4a47a60bcfed9be0942fc8245861b64606f6fa6953cf5c04b3491` |
| `scripts/test-goal-live-stream.mjs` | `3439a723089a6dd2ba62944233c6b16bed4da7ac0cdeb79d94cb00535a408dbe` |
| `scripts/test-goal-chat-review.mjs` | `a8b200776e876bba4d004b4542767c7cf1e89b3b61540e1dec3fe4f66722c1b6` |
| `scripts/test-goal-chat-review-api.mjs` | `22048cebeda452f172d6bc5c92781f97f04d21b33d06fc3ddf8b04e27b04c801` |
| `scripts/verify-core.mjs` | `7ed1c151d023353c67a3b1c2183a893dde9d9a96a06ce137f1d8dd063f1bc30b` |

未验真实模型、原生候选和桌面点击/用户接受；聊天请求参数为源码级断言，看板参数为受控客户端调用。无本任务残留测试进程或端口；独立副本及日志保留。未提交/推送、未写共享文档、未清理用户数据或替换 App。回退逐项撤销本报告所列源码与测试的 R01 diff（含追加 UI 接线），不覆盖他人改动；下一步交总控独立审计及集成。

## 测试覆盖纠正（2026-11-26）

总控指出报告和最终文件不一致，核对属实：旧版 `0a1fc554...` 的 `partial` 为顺序请求，没有相同时间戳内容变更独立测试；旧日志只证明旧测试通过。原因是执行窗口先在隔离副本用相对路径编辑，随后误从共享工作区复制旧文件覆盖了该副本，未复核最终内容便误报。原日志保留，不再把它当成上述两例的证据。

现已在共享授权测试 `scripts/test-goal-chat-review-api.mjs` 补入两例并复制到独立副本，双方 SHA-256 均为 `22048cebeda452f172d6bc5c92781f97f04d21b33d06fc3ddf8b04e27b04c801`：一条 review 已发送部分请求体时另一条先完成部分验收，前者随后返回 409，已通过项保留，刷新后的其余项可通过；另在专属测试 store 中更改检查证据而保留验收时间戳和版本，旧快照返回 409，更新证据保留。请求体等待以测试中的 100ms 控制；不声称验证了生产调度的所有时序。

在独立副本使用专属 HOME/TMPDIR 和 `env -i` 运行 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-goal-chat-review-api.mjs scripts/test-goal-chat-review.mjs`，退出 0，4/4，日志 `/tmp/cortex-r01-20261126/logs/review-audit-correction.log`。按总控要求未重跑完整核心套件；最终混合版本核心回归由总控执行。重新对照上表全部 11 个文件，共享仓库 SHA-256 与表一致；隔离副本这 11 项也一致。共享目录新增的 R02 `server/run-executor.mjs` 等改动不属于 R01，未同步到本任务副本或修改。没有重建 runtime 或调用真实模型。
