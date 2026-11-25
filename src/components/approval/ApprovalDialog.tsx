/**
 * The global fixed approval modal was removed: it covered the whole app and
 * duplicated the composer surface. Approvals now render inline above the
 * composer through InlineApproval, which the app shell mounts inside the chat
 * column (FloatingInput). This alias stays only so stale imports cannot bring
 * back a blocking overlay.
 */
export { InlineApproval as ApprovalDialog, InlineApproval as default } from './InlineApproval';
