import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createRunRecord,
  createRunStore,
  mergePlanTasks,
  normalizeGoalAnalysis,
  reEvaluateRemainingTasks,
  recoverInterruptedRuns,
} from '../server/run-store.mjs';
import { createRunExecutor, extractDiscoveredTasks } from '../server/run-executor.mjs';
import {
  verifyRun,
  criteriaFingerprint,
  canonicalWorkspacePath,
} from '../server/run-verifier.mjs';

function makeGoalRun(store, wsDir, overrides = {}) {
  const canonicalWs = canonicalWorkspacePath(wsDir);
  const acceptance = overrides.acceptance || [
    {
      id: 'c-file',
      description: '交付文件存在',
      type: 'file_exists',
      path: 'app.txt',
    },
    {
      id: 'c-ok',
      description: '交付文件包含 PASS',
      type: 'file_contains',
      path: 'app.txt',
      contains: 'PASS',
    },
  ];
  const tasks = mergePlanTasks(
    [],
    overrides.tasks || [
      {
        id: 't-low',
        title: '补充说明文档',
        description: '写入 README 说明',
        priority: 'low',
        dependsOn: [],
      },
      {
        id: 't-high',
        title: '核心模块实现',
        description: '编写 app.txt 主实现',
        priority: 'high',
        dependsOn: [],
        expectedArtifact: 'app.txt',
      },
    ],
    '完成核心模块并确保验证通过'
  );
  const analysis = normalizeGoalAnalysis({
    currentCompletion: '基础骨架已就绪，核心产物缺失',
    existingItems: ['工作区目录已建立'],
    missingItems: ['app.txt 主实现'],
    knownIssues: ['尚未通过 PASS 内容校验'],
    blockers: [],
  });
  const base = createRunRecord({
    mode: 'goal',
    prompt: '完成核心模块并确保验证通过',
    objective: '交付包含 PASS 标记的 app.txt 并通过全部验收',
    scope: '仅修改当前测试工作区内的 app.txt 与说明文件',
    constraints: ['不得删除已有文件', '必须通过内容校验'],
    analysis,
    sessionId: 'sess-goal-sys',
    profileId: 'default',
    workspacePath: canonicalWs,
    successCriteria: acceptance,
    budget: overrides.budget,
    autoStart: true,
    permissionMode: overrides.permissionMode || 'full',
  });
  const plan = {
    id: `plan-${base.id}`,
    version: 1,
    summary: '先高优实现核心模块，再补齐说明并通过验收',
    scope: base.goal.scope,
    acceptance,
    tasks,
    createdAt: new Date().toISOString(),
  };
  const seeded = {
    ...base,
    status: overrides.status || 'running',
    plan,
    approvedPlanVersion: 1,
    goal: {
      ...base.goal,
      status: overrides.status || 'running',
      successCriteria: acceptance,
    },
  };
  const hash = criteriaFingerprint(seeded);
  seeded.authorization = {
    planVersion: 1,
    permissionMode: overrides.permissionMode || 'full',
    workspacePath: canonicalWs,
    criteriaHash: hash,
    approvedAt: new Date().toISOString(),
  };
  store.createRun(seeded);
  return store.getRun(seeded.id);
}


function task(id, dependsOn = [], extra = {}) {
  return { id, title: id, description: id, priority: 'high', dependsOn, ...extra };
}

async function withRun(tasks, runTask, check) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cortex-r02-'));
  try {
    const store = createRunStore(dir);
    const run = makeGoalRun(store, dir, { tasks, acceptance: [{ id: 'result', description: 'summary includes evidence', type: 'file_contains', path: 'app.txt', contains: 'COMPLETE' }] });
    const calls = [];
    const executor = createRunExecutor({ store, defaultWorkspacePath: dir,
      runTask: async (prompt, context) => { calls.push(context.task.title); return runTask({ ...context, prompt, dir, store, run, executor, calls }); },
      verify: async (current) => verifyRun(current, { workspacePath: dir }),
    });
    await check({ dir, store, run, executor, calls });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

test('discovered work precedes original summary and is included without repair', async () => {
  await withRun([task('discover'), task('summary',['discover'])], async ({task: t, dir}) => {
    if (t.id === 'discover') return { discoveredTasks: [{title:'evidence'}] };
    if (t.title === 'evidence') fs.writeFileSync(path.join(dir,'evidence.txt'),'COMPLETE');
    if (t.id === 'summary') fs.writeFileSync(path.join(dir,'app.txt'), fs.existsSync(path.join(dir,'evidence.txt')) ? fs.readFileSync(path.join(dir,'evidence.txt')) : 'STALE');
    return {text:'ok'};
  }, async ({store,run,executor,calls,dir}) => {
    await executor.execute(run.id);
    assert.deepEqual(calls,['discover','evidence','summary']);
    const result=store.getRun(run.id);
    assert.equal(result.status,'completed');
    assert.equal(result.verification.status,'passed');
    assert.equal(result.usage.correctionCycles || 0,0);
    assert.equal(fs.readFileSync(path.join(dir,'app.txt'),'utf8'),'COMPLETE');
  });
});

test('multiple and recursively discovered tasks gate direct downstream without affecting other branches', async () => {
  const initial=[task('discover'),task('summary',['discover']),task('summary2',['discover']),task('independent'),task('independent-child',['independent']),task('after-summary',['summary'])];
  await withRun(initial, async ({task:t,dir}) => {
    if(t.id==='discover') return {discoveredTasks:[{title:'one'}, {title:'two'}, {title:'one'}]};
    if(t.title==='one') return {discoveredTasks:[{title:'nested'}]};
    if(t.id==='summary') fs.writeFileSync(path.join(dir,'app.txt'),'COMPLETE');
    return {text:'ok'};
  }, async ({store,run,executor,calls}) => {
    await executor.execute(run.id);
    const result=store.getRun(run.id), tasks=result.plan.tasks;
    const byTitle=(title)=>tasks.find(t=>t.title===title);
    assert.equal(result.status,'completed');
    for (const title of ['one','two','nested']) for (const downstream of ['summary','summary2']) assert.ok(calls.indexOf(title)<calls.indexOf(downstream), `${title} must finish before ${downstream}`);
    assert.ok(calls.indexOf('summary')<calls.indexOf('after-summary'));
    assert.equal(calls.filter(x=>x==='one').length,1);
    for (const downstream of ['summary','summary2']) for(const title of ['one','two','nested']) assert.ok(byTitle(downstream).dependsOn.includes(byTitle(title).id));
    assert.deepEqual(byTitle('independent').dependsOn,[]);
    assert.deepEqual(byTitle('independent-child').dependsOn,['independent']);
    assert.deepEqual(byTitle('after-summary').dependsOn,['summary']);
    const byId = new Map(tasks.map(t => [t.id, t]));
    function assertAcyclic(id, ancestors = new Set()) {
      assert.ok(!ancestors.has(id), `cycle at ${id}`);
      const next = new Set(ancestors).add(id);
      for (const dep of byId.get(id).dependsOn) assertAcyclic(dep, next);
    }
    for (const t of tasks) assertAcyclic(t.id);
  });
});

test('discovered failure blocks summary and remains bounded', async () => {
  await withRun([task('discover'),task('summary',['discover'])], async ({task:t}) => {
    if(t.id==='discover') return {discoveredTasks:[{title:'fails'}]};
    if(t.title==='fails') return {error:'synthetic failure', effectEvidence: { kind: 'read_only' }};
    return {text:'ok'};
  }, async ({store,run,executor,calls}) => {
    await executor.execute(run.id);
    assert.equal(store.getRun(run.id).status,'blocked');
    assert.equal(store.getRun(run.id).stopReason.code,'task_failed');
    assert.equal(calls.filter(x=>x==='fails').length,2);
    assert.ok(!calls.includes('summary'));
  });
});

test('pause and resume preserve dependency and discard interrupted late discovery', async () => {
  let pause=true;
  await withRun([task('discover'),task('summary',['discover'])], async ({task:t,executor,run,dir}) => {
    if(t.id==='discover' && pause) {pause=false; executor.requestStop(run.id,'paused'); return {discoveredTasks:[{title:'late'}]};}
    if(t.id==='discover') return {discoveredTasks:[{title:'evidence'}]};
    if(t.id==='summary') fs.writeFileSync(path.join(dir,'app.txt'),'COMPLETE');
    return {text:'ok'};
  }, async ({store,run,executor,calls,dir}) => {
    await executor.execute(run.id);
    const paused=store.getRun(run.id);
    assert.equal(paused.status,'paused');
    assert.ok(!paused.plan.tasks.some(t=>t.title==='late'));
    // The interrupted fixture returns only in-memory data; verify it wrote no files.
    assert.deepEqual(fs.readdirSync(dir).filter(name => !['runs.json', 'runs.json.bak'].includes(name)), []);
    store.updateRun(run.id,{status:'running',goal:{...paused.goal,status:'running'}});
    await executor.execute(run.id);
    assert.equal(store.getRun(run.id).stopReason.code, 'effect_unknown');
    assert.deepEqual(calls,['discover']);
    const held=store.getRun(run.id), task=held.plan.tasks.find(t=>t.id==='discover');
    assert.ok(store.resolveUnknownEffect(run.id,{taskId:task.id,actionId:task.action.id,attempt:task.action.attempt,
      planVersion:held.plan.version,goalVersion:held.goal.version || 1,resolution:'not_applied'}));
    store.updateRun(run.id,{status:'running',goal:{...held.goal,status:'running'}});
    await executor.execute(run.id);
    assert.deepEqual(calls,['discover','discover','evidence','summary']);
    assert.equal(store.getRun(run.id).status,'completed');
  });
});

test('cancel while discovered task returns cannot dispatch summary or commit its late result', async () => {
  await withRun([task('discover'),task('summary',['discover'])], async ({task:t,executor,run}) => {
    if(t.id==='discover') return {discoveredTasks:[{title:'child'}]};
    if(t.title==='child') {executor.requestStop(run.id,'cancelled'); return {discoveredTasks:[{title:'late'}]};}
    return {text:'ok'};
  }, async ({store,run,executor,calls}) => {
    await executor.execute(run.id);
    const result=store.getRun(run.id);
    assert.equal(result.status,'cancelled');
    assert.deepEqual(calls,['discover','child']);
    assert.ok(!result.plan.tasks.some(t=>t.title==='late'));
  });
});

test('discovery remains deduplicated and bounded by existing caps', () => {
  const parent={id:'p'};
  const existing=Array.from({length:14},(_,i)=>({id:`t${i}`,title:`old${i}`}));
  const added=extractDiscoveredTasks({discoveredTasks:[{title:'new1'},{title:'new1'},{title:'new2'},{title:'new3'}]},existing,parent);
  assert.deepEqual(added.map(t=>t.title),['new1','new2']);
  assert.ok(added.every(t=>t.dependsOn.length===1 && t.dependsOn[0]==='p'));
  assert.equal(extractDiscoveredTasks({discoveredTasks:Array.from({length:8},(_,i)=>({title:`x${i}`}))},[],parent).length,4);
});

test('already completed direct downstream remains unchanged and is not rerun', async () => {
  await withRun([task('discover'),task('already',['discover']),task('summary',['discover'])], async ({task:t,dir}) => {
    if(t.id==='discover') return {discoveredTasks:[{title:'evidence'}]};
    if(t.id==='summary') fs.writeFileSync(path.join(dir,'app.txt'),'COMPLETE');
    return {text:'ok'};
  }, async ({store,run,executor,calls}) => {
    store.updateRun(run.id,{plan:{...run.plan,tasks:run.plan.tasks.map(t=>t.id==='already'?{...t,status:'completed'}:t)}});
    await executor.execute(run.id);
    const result=store.getRun(run.id);
    assert.equal(result.status,'completed');
    assert.ok(!calls.includes('already'));
    assert.deepEqual(result.plan.tasks.find(t=>t.id==='already').dependsOn,['discover']);
    assert.ok(calls.indexOf('evidence')<calls.indexOf('summary'));
  });
});
