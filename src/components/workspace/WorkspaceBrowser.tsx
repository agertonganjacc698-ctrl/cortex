import { coreFetch } from '../../lib/coreAuth';
import { useEffect, useRef, useState } from 'react';
import { WORKBENCH_BASE, WORKBENCH_HEADERS, workbenchError, workbenchJson, workbenchQuery, type WorkbenchScope } from '../../lib/workbench';
import { addressFromInput } from '../../lib/workbenchSurface';
import { openExternalLink } from '../../lib/chatLinks';
import { workbenchIcon as icon } from './WorkbenchLauncher';

const endpoint = `${WORKBENCH_BASE}/api/workbench/browser`;
const buttonStyle = 'rounded-lg px-2 py-1 text-xs font-medium text-blue-700 hover:bg-blue-50 disabled:opacity-40';
interface Props extends WorkbenchScope {
  active?: boolean; browserTabId?: string; initialAddress?: string;
  onOpenAddress?: (url: string) => void;
}
interface BrowserStatus {
  running: boolean; url: string; action: string; width: number; height: number; manual?: boolean;
  canGoBack?: boolean; canGoForward?: boolean;
}

export function WorkspaceBrowser({ profileId, sessionId, projectId, workspacePath, active = true, browserTabId, initialAddress, onOpenAddress }: Props) {
  const [address, setAddress] = useState(initialAddress || '');
  const editingAddress = useRef(false);
  const [connectionError, setConnectionError] = useState('');
  const [browser, setBrowser] = useState<BrowserStatus>();
  const [preview, setPreview] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState('');
  const openedAddress = useRef('');
  const busyRef = useRef(false);
  const pendingInput = useRef(Promise.resolve());

  useEffect(() => {
    if (!active || !sessionId) return;
    const abort = new AbortController();
    const query = workbenchQuery({ profileId, sessionId, projectId, workspacePath });
    if (browserTabId) query.set('browserTabId', browserTabId);
    let timer: ReturnType<typeof setTimeout>;
    async function read() {
      try {
        const snapshot = await workbenchJson<BrowserStatus>(await coreFetch(`${endpoint}?${query}`, {
          headers: WORKBENCH_HEADERS, signal: abort.signal,
        }), '无法读取浏览器状态');
        if (abort.signal.aborted) return;
        setBrowser(snapshot);
        setConnectionError('');
        if (snapshot.running && !editingAddress.current) setAddress(snapshot.url);
        if (snapshot.running) {
          const response = await coreFetch(`${endpoint}/frame?${query}`, {
            headers: WORKBENCH_HEADERS, signal: abort.signal, cache: 'no-store',
          });
          if (response.ok) {
            const frame = await response.blob();
            if (!abort.signal.aborted) setPreview(URL.createObjectURL(frame));
          }
        } else {
          setPreview('');
        }
      } catch (reason) {
        if (!abort.signal.aborted) setConnectionError(workbenchError(reason));
      }
      if (!abort.signal.aborted) timer = setTimeout(read, 600);
    }
    void read();
    return () => { abort.abort(); clearTimeout(timer); };
  }, [profileId, sessionId, projectId, workspacePath, active, browserTabId]);

  useEffect(() => {
    if (!preview) return;
    return () => URL.revokeObjectURL(preview);
  }, [preview]);

  async function dispatch(action: string, args: Record<string, unknown> = {}) {
    if (!sessionId || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await workbenchJson<BrowserStatus & { screenshot?: string }>(await coreFetch(endpoint, {
        method: 'POST', headers: { ...WORKBENCH_HEADERS, 'Content-Type': 'application/json' },
        body: JSON.stringify({ profile: profileId, sessionId, projectId, workspacePath, browserTabId, action, ...args }),
      }), '浏览器操作失败');
      setBrowser(result);
      if (result.screenshot) setNotice('截图已存到产物');
      if (!result.running) setPreview('');
    } catch (reason) {
      setError(workbenchError(reason));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  useEffect(() => {
    if (!active || !browser || busy || !initialAddress || openedAddress.current === initialAddress) return;
    const first = !openedAddress.current;
    openedAddress.current = initialAddress;
    if (first && browser.running) return;
    setAddress(initialAddress);
    void dispatch('navigate', { url: initialAddress });
  }, [active, browser?.running, Boolean(browser), busy, initialAddress]);

  const manual = Boolean(browserTabId || browser?.manual);
  function input(action: 'type' | 'key', args: Record<string, string>) {
    pendingInput.current = pendingInput.current.then(() => dispatch(action, args));
  }
  function navigation(action: string, label: string, glyph: string, disabled: boolean) {
    return <button type="button" aria-label={label} title={label} className={buttonStyle + ' shrink-0 px-1'}
      disabled={disabled || busy} onClick={() => void dispatch(action)}>{icon(glyph, 'text-[16px]')}</button>;
  }

  return (
    <section className="flex h-full min-h-0 flex-col" aria-label="浏览器工作区">
      <form className="flex items-center gap-1 border-b border-slate-200 bg-white px-2 py-2" onSubmit={(event) => {
        event.preventDefault();
        const url = addressFromInput(address);
        if (url) {
          const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
          if (local === Boolean(browserTabId) && onOpenAddress) onOpenAddress(url);
          else void dispatch('navigate', { url });
        } else if (address.trim()) setError('请输入有效的 HTTP 或 HTTPS 网址。');
      }}>
        {navigation('back', '后退', 'arrow_back', !browser?.canGoBack)}
        {navigation('forward', '前进', 'arrow_forward', !browser?.canGoForward)}
        {navigation('reload', '重新加载', 'refresh', !browser?.running)}
        <input aria-label="网页地址" inputMode="url" value={address}
          onChange={(event) => setAddress(event.target.value)}
          onFocus={() => { editingAddress.current = true; }} onBlur={() => { editingAddress.current = false; }}
          placeholder="输入网址"
          className="min-w-0 flex-1 rounded-lg border border-slate-200 bg-white px-2 py-1.5 text-xs outline-none focus:border-blue-400" />
        <button type="submit" className={buttonStyle} disabled={busy || !address || !sessionId}>打开</button>
      </form>
      {browser?.running ? (
        <>
          <div className="border-b border-slate-200/70 px-2 py-2">
            <p className="truncate text-[11px] text-slate-600" title={browser.url}>{browser.url}</p>
            <div className="mt-1 flex flex-wrap items-center gap-1">
              <span className="mr-auto text-[11px] text-slate-600" role="status">{manual ? '手动控制' : browser.action || '已连接'}</span>
              {!browserTabId && <button type="button" className={buttonStyle} disabled={busy}
                onClick={() => void dispatch('control', { manual: !browser.manual })}>{browser.manual ? '交还控制' : '接管'}</button>}
              {manual && <button type="button" className={buttonStyle} aria-expanded={typing} onClick={() => setTyping(!typing)}>输入文字</button>}
              <button type="button" className={buttonStyle} disabled={busy || !preview} onClick={() => void dispatch('snapshot')}>保存截图</button>
              <button
                type="button"
                className={buttonStyle}
                title="在系统浏览器中打开经过校验的网址"
                onClick={() => {
                  const target = addressFromInput(browser.url || address);
                  if (!target) {
                    setError('请输入有效的 HTTP 或 HTTPS 网址。');
                    return;
                  }
                  if (!openExternalLink(target)) {
                    setError('无法在系统浏览器打开此地址（可能被安全策略或窗口权限阻止）。');
                  }
                }}
              >
                外部打开
              </button>
              <button type="button" className={buttonStyle} disabled={busy} onClick={() => void dispatch('stop')}>停止</button>
            </div>
            {manual && typing && <form className="mt-2 flex gap-1" onSubmit={(event) => {
              event.preventDefault();
              if (!typed || busy) return;
              void dispatch('type', { text: typed });
              setTyped('');
            }}>
              <input aria-label="发送到网页的文字" value={typed} onChange={(event) => setTyped(event.target.value)} maxLength={2000}
                className="min-w-0 flex-1 rounded-lg border border-slate-300 px-2 py-1.5 text-xs focus:outline-blue-500" />
              <button type="submit" className={buttonStyle} disabled={!typed || busy}>输入</button>
            </form>}
          </div>
          <div className="min-h-0 flex-1 overflow-auto bg-slate-100">
            {preview ? (
              <img src={preview} alt={browserTabId ? '当前网页画面' : '当前开发页面画面'} draggable={false}
                tabIndex={manual ? 0 : -1}
                className={`block w-full bg-white ${manual ? 'cursor-crosshair focus-visible:outline-blue-500' : ''}`}
                onClick={(event) => {
                  if (!manual) return;
                  event.currentTarget.focus();
                  const area = event.currentTarget.getBoundingClientRect();
                  void dispatch('click', {
                    x: Math.floor((event.clientX - area.left) / area.width * browser.width),
                    y: Math.floor((event.clientY - area.top) / area.height * browser.height),
                  });
                }}
                onKeyDown={(event) => {
                  if (!manual || event.metaKey || event.ctrlKey || event.altKey || event.nativeEvent.isComposing) return;
                  if (['Enter', 'Escape', 'Tab', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
                    if (event.key === 'Tab') return; // Keep keyboard focus able to leave the preview.
                    event.preventDefault();
                    input('key', { key: event.key });
                  } else if (event.key.length === 1) {
                    event.preventDefault();
                    input('type', { text: event.key });
                  }
                }}
                onWheel={(event) => { if (manual) void dispatch('scroll', { deltaY: event.deltaY }); }} />
            ) : <p className="p-3 text-xs text-slate-500">正在等候页面画面…</p>}
          </div>
        </>
      ) : <p className="p-4 text-xs leading-relaxed text-slate-600">{browserTabId ? '打开网页后可在这里浏览。' : '打开本地开发网页后，这里会同步显示 Agent 的操作。'}</p>}
      {notice && <p className="border-t border-slate-200 px-3 py-2 text-xs text-blue-700" role="status">{notice}</p>}
      {(error || connectionError) && <p className="border-t border-slate-200 px-3 py-2 text-xs text-rose-700" role="status">{error || connectionError}</p>}
    </section>
  );
}

export function BrowserCaptures({ profileId, sessionId, projectId, workspacePath, active = true }: Props) {
  const [captures, setCaptures] = useState<string[]>([]);
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!active || !sessionId) return;
    const signal = new AbortController();
    const query = workbenchQuery({ profileId, sessionId, projectId, workspacePath });
    let retry: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const result = await workbenchJson<{ screenshots: string[] }>(
          await coreFetch(`${endpoint}/screenshots?${query}`, {
            headers: WORKBENCH_HEADERS, signal: signal.signal, cache: 'no-store',
          }), '无法读取浏览器截图',
        );
        if (signal.signal.aborted) return;
        setCaptures(result.screenshots);
        setError('');
      } catch (reason) {
        if (!signal.signal.aborted) setError(workbenchError(reason));
      }
      if (!signal.signal.aborted) retry = setTimeout(load, 3000);
    };
    void load();
    return () => { signal.abort(); clearTimeout(retry); };
  }, [profileId, sessionId, projectId, workspacePath, active]);
  useEffect(() => () => { if (selected) URL.revokeObjectURL(selected); }, [selected]);

  async function open(id: string) {
    const query = workbenchQuery({ profileId, sessionId, projectId, workspacePath });
    setError('');
    query.set('id', id);
    try {
      const response = await coreFetch(`${endpoint}/screenshot?${query}`, { headers: WORKBENCH_HEADERS });
      if (!response.ok) throw new Error('截图不可用');
      setSelected(URL.createObjectURL(await response.blob()));
    } catch (reason) { setError(workbenchError(reason)); }
  }
  if (!captures.length && !error) return null;
  return (
    <section className="space-y-2 border-b border-slate-200 pb-3" aria-label="浏览器截图">
      <h2 className="text-xs font-semibold text-slate-600">浏览器截图</h2>
      {captures.map((id, index) => <button type="button" className={buttonStyle} key={id}
        onClick={() => void open(id)}>截图 {index + 1}</button>)}
      {selected && <img className="w-full rounded-lg border border-slate-200" alt="保存的浏览器截图" src={selected} />}
      {error && <p className="text-xs text-rose-700" role="alert">{error}</p>}
    </section>
  );
}
