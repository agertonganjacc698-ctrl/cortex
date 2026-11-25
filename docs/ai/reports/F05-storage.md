# F05 存储损坏保护：阶段交接

2026-11-26（Asia/Shanghai），执行者 f05_storage，来源任务卡 `tasks/F05-storage-corruption.md`。分支 `codex/phase1-production-hardening`，HEAD `73af954ca7902193825c1b9c207d1c49c485560d`；未提交，工作区另有 F02/F04/F06 和总控并行修改。本报告是局部实施交接，F05 未完成、未验收。

## 改动与证据

- `server/json-state-io.mjs`（SHA256 `be0a2c8ff120b18de783a20bea16abedb57bfeb5d9a1a098be6c121ed477a092`）：只在 ENOENT 初始化；读取/结构/格式/写失败给可识别错误和路径；保存前重新校验旧文件和序列化新文件，原子更新上一有效备份及目标，并同步文件与目录；显式恢复前保留坏原件。进程结束可能留下随机临时文件；目录同步失败可能发生在重命名之后，必须视为不确定而非假称未提交。
- `server/run-store.mjs`（含 F06 未提交变更的整文件 SHA256 `4c07f80736213d3c1c58c8843fb4141861ec4515bc59955e133bd8618865a456`）：只替换 import 和 loadRuns/saveRuns IO 段，保留顶层额外字段和 F06 unknown/verificationActions。未改 F06 状态段。
- `scripts/test-f05-storage.mjs`（SHA256 `e4d296b9dd713b58ca5281d9033bc7377634ade932af7428f12fc6fef7727c3b`）用合成数据对三类格式验证缺失、损坏、错误结构、注入读/写/rename 失败、保留备份、显式恢复和再次保存；runs 测试另用子进程在目标重命名前退出，验证原件、备份和遗留临时文件。conversation 包含 Bot 和墓碑，session-map 包含别名。注入故障不是操作系统权限真实复现；三类实际 Core 路由未接入，非端到端结果。
- `scripts/f05-recover-json.mjs`（SHA256 `c007fcd7a6f6d477bef744614991c3cfc78496c90aa89ecdd644d04ad796b052`）提供只读 inspect 与显式 restore；`reports/F05-recovery.md` 说明停止写入、恢复限制及保留坏原件。CLI 合成数据完成损坏诊断、备份恢复和坏原件字节核验。没有对真实用户数据执行恢复。

`node --check server/json-state-io.mjs`、`server/run-store.mjs`、`scripts/f05-recover-json.mjs` 均退出 0；隔离临时 HOME 下运行 `node --test scripts/test-f05-storage.mjs scripts/test-f06-retry.mjs scripts/test-run-engine.mjs` 退出 0：45/45，日志 `/tmp/cortex-f05-tests-final.log`。较早一次相同测试未设置隔离 HOME，测试源使用系统临时目录作为数据目录；未证明所有被调用代码没有访问 HOME，最终复验已隔离。`git diff --check -- server/run-store.mjs` 退出 0；全工作区 `git diff --check` 检出别人的 `scripts/cortex-runtime/engine.patch` 空白问题，未修改。

## 待接线与限制

Core 仍由 F02 独写，不能声称 conversations/session-map 已获保护。待总控移交后接 `readBotConversationFile`/`saveBotMessage`、session-map 读写、conversations GET/PUT/export、Goal 历史读取，保留墓碑、私有 Bot 和别名并把失败传到调用者。Core `get_state` 同时写 window key 和 stable alias；额外只读消费者 `server/session-search.mjs` 和 `server/extensions/cortex-siblings.js` 吞错，需明确诊断，避免静默伪称无历史。尚未验证实际权限、跨进程竞争、真实 Core HTTP、桌面、真实模型或断电；无跨进程事务/锁，恢复需先停止写入。首次创建前不存在上一版备份。测试通过不等于实现完成、候选验收或用户接受。

测试无持续服务；合成目录 `/tmp/cortex-f05-*`、日志及中断测试产生的临时文件保留，未清理用户资料。下一步由总控审计 helper 并协调 Core 所有权，再做三类端到端故障和回归；回退仅经总控对照 F05 改动逐段处理，不覆盖 F06 或恢复吞错行为。

## Core 接线与复验（后续交接）

总控确认 F02 冻结后移交 Core 存储段；本轮接 `readBotConversationFile` / `saveBotMessage`、session-map 读写、conversations GET/PUT/export 和 Goal 历史读取。GET/PUT 与 Bot 保留原数据结构、墓碑、额外顶层字段，坏库失败并经诊断反馈；Goal 非缺失读取失败向上传播。session-map 的 `get_state` 保存失败停止当前流并提示，不继续报告成功；`session-search.mjs` 和 `cortex-siblings.js` 不再把损坏映射作为空映射。Core 所有 F05 存储段已冻结供 F07 接手，未改其路由段。`server/cortex-core.mjs` 整文件快照 SHA256 `d9ddc1da47cdd75372370eabdd9ed48b0535d9ba35951fe38c0503753babb74f`（含 F02/F06 并行变更，不代表单独 F05）；其他快照：`server/session-search.mjs` `3099f0058101487385aa7f78d3c480564947fd099ea34f3226f3039664889259`、`server/extensions/cortex-siblings.js` `2a6eaab35ad3bb8f8f3dd9cd144b190fb367d81a80fede66b378a180249bfb675`、`scripts/test-f05-core.mjs` `f45aa9e6901f72cd4091672af096b4053c4abcf74430fc9b20ca8bf80ca26cd7`、`scripts/test-f05-storage.mjs` `d288c04ea43efbcd425e8a7a5fa2132e8da054f8ad7cbc1120e84da426633a7a`；run-store 整文件当前 `2e741185f5e9a393678d90604123a143b139b1469ed62b59fb74c8d017769f56`，与先前快照不同，含 F06 追加修改。

隔离 HOME/TMPDIR、`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f05-storage.mjs scripts/test-f05-core.mjs scripts/test-f06-retry.mjs scripts/test-run-engine.mjs scripts/test-session-search.mjs scripts/test-bots-private-store.mjs scripts/test-f04-chat-save.mjs`：退出 0，98/98，日志 `/tmp/cortex-f05-integrated-final.log`。真实子进程 Core 合成 HTTP 测试覆盖会话缺失、正常保存和前版备份、损坏/结构错误的 GET/PUT、真实文件系统 rename 失败、runs 损坏 GET/POST；保留坏原件，session-map 损坏阻断 WebSocket prompt。helper 单元测试覆盖三类注入读/写/重命名失败、恢复、一次 runs 进程中断；非三类均做真实进程中断或真实 OS 读权限故障。搜索损坏映射验证结构化失败。检查 `node --check` 三个 Core/搜索/扩展文件均通过；`git diff --check -- server/cortex-core.mjs server/session-search.mjs server/extensions/cortex-siblings.js scripts/test-bot-direct-chat.mjs server/run-store.mjs` 退出 0。

扩大回归曾 95/98：Bot 旧夹具缺 host 凭据、两个搜索扩展缺依赖 hook。按总控授权修改 `scripts/test-bot-direct-chat.mjs`（SHA256 `306d8ce82f3e93920ac7963d898b4327a4f02347f73bb8e27937e2b113a92cb0`），以合成 HOME 注册 host 凭据、合法 HTTP/WS 使用测试 helper，fake engine 精确响应 `cortex_set_turn_scope` 并回送 turnId；使用 runtime-deps hook 后搜索通过。进一步 98/99，唯一 Bot 测试保留原断言失败：旧 `bot-research::<scratch>::standalone` 映射指向已存在的 legacy transcript，当前 named Profile 使用 Profile workspace 查找 key，未命中旧映射，模拟回答 context 0 而非 1；日志 `/tmp/cortex-f05-integrated-3.log`。该测试在第一失败处停止，后续 Bot 场景未验证；按 [V04 历史补证](V04-bot.md) 此 scratch 键缺真实历史生产者证据，属于兼容夹具假设，既非新 F02 回归，也不能据此断言真实历史丢失；未删改断言或冒称通过。此前 95/98 日志 `/tmp/cortex-f05-integrated.log`。

补充独立真实 Core 生产者验证：`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f05-core.mjs` 隔离 HOME/TMPDIR 退出 0，2/2，日志 `/tmp/cortex-f05-core-map.log`；实际 `get_state` 写出 exact 和 stable alias，重连同窗口读取 exact，不同窗口不得回退 stable。此正例使用 Work 路径，尚未验证同 Profile Bot 从真实生产 stable alias 恢复及 sessionDir 外路径拒绝。

剩余：旧 Bot scratch 样例按 V04 保留历史证据，不做跨 workspace 自动迁移；真实桌面/候选/真实模型未验；对每类分别进行实际 OS 读权限失败和真实进程中断尚未执行。最终验证不覆盖并发多进程写或断电；rename 已成功但目录 fsync 失败时结果不确定，错误响应不代表目标一定未改变。测试 Core 和 WebSocket 已终止，无持续进程；测试合成数据和 `/tmp/cortex-f05-*` 日志/目录保留。未访问真实凭据、用户数据或模型。F05 仍待总控审计及未决 Bot 兼容，不标记用户接受。
