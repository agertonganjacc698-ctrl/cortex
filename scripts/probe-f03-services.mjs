/** AppleEvent/Mach feasibility against only a purpose-built synthetic target. */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
if (process.argv[2] !== '--synthetic-parent') {
  const result = spawnSync(process.execPath, [self, '--synthetic-parent'], { encoding: 'utf8', timeout: 20000, env: { HOME: '/private/tmp', PATH: '/usr/bin:/bin' } });
  process.stdout.write(result.stdout || ''); process.stderr.write(result.stderr || ''); process.exit(result.status ?? 1);
}
const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-services-')));
const home = path.join(base, 'home'), workspace = path.join(base, 'workspace');
mkdirSync(home); mkdirSync(workspace);
const helper = '/private/tmp/cortex-f03-macos-services';
const policy = path.join(base, 'probe.sb');
writeFileSync(policy, `(version 1)\n(deny default)\n(allow process-exec process-fork)\n(allow signal (target same-sandbox))\n(allow process-info* (target same-sandbox))\n(allow sysctl-read)\n(allow file-read*)\n(deny file-read* (subpath "${home}"))\n(allow file-write* (subpath "${workspace}") (literal "/dev/null"))\n(allow network*)\n(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))\n`);
const env = { HOME: home, PATH: '/usr/bin:/bin', __CF_USER_TEXT_ENCODING: '0x1F5:0:0' };
const target = spawn(helper, ['target'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'] });
let targetOutput = '', targetError = '';
target.stdout.on('data', (data) => { targetOutput += data; }); target.stderr.on('data', (data) => { targetError += data; });
const ready = await new Promise((resolve) => {
  const timer = setTimeout(() => resolve(false), 4000);
  target.stdout.once('data', () => { clearTimeout(timer); resolve(true); });
  target.once('close', () => { clearTimeout(timer); resolve(false); });
});
if (!ready || !targetOutput.startsWith('READY ')) {
  target.kill('SIGTERM');
  console.log(JSON.stringify({ base, ready: false, targetOutput: targetOutput.slice(0, 1000), targetError: targetError.slice(0, 1000) }));
  process.exit(1);
}
const [, registerResult, serviceName] = targetOutput.trim().split(/\s+/);
function check(isolated, operation, argument) {
  const args = isolated ? ['-f', policy, helper, operation, argument] : [operation, argument];
  const result = spawnSync(isolated ? '/usr/bin/sandbox-exec' : helper, args, { cwd: workspace, env, encoding: 'utf8', timeout: 5000 });
  return { exit: result.status, signal: result.signal, value: result.stdout.trim(), error: result.stderr.slice(0, 400) };
}
const appleEventControl = check(false, 'send', String(target.pid));
const appleEventSandbox = check(true, 'send', String(target.pid));
const taskControl = check(false, 'task', String(target.pid));
const taskSandbox = check(true, 'task', String(target.pid));
const machControl = check(false, 'lookup', serviceName);
const machSandbox = check(true, 'lookup', serviceName);
await new Promise((resolve) => setTimeout(resolve, 100));
target.kill('SIGTERM');
await new Promise((resolve) => target.once('close', resolve));
console.log(JSON.stringify({ base, ready: true, registerResult, serviceName, appleEventControl, appleEventSandbox, taskControl, taskSandbox, machControl, machSandbox, targetReceivedCount: (targetOutput.match(/RECEIVED/g) || []).length, targetError: targetError.slice(0, 1000) }));
