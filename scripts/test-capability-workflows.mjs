import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const resources = process.env.CORTEX_TEST_RESOURCES;
const realEngine = Boolean(process.env.CORTEX_TEST_REAL_ENGINE && resources);
const runtime = resources ? path.join(resources, 'node') : process.execPath;
const core = resources && !process.env.CORTEX_TEST_SOURCE_CORE
  ? path.join(resources, 'core/cortex-core.mjs') : path.join(root, 'server/cortex-core.mjs');
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aG5kAAAAASUVORK5CYII=';

function discussionReply(prompt) {
  if (prompt.includes('Trigger leader synthesis')) {
    if (prompt.includes('这是总结轮')) return 'Leader synthesis completed';
    if (prompt.includes('显示名称是 Reviewer Team。')) return 'Peer review complete';
    return '@「Reviewer Team」 please review';
  }
  if (prompt.includes('Cycle discussion')) {
    if (prompt.includes('显示名称是 Reviewer Team。')) {
      return (prompt.includes('[worker]') ? 'I saw the worker reply. ' : '') + '@「worker」 continue';
    }
    return (prompt.includes('[Reviewer Team]') ? 'I saw the peer reply. ' : '') + '@「Reviewer Team」 continue';
  }
  if (prompt.includes('这是复议轮')) return 'CORTEX_DISCUSSION_DONE';
  if (!prompt.includes('Plan mixed group')) return 'Execution receipt';
  const proposal = JSON.stringify({title:'Build from group',prompt:'Write the planned file',suggestedBotId:'codex'});
  return 'Review this approach.\nCORTEX_TASK ' + proposal;
}

const fakeEngine = String.raw`
import { createInterface } from 'node:readline';
${discussionReply.toString()}
const send = (event) => console.log(JSON.stringify(event));
const stdin = createInterface({ input: process.stdin });
for await (const line of stdin) {
  const message = JSON.parse(line);
  if (message.type !== 'prompt') continue;
  if (!process.env.CORTEX_CAPABILITY_TOKEN) {
    send({type:'message_update',assistantMessageEvent:{type:'text_delta',delta:discussionReply(message.message)}});
    send({type:'agent_settled'});
    continue;
  }
  const kind = process.env.CORTEX_CAPABILITY_KIND || (message.message.includes('image fixture') ? 'image' : 'delegate');
  const response = await fetch(process.env.CORTEX_CAPABILITY_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Cortex-Workbench': process.env.CORTEX_CAPABILITY_TOKEN },
    body: JSON.stringify({ tool:kind, prompt:'Exercise ordinary development workflow', agentId:'fixture' }),
  });
  const data = await response.json();
  send({ type:'message_update', assistantMessageEvent:{ type:'text_delta', delta:response.ok ? 'Execution receipt' : data.error } });
  send({ type:'agent_settled' });
}
`;
const fakeAcp = `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const send = (value) => console.log(JSON.stringify({ jsonrpc:'2.0', ...value }));
for await (const raw of createInterface({ input:process.stdin })) {
  const request = JSON.parse(raw);
  if (request.method === 'initialize') send({ id:request.id, result:{ protocolVersion:1 } });
  if (request.method === 'session/new') send({ id:request.id, result:{ sessionId:'fixture-real-local' } });
  if (request.method === 'session/prompt') {
    writeFileSync('delegated.txt', 'Normal workspace artifact');
    send({ method:'session/update', params:{ sessionId:request.params.sessionId,
      update:{ sessionUpdate:'agent_message_chunk', content:{ type:'text',text:'ACP verified output' } } } });
    send({ id:request.id, result:{ stopReason:'end_turn' } });
  }
}
`;
const fakeCodex = `
import { createInterface } from 'node:readline';
import { writeFileSync } from 'node:fs';
const reply = (value) => console.log(JSON.stringify(value));
let readOnly = true;
let turnNumber = 0;
let activeTurn;
for await (const line of createInterface({input:process.stdin})) {
  const {id,method,params} = JSON.parse(line);
  if (method === 'initialize') reply({id,result:{userAgent:'fixture'}});
  if (method === 'thread/start') {
    readOnly = params.sandbox === 'read-only';
    reply({id,result:{thread:{id:'test-thread'}}});
  }
  if (method === 'turn/start') {
    activeTurn = 'test-turn-' + ++turnNumber;
    reply({id,result:{turn:{id:activeTurn}}});
    if (params.input[0].text.includes('WAIT_FOR_DISSOLVE')) continue;
    if (!readOnly) writeFileSync('codex-result.md','Imported task result');
    const text = params.input[0].text.includes('这是复议轮') ? 'CORTEX_DISCUSSION_DONE' : 'Codex finished';
    reply({method:'item/agentMessage/delta',params:{threadId:'test-thread',turnId:activeTurn,delta:text}});
    reply({method:'turn/completed',params:{threadId:'test-thread',turn:{id:activeTurn,status:'completed'}}});
  }
  if (method === 'turn/interrupt') {
    reply({id,result:{}});
    reply({method:'turn/completed',params:{threadId:'test-thread',turn:{id:activeTurn,status:'interrupted'}}});
  }
}
`;
const fakeClaude = `
if (process.argv.includes('--version')) console.log('Claude Code test');
else {
  let prompt = '';
  for await (const chunk of process.stdin) prompt += chunk;
  console.log(JSON.stringify({type:'system',subtype:'init',tools:[],session_id:'fixture-claude'}));
  console.log(JSON.stringify({type:'result',subtype:'success',result:prompt.includes('这是复议轮')?'CORTEX_DISCUSSION_DONE':'Claude reviewed',session_id:'fixture-claude'}));
}
`;
const fetchFixture = `
const original = globalThis.fetch;
globalThis.fetch = (request, options) => {
  const url = new URL(typeof request === 'string' ? request : request.url || request.href);
  if (url.hostname === 'generativelanguage.googleapis.com') {
    return Promise.resolve(Response.json({candidates:[{content:{parts:[{inlineData:{mimeType:'image/png',data:'${png}'}}]}}]}));
  }
  return original(request,options);
};
`;

test('workbench and Bot tasks use scoped capabilities with actual ACP, image artifacts and review', { timeout: 25000 }, async () => {
  const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cortex-capabilities-')));
  const engine = path.join(home, 'engine.mjs');
  const acp = path.join(home, 'acp.mjs');
  const codex = path.join(home, 'codex.mjs');
  const claude = path.join(home, 'claude.mjs');
  const intercept = path.join(home, 'fetch-fixture.mjs');
  const workspace = path.join(home, 'project');
  await fs.mkdir(workspace);
  execFileSync('git', ['init', '-q'], { cwd: workspace });
  await Promise.all([fs.writeFile(engine, fakeEngine),
    fs.writeFile(acp, fakeAcp), fs.writeFile(codex, fakeCodex), fs.writeFile(claude, fakeClaude),
    fs.writeFile(intercept, fetchFixture)]);
  const model = http.createServer(async (req, res) => {
    try {
      let input = '';
      for await (const chunk of req) input += chunk;
      const { messages, tools } = JSON.parse(input);
      const image = tools?.find(({ function: tool }) => tool.name === 'generate_image');
      const delegate = tools?.find(({ function: tool }) => tool.name === 'delegate_agent');
      const prompted = messages.filter((message) => message.role === 'user').at(-1);
      const name = image && (!delegate || JSON.stringify(prompted).includes('image fixture'))
        ? image.function.name : delegate?.function.name;
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (delta, reason = null) => res.write('data: ' + JSON.stringify({
        id: 'capability-fixture', object: 'chat.completion.chunk', model: 'tiny-local',
        created: Math.floor(Date.now() / 1000), choices: [{ index: 0, delta, finish_reason: reason }],
      }) + '\n\n');
      if (name && messages.at(-1)?.role !== 'tool') {
        send({ role: 'assistant', tool_calls: [{
          index: 0, id: 'call_fixture', type: 'function',
          function: { name, arguments: JSON.stringify({ prompt: 'Exercise ordinary development workflow', ...(name === 'delegate_agent' ? { agentId: 'fixture' } : {}) }) },
        }] });
        send({}, 'tool_calls');
      } else {
        const content = discussionReply(JSON.stringify(prompted));
        send({ role: 'assistant', content });
        send({}, 'stop');
      }
      res.end('data: [DONE]\n\n');
    } catch {
      res.writeHead(500).end('invalid fixture request');
    }
  });
  if (realEngine) await new Promise((done) => model.listen(0, '127.0.0.1', done));
  const server = net.createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise((done) => server.close(done));
  const base = 'http://127.0.0.1:' + port;
  const child = spawn(runtime, ['--import', intercept, core], {
    cwd: workspace,
    env: {
      PATH: process.env.PATH, HOME: home, CORTEX_PORT: String(port), CORTEX_WORKSPACE: workspace,
      CORTEX_ENGINE_ENTRY: realEngine ? path.join(resources, 'core/engine/rpc-entry.js') : engine,
      CORTEX_NODE_BIN: runtime, CORTEX_KANBAN_AUTOSTART: '0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { log = (log + chunk).slice(-5000); });
  let socket;
  const routes = '/api/workbench/capabilities';
  async function fetchRoute(endpoint, { method = 'GET', expected = 200, body, auth = true } = {}) {
    const response = await fetch(base + endpoint, {
      method, headers: { Origin: 'tauri://localhost', 'Content-Type': 'application/json', ...(auth ? { 'X-Cortex-Workbench': '1' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(12000),
    }).catch((reason) => { throw new Error(`${method} ${endpoint} failed: ${reason.message}\n${log}`, { cause: reason }); });
    assert.equal(response.status, expected, response.ok ? '' : await response.clone().text());
    return response;
  }
  const api = async (...args) => (await fetchRoute(...args)).json();
  const post = (endpoint, body, expected) => api(endpoint, { method: 'POST', body, expected });
  async function poll(check, label) {
    for (let retry = 0; retry < 130; retry++) {
      try { const value = await check(); if (value) return value; } catch (error) { if (retry === 129) throw error; }
      await delay(60);
    }
    throw new Error(label + '\n' + log);
  }

  try {
    await poll(async () => (await api('/health')).capabilitiesProtocol === 1, 'Core did not become ready');
    await fetchRoute(routes + '/connections', { expected: 403, auth: false });
    await post(routes + '/connections', {
      action:'save', connection:{ id:'fixture', name:'Test ACP', transport:'acp', command:runtime,args:[acp] },
    });
    assert.equal((await post(routes + '/connections', { action:'test', id:'fixture' })).protocolVersion, 1);
    await post('/api/profiles', { id:'worker', ...(realEngine ? { model:'tiny-local' } : {}) });
    await post('/api/bot-manager/bots', { id:'worker', source:{ kind:'profile', profileId:'worker' } });
    if (realEngine) {
      const { profile } = await api('/api/profiles/worker');
      await fs.writeFile(path.join(profile.agentDir, 'models.json'), JSON.stringify({ providers: {
        'cortex-fixture': {
          baseUrl: 'http://127.0.0.1:' + model.address().port + '/v1', api: 'openai-completions', apiKey: 'fixture-key',
          models: [{ id: 'tiny-local', name: 'Local fixture', reasoning: false, input: ['text'], contextWindow: 16384,
            maxTokens: 1024, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }],
        },
      } }));
    }
    const save = (profile, change) => api(routes + '/settings', { method:'PATCH', body:{ profile,...change } });
    await save('worker', { delegate:['fixture'] });
    const configured = await save('worker', { image:{ provider:'google', model:'gemini-3.1-flash-image', apiKey:'fixture-api-key' } });
    assert.equal(configured.image.hasKey.google, true);
    assert.doesNotMatch(JSON.stringify(configured), /fixture-api-key/);
    assert.deepEqual((await api(routes + '/settings?profile=default')).delegate, []);
    const created = await post('/api/bot-rooms', { profile:'default', name:'Delivery', members:['default','worker'] });
    const room = '/api/workbench/bot-rooms/' + created.room.id + '/tasks?profile=default';
    const task = await post(room, { action:'create', kind:'delegate', title:'Build fixture', prompt:'Write the requested file', workspacePath:workspace });
    await post(room, { action:'start', id:task.id, botId:'default', agentId:'fixture' }, 403);
    assert.equal((await post(room, { action:'start', id:task.id, botId:'worker', agentId:'fixture' })).status, 'running');
    const taskIn = async (id, status) => (await api(room)).tasks.find((entry) => entry.id === id && entry.status === status);
    const reviewed = await poll(() => taskIn(task.id, 'review'), 'Bot did not deliver ACP outcome');
    assert.match(reviewed.output, /ACP verified output/);
    assert.deepEqual(reviewed.changedFiles, ['delegated.txt']);
    assert.equal(await fs.readFile(path.join(workspace, 'delegated.txt'), 'utf8'), 'Normal workspace artifact');
    assert.equal((await post(room, { action:'review', id:task.id, accepted:true })).status, 'completed');
    const artTask = await post(room, { action:'create', kind:'image', title:'Cover', prompt:'A geometric cover', workspacePath:workspace });
    await post(room, { action:'start', id:artTask.id, botId:'worker' });
    const art = await poll(() => taskIn(artTask.id, 'review'), 'Bot did not generate image');
    assert.equal(art.image.mimeType, 'image/png');
    assert.equal((await fetchRoute(room + '&imageTask=' + artTask.id)).headers.get('content-type'), 'image/png');
    await fetchRoute(room.replace('default','worker'), { expected:404 });
    const image = await post(routes + '/images', { profile:'worker', sessionId:'s-local', prompt:'Cover', aspectRatio:'1:1' });
    const imagePath = routes + '/images?sessionId=s-local&profile=worker&id=' + image.image.id;
    assert.deepEqual(Buffer.from(await (await fetchRoute(imagePath)).arrayBuffer()), Buffer.from(png,'base64'));
    await fetchRoute(imagePath.replace('s-local','elsewhere'), { expected:404 });
    const fromReference = await post(routes + '/images', { profile:'worker', sessionId:'s-local', prompt:'Cover edited',
      aspectRatio:'16:9', referenceImage:{ data:png, mimeType:'image/png' } });
    assert.notEqual(fromReference.image.id, image.image.id);

    socket = new WebSocket(base.replace('http:', 'ws:') + '/agent');
    const events = [];
    socket.onmessage = (message) => events.push(JSON.parse(message.data));
    await poll(() => events.find((event) => event.type === 'session_init'), 'Missing WebSocket session');
    socket.send(JSON.stringify({ type:'prompt', profile:'worker', sessionId:'s-websocket', runId:'real-image', workspacePath:workspace,
      model:realEngine ? { provider:'cortex-fixture', modelId:'tiny-local' } : { provider:'fixture', modelId:'fixture' }, prompt:'image fixture' }));
    const generated = await poll(() => events.find((event) => event.type === 'artifact_update'), 'Workbench did not emit image artifact');
    assert.ok(generated.artifact.imageId);
    await poll(() => events.find((event) => event.type === 'done' && event.runId === 'real-image'), 'Workbench image turn did not settle');
    socket.send(JSON.stringify({ type:'prompt', profile:'worker', sessionId:'s-websocket', runId:'real-delegation',
      workspacePath:workspace, approvalMode:'full',
      model:realEngine ? { provider:'cortex-fixture', modelId:'tiny-local' } : { provider:'fixture', modelId:'fixture' }, prompt:'Delegate this ordinary workspace task' }));
    const external = '/api/workbench/agents?' + new URLSearchParams({ profile:'worker', sessionId:'s-websocket', workspacePath:workspace });
    const output = await poll(async () => (await api(external)).runs.find((run) => run.status === 'completed'), 'Workbench did not complete an external Agent run');
    assert.match(output.output, /ACP verified output/);

    const directProject = await fs.realpath(await fs.mkdtemp(path.join(home, 'bot project ')));
    const directConnection = { id:'direct-acp', name:'Project ACP', transport:'acp', command:runtime, args:[acp], projects:[] };
    await post(routes + '/connections', { action:'save', connection:directConnection });
    const dshBot = '/api/bot-manager/bots/project-acp';
    assert.equal((await post('/api/bot-manager/bots', {
      id:'project-acp', profile:'worker', source:{ kind:'external', agentId:'direct-acp' },
    })).bot.taskOnly, true);
    await api(dshBot, { method:'PATCH', body:{ workspacePath:directProject } });
    const projectTurn = async (extra, expected) => {
      const direct = new WebSocket(base.replace('http:', 'ws:') + '/agent?bot=project-acp');
      const updates = [];
      direct.onmessage = (message) => updates.push(JSON.parse(message.data));
      try {
        await poll(() => updates.find(({ type }) => type === 'session_init'), 'External Bot did not open');
        direct.send(JSON.stringify({ type:'prompt', profile:'project-acp', sessionId:'bot-project-acp', runId:'direct-project',
          prompt:'Create the project artifact', expectedWorkspacePath:directProject, ...extra }));
        return await poll(() => updates.find(({ type }) => type === expected), 'External Bot did not return ' + expected);
      } finally { direct.close(); }
    };
    assert.match((await projectTurn({}, 'error')).message, /用于项目任务/);
    assert.match((await projectTurn({projectTask:true, expectedWorkspacePath:workspace}, 'error')).message, /项目已更改/);
    assert.match((await projectTurn({projectTask:true}, 'error')).message, /Profile 设置中授权/);
    await save('worker', { delegate:['fixture','direct-acp'] });
    assert.match((await projectTurn({projectTask:true}, 'error')).message, /未配置允许的项目根目录/);
    await post(routes + '/connections', { action:'save', connection:{ ...directConnection, projects:[directProject] } });
    const directResult = await projectTurn({projectTask:true}, 'done');
    assert.match(directResult.entry.content, /ACP verified output/);
    assert.equal(await fs.readFile(path.join(directProject, 'delegated.txt'), 'utf8'), 'Normal workspace artifact');

    for (const [id, transport, command] of [['codex','codex',codex], ['claude','claude-code',claude]]) {
      await post(routes + '/connections', {
        action:'save', connection:{ id, name:id, transport, command:runtime,args:[command],projects:[workspace] },
      });
      await post('/api/bot-manager/bots', { id, title:id, source:{ kind:'external', agentId:id } });
    }
    await save('default', { delegate:['codex','claude'] });
    const managed = '/api/bot-manager/bot-rooms';
    const group = (await post(managed, { profile:'default', name:'Mixed', members:['worker','codex','claude','project-acp'],
      leaderId:'worker',workspacePath:workspace,roundLimit:2 })).room;
    const chat = managed + '/' + group.id + '?profile=default';
    const send = managed + '/' + group.id + '/send?profile=default';
    const tasks = '/api/workbench/bot-rooms/' + group.id + '/tasks?profile=default';
    const discussion = await post(send, { text:'Plan mixed group',eventId:'plan' });
    assert.deepEqual(discussion.replies.map(({author}) => author), ['worker','codex','claude']);
    assert.equal(discussion.room.round, 2);
    assert.equal(discussion.errors.length, 0);
    assert.equal((await post(send, { text:'Plan mixed group',eventId:'plan' })).replies.length, 0);
    const proposed = (await api(tasks)).tasks[0];
    assert.equal(proposed.status, 'pending');
    assert.equal(proposed.botId, 'codex');
    assert.equal(proposed.cwd, workspace);
    assert.equal((await post(tasks, { action:'start',id:proposed.id,botId:'codex',agentId:'codex' })).status,'running');
    const findTask = async (id, status) => (await api(tasks)).tasks.find((entry) => entry.id === id && entry.status === status);
    const delivered = await poll(() => findTask(proposed.id, 'review'), 'Missing file result from external Bot');
    assert.deepEqual(delivered.changedFiles, ['codex-result.md']);
    assert.equal((await post(tasks, { action:'review',id:proposed.id,accepted:true })).status,'completed');
    const updated = (await api(chat, { method:'PATCH',body:{leaderId:'claude',roundLimit:1} })).room;
    assert.equal(updated.leaderId, 'claude');
    assert.deepEqual((await post(send, { text:'@「claude」 Summarize' })).replies.map(({author,text}) => [author,text]), [['claude','Claude reviewed']]);
    const paused = post(send, { text:'@codex WAIT_FOR_DISSOLVE',eventId:'stop-test' });
    await poll(async () => (await api(chat)).room.discussion?.speakerId === 'codex', 'Active speaker not visible');
    await post(managed + '/' + group.id + '/stop?profile=default', {});
    assert.deepEqual((await paused).replies, []);
    assert.equal((await api(chat)).room.discussion, undefined);

    const reviewer = 'f15a7e35-ffe2-4f2a-bbf6-b9bb3660cf91';
    await post('/api/bot-manager/bots', {id:reviewer,title:'Reviewer Team',source:{kind:'profile',profileId:'worker'}});
    const cycle = (await post(managed,{ name:'Cycle', members:['worker',reviewer], leaderId:'worker', roundLimit:5 })).room;
    const continued = await post(managed + '/' + cycle.id + '/send', {text:'@「worker」 Cycle discussion'});
    assert.deepEqual(continued.replies.map(({author}) => author), ['worker',reviewer,'worker',reviewer,'worker']);
    assert.equal(continued.room.round, 5);
    assert.match(continued.replies[1].text, /I saw the worker reply/);
    assert.match(continued.replies[2].text, /I saw the peer reply/);
    assert.ok(continued.replies.every(({ text }) => !text.includes(reviewer)));
    const synthesis = (await post(managed, { name:'Synthesis', members:['worker',reviewer],
      leaderId:'worker', roundLimit:5 })).room;
    const synthesisSend = managed + '/' + synthesis.id + '/send?profile=default';
    const summarized = await post(synthesisSend, { text:'@「worker」 Trigger leader synthesis' });
    assert.deepEqual(summarized.replies.map(({author}) => author), ['worker',reviewer,'worker']);
    assert.match(summarized.replies[0].text, /please review/);
    assert.equal(summarized.replies[1].text, 'Peer review complete');
    assert.match(summarized.replies[2].text, /Leader synthesis completed/);
    assert.equal(summarized.room.round, 3);
    const directPeer = await post(synthesisSend, { text:'@「Reviewer Team」 Trigger leader synthesis' });
    assert.deepEqual(directPeer.replies.map(({author}) => author), [reviewer]);
    assert.equal(directPeer.room.round, 1);
    await api(managed + '/' + synthesis.id + '?profile=default', { method:'PATCH', body:{ roundLimit:2 } });
    const capped = await post(synthesisSend, { text:'@「worker」 Trigger leader synthesis' });
    assert.deepEqual(capped.replies.map(({author}) => author), ['worker',reviewer]);
    assert.equal(capped.room.round, 2);
    const pending = await post(tasks, {action:'create',kind:'delegate',title:'Stop me',prompt:'WAIT_FOR_DISSOLVE'});
    await post(tasks, {action:'start',id:pending.id,botId:'codex',agentId:'codex'});
    const dissolve = managed + '/' + group.id + '/dissolve?profile=default';
    assert.ok((await post(dissolve, {})).room.dissolvedAt);
    await poll(() => findTask(pending.id,'cancelled'), 'Dissolved room task was not stopped');
    assert.ok((await api(chat)).room.messages.some((message) => message.text === 'Claude reviewed'));
    assert.ok(await findTask(proposed.id,'completed'));
    await post(send, {text:'The archived group is read only'}, 409);
  } finally {
    socket?.close();
    const stopped = once(child, 'exit');
    if (child.exitCode === null && child.signalCode === null) {
      child.kill();
      await stopped;
    }
    if (model.listening) {
      model.closeAllConnections();
      model.close();
    }
    await fs.rm(home, { recursive:true, force:true });
  }
});
