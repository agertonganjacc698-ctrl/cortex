import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import registerSubagent from '../server/extensions/cortex-subagent.js';
test('subagent diagnostics do not turn a successful settled response into an error', async () => {
 const home=fs.mkdtempSync(path.join(os.tmpdir(),'cortex-f03-subagent-'));const engine=path.join(home,'engine.mjs');
 fs.writeFileSync(engine, `process.stdin.once('data',d=>{let m=JSON.parse(String(d));process.stderr.write('normal startup diagnostic\\n');let error=String(m.message).includes('explicit-failure')?'explicit model failure':undefined;process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'finished'}],...(error?{errorMessage:error}:{})}})+'\\n');process.stdout.write(JSON.stringify({type:'agent_settled'})+'\\n')})`);
 const names=['CORTEX_ENGINE_ENTRY','CORTEX_NODE_BIN','CORTEX_SUBAGENT_STATE_DIR','CORTEX_STATE_DIR','CORTEX_SESSION_ID','CORTEX_PROFILE','CORTEX_INTERNAL_TOOL_TOKEN'];const old=Object.fromEntries(names.map(k=>[k,process.env[k]]));
 Object.assign(process.env,{CORTEX_ENGINE_ENTRY:engine,CORTEX_NODE_BIN:process.execPath,CORTEX_SUBAGENT_STATE_DIR:home,CORTEX_STATE_DIR:home,CORTEX_SESSION_ID:'session',CORTEX_PROFILE:'default'});delete process.env.CORTEX_INTERNAL_TOOL_TOKEN;
 let tool;registerSubagent({registerTool(x){if(x.name==='subagent')tool=x}});const ctx={cwd:home,model:{provider:'fake',id:'fake'},sessionManager:{getSessionId:()=> 'session'}};
 try { const good=await tool.execute('good',{agent:'worker',task:'ordinary task'},undefined,undefined,ctx);assert.equal(good.details.results[0].status,'completed');assert.equal(good.details.results[0].error,null);assert.match(good.details.results[0].stderr,/normal startup diagnostic/);
 const bad=await tool.execute('bad',{agent:'worker',task:'explicit-failure'},undefined,undefined,ctx);assert.equal(bad.details.results[0].status,'failed');assert.match(bad.details.results[0].error,/explicit model failure/);
 } finally {for(const k of names)old[k]===undefined?delete process.env[k]:process.env[k]=old[k];}
});
