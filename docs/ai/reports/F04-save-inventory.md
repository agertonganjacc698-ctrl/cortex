# F04 双通道保存只读盘点

2026-11-26（Asia/Shanghai）；执行窗口 f01_client / GPT-6.1 Terra High；来源 `docs/ai/tasks/F04-chat-save-failure.md`。当前仅静态盘点、方案和交接，尚未实施 F04 或运行故障注入。分支 `codex/phase1-production-hardening`，HEAD `7d74051f4274bccd8cc7c5a995f0af428c92e697`，产品输入 `36f8b8c`。F01 和总控回归存在大量未提交修改；尤其 `chatPersistence.ts` 已有 F01 coreFetch 接线，F04 不覆盖它。本窗口只新建本报告，未改产品源码、共享文档或测试。内容指纹：`src/lib/chatPersistence.ts` c6b183e4a1a017b777cbfd22211fbf9abcac671a83442149b82366fc581c4103；`src/store/useChatStore.ts` a9110e0b35a972f7f274d85756bbcdf258859226850f9445a34ca5b0700f4b44；`src/components/sidebar/Sidebar.tsx` 134e97ad36cb6d426d81e50feb974a6505254e726e6e51b8e17651b419ba3e87；`server/cortex-core.mjs` 1334419371647c7b7360cc86bd3a493f2046ebe19c63cb1ee22ca790d2ebdda0。

## 路径与失败边界

1. **WebView 本地缓存**：`useChatStore.ts:114–168, 666–672` 的 Zustand storage 以 400ms 节流将 `sessions/activeSessionId` 写入 `cortex-chat-clean-v4`，pagehide、beforeunload、隐藏也 flush；当前先将 `pendingChatPersist` 清空，再 `JSON.stringify`/`localStorage.setItem`，任何序列化、配额或访问异常均被吞掉。内存聊天仍可能存在，Core PUT 也可能成功，不能断言全部丢失；关页后该未持久化本地副本不再有保障。
2. **Core PUT**：`chatPersistence.ts:305–342` 订阅状态、400ms 防抖、把 `{profile,sessions,activeSessionId,deletedIds,deletedSessions}` 发到 `/api/conversations`；timer 到期或 profile 切换时先清空 `pendingSave` 再发送，拒绝、401/500 和网络异常既不保留该待提交快照，也没有可见状态；未被新改动触发前不会自动重试。`response.ok` 才更新 `lastPersistedIds`；并非所有响应会假报成功，但失败被静默。`pagehide` 的 keepalive 是尽力发送，不保证异步认证、序列化或服务端落盘完成。Core 每次成功按已有接口返回 `{success:true}`，没有请求版本/完整提交内容证明；只能将其表述为请求被 Core 接受，不在 F04 声称跨窗口权威提交已解决。
3. **加载及切换**：GET 成功才设 `hydratedProfileId`，`loadSeq` 和当前 profile 防止旧 GET 覆盖新 profile；读取失败每秒重试且不 PUT 空快照。`reloadChatsForProfile` 尽力 flush 旧 pending 后立即清空可见状态并 GET 新 profile，flush 不等待也不检查结果；失败快照离开当前视图且无可恢复入口，快速 A→B→A 时后续 GET 可能早于 A 的 PUT 完成。全局 `pendingSave`/`lastPersistedIds` 不足以独立保存多个 profile 的未确认内容。Zustand 本地缓存使用单个全局 key，必须与其 profile 标记协调；不能简单跨 profile 共享最新 pending。
4. **删除及 Bot**：`deleteSession`/`clearAllSessions` 先在内存删除，Core 的 `deletedIds` 从 `lastPersistedIds − 当前 id` 计算；服务端 merge、30 天会话 tombstone、项目 tombstone 和 private Bot 排除见 `server/cortex-core.mjs:10627–10725`。项目移除在 `Sidebar.tsx:1484–1498` 先等 `deleteProjectId` 服务端确认再广播、删内存，失败提示；普通会话删除没有同等确认。Bots 直聊另走独立持久通道，本卡不能将 Work 会话缓存改造声称覆盖全部 Bot 存储。

## 静态可达反例，尚未动态复现

- **快照与标记分裂**：`flushChatPersist` 抛错被吞后，`loadFromDisk` 仍无条件调用 `rememberChatProfile`（`chatPersistence.ts:227–232`；后者自身也吞错）。若 A 的本地快照已存在，B 快照因配额等失败，而 B 的短 marker 写成功，启动时旧 A 快照可能被误认成 B 本地快照并进入初次合并（删除墓碑仍会过滤）。`reloadChatsForProfile` 时中间空/新状态也会触发 Zustand 写，marker 更新与实际写不在同一事务。要防止跨 Profile，必须将每次实际快照写入与对应身份绑定，不能只在异常时显示 toast。
- **新增在途后删除**：旧 `lastPersistedIds` 不含新会话 S；S 的 PUT A 在途时用户删 S，下一 pending 根据旧集合计算不出 S 的 deletedIds；若 A 落盘后再收到空 snapshot 的 merge PUT，S 可再次出现。发送序号只在 timer 发请求时递增；较新状态已生成但未发出的窗口，旧成功仍可能更新确认集合。修复需将已确认、在途和本窗口未确认中已见过的 ID 都纳入删除意图，并一直保留 tombstone 到对应已确认请求；对每次状态变更建 generation，而不是只给请求编号。
- **旧响应/切换**：当前 seq/profile 条件只能限制响应更新全局 confirmed IDs，并不能保留失败的 A 快照、重放 A→B→A 时覆盖顺序，或阻止 Core 收到旧请求。单窗口同 profile 的发送次序可以受控；跨窗口仍无服务端版本/CAS，不能宣称 F04 即解决 F08。

## 最小修复建议（待总控放行）

- 保留 Zustand 原 key、JSON 结构、Core PUT/GET 及 400ms 节流。为每个 profile 维护内存中的最新待提交快照、单调 generation、发送中快照、确认集合与累计墓碑；单 profile 最多一个在途写，其他改动合并为最新待发状态。失败保留快照/墓碑，有限退避重试并允许手动重试；确认只作用于该请求的 profile 与 generation，不能把更晚变化标为已保存。切回 profile 时先按服务端墓碑/项目 tombstone 过滤，再把该 profile 尚未确认的内容合入其视图；按既有项目删除确认结果废弃相应待写内容，避免旧快照重新出现。持久删除以服务端已有 tombstone 为界；先保存还是先删除需定向验证。
- 给本地持久化包装器明确返回结果并在写入时绑定快照 profile。单个全局 key 与 marker 非原子：建议先写一个不会被当作旧无 marker/default 的失效标记，确认成功后再写快照，最后写正确标记；任一步失败，不能把旧快照认作新 profile 的有效缓存。保留失败快照及身份供重试/复制。此方案会改变写入顺序，不改既有 payload，须测试中途每一步失败、旧无 marker 默认 Profile 迁移以及其他窗口的 storage/BroadcastChannel；若无法证明多窗口标记安全，要向总控上报，不将其宣称为 F08 版本控制。
- 状态展示分别标明本地缓存和 Core 请求的 pending/失败/恢复，提供单次重试及按原 profile 的明确复制/导出入口。双通道失败且仅存内存时明确提醒关闭/刷新会失去待保存内容；复制/导出失败也可见。只显示在途所属 Profile 的内容或让用户显式选择，避免切换后泄露另一个 Profile。初始化 GET 失败与本地写失败应可区分；不得因一边成功掩盖另一边失败。
- 测试应使用模拟 localStorage/fetch/可控时钟及合成 profile，覆盖序列化、setItem 不同写入步失败/恢复、Core 断网/401/500/恢复、两边失败、修改合并、A→B→A、旧响应迟到、新建在途后删除、项目/会话墓碑、Bot 私有会话、pagehide、旧缓存迁移和每 token 节流。断言请求顺序、各 profile 的快照内容、pending/generation 与 UI 状态，不只检查调用次数。原有普通会话、项目删除、F01 认证回归仍需同版执行。

## 核查与未验项

实际只运行 `git branch --show-current`、`git rev-parse HEAD`、`git status --short`、`git diff -- src/lib/chatPersistence.ts`、`rg`、`nl`/`sed`、`shasum -a 256` 等只读命令；未启动服务、模型、浏览器或测试，未读取真实聊天/凭据。上述反例是按源码时序得到的推断，不作为动态复现或安全验收通过。未建立本任务隔离运行目录、无本任务进程/端口；前一 F01 临时目录按其报告保留。回退仅删除本报告或逐项恢复后续经授权改动，不覆盖 F01/总控修改。下一步待总控固定 F01 门禁并核定具体写入范围后实施和运行合成故障测试；损坏存储保护由 F05，服务端权威版本/跨窗口一致性由 F08 另行处理。

## F04 实施与定向验证（2026-11-26）

总控放行后基线 HEAD `73af954ca7902193825c1b9c207d1c49c485560d`，F01 工程基线已提交；F02/F05/F06 在共享工作区并行修改其文件。本窗口实际修改 `src/store/useChatStore.ts`、`src/lib/chatPersistence.ts`、`src/App.tsx`；新增 `src/lib/chatSaveQueue.ts`、`src/lib/chatSaveStatus.ts`、`src/components/persistence/ChatSaveNotice.tsx`、`scripts/test-f04-chat-save.mjs` 与 `scripts/f04-restart-fixture.mjs`。没有修改任务卡禁止写入的 F02 源文件，没有提交或切分支。

- 原 `cortex-chat-clean-v4` Zustand `state/version` 保持可读；每次一次 setItem 的 envelope 带 `cortexProfileId`、未确认的 `cortexDeletedIds` 和 `cortexProfiles` Profile 分片。原 key 的 legacy 默认快照与旧 marker 继续按原归属规则读取；分片读取按选定 Profile 隔离，B 写入不会挤掉 A 的已保存快照。写失败保留原 envelope 与内存 pending。分片增大缓存占用，配额失败会显示，不静默删除其它 Profile；跨窗口对同一 localStorage key 的竞争仍待 F08。
- 每个 Profile 的 Core 队列保留快照、删除意图和 generation，单窗口同 Profile 一个请求在途；新改动不会被旧响应确认，失败保留待提交内容，最多三次自动尝试并提供手动重试。Core PUT 最长等待 8 秒，中止信号传递给 fetch；必须 HTTP 成功且 JSON `success === true` 才确认。项目删除请求同样有 8 秒超时并校验 success 与项目标识。超时或断线后服务端是否已写可能未知，重试使用既有 merge/tombstone 协议；不能称为跨窗口 CAS 或 exactly-once。
- 切 Profile 时保留原 Profile 的待处理内容；重新加载时合并同 Profile 缓存和内存 pending 并过滤已有删除意图/服务端墓碑。GET 加 5 秒超时；加载时的用户改动暂存内存、可复制，并在完成加载后合并。Bot 私有 ID 和 `bot-*` 保留命名空间不转为 Work 删除墓碑。修复现有 Zustand 同步 hydration 展开 `messages` getter 时 store 尚未初始化导致读取旧缓存失败的问题。
- 独立提示显示各 Profile 的本地/Core 状态、重试入口及当前 Profile 内容复制入口，其他 Profile 只显示标识和状态，不显示聊天正文；内存独有内容提示关闭风险。复制失败会显示错误。pagehide 仅尽力发出并保留未确认状态，不保证 WebView 已销毁后内存存在。

实际验证：

1. `node --test scripts/test-f04-chat-save.mjs` 退出 0，15/15：本地配额失败/恢复、Core 500/断网/401、双路失败/恢复数据、仅 HTTP 200 但未确认、永不响应/abort/重试、在途新会话删除墓碑、分 Profile 独立队列、失败 A→B→A、A Core 失败→B 本地成功→新进程恢复 A 且不载入 B、持久删除元数据、加载中编辑、legacy 默认缓存与其他 Profile 拒绝、Bot 删除保护、失败提示不被新编辑掩盖。fixture 使用合成浏览器存储与 mock fetch；新进程测试真正重新加载 store 模块，但不是原生/浏览器产品验收。
2. `node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-rewind-client-scope.mjs` 退出 0，11/11；有原 harness EventTarget MaxListenersExceededWarning。`pnpm exec tsc --noEmit` 和针对已跟踪 F04 源文件的 `git diff --check` 均退出 0。没有按总控要求重复执行完整构建或全量回归；真实 Core 写失败、真实系统剪贴板、原生/浏览器 UI、多窗口竞争及同版候选未验。
3. 当前内容指纹：`src/App.tsx` 4b2f18f0e00854ed0c8114114f11db95c6352f3eadd9da419f6f472f5436ce12；`src/lib/chatPersistence.ts` edc733fcad1f11dd880ad472fd5dcad0e33269c6511b4ac8976c12116003ac56；`src/lib/chatSaveQueue.ts` bd3c6d871ed2b1378c18fc996a7282b0b241fe143ffba799359c9ed5872774aa；`src/lib/chatSaveStatus.ts` 60028fe12431cc659449cd9435fb07877d3600b837829e337b2d603e32791d28；`src/store/useChatStore.ts` a2cd0cacb93becd4c6c887c8c7ef31545f814876ba6a2853b14f5a7a7f2a31a0；`src/components/persistence/ChatSaveNotice.tsx` d6a438d3d179ceed68c2bbf94e28e1a5175a6e0960a60ea6c71577f8bdcf955a；`scripts/test-f04-chat-save.mjs` 3d2bf83caed96a3a48b0907347273f2976f88cd084dee65832fda10072f837e0；`scripts/f04-restart-fixture.mjs` 800d83f78122ec73fb0ab51635ca7b5e8235c9563df99cd872528ce03b2ac0fe。

无本任务后台进程或端口；测试子进程均已退出。未读取真实用户聊天/凭据、调用模型、清理旧产物或替换安装包。交付状态为供总控审计，测试通过、代码工程接受、原生候选和用户接受分开记录。下一步由总控独立审查快照分片、并发删除和超时后未知结果，纳入同版测试与最终集成；F05/F08 的损坏保护、权威版本和跨窗口冲突不在本修复中。回退仅针对本窗口文件，不能覆盖其他并行窗口的变更或删除待保存用户内容。
