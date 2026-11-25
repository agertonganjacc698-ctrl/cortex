# F04：保存失败可见，保留待提交内容

2026-11-26（Asia/Shanghai）· `accepted / code_engineering`。实现完成，总控独立 26/26 定向/相关回归通过，见 [总控报告](../reports/F04-control-review.md)；原生 UI/剪贴板、候选和用户验收未完成。以下盘点与放行是过程记录。

## 上下文与范围

- 负责人 `f01_client`（GPT-6.1 Terra High）；总控单写 STATE/HANDOFF/任务卡和 Git。
- 输入：当前 `codex/phase1-production-hardening`、HEAD `7d74051`、F01 未提交客户端接线；实际代码指纹在报告登记。读 AGENTS → START → PROJECT → STATE → 清单 F04 → 本卡。
- 可写自己的报告 `reports/F04-save-inventory.md`。现阶段不改源码。计划范围 `src/lib/chatPersistence.ts`、`src/store/useChatStore.ts`、最小保存状态 UI 和定向测试；与 F01 coreAuth 接线兼容。
- 只解决两个保存通道的失败可见、pending 保留、有限重试、失败时复制/导出。F08 的统一权威提交/版本冲突另卡，不在本项重建存储协议。
- 保住 Profile 切换、墓碑/删除确认、旧缓存迁移、Bot 独立会话、流式节流；不按 token 全量落盘，不清理用户数据，不新增云平台。

## 盘点与最小方案

1. 分开核对 localStorage/Zustand 缓存与 Core PUT 的成功/失败边界，不把单路失败说成两路均丢。
2. 确认 pending 的生命周期、请求快照/响应绑定及 Profile 切换；失败不能直接清空 pending 或假报保存成功。
3. 给出保留现有格式与提交 API 的最小改法；有限重试后明确提示与一次手动重试/复制出口即可，不新建同步平台。
4. 说明当前 delete/clear 的用户意图如何不被旧 pending 复活。

## 验收和回退

- 分别注入配额失败、Core 不可用、服务端写失败与双通道失败；状态真实、内容可取回、恢复重试可用。
- 在途保存时切 Profile、删除、连续更新，旧响应不确认新内容，不串写/复活已删数据。
- 正常流式节流和旧历史仍可用。合成浏览器 storage/fetch/临时数据，不用用户真实数据或模型。
- 回退保留原格式及 pending 导出能力，不能重新吞错。报告必须分清单元/集成/真实 UI，交付后由总控独立审计。

先交只读方案；总控确认不与 F01 回归冲突后再发实施指令。

## 总控实施放行（2026-11-26）

F01 工程基线 `73af954`，核心 708/708；允许 F04 开始实施。`f01_client` 唯一写 `useChatStore.ts`、`chatPersistence.ts`、必要窄保存状态模块/提示 UI（优先独立组件）、自己测试/报告。不得改 F02 的 Core、cortexEngine、useGoalRunStore、FloatingInput、RunPanel、useSettingsStore、src/types/index.ts；碰到类型/字段需求交总控协调。F02 可能给 ChatSession 增授权元数据，F04 序列化/合并必须保留合法未知字段。

- 认可按 Profile 保存 pending、generation、单在途、删除意图和有限重试；新建在途删除反例必须真实故障注入，不只 toast。
- 本地快照与身份优先在**同一次 localStorage.setItem 的 envelope** 内绑定，追加可向后读取的 profile 元数据即可；不要用失效标记→快照→新标记三次写来模拟事务。保留旧 key/旧格式读取和有依据的迁移；不能从错误标记把别的 Profile 内容迁入。若需要字段请放持久化 envelope 的附加字段，避免与 F02 ChatSession 类型冲突。
- 明确区分“本机缓存已保存”和“Core 已确认”；双失败时保留内存快照并提示关闭风险及复制/导出。恢复/重试作用原 Profile，不在当前 Profile 展示另一个 Profile 内容。退出时只做有界尽力保存，不保证页面销毁后内存仍在。
- 不新增服务端 CAS/全量迁库/跨窗口同步框架；F08 留后续。旧删除/项目 tombstone 语义和 Bot 独立路径保持。
- 从已知反例写定向测试并执行，报告当前指纹、边界、实际结果、遗留产物。构建及完整回归由总控按共享集成时点组织，不反复全量测试。
