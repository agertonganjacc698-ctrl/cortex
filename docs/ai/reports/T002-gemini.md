# T002 完成报告：统一核心验证入口、业务验收清单、追踪契约与防漂移测试

- **任务 ID**：T002
- **状态**：`done`（待合并/同步，随时可进入 T003）
- **执行者**：Antigravity（Gemini Agent）
- **完成时间**：2026-11-24（Asia/Shanghai）
- **代码基线**：`main` @ `21ce966`

## 1. 实际新增与修改文件

- 新增总规划（含后端能力 ↔ 前端 UI 展示分级矩阵 U01–U16 与 T002–T008 路线）：`docs/ai/FUSION-BLUEPRINT.md`
- 新增业务验收标准：`docs/ai/ACCEPTANCE.md`（覆盖 B01–B07 业务场景与前端 UI 验收红线）
- 新增跨模块追踪契约：`docs/ai/TRACE-CONTRACT.md`（定义只增不破的 `CortexTraceMeta` 与 5 套现有模块映射）
- 新增 ESM 依赖解析钩子：`scripts/runtime-deps-hook.mjs`（利用 Node 26 `module.registerHooks` 自动将缺失的 `typebox` 指向 `runtime/node_modules/typebox/build/`，零新依赖、零改动 `pnpm-lock.yaml`）
- 新增模型表面防漂移测试：`scripts/test-model-surface.mjs`（校验扩展工具名唯一性与命名规范、leased capability 端到端映射、只读子 Agent 权限不变式、富文本提示词与 `RichBlock.tsx` 对齐、`docs/ai/` 共享契约完整性）
- 新增统一验证入口：`scripts/verify-core.mjs` 并在 `package.json` 注册 `"verify:core": "node scripts/verify-core.mjs"`

## 2. 验证结果

| 验证项 | 命令 | 结果 |
| --- | --- | --- |
| 统一核心隔离验证（27 套） | `node scripts/verify-core.mjs` | **531 / 531 通过（0 fail，7.4s）**，先前在根环境报错的 `test-memory-store.mjs`、`test-security-policy.mjs`、`test-subagent-policy.mjs` 与新增 `test-model-surface.mjs` 全部通过 |
| 前端类型检查与生产构建 | `./node_modules/.bin/tsc --noEmit && ./node_modules/.bin/vite build` | `tsc --noEmit` 0 错误；Vite 构建确认通过 |

## 3. UI 展示判定

本切片全部属于 **L0（纯工程验证与契约基线）**，不向终端用户界面暴露任何内部验证或追踪噪音。

## 4. 下一步入口

按 [FUSION-BLUEPRINT.md](../FUSION-BLUEPRINT.md) 进入 **T003：上下文五层压缩接通（`pruneToolResults`）、断路器持久化与提示词缓存分裂**。
