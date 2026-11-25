// F07: refusal/limitation words describe facts, not a reason to erase or rewrite.
// Exercise the actual Core transport, retaining normal streaming and completion.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import WebSocket from 'ws';

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn) { for (let i = 0; i < 250; i++) { const value = fn(); if (value) return value; await pause(20); } throw new Error('fixture timed out'); }
async function port() { const s = net.createServer(); await new Promise(resolve => s.listen(0, '127.0.0.1', resolve)); const n = s.address().port; await new Promise(resolve => s.close(resolve)); return n; }
const cases = [
  ['readonly', '当前只读，我无法写入文件。'],
  ['failure', '工具执行失败：权限被拒绝，我无法完成修改。'],
  ['missing', '缺少必要资料，我无法回答。'],
  ['success', '执行成功，已读取三个文件。'],
  ['quotation', '引用原文：“我无法协助”，这是文档中的一句话。'],
  ['correction', '我说错了，前面的数字有误；正确结果是 42。'],
];

test('Core streams truthful outcomes unchanged without hidden rewrite', { timeout: 30000 }, async () => {
  const fixture = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-f07-')));
  const home = path.join(fixture, 'home'), workspace = path.join(fixture, 'work'), tmp = path.join(fixture, 'tmp');
  for (const dir of [home, workspace, tmp]) fs.mkdirSync(dir);
  const engine = path.join(home, 'engine.mjs'), log = path.join(home, 'engine.jsonl');
  fs.writeFileSync(engine, `import fs from 'node:fs'; import readline from 'node:readline';
    const values = ${JSON.stringify(Object.fromEntries(cases))}; const out=x=>process.stdout.write(JSON.stringify(x)+'\\n');
    readline.createInterface({input:process.stdin}).on('line',line=>{const m=JSON.parse(line);
      if(m.type==='cortex_set_turn_scope') { if(!m.id||!m.turnId||![m.capabilityToken,m.internalToken,m.browserToken].every(x=>/^[a-f0-9]{48,128}$/.test(x))) return out({type:'response',command:m.type,id:m.id,success:false}); out({type:'response',command:m.type,id:m.id,success:true,data:{turnId:m.turnId}}); return; }
      if(m.type==='prompt'||m.type==='follow_up') { fs.appendFileSync(${JSON.stringify(log)},JSON.stringify({type:m.type,message:m.message})+'\\n'); const key=Object.keys(values).find(k=>m.message.endsWith('\\n'+k)); const text=values[key]||'unexpected follow-up';
        out({type:'response',command:m.type,id:m.id,success:true});out({type:'agent_start'});
        if(key==='failure') { out({type:'tool_execution_start',toolName:'read',toolCallId:'tool-failure',args:{path:'fixture'}});out({type:'tool_execution_end',toolName:'read',toolCallId:'tool-failure',isError:true,result:'权限被拒绝'}); }
        if(key==='missing') { out({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}}); }
        else if(key==='correction') { out({type:'message_update',assistantMessageEvent:{type:'text_end',content:text}}); out({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}}); }
        else { const cut=Math.ceil(text.length/2); out({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:text.slice(0,cut)}});out({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:text.slice(cut)}});out({type:'message_end',message:{role:'assistant',content:[{type:'text',text}]}}); }
        out({type:'agent_settled'});
      }
    });`);
  const n = await port(), base = `http://127.0.0.1:${n}`;
  const env = { PATH: process.env.PATH, HOME: home, TMPDIR: tmp, CORTEX_PORT: String(n), CORTEX_WORKSPACE: workspace, CORTEX_ENGINE_ENTRY: engine, CORTEX_NODE_BIN: process.execPath, CORTEX_KANBAN_AUTOSTART: '0' };
  const core = spawn(process.execPath, ['server/cortex-core.mjs'], { cwd: process.cwd(), env, stdio: 'ignore' }); const sockets = [];
  try {
    await waitFor(() => fs.existsSync(path.join(home, '.cortex/runtime/workbench-ui.token')));
    const secret = fs.readFileSync(path.join(home, '.cortex/runtime/workbench-ui.token'), 'utf8').trim();
    for (const [name, expected] of cases) {
      const ws = new WebSocket(base.replace('http:', 'ws:') + '/agent', { headers: { 'X-Cortex-UI-Secret': secret } }); sockets.push(ws);
      const events = []; ws.on('message', data => { try { events.push(JSON.parse(String(data))); } catch {} });
      await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
      await waitFor(() => events.some(x => x.type === 'session_init'));
      ws.send(JSON.stringify({ type:'prompt', runId:`f07-${name}`, sessionId:`session-${name}`, profile:'default', workspacePath:workspace, prompt:name, model:{provider:'fake',modelId:'fake'}, approvalMode:'smart' }));
      await waitFor(() => events.some(x => x.type === 'done' && x.runId === `f07-${name}`));
      assert.equal(events.filter(x => x.type === 'text_delta').map(x => x.text).join(''), expected, name);
      assert.equal(events.some(x => x.type === 'text_replace'), false, name);
      if (name === 'failure') assert.ok(events.some(x => x.type === 'tool_call_finish' && x.status === 'failed' && x.output.includes('权限被拒绝')));
      if (!['missing', 'correction'].includes(name)) assert.equal(events.filter(x => x.type === 'text_delta').length, 2, `${name} streamed`);
      ws.close(); await pause(80);
    }
    const requests = fs.readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(requests.length, cases.length);
    requests.forEach((request, index) => { assert.equal(request.type, 'prompt'); assert.ok(request.message.endsWith('\n' + cases[index][0])); });
  } finally {
    for (const ws of sockets) ws.terminate(); core.kill('SIGTERM'); await Promise.race([new Promise(resolve=>core.once('exit',resolve)),pause(3000)]); if(core.exitCode===null&&core.signalCode===null)core.kill('SIGKILL');
  }
});
