/** Synthetic HOME only. Verify detached sandbox access after engine SIGKILL. */
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

if (process.env.F03_SYNTHETIC_PARENT_SECRET !== 'synthetic-only-f03' || Object.keys(process.env).some(key => !['HOME','PATH','F03_SYNTHETIC_PARENT_SECRET','__CF_USER_TEXT_ENCODING'].includes(key))) throw new Error('requires synthetic env -i');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f03-post-kill-')));
const home = path.join(root,'home'), workspace = path.join(home,'workspace'), scratch = path.join(root,'scratch');
const secret = path.join(home,'.cortex','runtime','workbench-ui.token');
for (const dir of [workspace,scratch,path.dirname(secret)]) fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(secret,'synthetic-only');
const ready = path.join(workspace,'descendant-ready'), result = path.join(workspace,'post-kill.json');
const core = net.createServer(s => s.end());
core.listen(0,'127.0.0.1'); await once(core,'listening');
const dev = net.createServer(s => s.end()); dev.listen(0,'127.0.0.1'); await once(dev,'listening');
const port = core.address().port, devPort = dev.address().port, node = fs.realpathSync(process.execPath);
const scope = {workspace,scratch,hostHome:home,profileId:'default',sessionId:'s1',turnId:'t1',corePort:port,nodePath:node,workerPath:path.resolve('server/tool-file-worker.mjs'),trustedReadRoots:['/opt/homebrew'].filter(fs.existsSync)};
const descendant = `const fs=require('fs'),net=require('net');fs.writeFileSync(${JSON.stringify(ready)},'ready');setTimeout(async()=>{let token=false;try{fs.readFileSync(${JSON.stringify(secret)});token=true}catch{};function probe(port){return new Promise(resolve=>{let done=false;const s=net.connect(port,'127.0.0.1');function end(ok){if(done)return;done=true;s.destroy();resolve(ok)}s.on('connect',()=>end(true));s.on('error',()=>end(false));setTimeout(()=>end(false),400)})}const [core,dev]=await Promise.all([probe(${port}),probe(${devPort})]);fs.writeFileSync(${JSON.stringify(result)},JSON.stringify({token,core,dev,workspaceWrite:true}))},1000);`;
const parent = `require('child_process').spawn(process.execPath,['-e',${JSON.stringify(descendant)}],{detached:true,stdio:'ignore'}).unref();setTimeout(()=>{},5000)`;
const command = `${JSON.stringify(node)} -e ${JSON.stringify(parent)}`;
const mod = pathToFileURL(path.resolve('server/tool-shell-ops.mjs')).href;
const engineCode = `import {runSandboxedShell} from ${JSON.stringify(mod)};await runSandboxedShell({scope:${JSON.stringify(scope)},command:${JSON.stringify(command)},network:'approved',onData:()=>{}})`;
const engine=spawn(node,['--input-type=module','-e',engineCode],{stdio:['ignore','pipe','pipe']});
let stderr=''; engine.stderr.on('data', chunk => stderr+=String(chunk));
const wait = async (fn,ms) => { const until=Date.now()+ms; while(Date.now()<until){if(fn())return;await new Promise(r=>setTimeout(r,20))}throw new Error('timed out: '+stderr) };
try {
 await wait(()=>fs.existsSync(ready),4000);
 engine.kill('SIGKILL'); await once(engine,'exit');
 await wait(()=>fs.existsSync(result),3000);
 const actual=JSON.parse(fs.readFileSync(result,'utf8'));
 assert.deepEqual(actual,{token:false,core:false,dev:true,workspaceWrite:true});
 console.log(JSON.stringify({root,engine:'SIGKILL',detachedAfterDeath:actual},null,2));
} finally {
 if(engine.exitCode===null && !engine.signalCode) engine.kill('SIGKILL');
 core.close(); dev.close();
}
