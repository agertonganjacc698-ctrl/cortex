/**
 * Pure approval presentation helpers.
 *
 * The engine's approval_request currently carries only method/title/message/
 * options/session metadata. A genuine independent security approval (the
 * Cortex security policy extension) and the ordinary per-tool permission gate
 * both arrive as `confirm` requests, so the distinction must be conservative:
 * only an explicit security marker or an explicit source field classifies a
 * request as security. Unknown metadata remains an ordinary permission prompt
 * and still requires an explicit answer. Nothing here can auto-approve.
 *
 * No React or browser imports: this module is covered by Node tests.
 */

export type ApprovalKind = 'security' | 'permission' | 'question';

export interface ApprovalLike {
  id: string;
  sessionId?: string;
  method?: string;
  title?: string;
  message?: string;
  options?: string[];
  /** Optional forward-compatible metadata from the engine (not sent today). */
  source?: string;
  security?: boolean;
}

const SECURITY_TITLE = /(?:^|[\s:：-])(?:cortex\s+)?security\s+(?:check|approval|policy)(?:$|[\s:：-])/i;
const SECURITY_MARKER = /\[cortex-security\]/i;
const SECURITY_ZH_TITLE = /^(?:安全(?:检查|确认|策略)|Cortex\s*安全)/;
const SECURITY_SOURCES = new Set(['security', 'cortex-security']);

export function classifyApproval(request: ApprovalLike): ApprovalKind {
  const title = String(request.title || '').trim();
  const message = String(request.message || '');
  if (request.security === true) return 'security';
  if (request.source && SECURITY_SOURCES.has(request.source.toLowerCase())) return 'security';
  if (SECURITY_MARKER.test(message)) return 'security';
  if (SECURITY_TITLE.test(title) || SECURITY_ZH_TITLE.test(title)) return 'security';
  const method = request.method || 'confirm';
  if (method === 'select' || method === 'input' || method === 'editor') {
    return 'question';
  }
  return 'permission';
}

export function isSecurityApproval(request: ApprovalLike): boolean {
  return classifyApproval(request) === 'security';
}

export interface ApprovalKindMeta {
  kind: ApprovalKind;
  label: string;
  shortLabel: string;
  description: string;
  icon: string;
  tone: 'security' | 'permission' | 'question';
}

const KIND_META: Record<ApprovalKind, ApprovalKindMeta> = {
  security: {
    kind: 'security',
    label: '安全确认',
    shortLabel: '安全',
    description: '此请求由独立安全策略触发，必须显式确认；不会被自动批准。',
    icon: 'verified_user',
    tone: 'security',
  },
  permission: {
    kind: 'permission',
    label: '工具权限',
    shortLabel: '权限',
    description: 'Agent 请求使用工具，等待你的批准。',
    icon: 'pan_tool',
    tone: 'permission',
  },
  question: {
    kind: 'question',
    label: 'Agent 提问',
    shortLabel: '提问',
    description: 'Agent 需要你的输入才能继续。',
    icon: 'help',
    tone: 'question',
  },
};

export function approvalKindMeta(kind: ApprovalKind): ApprovalKindMeta {
  return KIND_META[kind];
}

/**
 * Presentation dedupe only for the same request identity. Distinct request
 * ids are never dropped: hiding one would leave an engine turn unanswered.
 * If the same id somehow arrives with conflicting classification, the
 * security presentation wins.
 */
export function dedupeApprovals<T extends ApprovalLike>(requests: readonly T[]): T[] {
  const result: T[] = [];
  const index = new Map<string, number>();
  for (const request of requests) {
    if (!request || typeof request.id !== 'string' || !request.id) continue;
    const existing = index.get(request.id);
    if (existing === undefined) {
      index.set(request.id, result.length);
      result.push(request);
      continue;
    }
    if (isSecurityApproval(request) && !isSecurityApproval(result[existing])) {
      result[existing] = request;
    }
  }
  return result;
}

export interface ApprovalPresentation<T extends ApprovalLike> {
  all: T[];
  current: T[];
  others: T[];
  /** Auto-selected request: only ever from the active session. */
  selectedId: string | null;
  total: number;
  securityCount: number;
  currentCount: number;
  otherCount: number;
}

export function presentApprovals<T extends ApprovalLike>(
  requests: readonly T[],
  activeSessionId: string | null | undefined
): ApprovalPresentation<T> {
  const all = dedupeApprovals(requests);
  const current = all.filter((request) => Boolean(activeSessionId) && request.sessionId === activeSessionId);
  const others = all.filter((request) => !(Boolean(activeSessionId) && request.sessionId === activeSessionId));
  const selected = current.find(isSecurityApproval) ?? current[0] ?? null;
  return {
    all,
    current,
    others,
    selectedId: selected?.id ?? null,
    total: all.length,
    securityCount: all.filter(isSecurityApproval).length,
    currentCount: current.length,
    otherCount: others.length,
  };
}

export interface SessionLabelInfo {
  id: string;
  title?: string;
}

export interface SessionLabelOptions {
  activeSessionId?: string | null;
  sessions?: readonly SessionLabelInfo[];
  profileNames?: Readonly<Record<string, string>>;
}

function shortId(id: string): string {
  return id.length > 12 ? `…${id.slice(-8)}` : id;
}

/**
 * Human label for a pending approval's origin. Bot chats use `bot-<id>` and
 * are not part of useChatStore, so they stay explicitly labelled instead of
 * falling back to a bare id.
 */
export function describeApprovalSession(
  sessionId: string | null | undefined,
  options: SessionLabelOptions = {}
): string {
  if (!sessionId) return '未知会话';
  if (sessionId === options.activeSessionId) return '当前会话';
  if (sessionId.startsWith('bot-')) {
    const botId = sessionId.slice(4) || '未知';
    const name = options.profileNames?.[botId];
    return name ? `Bot 对话 · ${name}` : `Bot 对话 · ${botId}`;
  }
  const session = options.sessions?.find((item) => item.id === sessionId);
  if (session?.title) return session.title;
  return `其他会话 · ${shortId(sessionId)}`;
}

export interface ApprovalValueAction {
  kind: 'value';
  value: string;
}

export type ApprovalAction =
  | { kind: 'allow' }
  | { kind: 'deny' }
  | { kind: 'cancel' }
  | ApprovalValueAction;

export interface ApprovalOutcome {
  confirmed?: boolean;
  value?: string;
  cancelled?: boolean;
}

/**
 * Map a UI action to the exact extension response semantics.
 *
 * - confirm deny -> `confirmed:false`
 * - select/input/editor deny -> `cancelled:true` (never `confirmed:false`,
 *   which would continue with an undefined value)
 * - value/allow on a value-taking method requires non-empty content
 */
export function decideApproval(
  request: Pick<ApprovalLike, 'method'>,
  action: ApprovalAction
): ApprovalOutcome | null {
  const method = request.method || 'confirm';
  if (action.kind === 'cancel') return { cancelled: true };
  if (action.kind === 'deny') {
    return method === 'confirm' ? { confirmed: false } : { cancelled: true };
  }
  if (action.kind === 'value') {
    const value = String(action.value ?? '');
    if (!value.trim()) return null;
    if (method !== 'select' && method !== 'input' && method !== 'editor') return null;
    return { value };
  }
  return method === 'confirm' ? { confirmed: true } : null;
}

/**
 * Exactly-once answer gate for one request id. The UI claims before sending;
 * repeated clicks, keyboard events or a remounted panel cannot send a second
 * response. The store keeps a process-wide gate so two UI instances agree.
 */
export function createApprovalAnswerGate() {
  const claimed = new Set<string>();
  return {
    claim(id: string): boolean {
      if (!id || claimed.has(id)) return false;
      claimed.add(id);
      return true;
    },
    has(id: string): boolean {
      return claimed.has(id);
    },
    size(): number {
      return claimed.size;
    },
  };
}
