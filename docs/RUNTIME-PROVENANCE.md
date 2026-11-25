# Cortex 运行时来源与命名边界

Cortex 作为独立桌面 Agent 产品交付：界面、Core 调度、Profile/Bot 协作、权限接线、产品扩展和开发入口使用 Cortex 命名。执行层继续复用已有开源运行时。本次名称调整不更换底层实现、包身份、版本或调用协议。

## 组件来源

| 内容 | 真实来源与记录 |
| --- | --- |
| 执行运行时 | `runtime/` 中保留的 Pi 源码；上游 [earendil-works/pi](https://github.com/earendil-works/pi)；原作者及 MIT 许可原文见 [runtime/LICENSE](../runtime/LICENSE) |
| coding-agent 包 | `@earendil-works/pi-coding-agent`，当前记录版本 1.5.2；包信息和依赖见 [package.json](../runtime/packages/coding-agent/package.json) |
| 通用运行时构建输入 | [lock.json](../scripts/cortex-runtime/lock.json) 和 [context-lock.json](../scripts/cortex-runtime/context-lock.json) 保存真实源码 URL、固定提交、模型目录包与完整性校验；它们不自动代表完整桌面候选 |
| Cortex 的构建适配 | [构建器](../scripts/build-cortex-runtime.mjs) 与 [构建说明](../scripts/cortex-runtime/README.md)；补丁和验证属于本项目适配，原始第三方声明继续保留 |
| 应用打包 | [资源准备器](../scripts/prepare-app-resources.mjs) 继续复制原始运行时许可证与依赖许可；`pi-coding-agent-*` 许可证副本名标识真实组件 |

`runtime/` 的源码、包名、作者、许可证和锁定来源保持原样，方便后续升级、问题追溯和完整性核对。当前产品无需另迁移运行框架。

## 命名约定

- 自有构建入口为 `scripts/build-cortex-runtime.mjs`，配置/补丁目录为 `scripts/cortex-runtime/`，默认构建缓存为 `.cache/cortex-runtime/`。
- Cortex 扩展的局部运行时 API 变量使用 `engine`，自有日志、文档和内部请求命名使用 Cortex/engine/runtime。
- 上游包名与 URL、`PI_*` 环境协议、`.pi` 兼容配置路径、许可证和第三方声明保留真实名称；`Math.PI` 是数学常量。
- 历史报告、归档、输入指纹和 Git 历史保留原记录。历史命令中的 `scripts/build-pi-runtime.mjs`、`scripts/pi-runtime/` 分别对应当前新入口和新目录；复验旧版本时仍使用其原提交。
- 旧 `.cache/pi-runtime/` 目录未清理或迁移；如需复用已有归档，可显式传入 `--cache-dir` 或归档路径，并继续经过完整性校验。

统一命名后的 Cortex 产品边界与现有第三方实现依赖并存；源码来源以这些记录为准。
