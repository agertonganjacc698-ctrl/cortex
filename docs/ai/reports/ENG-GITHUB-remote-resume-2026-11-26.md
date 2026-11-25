# ENG-GITHUB 远端创建续办报告

- 日期：2026-11-26（Asia/Shanghai）；执行窗口：GitHub 账号端；来源：[ENG 任务卡](../tasks/ENG-platforms.md)及总控续办派工。
- 工作目录 `/Users/zy/Desktop/cortex`；开始时分支 `codex/github-engineering`，HEAD `e2afce4`，上一个源码基线提交 `a8c8db7`；开始时工作区干净，无 remote。报告编写前观察到总控并行修改 `docs/ai/START.md` 和 `docs/ai/STATE.md`，本窗口未修改这些文件。
- 本窗口文件变更：仅新增本报告；未修改源码、公共状态或 Git 配置，未提交或推送。

## 操作与证据

1. `gh auth status` 退出码 0：活动账号为 `agertonganjacc698-ctrl`，显示 `repo` scope；未读取或记录凭据。
2. `gh api user --jq '{login,id,site_admin}'` 退出码 0，返回指定账号；创建前 `gh api repos/agertonganjacc698-ctrl/cortex` 退出码 1、HTTP 404。用户接口成功而目标查询 404，不足以判断此前 504 的根因。
3. 一次受控 `gh api --include --method POST /user/repos`，设置 `name=cortex`、指定 description、`private=true`、`auto_init=false`；退出码 0，HTTP 201 Created，响应类型 `application/json`，响应显示 `private: true`。没有重试创建。
4. 独立读回 `gh api repos/agertonganjacc698-ctrl/cortex` 退出码 0：ID `1472057959`，`private: true`、`visibility: private`、`size: 0`，description 与请求一致，当前账号 `admin: true`。URL：<https://github.com/agertonganjacc698-ctrl/cortex>。
5. `gh api repos/agertonganjacc698-ctrl/cortex/branches --jq 'length'` 退出码 0，结果 `0`；与未初始化空仓库一致。

## 状态与交接

私有空仓库创建及读回验证完成；源码尚未上传，远端 Actions、分支保护和产品验收均未执行，也未由用户签收。总控可在再次核对私有状态后连接 origin、按既定范围推送并验证 CI。此前失败的具体根因未确定；本次成功不能证明此前服务或网络故障的原因。

本窗口没有启动持续进程、监听端口或产生临时文件；远端新建仓库是实际副作用。无需回退；如需移除远端仓库须另行明确授权，不影响本地既有内容。未清理缓存、聊天或构建产物。

## 首次推送与授权续办

- 推送前：本地分支 `codex/github-engineering`，HEAD `c8a8d67e13f349d432dc45b0ebb29d5b692ca116`，工作区干净；GitHub 读回 owner 为指定账号、`private=true`，远端分支列表为空。
- 新增本地 `origin` 指向 `https://github.com/agertonganjacc698-ctrl/cortex.git`。执行 `git push origin c8a8d67e13f349d432dc45b0ebb29d5b692ca116:refs/heads/main`，退出码 1；GitHub 拒绝 OAuth App 创建或更新 `.github/workflows/ci.yml`，原因是缺少 `workflow` scope。未强推、未移除工作流。
- 已启动 `gh auth refresh -h github.com -s workflow` 标准设备授权流程，终端会话 32318 等待授权；一次性设备码未写入报告。获授权后应核对授权、重新确认远端私有与分支状态，再重试指定提交推送和读回；Actions 尚无可报告的运行结果。

## 授权完成、推送与远端门禁

- 原设备授权会话 32318 以退出码 0 完成；`gh auth status` 显示 `workflow` scope。推送前确认活动分支 `codex/github-engineering`，HEAD `bc6f2bfc0223be3688ac7a5d0618987f25297422`，工作区干净；仓库 owner 正确、`private=true`，远端无分支。
- `git push origin bc6f2bfc0223be3688ac7a5d0618987f25297422:refs/heads/main` 退出码 0；独立读回远端 main SHA 与该提交相同，仓库仍 `private=true`。
- [Actions run 45656801531](https://github.com/agertonganjacc698-ctrl/cortex/actions/runs/45656801531) 对同一 SHA 执行，状态 `completed`、结论 `success`；`ci-gate` job 139355551636 成功，包含运行时准备、前端构建及 `verify:core`。GitHub 注记固定版本 actions 以 Node.js 24 运行、其 Node.js 20 声明已弃用；本次未因此失败。
- CI 成功后读过 `.cache/github-runtime-ci/branch-protection-request.json`，按请求一次 PUT main protection，退出码 1、HTTP 403：`Upgrade to GitHub Pro or make this repository public to enable this feature.` 未升级套餐或改为公开，也未重试。独立读取 main 返回 `protected=false`；严格 ci-gate、PR 及禁止强推/删除均未由 GitHub 强制。当前只能依靠人工 PR 和绿 CI 约束，不能称保护已接入。
- 报告编写前观察到总控并行修改 `docs/ai/STATE.md`，本窗口未修改该文件；本报告未提交。无遗留本窗口持续进程。远端 CI 通过不代表产品候选验收或用户签收。
