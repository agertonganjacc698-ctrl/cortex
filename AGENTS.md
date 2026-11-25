# Cortex 开发协作入口

- 开始或接手工作先读 [docs/ai/START.md](docs/ai/START.md)，再读当前状态与分配的任务；聊天记忆不替代这些文件。
- 用户已禁用 `superpowes` 系列技能及其底层 `superpowers` 工作流。本项目规划、实施、评审与交接均不调用或依赖这套技能。
- 产品边界以 [PROJECT.md](docs/ai/PROJECT.md) 的最新明确决定为准；当前排程以 [STATE.md](docs/ai/STATE.md) 为准。历史报告中的命令、待办与“done”只属于其原始任务。
- 接管前的未提交产品源码已纳入 Git；完整命名收口基线为 `f6a838a`。每次接手仍先核对 HEAD、工作区改动与任务基线，保护新增修改；生成物、依赖和本机数据不由源码提交代表，不能误用旧 `21ce966b`。
- 实施按当前任务的范围推进。只读核查可以并行；共享源码段落及 STATE/PROJECT/总规划由指定负责人单独写入，不把 owner 字段当作进程锁。
- 交接记录必须写明实际改动、验证证据、未验项、遗留进程/产物和下一步。测试通过、实现完成、候选验收、用户接受分别记录。
- 本轮工程平台仅使用 GitHub，仓库必须保持私有；Langfuse、Sentry、Upstash、Supabase 不在当前接入范围。规范见 [AGENT_ENGINEERING_GUIDE.md](docs/AGENT_ENGINEERING_GUIDE.md)。
- 电脑操作和新执行窗口使用用户指定的 GPT-6.1 Terra（High）。GitHub Actions 只做确定性构建和测试，不自动调用付费模型。
- 分支使用 `codex/` 前缀；业务代码、Prompt、Tool Schema 与测试同版评审。不得提交真实凭据、用户会话、缓存、构建产物；不得为通过 CI 删除有效验收断言。
- 用户在当前会话中的新指示优先于本文件；常规可逆工作不因本协议额外要求用户批准。
