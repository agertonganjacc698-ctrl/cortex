# F07 真实输出交接

2026-11-26（Asia/Shanghai），执行者 f05_storage，来源 `tasks/F07-truthful-output.md`。分支 `codex/phase1-production-hardening`，接手 HEAD `0def385ce62ef1af14ee27bcb6212162b6d95e33`；F02/F05/F06 和总控的其他变更并行未提交。本任务未切分支、提交、修改共享 STATE 或其他人的权限/存储/核对段。Core 输出门禁段现冻结，交总控审计；测试通过不等于候选或用户接受。

## 实际修改

- `server/cortex-core.mjs`：取消关键词分类、已经流式输出后清空、隐藏 follow_up、强制“无禁区”重写和重写等待阻止完成。保留按单条消息的去重状态；正常增量、仅 `text_end` 和仅 `message_end` 的回退仍输出，`message_end` 回退计入非空输出，避免空回误判。保留空回、续写预算、超时、工具安全和角色设置；未改 delegation 责任门禁或其独立 `text_replace`。
- 删除已无 Core 或其他活动代码调用者的 `server/output-gate.mjs`，包括曾强制消除拒绝和伪称无禁区的指令。`scripts/test-output-gate.mjs` 的旧断言要求拒绝/能力边界触发改写，和本任务保留真实失败的验收冲突，因此改为实际 Core 的行为断言；正常流式与完成断言保留并扩充，不为通过删除。
- 指纹：`server/cortex-core.mjs` 整文件 SHA256 `dc3a2a5d51c7229c4d2bc504d9d0c5fb07027b7864fb71617a4f82552d5d7720`（含 F02/F05/F06 并行代码的快照，非 F07 单独差异）；`scripts/test-output-gate.mjs` `99073aa609a20e88407d62b5260c030541bd4a1231e34b8fef308e7312ec2a4a`。

## 验证

- `node --check server/cortex-core.mjs`：退出 0。`git diff --check -- server/cortex-core.mjs server/output-gate.mjs scripts/test-output-gate.mjs`：退出 0。
- 临时 HOME/TMPDIR 下 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-output-gate.mjs scripts/test-output-interaction.mjs scripts/test-live-transport.mjs scripts/test-answer-display.mjs scripts/test-answer-presentation.mjs scripts/test-turn-loop-guards.mjs scripts/test-f02-turn-authority.mjs`：退出 0，100/100；日志 `/tmp/cortex-f07-regression-final.log`。真实 Core、本机临时端口、合成引擎严格检查并确认 F02 `cortex_set_turn_scope` 的 id、turnId、三个 token，测试只读不足、失败工具事件、缺资料、成功、引用、自我纠正；均完整展示原文并正常 done，逐增量或 fallback 仅出现一次，无 `text_replace`，引擎仅收到 6 次用户 prompt、0 次 follow_up；失败工具事件以 failed 原样可见。旧 gate 策略会清空这些匹配词并隐藏重写。
- 早期第一次定向运行失败是测试假引擎将 Core 包装后的完整 prompt 当作原始短输入，因而返回 `unexpected follow-up`；修正为按用户输入结尾识别后复验通过。该过程未改产品代码以掩盖失败。

## 限制与下一步

`test-output-gate.mjs` 先前本就不在 `scripts/verify-core.mjs` 列表；应由总控/F16 在统一门禁中接入，不能声称此测试已进 CI。当前只验证合成引擎的协议事件及本机 Core，没有真实模型、真实工具权限故障、原生桌面或同版候选验收；不对任意模型真实表现作结论。测试进程和本机端口已关闭，合成目录及日志保留于 `/tmp/cortex-f07-*`（HOME 被置于隔离目录），无用户数据清理、模型调用或外部 CLI。若回退，只能在保留真实回答的前提下停用整理，不恢复强迫宣称能做/已做的输出门禁。
