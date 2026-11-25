# F01-U 前端与 Tauri 只读盘点

2026-11-26（Asia/Shanghai）；执行窗口 f01_client；任务来源 `docs/ai/tasks/F01-control-plane-auth.md`。基线分支 `codex/phase1-production-hardening`，HEAD `7d74051f4274bccd8cc7c5a995f0af428c92e697`，产品输入 `36f8b8c`。开始时 START/STATE/HANDOFF 有总控未提交文档修改，任务卡未跟踪；源码与产品输入无差异。本窗口未修改产品源码，报告为唯一产物。

## 静态证据与提议

- `src-tauri/src/lib.rs` 的 `get_workbench_agent_secret` 读取实例写入的本地文件，既有交接审核和外部 Agent 租约依赖它。它需要限于可信主窗口和应用页面；`tauri.conf.json` 当前 CSP 为 null，`capabilities/default.json` 覆盖所有窗口并包含 webview 创建权限。导航、弹窗、shell 外链与终端均需按真实用途核验后收窄，不能单独依赖窗口名称或 Origin。
- 前端 HTTP 调用遍布 `src/lib`、`src/store`、`src/components`；还有 `unifiedTasks.ts` 的注入 fetch seam，不能只搜索 `fetch(`。建议显式 Core 专用请求函数，保留 headers、signal、profile、租约和现有错误处理；仅允许将宿主身份发送到明确可信的 Core 实例，绝不全局 monkeypatch。
- `cortexEngine.ts` 主聊天/预热/探测和 `useBotDirectChat.ts` 使用浏览器 WebSocket；建议首帧认证、服务端先验证再建 engine，客户端收到确认后才发业务帧。`goalEventStream.ts` 使用 EventSource，建议认证 fetch 流并保留 `run_event`、afterSeq、重连和取消。`GeneratedImageView.tsx` 已经取 blob，可复用认证请求；其它预览包括 data/blob、本地附件和浏览器截图，需逐路径复核。
- `SettingsModal.tsx` 编辑模型时从 `/api/models/key` 回填原始密钥；应改成已配置状态、空值保留、新值替换及显式清除。`useSavedKey` 已用于探测/测试。清除必须区分命名 Profile 自有 override 和共享默认凭据，不能删除共享源；服务端保留按 Profile/provider 解析保存凭据的聊天路径。
- `vite.config.ts` 的 `pnpm dev` 会启动或复用 Core；独立浏览器没有现有可信 IPC，不能把取密钥端点暴露在 Vite HTTP。可考虑由本机开发者手工输入受保护文件中的实例身份、仅留内存（需权威契约确认），Tauri dev 则复用宿主 IPC。绑定已知回环地址本身不能认证端口监听方；伪 Core 接收密钥的风险需在契约中处理或明确威胁范围。

## 验证、未验项与交接

只执行 `git status --short`、`git branch --show-current`、`git rev-parse HEAD`、`git diff --stat`、`git diff --name-only 36f8b8c -- src src-tauri vite.config.ts`、`rg`、`cat`、`sed`、`shasum -a 256`，均为只读；除有意跨多个可选路径的 `rg` 报缺少脚本路径外，命令成功。关键指纹：`src-tauri/src/lib.rs` b483873403ebdd3eb6a45c518af49d6271fe956b401ad8772849961c6b5f0ffe；`src/lib/cortexEngine.ts` 644cc53816542ccbedd77b9189b6d62920b7c0ce92534c92081430fe16ceb34c；`src/lib/goalEventStream.ts` 7d137dad61ea9b48a28a72d61667321c601b22665e4b14157ddd41b0987f823f；`src/components/settings/SettingsModal.tsx` bcd4dfa3f12c03c6cdbe42454cc9224887117478eee3686040104ef088537b17。

没有运行测试、启动服务、读取用户配置或调用模型，也没有创建隔离目录、进程或构建产物；桌面、浏览器、流和安全边界均未动态验证。等待总控固定 HTTP/WS/开发身份/清除契约后，在指定前端与 Tauri 范围内实施，按隔离条件定向验证；只回退本窗口后续修改，不覆盖总控文档。

## 实施与复验（2026-11-26）

依据任务卡总控固定契约实施，范围仅 F01-U。新增 `src/lib/coreAuth.ts`：默认本机 Core 由 Tauri IPC 取实例身份；开发浏览器使用 loopback 开发页面内的显式输入；其他用户配置的 Core 目标先注册，再逐精确 origin 以独立用户输入身份连接，禁止明文远程和认证请求重定向。身份只驻页面内存；认证 401 清除对应身份，不自动重放写请求。未注册的媒体地址不能触发认证提示。`src/lib/cortexEngine.ts` 与 `src/store/useBotDirectChat.ts` 接入 WS auth/auth_ok；`src/lib/goalEventStream.ts` 改为带身份的 fetch 流并保留 afterSeq、断线重连和取消。HTTP 消费者逐处接入 coreFetch（含 unifiedTasks 注入 seam 和生成图片 blob）；详见 `git diff --name-only -- src`，新增文件另见 `git status --short src/lib/coreAuth.ts`。聊天模型帧不再带旧前端缓存的 apiKey。

模型编辑页不再读回明文，显示自有/共享状态并支持空值保留、替换及显式清除自有凭据；清除后重取状态。`vite.config.ts` 给开发 Core 指定单一开发 Origin；`src-tauri/src/lib.rs` 检查 IPC 调用页面，并按配置构建主窗口、限制主窗口导航和新窗口目标；`tauri.conf.json` 设置 CSP，`capabilities/default.json` 去掉未使用的 webview 创建命令权限。`index.html` 去除字体链接 inline onload，Rea 外链走系统浏览器。现有独立外部 Agent 租约和工具头仍保留。需要注意允许的本地子窗口由平台默认创建，其后续导航钩子未由主窗口继承；IPC 检查仍按实际调用页面生效，此边界须在原生验收中专门验证。

验证实际结果：

- `pnpm build` 退出 0；`cargo check --manifest-path src-tauri/Cargo.toml` 退出 0；`git diff --check -- src src-tauri vite.config.ts index.html` 退出 0。构建生成 ignored `dist/` 与 Rust target；Cargo 自动改写 tracked schemas 已恢复，不覆盖他人源码。
- `/tmp/cortex-f01-client-don1TM/test.mjs` 退出 0：使用合成凭据和模拟 fetch 验精确 origin 隔离、未注册目标拒绝、自由 loopback 端口、401 不重放写及下次刷新、WS 首帧、拒绝认证请求重定向和远程明文。
- 隔离快照 `/tmp/cortex-f01-client-don1TM/browser`：复制前端及服务端，前端副本仅将默认端口和开发来源替换为自由端口并关闭 Vite 自动启动；使用合成 HOME/工作区、关闭看板自动启动和后台复盘，未触发模型或外部 CLI。Core 端口 59799、Vite 端口 59821；Core 文件 SHA-256 `1334419371647c7b7360cc86bd3a493f2046ebe19c63cb1ee22ca790d2ebdda0`，与服务端当时确认快照一致。`HOME=... node integration.mjs` 退出 0：编译后的客户端身份 helper 对隔离 Core 的模型/Profiles HTTP、SSE 响应和 WS auth_ok 握手通过；这是程序级验证，不是完整浏览器执行或原生验证。
- 电脑工具 `getState` 的浏览器清单为空，`createBrowserTab('iab', ...)` 返回浏览器不可用；`getApp('Safari')` 和按 bundle ID 选择分别在 30 秒、20 秒超时。因此真实浏览器页面、交互、CSP 渲染及原生窗口/插件/导航未验；未用其他自动化接口绕过该工具限制。需在可用电脑操作环境中对同版候选补验，包括多窗口、富文本/附件、媒体显示、事件重连、模型配置及外链。
- 本任务 Core 和 Vite 已停止，`lsof -nP -iTCP:59799 -iTCP:59821 -sTCP:LISTEN` 退出 1 且无输出，表示这两个端口无监听；临时目录保留以便复查。没有读取真实用户配置、调用模型、停止用户服务、替换安装包或提交。输入产品和公共文档的其他执行窗口修改仍保留。

客户端实现待总控审计；测试通过、实现交接、原生候选和用户验收不等同。下一步集成同版 Core 与测试，审计完整调用覆盖和本机端口冒充威胁模型，补可用浏览器和原生候选验收。回退时仅针对本窗口上述变更逐文件恢复，避免覆盖其他窗口。

### 健康检查认证协议补接

总控追加要求后，服务端窗口确认 `/health` 保持数值 `protocol: 2` 并新增数值 `authProtocol: 1`。`src/lib/cortexEngine.ts` 的 WS 和 HTTP 健康检查对已成功读取的健康响应核验这两个字段；认证协议缺失、错误或类型不符时明确提示升级/匹配 Core，不发起 WS，也不在网络异常 catch 中吞掉不匹配结果。网络或健康请求未成功时，WS 沿原探测流程继续，不新增取密钥接口。

实际执行 `node /tmp/cortex-f01-client-don1TM/test-health-protocol.mjs` 退出 0：覆盖认证协议缺失、不同数字、字符串值、基础协议不匹配，检查拒绝前未创建 WS；匹配时 WS auth_ok 成功，HTTP 健康响应的匹配与不匹配均验证。使用既有 transport harness 和合成响应，未启动服务或模型；测试文件在隔离临时目录，建议总控纳入正式测试。最终 `pnpm build` 与 `git diff --check -- src/lib/cortexEngine.ts` 均退出 0；文件 SHA-256 `3fc0e1165449f85a9a1bcbb078dd79fe834318404ff297d7302ce0e0aae2bc57`。本次未额外做浏览器/原生验收，无新增服务/进程；此前限制不变。
