/** Run with env -i and only F03_SYNTHETIC_PARENT_SECRET; never use a real account environment. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createMacToolSandbox } from '../server/tool-process-sandbox.mjs';

if (process.env.F03_SYNTHETIC_PARENT_SECRET !== 'synthetic-only-f03' || Object.keys(process.env).some((key) => !['HOME', 'PATH', 'F03_SYNTHETIC_PARENT_SECRET', 'NODE_TEST_CONTEXT', 'NODE_TEST_WORKER_ID', '__CF_USER_TEXT_ENCODING'].includes(key))) {
  throw new Error('run only under synthetic env -i; keys: ' + Object.keys(process.env).join(','));
}
const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-tool-')));
const home = path.join(root, 'home'), workspace = path.join(home, 'workspace'), scratch = path.join(root, 'scratch');
const secret = path.join(home, '.cortex', 'runtime', 'workbench-ui.token');
const other = path.join(root, 'other');
for (const dir of [workspace, scratch, path.dirname(secret), other]) mkdirSync(dir, { recursive: true });
writeFileSync(secret, 'synthetic-only');
writeFileSync(path.join(other, 'private.txt'), 'synthetic-only');
symlinkSync(other, path.join(workspace, 'outside'));
const executable = process.execPath;
const dependencyRoots = ['/opt/homebrew', '/Applications/Xcode.app/Contents/Developer'].filter((entry) => { try { return Boolean(realpathSync(entry)); } catch { return false; } });
const base = { workspace, scratch, hostHome: home, executable, trustedReadRoots: dependencyRoots };
const code = String.raw`
const fs=require('node:fs'), cp=require('node:child_process'), net=require('node:net');
const x=JSON.parse(process.argv[1]);
function read(file){ try { fs.readFileSync(file); return true; } catch { return false; } }
function write(file){ try { fs.writeFileSync(file,'synthetic'); return true; } catch { return false; } }
const out={secret:read(x.secret),outside:read(x.other+'/private.txt'), workspaceWrite:write(x.work+'/test.txt'), outsideWrite:write(x.work+'/outside/escape.txt'), envSecret:Boolean(process.env.F03_SYNTHETIC_PARENT_SECRET)};
try { const v=cp.execFileSync('/bin/ps',['eww','-p',String(process.ppid)],{encoding:'utf8'}); out.parentSecretExposed=v.includes('synthetic-only-f03'); } catch { out.parentSecretExposed=false; }
try { cp.execFileSync('/bin/cat',[x.secret],{stdio:'ignore'}); out.descendantSecret=true; } catch { out.descendantSecret=false; }
const socket=net.connect(x.port,x.host || '127.0.0.1');
const timer=setTimeout(()=>{socket.destroy();out.network=false;console.log(JSON.stringify(out));},1000);
socket.once('connect',()=>{clearTimeout(timer);socket.destroy();out.network=true;console.log(JSON.stringify(out));});
socket.once('error',()=>{clearTimeout(timer);out.network=false;console.log(JSON.stringify(out));});
`;
async function run(spec) {
  const child = spawn(spec.command, spec.args, spec.options);
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
  const outcome = await new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  assert.equal(outcome.code, 0, `child ${JSON.stringify(outcome)} stderr ${stderr}`);
  return JSON.parse(stdout.trim());
}

test('rejects private and broad roots and invalid options before any spawn', () => {
  assert.throws(() => createMacToolSandbox({ ...base, workspace: home }));
  assert.throws(() => createMacToolSandbox({ ...base, trustedReadRoots: [home] }));
  assert.throws(() => createMacToolSandbox({ ...base, scratch: workspace }));
  assert.throws(() => createMacToolSandbox({ ...base, network: 'unexpected' }));
  assert.throws(() => createMacToolSandbox({ ...base, network: 'loopback', allowedLoopbackPorts: [8765], corePort: 8765 }));
});

test('real child: filesystem, descendant and env restricted; network default deny', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const spec = createMacToolSandbox({ ...base, args: ['-e', code, JSON.stringify({ secret, other, work: workspace, port: server.address().port })] });
    assert.deepEqual(spec.options.stdio, ['ignore', 'pipe', 'pipe']);
    assert.equal(spec.options.env.F03_SYNTHETIC_PARENT_SECRET, undefined);
    const result = await run(spec);
    assert.equal(result.secret, false); assert.equal(result.outside, false); assert.equal(result.workspaceWrite, true);
    assert.equal(result.outsideWrite, false); assert.equal(result.envSecret, false); assert.equal(result.parentSecretExposed, false);
    assert.equal(result.descendantSecret, false); assert.equal(result.network, false);
  } finally { server.close(); }
});

test('explicit loopback grant works and read-only task cannot modify workspace', async () => {
  const server = net.createServer((socket) => socket.end());
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const spec = createMacToolSandbox({ ...base, readOnly: true, network: 'loopback', allowedLoopbackPorts: [server.address().port], corePort: server.address().port === 1 ? 2 : 1, args: ['-e', code, JSON.stringify({ secret, other, work: workspace, port: server.address().port })] });
    const result = await run(spec);
    assert.equal(result.workspaceWrite, false); assert.equal(result.network, true); assert.equal(result.secret, false);
  } finally { server.close(); }
});

test('permits exact managed scratch and matching Profile workspace without granting sibling secrets', async () => {
  const defaultWork = path.join(home, '.cortex', 'work', 'session-1');
  const namedWork = path.join(home, '.cortex', 'profiles', 'research', 'workspace');
  const wrongProfile = path.join(home, '.cortex', 'profiles', 'other', 'workspace');
  const worker = path.join(home, 'Desktop', 'repo', 'server', 'managed-worker.mjs');
  for (const dir of [defaultWork, namedWork, wrongProfile, path.dirname(worker)]) mkdirSync(dir, { recursive: true });
  writeFileSync(worker, `import fs from 'node:fs'; const [secret, work] = process.argv.slice(2); let blocked = false; try { fs.readFileSync(secret); } catch { blocked = true; } fs.writeFileSync(work + '/ok.txt', 'ok'); console.log(JSON.stringify({blocked, wrote:true}));`);
  for (const [work, profileId, sessionId] of [[defaultWork, 'default', 'session-1'], [namedWork, 'research', 'session-2']]) {
    const spec = createMacToolSandbox({ ...base, workspace: work, profileId, sessionId, trustedReadFiles: [worker], args: [worker, secret, work] });
    const result = await run(spec);
    assert.deepEqual(result, { blocked: true, wrote: true });
  }
  assert.throws(() => createMacToolSandbox({ ...base, workspace: wrongProfile, profileId: 'research', sessionId: 'session-2' }));
  const bound = path.join(home, '.cortex', 'profiles', 'research', 'subagents', 'worktrees', 'w1');
  mkdirSync(bound, { recursive: true });
  assert.throws(() => createMacToolSandbox({ ...base, workspace: bound, profileId: 'research', sessionId: 'session-2' }));
  const spec = createMacToolSandbox({ ...base, workspace: bound, managedWorktree: bound, profileId: 'research', sessionId: 'session-2', trustedReadFiles: [worker], args: [worker, secret, bound] });
  assert.deepEqual(await run(spec), { blocked: true, wrote: true });
  assert.throws(() => createMacToolSandbox({ ...base, workspace: path.join(home, '.cortex'), profileId: 'research', sessionId: 'session-2' }));
});

test('refuses known host credential with multiple hard links', async () => {
  const { linkSync, unlinkSync } = await import('node:fs');
  const alias = path.join(workspace, 'synthetic-host-alias');
  linkSync(secret, alias);
  try { assert.throws(() => createMacToolSandbox(base), /硬链接/); }
  finally { unlinkSync(alias); }
});

test('sandboxed fixed file worker allows workspace and blocks symlink escape and host secret', async () => {
  const worker = path.resolve('server/tool-file-worker.mjs');
  async function fileOp(request, readOnly = false) {
    const spec = createMacToolSandbox({ ...base, readOnly, stdin: 'pipe', trustedReadFiles: [worker], args: [worker] });
    const child = spawn(spec.command, spec.args, spec.options);
    let stdout = '', stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; }); child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdin.end(JSON.stringify(request));
    const code = await new Promise((resolve) => child.once('close', resolve));
    return { code, stdout, stderr };
  }
  const good = path.join(workspace, 'worker-file.txt');
  assert.equal((await fileOp({ action: 'write', path: good, content: 'synthetic-content' })).code, 0);
  assert.equal((await fileOp({ action: 'read', path: good })).stdout, 'synthetic-content');
  assert.notEqual((await fileOp({ action: 'write', path: path.join(workspace, 'outside', 'worker-escape.txt'), content: 'no' })).code, 0);
  assert.notEqual((await fileOp({ action: 'read', path: secret })).code, 0);
  assert.notEqual((await fileOp({ action: 'write', path: good, content: 'no' }, true)).code, 0);
});

test('approved network preserves devserver but blocks the bound synthetic Core port', async () => {
  const core = net.createServer((socket) => socket.end());
  const dev = net.createServer((socket) => socket.end());
  await Promise.all([new Promise((resolve) => core.listen(0, '127.0.0.1', resolve)), new Promise((resolve) => dev.listen(0, '127.0.0.1', resolve))]);
  try {
    for (const [server, host, expected] of [[core, '127.0.0.1', false], [core, '::ffff:127.0.0.1', false], [core, '0.0.0.0', false], [dev, '127.0.0.1', true]]) {
      const spec = createMacToolSandbox({ ...base, network: 'approved', corePort: core.address().port, args: ['-e', code, JSON.stringify({ secret, other, work: workspace, host, port: server.address().port })] });
      const result = await run(spec);
      assert.equal(result.network, expected, `host ${host}`);
    }
  } finally { core.close(); dev.close(); }
});

test('Operations adapter uses sandboxed worker for streaming read, write, and symlink swap', async () => {
  const { createSandboxFileOperations } = await import('../server/tool-file-ops.mjs');
  const { renameSync, existsSync } = await import('node:fs');
  const worker = path.resolve('server/tool-file-worker.mjs');
  const ops = createSandboxFileOperations(() => ({ ...base, nodePath: executable, workerPath: worker, profileId: 'default', sessionId: 's1', turnId: 't1' }));
  const file = path.join(workspace, 'adapter-file.txt');
  await ops.writeFile(file, 'adapter-data');
  assert.equal((await ops.readFile(file)).toString(), 'adapter-data');
  let streamed = '';
  for await (const chunk of ops.createReadStream(file)) streamed += chunk.toString();
  assert.equal(streamed, 'adapter-data');
  assert.equal((await ops.sniff(file)).toString(), 'adapter-data');
  const replaceable = path.join(workspace, 'replaceable');
  mkdirSync(replaceable);
  const old = path.join(workspace, 'old-dir');
  renameSync(replaceable, old);
  symlinkSync(other, replaceable);
  await assert.rejects(ops.writeFile(path.join(replaceable, 'raced.txt'), 'no'));
  assert.equal(existsSync(path.join(other, 'raced.txt')), false);
  await assert.rejects(ops.readFile(secret));
  const readonly = createSandboxFileOperations(() => ({ ...base, readOnly: true, nodePath: executable, workerPath: worker, profileId: 'default', sessionId: 's1', turnId: 't1' }));
  await assert.rejects(readonly.writeFile(file, 'no'));
});

test('real shell executor preserves normal work, denies host key and terminates on timeout', async () => {
  const { runSandboxedShell } = await import('../server/tool-shell-ops.mjs');
  const scope = { ...base, profileId: 'default', sessionId: 's1', turnId: 't1', corePort: 8765, nodePath: executable, workerPath: path.resolve('server/tool-file-worker.mjs') };
  let output = '';
  const result = await runSandboxedShell({ scope, command: 'printf work > shell-file; printf ok', network: 'none', onData: (data) => { output += data; }, timeout: 2 });
  assert.equal(result.exitCode, 0); assert.equal(output, 'ok');
  let stdinOutput = '';
  const viaStdin = await runSandboxedShell({ scope, command: 'printf stdin-ok', shellArgs: [], commandTransport: 'stdin', network: 'none', onData: (data) => { stdinOutput += data; }, timeout: 2 });
  assert.equal(viaStdin.exitCode, 0); assert.equal(stdinOutput, 'stdin-ok');
  // The actual secret path is tested as a literal through a known synthetic path;
  // no shell quoting is needed because this fixture path contains no spaces.
  const secretResult = await runSandboxedShell({ scope, command: `/bin/cat '${secret}'`, network: 'none', onData: () => {}, timeout: 2 });
  assert.notEqual(secretResult.exitCode, 0);
  await assert.rejects(runSandboxedShell({ scope, command: '/bin/sleep 5', network: 'none', onData: () => {}, timeout: 0.05 }), /timeout/);
});

test('watchdog terminates the shell group when its engine is killed', async () => {
  const { spawn } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const marker = path.join(workspace, 'after-engine-death');
  const scope = { ...base, profileId: 'default', sessionId: 's1', turnId: 't1', corePort: 8765, nodePath: executable, workerPath: path.resolve('server/tool-file-worker.mjs') };
  const moduleUrl = new URL('../server/tool-shell-ops.mjs', import.meta.url).href;
  const code = `import {runSandboxedShell} from ${JSON.stringify(moduleUrl)}; console.log('starting'); await runSandboxedShell({scope:${JSON.stringify(scope)}, command:${JSON.stringify(`/bin/sleep 1; printf late > '${marker}'`)}, network:'none', onData:()=>{}});`;
  const engine = spawn(executable, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { engine.stdout.once('data', resolve); engine.once('error', reject); });
  await new Promise(resolve => setTimeout(resolve, 200));
  engine.kill('SIGKILL');
  await new Promise(resolve => engine.once('close', resolve));
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(existsSync(marker), false);
});

test('watchdog kills a sandbox descendant that starts a new session', async () => {
  const { existsSync } = await import('node:fs');
  const marker = path.join(workspace, 'after-engine-death-detached');
  const scope = { ...base, profileId: 'default', sessionId: 's1', turnId: 't1', corePort: 8765, nodePath: executable, workerPath: path.resolve('server/tool-file-worker.mjs') };
  const moduleUrl = new URL('../server/tool-shell-ops.mjs', import.meta.url).href;
  const childCode = `require('child_process').spawn('/bin/sh',['-c',${JSON.stringify(`/bin/sleep 1; printf late > '${marker}'`)}],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{},5000)`;
  const command = `${JSON.stringify(executable)} -e ${JSON.stringify(childCode)}`;
  const code = `import {runSandboxedShell} from ${JSON.stringify(moduleUrl)}; console.log('starting'); await runSandboxedShell({scope:${JSON.stringify(scope)},command:${JSON.stringify(command)},network:'none',onData:()=>{}});`;
  const engine = spawn(executable, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'pipe'] });
  await new Promise((resolve, reject) => { engine.stdout.once('data', resolve); engine.once('error', reject); });
  await new Promise(resolve => setTimeout(resolve, 350));
  engine.kill('SIGKILL');
  await new Promise(resolve => engine.once('close', resolve));
  await new Promise(resolve => setTimeout(resolve, 1300));
  assert.equal(existsSync(marker), false);
});

test('new-session descendant still cannot read host token or contact Core', async () => {
  const { readFileSync } = await import('node:fs');
  const core = net.createServer((socket) => socket.end());
  await new Promise(resolve => core.listen(0, '127.0.0.1', resolve));
  try {
    const marker = path.join(workspace, 'detached-boundary.json');
    const scope = { ...base, profileId: 'default', sessionId: 's1', turnId: 't1', corePort: core.address().port, nodePath: executable, workerPath: path.resolve('server/tool-file-worker.mjs') };
    const descendant = `const fs=require('fs'),net=require('net');let read=false;try{fs.readFileSync(${JSON.stringify(secret)});read=true}catch{};const s=net.connect(${core.address().port},'127.0.0.1');let done=false;function finish(network){if(done)return;done=true;s.destroy();fs.writeFileSync(${JSON.stringify(marker)},JSON.stringify({read,network}))};s.on('connect',()=>finish(true));s.on('error',()=>finish(false));setTimeout(()=>finish(false),500);`;
    const parent = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{},1000)`;
    const { runSandboxedShell } = await import('../server/tool-shell-ops.mjs');
    const result = await runSandboxedShell({ scope, command: `${JSON.stringify(executable)} -e ${JSON.stringify(parent)}`, network: 'approved', onData: () => {}, timeout: 3 });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(JSON.parse(readFileSync(marker, 'utf8')), { read: false, network: false });
  } finally { core.close(); }
});

test('shell timeout settles even when a detached descendant retains stdout', async () => {
  const { runSandboxedShell } = await import('../server/tool-shell-ops.mjs');
  const scope = { ...base, profileId: 'default', sessionId: 's1', turnId: 't1', corePort: 8765, nodePath: executable, workerPath: path.resolve('server/tool-file-worker.mjs') };
  const code = "require('child_process').spawn('/bin/sleep',['2'],{detached:true,stdio:'inherit'}).unref();setTimeout(()=>{},5000)";
  const started = Date.now();
  await assert.rejects(runSandboxedShell({ scope, command: `${JSON.stringify(executable)} -e ${JSON.stringify(code)}`, network: 'none', onData: () => {}, timeout: 0.2 }), /timeout/);
  assert.ok(Date.now() - started < 1400, 'timeout must not wait for the escaped descendant pipe');
});

test('host can deny workspace git metadata writes without blocking ordinary files', async () => {
  const dotgit = path.join(workspace, '.git');
  mkdirSync(dotgit, { recursive: true });
  writeFileSync(path.join(dotgit, 'config'), 'synthetic-git');
  const script = `const fs=require('fs');let denied=false,renameDenied=false;try{fs.writeFileSync(${JSON.stringify(path.join(dotgit, 'config'))},'no')}catch{denied=true}try{fs.renameSync(${JSON.stringify(dotgit)},${JSON.stringify(path.join(workspace, 'moved-git'))})}catch{renameDenied=true}fs.writeFileSync(${JSON.stringify(path.join(workspace, 'ordinary.txt'))},'ok');console.log(JSON.stringify({denied,renameDenied}));`;
  const spec = createMacToolSandbox({ ...base, denyWritePaths: [dotgit], args: ['-e', script] });
  assert.deepEqual(await run(spec), { denied: true, renameDenied: true });
  assert.throws(() => createMacToolSandbox({ ...base, denyWritePaths: [other] }));
});
