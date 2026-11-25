#!/usr/bin/env node
/**
 * Unified, isolated core verification entrypoint for Cortex (`npm run verify:core`).
 *
 * Runs deterministic, tmp-isolated test suites covering backend contracts,
 * profile/bot isolation, external agent protocols, staged workflows, kanban,
 * run engine, security/guardrail/subagent/memory extensions, model-surface
 * anti-drift checks, and frontend output/interaction contracts.
 *
 * Never touches ~/.cortex, never invokes real LLM APIs or real external CLIs.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOOK_PATH = path.join(ROOT_DIR, 'scripts', 'runtime-deps-hook.mjs');

export const CORE_TEST_SUITES = Object.freeze([
  // 1. Model surface, context engine & prompt cache contracts
  'scripts/test-model-surface.mjs',
  'scripts/test-context-engine.mjs',
  'scripts/test-cortex-compressor.mjs',
  'scripts/test-compaction-controller.mjs',
  'scripts/test-prompt-segments.mjs',
  // 2. Profile, Bot & Room isolation
  'scripts/test-profiles.mjs',
  'scripts/test-profile-isolation-boundary.mjs',
  'scripts/test-bots.mjs',
  'scripts/test-workflow-access.mjs',
  'scripts/test-staged-workflow.mjs',
  'scripts/test-room-staged-workflows.mjs',
  'scripts/test-handoff-supervision.mjs',
  'scripts/test-dual-profile-handoff.mjs',
  'scripts/test-profile-duty-isolation.mjs',
  'scripts/test-delegation-constraint.mjs',
  'scripts/test-goal-run-duty-delegation.mjs',
  'scripts/test-profile-no-external-agents.mjs',
  'scripts/test-handoff-child-no-external-agents.mjs',
  'scripts/test-f01-control-plane-auth.mjs',
  'scripts/test-f01-client-auth.mjs',
  'scripts/test-f01-subagent-auth.mjs',
  'scripts/test-f02-approval-boundary.mjs',
  'scripts/test-f02-goal-permission-ui.mjs',
  'scripts/test-f02-kanban-authority.mjs',
  'scripts/test-f02-profile-ceiling.mjs',
  'scripts/test-f02-turn-authority.mjs',
  'scripts/test-f03-safe-path.mjs',
  'scripts/test-f03-turn-tickets.mjs',
  'scripts/test-f03-host-scope.mjs',
  'scripts/test-f03-host-install-integrity.mjs',
  'scripts/test-f03-host-goal.mjs',
  'scripts/test-f03-subagent-result.mjs',
  'scripts/test-f03-external-sandbox.mjs',
  'scripts/test-f03-verifier.mjs',
  'scripts/test-f04-chat-save.mjs',
  'scripts/test-f05-storage.mjs',
  'scripts/test-f05-core.mjs',
  // 3. External agent protocols (mocked ACP / Codex / Claude Code)
  'scripts/test-external-agent-connections.mjs',
  'scripts/test-local-agent-protocols.mjs',
  // 4. Goal/Plan Run, Kanban & Guardrails
  'scripts/test-run-engine.mjs',
  'scripts/test-f06-retry.mjs',
  'scripts/test-f06-core-http.mjs',
  'scripts/test-f06-replan-guard.mjs',
  'scripts/test-f06-ui.mjs',
  'scripts/test-dynamic-task-dependencies.mjs',
  'scripts/test-conversational-goal.mjs',
  'scripts/test-goal-chat-review.mjs',
  'scripts/test-goal-chat-review-api.mjs',
  'scripts/test-goal-live-stream.mjs',
  'scripts/test-run-authorization.mjs',
  'scripts/test-plan-guard.mjs',
  'scripts/test-kanban.mjs',
  'scripts/test-kanban-goal.mjs',
  'scripts/test-tool-guardrails.mjs',
  // 5. Memory, Learning & Extension Security/Subagent policies (uses runtime-deps-hook for typebox)
  'scripts/test-memory-store.mjs',
  'scripts/test-memory-skill-evolution.mjs',
  'scripts/test-background-review.mjs',
  'scripts/test-security-policy.mjs',
  'scripts/test-bot-admission-security-review.mjs',
  'scripts/test-fusion-e2e-chains.mjs',
  'scripts/test-plan-goal-logic.mjs',
  'scripts/test-goal-system.mjs',
  'scripts/test-plan-system.mjs',
  'scripts/test-unified-task-view.mjs',
  'scripts/test-unified-tasks-ui.mjs',
  'scripts/test-subagent-policy.mjs',
  // 6. Output, Rich Blocks, Turn Evidence & UI anti-stutter contracts
  'scripts/test-output-interaction.mjs',
  'scripts/test-output-gate.mjs',
  'scripts/test-rich-blocks.mjs',
  'scripts/test-mindmap-views.mjs',
  'scripts/test-answer-display.mjs',
  'scripts/test-answer-presentation.mjs',
  'scripts/test-approval-presentation.mjs',
  'scripts/test-live-transport.mjs',
  'scripts/test-goal-event-stream-ui.mjs',
  'scripts/test-bots-private-store.mjs',
  'scripts/test-rewind-client-scope.mjs',
  'scripts/test-turn-report-ui.mjs',
  'scripts/test-turn-file-evidence.mjs',
  'scripts/test-turn-loop-guards.mjs',
  'scripts/test-file-checkpoints.mjs',
]);

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const suite of CORE_TEST_SUITES) console.log(suite);
  process.exit(0);
}

const missing = CORE_TEST_SUITES.filter((rel) => !fs.existsSync(path.join(ROOT_DIR, rel)));
if (missing.length > 0) {
  console.error('[verify:core] Missing test suite files:\n' + missing.map((f) => `  - ${f}`).join('\n'));
  process.exit(1);
}

const extraArgs = args.filter((arg) => arg !== '--list');
const nodeArgs = [
  '--import',
  HOOK_PATH,
  '--test',
  ...extraArgs,
  ...CORE_TEST_SUITES,
];

console.log(`[verify:core] Running ${CORE_TEST_SUITES.length} isolated core suites...`);
const result = spawnSync(process.execPath, nodeArgs, {
  cwd: ROOT_DIR,
  stdio: 'inherit',
  env: process.env,
});

process.exit(result.status ?? 1);
