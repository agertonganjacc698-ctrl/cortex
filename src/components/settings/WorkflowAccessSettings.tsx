import { useEffect, useMemo, useRef, useState } from 'react';
import type { ProfileInfo } from '../../lib/profiles';
import {
  readWorkflowAccess,
  saveWorkflowAccess,
  WORKFLOW_ACCESS_LIMIT,
} from '../../lib/workflow-access';

const retry = 'rounded-lg border border-slate-200 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50';
const title = 'text-sm font-semibold text-slate-900';
const hint = 'text-xs leading-relaxed text-slate-600';
const primary = 'rounded-lg bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50';
const secondary = 'rounded-lg border border-slate-200 bg-white px-3 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-50';

interface WorkflowAccessSettingsProps {
  profileId: string;
  profiles: ProfileInfo[];
}

function readError(error: unknown) {
  return error instanceof Error ? error.message : '无法读取或保存阶段协作授权，请重试。';
}

function sameIds(left: string[], right: string[]) {
  return left.length === right.length && left.every((id) => right.includes(id));
}

/**
 * User-only inbound grant for staged-workflow Profiles. It edits exactly one
 * receiver Profile (the selected `profileId`) and stores Profile identifiers
 * only. Loading is scoped to the id captured for the request; aborting and
 * ignoring stale responses keeps a Profile switch from applying another
 * Profile's grants to the panel.
 */
export function WorkflowAccessSettings({ profileId, profiles }: WorkflowAccessSettingsProps) {
  const [saved, setSaved] = useState<string[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState('');
  const activeProfile = useRef(profileId);
  const mounted = useRef(true);
  activeProfile.current = profileId;

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setFeedback('');
    setSaved([]);
    setSelected([]);
    readWorkflowAccess(profileId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted || activeProfile.current !== profileId) return;
        setSaved(data.inboundProfileIds);
        setSelected(data.inboundProfileIds);
      })
      .catch((reason) => {
        if (!controller.signal.aborted && activeProfile.current === profileId) {
          setError(readError(reason));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted && activeProfile.current === profileId) setLoading(false);
      });
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [profileId, reload]);

  const candidates = useMemo(
    () => profiles.filter((profile) => profile.id !== profileId),
    [profiles, profileId]
  );
  // An id saved earlier but absent from the current list stays visible so it
  // can be revoked explicitly; nothing is ever applied implicitly.
  const extra = selected.filter((id) => !candidates.some((profile) => profile.id === id));
  const dirty = !sameIds(selected, saved);
  const atLimit = selected.length > WORKFLOW_ACCESS_LIMIT;

  function toggle(id: string) {
    setFeedback('');
    setSelected((current) => (
      current.includes(id) ? current.filter((entry) => entry !== id) : [...current, id]
    ));
  }

  async function persist(next: string[]) {
    if (busy || loading) return;
    const target = profileId;
    setBusy(true);
    setFeedback('');
    setError('');
    try {
      const data = await saveWorkflowAccess(target, next);
      if (!mounted.current || activeProfile.current !== target) return;
      setSaved(data.inboundProfileIds);
      setSelected(data.inboundProfileIds);
      setFeedback(
        data.inboundProfileIds.length
          ? '入站授权已保存。'
          : '已撤销全部入站授权。'
      );
    } catch (reason) {
      if (!mounted.current || activeProfile.current !== target) return;
      setError(readError(reason));
    } finally {
      if (mounted.current && activeProfile.current === target) setBusy(false);
    }
  }

  return <section className="space-y-3 border-t border-slate-200 pt-4">
    <div className="space-y-1">
      <h4 className={title}>阶段协作入站授权</h4>
      <p className={hint}>
        选择哪些本地 Profile 可以把阶段协作任务交给此 Profile 执行（作为 Worker 或 Reviewer）。
        未勾选的一律拒绝，其他 Profile 不能代为保存；此 Profile 自身始终可用。这里只保存 Profile 标识，不保存任何密钥。
      </p>
    </div>

    {loading && <p className="text-xs text-slate-600" role="status">正在读取入站授权…</p>}

    {!loading && (
      <fieldset className="space-y-2" disabled={busy}>
        <legend className="text-xs font-medium text-slate-700">允许以下 Profile 交给此 Profile</legend>
        {candidates.length === 0 && extra.length === 0 && (
          <p className={hint}>暂无其他本地 Profile 可选择。</p>
        )}
        <ul className="space-y-1.5">
          {candidates.map((profile) => {
            const checked = selected.includes(profile.id);
            return <li key={profile.id}>
              <label className="flex items-start gap-2 rounded-lg border border-slate-200/80 bg-white/60 px-3 py-2 text-sm text-slate-800">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={checked}
                  aria-label={`允许 ${profile.id} 将阶段协作任务交给此 Profile`}
                  onChange={() => toggle(profile.id)}
                />
                <span className="min-w-0">
                  <span className="font-medium break-all">{profile.id}</span>
                  {profile.isDefault && <span className="ml-1 text-xs text-slate-500">（默认）</span>}
                  {profile.description && (
                    <span className="ml-1 break-words text-xs text-slate-500">· {profile.description}</span>
                  )}
                </span>
              </label>
            </li>;
          })}
          {extra.map((id) => (
            <li key={id}>
              <label className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50/60 px-3 py-2 text-sm text-amber-900">
                <input
                  type="checkbox"
                  className="mt-0.5"
                  checked={selected.includes(id)}
                  aria-label={`允许 ${id} 将阶段协作任务交给此 Profile`}
                  onChange={() => toggle(id)}
                />
                <span className="min-w-0">
                  <span className="font-medium break-all">{id}</span>
                  <span className="ml-1 text-xs">· 当前列表中不可用，可取消授权</span>
                </span>
              </label>
            </li>
          ))}
        </ul>
        {atLimit && (
          <p role="alert" className="text-xs text-red-700">最多授权 {WORKFLOW_ACCESS_LIMIT} 个 Profile。</p>
        )}
      </fieldset>
    )}

    <div className="flex flex-wrap items-center gap-2">
      <button type="button" className={primary} disabled={loading || busy || !dirty || atLimit}
        onClick={() => void persist(selected)}>
        {busy ? '正在保存…' : '保存入站授权'}
      </button>
      {saved.length > 0 && (
        <button type="button" className={secondary} disabled={loading || busy}
          onClick={() => void persist([])}>
          撤销全部入站授权
        </button>
      )}
      {dirty && !busy && <span className="text-xs text-slate-500">有未保存的更改</span>}
    </div>

    {feedback && <p role="status" className={hint}>{feedback}</p>}
    {error && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-xs text-rose-700">{error}</p>
      <button type="button" className={retry}
        onClick={() => setReload((value) => value + 1)}>重新读取</button>
    </div>}
  </section>;
}
