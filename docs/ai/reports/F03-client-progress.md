# F03 客户端运行时隔离实施进度（未完成）

## 已修改的范围

- `server/tool-process-sandbox.mjs` 用 macOS Seatbelt 构造拒绝默认的子进程策略，按 Core 可信 scope 授予工作区、scratch、固定依赖和获授权网络，排除宿主密钥、父进程环境和 Core 端口；宿主可追加只限 workspace 内的 denyWritePaths。`managedWorktree` 必须由 Core 校验，值必须等于规范工作区。
- `server/tool-file-{ops,worker}.mjs` 将固定读写操作交给受限子进程；`server/tool-shell-ops.mjs` 和 `server/tool-shell-watchdog.mjs` 启动受限 shell 和短命管道监督器。`server/tool-turn-tickets.mjs` 实现按 turn、call ID、规范 cwd、原命令哈希的一次性短期网络票据。`server/tool-sandbox-runtime.mjs` 汇合 scope、文件、shell 和撤销；最终 exec 命令与授权命令不一致时拒绝。
- `runtime/packages/coding-agent/src` 正在接 read/write/edit/bash、全部 tool_call hooks 通过后发票、私有 RPC scope、受管扩展快照加载。当前显式拒绝受限任务 MCP HTTP/stdio、配置 !command、extension exec、grep/find/ls/powershell，以及 builtin:cortex-purge/codemode 所注册的工具；shell 前缀或 spawn hook 改写的命令也明确拒绝；这些是兼容缺口，不是已完成的替代实现。
- `server/extensions/cortex-security.js` 保持硬拒绝不可由 full/parity 绕过。Core 配置和 Subagent 由其他负责人同时修改，未在此报告冒领。

## 已验证与明确失败

- `env -i ... node --test scripts/test-f03-tool-sandbox.mjs` 在本机 macOS 的合成 HOME 上当前 **12 通过、1 失败**（日志 `/tmp/cortex-f03-sandbox-final.log`）。已通过受管默认/命名 Profile/worktree、文件和子进程越界、环境变量、软链、硬链接检测、Core 端口排除、其他开发端口、正常 shell/超时、普通子进程在引擎 SIGKILL 后停止。
- **失败反例**：模型命令可在 sandbox 内启动 detached 新 session。引擎 SIGKILL 后 watchdog 杀原进程组，逃出该组的后代继续运行并在合成 workspace 写入延迟标记。同一合成 fixture 的 detached 新 session 子孙仍无法读取合成 host token，也无法在 approved 模式连接 Core 端口（单项 1/1）；但 turn 撤销不完整。失败断言保留，不能称完整进程树取消。
- denyWritePaths 定向实测阻止 `.git/config` 修改和 `.git` 重命名，普通 workspace 文件可写（1/1）。
- detached 后代继承 stdout 的定向反例通过：0.2 秒超时约 207ms 返回；其仍可能继续运行。
- `node --test scripts/test-f03-turn-tickets.mjs` 5/5：票据只能使用一次、错 turn/命令/cwd 失效，额外验证 shell 前缀改写被拒。
- 独立真实 Core→RPC→工具夹具在候选 bundle aeba0fed…、Core cfaae711… 通过：read/write/bash、secret/越界拒绝、普通取消、无 scope 启动拒绝及已注册 purge_status 拒绝；完整日志 `/tmp/cortex-f03-integration-run-4c1dWi/runtime.log`。此候选未包含稍后加入的 MCP HTTP 阻断，亦不是 pinned 构建。
- 受限源码变更已同步 engine.patch 和两个 lock 的 SHA-256 `88ec472c5b81ce0aeeeba5350fbc27b7a2e60585ccbce90aea160c98a3728d9e`，锁守卫 9/9；使用合成 HOME 与固定输入的 pinned 构建、TypeScript 和 RPC smoke 通过，日志 `/tmp/cortex-f03-runtime-verified.log`，入口 SHA-256 `a3472917bdcfc7151c645a9786217ce790eff9cb05e1736f1229895ceedf77bf`，完整输出清单 `/tmp/cortex-f03-runtime-manifest.json` 的 SHA-256 `cb0521b2920e853646fd69d8b46858bea4c0edb3100adc50be79131de86dbbcb`。该正式构建的真实工具链复验待 Core 冻结。
- 测试窗口在较早 Core 快照和 Subagent `590b827d…` 上对 desktop bundle 严格复验通过：scout、workspace worker、真实 Git managed worktree worker 的 `details.results[0].status` 均为 completed，worktree patch 内容和父工作区未写入均核实；日志 `/tmp/cortex-f03-pinned-run-zbH0dt/desktop-final.log`，详见 `F03-runtime-verification.md`。此前仅看外层完成而漏掉子任务 failed 的报告已由测试窗口撤回。Core `2f9b27c1…` 的同版最终重验仍由总控执行。
- 固定上游 runtime 本身不含 desktop 的 `builtin:cortex-purge`。在独立克隆的 F02 desktop 快照上覆盖 9 个 F03 运行时文件后，完整 `npm run build:offline` 通过；日志 `/tmp/cortex-f03-desktop-build.log`，入口 SHA-256 `2c67d0461b89c4e4e417017bc4808dad841d3a4092135293b671ba50f628a4d1`，84 文件清单 `/tmp/cortex-f03-desktop-bundle-manifest.json` 的 SHA-256 `3b850ed7fc5f10b3a0726bddba0e23ba18f6475313ac4da7fb27e3adedab1e92`。两种构建不能互称产品能力等价。
- **已过期的中间 stage**：Core SHA-256 `8203fa4c64e3d86bd5cd6f1d4d40e4daac7cee28df03f6cb26b9748260b6afe1`，以 desktop bundle 生成独立 `/tmp/cortex-f03-desktop-stage`，`--check` 通过（65 Core、16 扩展、84 引擎文件、purge/fujiang 载荷、Node 26 arm64，无凭据缓存）；staged Core 与 helper hash 匹配源码。1657 文件/链接清单 `/tmp/cortex-f03-desktop-stage-manifest.json` SHA-256 `d30a6bc71ad25c68fed2dc5795dbb10c3fc723e2bcf6c14bbd5345f3295df83c`。随后 server 发现 typebox 内链复制问题并撤销 Core 冻结；此 stage 不能作为最终验收，修复后须新路径重跑。未替换安装 App，未完成原生 GUI 验收。
- typebox 快照内链修复后，Core `2f9b27c1777178167c91a3affd36b294e57eab2e1216e056eb34b805b3e7e557` 重新冻结；独立 `/tmp/cortex-f03-desktop-stage-final2` --check 通过，65 Core、16 扩展、84 引擎文件、Node 26 arm64，凭据缓存扫描无命中。1657 文件/链接清单 `/tmp/cortex-f03-desktop-stage-final2-manifest.json` SHA-256 `579e86d772b28d0060c1c52a3941dc527372c7ba3d68ac8730bd76259ea4c2e7`；staged Core/helper hash 均匹配源码。
- root TypeScript 对 runtime `tsconfig.build.json` 编译显示既有 `extensions/loader.ts:366` 类型错误（本次未修改该行）；强制 emit 后 `node runtime/scripts/build-coding-agent-bundle.mjs` 出临时候选 bundle。此候选尚未经 Core→RPC→真实工具验证，不是正式构建或验收。
- AppleEvents 合成探针无不受限正向控制，task_for_pid 对照也未成立，不能将其归因 Seatbelt；Mach lookup 的合成注册/查找反例则在 sandbox 被拒。宿主已掌权恶意进程预先复制凭据不在本轮工具/子进程威胁模型内。

## 未完成

需要解决脱组后代的确定性撤销或明确经用户接受的降级；完成可用的受管扩展及 Subagent/MCP/外部执行器链；确认真实 Homebrew Node 和 Core 生成配置；运行完整的合成 HOME 真实 Core→runtime→工具正反例；完成冻结 Core 下 pinned 与 desktop 对应真实链复验。不能提交为完成、部署或替换已安装 App。生成的 runtime bundle 与 /private/tmp 下探针夹具为测试产物，未提交；测试均使用合成数据，不调用付费模型。
