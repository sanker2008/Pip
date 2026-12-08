import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RpcError } from '../lib/codex.mjs';
import { Conversations } from '../lib/conversations.mjs';

test('a bound Bot sends its configured skill, instructions and model to the selected multi-root project', async () => {
  const cwd = process.cwd(), calls = [];
  const codex = new EventEmitter();
  const thread = { id:'bot-thread',cwd,modelProvider:'default' };
  codex.call = async (method, params) => {
    calls.push({method,params});
    if (method === 'project/read') return {project:{roots:[{path:cwd},{path:process.execPath}]}};
    if (method === 'thread/start') return {thread};
    if (method === 'model/list') return {data:[{model:'test-model'}]};
    if (method === 'skills/list') return {data:[{cwd,skills:[{name:'art',enabled:true,path:'/skills/art/SKILL.md'}]}]};
    if (method === 'turn/start') return {turn:{id:'turn'}};
    if (method === 'turn/interrupt') return {};
    throw Error(method);
  };
  const conversations = new Conversations(codex,cwd,null);
  await conversations.create(cwd,'project',{model:'test-model'});
  const start = calls.find(call => call.method === 'thread/start').params;
  assert.deepEqual(start.runtimeWorkspaceRoots, [cwd,process.execPath]);
  assert.equal(start.projectId, 'project');
  const bot = { skills:['art'],model:'test-model',instructions:'Use the character reference.' };
  await conversations.send(thread.id, 'Paint the kitchen.', [], undefined, bot);
  const params = calls.find(call => call.method === 'turn/start').params;
  assert.deepEqual(params.input[1],{type:'skill',name:'art',path:'/skills/art/SKILL.md'});
  assert.equal(params.model,bot.model);
  assert.equal(params.additionalContext.pip_bot.value,bot.instructions);
  await assert.rejects(conversations.send(thread.id,'new scheduled task',[],undefined,{newTurnOnly:true}),{code:'thread_busy'});
  await assert.rejects(conversations.interrupt(thread.id,'older-turn'),{status:409});
  await conversations.interrupt(thread.id,'turn');
  assert.equal(calls.at(-1).params.turnId,'turn');
});

test('the first Codex turn remains readable while the live session materializes its history', async () => {
  const cwd = process.cwd();
  const codex = new EventEmitter();
  const thread = { id: 'new-thread', cwd };
  const turn = { id: 'first-turn', status: 'inProgress', items: [] };
  let readError = 'thread new-thread is not materialized yet';
  codex.call = async method => {
    if (method === 'thread/start') return { thread };
    if (method === 'turn/start') return { turn };
    if (method === 'thread/turns/list') {
      if (readError) throw new RpcError(method, readError);
      return { data: [turn] };
    }
    throw Error(method);
  };
  const conversations = new Conversations(codex, cwd, null);
  await conversations.create(cwd);
  assert.deepEqual((await conversations.read(thread.id)).turns, []);
  await conversations.send(thread.id, 'First message');
  readError = 'list_turns is not supported yet';
  const live = await conversations.read(thread.id);
  assert.deepEqual(live.turns, []);
  assert.equal(live.run.turnId, turn.id);
  assert.equal(live.run.status, 'inProgress');
  await assert.rejects(conversations.read(thread.id, 'older'), RpcError);
  readError = '';
  assert.equal((await conversations.read(thread.id)).turns[0].id, turn.id);
});

function reasoningSession({ status = 'idle' } = {}) {
  const cwd = process.cwd();
  const thread = { id: 'reasoning-thread', cwd, modelProvider: 'test', status: { type: status } };
  const started = { thread, model: 'standard', reasoningEffort: 'low' };
  const calls = [];
  const client = new EventEmitter();
  client.call = async (method, params) => {
    calls.push({ method, params });
    if (method === 'thread/start' || method === 'thread/resume') return started;
    if (method === 'thread/read') return { thread: { ...thread, model: 'standard', reasoningEffort: 'low' } };
    if (method === 'skills/list') return { data: [] };
    if (method === 'model/list') return { data: [
      { model: 'standard', displayName: 'Standard', isDefault: true, defaultReasoningEffort: 'low',
        supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'ultra' }] },
      { model: 'legacy' },
      { model: 'hidden', hidden: true },
    ] };
    if (method === 'thread/turns/list') return { data: status === 'active' ?
      [{ id: 'live-turn', status: 'inProgress', items: [] }] : [] };
    if (method === 'turn/start') return { turn: { id: 'new-turn' } };
    if (method === 'turn/steer') return {};
    throw Error(method);
  };
  return { engine: new Conversations(client, cwd, null), calls, id: thread.id };
}

test('Codex exposes advertised effort choices and tracks applied settings for new and existing threads', async () => {
  for (const draft of [false, true]) {
    const { engine, calls, id } = reasoningSession();
    if (draft) await engine.create(process.cwd());
    const catalog = await engine.models(id);
    assert.equal(catalog.current, 'standard');
    assert.equal(catalog.currentEffort, 'low');
    assert.deepEqual(catalog.models, [
      { id: 'standard', name: 'Standard', isDefault: true, defaultReasoningEffort: 'low',
        supportedReasoningEfforts: ['low', 'ultra'] },
      { id: 'legacy', name: 'legacy', isDefault: false, defaultReasoningEffort: null, supportedReasoningEfforts: [] },
    ]);
    assert.deepEqual((await engine.catalog()).models, catalog.models);
    assert.equal((await engine.read(id)).thread.effort, 'low');
    const result = await engine.send(id, 'Think it through.', [], undefined, { effort: 'ultra' });
    const sent = calls.find(call => call.method === 'turn/start').params;
    assert.equal(sent.effort, 'ultra');
    assert.equal('model' in sent, false);
    assert.equal(result.effortApplied, true);
    assert.equal(result.modelApplied, false);
    if (draft) assert.equal((await engine.models(id)).currentEffort, 'ultra');
    await assert.rejects(engine.send(id, 'Change the running turn', [], undefined, { effort: 'low' }), { status: 409 });
    assert.equal(calls.some(call => call.method === 'turn/steer'), false);
  }
});

test('Codex validates explicit effort against the effective model and omits incompatible Bot defaults', async () => {
  for (const [model, options, expected] of [
    [undefined, { model: 'standard', defaultEffort: 'ultra' }, 'ultra'],
    ['standard', { model: 'standard', defaultEffort: 'ultra', effort: 'low' }, 'low'],
    ['legacy', { model: 'standard', defaultEffort: 'ultra' }, undefined],
    [undefined, { defaultEffort: 'removed-effort' }, undefined],
    [undefined, {}, undefined],
  ]) {
    const { engine, id, calls } = reasoningSession();
    await engine.send(id, 'Hello', [], model, options);
    const sent = calls.find(call => call.method === 'turn/start').params;
    assert.equal(sent.effort, expected);
    assert.equal('effort' in sent, expected !== undefined);
  }
  const { engine, id, calls } = reasoningSession();
  await assert.rejects(engine.send(id, 'Unsupported', [], 'legacy', { effort: 'ultra' }), { status: 400 });
  assert.equal(calls.some(call => call.method === 'turn/start'), false);
});

test('a resumed active Codex turn preserves explicit effort for a retry and can still accept plain steering', async () => {
  const { engine, id, calls } = reasoningSession({ status: 'active' });
  await assert.rejects(engine.send(id, 'Try another level', [], undefined, { effort: 'ultra' }), { status: 409 });
  assert.equal(calls.some(call => call.method === 'turn/steer' || call.method === 'turn/start'), false);
  await engine.send(id, 'Continue', [], undefined, { model: 'standard', defaultEffort: 'low' });
  assert.equal(calls.at(-1).method, 'turn/steer');
});
