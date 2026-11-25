import { coreFetch } from '../../lib/coreAuth';
import { useEffect, useRef, useState } from 'react';
import { useSettingsStore } from '../../store/useSettingsStore';
import type { Message } from '../../types';
import { MarkdownContent } from '../chat/ChatContainer';
import {
  createWorkspacePage, readWorkspacePage, readSideChat, saveWorkspacePage, sendSideChat, type SideMessage, type WorkspacePage,
} from '../../lib/workbenchSurface';
import {
  WORKBENCH_BASE, reconcileWorkbenchReload, resolveWorkbenchConflict, workbenchError, workbenchJson,
  workbenchResponseCurrent, workbenchSaveBlocked, workbenchStatus, workbenchViewKey,
  type WorkbenchPageConflict, type WorkbenchScope,
} from '../../lib/workbench';
import { workbenchIcon } from './WorkbenchLauncher';

const button = 'rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-100 focus-visible:outline-blue-500 disabled:opacity-45';
const primary = 'rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700 focus-visible:outline-blue-500 disabled:opacity-45';
const field = 'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus-visible:outline-blue-500';

export interface FileViewSpec { type: 'file' | 'diff'; path: string; label: string }
interface FileData { type?: 'image' | 'text' | 'binary'; dataUrl?: string; content?: string; diff?: string; truncated?: boolean }
interface SecurityFinding {
  id: string;
  ruleId: string;
  file: string;
  line: number;
  severity: 'HIGH' | 'MEDIUM' | 'LOW';
  confidence: number;
  category: string;
  title: string;
  snippet: string;
  recommendation: string;
}
interface SecurityReviewReport {
  reviewedAt: string;
  readOnly: boolean;
  scannedFiles: number;
  scannedAddedLines: number;
  summary: { high: number; medium: number; total: number; riskLevel: 'clean' | 'medium' | 'high' };
  findings: SecurityFinding[];
}

export function WorkbenchFileView({ file, root, refresh, onAsk, onOpen }: {
  file: FileViewSpec; root: string; refresh: number;
  onAsk: (excerpt: string) => void; onOpen: () => void;
}) {
  const [view, setView] = useState<FileData>();
  const [error, setError] = useState('');
  const [markdown, setMarkdown] = useState(true);
  const [reviewing, setReviewing] = useState(false);
  const [reviewReport, setReviewReport] = useState<SecurityReviewReport | null>(null);
  const [reviewError, setReviewError] = useState('');
  const content = file.type === 'diff' ? view?.diff : view?.content;
  const formatted = file.type === 'file' && /\.(md|mdx|markdown)$/i.test(file.path);
  useEffect(() => {
    const controller = new AbortController();
    setView(undefined);
    setError('');
    setReviewReport(null);
    setReviewError('');
    setReviewing(false);
    const route = file.type === 'file' ? '/api/file' : '/api/git/diff';
    const params = new URLSearchParams({ path: file.path, workspace: root });
    coreFetch(`${WORKBENCH_BASE}${route}?${params}`, { signal: controller.signal, cache: 'no-store' })
      .then((response) => workbenchJson<FileData>(response, '无法读取文件'))
      .then((data) => { if (!controller.signal.aborted) setView(data); })
      .catch((reason) => { if (!controller.signal.aborted) setError(workbenchError(reason)); });
    return () => controller.abort();
  }, [file.path, file.type, root, refresh]);

  async function runSecurityReview() {
    if (reviewing || file.type !== 'diff' || !content) return;
    setReviewing(true);
    setReviewError('');
    try {
      const response = await coreFetch(`${WORKBENCH_BASE}/api/workbench/security-review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: file.path, workspace: root, diff: content }),
      });
      const report = await workbenchJson<SecurityReviewReport>(response, '安全审查失败');
      setReviewReport(report);
    } catch (reason) {
      setReviewError(workbenchError(reason));
    } finally {
      setReviewing(false);
    }
  }

  return (
    <section aria-label={file.type === 'diff' ? '文件差异' : '文件预览'} className="flex h-full min-h-0 flex-col select-text">
      <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-slate-200 bg-white px-3 py-2">
        <span className="min-w-0 flex-1 truncate text-xs text-slate-600" title={file.path}>{file.path}</span>
        {formatted && <button type="button" className={button} aria-pressed={markdown} onClick={() => setMarkdown(!markdown)}>{markdown ? '显示源码' : '渲染预览'}</button>}
        {file.type === 'diff' && content && (
          <button
            type="button"
            className="rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-slate-700 focus-visible:outline-blue-500 disabled:opacity-45"
            disabled={reviewing}
            onClick={() => void runSecurityReview()}
          >
            {reviewing ? '审查中…' : '安全审查'}
          </button>
        )}
        {content && <button type="button" className={button} onMouseDown={(event) => event.preventDefault()}
          onClick={() => onAsk(`${file.path}\n${(window.getSelection()?.toString() || content).slice(0, 8000)}`)}>问侧聊</button>}
        <button type="button" className={button} onClick={onOpen}>在 Finder 中显示</button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto p-4">
        {file.type === 'diff' && reviewError && (
          <div role="alert" className="mb-3 rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-700">
            {reviewError}
          </div>
        )}
        {file.type === 'diff' && reviewReport && (
          <div
            aria-label="安全审查结果"
            className={`mb-3 rounded-lg border p-3 text-xs ${
              reviewReport.summary.riskLevel === 'high'
                ? 'border-rose-200 bg-rose-50/70'
                : reviewReport.summary.riskLevel === 'medium'
                  ? 'border-amber-200 bg-amber-50/70'
                  : 'border-emerald-200 bg-emerald-50/70'
            }`}
          >
            <div className="flex items-center justify-between gap-2">
              <div className="font-semibold text-slate-900">
                {reviewReport.summary.total === 0
                  ? `只读安全审查通过：已扫描 ${reviewReport.scannedAddedLines} 行新增变更，未发现高置信度风险`
                  : `只读安全审查发现 ${reviewReport.summary.total} 项风险（高危 ${reviewReport.summary.high} · 中危 ${reviewReport.summary.medium}）`}
              </div>
              <button
                type="button"
                className="rounded px-1.5 py-0.5 text-[11px] font-medium text-slate-500 hover:bg-white/80 hover:text-slate-800"
                onClick={() => setReviewReport(null)}
              >
                收起
              </button>
            </div>
            {reviewReport.findings.length > 0 && (
              <ul className="mt-2 space-y-2">
                {reviewReport.findings.map((finding) => (
                  <li key={finding.id} className="rounded-md border border-slate-200/80 bg-white p-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          finding.severity === 'HIGH'
                            ? 'bg-rose-100 text-rose-700'
                            : 'bg-amber-100 text-amber-800'
                        }`}
                      >
                        {finding.severity}
                      </span>
                      <span className="font-mono text-[11px] text-slate-600">
                        {finding.file}:{finding.line}
                      </span>
                      <span className="font-semibold text-slate-900">{finding.title}</span>
                    </div>
                    {finding.snippet && (
                      <pre className="mt-1.5 overflow-x-auto rounded bg-slate-900 px-2 py-1 text-[11px] text-slate-100">
                        {finding.snippet}
                      </pre>
                    )}
                    <p className="mt-1.5 text-[11px] leading-relaxed text-slate-600">
                      建议：{finding.recommendation}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {error && <p role="alert" className="text-sm text-rose-700">{error}</p>}
        {!view && !error && <p role="status" className="text-xs text-slate-600">正在读取文件…</p>}
        {view?.type === 'image' && <img src={view.dataUrl} alt={file.label} className="max-h-full max-w-full rounded-lg object-contain" />}
        {view?.type === 'binary' && <p className="text-sm text-slate-700">可在 Finder 中打开这个文件。</p>}
        {view && (view.type === 'text' || file.type === 'diff') && (formatted && markdown
          ? <MarkdownContent content={content || ''} isStreaming={false} />
          : <pre className="whitespace-pre-wrap break-words rounded-lg bg-white px-3 py-2 text-xs leading-relaxed text-slate-800">{content || (file.type === 'diff' ? '没有可显示的差异' : '')}</pre>)}
        {view?.truncated && <p className="mt-2 text-xs text-slate-600">文件较大，当前显示部分内容。</p>}
      </div>
    </section>
  );
}

const drafts = new Map<string, string>();
const draftRevisions = new Map<string, string>();
function updateDraft(key: string, value: string, revision?: string) {
  if (drafts.size >= 80 && !drafts.has(key)) {
    const oldest = drafts.keys().next().value!;
    drafts.delete(oldest);
    draftRevisions.delete(oldest);
  }
  drafts.set(key, value);
  if (revision === undefined) draftRevisions.delete(key);
  else draftRevisions.set(key, revision);
}
function clearDraft(key: string) {
  drafts.delete(key);
  draftRevisions.delete(key);
}

export function WorkbenchPageEditor({ scope, file, onCreated }: {
  scope: WorkbenchScope; file?: string; onCreated: (page: WorkspacePage) => void;
}) {
  const { profileId, sessionId, projectId, workspacePath } = scope;
  const [page, setPage] = useState<WorkspacePage>();
  const [title, setTitle] = useState('');
  const [text, setText] = useState('');
  const [preview, setPreview] = useState(false);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const [conflict, setConflict] = useState<WorkbenchPageConflict>();
  const draftKey = JSON.stringify([profileId, sessionId, workspacePath, file]);
  const viewKey = workbenchViewKey(scope, file);
  // Async work captures viewKey; responses only apply while that exact page is shown.
  const viewKeyRef = useRef(viewKey);
  viewKeyRef.current = viewKey;
  const pageRef = useRef(page);
  pageRef.current = page;
  const pageKeyRef = useRef('');
  useEffect(() => {
    pageKeyRef.current = '';
    setPage(undefined);
    setText('');
    setPending(false);
    setConflict(undefined);
    setError('');
    setMessage('');
  }, [viewKey]);
  useEffect(() => {
    if (!file) return;
    const controller = new AbortController();
    const requestKey = viewKey;
    readWorkspacePage({ profileId, sessionId, projectId, workspacePath }, file, controller.signal)
      .then((next) => {
        if (controller.signal.aborted || !workbenchResponseCurrent(requestKey, viewKeyRef.current)) return;
        const current = pageKeyRef.current === requestKey ? pageRef.current : undefined;
        const result = reconcileWorkbenchReload({
          current, next, draft: drafts.get(draftKey), draftRevision: draftRevisions.get(draftKey),
        });
        pageKeyRef.current = requestKey;
        setPage(result.page);
        setText(result.text);
        setConflict(result.conflict);
        setError('');
      })
      .catch((reason) => {
        if (!controller.signal.aborted && workbenchResponseCurrent(requestKey, viewKeyRef.current)) {
          setError(workbenchError(reason));
        }
      });
    return () => controller.abort();
  }, [profileId, sessionId, projectId, workspacePath, file, revision, draftKey, viewKey]);

  async function create() {
    if (!title.trim() || pending) return;
    setPending(true);
    setError('');
    try { onCreated(await createWorkspacePage(scope, title.trim())); }
    catch (reason) { setError(workbenchError(reason)); }
    finally { setPending(false); }
  }
  async function save() {
    if (!page || workbenchSaveBlocked({ page, text, pending, conflict })) return;
    const requestKey = viewKey;
    setPending(true);
    setError('');
    setMessage('');
    try {
      const saved = await saveWorkspacePage(scope, page, text);
      if (!workbenchResponseCurrent(requestKey, viewKeyRef.current)) return;
      pageKeyRef.current = requestKey;
      setPage(saved);
      clearDraft(draftKey);
      setMessage('已保存到项目');
    } catch (reason) {
      if (!workbenchResponseCurrent(requestKey, viewKeyRef.current)) return;
      setError(workbenchStatus(reason) === 409
        ? `${workbenchError(reason)}。你的草稿仍保留在编辑器中，请重新读取文件后选择处理方式。`
        : workbenchError(reason));
    } finally {
      if (workbenchResponseCurrent(requestKey, viewKeyRef.current)) setPending(false);
    }
  }
  function keepDraft() {
    if (!conflict) return;
    const resolution = resolveWorkbenchConflict(conflict, 'draft');
    updateDraft(draftKey, resolution.text, resolution.page.revision);
    setPage(resolution.page);
    setText(resolution.text);
    setConflict(undefined);
    setMessage('已保留你的草稿，保存将基于最新版本');
    setError('');
  }
  function acceptLatest() {
    if (!conflict) return;
    const resolution = resolveWorkbenchConflict(conflict, 'latest');
    clearDraft(draftKey);
    setPage(resolution.page);
    setText(resolution.text);
    setConflict(undefined);
    setMessage('已载入最新内容');
    setError('');
  }

  return (
    <section aria-label="工作台页面" className="flex h-full min-h-0 flex-col">
      {!file ? (
        <form className="mx-auto w-full max-w-lg space-y-4 p-5" onSubmit={(event) => { event.preventDefault(); void create(); }}>
          <h2 className="text-base font-semibold text-slate-900">新建页面</h2>
          <label className="block space-y-1.5 text-xs font-semibold text-slate-700">
            <span>页面标题</span><input autoFocus value={title} required maxLength={80} onChange={(event) => setTitle(event.target.value)} className={field} />
          </label>
          <button type="submit" className={primary} disabled={pending || !title.trim()}>{pending ? '正在创建…' : '创建 Markdown 页面'}</button>
          {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
        </form>
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-1 border-b border-slate-200 bg-white px-3 py-2">
            <span className="min-w-0 flex-1 truncate text-xs text-slate-600" title={file}>{page?.title || file}</span>
            <button type="button" className={button} aria-pressed={preview} onClick={() => setPreview(!preview)}>{preview ? '编辑' : '预览'}</button>
            <button type="button" className={primary} disabled={workbenchSaveBlocked({ page, text, pending, conflict })}
              onClick={() => void save()}>{conflict ? '请先处理冲突' : pending ? '保存中…' : '保存'}</button>
          </div>
          {error && <div role="alert" className="flex flex-wrap items-center gap-2 p-3 text-xs text-rose-700">
            <span>{error}</span>
            <button type="button" className={button} onClick={() => setRevision((next) => next + 1)}>重新读取文件</button>
          </div>}
          {conflict && <div role="alert" className="space-y-2 border-b border-amber-200 bg-amber-50 p-3 text-xs text-amber-950">
            <p className="font-semibold">文件已在其他窗口更新，保存已暂停</p>
            <p className="leading-relaxed">你的草稿仍保留在下方编辑器中，最新磁盘内容见此处。「使用最新内容」会丢弃草稿；「保留我的草稿」会在下次保存时以最新版本号覆盖磁盘内容。</p>
            <div className="flex flex-wrap items-center gap-1">
              <button type="button" className={primary} onClick={acceptLatest}>使用最新内容</button>
              <button type="button" className={button} onClick={keepDraft} title="保存时将使用最新版本号">保留我的草稿</button>
            </div>
            <div className="overflow-hidden rounded-lg border border-amber-200 bg-white">
              <p className="border-b border-amber-100 px-2 py-1 font-semibold text-slate-700">最新文件内容</p>
              <pre aria-label="最新文件内容" className="max-h-48 overflow-auto whitespace-pre-wrap break-words px-2 py-1.5 font-mono text-[11px] leading-relaxed text-slate-800">{conflict.page.content}</pre>
            </div>
          </div>}
          {!page && !error && <p role="status" className="p-4 text-xs text-slate-600">正在读取页面…</p>}
          {message && <p role="status" className="px-3 py-1.5 text-xs text-slate-700">{message}</p>}
          {page && (preview ? <div className="flex-1 overflow-auto p-4"><MarkdownContent content={text} isStreaming={false} /></div>
            : <textarea aria-label="页面内容" value={text} readOnly={pending || Boolean(conflict)} spellCheck={false}
                onChange={(event) => {
                  setText(event.target.value);
                  updateDraft(draftKey, event.target.value, page.revision);
                  setMessage('');
                }}
                onKeyDown={(event) => { if ((event.metaKey || event.ctrlKey) && event.key === 's') { event.preventDefault(); void save(); } }}
                className="min-h-[190px] w-full flex-1 resize-none border-0 bg-white p-4 font-mono text-xs leading-relaxed text-slate-900 outline-blue-500" />)}
        </>
      )}
    </section>
  );
}

export function WorkbenchSideChat({ scope, id, mainMessages, excerpt, initialDraft }: {
  scope: WorkbenchScope; id: string; mainMessages: Message[]; excerpt?: string; initialDraft?: string;
}) {
  const { profileId, sessionId, projectId, workspacePath } = scope;
  const model = useSettingsStore((state) =>
    state.models.find((item) => item.isDefault && item.isConfigured && item.enabled) ||
    state.models.find((item) => item.isConfigured && item.enabled));
  const [draft, setDraft] = useState(initialDraft || '');
  const [messages, setMessages] = useState<SideMessage[]>([]);
  const [loading, setLoading] = useState(true);
  const [live, setLive] = useState<{ prompt: string; text: string }>();
  const [error, setError] = useState('');
  const request = useRef<AbortController | null>(null);
  const lastMessage = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const controller = new AbortController();
    readSideChat({ profileId, sessionId, projectId, workspacePath }, id, controller.signal)
      .then((result) => { if (!controller.signal.aborted) setMessages(result.messages); })
      .catch((reason) => { if (!controller.signal.aborted) setError(workbenchError(reason)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => { controller.abort(); request.current?.abort(); };
  }, [profileId, sessionId, projectId, workspacePath, id]);
  useEffect(() => { lastMessage.current?.scrollIntoView({ block: 'nearest' }); }, [live?.text, messages.length]);

  async function send() {
    const prompt = draft.trim();
    if (!prompt || request.current || loading) return;
    const controller = new AbortController();
    request.current = controller;
    const conversation = mainMessages.slice(-10).map(({ role, content }) => `${role}: ${content.slice(0, 2200)}`).join('\n');
    const context = [conversation.slice(-8000), excerpt && `所选内容：\n${excerpt.slice(0, 8000)}`].filter(Boolean).join('\n\n');
    setDraft('');
    setError('');
    setLive({ prompt, text: '' });
    try {
      const next = await sendSideChat(scope, id, { prompt, context, model: model?.id }, controller.signal,
        (text) => setLive((value) => value && { ...value, text: value.text + text }));
      setMessages(next);
    } catch (reason) {
      if (!controller.signal.aborted) {
        setError(workbenchError(reason));
        setDraft(prompt);
      }
    } finally {
      request.current = null;
      setLive(undefined);
    }
  }
  function render(text: string, role: SideMessage['role'], id: string, streaming = false) {
    const userStyle = 'ml-auto w-fit max-w-[90%] rounded-xl bg-blue-50 px-3 py-2 text-sm text-blue-950';
    return <div key={id} className={role === 'user' ? userStyle : 'text-sm text-slate-800'}>
      {role === 'user' ? <p className="whitespace-pre-wrap break-words">{text}</p> : <MarkdownContent content={text} isStreaming={streaming} />}
    </div>;
  }
  return (
    <section aria-label="侧边聊天" className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1 space-y-4 overflow-auto px-4 py-4 select-text">
        {!messages.length && !live && <div className="space-y-2 py-4">
          <h2 className="text-sm font-semibold text-slate-900">侧边聊天</h2>
          <p className="text-xs leading-relaxed text-slate-600">带着主对话的近况另开讨论。</p>
          {excerpt && <blockquote className="max-h-28 overflow-auto whitespace-pre-wrap rounded-lg bg-white p-3 text-xs text-slate-700">{excerpt}</blockquote>}
        </div>}
        {messages.map(({ id: key, text, role }) => render(text, role, key))}
        {live && <>
          {render(live.prompt, 'user', 'current-question')}
          {live.text ? render(live.text, 'assistant', 'current-answer', true)
            : <p role="status" className="text-xs text-slate-600">正在回复…</p>}
        </>}
        <div ref={lastMessage} />
      </div>
      <form className="space-y-2 border-t border-slate-200 bg-white/95 p-3" onSubmit={(event) => { event.preventDefault(); void send(); }}>
        {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
        <textarea aria-label="侧聊消息" rows={2} value={draft} maxLength={8000} placeholder="问一个相关问题…"
          className={field} onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key !== 'Enter' || event.shiftKey) return;
            event.preventDefault();
            void send();
          }} />
        <div className="flex justify-end">
          {live ? <button type="button" className={button} onClick={() => request.current?.abort()}>停止回复</button>
            : <button type="submit" className={primary} disabled={loading || !draft.trim()}>{workbenchIcon('arrow_upward', 'text-[14px]')} 发送</button>}
        </div>
      </form>
    </section>
  );
}
