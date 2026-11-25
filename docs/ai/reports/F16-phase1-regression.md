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
