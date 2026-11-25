import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createKanbanStore } from '../server/kanban-store.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'cortex-f02-kanban-'));
const policy={profileId:'alpha',permissionMode:'smart',boundary:{toolMode:'read_only'},revision:'synthetic-revision'};
test('v3 migration preserves cards, dependency links and history; authorization stays bound to assignee',()=>{
 let store=createKanbanStore({stateDir:dir});
 const parent=store.createTask({title:'parent',assignee:'alpha'});
 const child=store.createTask({title:'child',assignee:'alpha',parents:[parent.id]});
 store.comment(child.id,{author:'user',body:'synthetic history'});
 const count=store.events(child.id).length;
 store.close();
 const db=new DatabaseSync(path.join(dir,'kanban.db')); db.exec('ALTER TABLE tasks DROP COLUMN execution_scope; PRAGMA user_version = 3'); db.close();
 store=createKanbanStore({stateDir:dir});
 assert.equal(store.getTask(child.id).execution_scope,null);
 assert.deepEqual(store.getTask(child.id).parents,[parent.id]);
 assert.equal(store.listComments(child.id)[0].body,'synthetic history');assert.equal(store.events(child.id).length,count);
 const authorized=store.setExecutionScope(child.id,policy);assert.equal(authorized.execution_scope.profileId,'alpha');
 assert.equal(authorized.execution_scope.permissionMode,'smart');
 assert.throws(()=>store.setExecutionScope(child.id,{...policy,profileId:'beta'}),/assignee changed/);
 store.close();
});
test('reassignment invalidates old scope rather than letting it revive',()=>{
 const store=createKanbanStore({stateDir:dir});
 const task=store.createTask({title:'review task',assignee:'alpha',execution_scope:policy});
 const review=store.requestReview(task.id,{reviewer:'beta'});
 assert.equal(review.assignee,'beta');assert.equal(review.execution_scope,null);
 assert.throws(()=>store.setExecutionScope(task.id,policy),/assignee changed/);
 const authorized=store.setExecutionScope(task.id,{...policy,profileId:'beta'});
 assert.equal(authorized.execution_scope.profileId,'beta');
 store.close();
});

test('Core blocks old card before spawn, then scoped authorization permits only that card', {timeout:25000}, async()=>{
 const {spawn}=await import('node:child_process');const {default:net}=await import('node:net');
 const fixture=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cortex-f02-board-core-')));
 const home=path.join(fixture,'home'),workspace=path.join(fixture,'work'),tmp=path.join(fixture,'tmp');for(const dir of [home,workspace,tmp])fs.mkdirSync(dir);
 const state=path.join(home,'.cortex');const store=createKanbanStore({stateDir:state});
 const old=store.createTask({title:'legacy fixture',assignee:'default'});store.close();
 const marker=path.join(home,'spawn.jsonl'), engine=path.join(home,'engine.mjs');
 fs.writeFileSync(engine,`import fs from 'node:fs'; import readline from 'node:readline';\nfs.appendFileSync(${JSON.stringify(marker)},JSON.stringify({mode:process.env.CORTEX_RUN_APPROVAL_MODE,boundary:JSON.parse(process.env.CORTEX_HANDOFF_CONSTRAINT_JSON||'{}')})+'\\n');\nreadline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);if(m.type==='prompt'){process.stdout.write(JSON.stringify({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'fixture'}]}})+'\\n');process.stdout.write(JSON.stringify({type:'agent_settled'})+'\\n')}});\n`);
 const listener=net.createServer();await new Promise(ok=>listener.listen(0,'127.0.0.1',ok));const port=listener.address().port;await new Promise(ok=>listener.close(ok));
 const base=`http://127.0.0.1:${port}`, env={PATH:process.env.PATH,HOME:home,TMPDIR:tmp,CORTEX_WORKSPACE:workspace,CORTEX_PORT:String(port),CORTEX_ENGINE_ENTRY:engine,CORTEX_NODE_BIN:process.execPath,CORTEX_KANBAN_AUTOSTART:'0',F02_MARKER:marker};
 const core=spawn(process.execPath,['server/cortex-core.mjs'],{cwd:process.cwd(),env,stdio:'ignore'});
 const delay=ms=>new Promise(ok=>setTimeout(ok,ms));const wait=async fn=>{for(let i=0;i<200;i++){const v=await fn();if(v)return v;await delay(30)}throw Error('Core fixture timeout')};
 try{
  const tokenFile=path.join(state,'runtime/workbench-ui.token');await wait(()=>fs.existsSync(tokenFile));const secret=fs.readFileSync(tokenFile,'utf8').trim();
  const call=(url,method='GET',body)=>fetch(base+url,{method,headers:{'X-Cortex-UI-Secret':secret,...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});
  const tick=()=>call('/api/kanban/tick?profile=default','POST',{});
  const task=async id=>(await (await call(`/api/kanban/tasks/${id}?profile=default`)).json()).task;
  await tick();await wait(async()=>((await task(old.id)).status==='blocked'));
  assert.equal(fs.existsSync(marker),false,'legacy card must not spawn');
  assert.equal((await fetch(base+`/api/kanban/tasks/${old.id}/authorize`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({permissionMode:'full'})})).status,401);
  assert.equal((await call(`/api/kanban/tasks/${old.id}/authorize?profile=default`,'POST',{permissionMode:'full'})).status,200);
  assert.equal((await call(`/api/kanban/tasks/${old.id}/unblock?profile=default`,'POST',{})).status,200);
  await tick();await wait(()=>fs.existsSync(marker));await wait(async()=>((await task(old.id)).status==='done'));
  const config=async()=>(await (await call('/api/profiles/config?profile=default')).json());
  const change=async mode=>{const c=await config();assert.equal((await call('/api/profiles/config?profile=default','PATCH',{instructions:c.instructions,revision:c.revision,boundary:{...c.boundary,toolMode:mode}})).status,200)};
  await change('read_only');
  const created=await call('/api/kanban/tasks?profile=default','POST',{title:'new fixture',assignee:'default',permissionMode:'full'});assert.equal(created.status,200);const fresh=(await created.json()).task;
  assert.equal(fresh.execution_scope.boundary.toolMode,'read_only');
  await change('full');await tick();await wait(()=>fs.readFileSync(marker,'utf8').trim().split('\n').length>=2);
  const records=fs.readFileSync(marker,'utf8').trim().split('\n').map(JSON.parse);assert.equal(records[1].boundary.toolMode,'read_only');
 }finally{core.kill('SIGTERM');await Promise.race([new Promise(ok=>core.once('exit',ok)),delay(2000)]);if(core.exitCode===null&&core.signalCode===null)core.kill('SIGKILL')}
});
