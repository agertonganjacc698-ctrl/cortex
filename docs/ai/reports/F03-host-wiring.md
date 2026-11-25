# F03 宿主接线记录

2026-11-26，GPT-6.1 Terra High。基线 HEAD `662756186d939558adf52cf5bae27521f3316795`；共享工作树仍有其他窗口进行中的 F03 runtime/helper 和 F06 verifier 改动，本记录不代表全项冻结或验收。

本窗口改动 `server/cortex-core.mjs` 与 `server/extensions/cortex-subagent.js`：每个交互或 headless engine 从宿主身份创建随机代次及 canonical workspace 配置；独立 scratch 与 managed 临时目录由 Core 创建，固定扩展/TypeBox 及隔离模块从产品受管源复制，Node 使用真实安装路径及必要 Homebrew 依赖根。交互启动不激活任务；逐轮发送 sandboxReadOnly，撤销通过私有 clear RPC 等匹配确认，下一轮等待确认。Goal/Handoff/Kanban/Bot 相关启动使用调用点的宿主身份和边界；Goal verifier 收到初始/当前 Profile 与 Kanban ceiling 交集及逐命令检查，原 F06 回调保留。Subagent 的 `CORTEX_WORKSPACE` 指向自身 cwd，且不继承父 sandbox 配置，Core 按父 lease 签发新范围：共享目录须等于父目录，其他目录须匹配当前 session/Profile 的运行中子任务和受管 worktree 绑定。此处检测是绑定记录和路径测试，不是实际 Git 身份的运行时复验。已有 UI secret 发布实现本来即使用新文件 fsync/rename，未改动。

自有测试：

- `node --test scripts/test-f03-host-scope.mjs`：退出 0，1/1；合成 HOME、假 engine、本机端口。校验宿主配置、初始无活动 turn、子目录越权拒绝、合法共享目录和虚构 binding 记录的 worktree 正反例、clear ACK 时序、正常关闭清理；并实际调用 macOS Seatbelt Node 文件 worker，工作区读写成功，合成 UI token 拒绝读取。虚构 binding 不能代替真实 Git worktree 测试。
- `node --test scripts/test-f03-host-goal.mjs`：退出 0，1/1；真实 Core Goal 恢复/验收路径，合法命令执行并完成，no_shell 和 custom 禁命令均阻止派发，验证无 unknown action。
- `node --test scripts/test-f03-verifier.mjs`：退出 0，8/8；由 F06 owner 编写，覆盖缺 scope、系统隔离读写、停止和 not_dispatched。`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f01-subagent-auth.mjs`：退出 0，2/2；为旧合成 Core 子代理链，不代表 F03 完整子进程运行验收。
- `node --check` 对本窗口两源码文件成功，`git diff --check` 对本窗口源码与测试成功。

指纹 SHA-256：Core `cfaae7116a4fe5bafb2b8b485253965c28afb1fc4b412ede0ec1d51f9e8fd698`；Subagent `a1f18f77d56655535605720a3ad02fc24eaca8842e6d110862aef3ad841582ec`；host scope 测试 `a00ddbbae8a6d9faab213fb95d167888338f0a0ad1c6378e383ddce11d29eccb`；host goal 测试 `22f0fbed153a5119547ad3ca0b643bbc13c84c41beae62d7f43b0c31706d3225`；verifier `e234200d44571e5f142a2e441f9a8979ae3ef8374ea123c540686a2524669baa`。并行修改可能令以上立即过期，应在最终同版验收重取。

未完成：真实 runtime/打包重建同版联测、真正 Git worktree/子代理全链、MCP/外部 CLI 的保留能力、桌面/真实模型验收均需后续证据。runtime owner 已发现命令后代另建 session 后可能逃过进程组清理；此前确有工具执行的撤销/崩溃即时收尾不能视为完整，需进一步修复或明确阻断，不以本测试绿灯关闭 F03。旧 `test-f02-turn-authority.mjs` 的假 engine 需要新增 clear ACK；总控已通知适配。测试使用临时合成 HOME；正常 engine 关闭时 managed/scratch 已验证清理，测试 HOME 留在系统临时目录，未接触真实模型、用户凭据或现有服务。

后续外部 Agent 片及安装源修复已替换本报告的源码指纹；最新源码/验证见 [F03-external-agent-sandbox.md](F03-external-agent-sandbox.md)。
