/**
 * T005 regression suite for Profile workspace isolation, /api/mcp scoping,
 * and structured Profile capability boundary enforcement.
 *
 * Run: node --test scripts/test-profile-isolation-boundary.mjs
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  hydrateWorkspaceShards,
  selectProfileShard,
} from '../src/lib/workspaceProfileIsolation.ts';
import registerProfileInstructions, {
  profileSettingsPath,
  readProfileSettings,
} from '../server/extensions/cortex-profile-settings.js';
import {
  defaultProfileBoundary,
  evaluateToolCallAgainstBoundary,
  extractCommandTokens,
  isDefaultProfileBoundary,
  normalizeProfileBoundary,
  renderBoundaryPromptSection,
} from '../server/profile-boundary.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('workspace profile isolation: migrates legacy projects to default and isolates named profiles', () => {
  const legacyPersisted = {
    projects: [
      { id: 'proj-cortex', name: 'Demo', folderPath: '/demo' },
      { id: 'proj-1', name: 'MainRepo', folderPath: '/work/main' },
      { id: 'proj-dup', name: 'MainRepoDup', folderPath: '/work/main' },
    ],
    projectName: 'MainRepo',
  };

  // Starting on `default` gets migrated real projects (demo + dup stripped)
  const defaultState = hydrateWorkspaceShards(legacyPersisted, 'default');
  assert.equal(defaultState.activeProfileId, 'default');
  assert.equal(defaultState.projects.length, 1);
  assert.equal(defaultState.projects[0].id, 'proj-1');
  assert.equal(defaultState.projectName, 'MainRepo');

  // Switching to named profile `research` starts clean — zero leakage from `default`
  const researchState = selectProfileShard(defaultState, 'research');
  assert.equal(researchState.activeProfileId, 'research');
  assert.deepEqual(researchState.projects, []);
  assert.equal(researchState.projectName, '');

  // Adding a project inside `research` and switching back to `default` preserves both shards
  const withResearchProj = {
    ...researchState,
    projects: [{ id: 'proj-r1', name: 'MarketNotes', folderPath: '/work/research' }],
    projectName: 'MarketNotes',
  };
  const backToDefault = selectProfileShard(withResearchProj, 'default');
  assert.equal(backToDefault.projects.length, 1);
  assert.equal(backToDefault.projects[0].id, 'proj-1');
  assert.equal(backToDefault.projectsByProfile.research.length, 1);
  assert.equal(backToDefault.projectsByProfile.research[0].id, 'proj-r1');

  // Hydrating directly into a named profile from legacy storage never leaks default projects into it
  const directNamed = hydrateWorkspaceShards(legacyPersisted, 'analyst');
  assert.deepEqual(directNamed.projects, []);
  assert.equal(directNamed.projectsByProfile.default.length, 1);
});

test('ProfileBoundary: enforces read_only, no_shell, custom allowlist, deny-wins precedence, and blockedCommands', () => {
  assert.equal(isDefaultProfileBoundary(defaultProfileBoundary()), true);
  assert.equal(renderBoundaryPromptSection(defaultProfileBoundary()), '');

  // Read-only mode
  const ro = normalizeProfileBoundary({ specialty: '只读代码审查', toolMode: 'read_only' });
  assert.equal(evaluateToolCallAgainstBoundary(ro, { toolName: 'read' }).allowed, true);
  assert.equal(evaluateToolCallAgainstBoundary(ro, { toolName: 'grep' }).allowed, true);
  assert.equal(evaluateToolCallAgainstBoundary(ro, { toolName: 'session_search' }).allowed, true);
  assert.equal(evaluateToolCallAgainstBoundary(ro, { toolName: 'write' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(ro, { toolName: 'edit' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(ro, { toolName: 'bash' }).allowed, false);
  assert.match(renderBoundaryPromptSection(ro), /Read-only inspection/);
  assert.match(renderBoundaryPromptSection(ro), /只读代码审查/);

  // No-shell mode
  const noShell = normalizeProfileBoundary({ toolMode: 'no_shell' });
  assert.equal(evaluateToolCallAgainstBoundary(noShell, { toolName: 'edit' }).allowed, true);
  assert.equal(evaluateToolCallAgainstBoundary(noShell, { toolName: 'write' }).allowed, true);
  assert.equal(evaluateToolCallAgainstBoundary(noShell, { toolName: 'bash' }).allowed, false);

  // Custom allowlist + deny-wins precedence
  const custom = normalizeProfileBoundary({
    toolMode: 'custom',
    allowedTools: ['read', 'grep', 'edit'],
    disallowedTools: ['edit'],
  });
  assert.equal(evaluateToolCallAgainstBoundary(custom, { toolName: 'read' }).allowed, true);
  assert.equal(evaluateToolCallAgainstBoundary(custom, { toolName: 'edit' }).allowed, false);
  assert.equal(evaluateToolCallAgainstBoundary(custom, { toolName: 'write' }).allowed, false);

  // Blocked shell commands across env vars, paths, pipes, and chains
  assert.deepEqual(
    extractCommandTokens('FOO=1 /usr/bin/env BAR=2 /bin/rm -rf /tmp/x && curl https://example.com'),
    ['rm', 'curl']
  );
  const cmdGuard = normalizeProfileBoundary({
    toolMode: 'full',
    blockedCommands: ['rm', 'sudo'],
  });
  assert.equal(
    evaluateToolCallAgainstBoundary(cmdGuard, { toolName: 'bash', args: { command: 'ls -la | grep foo' } }).allowed,
    true
  );
  const blocked = evaluateToolCallAgainstBoundary(cmdGuard, {
    toolName: 'bash',
    args: { command: 'echo ok && /bin/rm -rf build' },
  });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'PROFILE_COMMAND_BLOCKED');
});

test('cortex-profile-settings extension: backward-compatible read, prompt injection, and runtime tool_call block', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-prof-boundary-'));
  const profileHome = path.join(tmp, 'profiles', 'reviewer');
  const stateDir = path.join(profileHome, 'state');
  fs.mkdirSync(stateDir, { recursive: true });

  const prevEnv = {
    CORTEX_STATE_DIR: process.env.CORTEX_STATE_DIR,
    CORTEX_PROFILE_HOME: process.env.CORTEX_PROFILE_HOME,
    CORTEX_PROFILE: process.env.CORTEX_PROFILE,
  };

  try {
    // Legacy settings file without `boundary` field reads cleanly with default boundary
    fs.writeFileSync(
      profileSettingsPath(stateDir),
      JSON.stringify({ instructions: 'Be concise.', updatedAt: '2026-11-24T00:00:00Z' }),
      'utf8'
    );
    const legacyRead = readProfileSettings(stateDir);
    assert.equal(legacyRead.instructions, 'Be concise.');
    assert.equal(legacyRead.boundary.toolMode, 'full');

    // Write structured read_only boundary
    fs.writeFileSync(
      profileSettingsPath(stateDir),
      JSON.stringify({
        instructions: 'Review code carefully.',
        boundary: {
          specialty: '独立只读评审',
          toolMode: 'read_only',
          maxTurnsPerRun: 12,
          handoffTargets: ['default'],
        },
        updatedAt: '2026-11-24T01:00:00Z',
      }),
      'utf8'
    );

    process.env.CORTEX_STATE_DIR = stateDir;
    process.env.CORTEX_PROFILE_HOME = profileHome;
    process.env.CORTEX_PROFILE = 'reviewer';

    const handlers = new Map();
    registerProfileInstructions({
      on(eventName, fn) {
        handlers.set(eventName, fn);
      },
    });

    const sections = {};
    handlers.get('before_agent_start')({ systemPromptOptions: { sections } });
    assert.match(sections.cortex_profile_instructions, /Review code carefully/);
    assert.match(sections.cortex_profile_boundary, /独立只读评审/);
    assert.match(sections.cortex_profile_boundary, /12 steps/);

    const allowRead = handlers.get('tool_call')({ toolName: 'read', input: { path: 'a.ts' } });
    assert.equal(allowRead, undefined);

    const denyWrite = handlers.get('tool_call')({ toolName: 'write', input: { path: 'a.ts' } });
    assert.equal(denyWrite.block, true);
    assert.match(denyWrite.reason, /仅只读检查/);
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('/api/mcp profile scoping contract: Core and SettingsModal both scope MCP requests by Profile', () => {
  const coreSrc = fs.readFileSync(path.join(ROOT, 'server/cortex-core.mjs'), 'utf8');
  assert.match(coreSrc, /function readMcpServers\(profile = null\)/);
  assert.match(coreSrc, /path\.join\(ctx\.agentDir, 'mcp\.json'\)/);
  assert.match(coreSrc, /if \(url\.pathname === '\/api\/mcp' && req\.method === 'GET'\) \{\s*try \{\s*const profile = requestProfile\(url\);/);

  const settingsSrc = fs.readFileSync(path.join(ROOT, 'src/components/settings/SettingsModal.tsx'), 'utf8');
  assert.ok(settingsSrc.includes("withProfileParam('/api/mcp', scope.profileId)"));
  assert.ok(settingsSrc.includes("if (settingsActiveTab === 'tab-mcp') void loadMcpServers();"));
});
