# ASSESS-01 A12：身份、执行边界与 Bot 生命周期

2026-11-26（Asia/Shanghai）· A12 只读评估，来源 [任务卡](../tasks/ASSESS-01-production.md)。固定 HEAD `36f8b8c2a3b3584dca2a7809d801f93d42efb61c`，分支 `codex/production-architecture-assessment`；R01/R02 已合并，不列为遗留。只新增本报告；开始时 HANDOFF、STATE 和任务卡已有他人改动，未覆盖。生产目标、工期为建议和粗估，不是授权实施或验收。

## 结论与边界

**P0：实际可访问的本地其他 Web 来源可读取合成模型凭据。** 同样的接口返回真实 default Profile 已保存 key；因此使用本机其他端口网页的用户可能泄漏该 key。受控证据在下文 S1；普通互联网 Origin 被拒，不能把它说成任意互联网网页已复现。另有 **P0：命名 Profile 合成子进程通过无 Origin HTTP 自报 default，读取合成会话并写入禁用任务**；真实 runtime 的完整工具链尚待复验。P1 重点是受限执行缺强隔离、已安排任务的条件后台和触发恢复缺接线。其他项只在明确触发条件下成立，不将文件规模或存储形式当缺陷。

证据术语：**受控复现**为本次相同源码、独立 HOME 的合成输入；**代码观察**为源码调用链；**待验证**为原生桌面或真实外部工具未运行。估算为一名熟悉项目的工程师实现加定向测试的人天，不含原生签名、跨平台全回归及外部审核；并行时有共享认证/生命周期依赖，不能简单求和。

## S1 · P0 · HTTP/WS 把本机其他网页当成宿主

- **证据：受控复现 + 代码观察。** `server/cortex-core.mjs:7377–7405` 允许任意端口的 localhost/127.0.0.1 Origin，并反射为 `Access-Control-Allow-Origin`；`:9648–9672` 的 `/api/models/key` 返回 default Profile 保存的原始 key，调用中无宿主凭据。`:14035–14049` WebSocket 同样允许任意 localhost Origin 或无 Origin。`127.0.0.1` 监听限制在 `:17004`；但端口隔离没有区分不同本机网页。
- **触发和后果：** 用户打开或运行其他本机 Web 服务（例如另一开发服务或本地网页预览），其页面向 Cortex 默认端口请求默认模型 key；在服务运行且用户已有保存 key 时可读到凭据。攻击者需控制该本地 Origin 页面或本机请求进程；没有证明任意公网 Origin、DNS rebinding、真实密钥读取或原生包行为。受控脚本用宿主 Origin 保存合成值，再以 `http://localhost:43123` 读取，HTTP 200、CORS 反射、内容匹配；同来源 WS 收到 `session_init`。普通 `https://untrusted.example` 返回 403；外部 Agent lease 无宿主 secret 返回 401。
- **现有保护：** Core 仅监听 loopback；非本机 Origin 拒绝；外部 Agent 变更使用密钥/作用域租约（`:6807–6998`、`:7494–7552`），人工交接写也检验宿主 secret。它们不覆盖普通凭据读取、对话和 WS。
- **最小止血：** 已保存凭据接口不再返回明文给常规 Web，必要展示经宿主专用受验证能力或系统密钥库；生产环境关闭任意 localhost 来源，开发白名单仅在明确 dev 配置启用；对敏感 HTTP 和 WS handshake 强制服务端可验证的宿主身份。不能单凭伪造的 Origin、固定 header 或客户端自报 Profile 授权。
- **目标与替换：** 每个请求/WS 以宿主建立的短期、受作用域绑定的能力认证，按会话/Profile/操作授权；密钥只留宿主或系统安全存储，UI 仅获状态。可改现有 Core/Tauri 边界，**不必替换整个框架**；OS 同 UID 恶意进程能否读取 token 文件另定威胁模型，不能把 0600 单独视作同 UID 隔离。先在单个敏感接口灰度、保留受控回滚，并禁止旧匿名接口旁路。
- **验收：** 正式包中外部 localhost 页面与无凭据进程不能读 key、会话或发 WS 命令；合法 UI 可使用密钥而不可从一般接口取回；错误 Origin、伪 header、重放、过期/跨 Profile token 均拒绝；开发模式的例外不进入 release。1–3 人天止血；统一身份及迁移 5–10 人天，需另计原生/系统安全审计。

## S2 · P0 · 命名 Profile 子进程可跨身份调用 HTTP API

- **证据：受控复现 + 代码观察。** `/api/conversations` GET `:10471–10484` 按查询参数解析 Profile 并读会话；`PUT :10486` 依据 body 选择 Profile。`resolveWorkbenchContext :7053–7081` 对多数工作台入口接受固定 `x-cortex-workbench: 1` 和自报作用域；外部 Agent 变更则 `resolveVerifiedWorkbenchAgentContext :6894–6998` 校验租约。`src-tauri/src/lib.rs:43–58,185–193` 向前端暴露宿主 secret 读取及终端命令；`src-tauri/tauri.conf.json:30–32` CSP 为 null，`src-tauri/capabilities/default.json` 对 `*` 窗口赋予能力。
- **触发和后果：** 另一个可访问 loopback 的本地进程，或被允许的本机网页，可自报 Profile 读取或修改对应 API 的会话数据；若应用 WebView 存在可执行内容注入且可调用宿主 IPC，则影响可扩大。前者已由下方合成子进程受控复现；未在本次读取用户会话或验证 WebView 注入，不能断言 CSP null 单独造成 XSS 或跨用户泄漏。
- **现有保护：** Origin 过滤、Profile 文件路径/symlink 约束、Bot 私聊从普通会话列表剔除；人工交接、外部 Agent 变更有更强认证；Tauri 插件权限配置限制部分系统能力。
- **最小止血：** 对会话、任务、设置、Bot 和 WS 建统一宿主/服务能力校验，服务端根据凭据确定 Profile 而不是以参数决定身份；收窄敏感 IPC 到明确窗口和操作，审视可执行内容入口并建立 release CSP。兼容前端/工具调用分别使用不同能力，避免把宿主密钥传给模型子进程。
- **目标与替换：** 一个可信宿主为每个窗口、会话、任务签发有限能力，撤销与退出同步，普通 Profile 无权伪称 default；可保留现有 HTTP/WS 和 Tauri，**无需因架构风格替换**。灰度按路由组启用、记录拒绝指标、测试后关闭旧入口；回滚只允许受保护的旧宿主路径，不能重新开放匿名接口。
- **验收/估算：** 跨 Profile 伪造、无 Origin/伪 Origin、WS 及多窗口、租约过期/撤销、宿主重启、合法工具调用覆盖；渲染注入和原生 IPC 另做受控测试。最小 3–6 人天；统一迁移 8–15 人天，依赖 S1。

## S3 · P1 · 主运行时策略及通用 ACP 不是强沙箱

- **证据：代码观察。** `server/security-policy.mjs:1–18` 明确命令/路径规则是纵深防御、非 OS sandbox；`server/extensions/cortex-security.js:310–418` 在工具调用层阻断/审批。`server/external-agents.mjs:57–59,408–412,559–576` 明确 project roots 是 cwd 选择约束、通用 ACP 仅支持 writable；`server/external-agent-protocols.mjs:246–259,299–305,337–345,1135–1140` 分别为 Claude writable 提供 macOS 写入限制/工具集，为 Codex 设置沙箱参数，通用 ACP 不具等价保证。`externalAgentEnv :20–34` 剔除部分凭据环境变量。
- **触发和后果：** 用户授权通用 ACP 或具 shell 能力的工作任务处理不可信内容，外部进程或复杂 shell 可触及其 OS 用户权限内的资源；设置项目 cwd 或文本规则本身不能保证文件、网络、子进程隔离。此为权限能力边界的代码事实，**未复现 Profile 绕过 D001、实际泄密或恶意 CLI 行为**，不应认定所有外部 Agent 都已越权。
- **现有保护：** D001 的命名 Profile/交接子进程检查、可信独立 Bot 标记、授权连接及作用域、ACP 只读请求拒绝、Codex 沙箱和 Claude 工具/写入约束、最小环境。工具启用与实际外部 CLI 对参数的遵守仍需对应版本验证；Claude 沙箱默认允许读取和网络，不能声称完整保密隔离。
- **最小止血：** 将无强隔离的 ACP 明示为可信本机进程并让授权绑定可执行身份、项目和任务；对需隔离的执行默认拒绝不支持该模式的连接，明确读、写、网络与子进程能力。敏感文件防护不能只靠命令字符串扫描。
- **目标与替换：** 每种执行器声明并实测可兑现的 OS 权限配置，宿主按任务发最小文件/网络能力；不支持强隔离的平台 fail closed 或清楚降级。可保留 ACP 协议和现有 adapter；若某执行器无法兑现所需 OS 隔离，仅替换该执行器/运行边界，**无需重写整个 Agent runtime**。使用影子审计与可撤回策略分阶段上线。
- **验收/估算：** 使用无害合成 fixture 和假 ACP/CLI 检查工作区外读写、符号链接、网络、子进程、取消与权限撤销；合法任务不能被误拦；各目标 OS/CLI 版本验证，不触碰真实凭据。能力声明/拒绝 2–4 人天；每平台强隔离原型与回归 8–20 人天，需 OS 专项评审。

## S4 · P1 · 有效等待任务与宿主退出未建立共同所有权

- **证据：代码观察；原生待验证。** `desktop-core-manager.mjs:127–137` detached/unref；`src-tauri/src/lib.rs:141–163,166–195` 启动 manager，未见按任务状态的退出协商。`cortex-core.mjs:14153–14177` busy 检查当前运行中的 task/room 等，未检查 enabled 且未来到期的持久任务；`:14205–14214` 仅初始父 PID>1 时建立孤儿 watcher，后续检测到 ppid=1 且不忙就请求退休。`:6150–6229` 独立定时器只在 Core 活着时扫描启用任务；`:6204–6221` 重启将 running 标 interrupted。`room-tasks.mjs:97–151` 运行任务存于 Core、与页面轮询分离。
- **触发和后果：** 有未来定时安排时退出 App，如孤儿 watcher 生效且没有当前 busy 项，Core 可退休，等待任务无法按时触发；相反初始即 ppid=1 时 watcher 不建立，空闲 Core 是否残留取决实际启动时序。尚未在原生 App 上复现；detached 存活不等于任务继续。普通 WS 私聊断开会 abort（`:14217–14224,16975–16981`），与用户安排的持久群任务是不同语义。
- **现有保护：** running 群任务进入 busy 检查；退出期间活动请求/引擎等阻止 SIGUSR2；任务中断可标记原因；无登录自启设计。不能据此认定满足 D009 的所有五状态。
- **最小止血：** 将有效已安排任务的权威状态纳入宿主/Core 生命周期协议：无有效任务收尾，有等待或运行任务保留，最后完成/取消后收尾；绑定真实 App 关闭而非依赖瞬时 ppid。复用现有记录，明确取消与重启状态。
- **目标与替换：** 手动启动的有界本地监督者按持久任务租约决定存活，等待不启动模型，不增加登录自启或强制唤醒；可在现有 Core/manager/Tauri 上实现，**不必新增后台平台**。先观察模式、双写判定对照，再逐步切换并可恢复旧启动机制；升级迁移不得丢有效任务。
- **验收/估算：** 同版原生包分别测关窗口与退出 App：无任务、运行中、定时/事件等待、最后结束/取消、正常休眠恢复；核对实际状态与副作用，监测等待模型调用 0、进程和资源；另测崩溃与重启。最小 4–8 人天，含原生验收及多平台可能 8–15 人天。

## S5 · P1 · Bot 事件去重与补跑只有局部组件

- **证据：当前代码观察 + V04 组件复验（历史固定快照，与本次相关文件哈希一致）。** `cortex-core.mjs:8714–8728` 对 event 每次新建 store；`bot-admission-guard.mjs:262–264,290–298` 去重 Map 属 store 实例。`:8752–8762` 群消息仍按稳定 eventId 检查幂等。`cortex-core.mjs:8427–8478` scan 从请求 body 接 jobs，claim/complete 分开提供；生产调用检索未找到它们的自动驱动或执行接线。`bot-admission-guard.mjs:456–477` running claim 无恢复，failed complete 移除条目并记录 key。V04 合成回放及总控复验仅证明组件现象，不证明真实任务已丢失。
- **触发和后果：** 相同事件重复但没有稳定 eventId 时，可绕过跨请求指纹去重；如果固定 eventId 则群消息的第二层幂等有保护。若未来接入补跑消费者，claim 后进程中断会留 running；目前未看到自动消费者，不能宣称真实自动任务已发生该损失。等待状态不会自动成为真实触发源。
- **现有保护：** 准入噪声与自循环过滤；群消息稳定 ID 幂等；补跑默认合并、超期过滤和已完成 key；群任务执行并发上限。保护范围不等于端到端执行。
- **最小止血：** 不宣传组件即自动执行；仅在已配置任务/可信来源接入持久去重键，按授权读取真实任务，幂等 claim/执行/complete，失败保留原因，中断后按租约与 attempt 恢复。确保先判重复和授权再触发模型。
- **目标与替换：** 现有权威状态源提供稳定事件 ID、受限重放和任务 attempt；补跑工作量按算术有界而非生成所有漏时槽。可扩展现有 Core/store，**不必新建调度平台或更换存储**；先影子对账、回滚不重放旧 side effect。
- **验收/估算：** 正常、重复同 ID、不同事件相同文本、超期、失败、claim 后重启、授权撤销、并发/有限补跑及真实执行回写；只在合成 fixture 进行。接线及恢复 5–10 人天；原生休眠及外部效果去重另计 3–6 人天。

## S6 · P2 · Tauri 安全配置依赖前端内容可信

- **证据：代码观察/待验证。** `src-tauri/tauri.conf.json:30–32` 未配置 CSP；`src-tauri/capabilities/default.json:5–20` 覆盖全部窗口并允许创建 WebView 窗口；`src-tauri/src/lib.rs:43–58,185–193` 暴露 secret 和终端命令。仅此不证明存在可执行注入、远程窗口可继承权限或某条利用链。
- **触发和后果：** 若不可信模型输出/文档/远程内容被错误当成可执行脚本渲染，注入的代码可能以当前 WebView 身份调用可用能力；实际可达性需原生包验证。现有 Origin 拒绝外域、渲染与 IPC 能力需分别审计，不能用 CSP null 独立判定漏洞成立。
- **最小止血及目标：** 收紧资源来源和 CSP、按主窗口/子窗口分配能力并把敏感命令绑定授权；保留 Tauri，**无需替换 UI 技术**。先统计所需资源与 dev/release 差异，逐项收紧并提供仅针对受控版本的回滚。
- **验收/估算：** 对 Markdown、链接、附件和 WebView 导航做无害注入反例；验证未授权窗口 IPC 与 secret 不可达，正常资源不受阻。2–5 人天；原生专项渗透验证另计。

## 执行证据、范围与交接

- `git status --short --branch`、`git rev-parse HEAD`：退出 0；确认 HEAD `36f8b8c...`，起始公共文档和任务卡已有未提交改动。本报告是唯一工作区新增文件。
- `git rev-parse HEAD:<path>` 对比 V06 副本的 `git hash-object`：Core、admission、profile-capabilities、external-agents、desktop-core-manager 五文件一致。将 V06 复制到 `/tmp/cortex-a12-assess-20261126/source` 后，以 `git ls-tree -r -z HEAD server` 逐项 `git hash-object`：137 个 tracked server 文件、0 不符（退出 0）；runtime/依赖为 V06 准备产物，并非新原生候选或可重建性证明。
- 受控探针 `env -i PATH="$PATH" HOME=/tmp/cortex-a12-assess-20261126/home TMPDIR=/tmp/cortex-a12-assess-20261126 node /tmp/cortex-a12-assess-20261126/probe.mjs`：Core 使用随机端口、仅合成 key，无真实模型或外部 Agent；最终退出 0，输出 `logs/probe-retry.log`。首次观察成功但 harness 等待已退出子进程时因 signal 退出码判断错误退出 13，保留 `logs/probe.log`；修正 harness 的 signal 状态后重跑，未修改产品代码。该 HTTP 客户端发送真实 Origin 并核对 CORS 响应；未实际启动浏览器页面或 Tauri。
- `rg`/`nl`/`sed` 读取本报告所列生产调用链；未运行完整构建，不调用真实模型、不读取真实凭据或用户会话。原生 App 退出、休眠、实际桌面 IPC、真实外部 CLI、攻击者浏览器和跨平台 sandbox 仍未验。V04 组件结果只引为历史受控证据，不升级为原生验收。
- 测试 Core 均已由 harness 结束；独立目录保存源码副本、合成 HOME、脚本和日志供总控复查。无登录项、外部服务或用户数据变更。下一步总控独立复验 S1 并确认威胁模型，随后决定优先级与授权切片；不要将本评估或 P1 目标直接作为已完成实现。


## S2 补证：命名 Profile 合成子进程穿过真实 HTTP 入口

总控要求区分同 UID 常规权限和产品 Profile 授权边界。本次在独立 HOME 启动当前 Core，合成创建 `a12-research`，写入 default 合成会话标记。`profile-boundary-probe.mjs` 用 `CORTEX_PROFILE=a12-research`、`CORTEX_EXTERNAL_AGENT_ALLOWED=0` 的合成子进程经 `/bin/sh` 执行本地 fixture 客户端；不发送 Origin 或凭据。实际 GET `/api/conversations?profile=default` 返回 200 且读取合成 default 标记；POST `/api/tasks` 自报 default、创建 disabled 合成任务返回 200，GET readback 确认归属 default。脚本还用真实 `server/extensions/cortex-security.js` 的 `evaluateToolCall` 和当前 `security-policy.mjs` 对相同 bash 命令按 unattended 模式判定 `allow/ALLOW`。退出 0，日志 `/tmp/cortex-a12-assess-20261126/logs/profile-boundary-policy.log`；此前直接合成子进程版本也退出 0，见 `profile-boundary.log`。复跑命令：

```sh
env -i PATH="$PATH" HOME=/tmp/cortex-a12-assess-20261126/home TMPDIR=/tmp/cortex-a12-assess-20261126 node /tmp/cortex-a12-assess-20261126/profile-boundary-probe.mjs
```

[OBSERVED] 这是同一用户 OS 权限之内、跨 Cortex 声称的 Profile 数据/任务授权边界；不是跨 OS 用户提权。工具策略函数被直接调用，实际 HTTP handler 和 shell 子进程已运行，但没有驱动模型或完整 runtime 的 tool_call，其他运行时门禁是否阻止此路径仍未独立验证。命名 Profile 如果可使用该 bash/子进程能力，模型或不可信输入可诱导同样的无 Origin API 请求；实际用户资料并未读取。受控环境里 HTTP 已证实不绑定调用进程身份，故 S2 从原代码观察 P1 上调为 **P0 产品隔离绕过**；外部 Agent 的独立密钥保护仍然存在，不能泛称所有接口绕过。优先为工具进程和宿主分别使用不可自报的能力，服务端绑定 Profile/用途，同时确保工具不能通过代理获得宿主密钥；仅做 Origin 或请求体 Profile 检查无法解决。验收还需通过真实隔离 runtime 发起同样的允许工具动作、在授权 UI 中完成正反例，验证默认会话及任务写入被拒，同时保护正常用户操作和独立外部 Bot 合法路径。
