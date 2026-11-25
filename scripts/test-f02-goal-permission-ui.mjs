import test from 'node:test';
import assert from 'node:assert/strict';
import {loadRuntime,makeSession} from './live-transport-harness.mjs';
const {chatStore,settingsStore} = await loadRuntime();
const {requestGoalRunAction,requestGoalEdit} = await import('../src/store/useGoalRunStore.ts');
const calls=[];const previousFetch=globalThis.fetch;
globalThis.fetch=async (url,init)=>{calls.push({url:String(url),body:init.body?JSON.parse(init.body):undefined});return new Response('{}',{status:200,headers:{'Content-Type':'application/json'}})};
const target={profileId:'default',sessionId:'chat-B',id:'run-B'};
chatStore.setState({sessions:[{...makeSession('chat-A','p1'),approvalMode:'full'},{...makeSession('chat-B','p1'),approvalMode:'smart'}],activeSessionId:'chat-B'});
settingsStore.setState({approvalMode:'full'});
test('ordinary resume and edit do not send another chat global mode', async()=>{
 await requestGoalRunAction(target,'resume');await requestGoalEdit(target,{goalDescription:'fixture'});
 assert.equal(calls[0].body,undefined);assert.equal('permissionMode' in calls[1].body,false);
});
test('explicit mode selection targets only the matching run and is consumed once', async()=>{
 chatStore.setState(state=>({sessions:state.sessions.map(s=>s.id==='chat-B'?{...s,pendingGoalPermission:{runId:'run-B',mode:'smart'}}:s)}));
 await requestGoalRunAction({...target,id:'other-run'},'resume');assert.equal(calls.at(-1).body,undefined);
 await requestGoalRunAction(target,'resume');assert.deepEqual(calls.at(-1).body,{permissionMode:'smart',scopeChange:true,sessionId:'chat-B'});
 assert.equal(chatStore.getState().sessions.find(s=>s.id==='chat-B').pendingGoalPermission,undefined);
 await requestGoalRunAction(target,'resume');assert.equal(calls.at(-1).body,undefined);
});
test.after(()=>{globalThis.fetch=previousFetch});
