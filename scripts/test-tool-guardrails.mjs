import test, { after } from 'node:test';
import assert from 'node:assert/strict';

import {
  canonicalJson,
  createToolGuardrailController,
  hashToolArgs,
  resolveGuardrailConfig,
} from '../server/tool-guardrails.mjs';
import cortexGuardrails from '../server/extensions/cortex-guardrails.js';

const GUARDRAIL_ENV_KEYS = [
  'CORTEX_GUARDRAIL_WARN_AFTER',
  'CORTEX_GUARDRAIL_BLOCK_AFTER',
  'CORTEX_GUARDRAIL_HARD_STOP',
  'CORTEX_GUARDRAIL_FAILURE_WARN_AFTER',
  'CORTEX_GUARDRAIL_FAILURE_HALT_AFTER',
  'CORTEX_GUARDRAIL_MODULE',
  'CORTEX_UNATTENDED',
  'CORTEX_RUN_APPROVED',
  'CORTEX_SUBAGENT',
];
const savedEnv = new Map(GUARDRAIL_ENV_KEYS.map((key) => [key, process.env[key]]));

function setEnv(values = {}) {
  for (const key of GUARDRAIL_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(values)) {
    process.env[key] = String(value);
  }
}

after(() => {
  for (const key of GUARDRAIL_ENV_KEYS) {
    const value = savedEnv.get(key);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function createFakeBridge() {
  const handlers = new Map();
  const flags = new Map();
  return {
    on(event, handler) {
      const list = handlers.get(event) || [];
      list.push(handler);
      handlers.set(event, list);
      return () => {};
    },
    registerFlag(name, options) {
      flags.set(name, { ...options, value: undefined });
    },
    getFlag(name) {
      return flags.get(name)?.value;
    },
    setFlag(name, value) {
      const entry = flags.get(name);
      if (entry) entry.value = value;
      else flags.set(name, { type: 'string', value });
    },
    registerTool() {},
    async emit(event) {
      let result;
      for (const handler of handlers.get(event.type) || []) {
        const value = await handler(event, {});
        if (value !== undefined) result = value;
        if (event.type === 'tool_call' && value?.block) return value;
      }
      return result;
    },
  };
}

async function createHarness({ env = {}, flags = {} } = {}) {
  setEnv(env);
  const bridge = createFakeBridge();
  await cortexGuardrails(bridge);
  for (const [name, value] of Object.entries(flags)) bridge.setFlag(name, value);
  await bridge.emit({ type: 'agent_start' });

  let sequence = 0;
  return {
    bridge,
    async resetTurn() {
      await bridge.emit({ type: 'agent_start' });
    },
    async call({ toolName, args = {}, result = 'result', failed = false }) {
      const toolCallId = `call-${++sequence}`;
      const blocked = await bridge.emit({
        type: 'tool_call',
        toolCallId,
        toolName,
        input: args,
      });
      if (blocked?.block) {
        return {
          blocked: true,
          terminate: blocked.terminate === true,
          reason: blocked.reason || '',
          notice: '',
        };
      }
      const hook = await bridge.emit({
        type: 'tool_result',
        toolCallId,
        toolName,
        input: args,
        content: [{ type: 'text', text: String(result) }],
        isError: failed,
      });
      const notice = Array.isArray(hook?.content)
        ? hook.content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n')
        : '';
      return { blocked: false, terminate: false, reason: '', notice };
    },
  };
}

test('identical (tool, args, result) streak warns then halts unattended', async () => {
  const harness = await createHarness({ env: { CORTEX_UNATTENDED: '1' } });
  const args = { pattern: 'needle', path: 'src' };
  const outcomes = [];
  for (let index = 0; index < 5; index += 1) {
    outcomes.push(await harness.call({ toolName: 'grep', args, result: 'needle:1' }));
  }

  assert.equal(outcomes[0].blocked, false);
  assert.equal(outcomes[1].blocked, false);
  assert.equal(outcomes[2].blocked, false);
  assert.match(outcomes[2].notice, /identical_call_streak/);
  assert.equal(outcomes[3].blocked, false);
  assert.match(outcomes[3].notice, /identical_call_streak/);
  assert.equal(outcomes[4].blocked, true);
  assert.equal(outcomes[4].terminate, true);
  assert.match(outcomes[4].reason, /cortex-guardrail/);
  assert.match(outcomes[4].reason, /different tool|change/i);
});

test('A,B repeating cycle is detected and warned interactively without blocking', async () => {
  const harness = await createHarness({ env: { CORTEX_GUARDRAIL_HARD_STOP: '0' } });
  const outcomes = [];
  for (let index = 0; index < 8; index += 1) {
    const isA = index % 2 === 0;
    outcomes.push(
      await harness.call({
        toolName: 'grep',
        args: isA ? { pattern: 'A' } : { pattern: 'B' },
        result: isA ? 'A-result' : 'B-result',
      })
    );
  }

  assert.equal(outcomes.every((outcome) => !outcome.blocked), true);
  assert.equal(
    outcomes.some((outcome) => /identical_cycle/.test(outcome.notice)),
    true
  );
});

test('A,B cycle is blocked unattended when the next lap starts after 4 laps', async () => {
  const harness = await createHarness({ env: { CORTEX_UNATTENDED: '1' } });
  const outcomes = [];
  for (let index = 0; index < 9; index += 1) {
    const isA = index % 2 === 0;
    outcomes.push(
      await harness.call({
        toolName: 'grep',
        args: isA ? { pattern: 'A' } : { pattern: 'B' },
        result: isA ? 'A-result' : 'B-result',
      })
    );
  }

  assert.equal(outcomes.slice(0, 8).every((outcome) => !outcome.blocked), true);
  assert.equal(
    outcomes.slice(0, 8).some((outcome) => /identical_cycle/.test(outcome.notice)),
    true
  );
  assert.equal(outcomes[8].blocked, true);
  assert.equal(outcomes[8].terminate, true);
  assert.match(outcomes[8].reason, /cycle|different tool|change/i);
});

test('same-tool failures warn at 3 and halt at 8 with different arguments', async () => {
  const harness = await createHarness({ env: { CORTEX_UNATTENDED: '1' } });
  const outcomes = [];
  for (let index = 0; index < 8; index += 1) {
    outcomes.push(
      await harness.call({
        toolName: 'read',
        args: { path: `file-${index}.txt` },
        result: `error ${index}`,
        failed: true,
      })
    );
  }

  assert.match(outcomes[2].notice, /same_tool_failure/);
  assert.match(outcomes[7].notice, /same_tool_failure_halt/);

  const blocked = await harness.call({
    toolName: 'read',
    args: { path: 'file-9.txt' },
    result: 'error 9',
    failed: true,
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.terminate, true);
  assert.match(blocked.reason, /different tool|blocker|change/i);
});

test('idempotent no-progress is detected across intervening calls', async () => {
  const harness = await createHarness({ env: { CORTEX_UNATTENDED: '1' } });
  const readArgs = { path: 'config.json' };
  const reads = [];
  const greps = [];
  for (let lap = 0; lap < 5; lap += 1) {
    reads.push(await harness.call({ toolName: 'read', args: readArgs, result: 'same body' }));
    greps.push(
      await harness.call({
        toolName: 'grep',
        args: { pattern: `p${lap}` },
        result: `hit ${lap}`,
      })
    );
  }

  assert.match(reads[2].notice, /idempotent_no_progress/);
  assert.equal(reads[4].blocked, true);
  assert.equal(reads[4].terminate, true);
  assert.equal(greps.every((outcome) => !outcome.blocked), true);
});

test('pollers are exempt from identical-call notices and blocks', async () => {
  const harness = await createHarness({ env: { CORTEX_UNATTENDED: '1' } });
  const pollers = [
    { toolName: 'process_manage', args: { action: 'status', id: 'job-1' } },
    { toolName: 'job_get_result', args: { job_id: 'job-1' } },
    { toolName: 'deploy_poll', args: { deployment: 'd-1' } },
  ];

  for (const poller of pollers) {
    for (let index = 0; index < 8; index += 1) {
      const outcome = await harness.call({ ...poller, result: 'running' });
      assert.equal(outcome.blocked, false);
      assert.equal(outcome.notice, '');
    }
  }
});

test('interactive mode is warn-only even past the block threshold', async () => {
  const harness = await createHarness({ env: { CORTEX_GUARDRAIL_HARD_STOP: '0' } });
  const outcomes = [];
  for (let index = 0; index < 8; index += 1) {
    outcomes.push(
      await harness.call({
        toolName: 'grep',
        args: { pattern: 'same' },
        result: 'same result',
      })
    );
  }

  assert.equal(outcomes.every((outcome) => !outcome.blocked), true);
  assert.equal(outcomes.some((outcome) => /identical_call_streak/.test(outcome.notice)), true);
  assert.equal(outcomes.every((outcome) => outcome.terminate === false), true);
});

test('config resolves env thresholds and unattended hard-stop defaults', () => {
  const base = resolveGuardrailConfig({});
  assert.equal(base.hardStopEnabled, false);
  assert.equal(base.unattended, false);
  assert.equal(base.warnAfter, 3);
  assert.equal(base.blockAfter, 5);
  assert.equal(base.sameToolFailureWarnAfter, 3);
  assert.equal(base.sameToolFailureHaltAfter, 8);

  for (const env of [
    { CORTEX_UNATTENDED: '1' },
    { CORTEX_RUN_APPROVED: '1' },
    { CORTEX_SUBAGENT: '1' },
  ]) {
    const config = resolveGuardrailConfig(env);
    assert.equal(config.unattended, true);
    assert.equal(config.hardStopEnabled, true);
  }

  assert.equal(
    resolveGuardrailConfig({
      CORTEX_UNATTENDED: '1',
      CORTEX_GUARDRAIL_HARD_STOP: '0',
    }).hardStopEnabled,
    false
  );

  const custom = resolveGuardrailConfig({
    CORTEX_GUARDRAIL_WARN_AFTER: '4',
    CORTEX_GUARDRAIL_BLOCK_AFTER: '6',
    CORTEX_GUARDRAIL_FAILURE_WARN_AFTER: '2',
    CORTEX_GUARDRAIL_FAILURE_HALT_AFTER: '9',
  });
  assert.equal(custom.warnAfter, 4);
  assert.equal(custom.blockAfter, 6);
  assert.equal(custom.sameToolFailureWarnAfter, 2);
  assert.equal(custom.sameToolFailureHaltAfter, 9);
});

test('edit -> test workflows do not trip failure or repetition detectors', async () => {
  const harness = await createHarness({ env: { CORTEX_UNATTENDED: '1' } });
  for (let index = 0; index < 10; index += 1) {
    const edit = await harness.call({
      toolName: 'edit',
      args: { path: `src/f-${index}.ts`, oldText: 'a', newText: 'b' },
      result: 'ok',
    });
    const bash = await harness.call({
      toolName: 'bash',
      args: { command: `npm test -- f-${index}` },
      result: '1 failing',
      failed: true,
    });
    assert.equal(edit.blocked, false);
    assert.equal(bash.blocked, false);
    assert.equal(edit.notice, '');
    assert.equal(bash.notice, '');
  }
});

test('canonical args are order-independent and different results break the streak', () => {
  assert.equal(canonicalJson({ b: 2, a: { d: 4, c: 3 } }), '{"a":{"c":3,"d":4},"b":2}');
  assert.equal(hashToolArgs({ a: 1, b: 2 }), hashToolArgs({ b: 2, a: 1 }));
  assert.notEqual(hashToolArgs({ a: 1 }), hashToolArgs({ a: 2 }));

  const controller = createToolGuardrailController({
    config: { hardStopEnabled: true, unattended: true },
  });
  controller.beginTurn();
  const argsOrderOne = { alpha: 1, beta: { two: 2, one: 1 } };
  const argsOrderTwo = { beta: { one: 1, two: 2 }, alpha: 1 };
  for (const args of [argsOrderOne, argsOrderTwo, argsOrderOne]) {
    controller.onToolCall({ toolName: 'grep', args });
    controller.onToolResult({ toolName: 'grep', args, result: 'same', failed: false });
  }
  const status = controller.getStatus();
  assert.equal(status.consecutive.count, 3);
  assert.equal(status.counts.warnings > 0, true);

  const controllerWithChangingResults = createToolGuardrailController({
    config: { hardStopEnabled: true, unattended: true },
  });
  controllerWithChangingResults.beginTurn();
  for (let index = 0; index < 6; index += 1) {
    controllerWithChangingResults.onToolCall({ toolName: 'grep', args: { pattern: 'x' } });
    controllerWithChangingResults.onToolResult({
      toolName: 'grep',
      args: { pattern: 'x' },
      result: `result-${index}`,
      failed: false,
    });
  }
  const changingStatus = controllerWithChangingResults.getStatus();
  assert.equal(changingStatus.consecutive.count, 1);
  assert.equal(changingStatus.counts.warnings, 0);
  assert.equal(changingStatus.counts.blocks + changingStatus.counts.halts, 0);
});

test('status and decisions never contain raw arguments or raw results', () => {
  const secretArgs = { path: 'TOP-SECRET-ARG-9f3a', token: 'TOP-SECRET-ARG-9f3a' };
  const secretResult = 'SECRET-RESULT-VALUE-77';
  const controller = createToolGuardrailController({
    config: { hardStopEnabled: true, unattended: true },
  });
  controller.beginTurn();
  for (let index = 0; index < 3; index += 1) {
    controller.onToolCall({ toolName: 'read', args: secretArgs });
    controller.onToolResult({ toolName: 'read', args: secretArgs, result: secretResult, failed: false });
  }

  const statusText = JSON.stringify(controller.getStatus());
  assert.equal(statusText.includes('TOP-SECRET-ARG-9f3a'), false);
  assert.equal(statusText.includes(secretResult), false);
  assert.equal(statusText.includes(hashToolArgs(secretArgs)), true);
  const status = controller.getStatus();
  assert.equal(status.recentCalls.length, 3);
  assert.equal(status.recentCalls[0].toolName, 'read');
  assert.equal(typeof status.recentCalls[0].argsHash, 'string');
  assert.equal(typeof status.recentCalls[0].resultHash, 'string');
  assert.equal(status.recentCalls[0].argsHash, hashToolArgs(secretArgs));
});

test('guardrail refusals do not feed failures, warnings, or blocks', () => {
  const controller = createToolGuardrailController({
    config: { hardStopEnabled: true, unattended: true },
  });
  controller.beginTurn();
  const args = { pattern: 'refused' };
  for (let index = 0; index < 10; index += 1) {
    controller.onToolCall({ toolName: 'grep', args });
    const decision = controller.onToolResult({
      toolName: 'grep',
      args,
      result: '[cortex-guardrail] Blocked grep: repeated identical call',
      failed: true,
    });
    assert.equal(decision.action, 'allow');
    assert.equal(decision.ignored, true);
  }

  const status = controller.getStatus();
  assert.equal(status.counts.failures, 0);
  assert.equal(status.counts.warnings, 0);
  assert.equal(status.counts.blocks, 0);
  assert.equal(status.counts.halts, 0);
  assert.equal(status.counts.ignoredRefusals, 10);
});

test('beginTurn resets counters and the extension resets on agent_start', async () => {
  const controller = createToolGuardrailController({
    config: { hardStopEnabled: true, unattended: true },
  });
  controller.beginTurn();
  for (let index = 0; index < 2; index += 1) {
    controller.onToolCall({ toolName: 'grep', args: { pattern: 'reset' } });
    controller.onToolResult({
      toolName: 'grep',
      args: { pattern: 'reset' },
      result: 'same',
      failed: false,
    });
  }
  controller.beginTurn();
  assert.deepEqual(controller.getStatus().counts, {
    calls: 0,
    failures: 0,
    warnings: 0,
    blocks: 0,
    halts: 0,
    ignoredRefusals: 0,
  });
  assert.equal(
    controller.onToolCall({ toolName: 'grep', args: { pattern: 'reset' } }).action,
    'allow'
  );

  const harness = await createHarness({ env: { CORTEX_UNATTENDED: '1' } });
  for (let index = 0; index < 2; index += 1) {
    await harness.call({ toolName: 'grep', args: { pattern: 'reset' }, result: 'same' });
  }
  await harness.resetTurn();
  const afterReset = await harness.call({
    toolName: 'grep',
    args: { pattern: 'reset' },
    result: 'same',
  });
  assert.equal(afterReset.blocked, false);
  assert.equal(afterReset.notice, '');
});

test('CLI flags override env config and attended hard stop blocks without halting', async () => {
  const harness = await createHarness({
    env: {},
    flags: {
      'guardrail-warn-after': '2',
      'guardrail-block-after': '3',
      'guardrail-hard-stop': true,
    },
  });
  const args = { pattern: 'z' };
  const outcomes = [];
  for (let index = 0; index < 3; index += 1) {
    outcomes.push(await harness.call({ toolName: 'grep', args, result: 'z' }));
  }

  assert.match(outcomes[1].notice, /identical_call_streak/);
  assert.equal(outcomes[2].blocked, true);
  assert.equal(outcomes[2].terminate, false);
  assert.match(outcomes[2].reason, /cortex-guardrail/);
});
