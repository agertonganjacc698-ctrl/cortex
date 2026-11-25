import { coreFetch } from '../../lib/coreAuth';
import { invoke, isTauri } from '@tauri-apps/api/core';
import React, { useState } from 'react';
import { withProfileParam } from '../../lib/profiles';
import { useChatStore } from '../../store/useChatStore';
import { useSettingsStore } from '../../store/useSettingsStore';
import { useUIStore } from '../../store/useUIStore';
import { SideDrawer } from '../layout/SideDrawer';

export interface SupervisionItem {
  id: string;
  kind:
    | 'run_approval'
    | 'run_review'
    | 'run_blocked'
    | 'handoff_question'
    | 'handoff_review'
    | 'handoff_rework';
  title: string;
  summary: string;
  status: string;
  runId?: string | null;
  handoffId?: string | null;
  attemptId?: string | null;
  questionId?: string | null;
  sessionId?: string | null;
  fromProfileId?: string;
  toProfileId?: string;
  traceId?: string | null;
  updatedAt?: string | null;
}

export interface HandoffSummary {
  id: string;
  fromProfileId: string;
  toProfileId: string;
  title: string;
  status: string;
  trace?: { traceId?: string } | null;
  review?: { verdict?: 'PASS' | 'FAIL' | 'PARTIAL'; summary?: string } | null;
  updatedAt?: string;
}

export interface SupervisionPayload {
  profile: string;
  pendingCount: number;
  items: SupervisionItem[];
  handoffs: HandoffSummary[];
}

export function coreHttpBase(): string {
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

async function handoffHostSecret(): Promise<string> {
  if (!isTauri() || coreHttpBase() !== 'http://127.0.0.1:8765') {
    throw new Error('人工交接操作仅在连接本机 Core 的桌面端可用。');
  }
  return invoke<string>('get_workbench_agent_secret');
}

const KIND_BADGE: Record<SupervisionItem['kind'], { label: string; cls: string }> = {
  run_approval: { label: '计划待审批', cls: 'bg-blue-50 text-blue-700' },
  run_review: { label: '待人工验收', cls: 'bg-purple-50 text-purple-700' },
  run_blocked: { label: '任务阻塞', cls: 'bg-amber-50 text-amber-800' },
  handoff_question: { label: '交接待确认', cls: 'bg-amber-50 text-amber-800' },
  handoff_review: { label: '待只读验收', cls: 'bg-indigo-50 text-indigo-700' },
  handoff_rework: { label: '验收需返工', cls: 'bg-rose-50 text-rose-700' },
};

const HANDOFF_STATUS_LABEL: Record<string, { label: string; cls: string }> = {
  queued: { label: '已排队', cls: 'bg-slate-100 text-slate-600' },
  running: { label: '执行中', cls: 'bg-blue-50 text-blue-700' },
  awaiting_human: { label: '等待确认', cls: 'bg-amber-50 text-amber-800' },
  in_review: { label: '验收中', cls: 'bg-indigo-50 text-indigo-700' },
  completed: { label: '验收通过', cls: 'bg-emerald-50 text-emerald-700' },
  needs_rework: { label: '需返工', cls: 'bg-rose-50 text-rose-700' },
  failed: { label: '失败', cls: 'bg-rose-50 text-rose-700' },
  cancelled: { label: '已取消', cls: 'bg-slate-100 text-slate-500' },
};

interface SupervisionPanelProps {
  profileId: string;
  data: SupervisionPayload | null;
  loading?: boolean;
  onRefresh: () => void;
  onClose: () => void;
  wideLayout?: boolean;
}

export const SupervisionPanel: React.FC<SupervisionPanelProps> = ({
  profileId,
  data,
  onRefresh,
  onClose,
  wideLayout = false,
}) => {
  const [replyDrafts, setReplyDrafts] = useState<Record<string, string>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [copiedTrace, setCopiedTrace] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  const setActiveSession = useChatStore((s) => s.setActiveSession);
  const openKanbanView = useUIStore((s) => s.openKanbanView);

  const items = data?.items || [];
  const handoffs = data?.handoffs || [];

  const handleCopyTrace = async (traceId: string) => {
    try {
      await navigator.clipboard.writeText(traceId);
      setCopiedTrace(traceId);
      setTimeout(() => setCopiedTrace((cur) => (cur === traceId ? null : cur)), 1500);
    } catch {
      setFeedback(`追踪 ID：${traceId}`);
    }
  };

  const handleAnswerHandoff = async (handoffId: string) => {
    const item = items.find((entry) => entry.handoffId === handoffId);
    const answer = (replyDrafts[handoffId] || '').trim();
    if (!answer) return;
    setSubmittingId(handoffId);
    setFeedback(null);
    try {
      const secret = await handoffHostSecret();
      const res = await coreFetch(
        `${coreHttpBase()}${withProfileParam('/api/handoffs/answer', profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Cortex-UI-Secret': secret },
          body: JSON.stringify({ profile: profileId, handoffId, answer, attemptId: item?.attemptId, questionId: item?.questionId }),
        }
      );
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload?.error || '提交回复失败');
      setReplyDrafts((prev) => {
        const next = { ...prev };
        delete next[handoffId];
        return next;
      });
      setFeedback('已提交回复，交接任务可继续推进。');
      onRefresh();
    } catch (err: unknown) {
      setFeedback(err instanceof Error ? err.message : '提交回复失败');
    } finally {
      setSubmittingId(null);
    }
  };

  const handleReviewHandoff = async (handoffId: string, verdict: 'PASS' | 'FAIL') => {
    const item = items.find((entry) => entry.handoffId === handoffId);
    const notes = (replyDrafts[handoffId] || '').trim();
    if (verdict === 'FAIL' && !notes) {
      setFeedback('退回返工前请在输入框填写具体返工意见。');
      return;
    }
    setSubmittingId(handoffId);
    setFeedback(null);
    try {
      const secret = await handoffHostSecret();
      const res = await coreFetch(
        `${coreHttpBase()}${withProfileParam('/api/handoffs/review', profileId)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Cortex-UI-Secret': secret },
          body: JSON.stringify({
            profile: profileId,
            handoffId,
            attemptId: item?.attemptId,
            verdict,
            summary: notes || (verdict === 'PASS' ? '人工复核通过' : '需要返工'),
            reworkNotes: verdict === 'FAIL' ? notes : '',
          }),
        }
      );
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload?.error || '提交验收结论失败');
      setReplyDrafts((prev) => {
        const next = { ...prev };
        delete next[handoffId];
        return next;
      });
      setFeedback(verdict === 'PASS' ? '已标记验收通过。' : '已退回返工并附上意见。');
      onRefresh();
    } catch (err: unknown) {
      setFeedback(err instanceof Error ? err.message : '提交验收结论失败');
    } finally {
      setSubmittingId(null);
    }
  };

  return (
    <div className={wideLayout ? 'space-y-5' : 'space-y-5'}>
      {feedback && (
        <div className="rounded-xl border border-blue-100 bg-blue-50/70 px-3 py-2 text-[12px] text-blue-800">
          {feedback}
        </div>
      )}

      {items.some((item) => item.kind.startsWith('handoff_')) && (!isTauri() || coreHttpBase() !== 'http://127.0.0.1:8765') && (
        <div className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-[12px] text-slate-600">
          当前为只读预览；人工交接操作请在连接本机 Core 的桌面端进行。
        </div>
      )}

      <div className={wideLayout ? 'grid grid-cols-1 lg:grid-cols-12 gap-5 items-start' : 'space-y-5'}>
        <section className={wideLayout ? 'lg:col-span-7 space-y-2.5' : 'space-y-2.5'}>
          <div className="flex items-center justify-between">
            <h3 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">
              需要人工介入（{items.length}）
            </h3>
          </div>

          {items.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-white/60 px-4 py-8 text-center text-[12.5px] text-slate-500">
              当前没有待审批、待回复或阻塞项。
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2.5 p-0">
              {items.map((item) => {
                const badge = KIND_BADGE[item.kind];
                const canReplyInline =
                  Boolean(item.handoffId && item.attemptId && item.questionId) &&
                  item.fromProfileId === profileId && isTauri() && coreHttpBase() === 'http://127.0.0.1:8765' &&
                  item.kind === 'handoff_question';
                const canReviewInline =
                  Boolean(item.handoffId && item.attemptId) && item.fromProfileId === profileId &&
                  isTauri() && coreHttpBase() === 'http://127.0.0.1:8765' && item.kind === 'handoff_review';
                return (
                  <li
                    key={item.id}
                    className="rounded-2xl border border-slate-200/85 bg-white p-3.5 shadow-2xs space-y-2"
                  >
                    <div className="flex items-start justify-between gap-2">
                      <span className={`rounded-md px-2 py-0.5 text-[10.5px] font-semibold ${badge.cls}`}>
                        {badge.label}
                      </span>
                      {item.runId && (
                        <button
                          type="button"
                          onClick={() => {
                            if (item.sessionId) {
                              setActiveSession(item.sessionId);
                              onClose();
                            } else {
                              openKanbanView('board');
                            }
                          }}
                          className="text-[11px] font-medium text-blue-600 hover:text-blue-800 cursor-pointer"
                        >
                          前往处理 →
                        </button>
                      )}
                    </div>
                    <p className="text-[13px] font-semibold text-slate-900 leading-snug">
                      {item.title}
                    </p>
                    <p className="text-[12px] text-slate-600 whitespace-pre-wrap break-words leading-relaxed">
                      {item.summary}
                    </p>

                    {canReplyInline && item.handoffId && (
                      <div className="flex items-center gap-1.5 pt-1">
                        <input
                          type="text"
                          value={replyDrafts[item.handoffId] || ''}
                          onChange={(e) =>
                            setReplyDrafts((prev) => ({
                              ...prev,
                              [item.handoffId!]: e.target.value,
                            }))
                          }
                          placeholder="输入你的决定或补充信息…"
                          className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-[12px] text-slate-800 outline-none focus:border-blue-500 focus:bg-white"
                        />
                        <button
                          type="button"
                          disabled={
                            submittingId === item.handoffId ||
                            !(replyDrafts[item.handoffId] || '').trim()
                          }
                          onClick={() => void handleAnswerHandoff(item.handoffId!)}
                          className="shrink-0 rounded-xl bg-slate-900 px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-slate-800 disabled:opacity-40 cursor-pointer"
                        >
                          回复
                        </button>
                      </div>
                    )}

                    {canReviewInline && item.handoffId && (
                      <div className="space-y-1.5 pt-1">
                        <input
                          type="text"
                          value={replyDrafts[item.handoffId] || ''}
                          onChange={(e) =>
                            setReplyDrafts((prev) => ({
                              ...prev,
                              [item.handoffId!]: e.target.value,
                            }))
                          }
                          placeholder="验收备注（退回返工时必填）…"
                          className="w-full rounded-xl border border-slate-200 bg-slate-50/70 px-2.5 py-1.5 text-[12px] text-slate-800 outline-none focus:border-blue-500 focus:bg-white"
                        />
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            disabled={submittingId === item.handoffId}
                            onClick={() => void handleReviewHandoff(item.handoffId!, 'PASS')}
                            className="flex-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-[11.5px] font-medium text-white hover:bg-emerald-700 disabled:opacity-40 cursor-pointer"
                          >
                            通过验收
                          </button>
                          <button
                            type="button"
                            disabled={submittingId === item.handoffId}
                            onClick={() => void handleReviewHandoff(item.handoffId!, 'FAIL')}
                            className="flex-1 rounded-xl border border-rose-200 bg-rose-50 px-3 py-1.5 text-[11.5px] font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-40 cursor-pointer"
                          >
                            退回返工
                          </button>
                        </div>
                      </div>
                    )}

                    {item.traceId && (
                      <details className="pt-1">
                        <summary className="cursor-pointer text-[11px] text-slate-400 hover:text-slate-600">
                          诊断追踪信息
                        </summary>
                        <div className="mt-1 flex items-center justify-between rounded-lg bg-slate-50 px-2 py-1 font-mono text-[10.5px] text-slate-500">
                          <span className="truncate">{item.traceId}</span>
                          <button
                            type="button"
                            onClick={() => void handleCopyTrace(item.traceId!)}
                            className="ml-2 shrink-0 font-sans text-[10.5px] font-medium text-blue-600 hover:underline cursor-pointer"
                          >
                            {copiedTrace === item.traceId ? '已复制' : '复制'}
                          </button>
                        </div>
                      </details>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section
          className={
            wideLayout
              ? 'lg:col-span-5 space-y-2.5'
              : 'space-y-2 border-t border-slate-100 pt-4'
          }
        >
          <h3 className="text-[12px] font-semibold uppercase tracking-wide text-slate-500">
            最近跨 Agent 交接（{handoffs.length}）
          </h3>
          {handoffs.length === 0 ? (
            <div className="rounded-2xl border border-dashed border-slate-200 bg-white/50 px-4 py-8 text-center text-[12px] text-slate-400">
              暂无跨 Agent 交接记录
            </div>
          ) : (
            <ul className="m-0 flex list-none flex-col gap-2 p-0">
              {handoffs.map((ho) => {
                const statusInfo = HANDOFF_STATUS_LABEL[ho.status] || {
                  label: ho.status,
                  cls: 'bg-slate-100 text-slate-600',
                };
                return (
                  <li
                    key={ho.id}
                    className="rounded-xl border border-slate-200/75 bg-white/75 px-3 py-2.5"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[11.5px] font-medium text-slate-700">
                        {ho.fromProfileId} → {ho.toProfileId}
                      </span>
                      <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-semibold ${statusInfo.cls}`}>
                        {statusInfo.label}
                      </span>
                    </div>
                    <p className="mt-1 truncate text-[12px] font-medium text-slate-900">
                      {ho.title}
                    </p>
                    {ho.review?.summary && (
                      <p className="mt-0.5 line-clamp-2 text-[11px] text-slate-500">
                        验收：{ho.review.summary}
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
};

interface SupervisionDrawerProps {
  open: boolean;
  profileId: string;
  data: SupervisionPayload | null;
  loading: boolean;
  onRefresh: () => void;
  onClose: () => void;
}

export const SupervisionDrawer: React.FC<SupervisionDrawerProps> = ({
  open,
  profileId,
  data,
  loading,
  onRefresh,
  onClose,
}) => {
  if (!open) return null;

  return (
    <SideDrawer
      open={open}
      onClose={onClose}
      ariaLabel="待处理与跨 Agent 交接中心"
      drawerId="supervision"
      widthClassName="w-[400px] max-w-[92vw]"
      zIndexClassName="z-50"
      bodyClassName="flex-1 overflow-y-auto px-5 py-4 space-y-5"
      header={
        <div className="flex items-center justify-between border-b border-slate-100 px-5 py-3.5 shrink-0">
          <div>
            <h2 className="text-[15px] font-semibold text-slate-900">
              待处理中心
            </h2>
            <p className="mt-0.5 text-[11.5px] text-slate-500">
              汇总当前 Agent（{profileId}）需要你拍板的审批、交接提问与验收项。
            </p>
          </div>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={onRefresh}
              disabled={loading}
              aria-label="刷新待处理列表"
              className="grid h-8 w-8 place-items-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]">refresh</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭待处理抽屉"
              className="grid h-8 w-8 place-items-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 cursor-pointer"
            >
              <span className="material-symbols-outlined text-[18px]">close</span>
            </button>
          </div>
        </div>
      }
    >
      <SupervisionPanel
        profileId={profileId}
        data={data}
        loading={loading}
        onRefresh={onRefresh}
        onClose={onClose}
      />
    </SideDrawer>
  );
};

export default SupervisionDrawer;
