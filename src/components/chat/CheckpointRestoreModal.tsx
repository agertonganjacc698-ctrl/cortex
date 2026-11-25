import { coreFetch } from '../../lib/coreAuth';
import React, { useEffect, useMemo, useState } from 'react';
import { withProfileParam } from '../../lib/profiles';
import { fileBasename, fileChangeKindLabel } from '../../lib/turnDeliverables';
import type { TurnFileChange } from '../../types';

export interface CheckpointPreviewFile {
  path: string;
  kind: TurnFileChange['kind'];
  restorable: boolean;
  reason?: string;
  userModifiedAfterTurn: boolean;
  alreadyAtBeforeState: boolean;
  currentExists: boolean;
  beforeExists: boolean;
  previewDiff: string;
  additions?: number;
  deletions?: number;
}

export interface CheckpointPreviewPayload {
  checkpointId: string;
  profileId: string;
  sessionId: string;
  runId: string | null;
  rootDir: string;
  createdAt: number;
  restoredAt: number | null;
  hasConflicts: boolean;
  files: CheckpointPreviewFile[];
}

export interface CheckpointRestoreOutcome {
  ok: boolean;
  checkpointId: string;
  restored: Array<{ path: string; action: 'restored' | 'recreated' | 'deleted' }>;
  skipped: Array<{ path: string; reason: string; conflict?: boolean }>;
  errors: Array<{ path: string; error: string }>;
  restoredAt: number | null;
}

interface CheckpointRestoreModalProps {
  open: boolean;
  coreHttpBase: string;
  profileId: string;
  sessionId: string;
  checkpointId: string;
  onClose: () => void;
  onRestored: (outcome: CheckpointRestoreOutcome) => void;
}

function restoreActionLabel(file: CheckpointPreviewFile): string {
  if (file.alreadyAtBeforeState) return '无需还原';
  if (!file.restorable) return '不可自动还原';
  if (!file.beforeExists) return '将删除新建文件';
  if (!file.currentExists) return '将重新恢复文件';
  return '将恢复修改前内容';
}

const DiffPreviewBlock: React.FC<{ diff: string }> = ({ diff }) => {
  if (!diff) {
    return (
      <p className="px-3 py-2 text-[11.5px] text-slate-400">
        无文本差异可预览。
      </p>
    );
  }
  const lines = diff.split('\n');
  return (
    <pre className="m-0 max-h-52 overflow-auto border-t border-slate-100 bg-slate-50/75 px-3 py-2 font-mono text-[11.5px] leading-5">
      {lines.map((line, index) => {
        const cls = line.startsWith('+ ')
          ? 'bg-emerald-50/80 text-emerald-700'
          : line.startsWith('- ')
            ? 'bg-rose-50/80 text-rose-700'
            : line.startsWith('@@')
              ? 'text-slate-400'
              : 'text-slate-600';
        return (
          <div key={index} className={`whitespace-pre-wrap break-all px-1 rounded-xs ${cls}`}>
            {line || ' '}
          </div>
        );
      })}
    </pre>
  );
};

export const CheckpointRestoreModal: React.FC<CheckpointRestoreModalProps> = ({
  open,
  coreHttpBase,
  profileId,
  sessionId,
  checkpointId,
  onClose,
  onRestored,
}) => {
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<CheckpointPreviewPayload | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<Set<string>>(() => new Set());
  const [expandedDiffs, setExpandedDiffs] = useState<Set<string>>(() => new Set());
  const [forceConflicts, setForceConflicts] = useState(false);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    setForceConflicts(false);
    setExpandedDiffs(new Set());

    coreFetch(`${coreHttpBase}${withProfileParam('/api/checkpoints/preview', profileId)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profile: profileId, sessionId, checkpointId }),
    })
      .then(async (res) => {
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data?.error || '无法读取文件检查点预览');
        }
        return data as CheckpointPreviewPayload;
      })
      .then((data) => {
        if (cancelled) return;
        setPreview(data);
        // Default selection: all clean restorable files; keep user-modified conflicts unchecked for safety.
        const defaults = new Set(
          data.files
            .filter((f) => f.restorable && !f.userModifiedAfterTurn)
            .map((f) => f.path)
        );
        setSelectedPaths(defaults);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : '无法加载文件检查点预览');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [open, coreHttpBase, profileId, sessionId, checkpointId]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !submitting) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, submitting, onClose]);

  const selectedFiles = useMemo(() => {
    if (!preview) return [];
    return preview.files.filter((f) => selectedPaths.has(f.path));
  }, [preview, selectedPaths]);

  const selectedHasConflicts = useMemo(
    () => selectedFiles.some((f) => f.userModifiedAfterTurn),
    [selectedFiles]
  );

  if (!open) return null;

  const toggleSelect = (relPath: string) => {
    setSelectedPaths((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const toggleDiff = (relPath: string) => {
    setExpandedDiffs((prev) => {
      const next = new Set(prev);
      if (next.has(relPath)) next.delete(relPath);
      else next.add(relPath);
      return next;
    });
  };

  const handleConfirmRestore = async () => {
    if (!preview || selectedFiles.length === 0) return;
    if (selectedHasConflicts && !forceConflicts) return;
    setSubmitting(true);
    setError(null);
    try {
      const res = await coreFetch(`${coreHttpBase}${withProfileParam('/api/checkpoints/restore', profileId)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profile: profileId,
          sessionId,
          checkpointId,
          paths: selectedFiles.map((f) => f.path),
          forceConflicts,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data?.error || '还原文件失败');
      }
      onRestored(data as CheckpointRestoreOutcome);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : '还原文件失败');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="预览并回退本轮文件修改"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/25 p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <div className="flex max-h-[82vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-200/90 bg-white shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5">
          <div className="min-w-0">
            <h2 className="text-[15px] font-semibold text-slate-900">
              回退本轮文件修改
            </h2>
            <p className="mt-0.5 truncate text-[12px] text-slate-500">
              检查将受影响的文件差异并选择需要还原的项目，轮后手动编辑默认受保护。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={submitting}
            aria-label="关闭"
            className="grid h-8 w-8 shrink-0 place-items-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
          >
            <span className="material-symbols-outlined text-[18px]">close</span>
          </button>
        </div>

        <div className="flex-1 overflow-y-auto px-5 py-3.5">
          {loading && (
            <div className="py-10 text-center text-[13px] text-slate-500">
              正在检查工作区文件差异…
            </div>
          )}

          {!loading && error && (
            <div className="rounded-xl border border-rose-200 bg-rose-50/70 px-3.5 py-2.5 text-[12.5px] text-rose-700">
              {error}
            </div>
          )}

          {!loading && preview && (
            <div className="flex flex-col gap-2.5">
              {preview.hasConflicts && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200/90 bg-amber-50/75 px-3.5 py-2.5 text-[12px] text-amber-800">
                  <span className="material-symbols-outlined mt-0.5 text-[16px] shrink-0 text-amber-600">
                    warning
                  </span>
                  <span>
                    部分文件在本轮结束后被手动编辑过，已默认取消勾选；如需一并覆盖，请勾选文件并确认覆盖选项。
                  </span>
                </div>
              )}

              <ul className="m-0 flex list-none flex-col gap-2 p-0">
                {preview.files.map((file) => {
                  const checked = selectedPaths.has(file.path);
                  const diffOpen = expandedDiffs.has(file.path);
                  return (
                    <li
                      key={file.path}
                      className="overflow-hidden rounded-xl border border-slate-200/80 bg-white"
                    >
                      <div className="flex items-center gap-2.5 px-3 py-2.5">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={!file.restorable || submitting}
                          onChange={() => toggleSelect(file.path)}
                          aria-label={`选择还原 ${file.path}`}
                          className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500/30 disabled:opacity-40"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-slate-900">
                              {fileBasename(file.path)}
                            </span>
                            <span className="rounded-md bg-slate-100 px-1.5 py-0.5 text-[10.5px] text-slate-600">
                              原操作：{fileChangeKindLabel(file.kind)}
                            </span>
                            <span
                              className={`rounded-md px-1.5 py-0.5 text-[10.5px] font-medium ${
                                !file.restorable
                                  ? 'bg-slate-100 text-slate-400'
                                  : file.userModifiedAfterTurn
                                    ? 'bg-amber-100/80 text-amber-800'
                                    : !file.beforeExists
                                      ? 'bg-rose-50 text-rose-700'
                                      : 'bg-blue-50 text-blue-700'
                              }`}
                            >
                              {file.userModifiedAfterTurn
                                ? '轮后有手动修改'
                                : restoreActionLabel(file)}
                            </span>
                          </div>
                          <div className="mt-0.5 truncate font-mono text-[11px] text-slate-400">
                            {file.path}
                            {file.reason ? ` · ${file.reason}` : ''}
                          </div>
                        </div>

                        {file.previewDiff && (
                          <button
                            type="button"
                            onClick={() => toggleDiff(file.path)}
                            className="shrink-0 rounded-lg border border-slate-200/80 px-2 py-1 text-[11.5px] font-medium text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 cursor-pointer"
                          >
                            {diffOpen ? '收起差异' : '查看差异'}
                          </button>
                        )}
                      </div>

                      {diffOpen && <DiffPreviewBlock diff={file.previewDiff} />}
                    </li>
                  );
                })}
              </ul>

              {selectedHasConflicts && (
                <label className="mt-1 flex items-center gap-2 rounded-xl border border-amber-200 bg-amber-50/50 px-3 py-2 text-[12px] text-amber-900 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={forceConflicts}
                    onChange={(e) => setForceConflicts(e.target.checked)}
                    className="h-4 w-4 rounded border-amber-400 text-amber-600"
                  />
                  <span>确认覆盖选中的轮后手动修改文件</span>
                </label>
              )}
            </div>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50/60 px-5 py-3">
          <span className="text-[12px] text-slate-500">
            已选 {selectedFiles.length} 个文件
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              disabled={submitting}
              className="rounded-xl border border-slate-200 bg-white px-3.5 py-1.5 text-[12.5px] font-medium text-slate-600 transition-colors hover:bg-slate-50 cursor-pointer disabled:opacity-50"
            >
              取消
            </button>
            <button
              type="button"
              onClick={handleConfirmRestore}
              disabled={
                loading ||
                submitting ||
                selectedFiles.length === 0 ||
                (selectedHasConflicts && !forceConflicts)
              }
              className="inline-flex items-center gap-1.5 rounded-xl bg-slate-900 px-3.5 py-1.5 text-[12.5px] font-medium text-white transition-colors hover:bg-slate-800 cursor-pointer disabled:cursor-not-allowed disabled:opacity-40"
            >
              <span className="material-symbols-outlined text-[15px]">undo</span>
              <span>
                {submitting
                  ? '正在还原…'
                  : `还原选中文件 (${selectedFiles.length})`}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default CheckpointRestoreModal;
