# 第一阶段总控审计记录

2026-11-26（Asia/Shanghai）。用户授权从 F01 按依赖实施；执行窗口 GPT-6.1 Terra High，总控独立审计。分支 `codex/phase1-production-hardening`，产品输入 `36f8b8c`，规划基线 `7d74051`。工程验收、候选验收、用户接受分开记录。

| 项目 | 当前证据与结论 |
| --- | --- |
| F01 | 工程提交 `73af954`；总控最终核心 708/708、执行者前端/Rust 检查通过。原生通道未验，见 F01-control-review。 |
| F02 | 代码工程已接受，详见下方集成节点。首轮审计中总控拦下直接聊天 Profile 放宽绕过创建时上限、聊天模式改动写回全局默认等缺口，执行窗口补修；私有 RPC/扩展/新增 Kanban 授权已有同版构建与760项核心回归；F03接入后仍需复验。 |
| F03 | macOS 进程边界可行性验证中。仅路径 deny 的原型不合格；信号、环境、继承 FD、Mach/AppleEvents 与各执行入口必须有实际证据。未实现交付，不关闭 P0。 |
| F04 | 工程提交 `0def385`；总控 26/26 保存与相关回归，见 F04-control-review。UI/剪贴板/候选未验，F08 权威提交另项。 |
| F05 | 总控接受代码工程范围：只读审查 IO/备份/恢复/上层错误传播，独立 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f05-storage.mjs scripts/test-f05-core.mjs` 退出 0，9/9，日志 `/tmp/cortex-f05-root-review.log`。三类结构与故障 helper、真实 Core 会话/runs 错误及映射生产消费已测；实际 OS 权限/三类各自断电、Bot stable alias 完整链未验。旧 Bot scratch 夹具按 V04 的缺历史来源证据单列，不是新回归，也不放宽跨工作区恢复。 |
| F06 | 总控在首轮交付后复现重新规划绕过 unknown：`scripts/test-f06-replan-guard.mjs` 初次返回 200/planning，日志 `/tmp/cortex-f06-root-replan-before.log`。已退回补修，目标/计划修订、规划落盘保护同一未知记录；补修后已由总控复验并接受代码工程范围，详见下方集成节点。 |
| F07 | 总控接受代码工程范围：删除误导性清空/强制补催，无替代模型判别器；独立 `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-output-gate.mjs` 退出 0，1/1（六类真实 Core+假引擎回答），日志 `/tmp/cortex-f07-root-review.log`。原文、流式、完成和工具错误可见，无额外 follow_up；真实模型/原生未验。 |

F05/F07 回归加入 verify:core。第一阶段尚未完成，最终混合快照、运行时/前端/Rust及候选仍按实际记录更新。节点已推送至私有 Draft PR #4；最新远端结果见下方，未合并或发布。只使用合成 HOME/自由本机端口/假引擎，未读取真实凭据、调付费模型、停止用户服务或清理用户数据。

## 集成工程节点（F03 生产隔离前）

总控首轮 `node scripts/verify-core.mjs` 733 项：714 通过、19 失败，完整日志 `/tmp/cortex-phase1-root-regression-1.log` 保留。F16 按原因适配旧交互假引擎的 scope ACK/活动令牌、旧 approved 布尔及无 scope 夹具、未知效果暂停后的显式核对，保持 Profile 禁外调、A→B→A、Plan 只读、迟到结果和动态依赖断言。另有真实接口回归：conversational Goal 在 unknown 时 /resume 错回200，已补 live 守卫并复验409，核对后恢复正例仍200。

总控第二轮完整 `node scripts/verify-core.mjs > /tmp/cortex-phase1-root-regression-2.log 2>&1`：退出0，**760/760通过**。已包含F02五组、F03仅safe-path第一片、F04/F05/F06/F07定向与原链路门禁。总控另独立运行F06核对HTTP、replan强反例、状态与UI渲染9/9，日志 `/tmp/cortex-f06-root-review.log`。据此接受F02/F06代码工程范围；不将F03的helper/probe当生产隔离完成。F02 pinned runtime/隔离stage构建另有执行者实证，F03接入后须再构建同版。

F03第一片消除了“工作区内symlink指向外部且目标文件尚不存在时误放行”的真实路径判定；原子文件访问与任意代码隔离仍在实施。检查统一diff文件自身产生的空白告警是patch上下文前缀，不改坏可构建patch求静态绿灯；其他源码无此问题。当前checkpoint不是发布候选，尚无原生/真实模型/用户验收。

该节点 Core SHA-256 `0afa48f261fe21f6d8fe129adc4e11fa8ca2031e233fb4f811eb11935d30cd3d`；security-policy `a3e8517c9734fb992c7fb1e9772dfdd4f3a8f54fdc5b7760b8f70c5b48383820`；safe-path helper `2f135dd4f00ac4abfcc40465c568a3ef01095500d84a1a1688188218b8aac7b5`；runtime patch `93b73e652498cd10c84beb8a012f2717c2e700701d4c633e6d587c0795447fa4`。总控 TypeScript 与隔离前端构建均退出0，日志 `/tmp/cortex-phase1-checkpoint-tsc.log`、`/tmp/cortex-phase1-checkpoint-ui.log`，输出 `/tmp/cortex-phase1-checkpoint-ui`；大型chunk提示保留，不作无关优化。独立 F03 sandbox/helper/file-worker/服务探针尚未接生产，排除在本次节点提交之外。

## 私有远端工程节点

`6627561` 已推送，[Draft PR #4](https://github.com/agertonganjacc698-ctrl/cortex/pull/4) 保持草稿。仓库读回 visibility=private；HEAD/基线分别为6627561/36f8b8c，未合并。首次远端 [CI 45710200693](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45710200693) 在构建输入守卫失败：测试fixture仍固定旧patch摘要a73e…，实际lock与已构建patch均为F02的93b73e…。总控将测试预期同步为已核验字节摘要，保留独立计算、精确pin与坏输入拒绝断言；本机构建守卫12/12。日志 `/tmp/cortex-phase1-checkpoint-ci-failed.log`、`/tmp/cortex-phase1-checkpoint-build-guards.log`。新提交远端结果仍须检查，不能用本地760项覆盖这次CI失败。F03生产接线不在该节点中。
