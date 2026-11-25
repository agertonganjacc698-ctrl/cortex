# Cortex 当前工程状态

2026-11-26（Asia/Shanghai）· 总控维护。当前用户授权：仅接私有 GitHub 工程管理，并维护上下文和交接；`superpowes/superpowers` 禁用。

## 当前结论

- 当前优先任务是 **GitHub 私有工程接入**。用户撤回其他云平台接入；Langfuse/Sentry/Upstash 草稿与新增依赖已撤出活动源码，Supabase 未接入。规范见 [工程管理 v2](../AGENT_ENGINEERING_GUIDE.md)。
- 本地已准备 Actions、固定工具链、runtime 恢复脚本、PR 模板、CODEOWNERS 和 AGENTS。隔离核心回归 **645/645**，runtime 准备测试 **3/3**；根依赖安装、runtime 与前端构建通过。证据见 [最终本地复验](reports/ENG-GITHUB-validation-2026-11-26.md)。
- **私有远端已创建**：[agertonganjacc698-ctrl/cortex](https://github.com/agertonganjacc698-ctrl/cortex)，ID `1472057959`；续办创建 HTTP 201，独立读回 `private=true`，当前账号 admin，创建后分支数 0。本地 origin 已连接；首次推送被 GitHub 拒绝，明确缺少 OAuth `workflow` scope，标准授权流程等待用户完成。源码尚未成功推送，Actions 与分支保护尚未验证。证据见 [远端创建续办报告](reports/ENG-GITHUB-remote-resume-2026-11-26.md)。
- 用户再次确认电脑操作与新执行窗口使用 **GPT-6.1 Terra（High）**；不采用 6 Luna，不给 Actions 加付费模型调用。
- 产品方向及角色边界已对齐；V01–V05 未签收，未运行本轮真实模型或原生候选验收，不能由 CI 通过推断产品可发布。
- 缓存／聊天／构建清理只有扫描建议，未获批准，未执行删除。
- 当前工程分支 `codex/github-engineering`；接管前 HEAD `21ce966ba2b31f7fe1d2a628a652d349ae84e7fc`，版本 `1.1.48`。首次完整源码基线包含此前大量既有改动；不是本轮全部新写。具体提交与远端状态见 [总报告](reports/ENG-GITHUB-2026-11-26.md)。
- 可恢复接管前源码在 `.cache/engineering-integration-20261125-08a09d45/`，含归档/manifest/Git bundle。它补充了此前 [57 项局部指纹](baselines/planning-2026-11-25.json)，但不等于同版桌面构建或 V01 验收。
- 最新接手入口：[HANDOFF.md](HANDOFF.md)。共享状态由总控单独写入。

## 本轮队列

| 任务 | 状态 | 负责人/窗口 | 依赖 | 本轮实际进展 / 下一步 |
| --- | --- | --- | --- | --- |
| [ENG-GITHUB 私有工程管理](tasks/ENG-platforms.md) | `blocked` | 总控；6.1 Terra High 窗口保留设备授权会话 | 用户完成 GitHub workflow 授权 | Private 创建、origin 已完成；等待用户补 workflow 授权后上传，随后实跑 Actions、核实保护规则。 |
| 规划与文档治理 | `review_ready` | 总控 | 用户已授权 | 产品决定保持；工程规范、范围变化、验证与交接已更新。 |
| [V01 当前内容基线与构建输入](tasks/V01-baseline.md) | `ready` | 未派发；执行模型 GPT-6.1 Terra High | ENG 的内容接管成果 | 复用源码备份、CI runtime 准备与首次提交；完整原生输入、资源与候选仍待核验。 |
| [V02 三模式与成果验收](tasks/V02-modes.md) | `planned` | 未派发 | V01 内容基线；原生验收需同版候选 | 普通/Plan/Goal、真实增量、停止恢复、成果类型。 |
| [V03 协作与共同任务契约](tasks/V03-coordination.md) | `planned` | 未派发 | V01；复用 V02 验收口径 | A→B→A、临时专家团、Subagent、授权外调、动态依赖和总任务验收。 |
| [V04 Bot 任务与条件后台](tasks/V04-bot.md) | `planned` | 未派发 | V01 | 任务状态源、触发、去重、页面解耦、退出及恢复。 |
| [V05 上下文与学习闭环](tasks/V05-context-learning.md) | `planned` | 未派发 | V01；复用 V02/V03 可信任务证据 | 逐入口资料装配及五类学习资产的验证、生效、使用与回退。 |

ENG 远端阻塞不等于产品 P0；不以新增 SaaS 或公开仓库绕开。V01 内容基线确认后，V02–V05 可按文件范围并行核查；候选运行必须同版。测试通过、实现完成、候选验收、用户接受分别记录，不把执行代理的自报升级为签收。

## 现有变更批次

| 批次 | 可以沿用的历史证据 | 当前签收缺口 |
| --- | --- | --- |
| [PR1 候选](reports/PR1-desktop-candidate.md) | 隔离旧候选、包内 Core/Pi、受控模型的普通/Plan/Goal；历史构建标识可追溯 | 不含后续全部修复，未完成真实桌面/线上模型/子代理完整验收；原报告 no-go。 |
| [PR2A](reports/PR2A-desktop-reproducibility.md) / [PR2A2](reports/PR2A2-runtime-inputs.md) | 复制 runtime 的一致性；后续干净锁定的通用上下文子集 | 完整桌面 runtime、内置扩展/资源与同版候选仍待闭环；子集通过不代表整包通过。 |
| [R1](reports/T003-4-R1-gemini.md) / [R2](reports/T003-4-R2-gemini.md) / [PR2B](reports/PR2B-handoff-review-authorization.md) | 外调身份、Profile 派生限制、交接人工写授权的隔离修复报告 | 合法路径、原生 IPC 与最新候选回归待验。 |
| [PR2C](reports/PR2C-kanban-goal-entry.md) | 新建 Kanban Goal UI 收口，保留普通卡片与旧数据 | 最新候选交互待验。 |
| [PR3A](reports/PR3A-goal-chat-review.md) | 聊天最终人工验收；驳回 blocked | 驳回后继续不保证自动重做；实际修正和同标准复验待查。 |
| [PR3C](reports/PR3C-handoff-task-trace.md) / [PR3C2](reports/PR3C2-handoff-provenance.md) | 验收映射、可信内部来源、当前 attempt 核查 | 真实任务的回传、旧尝试隔离及总目标验收待验。 |
| 历史 T001–T008 | 见各任务/报告的原始范围与当时测试 | 不能直接算作本版核心链路已签收。 |

## 优先级和排程

目前没有本轮新复现的 P0。权限越界、数据泄漏、严重假完成或失控循环一旦在核心路径复现，立即优先处置。P1 聚焦完整候选、模式/验收、动态协作和 Bot 任务存活；上下文遗漏影响核心交付时同样优先。微观优化与非核心长尾进入 Backlog。

日期按已查实范围估算。V01 给出环境/构建输入阻塞；V02–V05 每发现明确断点就给改动范围、受影响验收、实现与复验工作量区间，允许独立修复先推进，不等全部调查结束。总控汇总关键路径及并行资源后给日期，当前不承诺整版工期。

## 历史入口

被替代的 [R2 时代 STATE 原文](archive/STATE-2026-11-25-R2.txt) 已原样归档；其“等待 R2 后再开始目标 UI”不是当前指令。历史报告不覆盖重写。最新产品决定见 [PROJECT.md](PROJECT.md)，当前里程碑见 [工程规划](PLAN-GOAL-AGENT-DELIVERY.md)。
