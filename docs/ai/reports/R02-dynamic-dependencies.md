# R02 动态必要子任务依赖

2026-11-26（Asia/Shanghai）· R02 窗口 · [任务卡](../tasks/R02-dynamic-dependencies.md)。实现与定向验证完成，待总控审查；不代表总控验收、同版候选或用户接受。

## 输入和改动

活动仓库 `/Users/zy/Desktop/cortex`，分支 `codex/v01-v05-verification`，HEAD `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。接手时 `server/run-executor.mjs` 无未提交差异，SHA-256 `3587528bb01ea1beb1357c7cfa2af28d728c324b4a2a686018eeb8826652cd21`；R01 正在修改其他源码及既有测试，未覆盖或带入本任务测试副本。

`server/run-executor.mjs` 只改变动态追加段：新发现任务仍依赖发现它的步骤；将所有新任务 ID 添加到**尚为 pending 且直接依赖该步骤**的原任务。其他分支、已开始或已完成任务不改；间接下游通过原有依赖链等待。递归发现时同一规则再次作用于当前直接下游；保留原有上限、去重、失败、取消和授权路径。未引入调度器、数据库、字段、依赖或验收改动。

新增 `scripts/test-dynamic-task-dependencies.mjs`，使用临时目录、真实 Run store/executor 与合成 worker，不调用真实模型。活动仓库最终文件 SHA-256：执行器 `dfd00eb2b08a47dbb7e6c84591d93dac45bc37535e746c13a7e6fe2d143ca768`；新测试 `6c8d351e5ad42e0843c58d0c915d37eb60832dde25b8a18fbe2c9f5926715caf`。`cmp` 校验与通过测试的隔离副本一致。另只追加本任务卡和新建本报告；无提交或推送。

## 验证

实施副本 `$R02=/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-r02-work.2ie53Vx0`：从 V03 已核验且完成依赖/runtime 准备的固定快照以 `cp -cR` 复制，执行器初始哈希与活动仓库一致，未新增安装或重构建。独立 HOME/TMPDIR，`env -i` 不继承凭据。测试运行目录 `$R02/source`：

1. 未修改执行器时 `node --test scripts/test-dynamic-task-dependencies.mjs` 退出 1（`$R02/logs/red.log`）：原复现实际顺序为 discover → summary → evidence → 自动修正，5 项关联断言失败、上限/去重 1 项通过；证明回归能够捕获原问题。
2. 实现后以 `env -i PATH="$PATH" HOME="$PWD/../home" USERPROFILE="$PWD/../home" TMPDIR="$PWD/../tmp" node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-dynamic-task-dependencies.mjs scripts/test-goal-system.mjs scripts/test-run-engine.mjs` 退出 0，44/44 通过（`$R02/logs/related-final.log`，`related-final.exit` 为 0）。其中新测试 7 项：
   - 原复现按 discover → evidence → summary 执行，汇总文件实际含 `COMPLETE`，强文件验收通过且无自动返工。
   - 两个直接下游等待多个新任务及其递归新任务；去重有效，依赖图无环；独立分支、间接下游原依赖不变。
   - 子任务连续失败达到原两次尝试上限，Run blocked、汇总不执行。
   - 暂停后恢复重新执行中断步骤，迟到发现结果丢弃；取消时迟到发现结果不写入、汇总不执行。
   - 总任务 16 项、单次最多 4 项的既有限额和去重保留；已完成直接下游不改依赖、不重复执行。
3. `git diff --check -- server/run-executor.mjs scripts/test-dynamic-task-dependencies.mjs` 退出 0；`cmp` 两个实现文件退出 0。新文件为未跟踪文件，`git diff --check` 不单独覆盖其内容；已由 Node 执行验证。

这些是隔离受控测试，未将 R01 正在修改的 verifier/Core/UI 合入；不证明真实模型、完整桌面候选或整套集成通过。最终混合快照核心门禁和入口接线由总控负责。

## 交接

无遗留本任务进程或服务。`$R02` 内为本任务可回收的隔离源码、继承的 V03 依赖/runtime、合成测试目录及日志，保留供审计；无真实用户数据。下一步总控审查依赖逻辑、合并 R01/R02 并执行完整混合快照门禁。回退仅将执行器的上述动态追加段还原并移除本任务新测试、本报告及本卡执行记录；不得 reset/clean 或覆盖其他并行变更。
