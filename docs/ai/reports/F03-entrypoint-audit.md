# F03 执行入口只读盘点

2026-11-26。此记录是源码路径盘点，不是 F03 验收，也不是实测沙箱结论。没有运行模型、外部 CLI、用户服务或读取真实用户凭据；没有修改业务源码。审阅时 HEAD `0def385ce62ef1af14ee27bcb6212162b6d95e33`，工作树有多个并行窗口的未提交修改，以下是当时快照，随后可能变化。

## 入口和最小处置

1. **内置 shell**：`runtime/packages/coding-agent/src/core/tools/bash.ts:125` 直接 spawn，当前 env 是调用者提供值或 `getShellEnv()`。把实际命令放入经验证的 OS sandbox，白名单 env，不继承不必要 fd；stdin 命令模式、输出、退出、超时及整棵进程树终止都要保留。仅在 tool_call 事件中拒绝字符串不能构成进程隔离。
2. **extension exec**：`runtime/packages/coding-agent/src/core/exec.ts:60` 独立直接 spawn，默认继承 engine env。受限任务需同等隔离或拒绝；仅包 bash 不覆盖。即使包 `pi.exec`，扩展自身仍可直接导入 `node:child_process`，不能把任意 JS 视为 sandbox 内代码。
3. **工作区/用户 JS 扩展**：`runtime/packages/coding-agent/src/core/package-manager.ts:2672–2691` 在项目被信任时发现 `.pi/extensions`，`:2738–2745` 独立发现用户扩展；`resource-loader.ts:609–618,721–735` 加载到 engine 进程，能直接访问进程 env、宿主文件和 Node API。项目被信任不是任务授权可读取宿主密钥；子进程 sandbox 无法阻止同进程扩展。受限 scope 启动时最小方案是关闭自动发现，并明确仅装载核验过的任务所需宿主扩展；或不满足时清晰拒绝派发。`--no-extensions` 保留显式 `-e`，但同时关闭内置扩展，需先清点显式加载和原有工具/配置依赖及正例，不能无条件禁用后宣称兼容。子代理、各种 engine 启动入口都需同策略，不能只处理直接聊天。
4. **MCP**：`runtime/packages/coding-agent/src/extensions/mcp/runtime.ts:117` 创建 stdio transport；`runtime/packages/mcp/src/transports/stdio.ts:100–103` 默认继承整个 engine env 并启动外部命令。MCP 配置本身也允许提供 env 和 cwd。受限任务要用相同 sandbox、显式允许的 env 和工作区约束，保留 stdin/stdout pipe；无法保证时拒绝该 MCP（或禁用并明确告知），不是仅设置 `inheritEnv:false` 就足够。HTTP MCP 还涉及网络和用户提供的 headers，需按已授权网络处理。
5. **Subagent**：`server/extensions/cortex-subagent.js:1573–1594` 清除父 capability/browser/internal token，并重新注入窄 child token，之后新起需要模型凭据的 engine；只读角色也可能加载 JS 插件，工具入口仍须受限。应让子 engine 继承经宿主判定、不可扩大且绑定子任务的 sandbox scope 和受信扩展策略；不能把 provider 所需凭据送入其工具子进程，也不能仅凭禁止 bash 假定子代理安全。`:1125` 的 git 子进程另需检查用途与输入，不能泛称全部来自模型。
6. **外部 Agent/ACP**：`server/external-agents.mjs:307` ACP、`server/external-agent-protocols.mjs:411` Codex app-server 都直接起外部可执行程序。外部 runner 本身在获得工具限制前已可读宿主文件；CLI 的 `--sandbox` 设置不保护 runner 本身。Claude 现有限制 `:249–259` 为 allow-default 加限写，非宿主机密读隔离；`:992–1003` 仅非只读路径包装该策略。独立 `:1105` 为版本探测，也执行外部程序。受限任务须给整个不可信 runner 同等 OS 边界，或派发前拒绝；先确定已授权 runner 真实需要的登录凭据/网络及受限兼容，不把清洗 env 当成阻断宿主文件读取。
7. **Goal verifier**：`server/run-verifier.mjs:550–570` 以 `/bin/sh -c` 直接执行验收命令，虽有 env allowlist，仍能读宿主文件、写越界路径和派生后代。应按当前已核验的 Goal workspace 与任务模式接 sandbox，权限未证明/启动失败时派发前拒绝；F06 必须正确表达未派发与实际已派发，不能把未知副作用错误标成未派发。保持 timeout、取消、输出及 F06 命令状态回调。
8. **其他原生子进程**：运行时 `grep.ts:175`、`find.ts:254` 使用外部二进制；实际工具所指路径、子进程 env 与可执行文件也要归入策略。`runtime/.../extensions/cortex-purge/index.ts:1299–1316,1741,1853` 直接执行程序，其中有工具注册路径（如 `redteam_toolkit_install`、`redteam_delegate`）；其管理/红队能力能否在受限任务使用应逐项确认，不能假定 `pi.exec` 拦截它们。可在该模式剔除非必需扩展并明确报告兼容影响；必须保留的才接同边界，不扩展通用插件平台。

## sandbox helper 和接线契约建议

当前 `server/tool-process-sandbox.mjs` 的 `createMacToolSandbox({ workspace, scratch, hostHome, executable, args, readOnly, network, trustedReadRoots })` 接收真实路径并创建干净 env；它不决定授权。由宿主不可变 task/turn scope 传入真实 canonical workspace、允许的 cwd、readOnly、已批准网络策略、运行入口身份和仅来自宿主可信安装的依赖根；子代理不得自行从模型参数扩权。保留具体进程的 stdio、超时、取消及 scope 生命周期；工作区与 scratch、可执行文件和依赖根必须使用已检查的真实路径。`safe-path-resolution.mjs` 自述是分类而非原子 open，调用者仍须处理检查后目录/链接变化，特别不能把可被任务写入的目录当成宿主可信依赖根。

helper 目前 `network='loopback'` 允许 localhost，`'all'` 允许所有 outbound，都会令控制面可达；普通上网授权不能自动等同控制面访问授权。敏感 host token、engine 内部 token、继承 fd 应剥离；需实测同 sandbox 子孙、进程信息、控制面及主机凭据读取，不以 env 清洗或现有 F01/F02 租约代替系统隔离。helper 返回的默认 stdio 为 `ignore/pipe/pipe`，MCP、RPC 与 stdin shell 必须按入口安全覆盖；不能误关合法输入。对不支持 OS、路径不可信或配置不满足的受限调用明确失败，不裸跑。

## 核验范围和移交

建议 F03 owner 使用合成 HOME、合成 token、临时工作区和假程序，覆盖 workspace JS 插件读取 env/绕过、MCP 继承、shell 和 `pi.exec`、子代理、外部 ACP/CLI 与 verifier 的正反例；每个入口核对非工作区密钥文件、控制面、子进程、符号链接和合法功能。真实模型与真实用户环境不在此轮核验内。以上都是源码证据及建议，未经运行时攻击测试；没有留下进程或创建运行产物。

审阅指纹（SHA-256，可能因并行工作而变化）：`server/tool-process-sandbox.mjs` `07e8ae70c3b484306aacddca951a5cd69e73b6b27bfe2b86ae66e3ddf95ef26d`；`server/cortex-core.mjs` `0afa48f261fe21f6d8fe129adc4e11fa8ca2031e233fb4f811eb11935d30cd3d`；`server/run-verifier.mjs` `b279271a2e912d3feb4ecf331088f8ad6f08145f6656ed14b0ba20290fb02ba0`；`runtime/packages/mcp/src/transports/stdio.ts` `41fde2f0247a6fff5b140d589e2ddea48f97dfafedfe1a3f03b70efddfa8e0c1`。

## 追加：宿主身份、初始化顺序和配置执行入口

复核快照中 `server/cortex-core.mjs` 与 `server/extensions/cortex-subagent.js` 指纹未变。交互 Core 在 `:16667` 保存本回合 profile、canonical cwd、session、runId、boundary/revision，`:17159–17206` 创建 scope、等待匹配 RPC ACK，随后才发送模型 prompt；`runtime/.../rpc-mode.ts:405–424` 校验并设置 `CORTEX_TURN_ID`。这证明的是 prompt 顺序，不证明 ACK 前没有代码执行：引擎启动时加载扩展，MCP 在 `runtime/.../extensions/mcp/index.ts:1112–1149` 的 `session_start` 异步连接启用的服务，可在首个 prompt 之前启动外部进程。需要在进程初始化前确定允许加载内容及启动策略。

`runTaskOnEngine` 不执行上述 scope RPC/ACK，`:3863–4020` 在宿主创建 engine 之前已持有 taskProfile.id、workspace、sessionId、runId、taskId、attempt、actionId、initialBoundary/revision、additionalBoundary 和由 capabilityScope 验证的有效性。Goal 调用者在 `:4990–5060` 从 run/context 组装，live scope 核对当前 run、task、action 和 attempt。每次启动可由宿主新建随机代次，绑定这些宿主字段与 canonical cwd，并在取消、错误和退出时撤销；不要把工具进程自报 env 当成权威。Kanban 的 taskId、runId、claimLock 由宿主传入 `options.kanban`；handoff 的 executionId、attemptId 来自宿主构造的 `engineOptions`，可在明确的宿主 scope 装配时传递。`runProfileSessionPrompt` 是独立 engine spawn（`:3714–3749`），不能漏掉；即使 `--no-tools`，是否 `--no-extensions` 还取决于 `workflowIsolation`。

子代理内部 lease 入口 `:7691–7740` 根据父 lease 派生，但目前 taskId、attempt 和 cwd 来自请求体，仅检查格式及 cwd 为存在的绝对目录，并未证明 cwd 是父授权工作区或宿主管理 worktree。因此，该请求体本身不能成为 F03 目录授权。共享执行须绑定父宿主 canonical workspace；worktree 应核对宿主可信 worktree-binding 的实际绑定记录及子任务身份，不能简单规定必须处在父工作区内部而破坏已支持的 worktree；无法确认则拒绝。

另一个遗漏入口是 `runtime/.../core/resolve-config-value.ts:145–160`：配置值 `!command` 会使用 shell 同步执行；`extensions/mcp/runtime.ts:109,115,229` 的 MCP headers/env/OAuth 和 provider/auth 配置均有该解析链。若配置在 engine 初始化或连接阶段解析，就可能早于 turn ACK；应按配置来源区分可信凭据解析与不可信项目配置，限定或拒绝后者，不能只包常规 shell/extension exec。该文件审阅 SHA-256 `0f53dad47fe5d5d8837c022b7951ccd3bd5a9b577bd662f0986272110e83bcc7`，MCP index `6254e1d8df435b4a57e9c59202a396c960c2c763f016fe2f602a4b35a5f5f054`。以上为静态判断，未对具体启动竞态做动态复现。
