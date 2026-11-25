import { create } from 'zustand';
import { useProfileStore, DEFAULT_PROFILE_ID } from './useProfileStore';
import { useSettingsStore } from './useSettingsStore';
import {
  KanbanApiError,
  block as blockRequest,
  comment as commentRequest,
  complete as completeRequest,
  createTask as createTaskRequest,
  events as eventsRequest,
  getTask as getTaskRequest,
  link as linkRequest,
  listComments as listCommentsRequest,
  listRuns as listRunsRequest,
  listTasks as listTasksRequest,
  moveTask as moveTaskRequest,
  requestChanges as requestChangesRequest,
  requestReview as requestReviewRequest,
  tick as tickRequest,
  unblock as unblockRequest,
  unlink as unlinkRequest,
} from '../lib/kanban';
import type {
  CreateKanbanTaskInput,
  KanbanBlockKind,
  KanbanComment,
  KanbanRun,
  KanbanStatus,
  KanbanTask,
} from '../lib/kanban';

const POLL_INTERVAL_MS = 2000;
const EVENT_BATCH_LIMIT = 200;

interface KanbanStore {
  boardOpen: boolean;
  profileId: string;
  tasks: KanbanTask[];
  includeArchived: boolean;
  createOpen: boolean;
  loading: boolean;
  detailLoading: boolean;
  error: string | null;
  /** Key of the mutation currently in flight, for per-button disabling. */
  actionKey: string | null;
  lastEventId: number;

  selectedTaskId: string | null;
  selectedTask: KanbanTask | null;
  comments: KanbanComment[];
  runs: KanbanRun[];

  setBoardOpen: (open: boolean) => void;
  setIncludeArchived: (value: boolean) => void;
  setCreateOpen: (open: boolean) => void;
  clearError: () => void;
  handleProfileChange: (profileId: string) => void;

  load: () => Promise<void>;
  refresh: () => Promise<void>;
  pollEvents: () => Promise<void>;
  openTask: (taskId: string) => Promise<void>;
  closeTask: () => void;

  createTask: (input: CreateKanbanTaskInput) => Promise<KanbanTask | null>;
  moveTask: (
    taskId: string,
    status: KanbanStatus,
    reason?: string
  ) => Promise<boolean>;
  addComment: (body: string, author?: string) => Promise<boolean>;
  blockTask: (
    taskId: string,
    reason?: string,
    kind?: KanbanBlockKind
  ) => Promise<boolean>;
  unblockTask: (taskId: string) => Promise<boolean>;
  requestReview: (taskId: string, summary?: string) => Promise<boolean>;
  requestChanges: (taskId: string, reason: string) => Promise<boolean>;
  completeTask: (taskId: string, summary?: string) => Promise<boolean>;
  linkDependency: (parentId: string, childId: string) => Promise<boolean>;
  unlinkDependency: (parentId: string, childId: string) => Promise<boolean>;
  tick: () => Promise<boolean>;
}

// Module-level request bookkeeping. `requestSeq` invalidates older list
// responses, `detailSeq` does the same for the drawer, and both are bumped on
// every profile switch so a response from the previous profile can never be
// applied.
let requestSeq = 0;
let detailSeq = 0;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollInFlight = false;
let cursorPrimedFor: string | null = null;
let cursorPrimingFor: string | null = null;

function currentProfile(): string {
  return useProfileStore.getState().currentProfileId || DEFAULT_PROFILE_ID;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return typeof error === 'string' ? error : '未知错误';
}

function dedupeTasks(tasks: KanbanTask[]): KanbanTask[] {
  const seen = new Set<string>();
  const result: KanbanTask[] = [];
  for (const task of tasks) {
    if (!task.id || seen.has(task.id)) continue;
    seen.add(task.id);
    result.push(task);
  }
  return result;
}

function applyTaskUpdate(
  tasks: KanbanTask[],
  task: KanbanTask,
  includeArchived: boolean
): KanbanTask[] {
  const index = tasks.findIndex((item) => item.id === task.id);
  if (task.status === 'archived' && !includeArchived) {
    return index === -1 ? tasks : tasks.filter((item) => item.id !== task.id);
  }
  if (index === -1) return [task, ...tasks];
  const next = [...tasks];
  next[index] = task;
  return next;
}

function stopPolling() {
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function startPolling() {
  stopPolling();
  pollTimer = setInterval(() => {
    void useKanbanStore.getState().pollEvents();
  }, POLL_INTERVAL_MS);
}

export const useKanbanStore = create<KanbanStore>((set, get) => {
  const resetForProfile = (profileId: string) => {
    requestSeq += 1;
    detailSeq += 1;
    pollInFlight = false;
    cursorPrimedFor = null;
    cursorPrimingFor = null;
    set({
      profileId,
      tasks: [],
      selectedTaskId: null,
      selectedTask: null,
      comments: [],
      runs: [],
      lastEventId: 0,
      loading: false,
      detailLoading: false,
      actionKey: null,
      error: null,
      createOpen: false,
    });
  };

  const fetchTasks = async (silent: boolean) => {
    const profile = currentProfile();
    if (get().profileId !== profile) resetForProfile(profile);
    const seq = ++requestSeq;
    if (!silent) set({ loading: true, error: null });
    try {
      const tasks = dedupeTasks(
        await listTasksRequest(profile, {
          includeArchived: get().includeArchived,
        })
      );
      if (seq !== requestSeq || currentProfile() !== profile) return;
      set({ profileId: profile, tasks, loading: false });

      const selectedId = get().selectedTaskId;
      if (!selectedId) return;
      const selected = tasks.find((task) => task.id === selectedId) || null;
      if (!selected) {
        detailSeq += 1;
        set({
          selectedTaskId: null,
          selectedTask: null,
          comments: [],
          runs: [],
          detailLoading: false,
        });
      } else {
        set({ selectedTask: selected });
      }
    } catch (error) {
      if (seq !== requestSeq || currentProfile() !== profile) return;
      set({
        loading: false,
        error: `加载任务失败：${errorMessage(error)}`,
      });
    }
  };

  const fetchSelectedDetail = async (silent: boolean) => {
    const profile = currentProfile();
    const taskId = get().selectedTaskId;
    if (!taskId) return;
    const seq = ++detailSeq;
    if (!silent) set({ detailLoading: true });
    try {
      const [task, comments, runs] = await Promise.all([
        getTaskRequest(profile, taskId),
        listCommentsRequest(profile, taskId),
        listRunsRequest(profile, taskId),
      ]);
      if (
        seq !== detailSeq ||
        currentProfile() !== profile ||
        get().selectedTaskId !== taskId
      ) {
        return;
      }
      set((state) => ({
        selectedTask: task,
        comments,
        runs,
        detailLoading: false,
        tasks: applyTaskUpdate(state.tasks, task, state.includeArchived),
      }));
    } catch (error) {
      if (
        seq !== detailSeq ||
        currentProfile() !== profile ||
        get().selectedTaskId !== taskId
      ) {
        return;
      }
      set({
        detailLoading: false,
        error: `加载任务详情失败：${errorMessage(error)}`,
      });
    }
  };

  const applyTask = (task: KanbanTask) => {
    const state = get();
    set({
      tasks: applyTaskUpdate(state.tasks, task, state.includeArchived),
      ...(state.selectedTaskId === task.id ? { selectedTask: task } : {}),
    });
  };

  const withAction = async (
    key: string,
    label: string,
    run: () => Promise<void>
  ): Promise<boolean> => {
    if (get().actionKey) return false;
    const profileAtStart = currentProfile();
    set({ actionKey: key, error: null });
    try {
      await run();
      // If the profile changed mid-flight, the result belongs to the old
      // board and must not drive the new board's UI.
      return currentProfile() === profileAtStart;
    } catch (error) {
      // A profile switch while the request was in flight must not surface the
      // old profile's error on the new board.
      if (currentProfile() === profileAtStart) {
        set({ error: `${label}失败：${errorMessage(error)}` });
        // A stale card (409 / 404) means the board missed an event or the
        // dispatcher changed the status. Reconcile silently.
        if (
          error instanceof KanbanApiError &&
          (error.code === 'ACTION_REJECTED' ||
            [400, 404, 409].includes(error.status))
        ) {
          void fetchTasks(true);
        }
      }
      return false;
    } finally {
      set({ actionKey: null });
    }
  };

  const primeEventCursor = async (profile: string) => {
    if (cursorPrimedFor === profile || cursorPrimingFor === profile) return;
    cursorPrimingFor = profile;
    try {
      const batch = await eventsRequest(profile, 0, 1000);
      if (currentProfile() !== profile) return;
      const maxId = batch.reduce((max, event) => Math.max(max, event.id), 0);
      if (maxId > get().lastEventId) set({ lastEventId: maxId });
      cursorPrimedFor = profile;
    } catch {
      // Polling will replay from cursor 0; no need to fail the board load.
    } finally {
      if (cursorPrimingFor === profile) cursorPrimingFor = null;
    }
  };

  return {
    boardOpen: false,
    profileId: currentProfile(),
    tasks: [],
    includeArchived: false,
    createOpen: false,
    loading: false,
    detailLoading: false,
    error: null,
    actionKey: null,
    lastEventId: 0,

    selectedTaskId: null,
    selectedTask: null,
    comments: [],
    runs: [],

    setBoardOpen: (open) => {
      if (open === get().boardOpen) {
        if (open) void get().load();
        return;
      }
      if (open) {
        set({ boardOpen: true });
        startPolling();
        void get().load();
      } else {
        detailSeq += 1;
        set({
          boardOpen: false,
          createOpen: false,
          selectedTaskId: null,
          selectedTask: null,
          comments: [],
          runs: [],
          detailLoading: false,
        });
        stopPolling();
      }
    },

    setIncludeArchived: (value) => {
      if (get().includeArchived === value) return;
      set({ includeArchived: value });
      if (get().boardOpen) void get().load();
    },

    setCreateOpen: (open) => set({ createOpen: open, ...(open ? { error: null } : {}) }),

    clearError: () => set({ error: null }),

    handleProfileChange: (profileId) => {
      const next = profileId || DEFAULT_PROFILE_ID;
      resetForProfile(next);
      if (get().boardOpen) void get().load();
    },

    load: async () => {
      const profile = currentProfile();
      if (get().profileId !== profile) resetForProfile(profile);
      void primeEventCursor(profile);
      await fetchTasks(false);
    },

    refresh: async () => {
      await fetchTasks(true);
    },

    pollEvents: async () => {
      if (!get().boardOpen || pollInFlight) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      const profile = currentProfile();
      if (get().profileId !== profile) {
        get().handleProfileChange(profile);
        return;
      }
      pollInFlight = true;
      try {
        const batch = await eventsRequest(
          profile,
          get().lastEventId,
          EVENT_BATCH_LIMIT
        );
        if (currentProfile() !== profile || !get().boardOpen) return;
        if (batch.length === 0) return;
        const maxId = batch.reduce(
          (max, event) => Math.max(max, event.id),
          get().lastEventId
        );
        set({ lastEventId: maxId });

        const selectedId = get().selectedTaskId;
        const touchesSelected = Boolean(
          selectedId && batch.some((event) => event.taskId === selectedId)
        );
        await fetchTasks(true);
        if (touchesSelected && get().selectedTaskId === selectedId) {
          await fetchSelectedDetail(true);
        }
      } catch (error) {
        if (currentProfile() === profile && get().boardOpen) {
          set({ error: `同步任务事件失败：${errorMessage(error)}` });
        }
      } finally {
        pollInFlight = false;
      }
    },

    openTask: async (taskId) => {
      const profile = currentProfile();
      if (get().profileId !== profile) resetForProfile(profile);
      const existing =
        get().tasks.find((task) => task.id === taskId) || null;
      detailSeq += 1;
      set({
        selectedTaskId: taskId,
        selectedTask: existing,
        comments: [],
        runs: [],
        detailLoading: true,
        error: null,
      });
      await fetchSelectedDetail(false);
    },

    closeTask: () => {
      detailSeq += 1;
      set({
        selectedTaskId: null,
        selectedTask: null,
        comments: [],
        runs: [],
        detailLoading: false,
      });
    },

    createTask: async (input) => {
      const profile = currentProfile();
      let created: KanbanTask | null = null;
      const ok = await withAction('create', '创建任务', async () => {
        created = await createTaskRequest(profile, {
          ...input,
          permissionMode: input.permissionMode || useSettingsStore.getState().approvalMode,
          assignee: input.assignee || profile,
        });
        if (currentProfile() !== profile) return;
        applyTask(created);
        await fetchTasks(true);
      });
      return ok ? created : null;
    },

    moveTask: async (taskId, status, reason) => {
      const profile = currentProfile();
      return withAction(`move:${taskId}`, '移动任务', async () => {
        const task = await moveTaskRequest(profile, taskId, status, reason);
        if (currentProfile() !== profile) return;
        applyTask(task);
        await fetchTasks(true);
        if (get().selectedTaskId === taskId) await fetchSelectedDetail(true);
      });
    },

    addComment: async (body, author = 'user') => {
      const profile = currentProfile();
      const taskId = get().selectedTaskId;
      if (!taskId) return false;
      return withAction('comment', '添加评论', async () => {
        await commentRequest(profile, taskId, { author, body });
        if (currentProfile() !== profile || get().selectedTaskId !== taskId) return;
        await fetchSelectedDetail(true);
      });
    },

    blockTask: async (taskId, reason, kind) => {
      const profile = currentProfile();
      return withAction(`block:${taskId}`, '阻塞任务', async () => {
        const task = await blockRequest(profile, taskId, { reason, kind });
        if (currentProfile() !== profile) return;
        applyTask(task);
        await fetchTasks(true);
        if (get().selectedTaskId === taskId) await fetchSelectedDetail(true);
      });
    },

    unblockTask: async (taskId) => {
      const profile = currentProfile();
      return withAction(`unblock:${taskId}`, '解除阻塞', async () => {
        const task = await unblockRequest(profile, taskId);
        if (currentProfile() !== profile) return;
        applyTask(task);
        await fetchTasks(true);
        if (get().selectedTaskId === taskId) await fetchSelectedDetail(true);
      });
    },

    requestReview: async (taskId, summary) => {
      const profile = currentProfile();
      return withAction(`review:${taskId}`, '请求评审', async () => {
        const task = await requestReviewRequest(profile, taskId, { summary });
        if (currentProfile() !== profile) return;
        applyTask(task);
        await fetchTasks(true);
        if (get().selectedTaskId === taskId) await fetchSelectedDetail(true);
      });
    },

    requestChanges: async (taskId, reason) => {
      const profile = currentProfile();
      return withAction(`changes:${taskId}`, '请求修改', async () => {
        const task = await requestChangesRequest(profile, taskId, reason);
        if (currentProfile() !== profile) return;
        applyTask(task);
        await fetchTasks(true);
        if (get().selectedTaskId === taskId) await fetchSelectedDetail(true);
      });
    },

    completeTask: async (taskId, summary) => {
      const profile = currentProfile();
      return withAction(`complete:${taskId}`, '完成任务', async () => {
        const task = await completeRequest(profile, taskId, { summary });
        if (currentProfile() !== profile) return;
        applyTask(task);
        await fetchTasks(true);
        if (get().selectedTaskId === taskId) await fetchSelectedDetail(true);
      });
    },

    linkDependency: async (parentId, childId) => {
      const profile = currentProfile();
      return withAction(`link:${childId}`, '添加依赖', async () => {
        const result = await linkRequest(profile, parentId, childId);
        if (currentProfile() !== profile) return;
        applyTask(result.child);
        await fetchTasks(true);
        if (get().selectedTaskId === childId) await fetchSelectedDetail(true);
      });
    },

    unlinkDependency: async (parentId, childId) => {
      const profile = currentProfile();
      return withAction(`unlink:${childId}`, '移除依赖', async () => {
        const task = await unlinkRequest(profile, parentId, childId);
        if (currentProfile() !== profile) return;
        applyTask(task);
        await fetchTasks(true);
        if (get().selectedTaskId === childId) await fetchSelectedDetail(true);
      });
    },

    tick: async () => {
      const profile = currentProfile();
      return withAction('tick', '调度', async () => {
        await tickRequest(profile);
        if (currentProfile() !== profile) return;
        await fetchTasks(true);
        await fetchSelectedDetail(true);
      });
    },
  };
});

// Profile identity is the board identity. A switch must clear the previous
// board synchronously, before any new request is issued, so old cards can never
// flash on the new profile.
if (typeof window !== 'undefined') {
  useProfileStore.subscribe((state, previous) => {
    if (state.currentProfileId === previous.currentProfileId) return;
    useKanbanStore
      .getState()
      .handleProfileChange(state.currentProfileId || DEFAULT_PROFILE_ID);
  });
}
