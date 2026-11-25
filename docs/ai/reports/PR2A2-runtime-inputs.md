# PR2A2 · 固定上下文稳定性输入

2026-11-25（Asia/Shanghai）· **可独立签收通用引擎子集；完整桌面候选仍未闭环，发布结论仍为 no-go。**

## 交付范围与输入

`context-lock.json` 沿用普通 `lock.json` 的固定源、catalog 和 `engine.patch`，再按 SHA-256 校验并应用 `context-persistence.patch`。默认锁及其内存态 guard 语义不变。构建器验证可选 overlay，继续使用原有干净目录、`npm ci --ignore-scripts`、离线构建、真实 RPC 扩展烟测和回滚式发布。桌面资源清单及内置载荷检查未修改。该子集没有桌面内置扩展，不能用于签收完整桌面候选或替代资源检查。

来源为 PR2A 的隔离候选快照与同报告的固定源加 `engine.patch`；对三个目标文件再次与当前忽略 runtime 比较一致，然后在独立目录抽取文件差异。补丁包含 `packages/coding-agent/src/core/agent-session.ts`、`core/context-engine/cortex-compressor.ts`、`core/context-engine/index.ts`，包括请求前裁剪、持久化 guard、压缩时分支变化保护及导出。未复制整棵 runtime、生成目录或敏感文件。临时目录生成差异时曾建立临时 Git 基线提交，随后删除该临时 Git 元数据；共享仓库没有提交或暂存变更。

| 输入 | SHA-256 |
| --- | --- |
| Pi 源归档 | `a9d0405d286359555ce6bb6bc546c901fb9ba9d0e19d75b27dbb71ce0e425f0d` |
| 源归档内 package-lock.json | `b59e7bf5e6f6e86aa1024954281ef795486e913658ae0ce25a2420f457bafe01` |
| engine.patch | `a73e347bd7f62d8ac2b3a100867a6501ebab74b1bfcc800f082cdde0506e295c` |
| context-persistence.patch | `cc4276702bc12ec666650933b728a2e459a06d7848d72a5e3b8dec9e2bfbed62` |
| context-lock.json | `d718ef374f0f89ec4c75f4b5e94d6b8adfea8ea4f9e4df890de2f4113edcd9c9` |
| 本次构建脚本 | `9a01a24603d3563931907e6e4f2b4b3f4f98f4e97444e707d2538b65057dbb34` |

Catalog 的 SHA-512 SRI 记录在锁中。两份构建均使用 Node 26.0.0、npm 11.12.1，使用已验源归档与 catalog，依锁文件在各自的全新构建树执行 npm ci，允许 registry 访问；没有使用候选的 node_modules 或 dist。npm 报项目配置和弃用警告，构建成功。

## 两次构建与行为证据

在 `/tmp/cortex-pr2a2.c9QfIe/a` 和 `/tmp/cortex-pr2a2.c9QfIe/b` 复制相同的构建脚本、锁和补丁，各自执行：

```sh
node scripts/build-pi-runtime.mjs --lock scripts/pi-runtime/context-lock.json \
  --source-archive /path/to/pi-source-c1d4b0ac3e35dc4eb1c5d00d90bf54003cf517c0.tar.gz \
  --catalog-archive /path/to/pi-ai-1.5.2.tgz --out-dir /path/to/isolated-output --keep
```

- 两次构建完成，整个发布树 `diff -qr` 一致，包含 84 个 bundle 文件、源 LICENSE、jiti 2.7.0 与 typebox 1.3.27。两份 `rpc-entry.js` SHA-256 均为 `1425aafe45f377151e89e0b5df6eab957963812ee642d39a922330eb6cec9f20`；含上下文相关代码的 `chunks/chunk-BMU3VZM7.js` SHA-256 为 `ae9ff56ad53d952060566934619f3b0e1aa6677b1cd165d1fa9b914ece262dc1`。这是 Pi 输出指纹，不是桌面 Core buildId。
- 两个实际构建出的 Pi RPC 分别在临时 agent 目录加载良性 TypeScript 扩展，`get_commands` 均返回其注册命令。没有调用模型或内置专用工作流。
- 复制 `scripts/test-cortex-compressor.mjs`（SHA-256 `6a5a9faa21e854bcc2599c608e16dc221f52221fe6f1255e715f812fb8de31cb`）到两个独立测试目录，分别指向各自新构建的源码及依赖；`node --test` 均 14/14。包含文件 guard 重启恢复及会话隔离、请求前裁剪不修改持久历史、压缩时分支变化不提交结果。是源码／受控测试，非包内长会话或真实模型验证。
- `node --test scripts/pi-runtime/build-pi-runtime.test.mjs` 9/9，覆盖 overlay 锁格式及无效输入；两次真实构建还验证了补丁哈希与应用。构建日志和测试日志在上述临时目录，可能被系统清理。

## 剩余路径与边界

相对 PR2A 快照，尚未固定或审查的候选差异位于 `packages/agent/src/agent-loop.ts`、`packages/ai/src/api/{anthropic-messages,openai-completions,openai-responses-shared}.ts`、`packages/coding-agent/src/core/extensions/{loader,types}.ts`、`core/operation-assembly.ts`、`core/system-prompt.ts`、`core/tools/truncate.ts`、`src/extensions/index.ts`、`src/extensions/cortex-purge/`，及两个 `test/context-engine-legacy-compressor.test.ts`、`test/cortex-compressor.test.ts`。上一窗口的 `desktop-flag-compat.patch` 仍单独保留，适用于其声明的候选 loader 输入；它未应用到本子集，也未解决其余候选差异。目录差异并非单文件计数。

完整闭环仍需逐项核定普通 runtime 差异和候选依赖关系，沿既有发布机制确定内置扩展来源和注册，并从一致的 Core、资源和前端快照在两个独立目录构建完整候选，保留资源清单检查，核对 Core buildId、资源和签名，再验证包内 Pi 与 T003 长会话及重启行为。本次没有生成完整桌面资源、Core 指纹或 `.app`，不能推断它们可复现；PR1 的权限及桌面验收阻塞也仍存在。
