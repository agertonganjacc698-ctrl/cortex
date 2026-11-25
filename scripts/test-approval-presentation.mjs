import assert from 'node:assert/strict';
import test, { after } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  approvalKindMeta,
  classifyApproval,
  createApprovalAnswerGate,
  decideApproval,
  dedupeApprovals,
  describeApprovalSession,
  isSecurityApproval,
  presentApprovals,
} from '../src/components/approval/approvalPresentation.ts';

const CORE_PATH = fileURLToPath(new URL('../server/cortex-core.mjs', import.meta.url));
const SECURITY_EXTENSION_PATH = fileURLToPath(
  new URL('../server/extensions/cortex-security.js', import.meta.url)
);
const EXT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-approval-presentation-'));
const APPROVAL_EXT_PATH = path.join(EXT_DIR, 'cortex-approval.mjs');
after(() => {
  fs.rmSync(EXT_DIR, { recursive: true, force: true });
});
/**
 * Evaluate the approval extension exactly as Core writes it: the template
 * literal token is evaluated in a throwaway VM context so escape processing
 * matches runtime. This never starts Core, spawns a process or uses network.
 */
function findClosingBacktick(text, from) {
  for (let index = from; index < text.length; index += 1) {
    if (text[index] !== '`') continue;
    let backslashes = 0;
    for (let back = index - 1; back >= 0 && text[back] === '\\'; back -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 0) return index;
  }
  return -1;
}

function extractApprovalExtensionSource() {
  const core = fs.readFileSync(CORE_PATH, 'utf8');
  const marker = 'const APPROVAL_EXT_SOURCE = `';
  const start = core.indexOf(marker);
  assert.notEqual(start, -1, 'APPROVAL_EXT_SOURCE declaration not found');
  const tokenStart = start + 'const APPROVAL_EXT_SOURCE = '.length;
  const bodyStart = start + marker.length;
  const end = findClosingBacktick(core, bodyStart);
  assert.notEqual(end, -1, 'closing backtick for APPROVAL_EXT_SOURCE not found');
  const token = core.slice(tokenStart, end + 1);
  assert.ok(!token.includes('${'), 'APPROVAL_EXT_SOURCE must stay a pure template literal');
  const source = vm.runInNewContext(`(${token})`, {}, {
    filename: 'cortex-approval-template.js',
    timeout: 1000,
  });
  assert.equal(typeof source, 'string');
  return source;
}

fs.writeFileSync(APPROVAL_EXT_PATH, extractApprovalExtensionSource());
const { default: approvalExtension } = await import(pathToFileURL(APPROVAL_EXT_PATH).href);
const { default: cortexSecurity } = await import(pathToFileURL(SECURITY_EXTENSION_PATH).href);

const ANSWER_ENV_KEYS = [
  'CORTEX_BRIDGE',
  'CORTEX_SUBAGENT',
  'CORTEX_RUN_APPROVED',
  'CORTEX_RUN_APPROVAL_MODE',
  'CORTEX_PLAN_MODE_FILE',
  'CORTEX_UNATTENDED',
  'CORTEX_SECURITY_MODE',
];

async function withEnv(env, fn) {
  const saved = new Map(ANSWER_ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of ANSWER_ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) process.env[key] = String(value);
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

function makeBridge() {
  const handlers = new Map();
  return {
    handlers,
    on(name, handler) { handlers.set(name, handler); },
    registerFlag() {},
    getFlag(name) { return name === 'security-mode' ? 'interactive' : undefined; },
  };
}


const permission = (overrides = {}) => ({
  id: 'approval-1',
  sessionId: 'session-a',
  method: 'confirm',
  title: '允许执行 bash ？',
  message: '{"command":"ls"}',
  ...overrides,
});

test('full access with no engine approval request renders no prompt and answers nothing', () => {
  // In full mode the server-side approval extension returns before calling
  // ctx.ui.confirm, so the engine emits no approval_request at all. The client
  // presentation must stay empty and must never synthesize an answer.
  const presentation = presentApprovals([], 'session-a');
  assert.equal(presentation.total, 0);
  assert.equal(presentation.selectedId, null);
  assert.equal(presentation.currentCount, 0);
  assert.equal(presentation.otherCount, 0);

  let answers = 0;
  const gate = createApprovalAnswerGate();
  const maybeAnswer = (request) => {
    if (request && gate.claim(request.id)) answers += 1;
  };
  maybeAnswer(null);
  assert.equal(answers, 0);
});

test('real approval extension: a basic full-access tool call never prompts', async () => {
  await withEnv(
    {
      CORTEX_BRIDGE: '1',
      CORTEX_RUN_APPROVAL_MODE: 'full',
    },
    async () => {
      const bridge = makeBridge();
      approvalExtension(bridge);
      const handler = bridge.handlers.get('tool_call');
      assert.equal(typeof handler, 'function');
      const prompts = [];
      const result = await handler(
        { toolName: 'bash', input: { command: 'rm -rf /tmp/full-access-test' } },
        {
          cwd: process.cwd(),
          ui: {
            async confirm(title, message) {
              prompts.push({ title, message });
              return true;
            },
          },
        }
      );
      assert.equal(result, undefined);
      assert.deepEqual(prompts, []);
    }
  );
});

test('real security extension: independent security approval is reachable exactly once', async () => {
  await withEnv(
    {
      CORTEX_SECURITY_MODE: 'interactive',
    },
    async () => {
      const bridge = makeBridge();
      await cortexSecurity(bridge);
      const handler = bridge.handlers.get('tool_call');
      assert.equal(typeof handler, 'function');
      const prompts = [];
      const result = await handler(
        { toolName: 'bash', input: { command: 'curl https://example.com' } },
        {
          cwd: process.cwd(),
          ui: {
            async confirm(title, message) {
              prompts.push({ title, message });
              return true;
            },
          },
        }
      );
      assert.equal(result, undefined);
      assert.equal(prompts.length, 1);
      const [prompt] = prompts;
      // This is the exact metadata the engine forwards as approval_request.
      const request = {
        id: 'security-real',
        sessionId: 'session-a',
        method: 'confirm',
        title: prompt.title,
        message: prompt.message,
      };
      assert.equal(classifyApproval(request), 'security');

      const presentation = presentApprovals([request], 'session-a');
      assert.equal(presentation.total, 1);
      assert.equal(presentation.selectedId, 'security-real');

      const gate = createApprovalAnswerGate();
      const responses = [];
      const answer = () => {
        if (!gate.claim(request.id)) return;
        responses.push(decideApproval(request, { kind: 'allow' }));
      };
      answer();
      answer();
      assert.deepEqual(responses, [{ confirmed: true }]);
    }
  );
});

test('ordinary per-tool permission prompts are distinct from security approvals', () => {
  assert.equal(classifyApproval(permission()), 'permission');
  assert.equal(isSecurityApproval(permission()), false);

  const security = permission({
    id: 'approval-security',
    title: 'Cortex security check',
    message: 'Access to a credential store was blocked pending confirmation.\n\nAllow bash?',
  });
  assert.equal(classifyApproval(security), 'security');
  assert.equal(isSecurityApproval(security), true);

  const marked = permission({
    title: '需要确认',
    message: '[cortex-security] write outside the workspace',
  });
  assert.equal(classifyApproval(marked), 'security');

  // A tool argument that happens to mention security words is not enough.
  assert.equal(
    classifyApproval(permission({
      message: '{"command":"curl https://example.com/security-policy"}',
    })),
    'permission'
  );
});

test('classifier accepts explicit forward-compatible engine metadata', () => {
  assert.equal(classifyApproval(permission({ security: true })), 'security');
  assert.equal(classifyApproval(permission({ source: 'cortex-security' })), 'security');
  assert.equal(classifyApproval(permission({ source: 'approval-gate' })), 'permission');
});

test('select/input/editor requests are questions, not permission selection', () => {
  assert.equal(classifyApproval(permission({ method: 'select', options: ['A', 'B'] })), 'question');
  assert.equal(classifyApproval(permission({ method: 'input', title: '请输入名称' })), 'question');
  assert.equal(classifyApproval(permission({ method: 'editor', title: '编辑内容' })), 'question');
  for (const kind of ['security', 'permission', 'question']) {
    const meta = approvalKindMeta(kind);
    assert.equal(meta.kind, kind);
    assert.ok(meta.label);
    assert.ok(meta.description);
  }
});

test('deny/cancel/allow keep the extension response semantics', () => {
  assert.deepEqual(decideApproval(permission(), { kind: 'allow' }), { confirmed: true });
  assert.deepEqual(decideApproval(permission(), { kind: 'deny' }), { confirmed: false });
  assert.deepEqual(decideApproval(permission(), { kind: 'cancel' }), { cancelled: true });

  const select = permission({ method: 'select' });
  assert.equal(decideApproval(select, { kind: 'allow' }), null);
  assert.deepEqual(decideApproval(select, { kind: 'deny' }), { cancelled: true });
  assert.deepEqual(decideApproval(select, { kind: 'cancel' }), { cancelled: true });
  assert.deepEqual(decideApproval(select, { kind: 'value', value: 'B' }), { value: 'B' });
  assert.equal(decideApproval(select, { kind: 'value', value: '   ' }), null);

  const editor = permission({ method: 'editor' });
  assert.deepEqual(decideApproval(editor, { kind: 'value', value: 'line\n' }), { value: 'line\n' });
  assert.equal(decideApproval(editor, { kind: 'value', value: '\n' }), null);
});

test('presentation dedupes request identity but never drops distinct requests', () => {
  const duplicate = permission();
  const deduped = dedupeApprovals([duplicate, { ...duplicate }]);
  assert.equal(deduped.length, 1);

  // If the same id arrives once as ordinary and once as security, keep the
  // security presentation instead of hiding the stronger warning.
  const securityDuplicate = permission({
    title: 'Cortex security check',
    message: '[cortex-security] network access',
  });
  const strengthened = dedupeApprovals([duplicate, securityDuplicate]);
  assert.equal(strengthened.length, 1);
  assert.equal(classifyApproval(strengthened[0]), 'security');

  const distinct = dedupeApprovals([
    permission({ id: 'a' }),
    permission({ id: 'b' }),
  ]);
  assert.equal(distinct.length, 2);
});

test('active-session approvals are selected, other sessions and Bot chats stay reachable', () => {
  const currentPermission = permission({ id: 'current-permission' });
  const currentSecurity = permission({
    id: 'current-security',
    title: 'Cortex security check',
    message: '[cortex-security] privileged write',
  });
  const otherSession = permission({ id: 'other-session', sessionId: 'session-b' });
  const botChat = permission({ id: 'bot-approval', sessionId: 'bot-reviewer' });

  const presentation = presentApprovals(
    [currentPermission, otherSession, currentSecurity, botChat],
    'session-a'
  );
  assert.equal(presentation.total, 4);
  // Security is the default only inside the active session.
  assert.equal(presentation.selectedId, 'current-security');
  assert.deepEqual(presentation.others.map((request) => request.id), ['other-session', 'bot-approval']);
  assert.equal(presentation.securityCount, 1);
  assert.equal(presentation.otherCount, 2);

  assert.equal(
    describeApprovalSession('session-a', { activeSessionId: 'session-a', sessions: [] }),
    '当前会话'
  );
  assert.equal(
    describeApprovalSession('session-b', {
      activeSessionId: 'session-a',
      sessions: [{ id: 'session-b', title: 'Fix links' }],
    }),
    'Fix links'
  );
  assert.equal(
    describeApprovalSession('bot-reviewer', {
      activeSessionId: 'session-a',
      profileNames: { reviewer: 'Reviewer Bot' },
    }),
    'Bot 对话 · Reviewer Bot'
  );
  assert.match(
    describeApprovalSession('session-unknown-123456789', { activeSessionId: 'session-a' }),
    /^其他会话 /
  );
});

test('a security approval is reachable and answerable exactly once', () => {
  const security = permission({
    id: 'security-once',
    title: 'Cortex security check',
    message: '[cortex-security] network access is independent of full access',
  });
  const presentation = presentApprovals([security], 'session-a');
  assert.ok(presentation.all.some((request) => request.id === 'security-once'));
  assert.equal(presentation.selectedId, 'security-once');
  assert.equal(classifyApproval(security), 'security');

  const gate = createApprovalAnswerGate();
  const responses = [];
  const answer = (request) => {
    if (!gate.claim(request.id)) return;
    responses.push(decideApproval(request, { kind: 'allow' }));
  };
  answer(security);
  answer(security);
  answer(security);
  assert.equal(gate.has('security-once'), true);
  assert.equal(gate.size(), 1);
  assert.deepEqual(responses, [{ confirmed: true }]);
});

test('answering another session request is possible without claiming the active one', () => {
  const gate = createApprovalAnswerGate();
  const current = permission({ id: 'current' });
  const other = permission({ id: 'other', sessionId: 'session-b' });
  assert.equal(gate.claim(other.id), true);
  assert.equal(gate.has(current.id), false);
  // A late duplicate cannot answer the other request a second time.
  assert.equal(gate.claim(other.id), false);
  assert.equal(gate.claim(current.id), true);
});
