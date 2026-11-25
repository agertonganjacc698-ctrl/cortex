import { coreFetch } from '../../lib/coreAuth';
import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { DEFAULT_PROFILE_ID } from '../../lib/profiles';
import {
  fileBasename,
  fileChangeKindLabel,
  fileExtension,
  fileLineCountView,
  fileTypeLabel,
  formatLineCountLabel,
  MAX_COLLAPSED_FILE_CHANGES,
  selectDeliverableArtifacts,
  visibleFileChanges,
  workspaceRelativeArtifactPath,
} from '../../lib/turnDeliverables';
import { requestWorkbenchFileOpen } from '../../lib/workbenchSurface';
import { useChatStore } from '../../store/useChatStore';
import { useProfileStore } from '../../store/useProfileStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useWorkspaceStore } from '../../store/useWorkspaceStore';
import type { Message, MessageArtifact, TurnFileChange } from '../../types';
import {
  CheckpointRestoreModal,
  type CheckpointRestoreOutcome,
} from './CheckpointRestoreModal';

interface ReportLineTotals {
  additions: number | null;
  deletions: number | null;
  partial: boolean;
}

/**
 * Sum only line counts that Core actually measured. A missing file, binary
 * file, or missing direction is never treated as zero; it only marks the
 * visible summary as partial.
 */
function summarizeLineTotals(
  changes: readonly TurnFileChange[],
  omitted: number
): ReportLineTotals {
  let additions: number | null = null;
  let deletions: number | null = null;
  let complete = omitted === 0;

  for (const change of changes) {
    const counts = fileLineCountView(change);
    if (counts.kind !== 'counts') {
      complete = false;
      continue;
    }
    if (counts.additions === null) {
      complete = false;
    } else {
      additions = (additions ?? 0) + counts.additions;
    }
    if (counts.deletions === null) {
      complete = false;
    } else {
      deletions = (deletions ?? 0) + counts.deletions;
    }
  }

  return {
    additions,
    deletions,
    partial: (additions !== null || deletions !== null) && !complete,
  };
}

function formatTotalDelta(value: number, direction: 'additions' | 'deletions'): string {
  const formatted = value.toLocaleString('en-US');
  return `${direction === 'additions' ? '+' : '-'}${formatted}`;
}

/**
 * Sentence-case subtype for a deliverable tile. The file name already carries
 * the extension, so the subtitle adds a useful noun instead of repeating it.
 */
const ARTIFACT_SUBTYPE_LABELS: Record<string, string> = {
  csv: 'CSV 数据表格',
  tsv: 'TSV 数据表格',
  xlsx: 'Excel 表格',
  xls: 'Excel 表格',
  md: 'Markdown 文档',
  markdown: 'Markdown 文档',
  mdx: 'MDX 文档',
  txt: '文本文档',
  json: 'JSON 数据',
  html: 'HTML 文档',
  htm: 'HTML 文档',
  pdf: 'PDF 文档',
  docx: 'Word 文档',
  doc: 'Word 文档',
  dmg: 'macOS 安装映像',
  zip: 'ZIP 归档包',
};

function artifactSubtype(path: string): string {
  return ARTIFACT_SUBTYPE_LABELS[fileExtension(path)] || fileTypeLabel(path);
}

function deliverableIcon(path: string): string {
  const extension = fileExtension(path);
  if (['xlsx', 'xls', 'csv', 'tsv'].includes(extension)) return 'table_chart';
  if (extension === 'pdf') return 'picture_as_pdf';
  if (['zip', 'tar', 'gz', 'tgz', 'dmg'].includes(extension)) return 'folder_zip';
  if (extension === 'json') return 'data_object';
  if (['html', 'htm'].includes(extension)) return 'html';
  if (['md', 'markdown', 'txt'].includes(extension)) return 'article';
  return 'description';
}

function coreHttpBase(): string {
  try {
    const raw = useSettingsStore.getState().coreBridge.serverUrl || 'ws://127.0.0.1:8765/agent';
    return raw
      .replace(/^wss:/i, 'https:')
      .replace(/^ws:/i, 'http:')
      .replace(/\/agent\/?$/i, '');
  } catch {
    return 'http://127.0.0.1:8765';
  }
}

const FileChangeCounts: React.FC<{ change: TurnFileChange }> = ({ change }) => {
  const counts = fileLineCountView(change);
  if (counts.kind === 'binary') {
    return (
      <span title="二进制文件，行数不可用" className="text-slate-400 font-sans text-[12px]">
        二进制
      </span>
    );
  }
  if (counts.kind === 'unavailable') {
    return (
      <span title="文件较大、非文本或未提供行数" className="text-slate-400 font-sans text-[11px]">
        {fileChangeKindLabel(change.kind)}
      </span>
    );
  }
  const title = [
    counts.additions === null ? '新增行数不可用' : `新增 ${counts.additions} 行`,
    counts.deletions === null ? '删除行数不可用' : `删除 ${counts.deletions} 行`,
  ].join('，');
  return (
    <span className="inline-flex items-center gap-2 font-mono text-[12px] tabular-nums" title={title}>
      <span className={counts.additions === null ? 'text-slate-400' : 'text-emerald-600'}>
        {formatLineCountLabel(counts.additions, 'additions')}
      </span>
      <span className={counts.deletions === null ? 'text-slate-400' : 'text-rose-500'}>
        {formatLineCountLabel(counts.deletions, 'deletions')}
      </span>
    </span>
  );
};

const FileChangeRow: React.FC<{
  change: TurnFileChange;
  onOpen?: (relativePath: string) => void;
}> = ({ change, onOpen }) => {
  const clickable = Boolean(onOpen && change.kind !== 'deleted');
  return (
    <li className="min-w-0">
      <button
        type="button"
        disabled={!clickable}
        onClick={() => clickable && onOpen?.(change.path)}
        title={change.path}
        className={`flex w-full min-w-0 items-center justify-between gap-3 px-4 py-2.5 text-left transition-colors ${
          clickable
            ? 'cursor-pointer hover:bg-slate-50/90 focus-visible:outline-none focus-visible:bg-slate-50'
            : 'cursor-default'
        }`}
      >
        <span
          className={`min-w-0 flex-1 truncate text-[13px] ${
            change.kind === 'deleted' ? 'line-through text-slate-400' : 'text-slate-600'
          }`}
        >
          {change.path}
        </span>
        <span className="shrink-0 whitespace-nowrap text-right">
          <FileChangeCounts change={change} />
        </span>
      </button>
    </li>
  );
};

interface DeliverableCardProps {
  artifact: MessageArtifact;
  onOpenWorkbench: (artifact: MessageArtifact) => void;
  onSystemOpen: (artifact: MessageArtifact, reveal: boolean) => void;
}

const DeliverableCard: React.FC<DeliverableCardProps> = ({
  artifact,
  onOpenWorkbench,
  onSystemOpen,
}) => {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLLIElement>(null);
  const name = artifact.name || fileBasename(artifact.path) || artifact.path;
  const subtype = artifactSubtype(artifact.path);
  const relPath = workspaceRelativeArtifactPath(artifact.path, artifact.rootDir);
  const subtitle = relPath && relPath !== name ? `${subtype} · ${relPath}` : subtype;

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  return (
    <li className="relative min-w-0" ref={menuRef}>
      <div className="flex h-full min-w-0 items-center gap-3 rounded-2xl border border-slate-200/80 bg-white px-3.5 py-2.5 text-slate-700 shadow-xs transition-colors hover:border-slate-300">
        <button
          type="button"
          onClick={() => onOpenWorkbench(artifact)}
          aria-label={`在工作台打开 ${name}`}
          className="flex min-w-0 flex-1 items-center gap-3 text-left cursor-pointer focus:outline-none"
        >
          <span
            aria-hidden="true"
            className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-slate-100/90 text-slate-500"
          >
            <span className="material-symbols-outlined text-[19px]">
              {deliverableIcon(artifact.path)}
            </span>
          </span>
          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span
              className="block min-w-0 truncate text-[13px] font-semibold leading-4 text-slate-900"
              title={name}
            >
              {name}
            </span>
            <span
              className="block min-w-0 truncate text-[11.5px] leading-4 text-slate-500"
              title={subtitle}
            >
              {subtitle}
            </span>
          </span>
        </button>

        <div className="inline-flex shrink-0 items-center overflow-hidden rounded-lg border border-slate-200/80 bg-slate-50/70">
          <button
            type="button"
            onClick={() => onOpenWorkbench(artifact)}
            title="在工作台打开"
            aria-label={`在工作台打开 ${name}`}
            className="grid h-7 w-7 place-items-center text-slate-500 transition-colors hover:bg-white hover:text-slate-800 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[15px]">
              open_in_new
            </span>
          </button>
          <button
            type="button"
            onClick={() => setMenuOpen((value) => !value)}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            aria-label={`更多打开方式：${name}`}
            title="更多打开方式"
            className="grid h-7 w-6 place-items-center border-l border-slate-200/80 text-slate-500 transition-colors hover:bg-white hover:text-slate-800 cursor-pointer"
          >
            <span
              aria-hidden="true"
              className={`material-symbols-outlined text-[15px] transition-transform ${
                menuOpen ? 'rotate-180' : ''
              }`}
            >
              expand_more
            </span>
          </button>
        </div>
      </div>

      {menuOpen && (
        <div
          role="menu"
          className="ios-spring-pop-tr absolute right-0 top-[calc(100%+6px)] z-30 min-w-[184px] rounded-xl border border-slate-200/90 bg-white p-1.5 shadow-lg"
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onOpenWorkbench(artifact);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-slate-700 transition-colors hover:bg-slate-100 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-slate-500">
              preview
            </span>
            <span>在工作台预览</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onSystemOpen(artifact, false);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-slate-700 transition-colors hover:bg-slate-100 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-slate-500">
              launch
            </span>
            <span>使用默认应用打开</span>
          </button>
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onSystemOpen(artifact, true);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] text-slate-700 transition-colors hover:bg-slate-100 cursor-pointer"
          >
            <span aria-hidden="true" className="material-symbols-outlined text-[16px] text-slate-500">
              folder_open
            </span>
            <span>显示文件位置</span>
          </button>
        </div>
      )}
    </li>
  );
};

export interface TurnDeliverablesProps {
  message: Message;
  sessionId?: string;
}

/**
 * Completed-turn file-change report card (Codex style) + deliverable file
 * cards with Workbench preview and system open/reveal actions.
 */
export const TurnDeliverables: React.FC<TurnDeliverablesProps> = ({
  message,
  sessionId,
}) => {
  const panelId = useId();
  const [expanded, setExpanded] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [restoreModalOpen, setRestoreModalOpen] = useState(false);
  const [restoredCount, setRestoredCount] = useState<number | null>(null);
  const artifacts = useMemo(
    () => selectDeliverableArtifacts(message.artifacts),
    [message.artifacts]
  );
  const report = message.fileReport;
  const changes = report?.changes || [];
  const omitted = report?.omitted && report.omitted > 0 ? report.omitted : 0;
  const totalFiles = changes.length + omitted;
  const visible = visibleFileChanges(changes, expanded);
  const lineTotals = summarizeLineTotals(changes, omitted);
  const hasLineTotals =
    lineTotals.additions !== null || lineTotals.deletions !== null;
  const hasHiddenRows = changes.length > MAX_COLLAPSED_FILE_CHANGES;
  const showReport = changes.length > 0 || omitted > 0;
  if (artifacts.length === 0 && !showReport) return null;

  const openWorkspaceRelative = (rootDir: string, relativePath: string) => {
    if (!sessionId) {
      setFeedback('无法确定当前对话，未打开文件。');
      return;
    }
    const session = useChatStore
      .getState()
      .sessions.find((item) => item.id === sessionId);
    if (!session) {
      setFeedback('当前对话已关闭，未打开文件。');
      return;
    }
    const project = useWorkspaceStore
      .getState()
      .projects.find((item) => item.id === session.projectId);
    const sent = requestWorkbenchFileOpen({
      profileId:
        useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID,
      sessionId,
      projectId: session.projectId,
      workspacePath: project?.folderPath,
      rootDir,
      path: relativePath,
    });
    setFeedback(sent ? null : '无法打开工作台，请稍后重试。');
  };

  const openArtifact = (artifact: MessageArtifact) => {
    const relativePath = workspaceRelativeArtifactPath(
      artifact.path,
      artifact.rootDir
    );
    if (!relativePath) {
      setFeedback('该产物不在当前工作区内，未打开。');
      return;
    }
    openWorkspaceRelative(artifact.rootDir, relativePath);
  };

  const openSystemFile = async (artifact: MessageArtifact, reveal: boolean) => {
    setFeedback(null);
    try {
      const response = await coreFetch(`${coreHttpBase()}/api/open-finder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: artifact.path, reveal }),
      });
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        setFeedback(data?.error || '无法在系统中打开该文件。');
      }
    } catch {
      setFeedback('无法连接到本地核心服务，请稍后重试。');
    }
  };

  const reportLabel =
    omitted > 0
      ? `${changes.length} 个文件，另有 ${omitted} 个未列出`
      : `${changes.length} 个文件`;

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {showReport && report && (
        <section
          aria-label="文件变更"
          className="min-w-0 overflow-hidden rounded-2xl border border-slate-200/85 bg-white text-slate-700 shadow-xs"
        >
          <div
            title={report.rootDir}
            className="flex min-w-0 items-center gap-3 px-4 py-3"
          >
            <span
              aria-hidden="true"
              className="grid h-9 w-9 shrink-0 place-items-center rounded-xl bg-blue-50 text-blue-600"
            >
              <span className="material-symbols-outlined text-[19px]">
                code
              </span>
            </span>
            <div className="min-w-0 flex-1">
              <h3 className="text-[14px] font-semibold tracking-[-0.01em] text-slate-900">
                已编辑 {totalFiles} 个文件
              </h3>
              {(hasLineTotals || omitted > 0) && (
                <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[12px]">
                  {hasLineTotals && (
                    <span
                      className="inline-flex items-center gap-1.5 font-mono font-medium tabular-nums"
                      title={
                        lineTotals.partial
                          ? '仅汇总已统计的文件和行数方向，未统计部分不计入'
                          : '全部列出文件的行数合计'
                      }
                    >
                      {lineTotals.additions !== null && (
                        <span className="text-emerald-600">
                          {formatTotalDelta(lineTotals.additions, 'additions')}
                        </span>
                      )}
                      {lineTotals.deletions !== null && (
                        <span className="text-rose-500">
                          {formatTotalDelta(lineTotals.deletions, 'deletions')}
                        </span>
                      )}
                      {lineTotals.partial && (
                        <span className="font-sans text-[10.5px] font-normal text-slate-400">
                          已统计
                        </span>
                      )}
                    </span>
                  )}
                  {omitted > 0 && (
                    <span className="text-slate-400 text-[11.5px]">
                      另有 <span className="tabular-nums">{omitted}</span> 个未列出
                    </span>
                  )}
                </div>
              )}
            </div>
            {report.checkpointId && sessionId && (
              <div className="flex shrink-0 items-center gap-1.5">
                {restoredCount !== null && (
                  <span className="rounded-lg bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                    已回退
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => setRestoreModalOpen(true)}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-200/85 bg-slate-50/80 px-2.5 py-1.5 text-[12px] font-medium text-slate-600 transition-colors hover:border-slate-300 hover:bg-slate-100 hover:text-slate-900 cursor-pointer"
                  title="预览文件差异并按需还原到本轮修改前"
                >
                  <span className="material-symbols-outlined text-[15px]">undo</span>
                  <span>回退修改</span>
                </button>
              </div>
            )}
          </div>

          {visible.length > 0 && (
            <ul
              id={panelId}
              className="divide-y divide-slate-100 border-t border-slate-100"
            >
              {visible.map((change) => (
                <FileChangeRow
                  key={change.path}
                  change={change}
                  onOpen={(relPath) => openWorkspaceRelative(report.rootDir, relPath)}
                />
              ))}
            </ul>
          )}

          {hasHiddenRows && (
            <div className="border-t border-slate-100 px-3 py-1.5">
              <button
                type="button"
                onClick={() => setExpanded((value) => !value)}
                aria-expanded={expanded}
                aria-controls={panelId}
                aria-label={`${expanded ? '收起' : '查看全部'}文件变更，${reportLabel}`}
                className="inline-flex items-center gap-1 rounded-lg px-1.5 py-1 text-[12.5px] font-medium text-slate-500 transition-colors hover:bg-slate-50 hover:text-slate-800 cursor-pointer"
              >
                <span>{expanded ? '收起文件列表' : `全部 ${totalFiles} 个文件`}</span>
                <span
                  aria-hidden="true"
                  className={`material-symbols-outlined text-[16px] text-slate-400 transition-transform ${
                    expanded ? 'rotate-180' : ''
                  }`}
                >
                  expand_more
                </span>
              </button>
            </div>
          )}
        </section>
      )}

      {artifacts.length > 0 && (
        <ul
          role="list"
          aria-label="本轮产物"
          className="m-0 grid min-w-0 list-none gap-2.5 p-0"
          style={{
            gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 16rem), 1fr))',
          }}
        >
          {artifacts.map((artifact) => (
            <DeliverableCard
              key={artifact.path}
              artifact={artifact}
              onOpenWorkbench={openArtifact}
              onSystemOpen={openSystemFile}
            />
          ))}
        </ul>
      )}

      {feedback && (
        <p role="status" className="text-[11.5px] text-slate-500">
          {feedback}
        </p>
      )}

      {report?.checkpointId && sessionId && (
        <CheckpointRestoreModal
          open={restoreModalOpen}
          coreHttpBase={coreHttpBase()}
          profileId={
            useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID
          }
          sessionId={sessionId}
          checkpointId={report.checkpointId}
          onClose={() => setRestoreModalOpen(false)}
          onRestored={(outcome: CheckpointRestoreOutcome) => {
            if (outcome.restored.length > 0) {
              setRestoredCount(outcome.restored.length);
              const skipNote =
                outcome.skipped.length > 0
                  ? `，已保护跳过 ${outcome.skipped.length} 个文件`
                  : '';
              setFeedback(`已还原 ${outcome.restored.length} 个文件${skipNote}。`);
            } else if (outcome.skipped.length > 0) {
              setFeedback(`未修改文件（${outcome.skipped.length} 个文件已跳过）。`);
            }
          }}
        />
      )}
    </div>
  );
};

export default TurnDeliverables;
