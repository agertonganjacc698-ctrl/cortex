# F01-T：控制面认证隔离测试

2026-11-26（Asia/Shanghai）· f01_tests；来源 [F01 任务卡](../tasks/F01-control-plane-auth.md)。本报告为测试窗口交接，不表示 F01 工程接受、原生候选或用户验收。

## 范围和输入

仓库 `/Users/zy/Desktop/cortex`，分支 `codex/phase1-production-hardening`，HEAD `7d74051f4274bccd8cc7c5a995f0af428c92e697`，产品输入 `36f8b8c`。工作区已有总控、服务端及客户端并行修改；本窗口只新增 `scripts/test-f01-control-plane-auth.mjs` 和本报告，不修改生产代码、公共文档或他人改动。未切分支、提交或推送。

测试复制当前整个 `server/` 到新临时目录并逐文件 SHA-256 对照，同时再读源目录确认复制期间未变；清单包含依赖目录内容及符号链接。Root `node_modules` 与 `runtime` 以符号链接复用工作区现有产物，未重建或验证完整 runtime，故非同版桌面构建证明。HOME、TMP、工作区、配置和密钥均为合成数据；Core 子进程采用环境白名单及自由 loopback 端口，engine 是无外部调用的合成 JSONL 进程。测试先退出它启动的 Core，再保留隔离目录用于审计；不清理用户缓存或停止用户服务。

## 实际证据与边界

- `node --check scripts/test-f01-control-plane-auth.mjs` 退出 0。
- 初次 `node --test` 在启动 Core 前失败：复制工具重写依赖目录内相对符号链接，导致快照校验不匹配；调整测试复制为保留链接后复验。第二次实际 Core 运行中媒体 404，原因是 macOS `/var` 到 `/private/var` 的临时工作区路径未规范化；调整 fixture 后复验。再一次 SSE 用例未读满事件帧即断言，调整为读取完整事件帧后复验。上述是测试夹具问题，不能记作产品通过。
- 在 Core SHA-256 `9fb11e09e63cf621a0e0e19ab1b857f96278f9ec5546078b7bcd9a59dd0af506` 的暂定快照执行，`node --test scripts/test-f01-control-plane-auth.mjs` 输出 8/8 通过、0 失败。合成现场 `/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-f01-tests-tMTOCB`，`server-manifest.json` 的内容摘要（对解析后对象序列化）`bd0087d35a883f2db6d19bb1b6c6f1bbd73ea5becc67d2c05ef50264eac60028`，现场另含 Core 日志和合成运行数据。最近一次日志包装命令在 node 输出通过后因 zsh `status` 为只读变量而退出 1；不得将包装命令记作退出 0。之前直接执行的同类测试退出 0，现场 `/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-f01-tests-rRVxxJ`；其测试版本不含最后补入的旧 WS 令牌断言。
- 服务端修正子代理租约后，带日志执行 `node --test scripts/test-f01-control-plane-auth.mjs`，命令及包装退出 0，8/8 通过、0 失败；[日志](/tmp/cortex-f01-test-log-4ULGnZ/test.log)。实际快照 Core SHA-256 `1334419371647c7b7360cc86bd3a493f2046ebe19c63cb1ee22ca790d2ebdda0`，`server/extensions/cortex-subagent.js` SHA-256 `8cc28cff07a020e88168ac52c2cf021b4d48ec4f79584e581b6b98dfb2ae5c65`；测试文件 SHA-256 `ee4ddb5d036fa01644cb77a4bc8a211fd878efe42fa9f9536bde3dd05a1b90ea`。隔离现场 `/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-f01-tests-gvfdKj`；server manifest 内容摘要 `33111b607d46bc54bd11b1b1392052433b4068e232829ac66a41bea46ab45195`。服务端确认该两文件为冻结版本；如有后续修改，须重新比对并复验。
- 父引擎实际取得的 Profile 租约经生产 `/api/internal/subagent-lease` 签发不同子租约；受控 HTTP 测试子租约允许本 Profile 搜索，拒绝伪 default、宿主管理、状态写入及再次派生；父方显式撤销和父引擎关闭后子租约不可再用。假 engine 没有执行真实 subagent 扩展的派生与 spawn，故不能据此证明子进程实际拿到的环境或子进程退出的撤销；30 分钟过期也未等待实测。
- 本次实际检查：无/错误身份与无 Origin、指定开发 Origin、伪本机 Origin、公网 Origin 下 HTTP 拒绝；WS 无认证业务首帧、错误认证、静默超时及无效 Origin；拒绝前后合成 `.cortex` 业务文件散列和 engine 启动记录不变。假凭据读取、替换、清除、空输入不覆盖、命名 Profile 共享与自有覆盖隔离；models key/status/custom 返回不含合成原始 key。合法宿主的媒体文件、SSE 实际 Run 事件、普通与 Plan WS 和 Goal HTTP 到假 engine；Profile 引擎的 tool 租约可搜索、可写自己 subagent 状态，冒充 default 的搜索与状态被拒绝且状态不存在，不能作为宿主凭据，engine 退出后租约撤销。第二实例不能覆盖活实例 token，重启后旧 token 的 HTTP/WS 被拒绝且无业务效果；host secret 不出现在所观察的 engine 环境/记录及 Core 日志。
- 普通/Plan/Goal 仅验证请求进入相应受控执行入口，Goal 未验证完成、审查和真实模型行为；假 engine 不代表真实 Provider、原生 WebView、实际浏览器或用户验收。资源仅覆盖 `/api/file` 的合成图片，未遍历全部图片/下载入口。租约只覆盖搜索、subagent status，未覆盖每个 capability/tool/kanban/market 路径及 F02 全部 scope；认证以外的 Profile 派生树和 F03 操作系统隔离仍需独立验证。

## 进行中与下一步

总控发现的子代理继承父内部租约已由服务端修正并对上述快照复验了租约服务；仍需用真实 subagent 扩展及受控子进程验证注入与退出撤销。现有 `verify:core` 兼容适配、浏览器及 Tauri 原生检查由对应负责人继续。上述结果是测试通过，不表示实现被总控接受或用户验收。

核查时本窗口无遗留 Core、假 engine 进程或端口；本任务产生的合成目录保留，含测试生成的临时内部租约与合成 key，勿当真实凭据。未读取真实 `~/.cortex`、调用模型或外部 CLI。回退仅删除本窗口新增测试与报告，及经确认后本任务专属临时目录，不覆盖其他窗口改动。

## 追加：前端传输兼容测试

总控追加授权适配 `scripts/live-transport-harness.mjs`、`scripts/test-live-transport.mjs`、`scripts/test-goal-event-stream-ui.mjs`、`scripts/test-bots-private-store.mjs`、`scripts/test-rewind-client-scope.mjs`。FakeWebSocket 仅在真实客户端发送合成 auth 帧后异步回 `auth_ok`；新增主聊天与 Bot 在确认前不发送 prompt 的反例。Goal 流测试实际执行前端 `coreFetch`、合成 HTTP 流与分片事件，检查认证头、URL 无凭据、重连 afterSeq 和取消。原有会话、Profile、重连及回退断言保留。Node 测试环境为 Vite 的 `import.meta.env.DEV` 提供合成 dev 值并使用内存浏览器状态；不是实际浏览器或真实服务黑盒。

`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-live-transport.mjs scripts/test-goal-event-stream-ui.mjs scripts/test-bots-private-store.mjs scripts/test-rewind-client-scope.mjs` 退出 0，54/54 通过。初次执行中浏览器替身缺 `addEventListener`、`document` 和存储对象属于 harness 适配错误；补齐后通过。Node 的真实 `BroadcastChannel` 因单窗口替身而保活，测试禁用它后无需 `--test-force-exit` 即正常退出。仍有 Node `MaxListenersExceededWarning`：测试创建多个客户端，各客户端给合成 window 注册监听；未屏蔽警告，也不能据此判断真实桌面泄漏。`git diff --check` 对上述测试文件退出 0。

本轮运行读取的前端输入 SHA-256：`src/lib/coreAuth.ts` `ea168834a7279b1800491a73ed4c1309c1cf244f5b0a56c71386a5b8c193e345`；`src/lib/cortexEngine.ts` `a56ffd039a9401120a6cc39001222e9fd3f156d368969ba6ca50735aa5445eac`；`src/store/useBotDirectChat.ts` `dbe8ef8727dc1bd4393981fdbbfde8b4ece90a75b5e7e4627b23c78785c21552`；`src/lib/goalEventStream.ts` `6f1e7a8e7fb1ccf16328b5bfd5d80812a98ddd6f72ff8c8d4c98971e40131e67`。前端仍由客户端窗口并行修改，如输入变化需重验。没有运行真实 Core、模型、浏览器或原生桌面；本次测试进程均已退出，无额外服务或临时目录。

## 追加：健康协议与前端凭据边界

将客户端窗口健康探针并入 `scripts/test-live-transport.mjs`：缺失、类型不符或不兼容 `authProtocol` 与不兼容基础协议均拒绝，匹配后仍需 WS 认证。新增 `scripts/test-f01-client-auth.mjs`，用相同 TypeScript loader 执行真实 `coreAuth`，以合成提示和 HTTP 替身检查未登记媒体无提示/请求（包括其他来源已缓存凭据后）、不同来源的凭据隔离、401 写请求不自动重放而下次显式调用重新取凭据、`redirect: error` 和远程明文拒绝。重定向响应由 HTTP 替身模拟；本项证明客户端传入的 redirect 策略，不代替真实浏览器网络栈验证。

`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f01-client-auth.mjs scripts/test-live-transport.mjs scripts/test-goal-event-stream-ui.mjs scripts/test-bots-private-store.mjs scripts/test-rewind-client-scope.mjs` 退出 0，59/59；随后增加已缓存凭据的媒体负例后单跑 `scripts/test-f01-client-auth.mjs` 退出 0，4/4。该新测试入口已通知总控纳入 CI；未修改总控拥有的 `verify-core.mjs`。最终服务端源快照尚待确认及黑盒复跑，不将早先结果升级为最终版验收。
