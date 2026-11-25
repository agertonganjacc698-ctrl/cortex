# Cortex

Cortex 是独立交付的本地 Agent 桌面应用：**Tauri v2 + React 19 + TypeScript + Tailwind CSS + Framer Motion**，
内置 Cortex 引擎，负责多轮对话、工具执行、审批、Skills、RAG、附件与会话管理。所有数据保存在本机。

开发接手与项目进度从 [共享上下文入口](docs/ai/START.md) 开始；当前任务、验收与交接统一记录在 `docs/ai`。

工程协作、私有 GitHub 仓库和 CI 使用 [Agent 工程管理规范](docs/AGENT_ENGINEERING_GUIDE.md)；该文档区分本地验证与远端已生效状态。

---

## 🌟 已接入的能力

1. **Cortex 引擎（多轮 · 流式 · 工具）**
   - 每个聊天会话复用同一条连接与同一个引擎会话，多轮上下文连续。
   - 流式思考、工具调用、结果合成，执行耗时来自真实事件时间戳。
   - 引擎会话持久化在 `~/.cortex/sessions`，支持上下文压缩、HTML 导出、重置会话。

2. **真实上下文面板**
   - 顶栏「上下文」胶囊：上下文占用环、消息数、工具调用数、累计 Tokens/费用。
   - 一键压缩上下文、导出 HTML、重置引擎上下文、复制会话 ID。

3. **审批模式（真正拦截）**
   - 请求批准：每次工具调用暂停并弹窗确认。
   - 智能批准：仅拦截高风险命令与敏感文件写入。
   - 完全访问：不拦截。
   - 逻辑由 `~/.cortex/agent/extensions/cortex-approval.js` 执行，模式存 `~/.cortex/approval-mode`。

4. **Skills**
   - 自动扫描 `~/.cortex/agent/skills`、项目 Skills 目录、`~/.agents/skills`、`.agents/skills`。
   - 设置页可查看、启停；开关会在下一条消息生效。
   - 输入 `/` 打开命令面板，直接调用 Skill 与 Prompt Template。

5. **本地知识库（RAG）**
   - 设置页新建知识库、上传文本文件，索引保存在 `~/.cortex/rag.json`。
   - 发送消息时自动检索相关片段并注入上下文；支持启停与删除。

6. **附件**
   - 支持拖拽或选择文件；文本/代码读取内容，图片转 base64 随消息发送。
   - 不支持的文件会标注「仅文件名」。

7. **模型与会话**
   - 模型目录来自本地引擎；支持 DeepSeek / OpenAI 兼容端点与自定义 provider。
   - 会话持久化、置顶、归档、删除、上下会话导航、`?session=` 独立窗口打开。
   - 消息可编辑重发、复制、重新生成。

8. **界面**
   - Liquid Glass 开关、音效开关、应用内 ⌥+Space 聚焦输入框。
   - 代码块复制、Markdown 渲染、真实执行链路抽屉。

---

## 🚀 启动

### 桌面应用
```bash
cd ~/Desktop/cortex
source ~/.cargo/env
pnpm tauri dev
```

### 浏览器预览
```bash
cd ~/Desktop/cortex
pnpm dev
```
打开 `http://localhost:1420`。

两种方式都会**自动启动 Cortex Core**，无需再手动运行任何服务。

### 构建 Cortex.app

将 `CORTEX_RUNTIME_ROOT` 指向已核验、含 Cortex 内置扩展的完整运行时，再使用默认 Tauri 配置构建。

```bash
pnpm install --frozen-lockfile
export CORTEX_RUNTIME_ROOT="/absolute/path/to/verified-cortex-runtime"
pnpm tauri build
open src-tauri/target/release/bundle/macos/Cortex.app
```

独立验证通用运行时可使用 `node scripts/build-cortex-runtime.mjs --out-dir .cache/cortex-runtime`；该锁定子集不是完整桌面候选，不能直接当作上述打包输入。构建边界见[运行时构建说明](scripts/cortex-runtime/README.md)。

生成安装镜像可运行 `scripts/build-clean-dmg.sh arm64`。Cortex 自带 Node 和引擎运行时，详见[桌面打包说明](docs/DESKTOP-PACKAGING.md)。默认工作区为 `~/Desktop/cortex`，可以通过 `~/.cortex/workspace` 指定其他目录。

第三方组件的来源、版本与许可见[运行时来源说明](docs/RUNTIME-PROVENANCE.md)。

端口：

| 服务 | 地址 | 说明 |
|---|---|---|
| 前端 Vite | `http://localhost:1420` | 开发预览 |
| Cortex Core | `ws://127.0.0.1:8765/agent` | UI ↔ 引擎的内部通道 |
| Core HTTP API | `http://127.0.0.1:8765/api/*` | 模型 / 技能 / 知识库 / 工作区 |

---

## 🗂 本地数据

| 路径 | 内容 |
|---|---|
| `~/.cortex/agent/auth.json` | 模型凭据 |
| `~/.cortex/agent/models.json` | 模型与 provider 配置 |
| `~/.cortex/agent/skills` | 用户 Skills |
| `~/.cortex/approval-mode` | 当前审批模式 |
| `~/.cortex/rag.json` | 本地知识库索引 |
| `~/.cortex/sessions` | 引擎会话（上下文恢复/导出） |
| `~/.cortex/exports` | 导出的 HTML 会话 |
| `~/.cortex/session-map.json` | UI 会话 ↔ 引擎会话映射 |

浏览器会话与设置在 LocalStorage 中持久化，不上传任何第三方遥测服务。

---

## 🧪 开发用事件模拟器（可选）

`scripts/mock_cortex_events.py` 是开发用的事件流模拟器，仅用于单独调试前端事件渲染，
占用 8765 端口，不能与 Cortex Core 同时运行。
