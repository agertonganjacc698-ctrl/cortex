# F05 本地 JSON 恢复操作

先停止对应写入并确认目标属于 runs、conversations 或 session-map；不要对未知数据试用。以下仅是操作说明，不自动恢复用户数据。`inspect` 只验证 JSON 和外层结构，不证明业务内容完整：

```sh
node scripts/f05-recover-json.mjs inspect runs /absolute/path/runs.json
node scripts/f05-recover-json.mjs inspect conversations /absolute/path/conversations.json
node scripts/f05-recover-json.mjs inspect session-map /absolute/path/session-map.json
```

确认 `.bak` 有效且明确选择回退到上一有效版本后，使用同样类型和路径把 `inspect` 换成 `restore`。恢复先复制并保留原件为随机后缀 `.corrupt.*`，再用临时文件、同步和重命名恢复备份；命令输出保存副本路径。备份仅是上一有效版本，最近一次修改可能丢失；首次写入前没有旧版本，因此可能没有备份。恢复后先检查历史和任务状态再重新启动写入。若备份无效、原件不存在、权限不足或恢复失败，停止并保留现有文件；不要把空对象写回。该操作不处理并发写入，需先停止对应进程。
