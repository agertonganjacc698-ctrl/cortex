import { useEffect, useRef, useState, type FormEvent } from 'react';
import { generateImage, type AspectRatio, type ReferenceImage } from '../../lib/capabilities';
import { workbenchError } from '../../lib/workbench';
import { useChatStore } from '../../store/useChatStore';
import { useProfileStore } from '../../store/useProfileStore';
import { useUIStore } from '../../store/useUIStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import { SelectMenu } from '../layout/SelectMenu';

const aspects = (['1:1', '3:2', '2:3', '16:9', '9:16'] as const).map((ratio) => ({ value: ratio, label: ratio }));

export function ImageComposer({ draft, close }: { draft: string; close: () => void }) {
  const profile = useProfileStore((state) => state.currentProfileId);
  const [prompt, setPrompt] = useState(draft);
  const [ratio, setRatio] = useState<AspectRatio>('1:1');
  const [reference, setReference] = useState(false);
  const [file, setFile] = useState<ReferenceImage>();
  const [reading, setReading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const sourceSession = useChatStore((state) => state.sessions.find((item) => item.id === state.activeSessionId));
  const latest = sourceSession?.messages.flatMap((message) => message.artifacts || []).filter((item) => item.imageId).at(-1);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [profile]);

  function attach(input?: File) {
    if (!input) { setFile(undefined); return; }
    if (input.size > 8 * 1024 * 1024 || !['image/png', 'image/jpeg', 'image/webp'].includes(input.type)) {
      setError('请选择 8 MB 以内的 PNG、JPEG 或 WebP 图片。');
      setFile(undefined);
      return;
    }
    setError('');
    setReference(false);
    setReading(true);
    const reader = new FileReader();
    reader.onload = () => {
      setFile({ mimeType: input.type, data: String(reader.result).split(',')[1] });
      setReading(false);
    };
    reader.onerror = () => { setError('无法读取参考图。'); setReading(false); };
    reader.readAsDataURL(input);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!prompt.trim() || busy || reading || sourceSession?.planMode) return;
    const chat = useChatStore.getState();
    const sessionId = sourceSession?.id || chat.createNewChat();
    const project = useWorkspaceStore.getState().projects.find(({ id }) => id === sourceSession?.projectId);
    const scope = { profileId: profile, sessionId, workspacePath: project?.folderPath };
    const stamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const { image } = await generateImage(scope, {
        prompt: prompt.trim(), aspectRatio: ratio, referenceImageId: reference ? latest?.imageId : undefined,
        referenceImage: file,
      }, controller.signal);
      if (useProfileStore.getState().currentProfileId !== profile) return;
      useChatStore.getState().appendMessagesToSession(sessionId, [
        { id: crypto.randomUUID(), role: 'user', timestamp: stamp, content: prompt.trim() },
        { id: crypto.randomUUID(), role: 'assistant', timestamp: stamp, content: '', artifacts: [{
          name: `生成图片 · ${image.model}`, imageId: image.id,
          path: `cortex-image:${image.id}`, rootDir: project?.folderPath || '', type: 'image',
        }] },
      ]);
      close();
    } catch (reason) {
      const message = controller.signal.aborted ? '已停止生成图片。' : workbenchError(reason);
      setError(message);
    } finally {
      request.current = null;
      setBusy(false);
    }
  }

  return <form aria-label="生成图片" onSubmit={(event) => void submit(event)}
    className="space-y-3 rounded-xl border border-slate-200 bg-white px-3 py-3 text-slate-800 shadow-lg">
    <div className="flex items-center justify-between">
      <h3 className="text-sm font-semibold">生成图片</h3>
      <button type="button" onClick={close} disabled={busy} className="rounded-md px-2 py-1 text-xs hover:bg-slate-100 disabled:opacity-50" aria-label="关闭生图">关闭</button>
    </div>
    <label className="grid gap-1 text-xs font-medium">画面描述
      <textarea required value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={3} maxLength={4000}
        className="rounded-lg border border-slate-200 px-2.5 py-2 text-sm outline-blue-500" />
    </label>
    <div className="flex flex-wrap items-center gap-3">
      <SelectMenu value={ratio} ariaLabel="图片比例" onChange={(value) => setRatio(value as AspectRatio)} options={aspects} />
      {latest && !file && <label className="flex items-center gap-1.5 text-xs">
        <input type="checkbox" checked={reference} onChange={(event) => setReference(event.target.checked)} />编辑上一张
      </label>}
    </div>
    <label className="grid gap-1 text-xs font-medium">上传参考图（可选）
      <input type="file" accept="image/png,image/jpeg,image/webp" disabled={busy}
        onChange={(event) => attach(event.target.files?.[0])} className="max-w-full text-xs" />
    </label>
    {error && <p role="alert" className="text-xs text-rose-700">{error}</p>}
    {sourceSession?.planMode && <p className="text-xs text-slate-600">退出计划模式后可生成图片。</p>}
    <div className="flex items-center gap-3">
      {busy ? <><span role="status" className="text-xs text-slate-700">正在生成…</span><button type="button" onClick={() => request.current?.abort()} className="text-xs font-semibold text-blue-700">停止生成</button></>
        : <button disabled={!prompt.trim() || reading || sourceSession?.planMode}
          className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-45">生成</button>}
      <button type="button" className="text-xs text-blue-700 hover:underline" onClick={() => {
        useUIStore.getState().openProfileSettings(profile);
      }}>生图设置</button>
    </div>
  </form>;
}
