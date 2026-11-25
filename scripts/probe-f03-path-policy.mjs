/** Synthetic, deterministic path-policy probe; never touches user data. */
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyPath } from '../server/security-policy.mjs';

const base = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-path-')));
const home = path.join(base, 'home');
const workspace = path.join(home, 'workspace');
const outside = path.join(base, 'outside');
const activeProfileHome = path.join(home, '.cortex', 'profiles', 'a');
const secret = path.join(home, '.cortex', 'runtime', 'workbench-ui.token');
for (const dir of [workspace, outside, activeProfileHome, path.dirname(secret)]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(outside, 'existing.txt'), 'synthetic');
writeFileSync(secret, 'synthetic');
symlinkSync(outside, path.join(workspace, 'outside-link'));
symlinkSync(secret, path.join(workspace, 'secret-link'));
const options = { cwd: workspace, home, activeProfileHome, cortexRoot: path.join(home, '.cortex'), mode: 'unattended' };
const check = (target, operation) => classifyPath({ ...options, path: target, operation });
const existing = check(path.join(workspace, 'outside-link', 'existing.txt'), 'write');
const missingPath = path.join(workspace, 'outside-link', 'new.txt');
const missing = check(missingPath, 'write');
const protectedRead = check(path.join(workspace, 'secret-link'), 'read');
const local = check(path.join(workspace, 'good.txt'), 'write');
let attempted = false;
if (missing.action === 'allow') { writeFileSync(missingPath, 'synthetic'); attempted = existsSync(path.join(outside, 'new.txt')); }
console.log(JSON.stringify({ base, existing: { action: existing.action, code: existing.code }, missingParentSymlink: { action: missing.action, code: missing.code }, outsideWriteObservedAfterAllow: attempted, protectedRead: { action: protectedRead.action, code: protectedRead.code }, local: { action: local.action, code: local.code } }));
