import { coreFetch } from '../../lib/coreAuth';
import React, { useCallback, useEffect, useState } from 'react';
import { withProfileParam } from '../../lib/profiles';

interface SkillDraftItem {
  id: string;
  name: string;
  description: string;
  tags?: string[];
  sourceSummary?: string;
  preview: string;
  createdAt: string;
}

interface SkillArchiveItem {
  id: string;
  skillName: string;
  reason: string;
  bytes: number;
  archivedAt: string;
}

interface MemoryBackupItem {
  id: string;
  target: 'memory' | 'user';
  reason: string;
  entryCount: number;
  bytes: number;
  createdAt: string;
}

interface AutoDreamState {
  lastRunAt: string | null;
  runCount: number;
  lastSummary: {
    removedDuplicates?: number;
    absolutizedDates?: number;
    quarantinedEntries?: number;
    changedTargets?: number;
  } | null;
}

interface SkillEvolutionPanelProps {
  coreHttpBase: string;
  profileId: string;
  onSkillsChanged: () => void;
}

/**
 * L2 Settings panel for controlled Skill Evolution (/learn drafts + archive
 * rollback) and Memory self-cleaning (autoDream + one-click backup restore).
 */
export const SkillEvolutionPanel: React.FC<SkillEvolutionPanelProps> = ({
  coreHttpBase,
  profileId,
  onSkillsChanged,
}) => {
  const [drafts, setDrafts] = useState<SkillDraftItem[]>([]);
  const [archives, setArchives] = useState<SkillArchiveItem[]>([]);
  const [backups, setBackups] = useState<MemoryBackupItem[]>([]);
  const [autoDream, setAutoDream] = useState<AutoDreamState | null>(null);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    try {
      const [curatorRes, memRes] = await Promise.all([
        coreFetch(`${coreHttpBase}${withProfileParam('/api/skills/curator', profileId)}`, {
          cache: 'no-store',
        }),
        coreFetch(`${coreHttpBase}${withProfileParam('/api/memory/evolution', profileId)}`, {
          cache: 'no-store',
        }),
      ]);
      if (curatorRes.ok) {
        const data = await curatorRes.json();
        setDrafts(Array.isArray(data.drafts) ? data.drafts : []);
        setArchives(Array.isArray(data.archives) ? data.archives : []);
      }
      if (memRes.ok) {
        const data = await memRes.json();
        setAutoDream(data.autoDream || null);
        setBackups(Array.isArray(data.backups) ? data.backups : []);
      }
    } catch {
      // Quietly tolerate temporary bridge restarts.
    }
  }, [coreHttpBase, profileId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  const handleDraftAction = async (draftId: string, action: 'publish' | 'discard') => {
    setBusyKey(`draft:${draftId}`);
    setNotice(null);
    try {
      const res = await coreFetch(
        `${coreHttpBase}${withProfileParam(`/api/skills/drafts/${encodeURIComponent(draftId)}/${action}`, profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: profileId }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '操作失败');
      setNotice(action === 'publish' ? `已发布 Skill：${data.publishedSkill}` : '已丢弃该草案。');
      if (action === 'publish') onSkillsChanged();
      await loadAll();
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : '处理草案失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRestoreArchive = async (archiveId: string) => {
    setBusyKey(`archive:${archiveId}`);
    setNotice(null);
    try {
      const res = await coreFetch(
        `${coreHttpBase}${withProfileParam('/api/skills/archives/restore', profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: profileId, archiveId }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '恢复失败');
      setNotice(`已恢复 Skill「${data.skillName}」的归档版本。`);
      onSkillsChanged();
      await loadAll();
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : '恢复技能归档失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRunAutoDream = async () => {
    setBusyKey('autodream');
    setNotice(null);
    try {
      const res = await coreFetch(
        `${coreHttpBase}${withProfileParam('/api/memory/autodream', profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: profileId, force: true }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '记忆整理失败');
      const s = data.summary || {};
      setNotice(
        s.changedTargets > 0
          ? `记忆整固完成：去重 ${s.removedDuplicates || 0} 条、规范日期 ${s.absolutizedDates || 0} 处（已自动备份原版本）。`
          : '记忆整固完成：当前记忆已非常整洁，无需改动。'
      );
      await loadAll();
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : '记忆整理失败');
    } finally {
      setBusyKey(null);
    }
  };

  const handleRestoreBackup = async (backupId: string) => {
    setBusyKey(`backup:${backupId}`);
    setNotice(null);
    try {
      const res = await coreFetch(
        `${coreHttpBase}${withProfileParam('/api/memory/backups/restore', profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ profile: profileId, backupId }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || '恢复失败');
      setNotice(`已恢复 ${data.target === 'user' ? 'USER.md' : 'MEMORY.md'} 历史备份。`);
      await loadAll();
    } catch (err: unknown) {
      setNotice(err instanceof Error ? err.message : '恢复记忆备份失败');
    } finally {
      setBusyKey(null);
    }
  };

  return (
    <div className="space-y-3 pt-2 border-t border-slate-200/70">
      {notice && (
        <div className="rounded-xl border border-blue-200/80 bg-blue-50/75 px-3 py-2 text-[11.5px] text-blue-800 flex items-center justify-between gap-2">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-blue-400 hover:text-blue-700 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[14px]">close</span>
          </button>
        </div>
      )}

      {/* Candidate /learn skill drafts */}
      <div className="liquid-glass rounded-2xl p-4 border border-white/80 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[17px] text-indigo-500">school</span>
            <h4 className="text-xs font-bold text-slate-800">
              技能进化草案（/learn · {drafts.length}）
            </h4>
          </div>
          <span className="text-[10.5px] text-slate-400">
            在对话输入 <code className="rounded bg-slate-100 px-1 py-0.5">/learn</code> 可提炼新技能
          </span>
        </div>

        {drafts.length === 0 ? (
          <p className="text-[11px] text-slate-400">
            暂无待确认的 Skill 草案；发布前会保留原版本归档，随时可回退。
          </p>
        ) : (
          <div className="space-y-2">
            {drafts.map((draft) => (
              <div
                key={draft.id}
                className="rounded-xl border border-slate-200/80 bg-white/85 p-3 space-y-2"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-xs font-semibold text-slate-900">{draft.name}</div>
                    <div className="text-[11px] text-slate-500">{draft.description}</div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busyKey === `draft:${draft.id}`}
                      onClick={() => void handleDraftAction(draft.id, 'discard')}
                      className="rounded-lg border border-slate-200 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-50 cursor-pointer disabled:opacity-40"
                    >
                      丢弃
                    </button>
                    <button
                      type="button"
                      disabled={busyKey === `draft:${draft.id}`}
                      onClick={() => void handleDraftAction(draft.id, 'publish')}
                      className="rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-blue-700 cursor-pointer disabled:opacity-40"
                    >
                      确认发布
                    </button>
                  </div>
                </div>
                <details>
                  <summary className="cursor-pointer text-[11px] text-slate-400 hover:text-slate-600">
                    预览 SKILL.md 草案
                  </summary>
                  <pre className="mt-1.5 max-h-40 overflow-auto rounded-lg bg-slate-50 p-2 font-mono text-[10.5px] text-slate-600 whitespace-pre-wrap">
                    {draft.preview}
                  </pre>
                </details>
              </div>
            ))}
          </div>
        )}

        {archives.length > 0 && (
          <details className="pt-1">
            <summary className="cursor-pointer text-[11px] font-medium text-slate-500 hover:text-slate-800">
              可恢复的历史 Skill 归档版本（{archives.length}）
            </summary>
            <div className="mt-2 space-y-1.5">
              {archives.slice(0, 8).map((arch) => (
                <div
                  key={arch.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-100 bg-white/70 px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-slate-800 truncate">
                      {arch.skillName}
                    </div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {arch.reason} · {new Date(arch.archivedAt).toLocaleString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyKey === `archive:${arch.id}`}
                    onClick={() => void handleRestoreArchive(arch.id)}
                    className="shrink-0 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[10.5px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-40"
                  >
                    恢复此版
                  </button>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>

      {/* Memory autoDream & versioned backups */}
      <div className="liquid-glass rounded-2xl p-4 border border-white/80 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <span className="material-symbols-outlined text-[17px] text-emerald-600">
              psychology_alt
            </span>
            <div>
              <h4 className="text-xs font-bold text-slate-800">记忆自清洁（autoDream）与历史备份</h4>
              <p className="text-[10.5px] text-slate-400">
                {autoDream?.lastRunAt
                  ? `最近整理：${new Date(autoDream.lastRunAt).toLocaleString()}（累计 ${autoDream.runCount} 次）`
                  : '定期去重、规范相对日期并在改动前自动保留历史备份'}
              </p>
            </div>
          </div>
          <button
            type="button"
            disabled={busyKey === 'autodream'}
            onClick={() => void handleRunAutoDream()}
            className="shrink-0 rounded-xl border border-emerald-200 bg-emerald-50/80 px-3 py-1.5 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-100/80 cursor-pointer disabled:opacity-40"
          >
            {busyKey === 'autodream' ? '整理中…' : '立即整理记忆'}
          </button>
        </div>

        {backups.length > 0 && (
          <details>
            <summary className="cursor-pointer text-[11px] font-medium text-slate-500 hover:text-slate-800">
              历史记忆备份（{backups.length} 份，可一键恢复）
            </summary>
            <div className="mt-2 space-y-1.5">
              {backups.slice(0, 6).map((bk) => (
                <div
                  key={bk.id}
                  className="flex items-center justify-between gap-2 rounded-xl border border-slate-100 bg-white/70 px-2.5 py-1.5"
                >
                  <div className="min-w-0">
                    <div className="text-[11px] font-semibold text-slate-800">
                      {bk.target === 'user' ? 'USER.md' : 'MEMORY.md'} · {bk.entryCount} 条
                    </div>
                    <div className="text-[10px] text-slate-400 truncate">
                      {bk.reason} · {new Date(bk.createdAt).toLocaleString()}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyKey === `backup:${bk.id}`}
                    onClick={() => void handleRestoreBackup(bk.id)}
                    className="shrink-0 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[10.5px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer disabled:opacity-40"
                  >
                    恢复此版
                  </button>
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </div>
  );
};

export default SkillEvolutionPanel;
