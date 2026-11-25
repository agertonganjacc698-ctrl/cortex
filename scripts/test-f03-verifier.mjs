import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { createRunRecord, createRunStore } from '../server/run-store.mjs';
import { createRunExecutor } from '../server/run-executor.mjs';
import { verifyRun, runCommandOnce, canonicalWorkspacePath, criteriaFingerprint } from '../server/run-verifier.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-verifier-')));
const home = path.join(root, 'home'), scratch = path.join(root, 'scratch'), workspace = path.join(home, 'workspace');
for (const dir of [home, scratch, workspace]) fs.mkdirSync(dir, { recursive: true });
const scope = { workspace, scratch, hostHome: home, profileId: 'default', sessionId: 's1', turnId: 't1', readOnly: false, noShell: false };
const allow = () => ({ allowed: true });
function authorized(command, options = {}) {
  const run = createRunRecord({ mode: 'goal', sessionId: 's1', workspacePath: workspace, prompt: 'verify' });
  const criterion = { id: 'cmd', description: '合成命令', type: 'command', command, ...options };
  run.plan = { version: 1, acceptance: [criterion], tasks: [] };
  run.goal.successCriteria = [criterion];
  run.approvedPlanVersion = 1;
  run.authorization = { planVersion: 1, permissionMode: 'full', workspacePath: canonicalWorkspacePath(workspace), criteriaHash: criteriaFingerprint(run), approvedAt: new Date().toISOString() };
  return run;
}
async function check(command, options = {}) {
  return verifyRun(authorized(command, options.criterion), { workspacePath: workspace, commandSandboxScope: scope, authorizeCommand: allow, ...options.verify });
}

test('missing authority, forbidden shell, boundary rejection and missing isolation never dispatch', async () => {
  let dispatched = 0;
  for (const [verify, code] of [
    [{ commandSandboxScope: undefined }, 'SANDBOX_SCOPE_MISSING'],
    [{ commandSandboxScope: { ...scope, noShell: true } }, 'SHELL_FORBIDDEN'],
    [{ authorizeCommand: undefined }, 'BOUNDARY_REQUIRED'],
    [{ authorizeCommand: () => ({ allowed: false, code: 'DENIED' }) }, 'DENIED'],
    [{ authorizeCommand: () => { throw Error('synthetic'); } }, 'BOUNDARY_ERROR'],
    [{ commandSandboxScope: { ...scope, workspace: home } }, 'SANDBOX_UNAVAILABLE'],
  ]) {
    const result = await check('echo no > should-not-exist', { verify: { ...verify, beforeCommand: () => { dispatched++; } } });
    assert.equal(result.checks[0].code, code);
    assert.equal(result.checks[0].attempts, 0);
  }
  assert.equal(dispatched, 0);
  assert.equal(fs.existsSync(path.join(workspace, 'should-not-exist')), false);
});

test('unsupported OS fails closed; on macOS isolated work and read-only ceiling are enforced', async () => {
  const result = await check('[ "$CORTEX_RUN_VERIFY" = 1 ] && printf ok > proof');
  if (process.platform !== 'darwin') {
    assert.equal(result.checks[0].code, 'SANDBOX_UNAVAILABLE');
    assert.equal(fs.existsSync(path.join(workspace, 'proof')), false);
    return;
  }
  assert.equal(result.status, 'passed', JSON.stringify(result));
  assert.equal(fs.readFileSync(path.join(workspace, 'proof'), 'utf8'), 'ok');
  const readonly = await check('printf denied > readonly-proof', { verify: { commandSandboxScope: { ...scope, readOnly: true } } });
  assert.notEqual(readonly.status, 'passed');
  assert.equal(fs.existsSync(path.join(workspace, 'readonly-proof')), false);
});

test('macOS sandbox denies external file, parent env, descendants and network', async () => {
  const secret = path.join(home, 'vault', 'secret'); fs.mkdirSync(path.dirname(secret)); fs.writeFileSync(secret, 'synthetic');
  const server = net.createServer(socket => socket.end()); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const command = `base=..; file="$base"/vault/secret; if /bin/cat "$file" >/dev/null 2>&1; then exit 11; fi; if /bin/sh -c 'cat "$1"' x "$file" >/dev/null 2>&1; then exit 12; fi; if [ -n "$F03_SYNTHETIC_PARENT_SECRET" ]; then exit 13; fi; if /usr/bin/nc -G 1 127.0.0.1 ${server.address().port} >/dev/null 2>&1; then exit 14; fi; exit 0`;
    const result = await check(command);
    if (process.platform !== 'darwin') assert.equal(result.checks[0].code, 'SANDBOX_UNAVAILABLE');
    else assert.equal(result.status, 'passed', JSON.stringify(result));
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('spawn failure carries host-proven not-dispatched evidence', async () => {
  const result = await runCommandOnce({ command: '/nonexistent-f03-executable', args: [], options: { cwd: workspace, env: {}, stdio: ['ignore', 'pipe', 'pipe'] } }, 1000);
  assert.equal(result.spawnError, true);
  assert.equal(result.effectEvidence.kind, 'not_dispatched');
});

test('executor clears unknown for host-proven no-dispatch, not for an executed failure', async () => {
  for (const evidence of [true, false, 'cleanupIncomplete']) {
    const dir = fs.mkdtempSync(path.join(root, 'store-'));
    const store = createRunStore(dir), run = authorized('exit 7');
    run.status = 'running'; run.goal.status = 'running'; store.createRun(run);
    const executor = createRunExecutor({ store, defaultWorkspacePath: workspace, runTask: async () => ({ text: 'unused' }),
      verify: async (_run, context) => {
        const criterion = { id: 'cmd', command: 'exit 7' };
        const gate = context.beforeCommand(criterion);
        const check = { id: 'cmd', type: 'command', status: evidence === true ? 'blocked' : 'failed',
          ...(evidence === true ? { effectEvidence: { kind: 'not_dispatched' } } : {}),
          ...(evidence === 'cleanupIncomplete' ? { cleanupIncomplete: true } : {}) };
        context.onCommandResult(criterion, check, gate);
        return { status: evidence === true ? 'blocked' : 'failed', checks: [check] };
      } });
    await executor.execute(run.id);
    const action = store.getRun(run.id).verificationActions[0];
    assert.equal(action.effect, evidence === true ? 'not_dispatched' : 'unknown');
  }
});

test('pause terminates the sandbox command and its child process', async () => {
  const pidFile = path.join(workspace, 'child.pid');
  const command = 'sleep 30 & echo $! > child.pid; wait';
  const result = await check(command, { verify: { shouldStop: () => fs.existsSync(pidFile) } });
  if (process.platform !== 'darwin') {
    assert.equal(result.checks[0].code, 'SANDBOX_UNAVAILABLE');
    assert.equal(fs.existsSync(pidFile), false);
    return;
  }
  assert.equal(result.checks[0].aborted, true, JSON.stringify(result));
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  let alive = true;
  for (let i = 0; i < 30 && alive; i++) {
    try { process.kill(pid, 0); await new Promise(resolve => setTimeout(resolve, 50)); }
    catch (error) { if (error.code === 'ESRCH') alive = false; else throw error; }
  }
  assert.equal(alive, false, 'descendant must terminate before retry/resume');
});

test('host scope identity must match the actual run', async () => {
  for (const mismatch of [{ ...scope, profileId: 'other' }, { ...scope, sessionId: 'other' }]) {
    let gateCalls = 0;
    const result = await check('true', { verify: { commandSandboxScope: mismatch, beforeCommand: () => { gateCalls++; } } });
    assert.equal(result.checks[0].code, 'SANDBOX_SCOPE_MISMATCH');
    assert.equal(gateCalls, 0);
  }
});

test('a stop after intent but before spawn reports proven not-dispatched', async () => {
  let stop = false, returned;
  const result = await check('printf invoked > not-started', { verify: {
    shouldStop: () => stop,
    beforeCommand: () => { stop = true; return { actionId: 'intent' }; },
    onCommandResult: (_criterion, check) => { returned = check; },
  } });
  if (process.platform !== 'darwin') {
    assert.equal(result.checks[0].code, 'SANDBOX_UNAVAILABLE');
  } else {
    assert.equal(returned.effectEvidence.kind, 'not_dispatched');
    assert.equal(result.checks[0].aborted, true);
  }
  assert.equal(fs.existsSync(path.join(workspace, 'not-started')), false);
});

test('timeout bounds drain when a detached fixture holds inherited pipes', async () => {
  // Deliberately exercises only the low-level host process primitive with a
  // synthetic child; it is not a production bypass for verifyRun's sandbox.
  const script = `const {spawn}=require('node:child_process');const child=spawn('/bin/sleep',['4'],{detached:true,stdio:'inherit'});console.log(child.pid);setTimeout(()=>{},10000)`;
  const start = Date.now();
  const result = await runCommandOnce({ command: process.execPath, args: ['-e', script],
    options: { cwd: workspace, env: {}, stdio: ['ignore', 'pipe', 'pipe'] } }, 200);
  assert.ok(Date.now() - start < 4000);
  assert.equal(result.timedOut, true);
  assert.equal(result.cleanupIncomplete, true);
  assert.equal(result.effectEvidence, undefined);
  const pid = Number(result.evidence.trim().split(/\s+/)[0]);
  assert.ok(Number.isInteger(pid) && pid > 0);
  try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
});

test('incomplete cleanup after detached child prevents even read-only retries', async () => {
  const script = `const {spawn}=require('node:child_process');const c=spawn('/bin/sleep',['4'],{detached:true,stdio:'inherit'});console.log(c.pid);setTimeout(()=>{},10000)`;
  const command = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(script)}`;
  const roots = ['/opt/homebrew'].filter(root => fs.existsSync(root));
  const result = await check(command, { criterion: { timeoutMs: 200, retries: 2, retryDelayMs: 10 },
    verify: { commandSandboxScope: { ...scope, trustedReadRoots: roots }, isReadOnlyCommand: () => true } });
  if (process.platform !== 'darwin') {
    assert.equal(result.checks[0].code, 'SANDBOX_UNAVAILABLE');
    return;
  }
  const item = result.checks[0];
  assert.equal(item.timedOut, true, JSON.stringify(item));
  assert.equal(item.cleanupIncomplete, true, JSON.stringify(item));
  assert.equal(item.attempts, 1);
  const pid = Number(item.evidence.trim().split(/\s+/)[0]);
  assert.ok(Number.isInteger(pid) && pid > 0);
  try { process.kill(pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
});
