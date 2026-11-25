import { coreFetch } from '../../lib/coreAuth';
import React, { useCallback, useEffect, useState } from 'react';
import { useUIStore } from '../../store/useUIStore';
import { useSettingsStore } from '../../store/useSettingsStore';

/**
 * 作战台（演练台）—— 内置在 Cortex 窗口里的红队面板。
 *
 * 数据全部来自 cortex-core 的只读接口（/api/redteam/*）：资产库还是
 * ~/.cortex/redteam 的那一份，写入仍然只走 redteam_* 工具，面板不写库。
 */
const DEFAULT_BRIDGE = 'http://127.0.0.1:8765';

/**
 * 设置里存的是 WebSocket 地址（ws://127.0.0.1:8765/agent），不能直接拿去 fetch。
 * 这里把它换算成同一主机的 HTTP 基址；解析失败回落到默认端口。
 */
function httpBaseOf(serverUrl?: string): string {
  if (!serverUrl) return DEFAULT_BRIDGE;
  try {
    const parsed = new URL(serverUrl);
    const protocol = parsed.protocol === 'wss:' ? 'https:' : 'http:';
    return `${protocol}//${parsed.host}`;
  } catch {
    return DEFAULT_BRIDGE;
  }
}

type Tab =
  | 'overview'
  | 'assets'
  | 'vulns'
  | 'creds'
  | 'sessions'
  | 'chain'
  | 'score'
  | 'files'
  | 'report';

const TABS: Array<{ key: Tab; label: string; icon: string }> = [
  { key: 'overview', label: '概览', icon: 'dashboard' },
  { key: 'assets', label: '资产', icon: 'lan' },
  { key: 'vulns', label: '漏洞', icon: 'bug_report' },
  { key: 'creds', label: '凭据', icon: 'key' },
  { key: 'sessions', label: '入口', icon: 'cable' },
  { key: 'chain', label: '攻击链', icon: 'route' },
  { key: 'score', label: '得分', icon: 'military_tech' },
  { key: 'files', label: '攻击文件', icon: 'folder_open' },
  { key: 'report', label: '报告', icon: 'description' },
];

const TAB_SECTION: Record<string, string> = {
  assets: 'assets',
  vulns: 'findings',
  sessions: 'sessions',
  chain: 'chain',
  score: 'scores',
  files: 'attackfiles',
};

const SEVERITY_COLOR: Record<string, string> = {
  critical: 'text-rose-600 bg-rose-50 border-rose-200',
  high: 'text-orange-600 bg-orange-50 border-orange-200',
  medium: 'text-amber-600 bg-amber-50 border-amber-200',
  low: 'text-sky-600 bg-sky-50 border-sky-200',
  info: 'text-slate-500 bg-slate-50 border-slate-200',
};

function asList(value: any): any[] {
  if (Array.isArray(value)) return value;
  if (value && Array.isArray(value.items)) return value.items;
  return [];
}

function num(value: any): number {
  return typeof value === 'number' ? value : 0;
}

export const RedTeamPanel: React.FC = () => {
  const { isRedTeamOpen, setRedTeamOpen } = useUIStore();
  // 走用户在设置里配置的 core 地址（端口可能不是默认的 8765）。
  const bridgeUrl = useSettingsStore((state) => (state as any).coreBridge?.serverUrl);
  const BRIDGE = httpBaseOf(bridgeUrl);

  const [tab, setTab] = useState<Tab>('overview');
  const [data, setData] = useState<any>(null);
  const [env, setEnv] = useState<any>(null);
  const [status, setStatus] = useState<any>(null);
  const [engagement, setEngagement] = useState<string>('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [digest, setDigest] = useState<any>(null);
  const [targets, setTargets] = useState<any>(null);
  const [fileGroups, setFileGroups] = useState<any[]>([]);
  const [filePreview, setFilePreview] = useState<any>(null);
  const [seen, setSeen] = useState<Record<string, number>>(() => {
    try {
      return JSON.parse(localStorage.getItem('cortex-redteam-seen') || '{}');
    } catch {
      return {};
    }
  });
  const [envForm, setEnvForm] = useState({
    FOFA_KEY: '',
    REDTEAM_VPS_HOST: '',
    REDTEAM_VPS_KEY: '',
    GITHUB_TOKEN: '',
  });
  const [envSaved, setEnvSaved] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const query = engagement ? `?engagement=${encodeURIComponent(engagement)}` : '';
      const [snapRes, envRes, statusRes, digestRes, filesRes, targetsRes] = await Promise.all([
        coreFetch(`${BRIDGE}/api/redteam/snapshot${query}`),
        coreFetch(`${BRIDGE}/api/redteam/env`),
        coreFetch(`${BRIDGE}/api/redteam/status`),
        coreFetch(`${BRIDGE}/api/redteam/digest${query}`),
        coreFetch(`${BRIDGE}/api/redteam/attack-files${query}`),
        coreFetch(`${BRIDGE}/api/redteam/targets${query}`),
      ]);
      if (!snapRes.ok) throw new Error(`snapshot ${snapRes.status}`);
      setData(await snapRes.json());
      setEnv(envRes.ok ? await envRes.json() : null);
      setStatus(statusRes.ok ? await statusRes.json() : null);
      const digestData = digestRes.ok ? await digestRes.json() : null;
      setDigest(digestData);
      if (digestData?.sections) {
        const current: Record<string, number> = {};
        for (const [key, value] of Object.entries(digestData.sections)) {
          current[key] = num((value as any)?.count);
        }
        try {
          setSeen(JSON.parse(localStorage.getItem('cortex-redteam-seen') || '{}'));
          localStorage.setItem('cortex-redteam-seen', JSON.stringify(current));
        } catch {}
      }
      setFileGroups(filesRes.ok ? asList((await filesRes.json()).items) : []);
      setTargets(targetsRes.ok ? await targetsRes.json() : null);
    } catch (err: any) {
      setError(err?.message || String(err));
    } finally {
      setLoading(false);
    }
  }, [engagement, BRIDGE]);

  useEffect(() => {
    if (isRedTeamOpen) void load();
  }, [isRedTeamOpen, load]);

  useEffect(() => {
    if (!isRedTeamOpen) return;
    const timer = setInterval(() => void load(), 8000);
    return () => clearInterval(timer);
  }, [isRedTeamOpen, load]);

  if (!isRedTeamOpen) return null;

  const snap = data?.snapshot || null;
  const summary = snap?.summary || {};
  const score = snap?.score || {};
  const scoreSummary = score.summary || {};
  const engagements: any[] = data?.engagements || [];
  const assets = asList(snap?.assets);
  const vulns = asList(snap?.vulns);
  const creds = asList(snap?.creds);
  const webshells = asList(snap?.webshells);
  const tunnels = asList(snap?.tunnels);
  const accesses = asList(snap?.accesses);
  const chain = asList(snap?.chain);
  const scoreRows = asList(score.items);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/30 backdrop-blur-sm p-6">
      <div className="w-full h-full max-w-6xl max-h-[86vh] flex flex-col rounded-2xl border border-white/60 bg-white/90 shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3 border-b border-slate-200/70 bg-white/70 shrink-0">
          <div className="flex items-center gap-2.5">
            <span className="material-symbols-outlined text-[20px] text-slate-700">radar</span>
            <span className="text-sm font-semibold text-slate-800">破解小队</span>
            {status?.builtin && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-emerald-50 text-emerald-600 border border-emerald-200">
                内置能力 {status.version}
              </span>
            )}
            {status?.fujiang?.injected && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-indigo-50 text-indigo-600 border border-indigo-200">
                章鱼 {status.fujiang.version}
              </span>
            )}
            {status && !status.rules_injected && (
              <span className="text-[10px] px-1.5 py-0.5 rounded-md bg-amber-50 text-amber-600 border border-amber-200">
                规则未注入
              </span>
            )}
          </div>
          <div className="flex items-center gap-2">
            <select
              value={engagement || data?.active || ''}
              onChange={(event) => setEngagement(event.target.value)}
              className="text-[11px] px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-700"
            >
              {engagements.length === 0 && <option value="">（无靶标）</option>}
              {engagements.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
            <button
              onClick={() => void load()}
              className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center"
              title="刷新"
            >
              <span className={`material-symbols-outlined text-[17px] ${loading ? 'animate-spin' : ''}`}>
                refresh
              </span>
            </button>
            <button
              onClick={() => setRedTeamOpen(false)}
              className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center"
            >
              <span className="material-symbols-outlined text-[17px]">close</span>
            </button>
          </div>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1 px-4 py-2 border-b border-slate-200/60 bg-white/50 shrink-0 overflow-x-auto">
          {TABS.map((item) => (
            <button
              key={item.key}
              onClick={() => setTab(item.key)}
              className={`flex items-center gap-1.5 px-2.5 py-1 rounded-lg text-[11px] whitespace-nowrap transition-colors ${
                tab === item.key ? 'bg-slate-900 text-white' : 'text-slate-600 hover:bg-slate-100'
              }`}
            >
              <span className="material-symbols-outlined text-[14px]">{item.icon}</span>
              {item.label}
              {digest?.sections?.[TAB_SECTION[item.key] || ''] &&
                num(digest.sections[TAB_SECTION[item.key]].count) > num(seen[TAB_SECTION[item.key]]) && (
                  <span className="w-1.5 h-1.5 rounded-full bg-rose-500" />
                )}
            </button>
          ))}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-auto p-4 text-[12px] text-slate-700">
          {error && (
            <div className="mb-3 px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-rose-600">
              {error}
            </div>
          )}

          {!snap && !error && (
            <div className="space-y-4">
              <div className="text-slate-400 text-center py-10">
                {loading ? '加载中…' : '还没有目标。让 agent 开启一个目标。'}
              </div>
              <div className="rounded-xl border border-slate-200/70 bg-white p-3 space-y-1.5">
                <div className="text-[11px] font-semibold text-slate-700">环境</div>
                <div className="text-[11px] text-slate-500">
                  内置能力 {status?.builtin ? '已就绪' : '未就绪'} ｜ 规则 {status?.rules_injected ? '已注入' : '未注入'} ｜
                  章鱼 {status?.fujiang?.injected ? status.fujiang.version : '未启用'}
                </div>
                <div className="grid grid-cols-4 gap-2 pt-1.5">
                  {[
                    ['FOFA_KEY', 'FOFA Key'],
                    ['REDTEAM_VPS_HOST', 'VPS 地址'],
                    ['REDTEAM_VPS_KEY', 'VPS 私钥路径/密钥'],
                    ['GITHUB_TOKEN', 'GitHub Token'],
                  ].map(([key, label]) => (
                    <input
                      key={key}
                      value={(envForm as any)[key]}
                      onChange={(event) => setEnvForm((form) => ({ ...form, [key]: event.target.value }))}
                      placeholder={label}
                      className="text-[10px] px-1.5 py-1 rounded border border-slate-200 bg-white text-slate-700"
                    />
                  ))}
                </div>
                <button
                  onClick={async () => {
                    try {
                      const res = await coreFetch(`${BRIDGE}/api/redteam/config`, {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(envForm),
                      });
                      if (!res.ok) throw new Error(`保存失败 ${res.status}`);
                      setEnvSaved(true);
                      setEnvForm({ FOFA_KEY: '', REDTEAM_VPS_HOST: '', REDTEAM_VPS_KEY: '', GITHUB_TOKEN: '' });
                      void load();
                    } catch (err: any) {
                      setError(err?.message || String(err));
                    }
                  }}
                  className="mt-1 text-[10px] px-2 py-1 rounded-lg bg-slate-900 text-white"
                >
                  保存环境
                </button>
                {envSaved && <span className="ml-2 text-[10px] text-emerald-600">已保存</span>}
              </div>
            </div>
          )}

          {snap && tab === 'overview' && (
            <div className="space-y-4">
              <div className="grid grid-cols-4 gap-2.5">
                {[
                  ['资产', num(summary.assets), `存活 ${num(summary.liveAssets)}`],
                  ['开放端口', num(summary.openPorts), `服务 ${num(summary.services)}`],
                  ['漏洞', num(summary.vulns), `未测资产 ${num(summary.untestedAssets)}`],
                  ['凭据', num(summary.credentials), `访问 ${num(summary.accesses)}`],
                ].map(([label, value, note]) => (
                  <div key={String(label)} className="rounded-xl border border-slate-200/70 bg-white p-3">
                    <div className="text-[10px] text-slate-500">{label}</div>
                    <div className="text-xl font-semibold text-slate-900">{value}</div>
                    <div className="text-[10px] text-slate-400">{note}</div>
                  </div>
                ))}
              </div>
              {digest?.sections && (
                <div className="rounded-xl border border-slate-200/70 bg-white p-3">
                  <div className="text-[11px] font-semibold text-slate-700 mb-1.5">页签更新（末次时间）</div>
                  <div className="grid grid-cols-4 gap-2">
                    {Object.entries(digest.sections).map(([key, value]: any) => (
                      <div key={key} className="text-[10px] text-slate-500">
                        <span className="font-semibold text-slate-700">{key}</span> {num(value?.count)}
                        <div className="text-slate-400 truncate">{String(value?.at || '').slice(0, 16)}</div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              <div className="rounded-xl border border-slate-200/70 bg-white p-3 space-y-1.5">
                <div className="text-[11px] font-semibold text-slate-700">环境</div>
                <div className="text-[11px] text-slate-500">
                  内置能力 {status?.builtin ? '已就绪' : '未就绪'} ｜ 规则 {status?.rules_injected ? '已注入' : '未注入'} ｜ 命令{' '}
                  {status?.commands ?? 0} ｜ 预设 {env?.preset || '—'}
                </div>
                <div className="text-[11px] text-slate-500">
                  工具链 {num(env?.real_tools)}/{num(env?.total_tools)} 可用 ｜ FOFA{' '}
                  {env?.env?.FOFA_KEY || '未配置'} ｜ VPS {env?.env?.REDTEAM_VPS_HOST || '未配置'}
                </div>
                <div className="grid grid-cols-4 gap-2 pt-1.5">
                  {[
                    ['FOFA_KEY', 'FOFA Key'],
                    ['REDTEAM_VPS_HOST', 'VPS 地址'],
                    ['REDTEAM_VPS_KEY', 'VPS 私钥路径/密钥'],
                    ['GITHUB_TOKEN', 'GitHub Token'],
                  ].map(([key, label]) => (
                    <input
                      key={key}
                      value={(envForm as any)[key]}
                      onChange={(event) => setEnvForm((form) => ({ ...form, [key]: event.target.value }))}
                      placeholder={label}
                      className="text-[10px] px-1.5 py-1 rounded border border-slate-200 bg-white text-slate-700"
                    />
                  ))}
                </div>
                <div className="flex items-center gap-2 pt-1">
                  <button
                    onClick={async () => {
                      try {
                        const res = await coreFetch(`${BRIDGE}/api/redteam/config`, {
                          method: 'POST',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify(envForm),
                        });
                        if (!res.ok) throw new Error(`保存失败 ${res.status}`);
                        setEnvSaved(true);
                        setEnvForm({
                          FOFA_KEY: '',
                          REDTEAM_VPS_HOST: '',
                          REDTEAM_VPS_KEY: '',
                          GITHUB_TOKEN: '',
                        });
                        void load();
                      } catch (err: any) {
                        setError(err?.message || String(err));
                      }
                    }}
                    className="text-[10px] px-2 py-1 rounded-lg bg-slate-900 text-white"
                  >
                    保存环境
                  </button>
                  {envSaved && (
                    <span className="text-[10px] text-emerald-600">已写入 ~/.cortex/redteam/config.json</span>
                  )}
                </div>
              </div>
            </div>
          )}

          {snap && tab === 'assets' && (
            <table className="w-full text-[11px]">
              <thead className="text-slate-500 text-left">
                <tr>
                  <th className="py-1.5">主机</th>
                  <th>范围</th>
                  <th>端口</th>
                  <th>标题/指纹</th>
                  <th>状态</th>
                </tr>
              </thead>
              <tbody>
                {assets.slice(0, 300).map((asset, index) => (
                  <tr key={asset.id ?? index} className="border-t border-slate-100">
                    <td className="py-1.5 font-medium text-slate-800">
                      {asset.ip || asset.primary_name || '—'}
                    </td>
                    <td>{asset.scope || '—'}</td>
                    <td>{asList(asset.ports).map((p: any) => p.port).join(', ') || asset.open_ports || '—'}</td>
                    <td className="truncate max-w-[280px]">
                      {asset.title || asset.product || asset.banner || '—'}
                    </td>
                    <td>{asset.test_status || asset.state || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {snap && tab === 'vulns' && (
            <table className="w-full text-[11px]">
              <thead className="text-slate-500 text-left">
                <tr>
                  <th className="py-1.5">漏洞</th>
                  <th>级别</th>
                  <th>状态</th>
                  <th>目标</th>
                </tr>
              </thead>
              <tbody>
                {vulns.slice(0, 300).map((vuln, index) => (
                  <tr key={vuln.id ?? index} className="border-t border-slate-100">
                    <td className="py-1.5 text-slate-800">{vuln.title || vuln.cve || '—'}</td>
                    <td>
                      <span
                        className={`px-1.5 py-0.5 rounded border text-[10px] ${
                          SEVERITY_COLOR[vuln.severity] || SEVERITY_COLOR.info
                        }`}
                      >
                        {vuln.severity || 'info'}
                      </span>
                    </td>
                    <td>{vuln.status || '—'}</td>
                    <td className="truncate max-w-[260px]">{vuln.target || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {snap && tab === 'creds' && (
            <table className="w-full text-[11px]">
              <thead className="text-slate-500 text-left">
                <tr>
                  <th className="py-1.5">主机</th>
                  <th>账号</th>
                  <th>类型</th>
                  <th>权限</th>
                  <th>来源</th>
                </tr>
              </thead>
              <tbody>
                {creds.map((cred, index) => (
                  <tr key={cred.id ?? index} className="border-t border-slate-100">
                    <td className="py-1.5">{cred.host || '—'}</td>
                    <td>{cred.username || '—'}</td>
                    <td>{cred.secret_type || 'password'}</td>
                    <td>{cred.privilege || '—'}</td>
                    <td>{cred.source || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}

          {snap && tab === 'sessions' && (
            <div className="space-y-3">
              <div>
                <div className="text-[11px] font-semibold text-slate-700 mb-1">WebShell</div>
                {webshells.length === 0 && <div className="text-slate-400">无</div>}
                {webshells.map((shell, index) => (
                  <div key={shell.id ?? index} className="flex items-center gap-2 py-1">
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200">
                      {shell.shell_type || shell.kind || 'shell'}
                    </span>
                    <span className="truncate max-w-[420px]">{shell.url}</span>
                    <span className="text-slate-400">{shell.privilege || ''}</span>
                    <span className="ml-auto text-[10px] text-slate-400">{shell.status || ''}</span>
                  </div>
                ))}
              </div>
              <div>
                <div className="text-[11px] font-semibold text-slate-700 mb-1">隧道</div>
                {tunnels.length === 0 && <div className="text-slate-400">无</div>}
                {tunnels.map((tunnel, index) => (
                  <div key={tunnel.id ?? index} className="flex items-center gap-2 py-1">
                    <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-600 border border-indigo-200">
                      {tunnel.kind || 'tunnel'}
                    </span>
                    <span>{tunnel.listen}</span>
                    <span className="text-slate-400">→ {tunnel.reach || '—'}</span>
                    <span className="ml-auto text-[10px] text-slate-400">
                      {tunnel.status || ''} {tunnel.entry_kind || ''}
                    </span>
                  </div>
                ))}
              </div>
              <div>
                <div className="text-[11px] font-semibold text-slate-700 mb-1">访问会话</div>
                {accesses.length === 0 && <div className="text-slate-400">无</div>}
                {accesses.map((access, index) => (
                  <div key={access.id ?? index} className="flex items-center gap-2 py-1">
                    <span>{access.host}</span>
                    <span className="text-slate-400">{access.method}</span>
                    <span className="ml-auto text-[10px] text-slate-400">{access.privilege || ''}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {snap && tab === 'chain' && (
            <ol className="space-y-1.5">
              {chain.map((step, index) => (
                <li key={step.id ?? index} className="flex gap-2">
                  <span className="text-[10px] text-slate-400 w-6 shrink-0">{index + 1}</span>
                  <div className="min-w-0">
                    <div className="text-slate-800">
                      {step.title}
                      {step.stage_code && (
                        <span className="ml-1.5 text-[10px] text-slate-400">[{step.stage_code}]</span>
                      )}
                    </div>
                    {step.tool && (
                      <pre className="text-[10px] text-slate-500 whitespace-pre-wrap break-all mt-0.5">
                        {step.tool}
                      </pre>
                    )}
                    {step.result && <div className="text-[10px] text-emerald-600">{step.result}</div>}
                  </div>
                </li>
              ))}
            </ol>
          )}

          {snap && tab === 'score' && (
            <div className="space-y-3">
              <div className="text-sm font-semibold text-slate-900">
                总分 {num(scoreSummary.points)}
                <span className="ml-2 text-[11px] font-normal text-slate-500">
                  命中 {num(scoreSummary.count)} 条 ｜ 带原始请求 {num(scoreSummary.withRequests)} ｜ 可复现命令{' '}
                  {num(scoreSummary.withCommands)} ｜ 自建账号已剔除 {num(scoreSummary.selfCreatedExcluded)}
                </span>
              </div>
              <table className="w-full text-[11px]">
                <thead className="text-slate-500 text-left">
                  <tr>
                    <th className="py-1.5">得分点</th>
                    <th>分值</th>
                    <th>证据</th>
                  </tr>
                </thead>
                <tbody>
                  {scoreRows.slice(0, 200).map((row, index) => (
                    <tr key={row.id ?? index} className="border-t border-slate-100">
                      <td className="py-1.5">{row.point_name || row.code || '—'}</td>
                      <td>{num(row.points)}</td>
                      <td className="truncate max-w-[420px]">{row.evidence || row.note || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {snap && tab === 'files' && (
            <div className="grid grid-cols-2 gap-3">
              <div className="space-y-2">
                {fileGroups.length === 0 && <div className="text-slate-400">还没有落盘的攻击文件。</div>}
                {fileGroups.map((group: any) => (
                  <div key={group.target} className="rounded-xl border border-slate-200/70 bg-white p-2.5">
                    <div className="text-[11px] font-semibold text-slate-800">
                      {group.target}
                      <span className="ml-1.5 text-[10px] font-normal text-slate-400">{group.count} 个</span>
                    </div>
                    <div className="mt-1 space-y-0.5">
                      {asList(group.files).map((file: any) => (
                        <button
                          key={file.id}
                          onClick={async () => {
                            try {
                              const res = await coreFetch(
                                `${BRIDGE}/api/redteam/attack-file?engagement=${encodeURIComponent(
                                  data?.active || ''
                                )}&id=${file.id}`
                              );
                              setFilePreview((await res.json()).file || null);
                            } catch (err: any) {
                              setFilePreview({ name: '读取失败', content: String(err?.message || err) });
                            }
                          }}
                          className="w-full text-left text-[11px] px-1.5 py-1 rounded hover:bg-slate-50 flex items-center gap-1.5"
                        >
                          <span className="text-[9px] px-1 rounded bg-slate-100 border border-slate-200 text-slate-500">
                            {file.kind || 'script'}
                          </span>
                          <span className="truncate">{file.name}</span>
                        </button>
                      ))}
                    </div>
                  </div>
                ))}
              </div>
              <pre className="rounded-xl border border-slate-200/70 bg-white p-3 text-[10px] whitespace-pre-wrap break-all overflow-auto max-h-[60vh]">
                {filePreview ? `${filePreview.name}\n\n${filePreview.content || ''}` : '点左侧文件预览内容'}
              </pre>
            </div>
          )}

          {snap && tab === 'report' && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  onClick={() => {
                    const blob = new Blob([snap.reportMarkdown || ''], { type: 'text/markdown;charset=utf-8' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `cortex-report-${data?.active || 'engagement'}.md`;
                    link.click();
                    URL.revokeObjectURL(url);
                  }}
                  disabled={!snap.reportMarkdown}
                  className="text-[10px] px-2 py-1 rounded-lg bg-slate-900 text-white disabled:opacity-40"
                >
                  下载 Markdown
                </button>
                <button
                  onClick={() => {
                    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
                    const url = URL.createObjectURL(blob);
                    const link = document.createElement('a');
                    link.href = url;
                    link.download = `cortex-snapshot-${data?.active || 'engagement'}.json`;
                    link.click();
                    URL.revokeObjectURL(url);
                  }}
                  className="text-[10px] px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-700"
                >
                  导出快照 JSON
                </button>
                <button
                  onClick={() => void navigator.clipboard?.writeText(snap.reportMarkdown || '')}
                  className="text-[10px] px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-700"
                >
                  复制报告
                </button>
                {targets?.totals && (
                  <span className="text-[10px] text-slate-500">
                    目标 {num(targets.totals.targets ?? (targets.targets || []).length)} 个 ｜ 资产{' '}
                    {num(targets.totals.assets)} ｜ 漏洞 {num(targets.totals.vulns)}
                  </span>
                )}
              </div>

              {asList(targets?.targets).length > 0 && (
                <div className="rounded-xl border border-slate-200/70 bg-white p-3">
                  <div className="text-[11px] font-semibold text-slate-700 mb-1">按目标汇总</div>
                  <table className="w-full text-[11px]">
                    <thead className="text-slate-500 text-left">
                      <tr>
                        <th className="py-1">目标</th>
                        <th>资产</th>
                        <th>漏洞</th>
                        <th>得分</th>
                        <th>凭据</th>
                      </tr>
                    </thead>
                    <tbody>
                      {asList(targets?.targets).slice(0, 50).map((row: any, index: number) => (
                        <tr key={row.target ?? index} className="border-t border-slate-100">
                          <td className="py-1 truncate max-w-[260px]">{row.target}</td>
                          <td>{num(row.assets)}</td>
                          <td>{num(row.vulns)}</td>
                          <td>{num(row.points ?? row.score)}</td>
                          <td>{num(row.credentials)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}

              <pre className="text-[11px] whitespace-pre-wrap break-words text-slate-700">
                {snap.reportMarkdown || '（还没有报告。让 agent 生成一份。）'}
              </pre>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
