# F01-S 服务端只读盘点

2026-11-26（Asia/Shanghai），执行者 f01_server；来源 `docs/ai/tasks/F01-control-plane-auth.md`。只读盘点完成，等待总控固定认证契约后实施；不代表实现、测试、候选验收或用户接受。

- 仓库 `/Users/zy/Desktop/cortex`，分支 `codex/phase1-production-hardening`，HEAD `7d74051f4274bccd8cc7c5a995f0af428c92e697`，产品输入 `36f8b8c`。开始时共享文档 START、STATE、HANDOFF 已修改，F01 卡未跟踪，均非本窗口写入。
- 实际命令：`git status --short`、`git branch --show-current`、`git rev-parse HEAD`、`cat`、`rg`、`sed`，退出码 0；仅静态核查，未启动服务或运行测试。临时扫描文件 `/tmp/f01-server-scan.txt`，无运行进程。
- HTTP 路由见 `server/cortex-core.mjs:7356` 起：管理、配置、Profile、记忆、会话、Bot、文件、Run、Kanban 等众多接口应默认宿主鉴权；公共探针为 GET `/health`、`/api/health`、`/agent/health`。`/` 和 `/agent` 当前也返回探针信息，是否继续公开由契约决定。`/api/models/key` 当前返回原始密钥，需改为配置状态并保持设置操作。
- WS 目前以 Origin 校验（允许空 Origin）进入 `WebSocketServer`；聊天和 Bot 通道需真实宿主身份。`/api/runs/events` 为 EventSource SSE；媒体包括 `/api/file`、浏览器截图与群任务图片。浏览器的 WS/EventSource/资源不能统一附自定义 header，需要经认证的窄通道；长期宿主密钥不能出现在 URL。
- `WORKBENCH_UI_SECRET` 每实例随机、写 0600 文件，现用于发放 agent lease 和人工交接；引擎环境显式删除该秘密。固定 `X-Cortex-Workbench: 1`、Origin 和请求自报字段不是身份。`/api/workbench/capabilities/tool` 才有动态活动 turn 租约；同前缀的其他管理动作、bot-rooms 和 surface 仅固定头，应走宿主认证。browser 动态 scope、agents 已验证 capability/lease 需按精确方法和路径保留，不能全局允许工具 token。
- `cortex-kanban.js`、`cortex-session-search.js`、`cortex-skill-market.js`、`cortex-subagent.js` 直接请求 Core；当前无可信身份。应签发独立的、撤销的引擎范围凭据，按精确操作、绑定 Profile/session 限定；工具凭据不能作为宿主管理钥匙。session search 当前缺省 default 并接受请求体 Profile；subagent status 接受请求体 Profile/session/run，需绑定验证。Kanban claim lock 并不覆盖所有操作。交互引擎 capability 仅活动 turn 有效，任务引擎只有部分路径有 capability，不能假设其覆盖全部内部调用。
- `publishWorkbenchUiSecret()` 在单实例锁前调用，失败的第二次启动可能覆盖运行实例令牌；换代必须解决并覆盖测试。前述仅静态证据；未测真实桌面、模型或 F02 完整 scope/F03 进程隔离。

下一步：等待总控固定宿主获取与 WS/SSE/媒体认证方式、内部工具身份及路径后，仅在分配的 Core/相关模块与必要扩展内实施。回退仅针对本任务后续 diff；不覆盖其他窗口修改。未读取真实 `~/.cortex`，未调用模型/外部 CLI、停止用户服务、替换 App、清理、切分支、提交或推送。

## 实施记录（待总控独立审计）

服务端实现冻结供验证的 Core SHA-256：`1334419371647c7b7360cc86bd3a493f2046ebe19c63cb1ee22ca790d2ebdda0`；`server/extensions/cortex-subagent.js` SHA-256：`8cc28cff07a020e88168ac52c2cf021b4d48ec4f79584e581b6b98dfb2ae5c65`。实际改动为 `server/cortex-core.mjs` 和 `server/extensions/cortex-{kanban,session-search,skill-market,subagent}.js`。其他窗口同时修改前端、Tauri、脚本及共享文档，不属本窗口。未提交、未推送。

- 每实例随机宿主密钥，在持有实例锁并成功监听后发布 0600 文件；不再接受固定环境密钥，也不让 `CORTEX_ALLOW_MULTI` 绕过锁。HTTP 默认验证宿主头；WS 浏览器首帧认证，也支持 Node 客户端认证头。开发 Origin 精确匹配配置；Origin 本身不是身份。
- 认证例外：GET 三个 health；OPTIONS 仅预检；POST `/api/workbench/capabilities/tool` 使用原活动 capability；browser 使用原动态 browser scope；POST `/api/workbench/agents` 使用原租约并由 handler 核对操作和身份。独立工具 token 仅允许会话搜索、状态上报、市场搜索/安装、指定看板任务及有限动作、受控交付物读取和子代理租约接口，均有服务端身份或既有租约核验；Plan/只读限制写动作。子租约绑定父 scope 与子任务标识、attempt、cwd，只允许同 Profile 会话搜索，禁止再派生；父引擎失效、子进程完成/取消或超时后失效。
- `/api/models/key` 返回 `{hasApiKey,hasSharedKey,profile}`；保存接受用户新 key，显式 `{provider,clear:true}` 只移除 Profile 拥有的 key，保留共享凭据和非 key 字段。
- 实测：`node --check` 检查 Core 及四个变更扩展，退出 0；`git diff --check -- server` 退出 0。合成 HOME `/var/folders/8j/zbmmqs9s4qj5ntw8tg6_xwkh0000gn/T/cortex-f01-server-litqugho`、自由端口隔离 Core 测试 health 200、token 文件 0600、匿名/错误身份 401、正确身份读取 key 状态 200、未允许 Origin 403、精确开发 Origin 200；子进程已结束。该手工探针早于最终子租约改动，不代表最终完整回归。
- `node --test scripts/test-subagent-policy.mjs` 在载入时失败，因本工作区 `server/node_modules` 缺少 `typebox`（Node ERR_MODULE_NOT_FOUND），未运行断言；未改共享依赖。测试窗口独立回归及总控针对最终指纹复验另报。未运行真实模型、外部 Agent CLI、原生候选或用户验收；F02 完整任务范围与 F03 进程隔离未完成。
- 产物：上述合成 HOME 和 `/tmp/f01-server-scan.txt` 保留；无本窗口运行中的服务。下一步由测试窗口验证最终指纹、总控审计认证例外及接入回归；回退只针对以上五个服务端文件本任务 diff，不覆盖其他窗口变动。

### 最终子代理范围与补验

上述子代理扩展指纹已被 `6c047208aae2f1e980c8ecb131d64cf64032104c8617b13f6c6ddedc5604fb7d` 替代；Core 指纹不变。新增 `scripts/test-f01-subagent-auth.mjs`（SHA-256 `2156a55a9f7fb1519ccd5e3b94a03d162fa2b550455ef7490d4564926423b33e`）。`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f01-subagent-auth.mjs scripts/test-subagent-policy.mjs` 退出 0、26/26：其中 2 项通过真实子代理扩展、合成 Core 与假 engine 验证子进程只接子 token、宿主/capability/Kanban claim 不继承、结束时请求撤销、领取失败不启动；24 项为既有角色和子代理策略回归。合成服务已关闭，测试临时目录保留。先前裸命令依赖加载失败已由正确 runtime hook 复验，但不删除原失败记录。

子代理仍有其角色和父权限交集内的普通读写/执行工具；`session_search` 通过只读子租约按父 Profile 查询。`cortex-skill-market.js` 与 subagent 扩展原本就不向子代理注册；workbench capability/browser token 原本被删除。Kanban 父 claim 和 task/source 现明确不向子代理继承，因而子代理不能以父任务身份操作看板；父任务仍可操作，后续如需子任务独立看板授权须由 F02 定义，不能用父 claim 兼容。真实模型和原生桌面未验。

子租约撤销限制：子进程结束、取消或启动失败时父扩展发送撤销请求；如果该请求因通信故障失败且父引擎仍存活，Core 不监控子进程退出，子租约可能继续有效至父租约失效或 30 分钟期限到期。该租约仅允许同 Profile 会话搜索；本次没有证明故障下即时撤销。总控已决定将任务/attempt/TTL 与取消绑定纳入 F02，F01 不引入子 PID 常驻监督。

### 协议标记与 Bot 入口复核

总控要求健康响应增加 `authProtocol: 1`，保留 `protocol: 2`，供客户端及时识别 WS 首帧认证的不兼容旧 Core。此后 Core SHA-256 为 `b226bf084ab5f3bf6c9bfc43d76372b6068269ef079663b8eb8931fe4a7ef431`，先前 Core 指纹仅对应旧快照。曾按临时授权尝试补 Bot internal 租约，并用函数提取/假 engine 做了 3/3 验证；复查发现当前唯一非 stateless Bot 生产调用明确限制 image/delegate 并已有原 capability lease，其余调用均 stateless/no-tools，因此补线缺少实际合法消费者证据，已按总控要求撤回该补线及新测试。此 3/3 不代表最终快照的 Bot 验证。撤回后 `node --check server/cortex-core.mjs`、`git diff --check -- server/cortex-core.mjs` 退出 0；最终集成测试由总控及 F01-T 对当前指纹执行。
