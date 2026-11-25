export type ApprovalMode = 'ask' | 'smart' | 'full';

export interface AttachmentFile {
  id: string;
  name: string;
  size: number;
  type: string;
  mimeType?: string;
  previewUrl?: string;
  content?: string; // base64 for images, UTF-8 text for text/code files
  hasContent?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  command?: string;
  args?: Record<string, any>;
  status: 'running' | 'completed' | 'failed';
  output?: string;
  durationMs?: number;
  exitCode?: number;
}

/** Real internal subagent spawned by the engine's subagent tool. */
export interface GoalSubagentRecord {
  id: string;
  role: string;
  task: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  note?: string;
  updatedAt?: number;
}

/** Real cross-Profile handoff/delegation record (distinct from internal subagents). */
export interface GoalDelegationRecord {
  id: string;
  fromProfileId: string;
  toProfileId: string;
  task: string;
  status: string;
  note?: string;
  updatedAt?: number;
}

export interface MessageArtifact {
  name: string;
  imageId?: string;
  path: string;
  type: 'html' | 'image' | 'code' | 'doc';
  rootDir: string;
  /** Set by Core for a user-facing deliverable or an ordinary scoped write. */
  purpose?: 'deliverable' | 'change';
}

/** One workspace-relative file change in a completed turn. */
export interface TurnFileChange {
  /** Workspace-relative path with portable `/` separators. */
  path: string;
  kind: 'added' | 'modified' | 'deleted';
  additions?: number;
  deletions?: number;
  binary?: boolean;
}

/** Stored on the assistant message that owns the turn (wire event minus `type`). */
export interface MessageFileReport {
  rootDir: string;
  changes: TurnFileChange[];
  omitted?: number;
  checkpointId?: string;
}

/**
 * Ordered position metadata for a live assistant turn.
 *
 * Text/thinking entries address the existing aggregate strings — they never
 * carry a payload of their own. `start`/`end` are UTF-16 offsets into
 * `message.content` or `message.thinking.content` and `end` is exclusive.
 * Tool and approval entries point at existing aggregate/UI records by id.
 * Older history has no such metadata and is rendered by the legacy fallback.
 */
export type MessageActivity =
  | { kind: 'text' | 'thinking'; start: number; end: number }
  | { kind: 'tool'; toolId: string }
  | { kind: 'approval'; approvalId: string };

export type TurnStepStatus = 'pending' | 'in_progress' | 'done' | 'skipped' | 'failed';

export interface TurnStepItem {
  title: string;
  status: TurnStepStatus;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  attachments?: AttachmentFile[];
  thinking?: {
    content: string;
    isExpanded: boolean;
    durationMs?: number;
    isFinished: boolean;
  };
  toolCalls?: ToolCall[];
  artifacts?: MessageArtifact[];
  /** Completed-turn file report from Core. Absent on older messages. */
  fileReport?: MessageFileReport;
  /** Optional live task checklist emitted by update_steps for multi-step work. */
  steps?: TurnStepItem[];
  /** Optional concise live phase focus caption paired with steps. */
  stepFocus?: string;
  /** Optional chronological order for live output. Aggregate fields above
   *  remain complete on their own for copying, transport and old readers. */
  activity?: MessageActivity[];
  /** Total elapsed wall-clock time for this assistant turn in milliseconds. */
  durationMs?: number;
  /** Bound Goal run identity when this message streams a Goal run. */
  goalRunId?: string;
  /** Latest real event-driven Goal run lifecycle status. */
  goalPhaseStatus?: string;
  /** Concise real event-driven activity caption (e.g. active tool or step). */
  goalLiveActivity?: string;
  /** Real internal subagents created during this turn/goal (never fabricated). */
  subagents?: GoalSubagentRecord[];
  /** Real cross-Profile delegations executed during this turn/goal. */
  delegations?: GoalDelegationRecord[];
}

export interface ProjectItem {
  id: string;
  name: string;
  folderPath?: string;
  /** Codex-style session split: code folders -> 'code', everything else -> 'work'. */
  folderKind?: 'code' | 'work';
  memoryMode?: string;
  isExpanded: boolean;
  isPinned?: boolean;
  section?: string;
}

export interface ChatSession {
  id: string;
  projectId?: string;
  /** Set when this conversation was opened "in a new window" from another one:
   *  the child may read its opener to continue the task. */
  parentSessionId?: string;
  /** Long-lived task goal for this conversation. */
  goal?: string;
  /** Plan-only mode: tools are blocked except read-only inspection. */
  planMode?: boolean;
  /** Permission mode explicitly selected for this conversation. */
  approvalMode?: ApprovalMode;
  /** Explicit mode selection awaiting application to this particular Goal. */
  pendingGoalPermission?: { runId: string; mode: ApprovalMode };
  title: string;
  lastUpdated: string;
  lastUpdatedAt?: number;
  messages: Message[];
  badge?: string;
  isPinned?: boolean;
  isUnread?: boolean;
  section?: string;
  isArchived?: boolean;
}

export interface ModelConfig {
  id: string;
  name: string;
  provider: 'anthropic' | 'openai' | 'deepseek' | 'ollama' | 'custom' | string;
  modelId: string;
  api?: 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai' | string;
  baseUrl?: string;
  apiKey?: string;
  contextWindow: string;
  contextWindowTokens?: number;
  maxTokens?: number;
  description: string;
  isDefault: boolean;
  enabled: boolean;
  category: 'cloud' | 'local' | 'multimodal';
  reasoning?: boolean;
  thinkingLevels?: string[];
  isolated?: boolean;
  isConfigured?: boolean;
  hasApiKey?: boolean;
}

export interface SkillConfig {
  id: string;
  name: string;
  description: string;
  icon: string;
  enabled: boolean;
  category: 'system' | 'web' | 'code' | 'design';
  path?: string;
  scope?: string;
}

export interface RagCollection {
  id: string;
  name: string;
  fileCount: number;
  vectorCount: number;
  lastUpdated: string;
  status: 'indexed' | 'indexing' | 'error';
  enabled?: boolean;
}

export interface PerModelUsage {
  promptTokens: number;
  completionTokens: number;
  requests: number;
  costEstimate: number;
  /** Display name captured when the first tokens were recorded. */
  name?: string;
}

export interface TokenStats {
  promptTokens: number;
  completionTokens: number;
  totalCostEstimate: number;
  totalRequests: number;
  /** Version of the pricing formula used for costEstimate. */
  costVersion?: number;
  /** Per-model breakdown, keyed by engine model id (e.g. deepseek-flash). */
  byModel: Record<string, PerModelUsage>;
}

export interface CoreBridgeConfig {
  mode: 'live' | 'mock';
  serverUrl: string; // e.g. ws://127.0.0.1:8765/agent (WebSocket only)
  isConnected: boolean;
  autoReconnect: boolean;
  latencyMs?: number;
}

// Protocol events emitted by backend core
export type EngineEvent = { runId?: string } & (
  | { type: 'session_init'; sessionId: string; workspace?: { projectName: string; rootDir: string } }
  | { type: 'context_compacted'; sessionId?: string; reason?: string; tokensBefore?: number; tokensAfter?: number; error?: string }
  | { type: 'approval_request'; approvalId: string; sessionId?: string; windowId?: string; method: string; title: string; message?: string; options?: string[] }
  | { type: 'notice'; message: string }
  | { type: 'rpc_response'; rpcId?: string; command: string; success: boolean; data?: any; error?: string }
  | { type: 'step_start'; stepId: string; title: string; subTitle?: string; description?: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'thought_finish'; durationMs?: number }
  | { type: 'tool_call_start'; toolId: string; toolName: string; command?: string; args?: any }
  | { type: 'tool_call_output'; toolId: string; output: string; replace?: boolean }
  | { type: 'tool_call_finish'; toolId: string; status: 'completed' | 'failed'; durationMs?: number; output?: string }
  | { type: 'text_delta'; text: string }
  | { type: 'text_replace'; text: string }
  | { type: 'step_finish'; stepId: string; status: 'completed' | 'failed'; durationMs?: number; details?: string }
  | { type: 'steps_update'; steps: TurnStepItem[]; focus?: string }
  | { type: 'done'; totalTokens?: number; durationMs?: number }
  | { type: 'usage_update'; model?: string; usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number } }
  | { type: 'artifact_update'; artifact: MessageArtifact }
  | { type: 'turn_file_report'; rootDir: string; changes: TurnFileChange[]; omitted?: number; checkpointId?: string }
  | { type: 'error'; message: string }
);
