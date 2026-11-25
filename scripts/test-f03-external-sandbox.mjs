import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { claudeCodeConnection } from '../server/external-agent-protocols.mjs';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn) { for (let i=0;i<500;i++) { const x=await fn(); if(x)return x; await sleep(30); } throw Error('fixture timeout'); }
async function freePort() { const s=net.createServer(); await new Promise(r=>s.listen(0,'127.0.0.1',r)); const n=s.address().port; await new Promise(r=>s.close(r)); return n; }

test('Core confines actual fake ACP, Codex and Claude runners including version probe', {timeout:30000}, async () => {
 const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cortex-f03-ext-home-'))); const work=path.join(home,'work');fs.mkdirSync(work);
 const executables=fs.mkdtempSync(path.join(os.tmpdir(),'cortex-f03-ext-cli-')); const cli=path.join(executables,'agent.mjs'); const port=await freePort(); fs.mkdirSync(path.join(work,'.git'));fs.writeFileSync(path.join(work,'.git','config'),'protected');
 const cortex=path.join(home,'.cortex'); fs.mkdirSync(cortex); fs.mkdirSync(path.join(home,'.codex'));fs.writeFileSync(path.join(home,'.codex','auth.json'),JSON.stringify({auth_mode:'apikey',OPENAI_API_KEY:'synthetic-codex-auth'}),{mode:0o600});
 const hostSecret=path.join(cortex,'synthetic-secret'); fs.writeFileSync(hostSecret,'synthetic-host-secret',{mode:0o600});
 const script=`#!${process.execPath}\nimport fs from 'node:fs';import net from 'node:net';import readline from 'node:readline';\nconst args=process.argv.slice(2);const mode=args[0];let hostRead=false;try{fs.readFileSync(${JSON.stringify(hostSecret)});hostRead=true}catch{} let codexAuth=false;try{codexAuth=JSON.parse(fs.readFileSync(process.env.HOME+'/.codex/auth.json','utf8')).OPENAI_API_KEY==='synthetic-codex-auth'}catch{} let gitWritten=false,workspaceWritten=false;if(mode==='claude'&&!args.includes('--version')){try{fs.writeFileSync('.git/config','overwritten');gitWritten=true}catch{}try{fs.writeFileSync('claude-ok.txt','ok');workspaceWritten=true}catch{}} const envLeak=Object.keys(process.env).some(k=>/^CORTEX|_API_KEY$/.test(k));const report=JSON.stringify({hostRead,codexAuth,envLeak,args,gitWritten,workspaceWritten});const send=x=>process.stdout.write(JSON.stringify(x)+'\\n');\nconst s=net.connect(${port},'127.0.0.1');s.on('error',()=>{});s.on('connect',()=>{s.destroy();fs.writeFileSync('NETWORK_BYPASS','yes')});\nif(args.includes('--version')){process.stdout.write(report+'\\n');process.exit(0)}\nif(mode==='claude'){process.stdin.resume();process.stdin.on('end',()=>{send({type:'system',subtype:'init',session_id:'fake',tools:[]});send({type:'result',subtype:'success',result:report})});}else{readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);const reply=result=>send({jsonrpc:'2.0',id:m.id,result});if(m.method==='initialize')reply(mode==='acp'?{protocolVersion:1}:{userAgent:'fake'});else if(m.method==='session/new')reply({sessionId:'fake'});else if(m.method==='thread/start')reply({thread:{id:'fake'}});else if(m.method==='session/prompt'){if(m.params?.prompt?.[0]?.text==='hang')return;send({jsonrpc:'2.0',method:'session/update',params:{sessionId:'fake',update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:report}}}});reply({stopReason:'end_turn'})}else if(m.method==='turn/start'){send({jsonrpc:'2.0',method:'item/agentMessage/delta',params:{itemId:'i',delta:report}});reply({turn:{id:'t'+Date.now(),status:'completed'}})}else if(m.method==='turn/interrupt')reply({});else if(m.method==='session/cancel')process.exit(0)});}\n`;
 fs.writeFileSync(cli,script,{mode:0o700});
 const agents=[{id:'acp',name:'ACP',transport:'acp',command:cli,args:['acp']},{id:'codex',name:'Codex',transport:'codex',command:cli,args:['codex'],projects:[work]},{id:'claude',name:'Claude',transport:'claude-code',command:cli,args:['claude'],projects:[work]}];
 fs.writeFileSync(path.join(cortex,'external-agents.json'),JSON.stringify({agents}),{mode:0o600}); fs.writeFileSync(path.join(cortex,'external-agent-access.json'),JSON.stringify(agents.map(x=>x.id)),{mode:0o600});
 const base=`http://127.0.0.1:${port}`;const core=spawn(process.execPath,['server/cortex-core.mjs'],{cwd:process.cwd(),env:{PATH:process.env.PATH,HOME:home,TMPDIR:home,CORTEX_PORT:String(port),CORTEX_WORKSPACE:work,CORTEX_NODE_BIN:process.execPath,CORTEX_KANBAN_AUTOSTART:'0',CORTEX_SYNTHETIC_PRIVATE:'not-for-child',OPENAI_API_KEY:'synthetic-provider'},stdio:'ignore'});
 try {
  const tokenFile=path.join(cortex,'runtime/workbench-ui.token');await waitFor(()=>fs.existsSync(tokenFile));const secret=fs.readFileSync(tokenFile,'utf8').trim();
  const hostHeaders={'Content-Type':'application/json','X-Cortex-UI-Secret':secret,'X-Cortex-Workbench':'1'};
  const req=async (url,body,headers=hostHeaders)=>fetch(base+url,{method:'POST',headers,body:JSON.stringify(body)});
  const leaseRes=await req('/api/workbench/agents/lease',{profile:'default',sessionId:'ext-session',workspacePath:work});assert.equal(leaseRes.status,200,await leaseRes.clone().text()); const token=(await leaseRes.json()).token;
  const headers={...hostHeaders,'X-Cortex-Agent-Token':token};
  for(const id of ['acp','codex','claude']) {
   const started=await req('/api/workbench/agents',{action:'start',agentId:id,prompt:'synthetic'},headers);assert.equal(started.status,200,await started.clone().text());const initial=await started.json();
   const state=await waitFor(async()=>{const response=await fetch(`${base}/api/workbench/agents?profile=default&sessionId=ext-session&workspacePath=${encodeURIComponent(work)}`,{headers:hostHeaders});const data=await response.json();return data.runs?.find(x=>x.id===initial.id&&['completed','failed'].includes(x.status));});
   if (process.platform !== 'darwin') { assert.equal(state.status,'failed'); assert.match(state.error,/macOS/); assert.equal(fs.existsSync(path.join(work,'NETWORK_BYPASS')),false); assert.equal(fs.existsSync(path.join(work,'claude-ok.txt')),false); return; }
   assert.equal(state.status,'completed',JSON.stringify(state));const report=JSON.parse(state.turnOutput || state.output); assert.equal(report.hostRead,false);assert.equal(report.envLeak,false);assert.equal(report.codexAuth,id==='codex');
   if(id==='codex'){assert.ok(report.args.includes('--sandbox'));assert.ok(report.args.includes('cli_auth_credentials_store="file"'));}
   if(id==='claude'){assert.ok(report.args.includes('--permission-mode'));assert.ok(report.args.includes('--strict-mcp-config'));assert.equal(report.gitWritten,false);assert.equal(report.workspaceWritten,true);}
   const follow=await req('/api/workbench/agents',{action:'followup',id:initial.id,prompt:'again'},headers);assert.equal(follow.status,200,await follow.clone().text());
   const second=await waitFor(async()=>{const response=await fetch(`${base}/api/workbench/agents?profile=default&sessionId=ext-session&workspacePath=${encodeURIComponent(work)}`,{headers:hostHeaders});const data=await response.json();return data.runs?.find(x=>x.id===initial.id&&x.status==='completed');});assert.equal(second.status,'completed');
  }
  const hanging=await req('/api/workbench/agents',{action:'start',agentId:'acp',prompt:'hang'},headers);assert.equal(hanging.status,200);const hangingId=(await hanging.json()).id;await waitFor(async()=>{const r=await fetch(`${base}/api/workbench/agents?profile=default&sessionId=ext-session&workspacePath=${encodeURIComponent(work)}`,{headers:hostHeaders});return (await r.json()).runs?.find(x=>x.id===hangingId&&x.status==='running')});const stopped=await req('/api/workbench/agents',{action:'cancel',id:hangingId},headers);assert.equal(stopped.status,200);await waitFor(async()=>{const r=await fetch(`${base}/api/workbench/agents?profile=default&sessionId=ext-session&workspacePath=${encodeURIComponent(work)}`,{headers:hostHeaders});return (await r.json()).runs?.find(x=>x.id===hangingId&&x.status==='cancelled')});
  assert.equal(fs.existsSync(path.join(work,'NETWORK_BYPASS')),false);assert.equal(fs.readFileSync(path.join(work,'.git','config'),'utf8'),'protected');
  const probe=await req('/api/workbench/capabilities/connections',{action:'test',id:'claude'},hostHeaders);assert.equal(probe.status,200,await probe.text());
  const probeScratch=fs.mkdtempSync(path.join(os.tmpdir(),'cortex-f03-ext-probe-'));const probeScope={config:{workspace:fs.realpathSync(work),scratch:probeScratch,hostHome:home,profileId:'default',sessionId:'probe',corePort:port,initialReadOnly:true,trustedReadRoots:fs.realpathSync(process.execPath).startsWith('/opt/homebrew/')?['/opt/homebrew']:[],trustedReadFiles:[process.execPath,cli],sensitiveFiles:[]}};const direct=claudeCodeConnection({entry:agents[2],cwd:work,readOnly:true,sandbox:probeScope});const observed=JSON.parse((await direct.request('initialize',{})).version);assert.equal(observed.hostRead,false);assert.equal(observed.envLeak,false);direct.stop();
  const oauth=JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:'synthetic-access',refresh_token:'synthetic-refresh'}});
  fs.writeFileSync(path.join(home,'.codex','auth.json'),oauth,{mode:0o600});
  const denied=await req('/api/workbench/agents',{action:'start',agentId:'codex',prompt:'synthetic'},headers);
  assert.equal(denied.status,400);assert.match((await denied.json()).error,/OAuth/);
  assert.equal(fs.readFileSync(path.join(home,'.codex','auth.json'),'utf8'),oauth);
 } finally { core.kill('SIGTERM');await Promise.race([new Promise(r=>core.once('exit',r)),sleep(3000)]);if(core.exitCode===null&&core.signalCode===null)core.kill('SIGKILL'); }
});
