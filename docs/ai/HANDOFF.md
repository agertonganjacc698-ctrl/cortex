# Cortex 当前接手交接

2026-11-26（Asia/Shanghai）· 总控维护。先完成 GitHub 私有工程接入，随后按 V01–V05 继续产品核验。当前状态只看 [STATE](STATE.md)，工程结果见 [总报告](reports/ENG-GITHUB-2026-11-26.md)。

## 接手先读

AGENTS → [START](START.md) → [PROJECT](PROJECT.md) → [STATE](STATE.md) → [ENG 任务卡](tasks/ENG-platforms.md)。架构/里程碑见 [总规划](PLAN-GOAL-AGENT-DELIVERY.md)，产品验收见 [ACCEPTANCE](ACCEPTANCE.md)，PR/CI 操作见 [工程规范 v2](../AGENT_ENGINEERING_GUIDE.md)。

## 最新决定

- 只接 **GitHub + Actions + AGENTS.md**，仓库必须 **Private**。Langfuse/Sentry/Upstash 临时接入已撤回，Supabase 不接入；不要执行归档 v1 的平台待办。
- 电脑操作及新执行窗口采用 **GPT-6.1 Terra（High）**。用户提及 6 Luna 后已明确此选择；Actions 不调用付费模型。
- `superpowes/superpowers` 禁用；不大重构、不迁移现有 SQLite/JSON 或鉴权。
- 产品决定不变：普通/只读 Plan/自主 Goal 分开；主 Agent 按需自执行或调度 Profile/Subagent/授权外部 Agent；专业 Profile 的外调限制和内部 A→B→A 同时保留；专家团是临时 Profile 调度。
- Bot 仅按用户任务工作，手动启动，有有效任务才在 App 退出后保留后台；按成果类型验收。产品整体尚未签收。

## 当前现场与证据

仓库 `/Users/zy/Desktop/cortex`；工程分支 `codex/github-engineering`。接管前 HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc` 不含大量已存在源码。首次基线提交包含这些旧改动；不能把本轮 Git 接管描述成完成全部产品开发。提交状态见总报告与 `git log`，接手先核对 `git status`。

已完成：Actions workflow、PR 模板、CODEOWNERS、固定 Node 26.0.0 / pnpm 11.20.0、runtime 准备与完整性校验、上传排除规则、三个旧测试修正、工程文档收口。活动业务源码中的云平台草稿已恢复到接管前快照；没有新增云平台 SDK 依赖。

[隔离复验报告](reports/ENG-GITHUB-validation-2026-11-26.md)：核心 **645/645**，runtime 准备 **3/3**；此前同一隔离目录依赖安装、runtime 构建与前端构建通过。修正的是缺省名称期望、fixture 导入映射和已移除的动画断言，未为通过 CI 删除业务约束。

私有仓库已创建并由总控独立读回：[agertonganjacc698-ctrl/cortex](https://github.com/agertonganjacc698-ctrl/cortex)，ID `1472057959`，private=true，当前账号 admin，创建后分支列表为空。此前 504/404 的根因未确定，续办通过 CLI 成功。本地 origin 已指向该私有库；首次推送因 OAuth 缺 `workflow` scope 被 GitHub 拒绝，用户已完成标准设备授权，总控于 2026-11-26 读回 workflow scope；可继续重试推送。授权码不入库。未完成源码上传、远端 Actions 实跑和 main 保护规则验证；没有真实模型或原生候选验收。不得配置到无关仓库或改成 public。

## 下一步可直接执行

1. 已完成 GitHub 空私有库创建及 private 读回，证据见 [续办报告](reports/ENG-GITHUB-remote-resume-2026-11-26.md)。继续前核对当前远端，保持私有。
2. 首次源码提交为 `a8c8db7`，后续工程文档沿当前 `codex/github-engineering` 继续记录。连接确认的 private origin 后，将当前工程分支上传为初始远端 `main`；本地 `main` 仍停留在旧 `21ce966b`，不要误推旧分支。不要强推覆盖已有内容。若创建时已有 README 等提交，先读差异再整合。
3. workflow scope 已读回，在 6.1 Terra 执行窗口收尾原授权等待，选择当前工程分支的最新已提交 HEAD 重试推送（首次失败的 c8a8d67 是历史尝试，不要求停留在旧文档版本）。等待对应提交的 Actions 完成，修复真实失败，保留 run URL / SHA。若 OAuth 明确拒绝 workflow 写入，再按实际错误补授权，不提前扩权或抄出 token。
4. 核实私有账号的保护规则支持；配置 `ci-gate`、禁止强推/删除，并验证。单人不要求作者无法提供的非作者批准。不支持服务器规则时如实标注人工门禁，不购买套餐、不公开仓库。
5. ENG 接入稳定后开始 V01；复用已有源码备份/CI 证据，补完整原生构建输入与同版候选，再按依赖派发 V02–V05。

## 可恢复输入与遗留产物

- `.cache/engineering-integration-20261125-08a09d45/`：`source-before.tar.gz`、`manifest.json`、`git-status.txt`、`history-before.bundle`；`deferred-platforms/` 保存撤回的本轮云平台草稿。不是用户运行数据备份。
- `.cache/github-runtime-ci/`：隔离 checkout、安装/构建/回归日志、输入清单和被排除的上游 DB fixture 副本；当前无本任务已知持续测试进程或端口。账号端执行窗口另保留 GitHub CLI 设备授权进程（会话 32318），授权已读回，下一步由该窗口确认原会话完成；不要重复发起授权。
- 原思维导图 ZIP/PNG 留在本机 [sources](sources/README.md)，未上传；Git 仅保存来源和整理后的决定。原始会话数据库/JSONL fixture、凭据、node_modules、dist、安装包、缓存均不入库。
- 本轮未删除用户缓存/聊天/构建，未停服务、替换已安装 App 或调用真实模型。用户对清理尚未授权，后续不得顺带执行。

回退只针对本轮新增配置、测试和文档；从快照逐文件核对恢复，不用 `reset --hard` 或整目录覆盖丢掉既有产品内容。旧报告保留原始范围，新增证据另写报告；公共状态由总控单一写入。
