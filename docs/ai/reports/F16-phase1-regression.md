# F16 第一阶段回归：假引擎与 Plan 授权切片

2026-11-26（Asia/Shanghai）；执行者 `f01_tests`，来源 [F16 任务卡](../tasks/F16-phase1-regression.md)。分支 `codex/phase1-production-hardening`，接手 HEAD `0def385ce62ef1af14ee27bcb6212162b6d95e33`；工作区已有 F02/F05/F06/F07 及总控未提交内容，保留；本任务未改 Core/runtime、总控的 `verify-core`、共享状态、F06 duty 去重测试，也未切分支或提交。测试切片通过不等于第一阶段整体通过、原生候选或用户接受。

## 失败、原因与改动

- 总控原始全量日志 `/tmp/cortex-phase1-root-regression-1.log`：733 项、714 通过、19 失败。委派、双 Profile、Profile duty、Profile 禁外调、handoff 子任务及 F01 控制面黑盒的交互路径使用旧假引擎，只识别 prompt；F02 Core 等待 `cortex_set_turn_scope` 的匹配 ACK，导致 5 秒超时，且旧 F01 从交互引擎启动环境读取 token 不再正确。修正 5 个相关 `scripts/test-{delegation-constraint,dual-profile-handoff,profile-duty-isolation,profile-no-external-agents,handoff-child-no-external-agents}.mjs`、`scripts/test-f01-control-plane-auth.mjs`，新增 `scripts/test-support/fake-turn-scope.mjs`。假引擎只对有效 id、turn、三个随机 token、审批模式及完整 boundary 作匹配 ACK，更新该 turn 环境；短命任务执行器仍走原启动环境，不对生产认证开后门。F01 测试确认交互引擎启动时无 turn token、只在有效 ACK 后活动轮次获取 scope，并维持活动期间验证 Profile 内租约、跨 Profile 拒绝及关闭后撤销。已有外调禁止、A→B→A、授权、去重和其他业务断言未删除。
- 原日志中的 Plan guard/system 使用旧 `approved` 标记或全局 full 文件作为执行期授权；F02 要求该任务显式权限。修改 `scripts/test-plan-guard.mjs`、`scripts/test-plan-system.mjs`：旧布尔加 ask/全局 full 仍被拒绝，加入当前任务 full 的合法正例；Plan 只读优先且写入/MCP 等拒绝的原断言保留。
- 原日志其他失败包括 F06 pause/retry/unknown 效果、`test-plan-goal-logic.mjs` 的共享 Plan + pause、Goal live stream 的 pause；总控已交对应 owner，本窗口不改其源码或断言。总控的其他原始失败及最终集成结果以其报告为准。

## 复验

使用独立 `/tmp/cortex-f16-tests-NhhmzM/{home,tmp}`、自由端口、合成数据及假引擎，通过 `env -i PATH=... HOME=... USERPROFILE=... TMPDIR=... node --import ./scripts/runtime-deps-hook.mjs --test ...` 执行：

1. 5 个委派/Profile 测试及 F01 黑盒：退出 0，25/25；日志 `/tmp/cortex-f16-tests-NhhmzM/group.log`。随后新增交互引擎启动时无租约的显式断言，单独重跑 `scripts/test-f01-control-plane-auth.mjs`：退出 0，8/8，日志 `/tmp/cortex-f16-tests-NhhmzM/f01-final.log`；合成快照 `/tmp/cortex-f16-tests-NhhmzM/tmp/cortex-f01-tests-GtqeU8`，manifest 摘要 `e97a0faeb0bb0f97196cea998151c5641dfbb658a9a6db0a4baa1b64ffcb2080`。
2. `scripts/test-plan-guard.mjs scripts/test-plan-system.mjs`：退出 0，14/14；日志 `/tmp/cortex-f16-tests-NhhmzM/plan.log`。
3. 更改的已跟踪测试 `git diff --check` 退出 0；相关脚本 `node --check` 通过。以上 Core 输入 SHA-256 `91f062288507ac8a183f4c5e1d15e7622f4753fbd1ed875ca9df28119a34bd66`，F01 快照及执行后工作区一致；假引擎 helper SHA-256 `964db52d4c556440df14f29767bf2762314e35391f52cbf88d85570a399f01d7`。若总控或 F02 修改相关输入，必须针对最终快照复验。

## 边界与交接

为避免读取真实用户目录或凭据，测试子进程只收到白名单环境；未调用真实模型或付费 CLI，也未停止用户服务。测试自有 Core/假引擎进程均已退出；合成 HOME、快照和日志留在 `/tmp/cortex-f16-tests-NhhmzM/`，位置索引 `/tmp/cortex-f16-test-location` 保留供审计。本窗口不清理旧缓存。原生桌面、浏览器、真实模型、F03 OS 隔离以及其余全量回归未验证。下一步总控合并其他 owner 修复并以最终同版运行 `verify-core` 和必要定向检查；回退只撤销本报告、helper 和上述测试的本任务差异，不覆盖其他 owner 的未提交修改。

## Linux CI 夹具修正（5a7f541）

2026-11-26 接手 HEAD `5a7f54180203a550e5fc898260193ca45c168651`，保留他人未跟踪 `scripts/probe-f03-kqueue-tracking.c`。总控提供 Linux CI 失败原始日志 `/tmp/cortex-f03-ci-failed.log`，本窗口只调整七个指定测试：`test-f02-kanban-authority.mjs`、`test-f02-turn-authority.mjs`、`test-f05-core.mjs`、`test-f06-replan-guard.mjs`、`test-output-gate.mjs`、`test-handoff-child-no-external-agents.mjs`、`test-profile-no-external-agents.mjs`；未改生产源码、总控/其他 owner 测试或共享状态。

原夹具多个 `HOME=TMPDIR`、工作区位于 HOME 内，Linux Core 以 `os.tmpdir()` 创建隔离目录后命中宿主目录/工作区重叠拒绝；macOS Core 使用 `/private/tmp`，此前未暴露。新夹具在自己创建的合成目录中使用互不包含的 `home`、`work`、`tmp`，Kanban 明确传入测试工作区；未改变产品隔离策略或安全断言。

F06 原日志仅有 planning 未转 blocked，没有 Core stderr；为确认根因，使用 VM 执行工作区实际 `createEngineSandboxConfig` 函数的 Linux 分支与合成 HOME=TMPDIR，得到明确错误 `隔离临时目录与宿主目录或工作区冲突`，现场 `/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-f06-linux-branch-D7KcKe`。这是当前代码的受控分支复现，并非读取到原 CI 的错误输出；旧 CI 的 planning 失败与该机制关联但不伪称原 stderr 已证实。调整路径后仍保留未知效果、拒绝及迟到写入 guard，没有扩大等待。

macOS 上 Main ACP、独立外部 Bot、UI 租约的合法成功路径和命名 Profile / handoff 不得外调、零假 CLI 的断言不变；非 macOS 分支要求具体 `受限工具隔离当前仅支持已验证的 macOS 环境` 拒绝及零 ACP spawn，Bot 与 UI 也检验明确失败，撤销权限后继续拒绝；不跳过整文件。当前机器为 macOS，未实际运行 Linux，Linux 分支必须由后续 CI 证实。

使用 `env -i`、合成 HOME/TMP 运行 `node --import ./scripts/runtime-deps-hook.mjs --test` 加上述七个文件：退出 0、14/14，日志 `/tmp/cortex-f03-ci-fixtures-YKeAKm/test.log`；Core SHA-256 `2f9b27c1777178167c91a3affd36b294e57eab2e1216e056eb34b805b3e7e557`。七个测试的 `git diff --check` 退出 0。仅证明当前 macOS 定向切片，不代表 Linux CI 或 F03 整体通过；相关合成子进程结束，测试日志、独立临时目录留存。最终 Linux CI 及其他失败由总控与其余 owner 合并复验，回退仅限本节七个测试的本次差异。
