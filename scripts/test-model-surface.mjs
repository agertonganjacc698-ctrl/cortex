/**
 * Model-surface & collaboration-contract anti-drift test suite.
 *
 * Inspired by `dsh-superagent-prototype/tests/model-surface.spec.ts`:
 * verifies that tool names registered by Cortex extensions, server capability
 * handlers, role security invariants, rich-output prompt guidance, and shared
 * AI collaboration contracts stay aligned with the codebase.
 *
 * Pure read-only static checks: zero network, zero model calls, zero ~/.cortex I/O.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  READ_ONLY_ROLES,
  READ_ONLY_TOOLS,
  BLOCKED_CHILD_TOOLS,
  effectiveTools,
} from '../server/extensions/cortex-subagent.js';
import {
  CORTEX_FORMATTING_GUIDANCE,
  CORTEX_RICH_OUTPUT_GUIDANCE,
} from '../server/answer-presentation.mjs';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function readRepo(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

test('all server/extensions/cortex-*.js register valid, unique tool names', () => {
  const extDir = path.join(ROOT_DIR, 'server', 'extensions');
  const files = fs
    .readdirSync(extDir)
    .filter((name) => name.startsWith('cortex-') && name.endsWith('.js'))
    .sort();
  assert.ok(files.length >= 10, 'expected core cortex extension files');

  const seen = new Map();
  const toolNameRe = /registerTool\(\s*\{[\s\S]{0,240}?name:\s*(?:'([^']+)'|"([^"]+)"|TOOL_NAME)/g;
  for (const file of files) {
    const src = readRepo(path.join('server', 'extensions', file));
    let match;
    while ((match = toolNameRe.exec(src)) !== null) {
      let name = match[1] || match[2] || '';
      if (!name && match[0].includes('TOOL_NAME')) {
        const constMatch = src.match(/const\s+TOOL_NAME\s*=\s*['"]([^'"]+)['"]/);
        name = constMatch ? constMatch[1] : '';
      }
      assert.ok(name, `${file} has registerTool() with unresolved name`);
      assert.match(name, /^[a-z][a-z0-9_]{1,63}$/, `${file} tool name '${name}' must be snake_case`);
      assert.ok(
        !seen.has(name),
        `duplicate tool name '${name}' in ${file} and ${seen.get(name)}`
      );
      seen.set(name, file);
    }
  }
  assert.ok(seen.size >= 8, `expected >= 8 registered extension tools, found ${seen.size}`);
});

test('every leased capability request in cortex-workbench-capabilities.js is handled by server/workbench-capabilities.mjs', () => {
  const extSrc = readRepo('server/extensions/cortex-workbench-capabilities.js');
  const srvSrc = readRepo('server/workbench-capabilities.mjs');

  const reqRe = /request\(\s*'([a-z0-9_]+)'/g;
  const actions = new Set();
  let match;
  while ((match = reqRe.exec(extSrc)) !== null) {
    actions.add(match[1]);
  }
  assert.ok(actions.size >= 6, 'expected leased workbench capability actions');

  for (const action of actions) {
    const handled =
      srvSrc.includes(`body.tool === '${action}'`) ||
      (action === 'delegate' && srvSrc.includes("body.tool === 'delegate'") || srvSrc.includes('delegate(scope'));
    assert.ok(
      handled,
      `workbench capability action '${action}' from extension is not handled in server/workbench-capabilities.mjs`
    );
  }
});

test('read-only subagent roles never receive mutating tools and child agents never inherit blocked tools', () => {
  const parentTools = ['read', 'grep', 'find', 'ls', 'write', 'edit', 'bash', 'subagent', 'memory', 'clarify'];
  for (const role of READ_ONLY_ROLES) {
    const tools = effectiveTools(role, parentTools);
    assert.ok(Array.isArray(tools));
    for (const forbidden of ['write', 'edit', 'bash', 'subagent', 'memory']) {
      assert.ok(!tools.includes(forbidden), `read-only role '${role}' must never get '${forbidden}'`);
    }
    for (const tool of tools) {
      assert.ok(READ_ONLY_TOOLS.includes(tool), `unexpected tool '${tool}' in read-only role '${role}'`);
    }
  }

  const workerTools = effectiveTools('worker', parentTools);
  for (const blocked of ['subagent', 'memory', 'clarify']) {
    assert.ok(BLOCKED_CHILD_TOOLS.includes(blocked));
    assert.ok(!workerTools.includes(blocked), `child worker must not inherit '${blocked}'`);
  }
});

test('rich-output prompt guidance stays aligned with RichBlock supported families', () => {
  const richBlockSrc = readRepo('src/components/chat/RichBlock.tsx');
  assert.ok(CORTEX_FORMATTING_GUIDANCE.length > 100);
  assert.ok(CORTEX_RICH_OUTPUT_GUIDANCE.length > 100);

  for (const blockType of ['plan', 'decision', 'cards', 'compare', 'metrics', 'timeline', 'pipeline', 'flow']) {
    assert.ok(
      richBlockSrc.includes(`'${blockType}'`) || richBlockSrc.includes(`"${blockType}"`),
      `RichBlock.tsx must support block type '${blockType}'`
    );
  }
  assert.match(CORTEX_RICH_OUTPUT_GUIDANCE, /```cortex/);
  assert.match(CORTEX_RICH_OUTPUT_GUIDANCE, /pipeline/);
});

test('shared AI collaboration & blueprint docs exist and remain non-empty', () => {
  const requiredDocs = [
    'docs/ai/START.md',
    'docs/ai/PROJECT.md',
    'docs/ai/STATE.md',
    'docs/ai/FUSION-BLUEPRINT.md',
    'docs/ai/ACCEPTANCE.md',
    'docs/ai/TRACE-CONTRACT.md',
    'docs/ai/tasks/T001.md',
    'docs/ai/tasks/T002.md',
    'docs/ai/reports/T001-gemini.md',
  ];
  for (const rel of requiredDocs) {
    const full = path.join(ROOT_DIR, rel);
    assert.ok(fs.existsSync(full), `missing required collaboration doc: ${rel}`);
    const content = fs.readFileSync(full, 'utf8').trim();
    assert.ok(content.length > 200, `collaboration doc too short or empty: ${rel}`);
  }
});
