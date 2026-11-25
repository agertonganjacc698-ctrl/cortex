# V05 上下文与学习闭环

类型：实际入口与经验闭环核验；状态/负责人见 [STATE](../STATE.md)。执行模型：GPT-6.1 Terra High。依赖 V01 内容基线；成果复用 V02/V03 的可核验记录。验收：B02、B07、B03。

## 目标与边界

本轮固定产品提交 `f6a838a`；领取后按 [V01 报告](../reports/V01-baseline.md) 与 [基线索引](../baselines/v01-2026-11-26.json) 恢复自己的隔离目录。只写本卡/本报告和隔离验证材料，不切换共享分支或改业务源码。V02/V03 未验的模型效果不得由本窗口推定通过；已明确的效果缺口与仅缺验证分开记录。

每个执行身份获得任务所需的授权资料；完成或终止任务能形成经验证、可使用和可回退的经验。Profile 只要求数据/记忆/权限隔离，复用现有存储。失败记录可以形成教训，失败输出不能冒充正确知识。

输入：[导图对齐](../reports/MINDMAP-ALIGNMENT.md)、[T007](../reports/T007-gemini.md)、PR2A2 的上下文子集证据。源码：`server/cortex-core.mjs`、`profile-handoff.mjs`、`memory-store.mjs`、`memory-autodream.mjs`、`learn.mjs`、`skill-curator.mjs`、`prompt-segments.mjs`、`context-compaction-controller.mjs`，以及实际调用到的 runtime 源码（先读其 AGENTS）。只写本卡报告及隔离验证材料。

## 步骤

- [ ] 按普通对话、Goal、Profile 交接、Subagent、Bot 私聊/群聊、定时执行逐项追踪上下文：身份、系统约束、专业能力、当前任务/会话、相关记忆、项目知识、授权交接材料、排序/去重/压缩、预算、最终执行器。
- [ ] 每一项记录真实生产者、调用点和作用域；没有装配证明就写未确认。优先复现“缺少已授权资料而无法完成”或“拿到别的 Profile 私有资料”，不先统一重写全部 Prompt。
- [ ] 读隔离设置后运行相关受控测试，保存输出。压缩涉及忽略 runtime 时先确认它与 V01 基线一致。

```bash
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-memory-store.mjs scripts/test-memory-skill-evolution.mjs scripts/test-profile-isolation-boundary.mjs
node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-cortex-compressor.mjs scripts/test-compaction-controller.mjs scripts/test-prompt-segments.mjs
```

- [ ] 学习链追踪任务、Assignment、Report、Review 的生产和消费；核对何时分析成功/失败/偏差/成本，如何提取候选、去重分类、验证有效性、检查权限与版本，再发布或进入人工审核。
- [ ] 分别列出记忆、Skill 草案、工作流模板、路由候选、Eval 用例的实现位置、生成入口、验证方式、使用入口和回退；缺一段就标明该段。不因为已有 Skill 草案模块就认为五类全部完成，也不要求每次任务同时产五类资产。
- [ ] 用合成材料验一条成功经验和一条失败教训，追踪到后续相似任务的实际使用；分别比较有无该经验的交付结果、关键错误和用量。格式/安全校验只能证明格式/安全，不能代替效果验证。
- [ ] 验证跨身份未授权材料不会进入候选或召回；旧 attempt 保留失效状态；发布后能停用/回退，不能污染已完成的历史任务。

## 输出与切片

保存 `docs/ai/reports/V05-context-learning.md`：入口资料矩阵、五类资产状态、最小成功/失败证据及缺口。影响核心任务的资料缺失进入 PR6A 优先修；经验闭环进入 PR6B，逐类型明确本期改动和验收。未知能力先查消费者再定是否缺实现，不把所有缺口一律后置。

没有可靠用例效果证据的候选保持未发布/未验证；不新增复杂记忆服务、全局跨 Profile 数据合并或自动模型训练。

## 执行记录

2026-11-26（Asia/Shanghai）：V05 窗口接手；共享分支 `codex/v01-v05-verification` 的 HEAD 为 `f6a838a1f0e3ad4efade24ab332e4a7aa839a1fa`。工作区已有总控及其他窗口文档改动，保留不覆盖。归档与清单 SHA-256 核验通过，独立恢复 `/tmp/cortex-v05-gexb2grh/source`，5,066 项、0 错误；只写本卡、本报告及该隔离目录。runtime 重构建待总控放行，不读取活动源码变化。

2026-11-26：首轮报告见 [V05-context-learning](../reports/V05-context-learning.md)，待总控审查；B02/B03/B07 未完整通过。隔离根依赖安装退出 0；控制器/分段 12 项通过，记忆组合因 runtime `typebox` 缺失退出 1（6 项通过、1 文件未运行）；合成记忆快照与回退通过但不证明实际模型学习效果。runtime 构建和完整复验等待总控放行；未改产品源码。遗留目录 `/tmp/cortex-v05-gexb2grh`，无本任务服务或进程。

2026-11-26：总控放行后本隔离目录 runtime 准备退出 0；原两组测试分别 35/35、26/26 通过。真实 Core + 假引擎受控对照证明 alpha 普通聊天注入 alpha 记忆、beta 对照注入 beta；alpha Goal 规划与执行未自动收到 alpha 合成事实。尚未复现核心任务失败，P1 待判定；详见报告补验节。没有本任务遗留服务，隔离目录和日志保留。
