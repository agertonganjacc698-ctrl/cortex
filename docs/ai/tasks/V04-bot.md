# V04 Bot 任务与条件后台

类型：任务来源及生命周期核验；状态/负责人见 [STATE](../STATE.md)。执行模型：GPT-6.1 Terra High。依赖 V01 内容基线。验收：B06、B11。

## 已定行为

本轮固定产品提交 `f6a838a`，按 [V01 报告](../reports/V01-baseline.md) 与 [基线索引](../baselines/v01-2026-11-26.json) 恢复自己的隔离目录。先读任务状态与退出链路，重构建由总控错峰放行。活动仓库只写本卡与本报告，不切换共享分支、不改业务源码，不操作用户正在使用的 App。

Bot 有自己的页面，只处理用户安排的即时、定时或明确配置的事件任务。手动打开 App 后启动；有有效任务时退出 App 保留后台，没有任务一起退出，最后有效任务结束/取消后收尾。等待不调用模型，不加系统登录启动项，不强制唤醒电脑。现有孤儿进程的 30 秒检查不是产品自动退出规则。

输入：[导图对齐](../reports/MINDMAP-ALIGNMENT.md)、历史 [T008](../reports/T008-gemini.md)。源码：`src/components/bots/BotsPage.tsx`、`RoomTasksPanel.tsx`、`src/lib/bots.ts`、`src-tauri/src/lib.rs`；`server/bots.mjs`、`bot-rooms.mjs`、`bot-external-turns.mjs`、`bot-admission-guard.mjs`、`room-tasks.mjs`、`desktop-core-manager.mjs`、`cortex-core.mjs`。只写本卡报告及隔离验证材料。

## 步骤

- [ ] 列出任务如何安排、启用/禁用、取消和完成，各状态的权威存储、拥有者和授权点。区分运行中任务、等待定时/事件任务、已完成/禁用任务及无任务的普通聊天，不用“Core 进程活着”推断任务存活。
- [ ] 检查普通私聊、群聊/群任务、定时、事件是否真正经过准入与幂等处理；核对 catchup scan/claim/complete 谁触发、jobs 从哪里来、重启后是否继续。存在 API 或队列测试不等于自动执行已接通。
- [ ] 读隔离设置后运行现有受控测试。退出码和每项结果实际记录，不能只抄历史总数。

```bash
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-bots.mjs scripts/test-bots-tasks.mjs scripts/test-bot-admission-security-review.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-bot-direct-chat.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-desktop-core-upgrade.mjs
```

最后两条会启动隔离 Core；升级测试只证明其实际断言，不证明 Bot 退出策略。缺 macOS/运行环境时记录未验，不用跳过数充当通过。

- [ ] 追踪页面/WS close 到 abort、引擎回收、任务状态回写；区分普通交互回合与已安排的持久 Bot 任务。指出需要保留的任务所有权和结束后回收责任。
- [ ] 在隔离候选中验五种状态：无任务退出；运行任务退出后继续；等待定时/事件时保留；最后任务完成/取消后退出；休眠恢复同一触发只执行一次。窗口关闭和 App 退出分别记录，不能用前者替代后者。
- [ ] 记录等待期间模型调用次数，以及 CPU/内存采样条件；确认无无界轮询、补跑或并发放大。没有业务基线前不承诺任意资源阈值。
- [ ] 验授权撤销、重复事件、旧事件超期、重启后的当前尝试；失败保留进度和原因，不擅自重新安排用户未指定的工作。

## 输出与切片

`docs/ai/reports/V04-bot.md` 应包含入口/状态源矩阵、真实退出时序、未验条件及最小修复卡。PR5A 管身份和任务授权；PR5B 管已安排触发、去重与恢复执行；PR5C 管任务脱离页面和条件后台。能复用的现有 Core/队列保留，不新增一套后台 Agent 平台。

不关闭用户正在工作的应用、不结束他人服务、不安装登录启动项；休眠场景用可控恢复回放先查逻辑，真机验收再安排不会影响用户工作的窗口。

## 执行交接（2026-11-26）

V04 首轮核验已交 [报告](../reports/V04-bot.md) 待总控审查，固定产品 HEAD `f6a838a`；独立快照 `/tmp/cortex-v04.InYjQ22M/source` 校验 5,066 项、零差异。未改产品源码或共享文档。报告记录 B06/B11 身份/状态矩阵、实际命令及失败日志、条件后台与补跑/事件去重的 P1 候选及最小复验。35 个模块测试通过，群任务、私聊和升级测试因隔离依赖不完整未通过；未安装或重构建。原生候选、实际 App 退出/休眠、真实模型及资源采样未验；无遗留测试进程。待总控审计、放行依赖后重测，不代表候选或用户接受。

总控随后放行隔离根依赖安装，冻结锁文件安装退出 0；重跑模块 47/47、升级 9/9 通过，私聊原测试旧上下文恢复断言失败，诊断和日志见报告。runtime 重构建、原生候选仍未验；无遗留测试进程。

补证：可见 Git 历史未证实 named Profile Bot 曾写出测试的旧 scratch stable key；原测试失败为可复现的兼容性假设，暂不能认定真实用户上下文丢失或要求宽泛迁移。历史提交、当前生产者/消费者和限定回归建议见报告“旧 Bot 会话键的历史补证”。只读核查，无新增进程或产品代码变更。
