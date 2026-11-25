# F03 Goal 验收命令隔离交接

2026-11-26（Asia/Shanghai），执行者 f06_retry。输入 HEAD `dbdc09779541d81be40bf765a1479c7817e585d1`，工作分支 `codex/phase1-production-hardening`；Core、runtime 和 helper 正由其他 owner 并行修改，未切分支或提交。

`server/run-verifier.mjs`：验收 shell 只从 Core 提供的 `commandSandboxScope` 取得精确 workspace、Profile、session、turn、hostHome/scratch 和只读/no_shell 上限；与 run 已有身份、规范工作区核对，显式 no_shell、缺 scope、授权回调缺失/拒绝/异常或隔离器不可用均在 F06 beforeCommand 前 blocked，不产生未知 action。宿主 `authorizeCommand(command)` 检查任务和 Profile 边界；不采用 criterion/model 字段作为授权。直接使用 `createMacToolSandbox` 返回规格调用受限 shell，固定网络 none，环境仅为 helper 构造值加既有固定 `CORTEX_RUN_VERIFY=1`；不继承凭据或文件描述符。成功回执及可信只读重试仍走原 F06 逻辑。进程组收到暂停/超时会先终止并等待 close，升级 SIGKILL，保留输出与时限状态。

总控额外授权 `server/run-executor.mjs` 的 onCommandResult 窄段：宿主报告启动前取消或 spawn 失败且没有 PID 的 `not_dispatched` 时，将完全匹配 action/attempt/version 的 unknown 更新为 not_dispatched；已启动后的失败、超时或取消仍 unknown。无错码、输出文字或模型自述能证明未派发。相关旧测试在宿主合成 scope 下继续运行，不支持 OS 明确断言 sandbox unavailable，不静默退为裸执行。

## 检查

- 合成 HOME、`env -i HOME="$TASK_HOME" PATH=/usr/bin:/bin F03_SYNTHETIC_PARENT_SECRET=synthetic-only-f03 node --test scripts/test-f03-verifier.mjs scripts/test-run-engine.mjs scripts/test-f06-retry.mjs`：macOS 上退出 0、47/47，通过日志 `/tmp/cortex-f03-verifier-regression-final.log`。真实 sandbox 子进程验证允许工作区写、readOnly 拒写、阻止合成 workspace 外密钥读取及后代读取、父环境哨兵和本机网络；还验证权限/范围/隔离器错误不派发、scope 不一致、启动失败无 PID、派发前 stop 以及暂停时普通子进程组退出。此处网络、凭据全部为本地合成数据。
- `node --check server/run-verifier.mjs`、`node --check server/run-executor.mjs` 与指定受控文件 `git diff --check`：退出 0。未经实际 Linux 环境运行；测试有不支持平台明确 blocked 分支，仍需 Linux CI 核验。使用隔离器的普通进程组与普通子进程已验证；主动脱离进程组的异常后代/平台实现差异尚未独立证明，不能扩大表述为所有可能后代已验证。
- 并行 Core owner 回报其合成数据 `node --test scripts/test-f03-host-goal.mjs` 通过，验证真实 Core 的允许命令、no_shell 与 blockedCommands；这是对方的运行结果，后续总控仍须在最终同版复验。
- 额外运行 `test-run-authorization.mjs` 与 `test-kanban-goal.mjs`：29 项中 26 通过，三项授权测试旧夹具未传宿主 sandbox scope 而 blocked，日志 `/tmp/cortex-f03-verifier-compat.log`；已通知总控分配测试 owner 适配，不能据此声称全回归通过。此是隔离接入引起的测试契约变化，不删断言或降级隔离。

新增 `scripts/test-f03-verifier.mjs`，适配 `scripts/test-run-engine.mjs`、`scripts/test-f06-retry.mjs` 命令夹具；未修改共享 Core/runtime/helper。受影响产品场景为 Goal 命令验收，Mac 上默认禁网，不支持环境和无 host scope 时会阻断；真实联网验收若需要，须后续通过明确宿主授权设计，不自动开放。测试日志与合成 `/tmp/cortex-f03-*` 保留，测试服务/子进程已退出；无真实模型、凭据或外部付费工具。未进行整版集成、原生候选或用户验收；最终版本请总控结合 Core owner 和 F03 其他入口、Linux CI 审计。回退本片只允许保留至少等价隔离与 F06 unknown 防重放，不能退回宿主裸 shell。

## 脱组管道截止与兼容复验

总控指出后代可 `setsid` 脱离进程组并持有 stdio，等待 close 可能无限阻塞；据授权追加有界管道关闭：暂停/超时先 TERM，1 秒后 KILL 原进程组，2.5 秒后若仍未 close 则销毁读取管道并返回 `cleanupIncomplete` 与 aborted/timedOut，执行效果仍 unknown，包含宿主证明只读时也不自动重试。这个截止仅防止无限等待，不能证明脱组后代已退出；用户/总控须按 unknown 流程处理。合成测试包含真实 detached 后代持有管道的低层反例和真实 macOS 隔离命令的脱组反例：有界返回、cleanupIncomplete、重试次数 1；测试按 PID 停止自己创建的合成子进程。普通子进程组取消仍单独通过。

总控授权适配 `scripts/test-run-authorization.mjs` 的三项旧正例：提供合成宿主 scope 和授权回调，在 macOS 保留真实 full/smart 写文件及无凭据、`CORTEX_RUN_VERIFY=1` 断言，不支持平台明确检查阻断。最终合成 HOME/env -i：`node --test scripts/test-f03-verifier.mjs scripts/test-run-engine.mjs scripts/test-f06-retry.mjs scripts/test-run-authorization.mjs scripts/test-kanban-goal.mjs` 退出 0，78/78，日志 `/tmp/cortex-f03-verifier-regression-final.log`；之前 26/29 为 scope 适配前记录。语法和受控文件 diff check 均通过。此前 47/47 数量属于截止修复前快照。真实 Linux CI、原生候选和用户验收仍未执行。
