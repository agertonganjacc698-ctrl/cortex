---
name: crackteam
description: 破解小队：开靶标 → 收资产 → 打点 → 拿权限 → 出报告
---
按五个阶段顺序推进，每阶段结束先核对落库数据再进下一阶段：

1. `redteam_engagement_open(target="<单位>")` 起靶标；已有靶标用 `redteam_engagement_list` 复用。
2. 信息收集：`redteam_delegate(role="recon", task="…")`，收全资产（被动 + 主动），每条落库。
3. 资产梳理：`redteam_delegate(role="assess", …)`，逐条评估易打性并排序，`redteam_asset_query(sort="priority")` 复核。
4. 漏洞发现：`redteam_delegate(role="vuln-scan", …)`，Nday 优先（知识库 → nuclei 模板 → GitHub 含 fork，都没有再手搓），再接口未授权；每条漏洞附原始请求。GitHub 命中用 `redteam_poc_github_import` 回填知识库。
5. 漏洞利用：`redteam_delegate(role="exploit", …)`，拿服务器权限 → 冰蝎/哥斯拉马（实测可连）→ suo5 隧道（实测内网可达）→ 其它得分项。
6. 内网（有隧道才做）：`redteam_delegate(role="internal", …)`，gogo-intranet 铺面 + fscan-intranet 打点，挖全网段。
7. 收口：`redteam_score_report` 出报告，`redteam_score_list` 核对得分。

纪律：只有凭据不算账号；自己注册的账号不计分；没落库的发现等于没发生。
