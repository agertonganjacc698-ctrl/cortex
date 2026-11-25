# F01 总控审计与工程接受

2026-11-26（Asia/Shanghai）· 总控 `/root`。用户授权第一阶段 F01–F07；本报告仅接受 F01 的代码工程范围，不代表原生候选、真实模型、用户整版验收或控制面 P0 已关闭。

## 输入、范围与判定

- 仓库 `/Users/zy/Desktop/cortex`，分支 `codex/phase1-production-hardening`；产品输入 `36f8b8c`，规划基线 `7d74051`。本轮既有 15 份文档在 `.cache/phase1-input-20261126/` 保存 tar 和 SHA manifest 后提交；未清理用户数据、凭据或旧构建。
- F01 由 `f01_server`、`f01_client`、`f01_tests` 三个 GPT-6.1 Terra High 窗口执行；总控固定认证契约、审查 diff、适配原 live Core 回归与 CI、独立运行总门禁。共享文档与 Git 仅总控修改。
- **工程接受：** 敏感 HTTP 默认宿主认证，WS 握手先于业务，配置接口不返回模型 key；合法客户端、窄工具和必要资源流接入；每实例随机身份在持锁/监听成功后发布。F01 只解决入口和合法接线，F02 的跨任务授权及 F03 的真实执行隔离仍是 P0 前置。
- 真实浏览器与原生 UI **未验**：执行窗口的 CUA 浏览器 provider 不可用，iab 不可用，Safari 两次超时。没有用 Node/假引擎结果冒充原生验收。CSP、导航、IPC 已静态收窄并通过 Rust 检查，但富文本/附件/预览与子窗口的真实展示仍需候选包补验；当前不发布/替换已安装 App。

## 审计修正与原链路保护

1. 确认普通接口默认拒绝；health/OPTIONS 与现有能力工具、browser/agents 的例外分别有既有随机租约验证，固定 Workbench 头不是凭据。普通公网/伪本机 Origin、无身份、错身份和旧实例身份在业务写入/spawn 前被拒。
2. 核对所有前端 HTTP、WS、SSE、图片/下载消费者。`coreFetch` 显式接入，凭据只驻内存、按精确目标绑定，不全局改 fetch，不给未登记媒体地址发送身份，不在 401 后自动重放写。远程目标仅独立授权 HTTPS/WSS。health 的 `authProtocol:1` 让旧 Core 明确报版本不匹配。
3. 子代理原先会继承父内部 token，已改独立子租约、剥除宿主/capability/Kanban claim，子级仅保留实际需要的同 Profile 搜索；真实扩展启动与撤销路径有定向测试。父仍存活且撤销请求失败时，子租约可能到父失效或 30 分钟才失效；F02 必须补不可变父 turn 绑定，未声称通信故障下即时撤销。
4. 曾怀疑 Bot 引擎缺 session-search 身份；实际调用核实为显式 image/delegate 能力或 stateless/no-tools，没有对应合法调用。撤回无必要的租约补线，保留原群 capability，避免推测性增改。
5. 总控只为合法宿主测试调用补身份；Profile 越权、伪身份和错误凭据反例不自动附合法宿主身份。原 mock engine 使用窄工具 token，不注入宿主秘密。Node TS loader 的补丁仅解析仓库 src 相对 TS 依赖，未改生产 tsconfig 或删除有效断言。
6. 原普通/Plan/Goal、Profile A→B→A、命名 Profile 禁外调、独立外部 Bot、Goal 流事件和 R01/R02 的回归保留；切聊天继续的前端传输断言保留。独立开发浏览器新增本机明确授权步骤；正常 Tauri 仍用 IPC 自动连接。

## 实际证据

| 检查 | 结果 | 证据与边界 |
| --- | --- | --- |
| 总控原 live Core 链路（9 个脚本） | 32/32、退出 0 | `/tmp/cortex-f01-root-regression-second.log`；真实 Core + 合成 HOME/假引擎，含内部交接、Goal、Profile 限制和独立外部 Bot。先前失败为漏接 Bot 测试 WS 身份及 Node TS import，修正测试合法接线后通过。 |
| 总控最终完整 `node scripts/verify-core.mjs` | **708/708、退出 0** | `/tmp/cortex-f01-root-final-core.log`；含 F01 HTTP/WS/SSE 黑盒、真实子扩展、客户端身份与三类新增前端传输门禁。0 跳过/失败；真实模型未调用。 |
| 前端 `pnpm build` | 退出 0 | F01-U 最终 `cortexEngine.ts` 指纹见下；构建证据和产物目录见 F01-client。 |
| Rust `cargo check` | 退出 0 | Tauri 主窗口构建/导航及 IPC 检查编译通过，不等于原生运行。 |
| `git diff --check` | 退出 0 | 最终源码与测试无空白错误；不是功能验收替代。 |

最终门禁输入 SHA-256：

- Core：`b226bf084ab5f3bf6c9bfc43d76372b6068269ef079663b8eb8931fe4a7ef431`
- Subagent extension：`6c047208aae2f1e980c8ecb131d64cf64032104c8617b13f6c6ddedc5604fb7d`
- coreAuth：`ea168834a7279b1800491a73ed4c1309c1cf244f5b0a56c71386a5b8c193e345`
- cortexEngine：`3fc0e1165449f85a9a1bcbb078dd79fe834318404ff297d7302ce0e0aae2bc57`

前端 harness 的合成 window 出现监听数量警告，未屏蔽；不能据此判真实产品泄漏，也不声称已完成长期内存验证。子报告：[服务端](F01-server.md)、[客户端](F01-client.md)、[测试](F01-tests.md)。其中早期只读和中间快照结果保留历史属性，以本报告最终门禁为准。

## 未验、遗留及回退

- 原生同版候选、真实浏览器注入/展示/子窗口、真实模型和外部 CLI 未验；F01 完整发布勾选保持未完成。独立旧 `/redteam` HTML 不作匿名入口恢复，桌面 RedTeamPanel 用认证接口；该辅助入口可用性列后续兼容检查，不扩大此次核心范围。
- 工具 token 在交互引擎跨 turn 动态重绑定、全局审批回退属于 F02；600 权限、token 与 worktree 不等于 OS 沙箱，F03 必须真实验证。
- 本轮隔离 Core/假引擎/浏览器预览服务均已结束；没有停止用户服务。临时 HOME、快照、日志和构建产物按子报告保留；不顺带清理。没有发布、替换 App 或调用付费模型。
- 后续先固定当前提交，再实施 F02；F04 按独立前端保存范围并行。F05–F07 新卡逐项派发。回退只对本任务 diff；可降级受影响管理功能，不能恢复匿名密钥接口。已存数据格式不迁移。
