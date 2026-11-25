/**
 * Cortex Kanban goal coordinator — binds goal-mode cards to durable Run records.
 *
 * The Kanban board never executes goal work itself. A goal card is linked to
 * exactly one Run (one live binding) that is created with:
 *   - the card's explicit assignee Profile (the executing identity),
 *   - the card's canonical workspace path,
 *   - the card's user-owned acceptance criteria (never supplied by the worker),
 *   - a stable per-card session id so retries/restarts re-attach instead of
 *     creating a competing Run.
 *
 * This module only OBSERVES Run outcomes. It never approves a plan, never
 * relaxes acceptance and never marks a card done unless the Run is completed,
 * explicitly authorized at the current plan version, and its verification has
 * passed with zero failed/manual checks. Manual acceptance stays a Run review
 * action performed by the user; card completion follows the Run's completed
 * state.
 *
 * Card status mapping (goal_state is the precise Run state):
 *   planning / pending_approval -> blocked (needs_input, actionable: approve)
 *   running / verifying         -> running (coordinator holds the lease)
 *   awaiting_review             -> review  (actionable: manual review)
 *   paused                      -> blocked (needs_input, actionable: resume)
 *   blocked / failed            -> blocked (transient, actionable: retry)
 *   cancelled                   -> blocked (needs_input, actionable: reopen)
 *   completed + valid evidence  -> done (only through store.finalizeGoal)
 *   completed + invalid evidence-> blocked (invalid_completion; never done)
 */

import path from 'node:path';
import {
  createRunRecord,
  appendPlanVersion,
  refreshRunProgress,
} from './run-store.mjs';
import { KanbanError } from './kanban-store.mjs';

/** Run statuses after which reopen is required before another attempt. */
export const GOAL_TERMINAL_RUN_STATUSES = Object.freeze(['completed', 'cancelled']);

const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000;
const DEFAULT_SYNC_INTERVAL_MS = 2_000;

function iso() {
  return new Date().toISOString();
}

function truncate(value, max = 1000) {
  const text = String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function isTerminalRunStatus(status) {
  return GOAL_TERMINAL_RUN_STATUSES.includes(String(status || ''));
}

function canonicalPath(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  try {
    return path.resolve(text);
  } catch {
    return text;
  }
}

function verificationSummary(verification) {
  const checks = Array.isArray(verification?.checks) ? verification.checks : [];
  return {
    status: verification?.status ?? null,
    checks: checks.length,
    passed: checks.filter((check) => check.status === 'passed').length,
    failed: checks.filter((check) => check.status === 'failed').length,
    manual: checks.filter((check) => check.status === 'manual').length,
  };
}

function runStopMessage(run) {
  return (
    run?.error ||
    run?.stopReason?.message ||
    (run?.status ? `run ${run.status}` : null)
  );
}

function acceptanceLines(task) {
  const criteria = Array.isArray(task?.goal_acceptance) ? task.goal_acceptance : [];
  return criteria
    .map((criterion) => {
      if (typeof criterion === 'string') return criterion.trim();
      if (criterion && typeof criterion === 'object') {
        const description = String(
          criterion.description || criterion.text || criterion.title || ''
        ).trim();
        const type = criterion.type ? ` [${criterion.type}]` : '';
        return description ? `${description}${type}` : '';
      }
      return '';
    })
    .filter(Boolean);
}

function buildGoalPrompt(task) {
  const criteria = acceptanceLines(task);
  return [
    '你是 Cortex Kanban 目标卡片的目标执行器。',
    `卡片：${task.id} · ${task.title || '(untitled)'}`,
    task.body ? `卡片说明：\n${String(task.body).slice(0, 8000)}` : '',
    criteria.length > 0
      ? `用户定义的验收条件（必须原样保留，不得降低标准）：\n${criteria
          .map((line) => `- ${line}`)
          .join('\n')}`
      : '',
    '',
    '要求：',
    '- 直接完成卡片描述的目标，并给出可核对的证据（路径、命令输出、测试结果）。',
    '- 不要访问其他 Profile、其他卡片或用户凭据；不要修改验收条件。',
    '- 卡片是否完成由 Cortex 根据 Run 的验收结果登记；不要自行声称完成。',
    '- 无法完成时说明阻塞原因和继续所需的最小条件。',
  ]
    .filter(Boolean)
    .join('\n');
}

function stableSessionId(boardProfileId, taskId) {
  return `kanban:${boardProfileId}:${taskId}`;
}

function summarizeRunResult(run) {
  const parts = [
    run?.stopReason?.message || 'Run 验收通过',
    `plan v${run?.approvedPlanVersion ?? run?.plan?.version ?? '?'}`,
  ];
  const summary = verificationSummary(run?.verification);
  if (summary.checks > 0) {
    parts.push(`验收 ${summary.passed}/${summary.checks} 通过`);
  }
  return parts.join('；');
}

/**
 * Build the Core -> G2 adapter. G2's exact contract is
 * `checkRunAuthorization(run, { workspacePath })`; the coordinator calls the
 * injected function with a plain workspace string, so this adapter is the one
 * place that bridges the two shapes. Missing G2 support returns null and the
 * coordinator fails closed.
 */
export function makeG2CompletedRunAuthorizer(checkRunAuthorization) {
  if (typeof checkRunAuthorization !== 'function') return null;
  return (run, workspacePath) =>
    checkRunAuthorization(run, { workspacePath });
}

/**
 * @param {object} options
 * @param {ReturnType<import('./kanban-store.mjs').createKanbanStore>} options.store
 * @param {ReturnType<import('./run-store.mjs').createRunStore>} options.runStore
 * @param {string} options.boardProfileId
 * @param {(profileId: string) => object} options.resolveProfile
 * @param {(runId: string) => void} [options.schedulePlanGeneration]
 * @param {(run: object, workspacePath: string) =>
 *   boolean | string | {ok?: boolean, authorized?: boolean, valid?: boolean, allowed?: boolean, reason?: string, error?: string}
 * } [options.authorizeCompletedRun] G2 authorization gate. Optional at the
 *   module seam, but completion fails closed when it is absent or ambiguous.
 * @param {() => number} [options.now]
 */
export function createKanbanGoalCoordinator(options = {}) {
  const {
    store,
    runStore,
    boardProfileId,
    resolveProfile,
    schedulePlanGeneration = null,
    authorizeCompletedRun = null,
    now: nowOption,
  } = options;

  if (
    authorizeCompletedRun !== null &&
    typeof authorizeCompletedRun !== 'function'
  ) {
    throw new Error('authorizeCompletedRun must be a function when provided');
  }

  if (!store || typeof store.getTask !== 'function' || typeof store.linkGoalRun !== 'function') {
    throw new Error('createKanbanGoalCoordinator requires a kanban store with goal APIs');
  }
  if (!runStore || typeof runStore.getRun !== 'function') {
    throw new Error('createKanbanGoalCoordinator requires a run store');
  }
  if (typeof resolveProfile !== 'function') {
    throw new Error('createKanbanGoalCoordinator requires resolveProfile');
  }

  const now = typeof nowOption === 'function' ? nowOption : () => Date.now();

  let timer = null;
  let lastSyncAt = null;
  let lastError = null;
  let syncing = false;

  function ownerFor(runId) {
    return `goal:${runId}`;
  }

  function appendEvent(taskId, kind, payload) {
    try {
      store.appendEvent(taskId, kind, payload);
    } catch {
      // Event logging is diagnostic; it must not change the card outcome.
    }
  }

  function goalCard(taskId) {
    const task = store.getTask(taskId);
    if (!task) {
      throw new KanbanError(`unknown task ${taskId}`, 'unknown_task', { taskId });
    }
    if (!task.goal_mode) {
      throw new KanbanError('card is not a goal card', 'not_goal_card', { taskId });
    }
    return task;
  }

  /**
   * Binding identity is what prevents a late Run result or a different
   * Profile/workspace from driving this card. Any mismatch is an explicit
   * rejection, never an auto-repair.
   */
  function assertGoalBinding(task, run) {
    if (!task?.goal_mode) {
      throw new KanbanError('card is not a goal card', 'not_goal_card', {
        taskId: task?.id,
      });
    }
    if (!run) {
      throw new KanbanError('linked evaluation run is missing', 'goal_run_missing', {
        taskId: task.id,
        runId: task.goal_run_id,
      });
    }
    if (String(task.goal_run_id || '') !== String(run.id || '')) {
      throw new KanbanError('card is linked to a different evaluation run', 'goal_run_conflict', {
        taskId: task.id,
        runId: run.id,
        linkedRunId: task.goal_run_id,
      });
    }
    if (String(task.goal_run_profile || '') !== String(run.profileId || '')) {
      throw new KanbanError('evaluation run Profile does not match the card', 'goal_identity_mismatch', {
        taskId: task.id,
        field: 'profile',
        expected: task.goal_run_profile,
        actual: run.profileId,
      });
    }
    if (task.assignee && String(run.profileId || '') !== String(task.assignee)) {
      throw new KanbanError('evaluation run Profile is not the explicit card assignee', 'goal_identity_mismatch', {
        taskId: task.id,
        field: 'assignee',
        expected: task.assignee,
        actual: run.profileId,
      });
    }
    if (canonicalPath(task.goal_workspace_path) !== canonicalPath(run.workspacePath)) {
      throw new KanbanError('evaluation run workspace does not match the card', 'goal_identity_mismatch', {
        taskId: task.id,
        field: 'workspace',
        expected: task.goal_workspace_path,
        actual: run.workspacePath,
      });
    }
  }

  /**
   * G2 owns the authorization contract (criteria fingerprint, permission mode,
   * workspace binding). K1 must not reimplement it; it only asks the injected
   * validator for an explicit decision. Missing/ambiguous decisions fail closed
   * so an old or forged Run can never produce a completed card.
   */
  function completionAuthorizationDecision(task, run) {
    if (typeof authorizeCompletedRun !== 'function') {
      return {
        ok: false,
        reason: 'Run authorization validator is not configured (fail closed)',
      };
    }
    let decision;
    try {
      decision = authorizeCompletedRun(
        run,
        task.goal_workspace_path || run.workspacePath || ''
      );
    } catch (error) {
      return {
        ok: false,
        reason: `Run authorization validation failed: ${error?.message || error}`,
      };
    }
    if (decision && typeof decision.then === 'function') {
      return {
        ok: false,
        reason: 'Run authorization validator returned a promise (fail closed)',
      };
    }
    if (decision === true) return { ok: true };
    if (decision === false) {
      return { ok: false, reason: 'Run authorization was rejected' };
    }
    if (typeof decision === 'string' && decision.trim()) {
      return { ok: false, reason: decision.trim() };
    }
    if (decision && typeof decision === 'object') {
      if (
        decision.ok === true ||
        decision.authorized === true ||
        decision.valid === true ||
        decision.allowed === true
      ) {
        return { ok: true };
      }
      const reason =
        decision.reason || decision.error || decision.message || null;
      return {
        ok: false,
        reason: reason
          ? String(reason)
          : 'Run authorization was rejected without a reason',
      };
    }
    return {
      ok: false,
      reason: 'Run authorization validator returned no explicit decision',
    };
  }

  /**
   * A completed Run is not enough: the completion must be authorized against
   * the current plan version and every acceptance check must have passed.
   */
  function completionEvidenceError(task, run) {
    if (!run || run.status !== 'completed') return 'run is not completed';
    if (!task.goal_run_id || task.goal_run_id !== run.id) {
      return 'run is not the card\'s current evaluation run';
    }
    const planVersion = Number(run.plan?.version);
    if (!Number.isInteger(planVersion) || planVersion < 1) {
      return 'run has no versioned plan';
    }
    const approved = Number(run.approvedPlanVersion);
    if (!Number.isInteger(approved) || approved !== planVersion) {
      return 'run has no approval for the current plan version';
    }
    const authorization = run.authorization;
    if (
      !authorization ||
      !Number.isInteger(Number(authorization.planVersion)) ||
      Number(authorization.planVersion) !== planVersion
    ) {
      return 'run completed without an explicit plan authorization';
    }
    if (!run.verification || !Array.isArray(run.verification.checks)) {
      return 'run has no acceptance verification';
    }
    const checks = run.verification.checks;
    if (checks.length === 0) {
      return 'run acceptance verification is empty';
    }
    if (run.verification.status !== 'passed') {
      return `run verification status is ${run.verification.status || 'missing'}, not passed`;
    }
    const failed = checks.filter((check) => check.status === 'failed').length;
    const manual = checks.filter((check) => check.status === 'manual').length;
    const notPassed = checks.filter((check) => check.status !== 'passed').length;
    if (failed > 0 || manual > 0 || notPassed > 0) {
      return `acceptance is not complete (failed=${failed}, manual=${manual}, notPassed=${notPassed})`;
    }
    if (String(run.profileId || '') !== String(task.goal_run_profile || '')) {
      return 'run Profile identity changed';
    }
    if (task.assignee && String(run.profileId || '') !== String(task.assignee)) {
      return 'run Profile is not the card assignee';
    }
    if (canonicalPath(run.workspacePath) !== canonicalPath(task.goal_workspace_path)) {
      return 'run workspace identity changed';
    }
    // G2 gate: must pass on the bound workspace before any completion receipt
    // (goal_completed event / done card) is created.
    const authorizationDecision = completionAuthorizationDecision(task, run);
    if (!authorizationDecision.ok) {
      return `Run authorization check failed: ${authorizationDecision.reason}`;
    }
    return null;
  }

  function targetForRun(task, run) {
    const verification = run.verification ?? null;
    const base = {
      runId: run.id,
      runStatus: run.status,
      state: run.status,
      planVersion:
        run.approvedPlanVersion === null || run.approvedPlanVersion === undefined
          ? null
          : Number(run.approvedPlanVersion),
      verification,
      eventPayload: {
        run_status: run.status,
        plan_version: run.plan?.version ?? null,
        approved_plan_version: run.approvedPlanVersion ?? null,
        verification: verification ? verificationSummary(verification) : null,
        stop_reason: run.stopReason?.code ?? null,
        message: truncate(runStopMessage(run), 500),
      },
    };

    switch (run.status) {
      case 'running':
      case 'verifying':
        return {
          ...base,
          status: 'running',
          claimOwner: ownerFor(run.id),
          owner: task.status === 'running' ? task.claim_lock : null,
          blockKind: null,
          blockSticky: 0,
          blockedFrom: null,
          error: null,
          eventKind: 'goal_state_changed',
          claimTtlMs: DEFAULT_CLAIM_TTL_MS,
        };
      case 'awaiting_review':
        return {
          ...base,
          status: 'review',
          blockKind: null,
          blockSticky: 0,
          blockedFrom: null,
          error: null,
          eventKind: 'goal_state_changed',
        };
      case 'paused':
        return {
          ...base,
          status: 'blocked',
          blockKind: 'needs_input',
          blockSticky: true,
          blockedFrom: 'ready',
          error: runStopMessage(run),
          eventKind: 'goal_state_changed',
        };
      case 'cancelled':
        return {
          ...base,
          status: 'blocked',
          blockKind: 'needs_input',
          blockSticky: true,
          blockedFrom: 'ready',
          error: runStopMessage(run) || 'cancelled',
          eventKind: 'goal_state_changed',
        };
      case 'blocked':
      case 'failed':
        return {
          ...base,
          status: 'blocked',
          blockKind: 'transient',
          blockSticky: true,
          blockedFrom: 'ready',
          error: runStopMessage(run),
          eventKind: 'goal_state_changed',
        };
      case 'planning':
      case 'pending_approval':
        return {
          ...base,
          status: 'blocked',
          blockKind: 'needs_input',
          blockSticky: true,
          blockedFrom: 'ready',
          error: null,
          eventKind: 'goal_state_changed',
        };
      default:
        return {
          ...base,
          state: 'invalid_completion',
          status: 'blocked',
          blockKind: 'transient',
          blockSticky: true,
          blockedFrom: 'ready',
          error: `unknown run status: ${run.status}`,
          eventKind: 'goal_state_invalid',
        };
    }
  }

  function blockWithError(task, runId, code, message) {
    try {
      return store.updateGoalRunState(task.id, {
        runId,
        runStatus: null,
        state: 'invalid_completion',
        status: 'blocked',
        blockKind: 'needs_input',
        blockSticky: true,
        blockedFrom: 'ready',
        error: message,
        eventKind: code,
        eventPayload: { code, message },
      });
    } catch {
      return store.getTask(task.id);
    }
  }

  function createLinkedRun(task, workspacePath, { owner = null, replaceTerminal = false } = {}) {
    let profile;
    try {
      profile = resolveProfile(task.assignee);
    } catch (error) {
      throw new KanbanError(
        `executing Profile ${task.assignee} is not available: ${error?.message || error}`,
        'goal_profile_unknown',
        { taskId: task.id, profile: task.assignee }
      );
    }
    const profileId = String(profile?.id || task.assignee);
    const workspace = canonicalPath(workspacePath);
    if (!workspace) {
      throw new KanbanError('goal card has no canonical workspace', 'invalid_workspace_path', {
        taskId: task.id,
      });
    }
    const criteria = Array.isArray(task.goal_acceptance) ? task.goal_acceptance : [];
    if (criteria.length === 0) {
      throw new KanbanError(
        'goal card has no user acceptance criteria',
        'invalid_goal_acceptance',
        { taskId: task.id }
      );
    }

    const record = createRunRecord({
      mode: 'goal',
      prompt: buildGoalPrompt(task),
      sessionId: stableSessionId(boardProfileId, task.id),
      profileId,
      goalName: task.title,
      goalDescription: task.body || task.title,
      expectedOutcome: acceptanceLines(task).join('\n'),
      successCriteria: criteria,
      workspacePath: workspace,
    });
    runStore.createRun(record);

    try {
      store.linkGoalRun(task.id, {
        runId: record.id,
        profile: profileId,
        workspacePath: workspace,
        owner,
        state: 'planning',
        replaceTerminal,
      });
    } catch (error) {
      try {
        runStore.updateRun(record.id, {
          status: 'cancelled',
          error: `Kanban link failed: ${error?.message || error}`,
          goal: {
            ...(record.goal || {}),
            status: 'cancelled',
          },
        });
      } catch {
        // Preserve the link error below.
      }
      throw error;
    }

    if (typeof schedulePlanGeneration === 'function') {
      try {
        schedulePlanGeneration(record.id);
      } catch (error) {
        try {
          runStore.updateRun(record.id, {
            status: 'failed',
            error: `planning could not start: ${error?.message || error}`,
            goal: {
              ...(record.goal || {}),
              status: 'failed',
            },
          });
        } catch {
          // The card mapping will report the failed Run below.
        }
        throw new KanbanError(
          `plan generation could not start: ${error?.message || error}`,
          'goal_plan_failed',
          { taskId: task.id, runId: record.id }
        );
      }
    }

    appendEvent(task.id, 'goal_run_created', {
      run_id: record.id,
      profile: profileId,
      workspace_path: workspace,
      plan_version: null,
      acceptance_count: criteria.length,
    });
    return {
      run: runStore.getRun(record.id) || record,
      reused: false,
      created: true,
      replaced: Boolean(replaceTerminal),
    };
  }

  /**
   * Idempotent: a card keeps its persisted Run across retries, dispatcher
   * ticks and process restarts. Only a terminal Run on an explicitly reopened
   * card is replaced (and the replacement is recorded as a new generation).
   */
  function ensureGoalRun(taskOrId, workspacePath, { owner = null } = {}) {
    const taskId = typeof taskOrId === 'string' ? taskOrId : taskOrId?.id;
    const task = goalCard(taskId);
    if (!task.assignee) {
      throw new KanbanError(
        'goal cards require an explicit executing Profile (assignee)',
        'invalid_input',
        { field: 'assignee', taskId: task.id }
      );
    }
    try {
      resolveProfile(task.assignee);
    } catch (error) {
      throw new KanbanError(
        `executing Profile ${task.assignee} is not available: ${error?.message || error}`,
        'goal_profile_unknown',
        { taskId: task.id, profile: task.assignee }
      );
    }
    if (!canonicalPath(workspacePath)) {
      throw new KanbanError('goal card has no canonical workspace', 'invalid_workspace_path', {
        taskId: task.id,
      });
    }

    if (task.goal_run_id) {
      const existing = runStore.getRun(task.goal_run_id);
      if (!existing) {
        // An explicitly reopened card may safely replace a link whose Run was
        // lost; a normal card must not silently spawn a competing Run.
        if (task.status === 'ready' && task.goal_state === 'reopened') {
          return createLinkedRun(task, workspacePath, {
            owner,
            replaceTerminal: true,
          });
        }
        throw new KanbanError('linked evaluation run is missing', 'goal_run_missing', {
          taskId: task.id,
          runId: task.goal_run_id,
        });
      }
      assertGoalBinding(task, existing);
      if (isTerminalRunStatus(existing.status)) {
        const explicitReopen =
          task.status === 'ready' && task.goal_state === 'reopened';
        if (!explicitReopen) {
          // Never create a competing run just because the old one ended.
          return { run: existing, reused: true, created: false, terminal: true };
        }
        return createLinkedRun(task, workspacePath, {
          owner,
          replaceTerminal: true,
        });
      }
      return { run: existing, reused: true, created: false, terminal: false };
    }

    return createLinkedRun(task, workspacePath, {
      owner,
      replaceTerminal: task.goal_state === 'reopened',
    });
  }

  /**
   * Reconcile one card with its linked Run. Never throws for identity or
   * missing-run failures unless throwOnError is set; those become diagnosable
   * blocked card states instead.
   */
  function syncTask(taskId, { throwOnError = false } = {}) {
    let task = store.getTask(taskId);
    if (!task || !task.goal_mode) return task;
    if (task.status === 'archived') return task;

    // A reopened card intentionally keeps the old terminal link until the
    // dispatcher claims it and ensureGoalRun replaces it. Do not let a late
    // sync re-complete the card from that old Run (or block it if the old link
    // is gone); the explicit reopen is the authority to start a new attempt.
    if (
      task.goal_state === 'reopened' &&
      (task.status === 'ready' || task.status === 'todo')
    ) {
      return task;
    }

    if (!task.goal_run_id) return task;

    const run = runStore.getRun(task.goal_run_id);
    if (!run) {
      if (throwOnError) {
        throw new KanbanError('linked evaluation run is missing', 'goal_run_missing', {
          taskId: task.id,
          runId: task.goal_run_id,
        });
      }
      return blockWithError(
        task,
        task.goal_run_id,
        'goal_run_missing',
        'linked evaluation run is missing; the card cannot be completed'
      );
    }

    try {
      assertGoalBinding(task, run);
    } catch (error) {
      if (throwOnError) throw error;
      return blockWithError(task, run.id, 'goal_identity_rejected', error.message);
    }

    if (run.status === 'completed') {
      if (task.status === 'done' && task.goal_state === 'completed') {
        return task;
      }
      const evidenceError = completionEvidenceError(task, run);
      if (evidenceError) {
        if (throwOnError) {
          throw new KanbanError(evidenceError, 'goal_evaluation_incomplete', {
            taskId: task.id,
            runId: run.id,
          });
        }
        return blockWithError(task, run.id, 'goal_completion_rejected', evidenceError);
      }
      try {
        const result = store.finalizeGoal(task.id, {
          runId: run.id,
          profile: run.profileId,
          workspacePath: run.workspacePath,
          planVersion: Number(run.approvedPlanVersion),
          verification: run.verification,
          owner: task.status === 'running' ? task.claim_lock : null,
          summary: run.stopReason?.message || 'Run acceptance passed',
          result: summarizeRunResult(run),
          eventPayload: {
            goal_state: 'completed',
            run_status: run.status,
            authorization_checked: true,
            authorization_mode:
              run.authorization?.permissionMode ??
              run.authorization?.permission_mode ??
              null,
          },
        });
        return result.task;
      } catch (error) {
        if (throwOnError) throw error;
        return blockWithError(task, run.id, 'goal_completion_rejected', error.message);
      }
    }

    const target = targetForRun(task, run);
    try {
      return store.updateGoalRunState(task.id, target);
    } catch (error) {
      if (throwOnError) throw error;
      return blockWithError(task, run.id, 'goal_state_rejected', error.message);
    }
  }

  function syncAll() {
    const at = now();
    const tasks = store
      .listTasks({ withLinks: false })
      .filter(
        (task) =>
          task.goal_mode &&
          task.goal_run_id &&
          task.status !== 'archived'
      );
    const synced = [];
    const errors = [];
    for (const task of tasks) {
      try {
        const updated = syncTask(task.id);
        synced.push({
          taskId: task.id,
          status: updated?.status ?? null,
          goalState: updated?.goal_state ?? null,
        });
      } catch (error) {
        errors.push({ taskId: task.id, error: error?.message || String(error) });
        blockWithError(task, task.goal_run_id, 'goal_sync_error', error?.message || String(error));
      }
    }
    lastSyncAt = at;
    lastError = errors.length > 0 ? errors[0].error : null;
    return { at, synced, errors };
  }

  function runForTask(taskId) {
    const task = store.getTask(taskId);
    if (!task || !task.goal_mode || !task.goal_run_id) return null;
    const run = runStore.getRun(task.goal_run_id);
    return run ? refreshRunProgress(run) : null;
  }

  /**
   * Explicit user retry. It may reset failed steps (which requires a fresh
   * approval) or resume an already approved plan. It never approves a plan.
   */
  function retryGoal(taskId) {
    const task = goalCard(taskId);
    if (!task.goal_run_id) {
      throw new KanbanError('goal card has no linked evaluation run', 'goal_run_missing', {
        taskId: task.id,
      });
    }
    let run = runStore.getRun(task.goal_run_id);
    if (!run) {
      throw new KanbanError('linked evaluation run is missing', 'goal_run_missing', {
        taskId: task.id,
        runId: task.goal_run_id,
      });
    }
    assertGoalBinding(task, run);
    if (isTerminalRunStatus(run.status)) {
      throw new KanbanError(
        'linked evaluation run has ended; reopen the card to start another evaluation',
        'goal_run_terminal',
        { taskId: task.id, runId: run.id, status: run.status }
      );
    }
    if (['running', 'planning', 'verifying'].includes(run.status)) {
      return {
        task: syncTask(task.id),
        run: refreshRunProgress(run),
        action: 'noop',
      };
    }
    if (run.status === 'awaiting_review') {
      // Manual acceptance must be closed explicitly through the Run review
      // endpoint; retry cannot bypass it.
      return {
        task: syncTask(task.id),
        run: refreshRunProgress(run),
        action: 'manual_review_pending',
      };
    }

    let action = 'awaiting_approval';
    let patched = null;

    if (!run.plan) {
      patched = runStore.updateRunIf(
        run.id,
        (current) =>
          !['running', 'planning', 'verifying', 'completed', 'cancelled'].includes(
            current.status
          ),
        {
          status: 'planning',
          planningHold: null,
          goal: { ...(run.goal || {}), status: 'planning' },
          stopReason: null,
          error: null,
        }
      );
      if (patched) {
        if (typeof schedulePlanGeneration !== 'function') {
          patched = runStore.updateRunIf(
            run.id,
            (current) => current.status === 'planning',
            {
              status: 'failed',
              error: 'plan generation is not available in this core',
              goal: { ...(run.goal || {}), status: 'failed' },
            }
          );
          action = 'noop';
        } else {
          try {
            schedulePlanGeneration(run.id);
            action = 'replanning';
          } catch (error) {
            patched = runStore.updateRunIf(
              run.id,
              (current) => current.status === 'planning',
              {
                status: 'failed',
                error: `plan generation could not start: ${error?.message || error}`,
                goal: { ...(run.goal || {}), status: 'failed' },
              }
            );
            action = 'noop';
          }
        }
      } else {
        action = 'noop';
      }
    } else {
      const failedTasks = (run.plan.tasks || []).filter((step) =>
        ['failed', 'cancelled'].includes(step.status)
      );
      if (failedTasks.length > 0) {
        const at = iso();
        const failedIds = new Set(failedTasks.map((step) => step.id));
        const tasks = (run.plan.tasks || []).map((step) =>
          failedIds.has(step.id)
            ? {
                ...step,
                status: 'pending',
                attempts: 0,
                error: null,
                needsRecheck: true,
                action: {
                  ...(step.action || {}),
                  status: 'reset',
                  finishedAt: at,
                  note: '用户重试；重新执行前先核对已有副作用',
                },
              }
            : step
        );
        const plan = {
          ...run.plan,
          version: (Number(run.plan.version) || 1) + 1,
          tasks,
          updatedAt: at,
        };
        patched = runStore.updateRunIf(
          run.id,
          (current) =>
            !['running', 'planning', 'verifying', 'completed', 'cancelled'].includes(
              current.status
            ) && current.plan?.version === run.plan.version,
          {
            plan,
            planHistory: appendPlanVersion(run, plan, 'Kanban 卡片重试：重置失败步骤'),
            approvedPlanVersion: null,
            authorization: null,
            verification: null,
            review: null,
            status: 'pending_approval',
            stopReason: null,
            error: null,
            goal: {
              ...(run.goal || {}),
              status: 'pending_approval',
              progress: 0,
            },
          }
        );
        action = patched ? 'reset_failed' : 'noop';
      } else {
        // G2: retry never re-uses or widens an existing authorization. The
        // user must approve this plan version again through the normal Run
        // approve API (which binds planVersion + permissionMode). Paused runs
        // can instead be resumed through the normal Run resume API.
        patched = runStore.updateRunIf(
          run.id,
          (current) =>
            ['paused', 'blocked', 'failed', 'pending_approval'].includes(
              current.status
            ),
          {
            status: 'pending_approval',
            planningHold: null,
            goal: { ...(run.goal || {}), status: 'pending_approval' },
            stopReason: null,
            error: null,
          }
        );
        action = patched ? 'awaiting_approval' : 'noop';
      }
    }

    if (patched) {
      appendEvent(task.id, 'goal_retry', {
        run_id: run.id,
        action,
        plan_version: patched.plan?.version ?? null,
        approved_plan_version: patched.approvedPlanVersion ?? null,
        needs_approval: patched.status === 'pending_approval',
      });
    }
    const latest = runStore.getRun(run.id) || patched || run;
    return {
      task: syncTask(task.id),
      run: latest ? refreshRunProgress(latest) : null,
      action,
    };
  }

  function reopenGoal(taskId, { reason = null, actor = 'user' } = {}) {
    const task = goalCard(taskId);
    const linked = task.goal_run_id ? runStore.getRun(task.goal_run_id) : null;
    const reopenable =
      task.status === 'done' ||
      task.goal_state === 'completed' ||
      task.goal_state === 'cancelled' ||
      task.goal_state === 'invalid_completion';

    if (!reopenable) {
      // Idempotent no-op once a reopen already produced a live attempt (or an
      // earlier reopen is waiting for the dispatcher). Never create a second
      // competing Run on a repeated call.
      if (task.goal_state === 'reopened' || (linked && !isTerminalRunStatus(linked.status))) {
        return {
          task,
          reopened: false,
          previousRunId: task.goal_run_id || null,
          run: linked ? refreshRunProgress(linked) : null,
        };
      }
      throw new KanbanError(
        'only a completed or cancelled goal card can be reopened',
        'goal_not_reopenable',
        { taskId: task.id, status: task.status, goalState: task.goal_state }
      );
    }

    const result = store.reopenGoal(task.id, { reason, actor });
    if (!result.reopened) {
      return {
        ...result,
        run: result.task?.goal_run_id
          ? refreshRunProgress(runStore.getRun(result.task.goal_run_id) || {})
          : null,
      };
    }

    // Replace the terminal Run immediately while the card is still ready. This
    // keeps the "one live binding" rule and avoids a dispatcher race where a
    // claimed card could try to replace the link while running.
    let created = null;
    try {
      const workspace = store.resolveWorkspace(result.task);
      created = ensureGoalRun(result.task.id, workspace.path, { owner: null });
      appendEvent(task.id, 'goal_reopened_run', {
        previous_run_id: result.previousRunId,
        run_id: created.run.id,
        generation: store.getTask(task.id)?.goal_generation ?? null,
      });
    } catch (error) {
      appendEvent(task.id, 'goal_reopen_failed', {
        previous_run_id: result.previousRunId,
        error: truncate(error?.message || error, 500),
      });
      return {
        task: store.getTask(task.id),
        reopened: true,
        previousRunId: result.previousRunId,
        run: null,
        error: error?.message || String(error),
      };
    }

    const synced = syncTask(task.id);
    return {
      task: synced,
      reopened: true,
      previousRunId: result.previousRunId,
      run: created?.run ? refreshRunProgress(runStore.getRun(created.run.id) || created.run) : null,
    };
  }

  function start({ intervalMs = DEFAULT_SYNC_INTERVAL_MS } = {}) {
    if (timer !== null) return status();
    const period = Math.max(250, Number(intervalMs) || DEFAULT_SYNC_INTERVAL_MS);
    timer = setInterval(() => {
      if (syncing) return;
      syncing = true;
      try {
        syncAll();
      } catch (error) {
        lastError = error?.message || String(error);
      } finally {
        syncing = false;
      }
    }, period);
    timer.unref?.();
    return status();
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    return status();
  }

  function status() {
    return {
      running: timer !== null,
      syncing,
      boardProfileId,
      lastSyncAt,
      lastError,
    };
  }

  return {
    ensureGoalRun,
    syncTask,
    syncAll,
    runForTask,
    retryGoal,
    reopenGoal,
    start,
    stop,
    status,
    // Exposed for focused tests and core diagnostics.
    completionEvidenceError,
    assertGoalBinding,
  };
}

export default createKanbanGoalCoordinator;
