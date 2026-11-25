import { useEffect, useRef, useState } from 'react';
import { addressFromInput, findWorkspaceFiles, type WorkspaceFile } from '../../lib/workbenchSurface';
import { workbenchError, type WorkbenchScope } from '../../lib/workbench';

export const workbenchIcon = (name: string, size = 'text-[18px]') =>
  <span className={`material-symbols-outlined ${size}`} aria-hidden="true">{name}</span>;

export type LauncherAction = 'browser' | 'terminal' | 'side' | 'page' | 'activity' | 'agents' | 'create' | 'runway';

const actions: { id: LauncherAction; title: string; icon: string; summary: string }[] = [
  { id: 'browser', title: '浏览器', icon: 'language', summary: '查看网页和 Agent 的操作' },
  { id: 'terminal', title: '打开终端', icon: 'terminal', summary: '在当前目录运行命令' },
  { id: 'side', title: '侧边聊天', icon: 'forum', summary: '围绕当前对话另开讨论' },
  { id: 'page', title: '新建页面', icon: 'note_add', summary: '在项目里写笔记和计划' },
  { id: 'activity', title: '项目活动', icon: 'folder_open', summary: '产物、变更和进度' },
  { id: 'agents', title: '外部 Agent', icon: 'hub', summary: '查看和继续外派任务' },
  { id: 'create', title: '生成图片', icon: 'image', summary: '使用 Profile 的生图模型' },
  { id: 'runway', title: 'Runway', icon: 'open_in_new', summary: '打开 Runway 网页' },
];
const matchActive = 'bg-blue-50 text-blue-900';
const matchIdle = 'text-slate-700 hover:bg-slate-100';

export function WorkbenchLauncher({ scope, ready, focus, onFile, onAddress, onAction }: {
  scope: WorkbenchScope; ready: boolean; focus: number;
  onFile: (file: WorkspaceFile) => void; onAddress: (url: string) => void; onAction: (action: LauncherAction) => void;
}) {
  const { profileId, sessionId, projectId, workspacePath } = scope;
  const [query, setQuery] = useState('');
  const [matches, setMatches] = useState<WorkspaceFile[]>([]);
  const [current, setCurrent] = useState(0);
  const [loading, setLoading] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [error, setError] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const value = query.trim();
  const address = addressFromInput(value);
  const explicitUrl = /^https?:\/\//i.test(value);
  const results = [
    ...(address && explicitUrl ? [{ name: address, icon: 'language', path: '', open: () => onAddress(address) }] : []),
    ...matches.map((file) => ({ ...file, icon: 'description', open: () => onFile(file) })),
    ...(address && !explicitUrl ? [{ name: address, icon: 'language', path: '', open: () => onAddress(address) }] : []),
  ];

  useEffect(() => {
    if (!focus) return;
    setQuery('');
    input.current?.focus();
  }, [focus]);
  useEffect(() => {
    setCurrent(0);
    setMatches([]);
    setTruncated(false);
    setError('');
    setLoading(ready && Boolean(value) && !explicitUrl);
    if (!ready || !value || explicitUrl) return;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      findWorkspaceFiles({ profileId, sessionId, projectId, workspacePath }, value, controller.signal)
        .then(({ files, truncated: limited }) => {
          if (controller.signal.aborted) return;
          setMatches(files);
          setTruncated(limited);
          setLoading(false);
        })
        .catch((reason) => {
          if (controller.signal.aborted) return;
          setError(workbenchError(reason));
          setLoading(false);
        });
    }, 180);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [ready, value, explicitUrl, profileId, sessionId, projectId, workspacePath]);

  function choose(index: number) {
    if (!ready || !results[index]) return;
    results[index].open();
    setQuery('');
  }

  return (
    <section aria-label="工作台入口" className="mx-auto w-full max-w-[630px] select-text px-4 pb-8 pt-6 @[520px]:px-7 @[520px]:pt-9">
      <form className="flex min-h-11 items-center gap-2.5 rounded-xl border border-slate-300/90 bg-white px-3 focus-within:border-blue-500 focus-within:ring-2 focus-within:ring-blue-100"
        onSubmit={(event) => { event.preventDefault(); choose(current); }}>
        <span className="flex text-slate-500">{workbenchIcon('search', 'text-[20px]')}</span>
        <input ref={input} role="combobox" aria-label="查找文件或输入网址" aria-autocomplete="list"
          aria-controls={value ? 'workbench-search-results' : undefined} aria-expanded={Boolean(value)}
          aria-activedescendant={results[current] ? `workbench-match-${current}` : undefined}
          value={query} onChange={(event) => setQuery(event.target.value)} maxLength={2048}
          placeholder="查找文件或输入网址"
          className="min-w-0 flex-1 bg-transparent text-[13px] text-slate-900 outline-none placeholder:text-slate-500"
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) { event.stopPropagation(); setQuery(''); return; }
            if (!results.length || !['ArrowUp', 'ArrowDown'].includes(event.key)) return;
            event.preventDefault();
            const next = (current + results.length + (event.key === 'ArrowUp' ? -1 : 1)) % results.length;
            setCurrent(next);
            document.getElementById(`workbench-match-${next}`)?.scrollIntoView({ block: 'nearest' });
          }} />
        {query ? <button type="button" className="text-slate-500 hover:text-slate-900" aria-label="清空搜索" onClick={() => { setQuery(''); input.current?.focus(); }}>{workbenchIcon('close')}</button>
          : <kbd className="hidden shrink-0 rounded border border-slate-200 px-1.5 text-[10px] text-slate-600 @[330px]:block">⌘ K</kbd>}
      </form>
      {value ? <>
        <ul id="workbench-search-results" role="listbox" aria-label="搜索结果" className="mt-2 max-h-[52vh] space-y-0.5 overflow-auto">
          {results.map((result, index) => (
            <li key={result.path || result.name} id={`workbench-match-${index}`} role="option" aria-selected={current === index}
              onMouseEnter={() => setCurrent(index)} onClick={() => choose(index)}
              className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2.5 ${current === index ? matchActive : matchIdle}`}>
              {workbenchIcon(result.icon)}
              <div className="min-w-0">
                <p className="truncate text-xs font-semibold">{result.path ? result.name : '打开网页'}</p>
                <p className="truncate text-[11px] text-slate-600">{result.path || result.name}</p>
              </div>
            </li>
          ))}
        </ul>
        {loading && <p role="status" className="mt-3 px-2 text-xs text-slate-600">正在查找文件…</p>}
        {error && <p role="alert" className="mt-3 px-2 text-xs text-rose-700">{error}</p>}
        {ready && !results.length && !loading && !error && <p className="mt-3 px-2 text-xs text-slate-600">未找到匹配文件。输入完整网址可打开网页。</p>}
        {truncated && <p className="mt-3 px-2 text-xs text-slate-600">可输入更完整的文件名缩小结果。</p>}
      </> : (
        <div className="mt-6 grid gap-x-5 gap-y-1 @[520px]:grid-cols-2">
          {actions.map(({ id, title, icon, summary }) => (
            <button key={id} type="button" onClick={() => onAction(id)} disabled={!ready}
              className="group flex min-w-0 items-center gap-3 rounded-lg px-2 py-2 text-left outline-none hover:bg-slate-100 focus-visible:ring-2 focus-visible:ring-blue-500 disabled:opacity-50">
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg bg-slate-100 text-slate-700 group-hover:bg-white">{workbenchIcon(icon)}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-xs font-semibold text-slate-900">{title}</span>
                <span className="mt-0.5 block truncate text-[11px] leading-relaxed text-slate-600">{summary}</span>
              </span>
              <span className="text-slate-500 opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100">{workbenchIcon('chevron_right', 'text-[16px]')}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
