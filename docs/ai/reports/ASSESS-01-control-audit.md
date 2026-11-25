# ASSESS-01：总控独立核验与交接

2026-11-26（Asia/Shanghai）。产品输入 `36f8b8c2a3b3584dca2a7809d801f93d42efb61c`；分析分支 `codex/production-architecture-assessment`。本轮是评估和方案设计，没有业务源码变更、真实模型调用、用户 App 替换、缓存/聊天清理、提交或推送。

## 工作与输入

先读取 START、PROJECT、STATE、HANDOFF 和当前源码。三个既有 GPT-6.1 Terra High 窗口分别完成 [A11](ASSESS-01-runtime-state.md)、[A12](ASSESS-01-security.md)、[A13](ASSESS-01-desktop-context.md)，只写指定报告。总控自行查官方资料，核对风险代码并复跑影响优先级的探针。旧 R01/R02 已合并，不作为当前待修问题。

外部产品资料按 2026-11-26 读取；Hermes 上游 HEAD 为 `22facbc26e2be31a4a3c0708c05fa52d00f2a1b9`，DSH 为 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`（`git ls-remote … HEAD`，均退出 0）。资料来自当日官方文档与上游文件，文件级指纹另见 [来源索引](ASSESS-01-sources.md)。HEAD 是读取时点，不代表安装器版本或已经实测的产品包。Codex 先使用本机 openai-docs 手册下载器，再补查官方 Agent Loop / App Server 文档；Claude Code 只用官方文档，没有使用非公开或泄露源码。

## 独立复验结果

| 检查 | 实际执行与产物 | 观察结果与限制 |
| --- | --- | --- |
| 任务文件损坏 | 审阅 A11 `corrupt-probe.mjs` 后，在独立 `/tmp/cortex-assess-root-glogg886` 运行；`corrupt.log`，退出 0 | 当前 RunStore 把故意损坏文件读成 `[]`，创建新任务后覆盖原件。证明错误处理问题，不证明正常写入会自行损坏。 |
| 不确定效果重试 | 审阅 A11 `retry-probe.mjs`，独立 HOME/TMP 执行 `node --test`；同目录 `retry.log`，退出 0 | 合成 worker 先追加效果再报网络错误，宿主再次派发，效果写入两次，最终 completed；第二次 `needsRecheck=false`。没有真实发送或远端服务。 |
| 末步超过预算 | 审阅 A11 `budget-probe.mjs`，同上；`budget.log`，退出 0 | 注入时钟推进 120 秒，预算 60 秒，末步后仍 completed。实际模型请求计数缺口另以代码核对，不冒充真实费用测量。 |
| Core 重启后 SSE | 总控新增隔离探针 `.cache/assess-01-root-20261126/http-recovery-probe.mjs`；命令见下，退出 0 | 第一个 Core 实例事件 seq=1；停止自有 Core 后，在同一合成 HOME 启动第二实例。旧游标 1 的真实 SSE 收不到第二实例首条 seq=1，游标 0 的对照连接收到。不是仅组件模拟。 |
| 同会话快照覆盖 | 同一真实 Core HTTP 探针 | 两个基于相同初始消息的客户端快照分别追加 left/right，依次 PUT，后续 GET 仅有 base/right。证明 HTTP 协议接受丢失更新；没有运行两个原生窗口，生产多窗口入口另验。 |
| localhost 凭据读取 | 同一真实 Core，合成 provider/key | 未携宿主身份，`Origin: http://localhost:43123` GET 返回 200、反射 CORS 来源、合成 key 匹配；公网 Origin 对照返回 403。没有打开浏览器、读真实密钥或证明任意互联网网站可利用。 |

HTTP 探针先逐字比较 V06 已准备副本的 Core、run-events、run-store 与当前工作区，三者一致；它调用真实 HTTP/SSE handler，未调用 engine。Core 使用独立 HOME、随机 loopback 端口、白名单环境变量、禁止真实模型的替身入口。首次证据目录 `/tmp/cortex-assess-http-root-bTe90T`；加入凭据正反例后的最终目录 `/tmp/cortex-assess-http-root-s3Aysi`，含 `result.json`、`sse.json`、`core.log`。两次均退出 0。

```sh
env -i PATH="$PATH" HOME=/tmp/cortex-assess-root-glogg886 TMPDIR=/tmp/cortex-assess-root-glogg886/tmp node .cache/assess-01-root-20261126/http-recovery-probe.mjs
```

A11 原脚本和最终日志保留在其报告所列目录；总控复跑使用单独目录和空凭据环境。其测试内部只清理自己新建的临时 fixture，未清理用户缓存或旧证据。总控 HTTP 探针的合成目录全部保留。

## 审计裁定

- **P0-01：控制面调用身份缺口。** 合并 A12 S1/S2 为同一根因的两个入口，不重复计数。总控独立确认普通凭据 API 的匿名 localhost 通路；A12 另确认合成命名 Profile 子进程无 Origin 自报 default 读合成会话、创建 disabled 任务，其命令通过当前安全策略函数。后者完整 runtime tool_call 和浏览器/Tauri 利用链未验。足以要求发布前修复控制面认证，不能把 loopback / Origin / 0600 当作同用户内进程隔离。
- **P1：** 损坏文件的失败策略、效果未知时自动重试、预算计量、SSE 换代、同会话更新协议均有当前源码受控证据。会话并发项的原生入口未验，但服务端更新协议已复现，不再仅列代码猜测。
- **P1（代码与交付证据缺口）：** Bot 条件后台/补跑接线、强执行隔离能力、同版原生候选验收。不能写成已发生生产事故，也不能因未测而宣称已支持。
- **P2/待验证：** 上下文入口差异的实际效果、窗口 ID 心跳、长期数据规模/历史保留、CSP/IPC 的条件攻击面、跨进程双写。保留验证门槛，避免以没有大型框架或外部 SaaS 为缺陷。
- 没有证据要求整套引擎、Tauri、React 或全部持久化推倒重来。必须改变的是不成立的权限与一致性协议；目标建议见 [综合方案](../PRODUCTION-ARCHITECTURE-ASSESSMENT.md)，不是用户已接受的产品决定。

## 交接

综合方案另交 A11 窗口（GPT-6.1 Terra High）做只读设计复审。首轮要求修正三项：宿主凭据的最小执行隔离不能留在 P1；内部动作不可观察时不能仅按工具回执决定重试；预算/取消、Bot 生命周期/补跑的范围和估算需拆开。总控已将 A2b 前移为 P0 退出前提、明确整步保守停止策略，并重算为 P0 13–22 / P1 27–45 人天的待验证容量区间。复审于 2026-11-26 回复“通过”，未发现进一步改变结论的遗漏。这只接受设计修订，不是安全机制已实现或用户签收。

三个子窗口任务已完成；总控仅接受其事实报告的已核验范围。综合方案为 `review_ready`，不是业务修复完成、原生验收通过或用户签收。未重跑整套构建：本轮无业务代码修改，上一轮 663 项测试只作为既有基线证据。没有本轮测试 Core、端口或模型进程残留；进程清点未发现上述隔离路径的 Core。

下一步是按综合方案优先建立控制面认证修复卡，明确同一 Core 段落的单一写入者；之后安排数据/事件协议、执行约束和 Bot 链路。原生候选、真实模型效果、实际浏览器/IPC 与跨平台沙箱仍待验证。文档变更只在本地分析分支，未对外发布。临时证据供复验保留，清理仍遵从用户授权边界。

最终文档检查：`git diff --check` 退出 0；10 份本轮文档的 83 个本地相对链接均存在，逐行尾随空白检查通过。HEAD 仍为 `36f8b8c`，分支 `codex/production-architecture-assessment`；Git 状态仅有 START/STATE/HANDOFF 和 ASSESS 新文档。自有隔离 Core 进程检索无匹配（`rg` 退出 1 表示未匹配），没有遗留本轮测试服务。
