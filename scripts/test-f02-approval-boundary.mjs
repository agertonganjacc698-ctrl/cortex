import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';

const core = fs.readFileSync(new URL('../server/cortex-core.mjs', import.meta.url), 'utf8');
const start = core.indexOf('const APPROVAL_EXT_SOURCE = `');
const end = core.indexOf('\n`;\n', start);
assert.ok(start >= 0 && end > start);
const template = core.slice(start + 'const APPROVAL_EXT_SOURCE = '.length, end + 2);
const source = vm.runInNewContext(template);
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f02-approval-'));
const flag = path.join(home, 'plan.flag');
let hook;
const register = (await import('data:text/javascript;base64,' + Buffer.from(source).toString('base64'))).default;
const keys = ['CORTEX_BRIDGE','CORTEX_RUN_APPROVAL_MODE','CORTEX_RUN_APPROVED','CORTEX_UNATTENDED','CORTEX_SUBAGENT','CORTEX_PLAN_MODE_FILE'];
const before = Object.fromEntries(keys.map(k => [k, process.env[k]]));
process.env.CORTEX_BRIDGE='1'; process.env.CORTEX_UNATTENDED='1';
register({on(name, callback) { if (name === 'tool_call') hook = callback; }});
const call = () => hook({toolName:'write',input:{path:'safe.txt'}},{ui:{confirm:async()=>true}});

test('ambient approval flag cannot bypass scoped ask, including subagent', async () => {
 process.env.CORTEX_RUN_APPROVAL_MODE='ask'; process.env.CORTEX_RUN_APPROVED='1'; process.env.CORTEX_SUBAGENT='1';
 assert.equal((await call()).block,true);
});
test('missing scoped mode fails closed and full remains available when explicit', async () => {
 delete process.env.CORTEX_RUN_APPROVAL_MODE; assert.equal((await call()).block,true);
 process.env.CORTEX_RUN_APPROVAL_MODE='full'; assert.equal(await call(),undefined);
});
test('Plan readonly gate precedes explicit full', async () => {
 fs.writeFileSync(flag,'1');process.env.CORTEX_PLAN_MODE_FILE=flag;assert.equal((await call()).block,true);
});
test.after(() => { for (const k of keys) before[k] === undefined ? delete process.env[k] : process.env[k]=before[k]; });
