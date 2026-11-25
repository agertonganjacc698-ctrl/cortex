# F16 第一阶段回归切片

2026-11-26（Asia/Shanghai）。负责人 `f01_tests` / GPT-6.1 Terra High；当前分支 `codex/phase1-production-hardening`，HEAD `0def385`，未提交 F02/F05/F06/F07 混合内容必须保留。总控独占 verify-core、共享文档与 Git。

先读 AGENTS/START/PROJECT/STATE，以及 F01/F02/F06 卡与最新交付报告。核心业务冻结用于同版验证；本窗口只写测试/fixture/helper和自己报告，不修改业务源码、运行时patch、其他owner任务卡。F02 定向由其owner跑；你负责旧合法客户端遵循新认证/任务租约与私有RPC契约，不为过门禁删除拒绝/隔离/模式/去重断言。

## 工作

1. 查看总控 `/tmp/cortex-phase1-root-regression-1.log`（运行中则等完成）。必要时跑失败组，逐项判断真实回归与旧fixture缺F02 ACK/凭据的契约变化。
2. 旧交互假引擎须严格识别 `cortex_set_turn_scope`，校验命令/id/turn和token形状，更新该轮env/返回匹配ACK后才响应prompt；不能无条件向生产Core注入绕过标记。spawn时已无有效turn token是预期，敏感接口的旧测试需在合法active turn断言。
3. 合法host测试使用已登记合成HOME/确切origin的 core-auth helper；匿名/旧token/伪scope反例保持原始请求。短命Goal/handoff引擎由启动环境注入，不可把交互ACK硬套给所有执行器。
4. `test-goal-run-duty-delegation.mjs` 已由F06修好未知效果后的显式核对与原去重，保持其断言；旧Bot scratch样例按V04历史证据单列，不做跨workspace放宽/降低断言。
5. 发现真实业务回归给具体断点和最小修复，由对应owner处理。没有可核实依据时不批量替换预期值。不要调用真实模型/付费CLI/已安装App或真实HOME。

报告 `docs/ai/reports/F16-phase1-regression.md`：失败→原因→改动→复验命令/退出码，保留旧失败日志；列未验/遗留进程。复验通过的具体切片不冒称整版验收。
