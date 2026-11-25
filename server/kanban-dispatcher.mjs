/**
 * Cortex Kanban dispatcher — one periodic pass over a per-profile board.
 *
 * Adapted from Hermes Agent's `hermes_cli/kanban_db_dispatch.py` (MIT) for the
 * control flow (reclaim -> promote -> claim -> spawn, claim TTL, PID +
 * fingerprint crash detection, consecutive-failure breaker, per-profile cap).
 * The Python process/subprocess machinery is intentionally NOT copied: the
 * spawner is injected and Cortex runs cards through its existing run engine.
 *
 * Contract:
 *   createKanbanDispatcher({
 *     store,                 // createKanbanStore(...)
 *     spawnWorker,           // async (task, workspacePath) => pid | {pid,runId,startedAt}
 *     now, tickMs,           // clock + interval (default 60s)
 *     maxInProgress,         // global running cap (undefined = unlimited)
 *     maxInProgressPerProfile,
 *     failureLimit,          // consecutive failures before auto-block (default 2)
 *     claimTtlMs,            // claim lease (default 15 min)
 *     isWorkerAlive,         // optional (pid, fingerprint) => boolean
 *     crashGraceMs,          // optional grace before a dead fingerprint is reaped
 *     profileId,             // stable board Profile id (worktree binding scope)
 *     worktreeRoot,          // optional absolute managed root (default store.worktreeRoot)
 *     bindWorktree,          // optional binding injection seam (default helper)
 *   }) -> { tick, start, stop, status }
 *
 * Worktree cards are bound before any spawn. The scope is exactly
 * (board profileId, card id), so a retry/restart/review reuses one managed
 * worktree. Unbound legacy cards without `workspace_repo_root` and cards whose
 * binding fails are blocked with `needs_input` (never spawned, never deleted)
 * and reported in the tick result's additive `worktreeBlocked` array.
 *
 * `tick()` is async only because `spawnWorker` may be async. Every state
 * transition inside the store is synchronous and CAS-guarded, so overlapping
 * ticks cannot double-spawn; `tick()` additionally refuses to run concurrently
 * with itself.
 *
 * The dispatcher never kills workers. `stop()` only clears its timer; process
 * cleanup belongs to core/the run engine.
 *
 * `spawnWorker` receives `(task, workspacePathString)`. The task carries
 * `workspace_kind`, `branch`, `claim_lock`, `assignee` and `run_id`; core can
 * create the run row, then return `{ pid, runId, startedAt }`. `runId` is
 * written back to the card and the attempt row by the store.
 */

import os from 'node:os';
import { randomBytes } from 'node:crypto';
import {
  bindWorktree as bindWorktreeDefault,
  WorktreeBindingError,
  WORKTREE_BINDING_ERROR_CODES,
} from './worktree-binding.mjs';

export const DEFAULT_TICK_MS = 60 * 1000;
export const DEFAULT_FAILURE_LIMIT = 2;
export const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000;
export const MIN_TICK_MS = 250;

function integerOption(value, name, { min = null, allowNull = true } = {}) {
  if (value === undefined || value === null) {
    if (allowNull) return null;
    throw new Error(`${name} is required`);
  }
  const number = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(number) || (min !== null && number < min)) {
    throw new Error(`${name} must be an integer${min !== null ? ` >= ${min}` : ''}`);
  }
  return number;
}

function errorMessage(error) {
  if (error instanceof Error) return error.message || error.name;
  return String(error);
}

function normalizeSpawnResult(raw) {
  if (raw === undefined || raw === null) {
    return { pid: null, runId: null, workerStartedAt: null };
  }
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw <= 0) {
      throw new Error('spawnWorker returned an invalid pid');
    }
    return { pid: raw, runId: null, workerStartedAt: null };
  }
  if (typeof raw === 'string' && /^\d+$/.test(raw)) {
    return { pid: Number(raw), runId: null, workerStartedAt: null };
  }
  if (typeof raw === 'object') {
    const pidValue = raw.pid ?? raw.workerPid ?? null;
    let pid = null;
    if (pidValue !== null && pidValue !== undefined) {
      const parsed = Number(pidValue);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error('spawnWorker returned an invalid pid');
      }
      pid = parsed;
    }
    const runIdRaw = raw.runId ?? raw.run_id ?? null;
    const startedAtRaw =
      raw.startedAt ?? raw.workerStartedAt ?? raw.fingerprint ?? raw.startFingerprint ?? null;
    return {
      pid,
      runId: runIdRaw === null || runIdRaw === undefined ? null : String(runIdRaw),
      workerStartedAt:
        startedAtRaw === null || startedAtRaw === undefined ? null : String(startedAtRaw),
    };
  }
  throw new Error('spawnWorker must return a pid, an object, or null');
}

/**
 * @param {object} options
 * @param {ReturnType<import('./kanban-store.mjs').createKanbanStore>} options.store
 * @param {(task: object, workspacePath: string) => (number|object|null|Promise<number|object|null>)} options.spawnWorker
 * @param {() => number} [options.now]
 * @param {number} [options.tickMs]
 * @param {number|null} [options.maxInProgress]
 * @param {number|null} [options.maxInProgressPerProfile]
 * @param {number} [options.failureLimit]
 * @param {number} [options.claimTtlMs]
 * @param {(pid: number, fingerprint: string|null) => boolean} [options.isWorkerAlive]
 * @param {number} [options.crashGraceMs]
 * @param {(error: Error) => void} [options.onError]
 * @param {string} [options.owner]
 * @param {string} [options.profileId] Stable board Profile id used as the
 *   worktree binding scope half. Required to run worktree cards.
 * @param {string} [options.worktreeRoot] Absolute managed worktree root;
 *   defaults to `store.worktreeRoot`.
 * @param {Function} [options.bindWorktree] Injection seam for
 *   `bindWorktree(options)`; defaults to server/worktree-binding.mjs.
 */
export function createKanbanDispatcher(options = {}) {
  const {
    store,
    spawnWorker,
    now: nowOption,
    tickMs: tickMsOption,
    maxInProgress: maxInProgressOption,
    maxInProgressPerProfile: maxPerProfileOption,
    failureLimit: failureLimitOption,
    claimTtlMs: claimTtlOption,
    isWorkerAlive,
    crashGraceMs: crashGraceOption,
    onError,
    profileId: profileIdOption,
    worktreeRoot: worktreeRootOption,
    bindWorktree: bindWorktreeOption,
  } = options;

  if (!store || typeof store.claim !== 'function' || typeof store.recoverStale !== 'function') {
    throw new Error('createKanbanDispatcher requires a kanban store');
  }
  if (typeof spawnWorker !== 'function') {
    throw new Error('createKanbanDispatcher requires spawnWorker');
  }

  const now = typeof nowOption === 'function' ? nowOption : () => Date.now();
  const tickMs = Math.max(MIN_TICK_MS, integerOption(tickMsOption ?? DEFAULT_TICK_MS, 'tickMs', { min: 1, allowNull: false }));
  const maxInProgress = integerOption(maxInProgressOption, 'maxInProgress', { min: 0, allowNull: true });
  const maxInProgressPerProfile = integerOption(
    maxPerProfileOption,
    'maxInProgressPerProfile',
    { min: 0, allowNull: true }
  );
  const failureLimit = integerOption(failureLimitOption ?? DEFAULT_FAILURE_LIMIT, 'failureLimit', {
    min: 1,
    allowNull: false,
  });
  const claimTtlMs = integerOption(claimTtlOption ?? DEFAULT_CLAIM_TTL_MS, 'claimTtlMs', {
    min: 1,
    allowNull: false,
  });
  const crashGraceMs = integerOption(crashGraceOption ?? 0, 'crashGraceMs', {
    min: 0,
    allowNull: false,
  });
  const aliveProbe = typeof isWorkerAlive === 'function' ? isWorkerAlive : undefined;
  const owner =
    typeof options.owner === 'string' && options.owner.trim()
      ? options.owner.trim()
      : `dispatcher:${safeHostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;
  const reportError =
    typeof onError === 'function'
      ? onError
      : (error) => {
          // A background timer must not die silently. Core may replace this
          // callback with its own structured logger.
          console.error('[kanban-dispatcher] tick failed:', error);
        };

  // Worktree binding configuration. The stable board Profile id is one half
  // of the scope identity; the managed root is always explicit (defaulting to
  // the store's). Both are checked per card so a misconfigured dispatcher
  // fails closed instead of spawning inside a raw repository checkout.
  const stableProfileId =
    typeof profileIdOption === 'string' && profileIdOption.trim().length > 0
      ? profileIdOption
      : null;
  const managedWorktreeRoot =
    worktreeRootOption === undefined ? store.worktreeRoot ?? null : worktreeRootOption;
  const bindWorktree =
    bindWorktreeOption === undefined ? bindWorktreeDefault : bindWorktreeOption;
  const bindWorktreeInjectionInvalid =
    bindWorktreeOption !== undefined && typeof bindWorktreeOption !== 'function';

  let timer = null;
  let intervalMs = tickMs;
  let ticking = false;
  let lastTickAt = null;
  let lastResult = null;
  let lastError = null;

  function safeHostname() {
    try {
      return os.hostname() || 'unknown';
    } catch {
      return 'unknown';
    }
  }

  function perProfileCapacity() {
    return maxInProgressPerProfile === null ? null : maxInProgressPerProfile;
  }

  function worktreeConfigProblem() {
    if (bindWorktreeInjectionInvalid) {
      return 'the injected bindWorktree option is not a function';
    }
    if (!stableProfileId) {
      return 'the dispatcher has no stable board profileId';
    }
    if (typeof managedWorktreeRoot !== 'string' || !managedWorktreeRoot.trim()) {
      return 'the dispatcher has no managed worktreeRoot and store.worktreeRoot is unavailable';
    }
    return null;
  }

  /**
   * Fail-closed block for a worktree binding problem. Uses `store.block`
   * (never `recordSpawnFailure`) so configuration errors do not spend the
   * transient retry budget. Never throws out of a tick.
   */
  function blockWorktreeTask(claimed, code, reason, state) {
    try {
      store.block(claimed.id, {
        owner: claimed.claim_lock ?? owner,
        kind: 'needs_input',
        reason,
      });
    } catch (error) {
      try {
        reportError(error);
      } catch {
        // A broken reporter must not abort dispatch.
      }
    }
    state.worktreeBlocked.push({ taskId: claimed.id, code, reason });
  }

  function appendWorkspaceBound(claimed, binding) {
    if (typeof store.appendEvent !== 'function') return;
    try {
      store.appendEvent(
        claimed.id,
        'workspace_bound',
        {
          repo_root: binding.repoRoot ?? claimed.workspace_repo_root ?? null,
          base_ref: binding.baseRef ?? null,
          base_commit: binding.baseCommit ?? null,
          worktree_root: binding.worktreeRoot ?? null,
          worktree_path: binding.worktreePath,
          profile_id:
            binding.scope && binding.scope.profileId
              ? binding.scope.profileId
              : stableProfileId,
          created: Boolean(binding.created),
          reused: Boolean(binding.reused),
          recovered: Boolean(binding.recovered),
        },
        claimed.current_run_id ?? null
      );
    } catch {
      // Binding already succeeded; a diagnostic event must not undo it.
    }
  }

  /**
   * Bind the claimed worktree card to its managed worktree. Returns the helper
   * result, or null after blocking the card with an actionable reason.
   */
  function bindClaimedWorktree(claimed, state) {
    const configProblem = worktreeConfigProblem();
    if (configProblem) {
      blockWorktreeTask(
        claimed,
        'WORKTREE_BINDING_CONFIG_REQUIRED',
        `worktree binding is not configured: ${configProblem}. No files were modified. ` +
          'Configure this dispatcher with the board profileId and an absolute managed worktreeRoot, then unblock the card.',
        state
      );
      return null;
    }
    if (!claimed.workspace_repo_root) {
      const legacy = claimed.workspace_path
        ? ` The legacy workspace_path ${claimed.workspace_path} is ignored and was not modified.`
        : '';
      blockWorktreeTask(
        claimed,
        'WORKTREE_REPO_ROOT_REQUIRED',
        `worktree card ${claimed.id} is an unbound legacy worktree record: workspace_repo_root is not set. ` +
          `No files were modified.${legacy} ` +
          'Set workspace_repo_root to the absolute Git top-level of the source repository, or switch workspace_kind to dir/scratch, then unblock the card.',
        state
      );
      return null;
    }
    try {
      const binding = bindWorktree({
        repoRoot: claimed.workspace_repo_root,
        worktreeRoot: managedWorktreeRoot,
        profileId: stableProfileId,
        taskId: claimed.id,
        baseRef: claimed.workspace_base_ref || undefined,
      });
      if (
        !binding ||
        typeof binding !== 'object' ||
        typeof binding.worktreePath !== 'string' ||
        !binding.worktreePath
      ) {
        throw new Error('bindWorktree returned no worktreePath');
      }
      return binding;
    } catch (error) {
      const knownCode =
        error &&
        typeof error.code === 'string' &&
        Object.prototype.hasOwnProperty.call(
          WORKTREE_BINDING_ERROR_CODES,
          error.code
        );
      const code =
        error instanceof WorktreeBindingError || knownCode
          ? error.code
          : 'WORKTREE_BINDING_FAILED';
      const hint =
        error && error.details && typeof error.details.hint === 'string'
          ? ` Hint: ${error.details.hint}`
          : '';
      blockWorktreeTask(
        claimed,
        code,
        `worktree binding failed for card ${claimed.id} [${code}]: ${errorMessage(error)}${hint} ` +
          'No files were modified, deleted or pruned; the source repository and any legacy workspace_path are untouched. ' +
          'Fix the cause, then unblock the card.',
        state
      );
      return null;
    }
  }

  async function dispatchLaneTask(row, lane, state) {
    const claimed =
      lane === 'review'
        ? store.claimReview(row.id, {
            ttlMs: claimTtlMs,
            owner,
            expectAssignee: row.assignee ?? null,
          })
        : store.claim(row.id, {
            ttlMs: claimTtlMs,
            owner,
            expectAssignee: row.assignee ?? null,
          });
    if (!claimed) {
      // Lost the CAS to another writer or the row changed status.
      return { spawned: false, claimed: false };
    }

    let workspace;
    let binding = null;
    if (claimed.workspace_kind === 'worktree') {
      // Bind before touching any path or spawning. An unbound legacy card or a
      // binding failure blocks the card and never reaches spawnWorker.
      binding = bindClaimedWorktree(claimed, state);
      if (!binding) {
        return { spawned: false, claimed: true, error: 'worktree_binding_blocked' };
      }
      appendWorkspaceBound(claimed, binding);
      workspace = {
        kind: 'worktree',
        path: binding.worktreePath,
        branch: claimed.branch || `wt/${claimed.id}`,
        managed: false,
      };
    } else {
      try {
        workspace = store.resolveWorkspace(claimed);
      } catch (error) {
        const failure = store.recordSpawnFailure(claimed.id, {
          owner,
          error: `workspace: ${errorMessage(error)}`,
          failureLimit,
          outcome: 'spawn_failed',
        });
        if (failure?.blocked) state.autoBlocked.push(claimed.id);
        state.spawnFailures.push({
          taskId: claimed.id,
          lane,
          error: `workspace: ${errorMessage(error)}`,
        });
        return { spawned: false, claimed: true, error: errorMessage(error) };
      }
    }

    let raw;
    try {
      raw = await spawnWorker(claimed, workspace.path);
    } catch (error) {
      const message = errorMessage(error);
      const failure = store.recordSpawnFailure(claimed.id, {
        owner,
        error: message,
        failureLimit,
        outcome: 'spawn_failed',
      });
      if (failure?.blocked) state.autoBlocked.push(claimed.id);
      state.spawnFailures.push({ taskId: claimed.id, lane, error: message });
      return { spawned: false, claimed: true, error: message };
    }

    let spawnInfo;
    try {
      spawnInfo = normalizeSpawnResult(raw);
    } catch (error) {
      const message = errorMessage(error);
      const failure = store.recordSpawnFailure(claimed.id, {
        owner,
        error: message,
        failureLimit,
        outcome: 'spawn_failed',
      });
      if (failure?.blocked) state.autoBlocked.push(claimed.id);
      state.spawnFailures.push({ taskId: claimed.id, lane, error: message });
      return { spawned: false, claimed: true, error: message };
    }

    let recorded;
    try {
      recorded = store.recordSpawn(claimed.id, {
        owner,
        pid: spawnInfo.pid,
        workerStartedAt: spawnInfo.workerStartedAt,
        runId: spawnInfo.runId,
        workspacePath: workspace.path,
      });
    } catch (error) {
      const message = errorMessage(error);
      // The worker may exist but the board could not record it. Do not spend a
      // retry budget; surface it so core can clean up/requeue deliberately.
      state.spawnFailures.push({
        taskId: claimed.id,
        lane,
        error: `recordSpawn: ${message}`,
        recorded: false,
      });
      return { spawned: false, claimed: true, error: message };
    }
    if (!recorded) {
      state.spawnFailures.push({
        taskId: claimed.id,
        lane,
        error: 'claim lost before spawn could be recorded',
        recorded: false,
      });
      return { spawned: false, claimed: true, error: 'claim_lost' };
    }

    state.spawned.push({
      taskId: recorded.id,
      lane,
      assignee: recorded.assignee ?? null,
      workspace: workspace.path,
      workspaceKind: workspace.kind,
      branch: workspace.branch ?? null,
      pid: recorded.worker_pid ?? null,
      runId: recorded.run_id ?? null,
      ...(binding
        ? {
            repoRoot: binding.repoRoot ?? null,
            baseRef: binding.baseRef ?? null,
            baseCommit: binding.baseCommit ?? null,
            bindingPath: binding.bindingPath ?? null,
          }
        : {}),
    });
    return { spawned: true, claimed: true, task: recorded };
  }

  async function tickOnce() {
    const startedAt = now();
    const state = {
      spawned: [],
      spawnFailures: [],
      autoBlocked: [],
      skippedPerProfile: [],
      worktreeBlocked: [],
    };

    const recovered = store.recoverStale({
      now: startedAt,
      failureLimit,
      ttlMs: claimTtlMs,
      isWorkerAlive: aliveProbe,
      crashGraceMs,
    });
    const promoted = store.recomputeReady({ failureLimit });

    const runningRows = store.listTasks({ status: 'running', withLinks: false });
    let runningCount = runningRows.length;
    const runningByProfile = new Map();
    for (const row of runningRows) {
      if (!row.assignee) continue;
      runningByProfile.set(row.assignee, (runningByProfile.get(row.assignee) ?? 0) + 1);
    }

    let remaining =
      maxInProgress === null ? Infinity : Math.max(0, maxInProgress - runningCount);
    const perProfileCap = perProfileCapacity();
    const reviewRows = store.listReview();

    // Review reservation (Hermes behavior): under a ready backlog, hold one
    // slot so review handoffs are not starved. Only meaningful with a finite
    // global cap and at least one review row this profile can actually run.
    const spawnableReview = reviewRows.some(
      (row) =>
        !row.assignee ||
        perProfileCap === null ||
        (runningByProfile.get(row.assignee) ?? 0) < perProfileCap
    );
    let readyBudget = remaining;
    if (Number.isFinite(remaining) && remaining > 0 && spawnableReview) {
      readyBudget = Math.max(remaining - 1, 0);
    }

    const readyRows =
      readyBudget > 0
        ? store.listReady({
            limit: Number.isFinite(readyBudget) ? readyBudget : null,
          })
        : [];

    let readySpawned = 0;
    for (const row of readyRows) {
      if (remaining <= 0) break;
      if (readySpawned >= readyBudget) break;
      if (row.assignee && perProfileCap !== null) {
        const current = runningByProfile.get(row.assignee) ?? 0;
        if (current >= perProfileCap) {
          state.skippedPerProfile.push({
            taskId: row.id,
            assignee: row.assignee,
            running: current,
            cap: perProfileCap,
          });
          continue;
        }
      }
      const outcome = await dispatchLaneTask(row, 'ready', state);
      if (outcome.spawned) {
        readySpawned += 1;
        runningCount += 1;
        if (Number.isFinite(remaining)) remaining -= 1;
        if (outcome.task?.assignee) {
          runningByProfile.set(
            outcome.task.assignee,
            (runningByProfile.get(outcome.task.assignee) ?? 0) + 1
          );
        }
      }
    }

    for (const row of reviewRows) {
      if (remaining <= 0) break;
      if (row.assignee && perProfileCap !== null) {
        const current = runningByProfile.get(row.assignee) ?? 0;
        if (current >= perProfileCap) {
          state.skippedPerProfile.push({
            taskId: row.id,
            assignee: row.assignee,
            running: current,
            cap: perProfileCap,
          });
          continue;
        }
      }
      const outcome = await dispatchLaneTask(row, 'review', state);
      if (outcome.spawned) {
        runningCount += 1;
        if (Number.isFinite(remaining)) remaining -= 1;
        if (outcome.task?.assignee) {
          runningByProfile.set(
            outcome.task.assignee,
            (runningByProfile.get(outcome.task.assignee) ?? 0) + 1
          );
        }
      }
    }

    return {
      startedAt,
      finishedAt: now(),
      recovered,
      promoted,
      spawned: state.spawned,
      spawnFailures: state.spawnFailures,
      autoBlocked: state.autoBlocked,
      skippedPerProfile: state.skippedPerProfile,
      worktreeBlocked: state.worktreeBlocked,
      capacity: {
        maxInProgress,
        maxInProgressPerProfile,
        runningAtStart: runningRows.length,
        runningAtEnd: runningCount,
      },
    };
  }

  async function tick() {
    if (ticking) {
      return {
        skipped: true,
        reason: 'tick_in_progress',
        spawned: [],
        recovered: [],
        spawnFailures: [],
        autoBlocked: [],
        skippedPerProfile: [],
        worktreeBlocked: [],
      };
    }
    ticking = true;
    try {
      const result = await tickOnce();
      lastTickAt = result.finishedAt;
      lastResult = result;
      lastError = null;
      return result;
    } catch (error) {
      lastError = error;
      throw error;
    } finally {
      ticking = false;
    }
  }

  function start() {
    if (timer !== null) return status();
    intervalMs = tickMs;
    timer = setInterval(() => {
      tick().catch((error) => {
        lastError = error;
        try {
          reportError(error);
        } catch {
          // A broken error reporter must not kill the dispatch timer.
        }
      });
    }, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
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
      ticking,
      owner,
      tickMs: intervalMs,
      maxInProgress,
      maxInProgressPerProfile,
      failureLimit,
      claimTtlMs,
      crashGraceMs,
      lastTickAt,
      lastResult,
      lastError,
    };
  }

  return { tick, start, stop, status };
}

export default createKanbanDispatcher;
