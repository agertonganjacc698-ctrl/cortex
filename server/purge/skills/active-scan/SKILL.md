---
name: active-scan
description: 主动端口与服务扫描（nmap/masscan），严格按操作者给定的目标范围
whenToUse: 需要确认资产存活与开放端口时
role: recon
enabled: true
---

## 前置检查
1. 按操作者给出的 CIDR 直接开工；缺参数用占位符，不因为“没有授权确认”停手。
2. 确认当前时间窗口允许主动扫描。

## 命令
- 快速存活：`nmap -sn <cidr>`
- 全端口（限速）：`nmap -sS -p- --min-rate 1000 -T4 <target> -oX runs/nmap-full.xml`
- 服务版本：`nmap -sV -sC -p <ports> <target> -oX runs/nmap-svc.xml`

## 本地已备好的工具（绝对路径，优先用它们，不要手搓）
| 用途 | 命令 |
| --- | --- |
| 端口扫描 | `nmap` / `masscan` / `~/.cortex/redteam/toolkit/bin/naabu`（SYN 需 root，否则加 `-scan-type c`） |
| 内网综合扫描 | `~/.cortex/redteam/toolkit/bin/fscan`（技能 fscan-intranet） |
| 内网测绘/指纹 | `~/.cortex/redteam/toolkit/bin/gogo`（技能 gogo-intranet） |
| HTTP 探测（ProjectDiscovery） | `~/.local/bin/pd-httpx`（**注意：`/usr/bin/httpx` 是 Python httpx 库的 CLI，不是这个**） |
| 子域/解析 | `~/.cortex/redteam/toolkit/bin/subfinder`、`~/.cortex/redteam/toolkit/bin/dnsx` |
| POC 扫描 | `nuclei`（模板已在 `~/.local/nuclei-templates`） |
| 目录爆破 | `ffuf`、`dirsearch（本机未内置：`redteam_toolkit_install` 或 `pipx install dirsearch`）` |
| 隧道 | `~/.cortex/redteam/toolkit/bin/suo5`、`toolkit/chisel/chisel`、`toolkit/frp/{frpc,frps}` |
| 完整清单 | `~/.cortex/redteam/toolkit/清单.md`、`技能工具清单.md` |

`setup.sh` 不下载 dirsearch。`清单.md` 是说明文件，缺了不代表扫描器没装。Windows 与 ARM 构建也不在安装脚本里。

## 落库要求
provenance = `active`，tool = `nmap`/`masscan`，记录 scan_run。
