// One short-lived supervisor per sandboxed shell. The parent's pipe is not
// inherited by the sandbox child, so EOF also covers an engine SIGKILL.
import { spawn } from 'node:child_process';
let pending = '', child, started = false, finished = false;
function terminateGroup() { try { process.kill(-process.pid, 'SIGKILL'); } catch { process.exit(1); } }
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data) => {
  if (started) return;
  pending += data;
  if (pending.length > 1024 * 1024) return terminateGroup();
  const end = pending.indexOf('\n');
  if (end < 0) return;
  started = true;
  try {
    const request = JSON.parse(pending.slice(0, end));
    child = spawn(request.command, request.args, { cwd: request.cwd, env: request.env, stdio: [request.input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    child.on('error', () => { finished = true; process.exit(1); });
    child.stdout.pipe(process.stdout); child.stderr.pipe(process.stderr);
    if (request.input !== null) { child.stdin.on('error', () => {}); child.stdin.end(request.input); }
    child.on('close', (code) => { finished = true; process.exit(code ?? 1); });
  } catch { terminateGroup(); }
});
process.stdin.on('end', () => { if (!finished) terminateGroup(); });
process.stdin.on('error', terminateGroup);
process.stdout.on('error', terminateGroup);
process.stderr.on('error', terminateGroup);
