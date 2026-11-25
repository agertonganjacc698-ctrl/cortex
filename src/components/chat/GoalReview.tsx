import { useState } from 'react';

export interface GoalReviewCheck {
  id: string;
  description: string;
  status: string;
  expected?: unknown;
  actual?: unknown;
  evidence?: string;
}

export function needsGoalReview(run: {
  mode: string;
  status: string;
  autoStart?: boolean;
  goalExecutionScope?: unknown;
  verification?: { checks?: GoalReviewCheck[] } | null;
}): boolean {
  return run.mode === 'goal' && run.status === 'awaiting_review' &&
    (run.autoStart === true || Boolean(run.goalExecutionScope)) &&
    Boolean(run.verification?.checks?.some((check) => check.status === 'manual'));
}

export function GoalReview({ checks, busy, error, onReview }: {
  checks: GoalReviewCheck[];
  busy: boolean;
  error: string | null;
  onReview: (approved: boolean, note: string) => void;
}) {
  const [note, setNote] = useState('');
  return (
    <section aria-label="目标人工验收" className="my-2 rounded-xl border border-violet-200 bg-violet-50/50 p-3 text-xs text-slate-700">
      <details open>
        <summary className="cursor-pointer font-semibold text-violet-700">查看验收标准与证据</summary>
        <ul className="mt-2 space-y-2">
          {checks.map((check, index) => (
            <li key={`${check.id}-${index}`} className="break-words">
              <span className="font-medium">{check.description}</span>
              <span className="ml-1 text-slate-500">{check.status === 'manual' ? '待人工判断' : check.status === 'passed' ? '已通过' : check.status === 'failed' ? '未通过' : check.status}</span>
              {check.expected != null && <p>预期：{String(check.expected)}</p>}
              {check.actual != null && <p>结果：{String(check.actual)}</p>}
              {check.evidence && <p>证据：{check.evidence}</p>}
            </li>
          ))}
        </ul>
      </details>
      <label className="mt-2 block">
        <span>验收说明（通过必填，驳回建议填写）</span>
        <textarea aria-label="验收说明" value={note} onChange={(event) => setNote(event.target.value)} rows={2} className="mt-1 w-full resize-y rounded-lg border border-slate-200 bg-white px-2 py-1" />
      </label>
      <div className="mt-2 flex gap-2">
        <button type="button" disabled={busy || !note.trim()} onClick={() => onReview(true, note.trim())} className="rounded-lg bg-emerald-600 px-3 py-1 font-semibold text-white disabled:opacity-40">验收通过</button>
        <button type="button" disabled={busy} onClick={() => onReview(false, note.trim())} className="rounded-lg border border-rose-200 bg-white px-3 py-1 font-semibold text-rose-600 disabled:opacity-40">驳回</button>
      </div>
      <p className="mt-1 text-slate-500">驳回后目标会停在阻塞状态，可修正后使用目标状态条继续。</p>
      {error && <p role="alert" className="mt-1 text-rose-700">{error}</p>}
    </section>
  );
}
