// Synthetic host scope for protocol fixtures. Production obtains this from Core.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
export function fixtureExternalSandbox(trustedReadFiles = []) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-protocol-'));
  const hostHome = path.join(base, 'home'), scratch = path.join(base, 'scratch');
  fs.mkdirSync(hostHome); fs.mkdirSync(scratch);
  return {
    scratch,
    createSandbox(context, _entry, options = {}) {
      return { probe: options.probe === true, config: {
        workspace: fs.realpathSync(options.probe ? options.cwd : context.cwd),
        scratch: fs.realpathSync(scratch), hostHome: fs.realpathSync(hostHome),
        profileId: context?.profileId || 'profile-a', sessionId: context?.sessionId || 'probe',
        corePort: 65534, initialReadOnly: options.probe === true || context?.readOnly === true,
        trustedReadRoots: fs.realpathSync(process.execPath).startsWith('/opt/homebrew/') ? ['/opt/homebrew'] : [],
        trustedReadFiles: [fs.realpathSync(process.execPath), ...trustedReadFiles.map((file) => fs.realpathSync(file))], sensitiveFiles: [],
      }, cleanup() {} };
    },
    cleanup() { fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); },
  };
}
