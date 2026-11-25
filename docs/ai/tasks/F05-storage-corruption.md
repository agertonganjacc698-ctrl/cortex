# F05：损坏或写失败时保住状态与恢复材料

2026-11-26（Asia/Shanghai）· `in_progress / inventory_then_implementation`。第一阶段用户授权；F01 工程基线 `73af954`，F02/F04/F06 有并行未提交内容，按实际指纹接手。

## 负责人和范围

`f05_storage` / GPT-6.1 Terra High；总控单写共享状态和 Git。先读 AGENTS、START、PROJECT、STATE、HANDOFF、清单 F05、本卡，以及 F06 报告以保留其 unknown action。

- 独占新的窄 JSON 状态 IO helper（如需要）、`server/run-store.mjs` 的 loadRuns/saveRuns IO 段、自有 `scripts/test-f05-*.mjs`、恢复脚本/说明及 `reports/F05-storage.md`。
- **不得改 run-store 的 action/plan/中断恢复段**，它们属于 F06，实际修改已在工作区；不得覆盖 F02/F04。
- Core 当前由 F02 `f01_server` 单写。先盘点并给出 conversations/session-map/Bot 读写的最小接线清单，等待总控转交 Core owner 后才能改这些段；不要把所有 JSON 存储整体替换。

## 最小实施原则

1. 只对 runs、conversations、session-map 区分不存在、读权限/IO失败、格式损坏和写失败；**只有 ENOENT 可初始化**。损坏不能被当成用户清空或新库，后续写也须重新检查，防止覆盖坏原件。
2. 保留原JSON结构、Profile分区、Bot专属历史、墓碑、session-map key/别名和现有原子替换。新增上一有效版本备份及诊断即可，不迁库、不引入通用事务平台。
3. 写之前验证现有和待写结构；原子临时文件/fsync/rename 的具体顺序保证失败原件/最后有效备份不被破坏。中途进程结束可解释；目录权限失败不能返回假成功。
4. 损坏时 fail closed 并给可识别错误、原件/备份位置，提供经测试的显式恢复方式（小脚本/窄恢复helper均可）。恢复不得自动丢弃坏原件，不需为此做复杂管理页面。未损坏的旧格式继续直接读取；没有结构变化不硬加数据迁移版本。
5. 错误要能到 Core 响应/诊断，F04 提示真实保存失败；不能在上层 catch 再吞成空数组/空对象。会话读取其他地方仅展示降级时也不得随后写回空库。

## 验收与交付

- 三类文件分别覆盖不存在、损坏、结构错误、读失败、写/rename失败、提交中断和再次保存；证明原件和有效备份保留，确认成功提交可恢复。
- 合成 Profile/Bot/墓碑/映射别名正例；Run F06 的 unknown/verificationActions 字段原样保留。
- 受控临时目录和假数据，无真实HOME/凭据读取、用户清理、模型、App替换。测试必要故障点可局部注入，不能仅mock出成功结果。
- 报告具体变更、指纹、命令/退出码、未验、进程/产物和恢复/回退；回退不能恢复坏库默认为空的行为。只读恢复诊断先于有副作用恢复；真实用户数据恢复另按其明确指令执行。

先向总控回执现有路径、最小接口和 Core 所需段落，再在独占范围实施；Core 接线等待所有权交接。

## 执行交接 2026-11-26

`f05_storage` 已完成窄 helper、runs IO、Core conversations/Bot/session-map 接线、显式诊断恢复和合成故障验证，Core 存储段冻结供 F07；详见 [阶段报告](../reports/F05-storage.md)。隔离回归 98/98（不含旧 Bot 测试）；旧 Bot 夹具已接 F01 host 和 F02 精确 ACK，其旧 scratch 映射恢复断言失败；[V04 历史补证](../reports/V04-bot.md) 将此归类为缺历史生产者证据的兼容夹具假设，而非新 F02 回归。真实 Core 已验证 Work 生产键、同窗口恢复及跨窗口拒绝；Bot stable alias 和 sessionDir 外拒绝尚未验证。三类逐一真实 OS 读权限和进程中断、桌面及真实模型未验；rename 后目录 fsync 失败的提交状态不确定。等待总控审计和兼容问题处理，非候选验收或用户接受。
