# F03：工具进程最小隔离

2026-11-26（Asia/Shanghai）。第一阶段授权；F01 `73af954`，F02 正在修改任务租约和 pinned runtime。负责人 `f01_client` / GPT-6.1 Terra High，先做只读入口盘点与隔离可行性实测，不能越过 Core/runtime owner 修改。

先读 AGENTS → START → PROJECT D001/D006/D009/D015–D017 → STATE → 清单 F03 → F01/F02 卡。保留现有引擎、模式、Profile、Subagent、已授权外部 Agent 与 Bot；只加真正可验证的进程边界，不引入通用沙箱平台。

## 第一片：可行性与设计

- 盘点内置 shell、文件工具、MCP、Subagent 和外部 CLI 的真实 spawn 与凭据/env 传播。区分可信引擎和执行不可信命令的工具进程，不能盲目把需要模型凭据的整个引擎当 shell。
- 在合成 HOME、合成凭据、临时工作区实测当前 macOS 可用机制：允许工作区合法读写和必要系统依赖，拒绝宿主密钥/其他 Profile/越界写、子进程绕过和读取父进程环境等。实际失败就报告，不把 chmod、worktree、Prompt、命令黑名单当 OS 隔离。
- 网络/本机控制面和子进程继承须给具体取舍；F01/F02 token 不能代替沙箱。测试不可触碰真实用户目录、凭据、进程或联网模型。
- 只写独立 probe/test、自己的报告；此时不写 Core/runtime/现有扩展。先给最小实施方案、实际验证结果、需要移交的文件段、对原链路影响和未覆盖的执行器。

## 后续实施准则

总控确认实施段后再接线；受限执行器不可用时明确拒绝或退到已验证更窄能力，不能静默裸跑。尽量复用现有配置/脚本/pinned patch，不迁库、不更换模型。只读/受限执行的正反例与正常 shell/文件/子任务链必须同时验证。其他 OS 不伪称通过；必须标明能力或阻止不支持的受限模式。

报告 `docs/ai/reports/F03-process-boundary.md`：当前指纹、命令/退出码、真正观察到的拒绝和合法正例、剩余风险、建议最小接线、产物与进程。不要把可行性通过标为 F03 完成。

## 总控分片实施放行与交接

F02 已冻结并移交必要 Core/runtime/扩展段；旧快照与 stage 证据在 F02-implementation。负责人 f01_client 可修改 sandbox helper、security-policy 的实际路径保护、runtime shell/exec 与 file Operations 接口、MCP/扩展加载、Subagent/外部适配及 Core spawn/RPC 最小配置，同步 pinned patch/lock和自有测试。F06 resume/规划守卫、F05 IO、F07 输出段保留；其他共享文档由总控写。f01_server 只读协查入口，报告 F03-entrypoint-audit，不与实施抢写。

- 第一片已修复不存在目标经 symlink 逃出工作区的判定；这是确定性路径修复，不代表 TOCTOU 或 OS 隔离完成。
- 真实 shell/文件副作用尽量交同一个 deny-default 受限子进程。固定 read/write/edit 复用 Operations 缝，不用另一套 Agent 框架。必须保留读大文件、中止及正常写入；内部可信引擎仍持有其模型凭据，任意命令不继承。
- helper 默认禁网；生产接线复用当前任务和该工具实际通过的宿主授权，网络能力不得取模型自报字段。现有无人值守硬拒绝、Plan/Profile限制保留；不借补丁无提示切断已获授权的安装/调研/git等链路。若需要新增产品审批选择，先交具体影响与选项给总控。
- 受管工作区 `.cortex/work/<session>` 与 `.cortex/profiles/<id>/workspace` 必须以Core权威解析的精确目录放行；不得为此放开 HOME/.cortex全树。开发态受管worker/runtime依赖按明确文件/只读根或受管副本提供，不相信任意项目插件。
- 项目信任不等于引擎内执行任意JS可绕过受限任务。限制自动扩展发现时显式保留受管内置功能。MCP/外部CLI及其他spawn要同等保护，做不到就明确不承接受限能力，不裸跑或删除既有CLI自身参数。
- 任务sandbox及子进程不能创建敏感源硬链接、读取父环境或继承额外FD。已由另一个拥有宿主权限的进程预先复制/传入密钥，不能宣称由本sandbox撤回；不引入全盘inode扫描和持续监控。已知宿主敏感文件多链接可拒绝并提示；UI secret原子换inode避免旧链接获得新实例secret。威胁前提和剩余限制明确写报告。

先交每片实际证据并验证原链路，再合入最终同版；没有真实执行器测试不能关闭P0。

## 并行接线分工（节点 6627561 后）

f01_client 独占 sandbox/file/ticket helpers、runtime 工具与 MCP/配置命令/扩展加载、pinned patch/lock；f01_server 从只读改为实施 Core 的可信 initial/turn scope、各 headless spawn、受管模块复制、子 lease cwd/worktree 约束及 cortex-subagent 传递、宿主密钥原子发布。先直接对齐最小字段再改动，不共写 Core/runtime。F05 IO、F06 unknown/replan/resume、F07输出不改行为。f01_tests 真实 runtime 夹具已准备，待同版构建后复验。主控继续独占共享文档与 Git。

当前窄片补充：f06_retry已写Goal命令隔离及run-executor的宿主not_dispatched结果处理（报告F03-verifier-isolation）；f01_server继续独占外部manager/protocol和Core对应工厂、受管依赖保护；f01_tests写真实runtime/子任务状态/Git worktree验证及已分配的旧fixture适配。实际兼容限制见总控审计；用户未答复外部原账号登录取舍，不能标原链路全部保持。
