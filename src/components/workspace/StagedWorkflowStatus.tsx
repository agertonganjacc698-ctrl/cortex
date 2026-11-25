import { coreFetch } from '../../lib/coreAuth';
import { useEffect, useState } from 'react';
import {
  WORKBENCH_BASE, WORKBENCH_HEADERS, workbenchError, workbenchJson, workbenchQuery,
} from '../../lib/workbench';
import {
  STAGED_STAGE_STATUS_META, STAGED_TASK_STATUS_META, STAGED_WORKFLOW_STATUS_META,
  normalizeStagedWorkflows, stagedActiveTasks, stagedConcurrency, stagedCurrentStage,
  stagedPollDelay, stagedUpdatedAtLabel, stagedVersionLabel, stagedWorkflowScopeKey,
  stagedWorkflowsUrl, type StagedStatusMeta, type StagedWorkflow,
} from './stagedWorkflow';

const sectionClass = 'space-y-2 border-t border-slate-200/70 py-3';
const headingClass = 'text-xs font-semibold text-slate-800';
const chipClass = 'shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-semibold';

function StatusChip({ meta }: { meta: StagedStatusMeta }) {
  return <span className={`${chipClass} ${meta.tone}`}>{meta.label}</span>;
}

function WorkflowCard({ workflow, open, detailId, onToggle }: {
  workflow: StagedWorkflow; open: boolean; detailId: string; onToggle: () => void;
}) {
  const status = STAGED_WORKFLOW_STATUS_META[workflow.status];
  const stage = stagedCurrentStage(workflow);
  const active = stagedActiveTasks(workflow);
  const concurrency = stagedConcurrency(workflow);
  const summary: string[] = [];
  if (stage) summary.push(`当前阶段：${stage.label || stage.id}`);
  else if (workflow.status === 'RUNNING') summary.push('当前阶段未报告');
  const running: string[] = [];
  if (concurrency.workers) running.push(`${concurrency.workers} 个工作进程执行中`);
  if (concurrency.reviewers) running.push(`${concurrency.reviewers} 个审核进程中`);
  if (running.length) summary.push(running.join(' · '));
  else if (workflow.status === 'RUNNING') summary.push('当前没有执行中的任务');
  const activeTitles = active.map((task) =>
    `${task.status === 'RUNNING' ? '执行' : '审核'} ${task.taskTitle || task.taskId}`).join(' · ');

  return (
    <article aria-label={`阶段协作 ${workflow.title || workflow.id}`}
      className="space-y-2 rounded-xl border border-slate-200/80 bg-white/70 p-2">
      <button type="button" aria-expanded={open} aria-controls={detailId}
        className="flex w-full items-start gap-2 text-left focus-visible:outline-blue-500"
        onClick={onToggle}>
        <span className={`${chipClass} mt-0.5 ${status.tone}`}>{status.label}</span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-xs font-semibold text-slate-800" title={workflow.title || workflow.id}>
            {workflow.title || workflow.id}
          </span>
          {summary.length > 0 && (
            <span className="mt-0.5 block text-[11px] leading-relaxed text-slate-600">{summary.join(' · ')}</span>
          )}
          {activeTitles && (
            <span className="mt-0.5 block truncate text-[11px] text-slate-600" title={activeTitles}>{activeTitles}</span>
          )}
        </span>
        <span className="shrink-0 text-[11px] font-medium text-blue-700">{open ? '收起' : '详情'}</span>
      </button>
      {workflow.artifacts.length > 0 && (
        <p className="px-1 text-[11px] leading-relaxed text-slate-600">
          已验证产物：
          {workflow.artifacts.map((artifact, index) => (
            <span key={`${artifact.key}@${artifact.version}-${index}`}>
              {index > 0 ? '、' : ''}
              <span className="font-mono text-slate-800">{stagedVersionLabel(artifact)}</span>
            </span>
          ))}
        </p>
      )}
      <div id={detailId} hidden={!open} className="space-y-2 border-t border-slate-200/70 pt-2">
        {workflow.stages.map((item) => {
          const stageStatus = STAGED_STAGE_STATUS_META[item.status];
          return (
            <div key={item.id} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="min-w-0 truncate text-xs font-medium text-slate-800" title={item.label || item.id}>
                  {item.label || item.id}
                </span>
                <StatusChip meta={stageStatus} />
              </div>
              {item.tasks.map((task) => {
                const taskStatus = STAGED_TASK_STATUS_META[task.status];
                return (
                  <div key={task.id} className="rounded-lg bg-white/80 px-2 py-1.5 ring-1 ring-slate-200/70">
                    <div className="flex items-start justify-between gap-2">
                      <span className="min-w-0">
                        <span className="block truncate text-xs font-medium text-slate-800" title={task.title || task.id}>
                          {task.title || task.id}
                        </span>
                      </span>
                      <StatusChip meta={taskStatus} />
                    </div>
                    {(task.workerProfileId || task.reviewerProfileId) && (
                      <p className="mt-0.5 text-[11px] text-slate-600">
                        {[task.workerProfileId && `执行 · ${task.workerProfileId}`,
                          task.reviewerProfileId && `审核 · ${task.reviewerProfileId}`].filter(Boolean).join(' · ')}
                      </p>
                    )}
                    <p className="mt-0.5 text-[11px] text-slate-600">
                      {task.required ? '必需' : '可选'} · 尝试 {task.attempts} 次
                    </p>
                    {task.note && (
                      <p className="whitespace-pre-wrap break-words text-[11px] text-slate-600">{task.note}</p>
                    )}
                    <p className="break-words text-[11px] text-slate-600">
                      输入：
                      {task.inputs.length > 0
                        ? <span className="font-mono text-slate-800">{task.inputs.map(stagedVersionLabel).join('、')}</span>
                        : '无'}
                    </p>
                    <p className="break-words text-[11px] text-slate-600">
                      {task.status === 'VERIFIED' ? '产出' : '目标产物'}：
                      <span className="font-mono text-slate-800">{stagedVersionLabel(task.output)}</span>
                    </p>
                  </div>
                );
              })}
              {!item.tasks.length && <p className="text-[11px] text-slate-500">此阶段没有任务。</p>}
            </div>
          );
        })}
        {!workflow.stages.length && <p className="text-[11px] text-slate-500">还没有阶段信息。</p>}
      </div>
      <p className="px-1 text-[11px] text-slate-500">
        <time dateTime={workflow.updatedAt} title={workflow.updatedAt}>
          {stagedUpdatedAtLabel(workflow.updatedAt)}
        </time>
      </p>
    </article>
  );
}

/**
 * Read-only Project Activity surface for staged collaboration. It reports only
 * the metadata returned by the workbench GET endpoint; it never starts work,
 * gates model output or invents progress.
 */
export function StagedWorkflowStatus({ profileId, sessionId, projectId, rootDir, active }: {
  profileId: string; sessionId: string; projectId?: string; rootDir: string; active: boolean;
}) {
  const scopeKey = stagedWorkflowScopeKey({ profileId, sessionId, projectId, workspacePath: rootDir });
  const [feed, setFeed] = useState<{ key: string; workflows: StagedWorkflow[] }>();
  const [failure, setFailure] = useState<{ key: string; message: string }>();
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const workflows = feed && feed.key === scopeKey ? feed.workflows : undefined;
  const error = failure && failure.key === scopeKey ? failure.message : '';

  useEffect(() => {
    if (!active || !sessionId || !rootDir) return;
    const query = workbenchQuery({ profileId, sessionId, projectId, workspacePath: rootDir });
    const url = stagedWorkflowsUrl(WORKBENCH_BASE, query);
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let inFlight: AbortController | null = null;
    let failures = 0;
    const isVisible = () => document.visibilityState !== 'hidden';

    function schedule() {
      clearTimeout(timer);
      if (cancelled || !isVisible()) return;
      timer = setTimeout(() => { void read(); }, stagedPollDelay(failures));
    }

    async function read() {
      if (cancelled || inFlight || !isVisible()) return;
      const request = new AbortController();
      inFlight = request;
      let timedOut = false;
      const timeout = setTimeout(() => { timedOut = true; request.abort(); }, 8000);
      try {
        const response = await coreFetch(url, {
          headers: WORKBENCH_HEADERS, cache: 'no-store', signal: request.signal,
        });
        const payload = await workbenchJson<unknown>(response, '无法读取阶段协作状态');
        const next = normalizeStagedWorkflows(payload);
        if (!next) throw new Error('阶段协作状态响应无效。');
        if (cancelled || request.signal.aborted) return;
        setFeed({ key: scopeKey, workflows: next });
        setFailure(undefined);
        failures = 0;
      } catch (reason) {
        if (cancelled || (!timedOut && request.signal.aborted)) return;
        failures += 1;
        setFailure({
          key: scopeKey,
          message: timedOut ? '阶段协作状态读取超时。' : workbenchError(reason),
        });
      } finally {
        clearTimeout(timeout);
        if (inFlight === request) inFlight = null;
        if (!cancelled) schedule();
      }
    }

    function wake() {
      if (!isVisible()) {
        clearTimeout(timer);
        inFlight?.abort();
        return;
      }
      clearTimeout(timer);
      if (!inFlight) void read();
    }

    void read();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('focus', wake);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      inFlight?.abort();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('focus', wake);
    };
  }, [active, profileId, sessionId, projectId, rootDir, scopeKey]);

  const loading = !workflows && !error;
  return (
    <section className={sectionClass} aria-label="阶段协作">
      <div className="flex items-center justify-between gap-2">
        <h2 className={headingClass}>阶段协作</h2>
      </div>
      {!sessionId && <p className="text-xs text-slate-600">打开一条对话后显示阶段协作。</p>}
      {sessionId && !rootDir && <p className="text-xs text-slate-600">正在读取当前工作区…</p>}
      {rootDir && sessionId && loading && (
        <p role="status" className="text-xs text-slate-600">正在读取阶段协作…</p>
      )}
      {rootDir && sessionId && error && !workflows && (
        <>
          <p role="status" className="text-xs text-slate-600">{error}</p>
          <p className="text-[11px] text-slate-500">将自动重试。</p>
        </>
      )}
      {workflows && (
        <>
          {workflows.length > 0 ? workflows.map((workflow, index) => {
            const detailId = `staged-workflow-detail-${index}`;
            const open = expanded[workflow.id] ?? (index === 0 || workflow.status === 'RUNNING');
            return (
              <WorkflowCard key={workflow.id} workflow={workflow} open={open} detailId={detailId}
                onToggle={() => setExpanded((previous) => ({ ...previous, [workflow.id]: !open }))} />
            );
          }) : <p className="text-xs text-slate-600">还没有分阶段协作记录。</p>}
          {error && (
            <>
              <p role="status" className="text-[11px] text-slate-600">{error}</p>
              <p className="text-[11px] text-slate-500">显示上次读取的状态，正在自动重试。</p>
            </>
          )}
        </>
      )}
    </section>
  );
}
