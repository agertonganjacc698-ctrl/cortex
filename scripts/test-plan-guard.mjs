/**
 * Hook-level tests for the generated Cortex approval extension.
 *
 * The read-only plan-mode guard lives inside APPROVAL_EXT_SOURCE (written at
 * startup to <agentDir>/extensions/cortex-approval.js). These tests evaluate
 * the template literal token itself in a throwaway VM context — never importing
 * or starting Core — so escape processing (for example `\\s` -> `\s` inside the
 * existing risky-command regex) exactly matches what Core writes at runtime.
 * The resulting module is imported with a fake bridge and its captured
 * tool_call handler is driven directly. No server import, no child processes,
 * no network.
 *
 * Run with: node --test scripts/test-plan-guard.mjs
 */

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CORE_PATH = fileURLToPath(new URL('../server/cortex-core.mjs', import.meta.url));
const TEMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-plan-guard-'));
const EXT_PATH = path.join(TEMP_DIR, 'cortex-approval.mjs');
const PLAN_FLAG_PATH = path.join(TEMP_DIR, 'plan-mode.flag');
const MISSING_FLAG_PATH = path.join(TEMP_DIR, 'missing-plan-mode.flag');

after(() => {
  fs.rmSync(TEMP_DIR, { recursive: true, force: true });
});

// Every env var the generated extension can observe. Each test starts from a
// clean slate for these keys and restores the caller's values afterwards.
const ENV_KEYS = [
  'CORTEX_BRIDGE',
  'CORTEX_SUBAGENT',
  'CORTEX_RUN_APPROVED',
  'CORTEX_RUN_APPROVAL_MODE',
  'CORTEX_PLAN_MODE_FILE',
  'CORTEX_UNATTENDED',
];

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
  assert.equal(token[0], '`', 'extracted token must start with a backtick');
  assert.equal(token[token.length - 1], '`', 'extracted token must end with a backtick');
  // Core evaluates this template literal at module load. Evaluating the same
  // token here produces exactly the bytes ensureApprovalExtension writes,
  // including escape processing (e.g. `\\s` -> `\s`). The literal must have no
  // interpolation, so the VM cannot execute Core code or start the server.
  assert.ok(!token.includes('${'), 'APPROVAL_EXT_SOURCE must stay a pure template literal');
  const source = vm.runInNewContext(`(${token})`, {}, {
    filename: 'cortex-approval-template.js',
    timeout: 1000,
  });
  assert.equal(typeof source, 'string', 'APPROVAL_EXT_SOURCE must evaluate to a string');
  assert.match(source, /bridge\.on\('tool_call'/, 'evaluated source must register tool_call');
  return source;
}

fs.writeFileSync(EXT_PATH, extractApprovalExtensionSource());
fs.writeFileSync(PLAN_FLAG_PATH, 'plan-mode\n');

const { default: approvalExtension } = await import(pathToFileURL(EXT_PATH).href);

function captureBridge() {
  const handlers = new Map();
  return {
    handlers,
    on(name, handler) {
      handlers.set(name, handler);
    },
  };
}

function makeCtx(confirmResult = true) {
  const calls = { confirm: 0, prompts: [] };
  return {
    calls,
    ui: {
      async confirm(title, detail) {
        calls.confirm += 1;
        calls.prompts.push({ title, detail });
        return confirmResult;
      },
    },
  };
}

function installHandler() {
  const bridge = captureBridge();
  approvalExtension(bridge);
  const handler = bridge.handlers.get('tool_call');
  assert.equal(typeof handler, 'function', 'tool_call handler must be registered');
  return handler;
}

async function withEnv(env, fn) {
  const saved = new Map(ENV_KEYS.map((key) => [key, process.env[key]]));
  try {
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = String(value);
    }
    return await fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const BASE_ENV = { CORTEX_BRIDGE: '1', CORTEX_SUBAGENT: undefined };

async function runTool(env, toolName, confirmResult = true, input = {}) {
  return withEnv({ ...BASE_ENV, ...env }, async () => {
    const handler = installHandler();
    const ctx = makeCtx(confirmResult);
    const result = await handler({ toolName, input }, ctx);
    return { result, ctx };
  });
}

test('approved flag cannot bypass ask-mode task authorization', async () => {
  const { result, ctx } = await runTool(
    { CORTEX_RUN_APPROVED: '1', CORTEX_RUN_APPROVAL_MODE: 'ask' },
    'bash',
    false,
    { command: 'echo hi' }
  );
  assert.equal(result?.block, true);
  assert.equal(ctx.calls.confirm, 1);
});

test('explicit full-mode task authorization allows the normal tool', async () => {
  const { result, ctx } = await runTool({ CORTEX_RUN_APPROVAL_MODE: 'full' }, 'bash', false, { command: 'echo hi' });
  assert.equal(result, undefined);
  assert.equal(ctx.calls.confirm, 0);
});

test('non-existent plan flag path leaves legacy behavior untouched', async () => {
  const { result } = await runTool(
    {
      CORTEX_RUN_APPROVED: '1',
      CORTEX_RUN_APPROVAL_MODE: 'full',
      CORTEX_PLAN_MODE_FILE: MISSING_FLAG_PATH,
    },
    'write'
  );
  assert.equal(result, undefined);
});

test('empty CORTEX_PLAN_MODE_FILE disables plan gating', async () => {
  const { result, ctx } = await runTool(
    {
      CORTEX_RUN_APPROVED: '1',
      CORTEX_RUN_APPROVAL_MODE: 'full',
      CORTEX_PLAN_MODE_FILE: '',
    },
    'write'
  );
  assert.equal(result, undefined);
  assert.equal(ctx.calls.confirm, 0);
});

test('plan mode allows read-only tools under a task-scoped full authorization', async () => {
  const readOnlyTools = [
    'read',
    'grep',
    'glob',
    'ls',
    'find',
    'ast_search',
    'ast_outline',
    'lsp_diagnostics',
    'lsp_symbols',
  ];
  for (const toolName of readOnlyTools) {
    const { result, ctx } = await runTool(
      {
        CORTEX_RUN_APPROVED: '1',
        CORTEX_RUN_APPROVAL_MODE: 'full',
        CORTEX_PLAN_MODE_FILE: PLAN_FLAG_PATH,
      },
      toolName,
      false
    );
    assert.equal(result, undefined, `${toolName} should be allowed by plan mode`);
    assert.equal(ctx.calls.confirm, 0, `${toolName} should be allowed by task-scoped full mode`);
  }
});

test('plan mode does not deny allowed read-only tools in ask mode', async () => {
  const { result, ctx } = await runTool(
    { CORTEX_RUN_APPROVAL_MODE: 'ask', CORTEX_PLAN_MODE_FILE: PLAN_FLAG_PATH },
    'read',
    true
  );
  assert.equal(result, undefined);
  assert.equal(ctx.calls.confirm, 1, 'normal ask-mode confirmation still runs for allowed tools');
});

test('plan mode denies mutating, MCP, and unknown tools before approved-run bypass', async () => {
  const deniedTools = [
    'bash',
    'powershell',
    'shell',
    'write',
    'edit',
    'patch',
    'apply_patch',
    'multi_edit',
    'delete',
    'move',
    'rename',
    'unknown_tool',
    'mcp__rea__foo',
  ];
  for (const toolName of deniedTools) {
    const { result, ctx } = await runTool(
      {
        CORTEX_RUN_APPROVED: '1',
        CORTEX_RUN_APPROVAL_MODE: 'ask',
        CORTEX_PLAN_MODE_FILE: PLAN_FLAG_PATH,
      },
      toolName,
      true
    );
    assert.ok(result && result.block === true, `${toolName} must be blocked`);
    assert.equal(typeof result.reason, 'string');
    assert.ok(result.reason.length > 0, `${toolName} denial needs a reason`);
    assert.ok(result.reason.includes(toolName), `reason should name ${toolName}`);
    assert.match(result.reason, /read-only/i);
    assert.match(result.reason, /plan mode/i);
    assert.equal(ctx.calls.confirm, 0, `${toolName} denial must not prompt`);
  }
});

test('plan mode blocks mutating tools even when approval mode is full', async () => {
  const { result, ctx } = await runTool(
    { CORTEX_RUN_APPROVAL_MODE: 'full', CORTEX_PLAN_MODE_FILE: PLAN_FLAG_PATH },
    'write',
    true
  );
  assert.ok(result && result.block === true);
  assert.match(result.reason, /read-only/i);
  assert.equal(ctx.calls.confirm, 0);
});

test('plan denial takes precedence over the unattended fail-closed path', async () => {
  const { result, ctx } = await runTool(
    {
      CORTEX_UNATTENDED: '1',
      CORTEX_RUN_APPROVAL_MODE: 'ask',
      CORTEX_PLAN_MODE_FILE: PLAN_FLAG_PATH,
    },
    'edit',
    true
  );
  assert.ok(result && result.block === true);
  assert.match(result.reason, /read-only/i);
  assert.equal(ctx.calls.confirm, 0);
});

test('user refusal in ask mode still blocks when plan mode is inactive', async () => {
  const { result } = await runTool(
    { CORTEX_RUN_APPROVAL_MODE: 'ask', CORTEX_PLAN_MODE_FILE: MISSING_FLAG_PATH },
    'bash',
    false,
    { command: 'echo hi' }
  );
  assert.ok(result && result.block === true);
  assert.match(result.reason, /拒绝/);
});
