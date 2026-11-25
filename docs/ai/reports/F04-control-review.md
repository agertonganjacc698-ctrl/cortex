# F04 总控审计与工程验收

2026-11-26（Asia/Shanghai）。输入为 F01 `73af954` 上的 F04 未提交切片。执行者 f01_client / GPT-6.1 Terra High；总控独立审计，未修改业务流程、未读取真实会话。

## 已核对与实际验证

- 本机缓存的 Profile 身份、聊天快照、未确认删除意图通过同一次 setItem 保存；保留旧 state/version 格式的兼容读。Profile 分片避免 A 保存失败后切到 B 抹掉 A 的恢复材料。
- Core 保存队列按 Profile 区分，保留 pending、删除意图和代数；同 Profile 单次在途，旧回应不能确认新修改。失败有限重试，8 秒无回应后明确失败；必须 HTTP 成功且正文 success=true 才确认。
- 加载期间编辑保留在内存并明确提示；保存失败可重试和复制。状态提示不能被后续 pending 覆盖成假成功；其他 Profile 的失败可见，复制入口只取当前 Profile。
- 总控要求并复核了请求挂起及 HTTP 200/success=false 反例。新进程恢复夹具覆盖 A→B 保存后重启回 A；旧缓存、墓碑、Bot 历史与额外字段保留。
- 独立命令：`node --import ./scripts/runtime-deps-hook.mjs --test scripts/test-f04-chat-save.mjs scripts/test-rewind-client-scope.mjs > /tmp/cortex-f04-root-review.log 2>&1`，退出 0，**26/26 通过**。执行者 TypeScript 检查通过，详见其报告。

## 结论及边界

总控接受 F04 的代码工程范围，新增故障集纳入 verify:core。F04 没有建立跨窗口权威提交/CAS，未知时延的旧服务端请求仍由现有合并/墓碑协议处理，F08 单独实现；不把本机缓存视为永不丢失的持久库。

真实原生 UI、系统剪贴板、同版候选包和用户操作未验；此记录不是发布或用户验收。没有本任务持续进程，没有清理缓存/聊天/安装包。F04 文件清单、指纹与执行者证据见 [交付报告](F04-save-inventory.md)。回退只处理本项文件，仍必须保留错误提示、pending 与安全的 Profile 归属，不能恢复吞错。
