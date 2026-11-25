import React, { useState } from 'react';

export type EffectResolution = 'completed' | 'not_applied' | 'uncertain';
export interface EffectRun {
  id: string;
  sessionId: string;
  status: string;
  goal?: { version?: number };
  plan?: null | { version: number; tasks: Array<{ id: string; title: string; action?: { id: string; attempt?: number; effect?: string } }> };
  verificationActions?: Array<{ id: string; criterionId: string; attempt: number; effect: string; command?: string }>;
}
export interface EffectReviewInput {
  sessionId: string;
  taskId?: string;
  criterionId?: string;
  actionId: string;
  attempt: number;
  planVersion: number;
  goalVersion: number;
  resolution: EffectResolution;
}

export function RunEffectReview({ run, onReview }: {
  run: EffectRun;
  onReview: (input: EffectReviewInput) => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  if (!['paused', 'blocked', 'pending_approval'].includes(run.status) || !run.plan) return null;
  const task = run.plan.tasks.find((item) => item.action?.effect === 'unknown');
  const verification = run.verificationActions?.find((item) => item.effect === 'unknown');
  const action = task?.action || verification;
  if (!action || !action.id || typeof action.attempt !== 'number') return null;
  const submit = async (resolution: EffectResolution) => {
    setBusy(true);
    setError('');
    try {
      await onReview({ sessionId: run.sessionId, ...(task ? { taskId: task.id } : { criterionId: verification!.criterionId }),
        actionId: action.id, attempt: action.attempt!, planVersion: run.plan!.version,
        goalVersion: run.goal?.version || 1, resolution });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '核对失败，请刷新后重试。');
    } finally { setBusy(false); }
  };
  return <section aria-label="核对执行结果" className="my-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-950">
    <p className="font-semibold">执行结果未知，请先核对实际效果</p>
    <p className="mt-1 break-words">{task ? `步骤：${task.title}` : `验收命令：${verification?.command || verification?.criterionId}`}</p>
    <p className="mt-1">只有确认整步完成或确认没有执行时才选择对应选项；核对后仍需手动继续。</p>
    <div className="mt-2 flex flex-wrap gap-2">
      <button type="button" disabled={busy} onClick={() => void submit('completed')} className="rounded border border-amber-500 bg-white px-2 py-1 disabled:opacity-50">{task ? '这一步已完成' : '命令已执行，转人工验收'}</button>
      <button type="button" disabled={busy} onClick={() => void submit('not_applied')} className="rounded border border-amber-500 bg-white px-2 py-1 disabled:opacity-50">确认没有执行，允许重试</button>
      <button type="button" disabled={busy} onClick={() => void submit('uncertain')} className="rounded border border-amber-500 bg-white px-2 py-1 disabled:opacity-50">仍不确定，保持暂停</button>
    </div>
    {error && <p role="alert" className="mt-2">{error}</p>}
  </section>;
}
