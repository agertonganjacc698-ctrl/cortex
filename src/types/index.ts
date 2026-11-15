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
}

export interface PipelineStep {
  id: string;
  title: string;
  subTitle: string;
  description: string;
  status: 'pending' | 'running' | 'completed' | 'failed';
  durationMs?: number;
  details?: string;
}

export interface ProjectItem {
  id: string;
  name: string;
  folderPath?: string;
  memoryMode?: string;
  isExpanded: boolean;
  isPinned?: boolean;
  section?: string;
}

export interface ChatSession {
  id: string;
  projectId?: string;
  title: string;
  lastUpdated: string;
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
  baseUrl?: string;
  apiKey?: string;
  contextWindow: string;
  description: string;
  isDefault: boolean;
  enabled: boolean;
  category: 'cloud' | 'local' | 'multimodal';
  isConfigured?: boolean;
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

export interface TokenStats {
  promptTokens: number;
  completionTokens: number;
  totalCostEstimate: number;
  totalRequests: number;
}

export interface PiAgentConfig {
  mode: 'live' | 'mock';
  serverUrl: string; // e.g. ws://127.0.0.1:8765/agent (WebSocket only)
  isConnected: boolean;
  autoReconnect: boolean;
  latencyMs?: number;
}

// Protocol events emitted by backend core
export type EngineEvent = { runId?: string } & (
  | { type: 'session_init'; sessionId: string; workspace?: { projectName: string; rootDir: string } }
  | { type: 'approval_request'; approvalId: string; method: string; title: string; message?: string; options?: string[] }
  | { type: 'notice'; message: string }
  | { type: 'rpc_response'; rpcId?: string; command: string; success: boolean; data?: any; error?: string }
  | { type: 'step_start'; stepId: string; title: string; subTitle?: string; description?: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'thought_finish'; durationMs?: number }
  | { type: 'tool_call_start'; toolId: string; toolName: string; command?: string; args?: any }
  | { type: 'tool_call_output'; toolId: string; output: string }
  | { type: 'tool_call_finish'; toolId: string; status: 'completed' | 'failed'; durationMs?: number; output?: string }
  | { type: 'text_delta'; text: string }
  | { type: 'step_finish'; stepId: string; status: 'completed' | 'failed'; durationMs?: number; details?: string }
  | { type: 'done'; totalTokens?: number; durationMs?: number }
  | { type: 'usage_update'; usage: { input: number; output: number; cacheRead?: number; cacheWrite?: number } }
  | { type: 'artifact_update'; artifact: { name: string; path?: string; type: 'html' | 'preview' | 'image' | 'code' | 'doc'; operation?: string } }
  | { type: 'error'; message: string }
);
