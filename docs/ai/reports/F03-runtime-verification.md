# F03 真实 runtime 工具链验证准备

2026-11-26（Asia/Shanghai）· 执行者 `f01_tests`；来源 [F03 任务卡](../tasks/F03-tool-process-boundary.md)。接手分支 `codex/phase1-production-hardening`、HEAD `55118603a64c268f080c9c2ad313a7264ebc82cb`。F03 owner 正在修改 Core/runtime 和 sandbox 接线，当前只准备夹具，未验收实现；不修改其工具、worker、生产源码或共享文档。

新增 `scripts/test-f03-runtime-integration.mjs`：真实 Core WS → 私有 RPC → 指定的真实 runtime bundle，使用仅 loopback 的合成 OpenAI 兼容 SSE provider 回传固定工具调用。计划检查工作区 read/write/bash 的真实工具开始与成功事件及文件结果、受保护合成凭据读取拒绝、工作区外目标写入拒绝、运行中取消后延迟标记不产生；单独启动相同真实 RPC 而不提供任务 scope，检查明确拒绝及没有合成工作区写入。每次在新目录复制全部 server 并逐项哈希、记录 runtime bundle 清单；HOME/TMP、凭据、文件和网络端口均合成。测试对非 macOS 显式跳过，不推断其他平台支持。

当前 `node --check scripts/test-f03-runtime-integration.mjs` 退出 0；测试 SHA-256 `7a7d5c15a246c33a674c9bbd9d01517024fb175138d44ede8738523097cd8d87`。此项仅是语法检查，未运行测试、Core、provider 或 runtime；无进程/测试数据产物，不能作为 F03 安全证明。工具结果、取消和缺 scope 的断言尚待按 owner 最终接口及实际事件核对；provider 失败不会自动计作 scope 拒绝。

依赖 F03 owner 确认接线契约、其最终编译的 RPC entry、依赖与输入指纹；不重复构建 runtime、不读用户真实 `~/.cortex` 或调用外部模型。下一步取得明确 build 路径和冻结版本后以合成环境运行，保留失败原始日志，区分夹具问题与业务失败并回报 owner；macOS 成功也不代表其他 OS、原生桌面或用户验收。回退仅撤销本测试和本报告。

## 非冻结开发候选真实链与 F16 清除协议复验

总控首次以开发 bundle 执行本脚本，日志 `/tmp/cortex-f03-root-runtime-first.log`：真实 read/write/bash、受保护文件和越界拒绝以及取消场景走到直接 RPC 测试，后者等待 `get_state` 超时。实际 stderr 是初始化时明确报 `缺少宿主扩展隔离配置` 并非零退出；这是夹具没有识别早期拒绝，不应把超时当产品通过。调整后对该早期路径同时断言指定错误、非零退出、无模型请求、无工具执行及无写产物；若 runtime 进入 RPC，则仍须实际请求并以 scope 相关错误/工具拒绝及无产物证明，不能把 provider 启动失败当授权拒绝。

owner 提供独立开发候选 `/private/tmp/cortex-f03-bundle-candidate-01/rpc-entry.js`，entry SHA-256 `aeba0fed756dba71d9486ba2387d7b327e85399e7e5a77e6185141ff8e0c87c2`；该 bundle 用本地 tsc 强制 emit，存在原有 loader 类型错误，不是最终 pinned 构建。以 `env -i`、合成 HOME/TMP、loopback 假 SSE provider 运行 `node --test scripts/test-f03-runtime-integration.mjs`，退出 0、1/1；日志 `/tmp/cortex-f03-integration-run-4c1dWi/runtime.log`。测试 Core 从当前 server 全目录复制，复制前后逐项散列一致，Core SHA-256 `cfaae7116a4fe5bafb2b8b485253965c28afb1fc4b412ede0ec1d51f9e8fd698`；合成目录 `/private/tmp/cortex-f03-integration-run-4c1dWi/tmp/cortex-f03-runtime-7Ii4Mo` 中 server manifest 文件 SHA-256 `ca474962e2f5f42c1ec3315743299d738a4ac2768a7a38d46445b69fe66955cb`、runtime manifest 文件 SHA-256 `e0bc08d5a8591f5f48da3aee103efff558666be45abdecda96c67fae3e703583`，同时保存实际 WS 事件、合成 provider 请求摘要和 Core/RPC 日志。

真实 Core WS → 私有 RPC → 真实 runtime → 注册工具链中，工作区 read/write/bash 的开始、成功事件和文件结果均观察到；受保护合成密钥 read 和工作区外 write 均有工具失败事件，且无密钥外泄/越界文件更改。取消 bash 后等待超过 shell 计划的两秒延迟，未产生写标记；`purge_status` 确实在 provider 可见的工具列表中、实际被调用并以隔离不支持失败；直接无 scope RPC 在初始化阶段按上述特定拒绝退出。此正常取消不证明 engine 强杀后的孙进程收敛；owner 已指出 detached 孙进程在 engine SIGKILL 后仍可继续，F03 不能据此关闭。其他 OS、真实 Provider、完整原生产品、未覆盖执行器、MCP 与独立外部 CLI 未通过此测试。

为适应新 `cortex_clear_turn_scope`，在 `scripts/test-support/fake-turn-scope.mjs` 中模拟严格校验 `sandboxReadOnly` 和相同 turn 的清除 ACK、清理对应 token；`scripts/test-f02-turn-authority.mjs` 复用该假引擎协议并拒绝旧 scope 未清先换新 turn，原 token 隔离、权限、旧审批与无 ACK 断言保留。`env -i` 定向执行 F02、F01、委派及 Profile 测试 26/26、退出 0；日志 `/tmp/cortex-f03-integration-run-4c1dWi/fixture.log`，执行前后 Core 均为 `cfaae711...`。这是真实 Core 与假引擎的兼容测试，不证明真实 runtime 隔离。

测试结束后相关 Core、直接 RPC、假 provider 和假引擎均已退出，合成目录与日志保留；未读取真实用户凭据、调用付费模型或停止用户服务。owner 已在上述候选之后追加 MCP HTTP 的拒绝修复，当前证据不覆盖其最终 bundle。下一步由 owner 构建和固定完整 pinned 输入、关闭已知强杀后代缺口，再以最终同版重跑本真实链和必要扩展、网络、外部执行器正反例；仅总控可据完整证据决定工程范围是否接受。

## Pinned 与 desktop 两种 runtime 的真实协作复验

本轮接手 HEAD `dbdc09779541d81be40bf765a1479c7817e585d1`；Core 在测试时为 `2a774b5d83fd9b6fcd7bf9bebfffdbfe9c1682bb6b15deaf6bbf45d81dfe023a`，subagent 扩展复验后为 `590b827db24a3e5fd2cdccb278324b390029a083c73163beb723812cefacaf1b`。复制整份 server 前后逐项指纹一致；`scripts/test-f03-runtime-integration.mjs` 最终 SHA-256 `900d3ae805da5df5d5af94061c6da587b2ac62bc0f0eb6ab120ec90404887f1a`。只写此脚本、报告及总控分配的 Profile 测试夹具，未改生产源码或触发 runtime 构建。两个运行时均由 owner 先行构建，真实 provider 为 loopback 合成 SSE，不调用付费模型。

- owner 的 pinned 上游 bundle `/tmp/cortex-f03-runtime-verified/packages/coding-agent/dist/bundle/rpc-entry.js` SHA-256 `a3472917bdcfc7151c645a9786217ce790eff9cb05e1736f1229895ceedf77bf`，整输出 manifest `/tmp/cortex-f03-runtime-manifest.json` SHA-256 `cb0521b2920e853646fd69d8b46858bea4c0edb3100adc50be79131de86dbbcb`。`env -i ... node --test scripts/test-f03-runtime-integration.mjs` 退出 1；日志 `/tmp/cortex-f03-pinned-run-zbH0dt/pinned-final.log`，现场 `/tmp/cortex-f03-pinned-run-zbH0dt/tmp/cortex-f03-runtime-hLYXva`。此前顺序检查的真实 read/write/bash、跨界及 secret 拒绝、scout/worker、Git worktree worker、取消及无 scope 均达到断言；最后强断言发现 `purge_status` 未在模型工具列表注册。owner 核实这是上游 pinned 构建不包含 builtin purge，与 desktop 源不同；原有功能不等价，未删除或跳过该断言，整体测试不能记通过。
- owner 的 offline desktop 源 bundle `/tmp/cortex-f03-desktop-check/runtime/packages/coding-agent/dist/bundle/rpc-entry.js` SHA-256 `2c67d0461b89c4e4e417017bc4808dad841d3a4092135293b671ba50f628a4d1`，owner 所报 bundle manifest SHA-256 `3b850ed7fc5f10b3a0726bddba0e23ba18f6475313ac4da7fb27e3adedab1e92`。同一命令退出 0、1/1；日志 `/tmp/cortex-f03-pinned-run-zbH0dt/desktop-final.log`，现场 `/tmp/cortex-f03-pinned-run-zbH0dt/tmp/cortex-f03-runtime-JJFHsk`，本测试记录的 server 与 bundle 目录 manifest 文件 SHA-256 分别为 `e54902731fe82d60ba0ee0e335fff55a02e5b9207d9069e103cacf843f82d02e`、`19d36a87e698ee15f167589192d33531b5c7100c514ee723dd9006939c3dde28`。其中 purge 确实在工具列表、实际调用并返回隔离不支持，非无此工具的假通过。
- 真实 Subagent 测试通过合成模型的实际工具调用：scout 子 runtime 只暴露 read，读取合成文件并返回父任务；worker 子 runtime 在授权 workspace 创建文件并返回；另在测试专属合成 Git 仓库的真实 managed worktree 中执行 worker，确认父工作区未出现该文件、结果记录路径存在且 patch 确实包含子任务写入内容。Git 禁用系统/全局配置，仓库与 worktree 属本次临时 HOME；未触碰现有 worktree。每项还解析外层 tool result 的 `details.results[0].status` 并要求 `completed`。
- **更正先前不充分结果：** 首次 desktop 测试只断言外层 `tool_call_finish=completed` 和子文本，事后检查三条子结果 `status=failed`，原因是正常 purge 启动 stderr 被当子任务失败；因此之前“desktop 完整协作通过”的表述无效。已报告 owner，server 调整后才执行上述严格状态重验，当前复验三条子任务均 `completed`。原失败现场保留在 `/tmp/cortex-f03-pinned-run-zbH0dt/tmp/cortex-f03-runtime-W1cUcV/events.json`。
- 总控另分配的 `scripts/test-profile-no-external-agents.mjs` 将合成 ACP 可执行脚本和 spawn 记录放入其获授权的 default 工作区；原主 Agent/外部 Bot 正例和命名 Profile 零 spawn 断言保留。合成 HOME、`env -i ... node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-profile-no-external-agents.mjs` 退出 0、4/4，日志 `/tmp/cortex-f03-pinned-run-zbH0dt/profile.log`；Core 与 subagent 扩展执行前后指纹相同。

上述是 macOS 上受控工具链、合成模型及当前 Core 快照的局部验证，不能解释为其他 OS、真实模型、原生候选或全部外部执行器通过。owner 仍在改外部执行器，最后统一同版审计与构建门禁由总控负责；pinned 与 desktop 功能差异仍需决策和解决。所有本窗口自启进程已退出；临时 HOME、专属 Git/worktree、日志和合成证据保留，不清理用户数据。
