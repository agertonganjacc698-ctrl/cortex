# F01：封住未授权的管理接口

2026-11-26（Asia/Shanghai）· `in_progress` · 用户已授权第一阶段 F01–F07 按依赖实施，总控派 GPT-6.1 Terra High 子窗口、审计和验收。本卡只授权 F01 及使合法调用继续工作的最小接线，不借此实施全量 F02/F03、池化、存储迁移或其他重构。

## 输入与范围

- 分支 `codex/phase1-production-hardening`；产品代码基线 `36f8b8c`，规划基线提交 `7d74051`（只含文档）。此前未提交文档已归档至 `.cache/phase1-input-20261126/`，15 文件指纹与 tar 保留。
- 先读 AGENTS → START → PROJECT D001–D017 → STATE → 本卡 → [F01 清单](../PRODUCTION-REMEDIATION-CHECKLIST.md)。用户的新实施授权覆盖前序报告“仅出清单”的阶段限制。
- 修复目标：普通接口不返回原始模型/认证密钥；敏感 HTTP/WS/IPC 的宿主身份有效；开发/正式来源明确；无/伪 Origin 不是身份；合法 UI、工具、事件流和原有授权链继续可用。
- 保持普通/Plan/Goal、专业 A→B→A、命名 Profile 禁外调、Subagent、授权外部 Agent/Bot、切聊天继续、R01/R02、旧数据和现有 API 合法用途。安全禁止不能通过删除功能或放宽角色规则“兼容”。
- F01 单独通过不关闭整个控制面 P0：任务能力完整范围属于 F02，受限执行器无法取得宿主权限的实证属于 F03。不能把通用任务 token 当宿主管理权限，也不能靠 Origin/固定头/浏览器 flag 认证。

## 分工和写入权

| 子任务 | 负责人 | 可写范围 | 初始阶段 |
| --- | --- | --- | --- |
| F01-S 服务端入口与认证 | `f01_server` / GPT-6.1 Terra High | Core 认证/相关敏感路由、必要小模块和内部调用接线；自己的报告 `reports/F01-server.md` | 先只读列路由/调用者/最小方案，收到总控契约后实施 |
| F01-U 前端与 Tauri 接线 | `f01_client` / GPT-6.1 Terra High | 认证传输/前端最小消费者、Tauri IPC/CSP/导航；自己的报告 `reports/F01-client.md` | 先只读盘点 fetch/WS/SSE/资源 URL 与 dev/native 启动，契约固定后实施 |
| F01-T 验证与兼容审查 | `f01_tests` / GPT-6.1 Terra High | F01 专属测试/fixture、自己的报告 `reports/F01-tests.md` | 先读现有 harness，设计正反例；按契约补测试，不改生产源码 |
| 总控 | root | 本卡、STATE/START/HANDOFF/总规划、范围和契约、独立复验、CI 集成、Git 提交与交付 | 单写公共文件；按证据收口 |

写入者不得切分支、提交/推送、扩大文件范围或改其他子任务的源码。重叠 Core 段落仅 F01-S 写；消费者接口在本卡固定后再并行。先回执 HEAD、可写范围、隔离验证目录和依赖。

## 实施前必须固定的契约

1. 路由按 public-health / desktop-host / existing-scoped-tool / resource-stream 列实际消费者和校验；默认拒绝未分类敏感入口，不能留匿名高权限后门。
2. 凭据经可信宿主接线，不在普通 HTTP、URL、日志、模型上下文或子进程环境泄露。现有租约保留身份边界；明确 WS/SSE/媒体等不能直接附 header 的通道。
3. 开发启动必须有明确可信取凭据机制，不能以 `localhost:*` 或随便设环境开关全局绕过；正式构建不沿用开发开放策略。
4. 凭据删除原始返回后，设置页仍能显示已配置/替换/清除；新密钥只按用户输入写入。保留合法 provider/模型配置。
5. 拒绝在业务处理/子进程启动之前发生；错误响应明确但不含密钥；过期/错误身份/来源和实例换代有用例。

## 验证与停止条件

### 总控固定的实现契约（2026-11-26）

- HTTP 默认宿主认证，公共只保留不含用户数据的 GET 健康检查；现有 `/api/workbench/capabilities/tool` 等真正验证随机能力的特定方法/路径继续使用原校验。固定 `X-Cortex-Workbench: 1` 不是豁免依据，拒绝发生在 handler/写入/spawn 前。
- 复用 `X-Cortex-UI-Secret`，每 Core 实例随机生成，原始值只经本机受保护文件/Tauri IPC 或开发者本机明确授权进入 UI 内存；不经 HTTP 发放，不进 URL/浏览器持久存储/日志/子进程。实例锁及监听成功后才原子发布，失败/第二实例不能覆盖在用 token。
- 正式来源只允许实际 Tauri 本机来源；开发浏览器来源由 `CORTEX_DEV_UI_ORIGIN` 指定单一完整 loopback origin（Vite 默认 localhost:1420），无通配端口。Origin 是附加防线；无 Origin 必须同样有有效身份。公开 health 可供启动检查，不能据 health 取得凭据。
- 前端显式 `coreFetch` 等窄 helper，仅对已知本机 Core 目标附宿主头，不 monkeypatch 全局 fetch；401/实例换代刷新内存身份，不能无条件重放有副作用的请求。设置页从旧 key 返回改为 `{hasApiKey, hasSharedKey, profile}`；输入留空保留原凭据，替换/显式清除区分 owned override 与共享来源。
- WebSocket 使用首帧 `{type:'auth', secret}`，服务端 `{type:'auth_ok'}` 后才注册业务会话/发 session_init/允许 prompt；未授权首帧/超时关闭且无业务副作用。等待窗口必须有界；不将宿主 secret 放 query/subprotocol。必要 Node 客户端可携同一宿主 header，但浏览器链仍验证首帧。
- Goal SSE 使用带认证 header 的 fetch 流并保留原 afterSeq/取消/重连语义；媒体/下载按 authenticated fetch→blob 等方式读取，不用长期或通配 URL token 绕过。特殊资源消费者逐一登记，不能为方便保留匿名文件读取。
- 独立 `pnpm dev` 浏览器保留：仅开发态提供一次本机明确连接授权，开发者从本机受保护凭据文件取得值后在页面输入，值只驻内存、不由 Vite/环境注入到公开 JS。正常 Tauri 自动 IPC，不新增用户提示。Vite 不提供可被匿名本机调用的代授权代理/密钥接口。
- 未有可信凭据的 session-search / subagent-status / skill-market / kanban 内部调用，由 F01-S 签发独立窄工具租约（不能用宿主 secret，也不能通用放行任务 token）。绑定服务端 Profile/session/cwd 及实际 Kanban task/claim，逐方法/动作白名单、真实权限/Plan 约束、引擎退出/实例换代撤销；身份不匹配拒绝。范围仅为不破坏现有工具所必需，完整 F02 task/attempt/审批契约另卡。
- F01-T 根据以上契约写黑盒测试；Core/内部工具由 F01-S 单写，src/Tauri/Vite 由 F01-U 单写，scripts/F01 专属测试由 F01-T 单写。已有回归接线改动由总控集成，禁止测试绕过生产认证。

### 执行要求

- 使用合成 HOME/TMP/凭据、自由 loopback 端口、假 engine/provider；不得读取真实 `~/.cortex`、调用模型/外部 CLI、停用户服务、替换 `/Applications/Cortex.app` 或清理旧缓存。
- 先复现已知匿名 key 读取，再验证修复：未授权、错误 token、伪本机/公网/无 Origin、重启旧身份；合法 desktop/dev、配置读写、聊天 WS、Goal SSE、已租约工具和资源流各有正例。
- API 保留路径必须逐条有身份/作用域依据，尤其 Profile 不能通过新认证层升级为 default。F02 未完成能力不能伪称全 scope 已可靠。
- 定向测试 → 独立总控探针 → 相关现有核心回归/前端和 Rust 检查 → 隔离浏览器/原生检查（实际做到哪层记哪层）；不以 mock 代原生。
- CSP/IPC 按实际依赖收窄，富文本/附件/预览无害反例与正常展示都验；不能因只看到 CSP null 就声称已复现 XSS。
- 若合法调用者需要新的广泛权限、全局 fetch 替换或传递宿主 secret 给执行器，先回报总控收窄方案；常规局部改动无需再问用户。

## 交付与下一步

各报告列实际 diff、命令/退出码、用例结果、日志/产物、未验项和残留进程。子任务只能报 review_ready，总控独立审计后区分工程接受、原生候选、用户验收。局部安全降级不能恢复匿名密钥读取；保留数据与当前产品逻辑。

F01 认证/传输契约通过后释放依赖的 F02，再根据 F02 进入 F03。F04–F07 按独立写范围另建卡；本卡不能授权同时改同段 Core。用户已授权整个第一阶段，后续不因旧“仅清单”文字重复请求权限。

## 总控接受记录

2026-11-26：接受 F01 **代码工程范围**，最终完整核心回归 708/708（退出 0），前端构建/Rust 检查通过；见 [总控报告](../reports/F01-control-review.md)。真实浏览器/原生候选未验，F02/F03 未通过，不能关闭 P0 或作为发布许可。后续以此工程基线推进，不再把初始“先只读”当作当前未实施。
