import { coreFetch } from './coreAuth';
const DEFAULT_PROFILE_ID = 'default';

export type UnifiedTaskSource =
  | 'kanban'
  | 'run'
  | 'staged_workflow'
  | 'subagent'
  | 'handoff';

export type UnifiedSourceMetaKey =
  | 'kanban'
  | 'runs'
  | 'stagedWorkflows'
  | 'subagents'
  | 'handoffs';

export type UnifiedSourceStatus = 'ok' | 'not_initialized' | 'error';

export type UnifiedVerificationStatus =
  | 'passed'
  | 'partial'
  | 'not_reviewed'
  | 'stale_review'
  | 'manual_passed'
  | 'automated_passed'
  | 'awaiting_manual_review'
  | 'failed'
  | 'blocked'
  | 'unknown';

export interface UnifiedTaskError {
  code: string;
  message: string;
}

export interface UnifiedSourceMeta {
  status: UnifiedSourceStatus;
  count: number;
  truncated: boolean;
  partial?: boolean;
  failedFiles?: number;
  error: UnifiedTaskError | null;
}

export interface UnifiedVerifiedLink {
  relation: string;
  targetRecordKey: string;
  evidenceField: string;
}

export interface UnifiedEvidenceRefs {
  assignment: Record<string, unknown> | null;
  report: Record<string, unknown> | null;
  review: Record<string, unknown> | null;
}

export interface UnifiedTaskRecord {
  recordKey: string;
  source: UnifiedTaskSource | string;
  rawId: string;
  profileScope: string;
  profileAttribution: string;
  title: string;
  rawStatus: string;
  verificationStatus: UnifiedVerificationStatus | string;
  updatedAt: string | null;
  verifiedLinks: UnifiedVerifiedLink[];
  evidenceRefs: UnifiedEvidenceRefs;
  meta: Record<string, unknown>;
}

export interface UnifiedTasksResponse {
  schemaVersion: number;
  readOnly: boolean;
  snapshotSemantics: string;
  profileScope: string;
  generatedAt: string;
  truncated: boolean;
  totalReturned: number;
  sources: Record<UnifiedSourceMetaKey, UnifiedSourceMeta>;
  records: UnifiedTaskRecord[];
}

export interface FetchUnifiedTasksOptions {
  baseUrl?: string;
  includeArchived?: boolean;
  limit?: number;
  maxPerSource?: number;
  maxFiles?: number;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

export class UnifiedTasksApiError extends Error {
  code: string;
  status: number;

  constructor(
    message: string,
    options: { code?: string; status?: number } = {}
  ) {
    super(message);
    this.name = 'UnifiedTasksApiError';
    this.code = options.code || 'UNIFIED_TASKS_ERROR';
    this.status = options.status || 0;
  }
}

export const SOURCE_META_KEYS: readonly UnifiedSourceMetaKey[] = [
  'kanban',
  'runs',
  'stagedWorkflows',
  'subagents',
  'handoffs',
] as const;

export const SOURCE_LABELS: Record<string, string> = {
  kanban: '看板卡片',
  run: '计划/目标运行',
  staged_workflow: '阶段工作流',
  subagent: '子 Agent',
  handoff: '跨 Profile 交接',
};

export const SOURCE_META_LABELS: Record<UnifiedSourceMetaKey, string> = {
  kanban: '看板',
  runs: '运行记录',
  stagedWorkflows: '阶段工作流',
  subagents: '子 Agent',
  handoffs: '跨 Profile 交接',
};

export const ATTRIBUTION_LABELS: Record<string, string> = {
  physical_store: 'Profile 独立存储',
  explicit_field: '显式 Profile 字段',
  legacy_default: '历史默认归属（default）',
  shared_mailbox_participant: '共享交接邮箱参与方',
};

export const LINK_RELATION_LABELS: Record<string, string> = {
  drives_goal_run: '驱动目标运行',
  driven_by_kanban_card: '由看板卡片驱动',
  parent_of_kanban_card: '父卡片',
  child_of_kanban_card: '子卡片',
  continued_from: '续跑自',
  continued_by: '后续续跑',
  continuation_root: '续跑根任务',
};

export function resolveCoreHttpBase(serverUrl?: string | null): string {
  const raw =
    typeof serverUrl === 'string' && serverUrl.trim()
      ? serverUrl.trim()
      : 'ws://127.0.0.1:8765/agent';
  return raw
    .replace(/^wss:/i, 'https:')
    .replace(/^ws:/i, 'http:')
    .replace(/\/agent\/?$/i, '')
    .replace(/\/+$/, '');
}

export function buildUnifiedTasksUrl(
  profileId: string,
  options: Pick<
    FetchUnifiedTasksOptions,
    'baseUrl' | 'includeArchived' | 'limit' | 'maxPerSource' | 'maxFiles'
  > = {}
): string {
  const scope = (profileId || DEFAULT_PROFILE_ID).trim() || DEFAULT_PROFILE_ID;
  const base = (options.baseUrl || 'http://127.0.0.1:8765').replace(/\/+$/, '');
  const params = new URLSearchParams();
  params.set('profile', scope);
  if (options.includeArchived) params.set('includeArchived', '1');
  if (options.limit && options.limit > 0) params.set('limit', String(options.limit));
  if (options.maxPerSource && options.maxPerSource > 0) {
    params.set('maxPerSource', String(options.maxPerSource));
  }
  if (options.maxFiles && options.maxFiles > 0) {
    params.set('maxFiles', String(options.maxFiles));
  }
  return `${base}/api/tasks/unified?${params.toString()}`;
}

function isAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: string; code?: string };
  return err.name === 'AbortError' || err.code === 'ABORT_ERR';
}

function normalizeSourceMeta(raw: unknown): UnifiedSourceMeta {
  const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const status =
    obj.status === 'ok' || obj.status === 'not_initialized' || obj.status === 'error'
      ? obj.status
      : 'error';
  const errObj =
    obj.error && typeof obj.error === 'object'
      ? (obj.error as Record<string, unknown>)
      : null;
  return {
    status,
    count: typeof obj.count === 'number' && Number.isFinite(obj.count) ? obj.count : 0,
    truncated: Boolean(obj.truncated),
    partial: Boolean(obj.partial),
    failedFiles:
      typeof obj.failedFiles === 'number' && Number.isFinite(obj.failedFiles)
        ? obj.failedFiles
        : 0,
    error: errObj
      ? {
          code: typeof errObj.code === 'string' && errObj.code ? errObj.code : 'READ_ERROR',
          message:
            typeof errObj.message === 'string' && errObj.message
              ? errObj.message
              : '数据源读取失败',
        }
      : null,
  };
}

function normalizeRecord(raw: unknown): UnifiedTaskRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const recordKey = typeof obj.recordKey === 'string' ? obj.recordKey.trim() : '';
  if (!recordKey) return null;
  const evidence =
    obj.evidenceRefs && typeof obj.evidenceRefs === 'object'
      ? (obj.evidenceRefs as Record<string, unknown>)
      : {};
  const verifiedLinks = Array.isArray(obj.verifiedLinks)
    ? obj.verifiedLinks
        .filter(
          (item): item is Record<string, unknown> =>
            Boolean(item && typeof item === 'object') &&
            typeof (item as Record<string, unknown>).targetRecordKey === 'string' &&
            Boolean((item as Record<string, unknown>).targetRecordKey)
        )
        .map((item) => ({
          relation: typeof item.relation === 'string' ? item.relation : 'related',
          targetRecordKey: String(item.targetRecordKey),
          evidenceField:
            typeof item.evidenceField === 'string' ? item.evidenceField : 'unknown',
        }))
    : [];

  return {
    recordKey,
    source: typeof obj.source === 'string' && obj.source ? obj.source : 'unknown',
    rawId: typeof obj.rawId === 'string' && obj.rawId ? obj.rawId : '未知',
    profileScope:
      typeof obj.profileScope === 'string' && obj.profileScope ? obj.profileScope : '未知',
    profileAttribution:
      typeof obj.profileAttribution === 'string' ? obj.profileAttribution : 'unknown',
    title: typeof obj.title === 'string' ? obj.title : '',
    rawStatus: typeof obj.rawStatus === 'string' && obj.rawStatus ? obj.rawStatus : 'unknown',
    verificationStatus:
      typeof obj.verificationStatus === 'string' && obj.verificationStatus
        ? obj.verificationStatus
        : 'unknown',
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : null,
    verifiedLinks,
    evidenceRefs: {
      assignment:
        evidence.assignment && typeof evidence.assignment === 'object' && !Array.isArray(evidence.assignment)
          ? (evidence.assignment as Record<string, unknown>)
          : null,
      report:
        evidence.report && typeof evidence.report === 'object' && !Array.isArray(evidence.report)
          ? (evidence.report as Record<string, unknown>)
          : null,
      review:
        evidence.review && typeof evidence.review === 'object' && !Array.isArray(evidence.review)
          ? (evidence.review as Record<string, unknown>)
          : null,
    },
    meta:
      obj.meta && typeof obj.meta === 'object' && !Array.isArray(obj.meta)
        ? (obj.meta as Record<string, unknown>)
        : {},
  };
}

export async function fetchUnifiedTasks(
  profileId: string,
  options: FetchUnifiedTasksOptions = {}
): Promise<UnifiedTasksResponse> {
  const scope = (profileId || DEFAULT_PROFILE_ID).trim() || DEFAULT_PROFILE_ID;
  const url = buildUnifiedTasksUrl(scope, options);
  const fetcher = options.fetchImpl || coreFetch;

  let response: Response;
  try {
    response = await fetcher(url, {
      method: 'GET',
      cache: 'no-store',
      signal: options.signal,
    });
  } catch (error: unknown) {
    if (isAbortError(error)) throw error;
    const message = error instanceof Error ? error.message : '网络错误';
    throw new UnifiedTasksApiError(`无法连接 Cortex Core：${message}`, {
      code: 'BRIDGE_UNAVAILABLE',
    });
  }

  let data: unknown = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    const errObj = data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
    throw new UnifiedTasksApiError(
      typeof errObj.error === 'string' && errObj.error
        ? errObj.error
        : `加载任务记录失败 (${response.status})`,
      {
        code: typeof errObj.code === 'string' ? errObj.code : 'HTTP_ERROR',
        status: response.status,
      }
    );
  }

  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new UnifiedTasksApiError('任务记录接口返回了无效格式', {
      code: 'INVALID_RESPONSE',
      status: response.status,
    });
  }

  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.records) || !obj.sources || typeof obj.sources !== 'object') {
    throw new UnifiedTasksApiError('任务记录接口缺少必要字段（records / sources）', {
      code: 'INVALID_RESPONSE',
      status: response.status,
    });
  }

  const returnedScope =
    typeof obj.profileScope === 'string' && obj.profileScope ? obj.profileScope : scope;
  if (returnedScope !== scope) {
    throw new UnifiedTasksApiError(
      `返回作用域不匹配（期望 ${scope}，实际 ${returnedScope}）`,
      {
        code: 'PROFILE_SCOPE_MISMATCH',
        status: response.status,
      }
    );
  }

  const rawSources = obj.sources as Record<string, unknown>;
  const sources: Record<UnifiedSourceMetaKey, UnifiedSourceMeta> = {
    kanban: normalizeSourceMeta(rawSources.kanban),
    runs: normalizeSourceMeta(rawSources.runs),
    stagedWorkflows: normalizeSourceMeta(rawSources.stagedWorkflows),
    subagents: normalizeSourceMeta(rawSources.subagents),
    handoffs: normalizeSourceMeta(rawSources.handoffs),
  };

  // Dedupe strictly by `recordKey` (never by `rawId`, since distinct sources can share rawId).
  const seenKeys = new Set<string>();
  const records: UnifiedTaskRecord[] = [];
  for (const item of obj.records) {
    const normalized = normalizeRecord(item);
    if (!normalized || seenKeys.has(normalized.recordKey)) continue;
    seenKeys.add(normalized.recordKey);
    records.push(normalized);
  }

  return {
    schemaVersion: typeof obj.schemaVersion === 'number' ? obj.schemaVersion : 1,
    readOnly: obj.readOnly !== false,
    snapshotSemantics:
      typeof obj.snapshotSemantics === 'string'
        ? obj.snapshotSemantics
        : 'best_effort_non_atomic',
    profileScope: returnedScope,
    generatedAt: typeof obj.generatedAt === 'string' ? obj.generatedAt : '',
    truncated: Boolean(obj.truncated),
    totalReturned:
      typeof obj.totalReturned === 'number' && Number.isFinite(obj.totalReturned)
        ? obj.totalReturned
        : records.length,
    sources,
    records,
  };
}

export type BadgeTone = 'slate' | 'blue' | 'sky' | 'amber' | 'violet' | 'emerald' | 'rose';

export interface StatusDisplay {
  label: string;
  tone: BadgeTone;
}

export function formatSourceLabel(source: string | null | undefined): string {
  if (!source) return '未知来源';
  return SOURCE_LABELS[source] || source;
}

/**
 * Execution status is strictly separated from verification/acceptance status.
 * `completed` / `done` means execution finished — NEVER "验收通过".
 */
export function formatExecutionStatus(rawStatus: string | null | undefined): StatusDisplay {
  const raw = typeof rawStatus === 'string' ? rawStatus.trim() : '';
  if (!raw || raw.toLowerCase() === 'unknown') {
    return { label: '未知', tone: 'slate' };
  }
  const key = raw.toLowerCase();
  switch (key) {
    case 'completed':
    case 'done':
      return { label: '执行已完成', tone: 'sky' };
    case 'running':
    case 'in_progress':
      return { label: '执行中', tone: 'amber' };
    case 'planning':
      return { label: '规划中', tone: 'slate' };
    case 'pending_approval':
    case 'awaiting_approval':
      return { label: '待批准', tone: 'blue' };
    case 'verifying':
      return { label: '验证中', tone: 'violet' };
    case 'awaiting_review':
    case 'in_review':
    case 'review':
      return { label: '待复核', tone: 'violet' };
    case 'awaiting_human':
      return { label: '等待人工确认', tone: 'amber' };
    case 'queued':
    case 'pending':
      return { label: '排队中', tone: 'slate' };
    case 'triage':
      return { label: '待分类', tone: 'slate' };
    case 'todo':
      return { label: '待办', tone: 'slate' };
    case 'ready':
      return { label: '就绪', tone: 'blue' };
    case 'paused':
      return { label: '已暂停', tone: 'slate' };
    case 'blocked':
      return { label: '已阻塞', tone: 'rose' };
    case 'needs_rework':
      return { label: '需返工', tone: 'rose' };
    case 'failed':
    case 'crashed':
    case 'error':
      return { label: '执行失败', tone: 'rose' };
    case 'cancelled':
    case 'canceled':
      return { label: '已取消', tone: 'slate' };
    case 'interrupted':
      return { label: '已中断', tone: 'amber' };
    case 'archived':
      return { label: '已归档', tone: 'slate' };
    default:
      return { label: raw, tone: 'slate' };
  }
}

export function formatVerificationStatus(
  verificationStatus: string | null | undefined
): StatusDisplay {
  const key = typeof verificationStatus === 'string' ? verificationStatus.trim() : '';
  switch (key) {
    case 'passed':
      return { label: '验收通过', tone: 'emerald' };
    case 'partial':
      return { label: '验收部分通过', tone: 'amber' };
    case 'not_reviewed':
      return { label: '未验收', tone: 'slate' };
    case 'stale_review':
      return { label: '验收属于过期尝试', tone: 'amber' };
    case 'manual_passed':
      return { label: '人工验收通过', tone: 'emerald' };
    case 'automated_passed':
      return { label: '自动验证通过', tone: 'blue' };
    case 'awaiting_manual_review':
      return { label: '待人工复核', tone: 'violet' };
    case 'failed':
      return { label: '验证未通过', tone: 'rose' };
    case 'blocked':
      return { label: '验证受阻', tone: 'amber' };
    case 'unknown':
    case '':
      return { label: '未知', tone: 'slate' };
    default:
      return { label: key, tone: 'slate' };
  }
}

export function formatAttributionLabel(attr: string | null | undefined): string {
  if (!attr || attr === 'unknown') return '未知';
  return ATTRIBUTION_LABELS[attr] || attr;
}

export function formatLinkRelationLabel(relation: string | null | undefined): string {
  if (!relation) return '已确认关联';
  return LINK_RELATION_LABELS[relation] || relation;
}

export function formatRecordTime(iso: string | null | undefined): string {
  if (!iso) return '暂无';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '暂无';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function formatSourceErrorHint(
  sourceKey: UnifiedSourceMetaKey,
  meta: UnifiedSourceMeta
): string {
  const sourceName = SOURCE_META_LABELS[sourceKey] || sourceKey;
  if (meta.error?.code === 'WAL_COMPANION_MISSING') {
    return `${sourceName}当前处于只读受限状态（WAL 缺少伴随文件），为避免写入或自动建库已跳过读取。`;
  }
  if (meta.partial && (meta.failedFiles || 0) > 0) {
    return `${sourceName}有 ${meta.failedFiles} 个文件读取异常，已保留其余 ${meta.count} 条健康记录。`;
  }
  return `${sourceName}读取失败：${meta.error?.message || '未知错误'}`;
}

export interface ResolvedVerifiedLink {
  link: UnifiedVerifiedLink;
  relationLabel: string;
  targetRecord: UnifiedTaskRecord | null;
  available: boolean;
  unavailableReason: string | null;
}

export function resolveVerifiedLinks(
  record: UnifiedTaskRecord,
  records: UnifiedTaskRecord[]
): ResolvedVerifiedLink[] {
  const byKey = new Map(records.map((item) => [item.recordKey, item]));
  return record.verifiedLinks.map((link) => {
    const targetRecord = byKey.get(link.targetRecordKey) || null;
    return {
      link,
      relationLabel: formatLinkRelationLabel(link.relation),
      targetRecord,
      available: targetRecord !== null,
      unavailableReason: targetRecord
        ? null
        : '目标记录未在当前返回结果中或无法访问，不提供猜测跳转。',
    };
  });
}

export type UnifiedViewStateKind =
  | 'loading'
  | 'request_error'
  | 'not_initialized'
  | 'all_sources_error'
  | 'partial_error'
  | 'empty'
  | 'ready';

export interface UnifiedViewClassification {
  kind: UnifiedViewStateKind;
  erroredSources: Array<{ key: UnifiedSourceMetaKey; meta: UnifiedSourceMeta; hint: string }>;
  uninitializedSources: UnifiedSourceMetaKey[];
  truncatedSources: UnifiedSourceMetaKey[];
  isTruncated: boolean;
}

export function classifyUnifiedViewState(input: {
  loading: boolean;
  error: string | null;
  data: UnifiedTasksResponse | null;
}): UnifiedViewClassification {
  if (!input.data) {
    return {
      kind: input.error ? 'request_error' : 'loading',
      erroredSources: [],
      uninitializedSources: [],
      truncatedSources: [],
      isTruncated: false,
    };
  }

  const erroredSources: Array<{
    key: UnifiedSourceMetaKey;
    meta: UnifiedSourceMeta;
    hint: string;
  }> = [];
  const uninitializedSources: UnifiedSourceMetaKey[] = [];
  const truncatedSources: UnifiedSourceMetaKey[] = [];
  let okCount = 0;

  for (const key of SOURCE_META_KEYS) {
    const meta = input.data.sources[key];
    if (!meta) continue;
    if (meta.status === 'error') {
      erroredSources.push({ key, meta, hint: formatSourceErrorHint(key, meta) });
    } else if (meta.status === 'not_initialized') {
      uninitializedSources.push(key);
    } else if (meta.status === 'ok') {
      okCount += 1;
    }
    if (meta.truncated) truncatedSources.push(key);
  }

  const isTruncated = Boolean(input.data.truncated) || truncatedSources.length > 0;
  const hasRecords = input.data.records.length > 0;

  let kind: UnifiedViewStateKind;
  if (erroredSources.length > 0) {
    kind = hasRecords || okCount > 0 ? 'partial_error' : 'all_sources_error';
  } else if (hasRecords) {
    kind = 'ready';
  } else if (okCount === 0 && uninitializedSources.length === SOURCE_META_KEYS.length) {
    kind = 'not_initialized';
  } else {
    kind = 'empty';
  }

  return {
    kind,
    erroredSources,
    uninitializedSources,
    truncatedSources,
    isTruncated,
  };
}

export interface UnifiedTasksViewState {
  profileId: string;
  includeArchived: boolean;
  loading: boolean;
  error: string | null;
  data: UnifiedTasksResponse | null;
  selectedRecordKey: string | null;
}

export interface UnifiedTasksController {
  getState: () => UnifiedTasksViewState;
  subscribe: (listener: (state: UnifiedTasksViewState) => void) => () => void;
  setProfile: (nextProfileId: string, options?: { autoLoad?: boolean }) => void;
  setIncludeArchived: (includeArchived: boolean, options?: { autoLoad?: boolean }) => void;
  selectRecord: (recordKey: string | null) => void;
  refresh: () => Promise<boolean>;
  dispose: () => void;
}

/**
 * Pure request/state controller with strict Profile isolation:
 * - Switching Profile synchronously clears old Profile data, aborts any in-flight
 *   request, and invalidates older sequence numbers.
 * - Late responses or errors from a previous Profile or superseded refresh are
 *   dropped unconditionally.
 * - Request failure NEVER reuses another Profile's records.
 */
export function createUnifiedTasksController(options: {
  initialProfileId?: string;
  getBaseUrl?: () => string;
  fetchImpl?: typeof fetch;
} = {}): UnifiedTasksController {
  let state: UnifiedTasksViewState = {
    profileId: options.initialProfileId || DEFAULT_PROFILE_ID,
    includeArchived: false,
    loading: false,
    error: null,
    data: null,
    selectedRecordKey: null,
  };

  let requestSeq = 0;
  let activeAbort: AbortController | null = null;
  const listeners = new Set<(next: UnifiedTasksViewState) => void>();

  const emit = () => {
    for (const listener of listeners) {
      listener(state);
    }
  };

  const setState = (patch: Partial<UnifiedTasksViewState>) => {
    state = { ...state, ...patch };
    emit();
  };

  const abortInFlight = () => {
    if (activeAbort) {
      try {
        activeAbort.abort();
      } catch {
        // Ignore abort errors.
      }
      activeAbort = null;
    }
  };

  const refresh = async (): Promise<boolean> => {
    const profileSnapshot = state.profileId;
    const includeArchivedSnapshot = state.includeArchived;
    abortInFlight();
    const seq = ++requestSeq;
    const controller = new AbortController();
    activeAbort = controller;

    // If current data belongs to a different profile (defensive check), wipe it immediately.
    const sameProfileData =
      state.data && state.data.profileScope === profileSnapshot ? state.data : null;
    setState({
      loading: true,
      error: null,
      data: sameProfileData,
      selectedRecordKey: sameProfileData ? state.selectedRecordKey : null,
    });

    try {
      const baseUrl = options.getBaseUrl ? options.getBaseUrl() : 'http://127.0.0.1:8765';
      const response = await fetchUnifiedTasks(profileSnapshot, {
        baseUrl,
        includeArchived: includeArchivedSnapshot,
        signal: controller.signal,
        fetchImpl: options.fetchImpl,
      });

      if (seq !== requestSeq || state.profileId !== profileSnapshot) {
        return false;
      }

      const prevSelected = state.selectedRecordKey;
      const keepSelected =
        prevSelected !== null &&
        response.records.some((record) => record.recordKey === prevSelected)
          ? prevSelected
          : null;

      activeAbort = null;
      setState({
        loading: false,
        error: null,
        data: response,
        selectedRecordKey: keepSelected,
      });
      return true;
    } catch (error: unknown) {
      if (isAbortError(error)) {
        return false;
      }
      if (seq !== requestSeq || state.profileId !== profileSnapshot) {
        return false;
      }
      activeAbort = null;
      const message =
        error instanceof Error && error.message ? error.message : '加载任务记录失败';
      // On request failure, never retain stale data from another profile, and
      // clear current data so error state is unambiguous.
      setState({
        loading: false,
        error: message,
        data: null,
        selectedRecordKey: null,
      });
      return false;
    }
  };

  const setProfile = (nextProfileId: string, opts: { autoLoad?: boolean } = {}) => {
    const normalized = (nextProfileId || DEFAULT_PROFILE_ID).trim() || DEFAULT_PROFILE_ID;
    if (normalized === state.profileId && !opts.autoLoad) return;
    requestSeq += 1;
    abortInFlight();
    setState({
      profileId: normalized,
      loading: false,
      error: null,
      data: null,
      selectedRecordKey: null,
    });
    if (opts.autoLoad) {
      void refresh();
    }
  };

  const setIncludeArchived = (
    includeArchived: boolean,
    opts: { autoLoad?: boolean } = {}
  ) => {
    if (state.includeArchived === includeArchived) return;
    setState({ includeArchived });
    if (opts.autoLoad) {
      void refresh();
    }
  };

  const selectRecord = (recordKey: string | null) => {
    setState({ selectedRecordKey: recordKey });
  };

  const dispose = () => {
    requestSeq += 1;
    abortInFlight();
    listeners.clear();
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    setProfile,
    setIncludeArchived,
    selectRecord,
    refresh,
    dispose,
  };
}
