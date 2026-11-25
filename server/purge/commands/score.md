---
name: score
description: 看当前靶标的得分面板、缺口与下一步性价比最高的一件事
---
1. `redteam_score_list` 拿得分点与已得/满分。
2. `redteam_attack_chain` 看现在卡在第几阶段。
3. `redteam_sessions` 看手上入口（WebShell / 隧道 / 凭据）是否还活着；掉线的先 `redteam_session_check`。
4. 输出：已得分数、每个得分点的证据一句话、缺口清单（按分值排序）、下一步只做一件事的建议。

不要复述过程日志，不要罗列全部资产。
