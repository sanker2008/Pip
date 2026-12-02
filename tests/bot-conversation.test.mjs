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
