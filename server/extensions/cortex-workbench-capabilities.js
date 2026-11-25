import { Type } from 'typebox';

const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'multi_edit', 'multiedit', 'multi-edit']);
const MAX_OBSERVATION_PATHS = 12;
const MAX_PATH_LENGTH = 4096;
const MAX_PENDING_OBSERVATIONS = 128;
const MAX_TOOL_CALL_ID_LENGTH = 256;
// Profiles are local ids (server/profiles.mjs PROFILE_ID_RE), never paths.
const PROFILE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function asObject(value) {
  return value && typeof value === 'object' ? value : {};
}

function toolCallId(event) {
  const candidates = [event?.toolCallId, event?.tool_call_id, event?.callId, event?.id];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const value = candidate.trim();
    if (value && value.length <= MAX_TOOL_CALL_ID_LENGTH) return value;
  }
  return '';
}

/**
 * Extract only named write/edit/multi-edit targets from the tool call. Bash
 * and every other tool are ignored; shell-created files are published
 * explicitly through publish_artifact instead of being inferred.
 */
function observationPaths(event) {
  const toolName = String(event?.toolName || event?.name || '').toLowerCase();
  if (!WRITE_TOOL_NAMES.has(toolName)) return [];
  const input = asObject(event?.input ?? event?.args ?? event?.arguments);
  const candidates = [input.path, input.file_path, input.filePath, input.file];
  for (const key of ['edits', 'files', 'operations']) {
    const list = input[key];
    if (!Array.isArray(list)) continue;
    for (const item of list.slice(0, MAX_OBSERVATION_PATHS)) {
      const entry = asObject(item);
      candidates.push(entry.path, entry.file_path, entry.filePath);
    }
  }
  const seen = new Set();
  const paths = [];
  for (const candidate of candidates) {
    if (typeof candidate !== 'string') continue;
    const value = candidate.trim();
    if (!value || value.length > MAX_PATH_LENGTH || seen.has(value)) continue;
    seen.add(value);
    paths.push(value);
    if (paths.length >= MAX_OBSERVATION_PATHS) break;
  }
  return paths;
}

function failedToolResult(event) {
  if (event?.isError === true || event?.error) return true;
  if (['failed', 'aborted', 'cancelled'].includes(event?.status)) return true;
  if (event?.aborted === true || event?.cancelled === true) return true;
  const details = asObject(event?.details ?? event?.result);
  if (details.isError === true || details.error || details.aborted === true || details.cancelled === true) {
    return true;
  }
  return false;
}

function evidenceSignal(signal) {
  const timeout = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(2000)
    : null;
  if (signal && timeout && typeof AbortSignal.any === 'function') return AbortSignal.any([signal, timeout]);
  return signal || timeout || undefined;
}

export default function registerCapabilities(engine) {
  const endpoint = process.env.CORTEX_CAPABILITY_URL;
  if (!endpoint || process.env.CORTEX_SUBAGENT === '1' || process.env.CORTEX_HANDOFF_CHILD === '1') return;
  const kind = process.env.CORTEX_CAPABILITY_KIND;

  async function request(tool, params, signal, token = process.env.CORTEX_CAPABILITY_TOKEN || '') {
    const response = await fetch(endpoint, {
      method: 'POST',
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': token },
      body: JSON.stringify({ ...params, tool }),
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(data.error || 'Cortex 工具请求失败');
    return { content: [{ type: 'text', text: JSON.stringify(data) }], details: data };
  }

  // Internal observation requests are deliberately not engine.registerTool calls,
  // so the model can never invoke them. They share the turn-scoped lease.
  const observeWrites = !kind;
  const pendingObservations = new Map();
  if (observeWrites && typeof engine.on === 'function') {
    engine.on('tool_call', async (event, ctx) => {
      try {
        const id = toolCallId(event);
        const paths = observationPaths(event);
        if (!id || !paths.length) return;
        const token = process.env.CORTEX_CAPABILITY_TOKEN || '';
        // Awaited by the engine, so the before snapshot is stored before the actual
        // file operation runs. Failures only disable this observation.
        const result = await request(
          'file_evidence',
          { action: 'before', toolCallId: id, paths, toolName: String(event?.toolName || '') },
          evidenceSignal(ctx?.signal), token
        );
        if (result?.details?.observed > 0) {
          pendingObservations.set(id, token);
          if (pendingObservations.size > MAX_PENDING_OBSERVATIONS) {
            const oldest = pendingObservations.keys().next().value;
            pendingObservations.delete(oldest);
          }
        }
      } catch {
        // Fail open: never block or alter the real tool operation.
      }
    });
    engine.on('tool_result', async (event, ctx) => {
      const id = toolCallId(event);
      if (!id || !pendingObservations.has(id)) return;
      const token = pendingObservations.get(id);
      pendingObservations.delete(id);
      try {
        const action = failedToolResult(event) ? 'abort' : 'after';
        await request(
          'file_evidence',
          { action, toolCallId: id, isError: action === 'abort' },
          evidenceSignal(ctx?.signal), token
        );
      } catch {
        // Incomplete evidence is omitted at finalize; actual work is unaffected.
      }
    });
  }

  if (!kind) {
    engine.registerTool({
      name: 'publish_artifact',
      label: '发布交付物',
      description: 'Publish an existing workspace file created by shell commands as a deliverable card in Cortex. Use for finished reports, data tables, documents or packages (.md, .txt, .csv, .tsv, .xlsx, .docx, .pdf, .json, .html, .zip, .dmg, .tar, .gz). The file must already exist inside the current workspace. Never use this for ordinary source code.',
      parameters: Type.Object({
        path: Type.String({ minLength: 1, maxLength: 4096 }),
      }),
      execute: (_call, params, signal) => request('publish_artifact', params, signal),
    });
    engine.registerTool({
      name: 'run_staged_workflow',
      label: '阶段协作',
      description: 'Run a staged collaboration only when the user explicitly asks for staged parallel work with a Reviewer. Independent tool-free worker processes produce structured artifacts and separate Reviewer processes verify each one; only verified key@version artifacts unblock later stages. Pass the user-approved versioned plan. Report the actual verified result and exact artifacts; never claim progress, status or success that is not verified. Workflow nodes must never execute commands.',
      parameters: Type.Object({
        workflowId: Type.String({ minLength: 1, maxLength: 128 }),
        title: Type.String({ minLength: 1, maxLength: 200 }),
        seeds: Type.Array(Type.Object({
          key: Type.String({ minLength: 1, maxLength: 64 }),
          version: Type.Integer({ minimum: 1, maximum: 64 }),
          value: Type.Unknown(),
        }), { maxItems: 16 }),
        stages: Type.Array(Type.Object({
          id: Type.String({ minLength: 1, maxLength: 64 }),
          label: Type.String({ minLength: 1, maxLength: 200 }),
          tasks: Type.Array(Type.Object({
            id: Type.String({ minLength: 1, maxLength: 64 }),
            title: Type.String({ minLength: 1, maxLength: 200 }),
            instruction: Type.String({ minLength: 1, maxLength: 4000 }),
            required: Type.Boolean(),
            inputs: Type.Array(Type.Object({
              key: Type.String({ minLength: 1, maxLength: 64 }),
              version: Type.Integer({ minimum: 1, maximum: 64 }),
            }), { maxItems: 8 }),
            output: Type.Object({
              key: Type.String({ minLength: 1, maxLength: 64 }),
              version: Type.Integer({ minimum: 1, maximum: 64 }),
            }),
            criteria: Type.Array(Type.Object({
              id: Type.String({ minLength: 1, maxLength: 64 }),
              description: Type.String({ minLength: 1, maxLength: 500 }),
            }), { minItems: 1, maxItems: 8 }),
            // Optional local Profile ids for this task. Omitted means the owner
            // Profile. The server rechecks existence and the receiver's inbound
            // grant on every dispatch; these fields can never grant access.
            workerProfileId: Type.Optional(Type.String({
              minLength: 1, maxLength: 64, pattern: PROFILE_ID_PATTERN.source,
            })),
            reviewerProfileId: Type.Optional(Type.String({
              minLength: 1, maxLength: 64, pattern: PROFILE_ID_PATTERN.source,
            })),
          }), { minItems: 1, maxItems: 12 }),
        }), { minItems: 1, maxItems: 6 }),
      }),
      execute: (_call, params, signal) => request('run_staged_workflow', params, signal),
    });
    // Choices only: granting inbound access is a user-only Profile setting and
    // is deliberately not exposed as a model-callable tool.
    engine.registerTool({
      name: 'list_workflow_profiles',
      label: '可用的阶段协作 Profile',
      description: 'List the local Profiles that have authorized this Profile to route staged workflow or delegated handoff tasks to them. Use an id from this list as toProfileId (or workerProfileId/reviewerProfileId); omitted is rejected for delegate_profile. This read-only tool cannot grant access, and it is unavailable in planning, direct-chat or side-chat turns.',
      parameters: Type.Object({}),
      execute: (_call, params, signal) => request('list_workflow_profiles', params, signal),
    });
    engine.registerTool({
      name: 'delegate_profile',
      label: '跨 Profile 委派',
      description: 'Delegate one explicit subtask serially to another authorized local Profile so it runs independently in its own workspace, skills, memory, and tool boundary, then returns its real deliverables, summary, and execution status back to this session. You must pass an explicit toProfileId (never guess). Only declared workspace input files are staged for the target Profile; full chat history and private memory are never copied. Target completion does not equal review acceptance (check accepted/status).',
      parameters: Type.Object({
        toProfileId: Type.String({
          minLength: 1,
          maxLength: 64,
          pattern: PROFILE_ID_PATTERN.source,
        }),
        title: Type.String({ minLength: 1, maxLength: 200 }),
        briefing: Type.String({ minLength: 1, maxLength: 6000 }),
        background: Type.Optional(Type.String({ maxLength: 4000 })),
        deliveryRequirements: Type.Optional(Type.String({ maxLength: 2000 })),
        artifacts: Type.Optional(Type.Array(Type.Object({
          path: Type.String({ minLength: 1, maxLength: 500 }),
          summary: Type.Optional(Type.String({ maxLength: 300 })),
        }), { maxItems: 12 })),
        criteria: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 400 }), { maxItems: 12 })),
        constraints: Type.Optional(Type.Object({
          readOnly: Type.Optional(Type.Boolean()),
          noShell: Type.Optional(Type.Boolean()),
          maxTurns: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          timeoutMs: Type.Optional(Type.Integer({ minimum: 5000, maximum: 600000 })),
          notes: Type.Optional(Type.Array(Type.String({ maxLength: 300 }), { maxItems: 12 })),
        })),
        requireReview: Type.Optional(Type.Boolean()),
        idempotencyKey: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
      }),
      execute: (_call, params, signal) => request('delegate_profile', params, signal),
    });
  }

  const profileEnv = String(process.env.CORTEX_PROFILE || '').trim();
  const externalAgentDenied =
    process.env.CORTEX_EXTERNAL_AGENT_ALLOWED === '0' ||
    (Boolean(profileEnv) && profileEnv !== 'default' && process.env.CORTEX_EXTERNAL_AGENT_ALLOWED !== '1');

  if (!externalAgentDenied && (!kind || kind === 'delegate')) {
    engine.registerTool({
      name: 'list_external_agents',
      label: '可用外部 Agent',
      description: 'List installed external agents that the user has enabled for this Profile. Use their IDs when delegating.',
      parameters: Type.Object({}),
      execute: (_call, params, signal) => request('list_external_agents', params, signal),
    });
    engine.registerTool({
      name: 'delegate_agent',
      label: '委派外部 Agent',
      description: 'Delegate an explicitly requested development task to an authorized external Agent in the current project. Wait for its actual output and changed files, then verify the work. The task prompt must not contain credentials.',
      parameters: Type.Object({
        agentId: Type.Optional(Type.String()),
        prompt: Type.String({ minLength: 1, maxLength: 12000 }),
      }),
      execute: (_call, params, signal) => request('delegate', params, signal),
    });
  }
  if (!kind || kind === 'image') {
    engine.registerTool({
      name: 'generate_image',
      label: '生成图片',
      description: 'Generate an image with the Profile image model when requested by the user. Set useLatest to edit the most recent generated image, or useAttachedImage to edit the reference image attached to this turn. The app shows the result as a real artifact.',
      parameters: Type.Object({
        prompt: Type.String({ minLength: 1, maxLength: 4000 }),
        aspectRatio: Type.Optional(Type.Union([
          Type.Literal('1:1'), Type.Literal('3:2'), Type.Literal('2:3'),
          Type.Literal('16:9'), Type.Literal('9:16'),
        ])),
        referenceImageId: Type.Optional(Type.String()),
        useLatest: Type.Optional(Type.Boolean()),
        useAttachedImage: Type.Optional(Type.Boolean()),
      }),
      execute: (_call, params, signal) => request('image', params, signal),
    });
  }
}
