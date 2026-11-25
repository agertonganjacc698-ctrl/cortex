# F04：保存失败可见，保留待提交内容

2026-11-26（Asia/Shanghai）· `in_progress / read_only_inventory`。用户已授权第一阶段；当前先盘点，待总控冻结 F01 代码门禁后实施。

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
