import type {
  Message,
  MessageArtifact,
  MessageFileReport,
  TurnFileChange,
} from '../types';

/**
 * Pure presentation/normalization helpers for the completed-turn file report
 * and real deliverable cards.
 *
 * The wire contract stores workspace-relative paths with portable `/`
 * separators. Nothing here reads the filesystem or infers output from model
 * prose: the report and cards come only from actual Core events.
 */

/** Collapsed file report shows at most this many rows. */
export const MAX_COLLAPSED_FILE_CHANGES = 4;

const MAX_PATH_LENGTH = 4096;

/** Deliverable output formats accepted from historical artifact events. */
export const DELIVERABLE_FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'md',
  'markdown',
  'txt',
  'csv',
  'tsv',
  'xlsx',
  'xls',
  'docx',
  'doc',
  'pdf',
  'json',
  'html',
  'htm',
  'zip',
  'dmg',
  'tar',
  'gz',
  'tgz',
]);

const FILE_TYPE_LABELS: Record<string, string> = {
  md: 'Markdown',
  markdown: 'Markdown',
  mdx: 'MDX',
  txt: '文本',
  csv: 'CSV',
  tsv: 'TSV',
  xlsx: 'Excel 表格',
  xls: 'Excel 表格',
  docx: 'Word 文档',
  doc: 'Word 文档',
  pdf: 'PDF 文档',
  json: 'JSON',
  html: 'HTML',
  htm: 'HTML',
  zip: 'ZIP 压缩包',
  dmg: 'DMG 磁盘映像',
  tar: 'TAR 归档',
  gz: 'GZIP 归档',
  tgz: 'TGZ 归档',
  png: 'PNG 图片',
  jpg: 'JPEG 图片',
  jpeg: 'JPEG 图片',
  gif: 'GIF 图片',
  webp: 'WebP 图片',
  svg: 'SVG 图片',
  ts: 'TypeScript',
  tsx: 'TSX',
  js: 'JavaScript',
  jsx: 'JSX',
  css: 'CSS',
  scss: 'SCSS',
  py: 'Python',
  rs: 'Rust',
  go: 'Go',
  java: 'Java',
  rb: 'Ruby',
  php: 'PHP',
  sh: 'Shell',
  bash: 'Shell',
  zsh: 'Shell',
  yml: 'YAML',
  yaml: 'YAML',
  toml: 'TOML',
  sql: 'SQL',
  xml: 'XML',
};

function isNonNegativeInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value >= 0
  );
}

function normalizeSlashes(value: string): string {
  return value.replace(/\\/g, '/');
}

/**
 * Validate one workspace-relative, portable path. Absolute paths, drive
 * letters, `.`/`..` segments, empty segments and control characters fail
 * closed. Backslashes are accepted only as separators and normalized to `/`.
 */
export function normalizeWorkspaceRelativePath(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  if (!value || value.length > MAX_PATH_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  const path = normalizeSlashes(value);
  if (path.startsWith('/') || /^[A-Za-z]:\//.test(path)) return null;
  const segments = path.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    return null;
  }
  return segments.join('/');
}

/** Basename with either separator, without a trailing separator. */
export function fileBasename(value: unknown): string {
  if (typeof value !== 'string') return '';
  const path = normalizeSlashes(value).replace(/\/+$/, '');
  const index = path.lastIndexOf('/');
  return index >= 0 ? path.slice(index + 1) : path;
}

/** Lowercase extension without the dot, or '' when there is none. */
export function fileExtension(value: unknown): string {
  const name = fileBasename(value);
  const index = name.lastIndexOf('.');
  if (index <= 0 || index === name.length - 1) return '';
  return name.slice(index + 1).toLowerCase();
}

/** Human-readable file type derived from the real path, not artifact.type. */
export function fileTypeLabel(value: unknown): string {
  const extension = fileExtension(value);
  if (!extension) return '文件';
  return FILE_TYPE_LABELS[extension] || extension.toUpperCase();
}

const FILE_BADGES: Record<string, string> = {
  markdown: 'MD',
  mdx: 'MDX',
  text: 'TXT',
  htm: 'HTML',
  jpeg: 'JPG',
};

/** Short format badge for a deliverable card. */
export function fileTypeBadge(value: unknown): string {
  const extension = fileExtension(value);
  if (!extension) return 'FILE';
  return FILE_BADGES[extension] || extension.slice(0, 4).toUpperCase();
}

export function fileChangeKindLabel(kind: TurnFileChange['kind']): string {
  if (kind === 'added') return '新增';
  if (kind === 'deleted') return '删除';
  return '修改';
}

/**
 * Convert an event/artifact path into a safe workspace-relative path.
 * Absolute paths must be strictly inside `rootDir`; a sibling with a matching
 * string prefix (`/root-other` under `/root`) is rejected.
 */
export function workspaceRelativeArtifactPath(
  pathValue: unknown,
  rootValue: unknown
): string | null {
  if (typeof pathValue !== 'string' || typeof rootValue !== 'string') return null;
  const path = normalizeSlashes(pathValue);
  if (!path || path.length > MAX_PATH_LENGTH) return null;
  if (!path.startsWith('/') && !/^[A-Za-z]:\//.test(path)) {
    return normalizeWorkspaceRelativePath(path);
  }
  const root = normalizeSlashes(rootValue).replace(/\/+$/, '');
  if (!root) return null;
  const prefix = `${root}/`;
  const exact = path.startsWith(prefix);
  const driveInsensitive =
    /^[A-Za-z]:\//.test(root) && path.toLowerCase().startsWith(prefix.toLowerCase());
  if (!exact && !driveInsensitive) return null;
  return normalizeWorkspaceRelativePath(path.slice(prefix.length));
}

/**
 * Join a verified workspace root and a validated relative path. Used only
 * after the caller has matched the event root with the live Workbench root.
 */
export function joinWorkspacePath(
  rootValue: unknown,
  relativeValue: unknown
): string | null {
  if (typeof rootValue !== 'string') return null;
  const relative = normalizeWorkspaceRelativePath(relativeValue);
  if (!relative) return null;
  const root = normalizeSlashes(rootValue).replace(/\/+$/, '');
  if (!root || root === '/') return null;
  return `${root}/${relative}`;
}

/** Input shape accepted from the WS event before validation. */
export interface TurnFileReportInput {
  rootDir?: unknown;
  changes?: unknown;
  omitted?: unknown;
  checkpointId?: unknown;
}

/**
 * Validate a `turn_file_report` event into the stored message shape. Invalid
 * rows and counts are dropped rather than guessed; duplicate paths keep the
 * last event's net result. A malformed root/changes array rejects the report.
 */
export function normalizeTurnFileReport(
  input: TurnFileReportInput | null | undefined
): MessageFileReport | null {
  if (!input || typeof input !== 'object') return null;
  const rootDir = typeof input.rootDir === 'string' ? input.rootDir : '';
  if (!rootDir || rootDir.length > MAX_PATH_LENGTH) return null;
  if (/[\u0000-\u001f\u007f]/.test(rootDir)) return null;
  if (!Array.isArray(input.changes)) return null;

  const byPath = new Map<string, TurnFileChange>();
  for (const raw of input.changes) {
    if (!raw || typeof raw !== 'object') continue;
    const candidate = raw as Record<string, unknown>;
    const path = normalizeWorkspaceRelativePath(candidate.path);
    const kindValue = candidate.kind;
    const kind =
      kindValue === 'added' ||
      kindValue === 'modified' ||
      kindValue === 'deleted'
        ? kindValue
        : null;
    if (!path || !kind) continue;
    const change: TurnFileChange = { path, kind };
    const additions = candidate.additions;
    const deletions = candidate.deletions;
    if (isNonNegativeInteger(additions)) change.additions = additions;
    if (isNonNegativeInteger(deletions)) change.deletions = deletions;
    if (candidate.binary === true) change.binary = true;
    // Replacing an existing key keeps the first row position but the latest
    // net result, matching Core's per-turn dedupe.
    byPath.set(path, change);
  }

  const report: MessageFileReport = {
    rootDir,
    changes: Array.from(byPath.values()),
  };
  const omitted = input.omitted;
  if (isNonNegativeInteger(omitted)) report.omitted = omitted;
  if (
    typeof input.checkpointId === 'string' &&
    /^[A-Za-z0-9_-]{4,80}$/.test(input.checkpointId)
  ) {
    report.checkpointId = input.checkpointId;
  }
  return report;
}

/** Apply a validated report to the message it is bound to. */
export function applyTurnFileReport(
  message: Message,
  report: MessageFileReport
): Message {
  return {
    ...message,
    fileReport: {
      ...report,
      changes: report.changes.map((change) => ({ ...change })),
    },
  };
}

export interface TurnReportRunScope {
  runId: string;
  sessionId: string;
  assistantMsgId: string;
}

/**
 * Resolve the exact owning assistant message for a report frame. The frame must
 * carry the explicit runId of this live run; missing, empty and mismatched
 * runIds never bind (old messages simply have no report).
 */
export function bindTurnFileReport(
  run: TurnReportRunScope | null | undefined,
  event: { runId?: string } | null | undefined
): { sessionId: string; messageId: string } | null {
  if (!run || !run.runId || !run.sessionId || !run.assistantMsgId) return null;
  const eventRunId = typeof event?.runId === 'string' ? event.runId : '';
  if (!eventRunId.trim() || eventRunId !== run.runId) return null;
  return { sessionId: run.sessionId, messageId: run.assistantMsgId };
}

/** Rows visible in the collapsed (<= 4) or expanded report. */
export function visibleFileChanges<T>(
  changes: readonly T[] | null | undefined,
  expanded: boolean
): T[] {
  const items = Array.isArray(changes) ? changes : [];
  return expanded ? items.slice() : items.slice(0, MAX_COLLAPSED_FILE_CHANGES);
}

export type FileLineCountView =
  | { kind: 'counts'; additions: number | null; deletions: number | null }
  | { kind: 'binary' }
  | { kind: 'unavailable' };

/**
 * Honest per-file line counts. Binary files and missing/invalid counts are
 * reported as unavailable; nothing is inferred or totalled.
 */
export function fileLineCountView(
  change: { additions?: unknown; deletions?: unknown; binary?: unknown } | null | undefined
): FileLineCountView {
  if (change?.binary === true) return { kind: 'binary' };
  const additionsValue = change?.additions;
  const deletionsValue = change?.deletions;
  const additions = isNonNegativeInteger(additionsValue) ? additionsValue : null;
  const deletions = isNonNegativeInteger(deletionsValue) ? deletionsValue : null;
  if (additions === null && deletions === null) return { kind: 'unavailable' };
  return { kind: 'counts', additions, deletions };
}

/** `+N`, `−N`, or an explicit per-direction unavailable label. */
export function formatLineCountLabel(
  value: number | null,
  direction: 'additions' | 'deletions'
): string {
  if (value === null) {
    return direction === 'additions' ? '新增不可用' : '删除不可用';
  }
  return `${direction === 'additions' ? '+' : '−'}${value}`;
}

/**
 * Whether an event artifact should render as a real deliverable card.
 * Generated images keep their existing viewer and never become cards.
 */
export function isDeliverableArtifact(
  artifact: MessageArtifact | null | undefined
): boolean {
  if (!artifact || typeof artifact !== 'object') return false;
  if (!artifact.path || !artifact.rootDir) return false;
  if (artifact.imageId || artifact.type === 'image') return false;
  if (artifact.purpose === 'deliverable') return true;
  // An explicit non-deliverable purpose wins over extension recognition.
  if (artifact.purpose) return false;
  return DELIVERABLE_FILE_EXTENSIONS.has(fileExtension(artifact.path));
}

/** Deduplicated deliverable cards, in first-event order with latest data. */
export function selectDeliverableArtifacts(
  artifacts: readonly MessageArtifact[] | null | undefined
): MessageArtifact[] {
  const byPath = new Map<string, MessageArtifact>();
  const items = Array.isArray(artifacts) ? artifacts : [];
  for (const artifact of items) {
    if (!isDeliverableArtifact(artifact)) continue;
    byPath.set(artifact.path, artifact);
  }
  return Array.from(byPath.values());
}
