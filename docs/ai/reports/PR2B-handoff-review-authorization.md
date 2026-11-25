# PR2B：跨 Profile 人工答复与验收授权

2026-11-25（Asia/Shanghai）

## 结果与范围

[OBSERVED] 两个人工写入口现在要求有效桌面宿主凭据，且只允许交接来源 Profile 代表用户答复当前问题或验收当前结果。目标 Profile 可以继续查看交接，但不能以目标角色答复或验收。Supervision 在来源侧显示对应操作；纯浏览器预览和非本机 Core 连接显示只读说明。原会话回传、双侧交接权限及其他入口未改动。

[OBSERVED] 使用现有 `get_workbench_agent_secret` Tauri IPC 获取 Core 每实例生成的宿主密钥；Core 以恒时比较验证该密钥。现有实现将密钥写入本机 runtime 的 0600 文件，安全策略拒绝 Agent 工具读取，子引擎环境剥离密钥；它不是普通的固定请求头或请求自报身份。前端仅向既有本机 `127.0.0.1:8765` Core 发送密钥，预览不能取得该 IPC 凭据。人工操作不接受 Agent 的 capability 租约。密钥认证的是本地桌面宿主，而非独立操作系统用户或每个 Profile 的人类身份；宿主选择的 Profile 必须是权威账本中的来源方，这一角色判断本身不构成身份认证。它沿用现有单用户桌面信任边界，不能抵抗同一系统账户下能直接读取凭据的进程或已攻陷的桌面前端。

[OBSERVED] 写入时在账本同一次同步读取、校验和保存中检查来源角色、必须匹配的 attemptId、状态；答复还须匹配当前 questionId。验收仅限 `in_review`，答复仅限有问题的 `awaiting_human`。忽略请求自报的 responder/reviewer；账本记录用户和已核对的来源角色。原有 mailbox 原子替换及 Core 单实例机制保持不变；该存储没有跨进程事务锁，本次没有引入新的锁或扩大并发保证。内部存储方法现有调用方式和结果投递未改变。

## 验证

- `node --test scripts/test-handoff-human-authorization.mjs`：1/1 通过。隔离 HOME 和合成账本中，合法宿主与来源角色完成答复、FAIL、重试及 PASS；缺少身份、缺少角色、目标方角色、旧尝试和重复验收均拒绝，并逐字节比较拒绝前后的账本。旧验收尝试在实际产生新尝试后复测。
- `node --test scripts/test-handoff-supervision.mjs scripts/test-dual-profile-handoff.mjs scripts/test-plan-system.mjs`：11/11 通过，包括隔离双 Profile A→B→A、回原会话和 Plan 状态机回归。
- `./node_modules/.bin/tsc --noEmit`、两个服务端文件 `node --check`、已跟踪 Core 的 `git diff --check` 通过。

[UNKNOWN] 未启动或安装桌面应用，也未进行真实桌面渲染、IPC 到实际窗口的端到端验收；HTTP 集成测试使用隔离 Core 生成的测试宿主凭据。前端在自定义 Core 地址下有意只读；若未来需要远端桌面连接，须先提供绑定对应 Core 的可信宿主身份机制，不能把浏览器预览或请求 Profile 当认证。现有系统账户级密钥防护和单 Core 进程假设不等于 OS 沙箱或多用户身份系统。

未提交、推送、安装或发布；未修改其他路由业务、Goal/UI 看板、打包、Bot 或共享记录。工作树及暂存区的既有内容保留。
