import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BotMemory } from '../lib/bot-memory.mjs';
import { Workbench } from '../lib/workbench.mjs';

class Threads extends EventEmitter {
  threads = new Map();
  sends = [];
  async create(cwd, projectId) {
    const thread = { id: randomUUID(), cwd, projectId, turns: [] };
    this.threads.set(thread.id, thread);
    return thread;
  }
  async read(id) {
    const thread = this.threads.get(id);
    return { thread, turns: thread.turns, cursor: null };
  }
  run(id) {
    const turn = this.threads.get(id)?.turns.at(-1);
    return turn ? { ...turn, turnId: turn.id } : null;
  }
  async send(id, prompt, images, model, options) {
    const turn = { id: randomUUID(), status: 'inProgress', messages: [{ role: 'user', text: prompt }] };
    this.threads.get(id).turns.push(turn);
    this.sends.push({ id, prompt, model, options });
    return { run: this.run(id) };
  }
  finish(id, answer, memories) {
    const turn = this.threads.get(id).turns.at(-1);
    turn.status = 'completed';
    turn.messages.push({ role: 'assistant', phase: 'final_answer', text: answer + '\n\n```pip_memory\n' +
      JSON.stringify({ memories }) + '\n```' });
    this.emit('changed', id);
  }
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pip-memory-integration-'));
  const conversations = new Threads();
  const memory = new BotMemory({ file: join(dir, 'memory.json') });
  const options = { file: join(dir, 'workbench.json'), workspace: dir, conversations, memory };
  const work = new Workbench(options);
  t.after(async () => { work.close(); await rm(dir, { recursive: true, force: true, maxRetries: 5 }); });
  const api = (method, path, body) => work.request(method, '/api/workbench' + path, body);
  const bot = await api('POST', '/bots', { name: '学习伙伴', instructions: '完成工作并报告结果。', skills: ['writing'] });
  return { dir, conversations, memory, options, work, api, bot };
}

const preference = { kind: 'preference', key: '输出语言', text: '这个 Bot 的后续输出使用简体中文。',
  scope: 'bot', evidence: '以后用简体中文输出', supersedes: [] };

test('scheduled work learns and a fresh conversation after restart receives the memory without exposing protocol in results', async t => {
  const { conversations, memory, options, work, api, bot } = await setup(t);
  const task = await api('POST', '/tasks', { botId: bot.id, title: '首项工作', prompt: '以后用简体中文输出，写一段开场。' });
  await work.tick();
  const first = conversations.sends[0];
  assert.match(first.options.instructions, /Pip 长期记忆协议/);
  assert.deepEqual(first.options.skills, ['writing']);
  conversations.finish(first.id, '开场已写好，等待你确认。', [preference]);
  await work.tick();
  assert.equal(work.snapshot().runs.find(run => run.id === task.runId).result, '开场已写好，等待你确认。');
  assert.equal(memory.stats(bot.id).active, 1);
  work.close();
  conversations.threads.get(first.id).archived = true;
  const restoredMemory = new BotMemory({ file: join(options.workspace, 'memory.json') });
  const restored = new Workbench({ ...options, memory: restoredMemory });
  t.after(() => restored.close());
  await restored.request('POST', '/api/workbench/tasks', { botId: bot.id, title: '下一项', prompt: '继续写第二幕。' });
  await restored.tick();
  const next = conversations.sends.at(-1);
  assert.notEqual(next.id, first.id);
  assert.match(next.options.instructions, /后续输出使用简体中文/);
  assert.equal(restoredMemory.stats(bot.id).episodes, 1);
});

test('direct follow-up teaches without a scheduled run and learned material stays isolated by Bot', async t => {
  const { conversations, work, api, bot, memory } = await setup(t);
  const binding = await api('POST', '/bindings', { botId: bot.id });
  const prompt = '以后用简体中文输出';
  const options = await work.prepareBotTurn(binding.threadId, prompt, bot);
  await conversations.send(binding.threadId, prompt, [], undefined, options);
  conversations.finish(binding.threadId, '已了解你的语言要求。', [preference]);
  assert.equal(work.snapshot().runs.length, 0);
  assert.equal(memory.stats(bot.id).active, 1);
  const other = await api('POST', '/bots', { name: '另一伙伴' });
  const otherBinding = await api('POST', '/bindings', { botId: other.id });
  const nextOptions = await work.prepareBotTurn(otherBinding.threadId, '写一个开场', other);
  assert.doesNotMatch(nextOptions.instructions, /这个 Bot 的后续输出使用简体中文/);
  const ordinary = await conversations.create(options.workspace);
  const untouched = { instructions: '普通会话说明' };
  assert.equal(await work.prepareBotTurn(ordinary.id, '普通任务', untouched), untouched);
});

test('memory endpoints support inspect, portable import, user correction and deletion with real HTTP error semantics', async t => {
  const { conversations, api, bot, work } = await setup(t);
  const { threadId } = await api('POST', '/bindings', { botId: bot.id });
  await conversations.send(threadId, '以后用简体中文输出', [], undefined, {});
  conversations.finish(threadId, '已记录。', [preference]);
  const path = '/bots/' + bot.id + '/memory';
  const view = await api('GET', path);
  assert.equal(view.stats.active, 1);
  const [entry] = view.entries;
  await api('PATCH', path + '/' + entry.id, { text: '后续输出用中英双语。' });
  assert.match((await work.prepareBotTurn(threadId, '开始工作', bot)).instructions, /后续输出用中英双语/);
  const bundle = await api('GET', path + '/export');
  const other = await api('POST', '/bots', { name: '继承经验的伙伴' });
  const importPath = '/bots/' + other.id + '/memory';
  assert.ok((await api('POST', importPath + '/import', { bundle })).imported > 0);
  assert.equal((await api('GET', importPath)).stats.active, 1);
  await assert.rejects(api('PATCH', path + '/' + entry.id, { text: '' }), { status: 400 });
  await assert.rejects(api('POST', importPath + '/import', { bundle: {}, mapping: null }), { status: 400 });
  await assert.rejects(api('GET', '/bots/unknown/memory'), { status: 404 });
  await api('DELETE', path + '/' + entry.id);
  assert.equal((await api('GET', path)).stats.active, 0);
  assert.doesNotMatch((await work.prepareBotTurn(threadId, '开始工作', bot)).instructions, /后续输出用中英双语|以后用简体中文输出/);
});
