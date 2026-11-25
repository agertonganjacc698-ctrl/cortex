# 第一阶段总控审计记录

2026-11-26（Asia/Shanghai）。用户授权从 F01 按依赖实施；执行窗口 GPT-6.1 Terra High，总控独立审计。分支 `codex/phase1-production-hardening`，产品输入 `36f8b8c`，规划基线 `7d74051`。工程验收、候选验收、用户接受分开记录。

| 项目 | 当前证据与结论 |
| --- | --- |
| F01 | 工程提交 `73af954`；总控最终核心 708/708、执行者前端/Rust 检查通过。原生通道未验，见 F01-control-review。 |
| F02 | 代码工程已接受，详见下方集成节点。首轮审计中总控拦下直接聊天 Profile 放宽绕过创建时上限、聊天模式改动写回全局默认等缺口，执行窗口补修；私有 RPC/扩展/新增 Kanban 授权已有同版构建与760项核心回归；F03接入后仍需复验。 |
| F03 | macOS 支持执行面已接线并有实际证据；原账号登录/MCP/部分扩展兼容及脱组后代撤销仍未解决。未接受整体交付，不关闭 P0，最新证据见下文。 |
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

修正后的提交 `dbdc09779541d81be40bf765a1479c7817e585d1` 远端 [CI 45710659765](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45710659765) 已成功：构建输入守卫12/12，runtime准备和前端构建通过，Ubuntu核心758通过/2个macOS专项跳过/0失败。完整日志 `/tmp/cortex-phase1-checkpoint-ci-passed.log`。这只验证F03前的节点，后续未提交隔离源码不由此覆盖。

## F03 当前未关闭项（继续审计中）

macOS受限工具、宿主范围、实际Core→RPC→desktop runtime的文件/shell及Subagent共享和真实Git worktree已有合成模型服务证据；读取宿主secret/越界写和Core端口均拒绝。必须用实际子任务内部status验收，早先只看外层tool_finish和产物的通过结论已撤回；正常purge诊断stderr误报为子任务失败的问题修复后，严格复验通过，见F03-runtime-verification。

尚不能接受整个F03：MCP/任意扩展exec/purge与codemode受限执行目前明确拒绝；外部CLI原账号登录尚未安全兼容，Codex只有不刷新的文件API key合成路径已验证，OAuth/钥匙串不能冒充通过。总控已向用户询问是否允许调整此交付范围，未收到答复之前不将功能降级视为原链路已保持。主动setsid脱组子进程在engine强杀后继续写工作区的真实失败断言仍保留；其秘密/控制面隔离仍生效，普通进程组取消与有界返回已测，不能表述为全树撤销完成。此生命周期残余与F09/F12关联，未被日志绿灯消除。

固定上游runtime与产品desktop runtime功能不等价：前者原本无purge builtin，完整桌面能力测试因此失败；不能用它替换现有desktop资源。两套构建、指纹和证据分开，当前桌面源offline build才用于同版stage。真实模型、原生窗口/富文本/CSP/剪贴板及用户接受仍未验收。

## F03 最终本机审计节点

总控独立完整回归先762项760通过/1失败/1跳过，新增F03门禁后782项780通过/1失败/1跳过；唯一失败是旧handoff外部假运行器把日志写在授权workspace外。执行者仅把合成runner/log/project绑定移入工作区，保留主控允许、命名Profile/handoff拒绝外调的原断言，定向2/2；随后总控完整重跑 **782项：781通过、1非macOS专项跳过、0失败**，退出0，`/tmp/cortex-f03-root-core-confirmed.log`。原失败日志 `/tmp/cortex-f03-root-core-preflight.log` 与 `/tmp/cortex-f03-root-core-final.log` 保留。新增票据、宿主scope/安装完整性/Goal、外部协议、Subagent结果和verifier已加入verify-core。

总控用完整desktop build独立跑真实Core→RPC→工具/共享scout-worker/真实Git worktree、权限拒绝/取消/缺scope/purge安全拒绝，退出0；再用stage内Node及stage内engine重跑同一脚本亦退出0，源码Core与stage Core指纹一致。日志 `/tmp/cortex-f03-root-desktop-final.log`、`/tmp/cortex-f03-root-staged-node.log`；夹具仅本机SSE假模型，无计费。Core SHA `2f9b27c1777178167c91a3affd36b294e57eab2e1216e056eb34b805b3e7e557`，desktop entry SHA `2c67d0461b89c4e4e417017bc4808dad841d3a4092135293b671ba50f628a4d1`。stage检查为资源检查，不是已安装App/GUI验收。

总控构建输入守卫12/12（`/tmp/cortex-f03-root-build-guards.log`）；client上游pinned和desktop offline构建分别成功，但产品能力差异仍存在。独立stage-final2的1657项manifest SHA `579e86d772b28d0060c1c52a3941dc527372c7ba3d68ac8730bd76259ea4c2e7`，见F03-client-progress。

**反证没有删除：** 总控在env -i与合成HOME重跑 `scripts/test-f03-tool-sandbox.mjs`，14项中13通过、1失败，退出1；`/tmp/cortex-f03-root-sandbox.log`证明engine被强杀后setsid后代可继续写原workspace，同时独立断言仍拒绝其host secret/Core口访问。该专用脚本要求隔离环境且包含未满足的生命周期验收，未混入普通CI使绿色数目掩盖其失败；F03明确不接受整体交付。此次没有删除/放松该断言，没有把不支持能力记为成功。

当前不合并PR、不发布、不把安全降级视作保住全部原链路。外部原登录取舍等待用户答复；MCP/扩展兼容与脱组/临时凭据崩溃生命周期继续按窄卡处理。既有三模式、Profile专家分工、Subagent、Bot条件后台、旧存储语义不改产品决定。回退仅针对本轮候选，不能恢复匿名管理入口或裸工具执行；默认保留当前已安装App和主分支。

## F03 远端失败、真实逻辑补修与最新本机复验

代码节点 `5a7f54180203a550e5fc898260193ca45c168651` 已在私有 PR4 读回。[CI 45715401948](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45715401948) 的构建守卫、运行时准备、前端构建通过，Ubuntu核心751通过/10失败/21平台专项跳过，日志 `/tmp/cortex-f03-ci-failed.log`。不能引用此前绿CI覆盖这次失败。

- 子窗口修正实际测试环境：synthetic HOME/work/TMPDIR 分开，保留宿主拒绝重叠目录的生产逻辑；非macOS真实执行路径明确断言不支持和零spawn/副作用，macOS合法成功断言全部保留。未通过整文件skip或删断言制造绿灯。详见F16与F03-external-agent-sandbox报告；执行者macOS分别14/14、3/3。
- 总控复现另一项真实逻辑缺陷：验收中同时有权限/平台阻塞和缺失文件时，聚合状态此前优先failed，Goal又调一次模型修复。新增有实际executor的反例修复前为2次模型任务而非1次（`/tmp/cortex-f03-mixed-block-before.log`）；只调整run-verifier聚合和人工复核的blocked优先级，保留失败与待人工项证据，不改原Goal规划/批准语义。同步旧聚合测试的新预期并保留全部分项断言，新增验证无修复任务、correctionCycles=0，最终定向61/61（`/tmp/cortex-f03-mixed-block-confirmed.log`）。这不是放宽验收标准。
- 总控第一次完整重跑783项遇到一个假CLI退出期间临时目录清理的ENOTEMPTY竞态（`/tmp/cortex-f03-ci-root-core.log`）。仅给fixture临时目录删除使用与既有测试相同的有界重试（10次、50ms），不吞异常、不改生产收尾；最终完整回归 **783项：782通过/1非macOS专项跳过/0失败**，48.2秒，日志 `/tmp/cortex-f03-ci-root-core-confirmed.log`。
- 最新隔离资源 `/tmp/cortex-f03-desktop-stage-ci` 重新stage且`--check`通过，65 Core/16扩展/84引擎文件、Node26 arm64，未打入凭据/缓存。日志 `/tmp/cortex-f03-stage-ci.log`、`/tmp/cortex-f03-stage-ci-check.log`。内置 `core/desktop-build-manifest.json` SHA `badbce5f7aa18bb73025af9a93d857af264c124ce23e1258b881d312f38e1b6b`；源码与stage的run-verifier均为 `f7810316a1688205aa285295cba9bdb196a81012534faf164135ef79d74c56f9`。Core/engine/helper字节未改；旧final2不包含这次verifier修复，不冒称最新整包运行。
- client补充独立进程生命周期反例和本机SDK实测：引擎死后脱组后代仍可写原工作区、访问原获授权开发端口；宿主secret/Core排除仍生效。kqueue NOTE_TRACK实际ENOTSUP，普通NOTE_FORK无子PID；禁止fork会破坏正常命令。因此不能把PPID轮询、禁fork或未获授权的平台API当已解决，不引入新的通用框架。两个合成probe和证据保留，原13/1失败断言未删除；详见F03-client-progress。

本次生产补修仅run-verifier，其他为测试环境、独立probe和交接。当前仍不接受F03整体，不合并/发布，不清理用户数据或调用真实模型；下一步先确认本修正版远端CI，再依据原链路要求解决兼容与生命周期，不能擅自接受外部账号登录/MCP降级。

### 同版远端结果与阶段边界

`2474e2badfc62ae2d1b0f9cf331890d6485d8d3a` 的 [CI 45717078742](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45717078742) 已成功：构建输入守卫12/12，运行时准备与前端构建通过，Ubuntu核心783项中762通过/21平台专项跳过/0失败；完整日志 `/tmp/cortex-f03-ci-passed.log`。平台专项跳过不是在Linux上通过macOS沙箱，Linux执行入口的明确拒绝与零副作用有运行证据。仓库再次读回private，PR4仍draft/open/未合并。最终文档更新不改变生产字节；若后续提交源码，必须重新核查新SHA。

总控另独立运行 `scripts/probe-f03-post-kill.mjs`：退出0表示**失败现象已复现**，不是生命周期验收通过；日志 `/tmp/cortex-f03-root-post-kill.log`、合成现场 `/private/tmp/cortex-f03-post-kill-FqVy6l`。引擎强杀后结果为secret=false、Core=false、原授权dev端口=true、workspaceWrite=true；已结束本探针进程和监听，产物保留。

复核用户已确认清单的原边界：F03负责宿主权限/凭据隔离和受限执行兼容；预算、资源与整棵任务树停止明确列在F11，Core死亡与重附由F09/F12衔接。本轮将上述残留作为F11的必须复验输入，不借此在F03创建通用进程追踪或系统常驻平台，不弱化原失败断言。F03仍因原账号登录/MCP/部分工具兼容未闭合而不接受整体交付，第一阶段不宣称全部完成。F11实施尚未启动，未来要验证正常退出、强杀、脱组子孙、残留可见及不覆盖新attempt；不能用PPID轮询或禁止全部fork假装达标。
