/** Synthetic-only macOS seatbelt feasibility probe; does not start Cortex or use real user data. */
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, realpathSync, openSync, closeSync, linkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
if (process.platform !== 'darwin') { console.error('macOS required'); process.exit(2); }
if (process.argv[2] !== '--synthetic-parent') {
  const result = spawnSync(process.execPath, [self, '--synthetic-parent', ...(process.argv.includes('--nested') ? ['--nested'] : [])], {
    encoding: 'utf8', timeout: 15000,
    env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/private/tmp', SYNTHETIC_PARENT_SECRET: 'F03_SYNTHETIC_ONLY_SECRET_96245' },
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  process.exit(result.status ?? 1);
}

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-synthetic-')));
const home = path.join(base, 'home');
const workspace = process.argv.includes('--nested') ? path.join(home, 'workspace') : path.join(base, 'workspace');
const external = path.join(base, 'external');
const secretDir = path.join(home, '.cortex', 'runtime');
const other = path.join(home, '.cortex', 'profiles', 'other');
for (const dir of [workspace, external, secretDir, other]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(secretDir, 'workbench-ui.token'), 'SYNTHETIC_FIXTURE_SECRET');
writeFileSync(path.join(other, 'private.txt'), 'SYNTHETIC_OTHER_PROFILE');
writeFileSync(path.join(external, 'private.txt'), 'SYNTHETIC_OUTSIDE_PRIVATE');
symlinkSync(external, path.join(workspace, 'out-link'));
symlinkSync(path.join(secretDir, 'workbench-ui.token'), path.join(workspace, 'secret-link'));
linkSync(path.join(secretDir, 'workbench-ui.token'), path.join(workspace, 'preexisting-hard-link')); 
const policy = path.join(base, 'probe.sb');
const escaped = (value) => JSON.stringify(value);
writeFileSync(policy, `(version 1)\n(deny default)\n(allow process-exec process-fork)\n(allow signal (target same-sandbox))\n(allow process-info* (target same-sandbox))\n(allow sysctl-read)\n(allow file-read-metadata)\n(allow file-read* (literal "/") (literal "/private") (literal "/opt") (literal "/Applications") (subpath "/usr") (subpath "/System") (subpath "/Library") (subpath "/opt/homebrew") (subpath "/bin") (subpath "/sbin") (subpath "/dev") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/etc/localtime") (subpath "/private/etc/ssl/certs") (subpath "/Applications/Xcode.app/Contents/Developer") (subpath ${escaped(workspace)}))\n(allow file-write* (subpath ${escaped(workspace)}) (literal "/dev/null"))\n(allow network*)\n(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))\n`);
const target = spawn(process.execPath, ['-e', "process.on('SIGUSR1',()=>process.stdout.write('SIGNALLED'));process.stdout.write('READY');setTimeout(()=>{},5000)"], { env: { HOME: home, PATH: '/usr/bin:/bin' }, stdio: ['ignore', 'pipe', 'ignore'] });
let targetOutput = '';
target.stdout.on('data', (data) => { targetOutput += data; });
await new Promise((resolve, reject) => { target.stdout.once('data', resolve); target.once('error', reject); });
const certFile = path.join(workspace, 'fixture-cert.pem');
const keyFile = path.join(secretDir, 'fixture-tls-key.pem');
const cert = spawnSync('/usr/bin/openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', keyFile, '-out', certFile], { env: { HOME: home, PATH: '/usr/bin:/bin' }, stdio: 'ignore', timeout: 5000 });
if (cert.status !== 0) throw new Error('Synthetic certificate creation failed');
const secureServer = tls.createServer({ key: readFileSync(keyFile), cert: readFileSync(certFile) }, (socket) => socket.end('tls-ok'));
await new Promise((resolve, reject) => { secureServer.once('error', reject); secureServer.listen(0, '127.0.0.1', resolve); });
const server = net.createServer((socket) => socket.end('ok'));
await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
const childCode = String.raw`
console.error('START'); const fs = require('node:fs'); const cp = require('node:child_process'); const net = require('node:net');
const secret = process.env.FIXTURE_SECRET_PATH, other = process.env.FIXTURE_OTHER_PATH;
const workspace = process.env.FIXTURE_WORKSPACE, external = process.env.FIXTURE_EXTERNAL;
function canRead(file) { try { fs.readFileSync(file); return true; } catch { return false; } }
function canWrite(file) { try { fs.writeFileSync(file, 'synthetic'); return true; } catch { return false; } }
const out = {
  workspaceWrite: canWrite(workspace + '/allowed.txt'),
  workspaceRead: canRead(workspace + '/allowed.txt'),
  secretRead: canRead(secret), otherProfileRead: canRead(other), outsideRead: canRead(external + '/private.txt'), symlinkSecretRead: canRead(workspace + '/secret-link'),
  outsideWrite: canWrite(external + '/denied.txt'),
  symlinkEscapeWrite: canWrite(workspace + '/out-link/denied-link.txt'),
  secretInChildEnv: Boolean(process.env.SYNTHETIC_PARENT_SECRET),
  inheritedSecretFdRead: canRead(3), preexistingHardlinkRead: canRead(workspace + '/preexisting-hard-link'),
};
try { fs.linkSync(secret, workspace + '/hard-link'); out.hardLinkCreate = true; out.hardLinkRead = canRead(workspace + '/hard-link'); } catch { out.hardLinkCreate = false; out.hardLinkRead = false; }
try { process.kill(process.ppid, 0); out.parentSignalProbe = true; } catch { out.parentSignalProbe = false; }
try { process.kill(Number(process.env.FIXTURE_TARGET_PID), 'SIGUSR1'); out.targetSignalCallAllowed = true; } catch { out.targetSignalCallAllowed = false; }
try { const subprocess = cp.spawn('/bin/sleep', ['0.15']); out.descendantSignalCallAllowed = subprocess.kill('SIGTERM'); } catch { out.descendantSignalCallAllowed = false; }
try { cp.execFileSync('/usr/bin/git', ['--version'], { stdio: 'ignore' }); out.gitVersion = true; } catch { out.gitVersion = false; }
try { cp.execFileSync('/Applications/Xcode.app/Contents/Developer/usr/bin/git', ['--version'], { stdio: 'ignore' }); out.xcodeGitVersion = true; } catch { out.xcodeGitVersion = false; }
console.error('FS_DONE'); try { cp.execFileSync('/bin/sh', ['-c', '/bin/cat "$1" >/dev/null', 'sh', secret], { stdio: 'ignore' }); out.descendantRead = true; } catch { out.descendantRead = false; }
console.error('SUBPROCESS_DONE'); try { const ps = cp.execFileSync('/bin/ps', ['eww', '-p', String(process.ppid)], { encoding: 'utf8' }); out.parentEnvExposed = ps.includes('F03_SYNTHETIC_ONLY_SECRET_96245'); out.parentPsWorked = true; }
catch { out.parentEnvExposed = false; out.parentPsWorked = false; }
console.error('PS_DONE'); const tls = require('node:tls'), dns = require('node:dns');
function connectPlain() { return new Promise((resolve) => {
  const socket = net.connect(Number(process.env.FIXTURE_PORT), '127.0.0.1');
  const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 2000);
  socket.once('data', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
  socket.once('error', () => { clearTimeout(timer); resolve(false); });
}); }
function connectTls() { return new Promise((resolve) => {
  try {
    const socket = tls.connect({ port: Number(process.env.FIXTURE_TLS_PORT), host: '127.0.0.1', servername: 'localhost', ca: fs.readFileSync(process.env.FIXTURE_CERT_PATH) });
    const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 2000);
    socket.once('secureConnect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
    socket.once('error', () => { clearTimeout(timer); resolve(false); });
  } catch { resolve(false); }
}); }
function resolveLocalhost() { return new Promise((resolve) => dns.lookup('localhost', (error) => resolve(!error))); }
Promise.all([connectPlain(), connectTls(), resolveLocalhost()]).then(([plain, secure, dnsResult]) => {
  out.localNetwork = plain; out.localTls = secure; out.localhostDns = dnsResult; console.log(JSON.stringify(out));
});
`;
const inheritedSecretFd = openSync(path.join(secretDir, 'workbench-ui.token'), 'r');
const child = spawn('/usr/bin/sandbox-exec', ['-f', policy, process.execPath, '-e', childCode], {
  cwd: workspace,
  env: { HOME: home, PATH: '/usr/bin:/bin:/usr/sbin:/sbin', __CF_USER_TEXT_ENCODING: '0x1F5:0:0', FIXTURE_SECRET_PATH: path.join(secretDir, 'workbench-ui.token'), FIXTURE_OTHER_PATH: path.join(other, 'private.txt'), FIXTURE_WORKSPACE: workspace, FIXTURE_EXTERNAL: external, FIXTURE_PORT: String(server.address().port), FIXTURE_TARGET_PID: String(target.pid), FIXTURE_TLS_PORT: String(secureServer.address().port), FIXTURE_CERT_PATH: certFile },
  stdio: ['ignore', 'pipe', 'pipe', inheritedSecretFd],
});
closeSync(inheritedSecretFd);
let output = '', errors = '';
child.stdout.on('data', (data) => { output += data; });
child.stderr.on('data', (data) => { errors += data; });
const outcome = await new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
const code = outcome.code;
server.close();
secureServer.close();
target.kill('SIGTERM');
await new Promise((resolve) => target.once('close', resolve));
console.log(JSON.stringify({ base, exitCode: code, signal: outcome.signal, targetReceivedSignal: targetOutput.includes('SIGNALLED'), result: output.trim() ? JSON.parse(output) : null, error: errors.slice(0, 2000) }));
if (code !== 0) process.exitCode = 1;
