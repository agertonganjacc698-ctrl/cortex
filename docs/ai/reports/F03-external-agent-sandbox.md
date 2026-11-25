# F03 外部 Agent 进程隔离交接

2026-11-26，GPT-6.1 Terra High。HEAD `dbdc09779541d81be40bf765a1479c7817e585d1`；这是共享未提交工作树上的受控工程结果，不是最终打包验收。

Core 依据已授权的 Profile、会话和工作区生成隔离范围；设置中的连接探测使用 Core 默认工作区和独立只读范围。ACP、Codex app-server、Claude 启动及 Claude `--version` 均经共享 macOS Seatbelt helper 启动，环境由 helper 提供，保留原协议管道和 CLI 审批/沙箱参数。Claude 不再嵌套执行 `sandbox-exec`：实际尝试返回 `sandbox_apply: Operation not permitted`；现由同一外层策略增加 `.git` 写入拒绝，合成测试保留普通工作区写入。已配置 CLI 不在可信可读路径、宿主范围不匹配、缺失 helper 或不支持的系统会拒绝，不裸跑。

Codex 仅在已授权调用时从固定 `~/.codex/auth.json` 读取经过非链接、文件拥有者、单链接、私有权限、大小与格式检查的文件 API key，并在其私有临时 HOME 写入最小副本；不读取 Cortex 凭据或复制用户配置、历史及其他文件。文件中存在 OAuth tokens、非 API key 模式或只使用钥匙串时，启动前明确拒绝，不做可能破坏共享登录的 refresh token 副本。Codex 官方源码的认证模式区分和 file store 配置见 [OpenAI Codex 认证模式](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/common.rs) 与 [配置参考](https://developers.openai.com/ja-JP/docs/config-file/config-reference)。实际用户登录未读取、真实 CLI/模型未运行；API key 在正常 stop/manager 退出时清除，但 Core SIGKILL 或断电可能遗留 0700 临时目录，不能宣称崩溃后清理。Claude 的宿主钥匙串登录不传入，失败提示明确说明；任意 ACP 的自有认证文件也没有通用映射，真实登录兼容仍待验证或决策。

验证（仅合成 HOME、假 CLI、本机端口，macOS）：

- `node --test scripts/test-f03-external-sandbox.mjs`：1/1；Core 实际启动假 ACP/Codex/Claude，检查输出、followup、ACP 取消、CLI 参数、Claude 独立版本探针，拒绝读取合成宿主私有文件、继承 Cortex/provider 环境、连接 Core 端口；Claude 写项目成功而 `.git` 未改。Codex 合成 API key 被复制、合成 OAuth 在启动前拒绝且原文件不变。
- `node --test scripts/test-external-agent-connections.mjs scripts/test-local-agent-protocols.mjs`：29 通过、1 跳过（该项为非 macOS 专用拒绝断言）；旧 manager/protocol 测试改为显式注入合成沙箱范围与 scratch，未增加生产旁路或删除原平台内断言。非 macOS 的真实进程测试分别条件跳过并有 unsupported 拒绝断言；该环境未实际执行。
- `node --test scripts/test-f03-host-install-integrity.mjs scripts/test-f03-host-scope.mjs scripts/test-f03-host-goal.mjs scripts/test-f03-external-sandbox.mjs`：4/4。新增源码安装目录重叠拒绝；typebox 可信源内符号链接复制成实体，逃逸链接拒绝。先前 Node v26 `fs.cpSync` 的 `dereference` 在本机实测仍保留内部链接，现采用逐项复制实体。
- `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f03-subagent-result.mjs scripts/test-f01-subagent-auth.mjs`：3/3。修复成功 `agent_settled` 被正常 stderr 误报失败，同时保留显式模型错误失败。
- `test-profile-no-external-agents.mjs` 先未带依赖 hook 因 typebox 无法加载；带 hook 重跑 3 unit 通过、1 E2E 失败：旧假 ACP fixture 写授权工作区外的日志后退出 1，测试 owner 需把 fixture 放入授权范围再复验；不能称该原链路已通过。

冻结源码 SHA-256：Core `2f9b27c1777178167c91a3affd36b294e57eab2e1216e056eb34b805b3e7e557`；Subagent `590b827db24a3e5fd2cdccb278324b390029a083c73163beb723812cefacaf1b`；external-agents `371b0e2ccce7b4e206e598f6e55655c1f9ec68e47273dbb9a8e9134f68d7617d`；external-agent-protocols `66336909b53397b6d1bbf2052b8558515916532321ad1528e9b63f8a8b4b4ff1`。

未完成：真实桌面/真实模型/真实外部 CLI、最终同版 stage、profile E2E、其他平台、进程后代主动脱离进程组的可靠清理，及用户对登录兼容的选择。测试临时合成 HOME 与探针文件保留系统临时目录；正常执行的 Core/子进程已由各测试终止，未操作用户现有服务。不要把此报告作为 F03 完成或用户接受。

## 2026-11-26 CI fixture 修复

HEAD `5a7f54180203a550e5fc898260193ca45c168651` 的 Linux CI 失败日志显示，外部 Agent fixture 把 `TMPDIR` 设置为合成 `HOME`，导致宿主拒绝临时目录重叠；host-scope fixture 同样在 engine 启动前超时。现将 host-scope、host-goal、external 三组 fixture 的合成 HOME、TMPDIR 和工作区放在独立兄弟目录，不改生产隔离。外部非 macOS 分支新增假 runner 启动标记不存在的断言，并保留系统不支持和零副作用检查。

macOS 实际运行 `node --test scripts/test-f03-host-scope.mjs scripts/test-f03-host-goal.mjs scripts/test-f03-external-sandbox.mjs`：退出 0，3/3；相关文件 `git diff --check` 通过。本机为 Darwin，未发现 Docker、Podman 或 Colima，Linux 修复尚未在 Linux 实际验证，须等待同版 CI。未更改产品源码、真实模型或凭据；测试合成目录留在系统临时目录，测试启动的 Core 已终止。
