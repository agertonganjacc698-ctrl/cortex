/** Fixed file operations for a separately sandboxed process; no dynamic code. */
import fs from 'node:fs';
import { once } from 'node:events';

try {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const request = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (!request || typeof request.path !== 'string' || !request.path.startsWith('/')) throw new Error('invalid path');
  if (request.action === 'read') {
    const stream = fs.createReadStream(request.path);
    stream.on('error', () => { process.stderr.write('file operation denied or unavailable\n'); process.exitCode = 1; });
    stream.pipe(process.stdout);
    await once(stream, 'close');
  } else if (request.action === 'sniff') {
    const handle = await fs.promises.open(request.path, 'r');
    try {
      const buffer = Buffer.alloc(4100);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      process.stdout.write(buffer.subarray(0, bytesRead));
    } finally { await handle.close(); }
  } else if (request.action === 'write') {
    if (typeof request.content !== 'string') throw new Error('invalid content');
    await fs.promises.writeFile(request.path, request.content, 'utf8');
  } else if (request.action === 'mkdir') {
    await fs.promises.mkdir(request.path, { recursive: true });
  } else if (request.action === 'access-read') {
    await fs.promises.access(request.path, fs.constants.R_OK);
  } else if (request.action === 'access-write') {
    await fs.promises.access(request.path, fs.constants.R_OK | fs.constants.W_OK);
  } else {
    throw new Error('unknown file operation');
  }
} catch {
  process.stderr.write('file operation denied or unavailable\n');
  process.exitCode = 1;
}
