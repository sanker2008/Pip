import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BotMemory } from '../lib/bot-memory.mjs';
import { BotLearning } from '../lib/bot-learning.mjs';

class Engine extends EventEmitter {
  turns = new Map();
  pages = new Map();
  reads = [];
  error = null;
  async read(id, cursor, latestOnly) {
    this.reads.push({ id, cursor, latestOnly });
    if (this.error) throw this.error;
    return this.pages.get(JSON.stringify([id, cursor ?? null])) ?? { turns: [], cursor: null };
  }
  run(id) { return this.turns.get(id); }
  complete(id, turn) { this.turns.set(id, turn); this.emit('changed', id); }
}

const learnedTurn = (id = 'turn-1', text = '角色采用蓝色配色。', scope = 'project') => ({
  id, status: 'completed', messages: [
    { role: 'user', text },
    { role: 'assistant', phase: 'final_answer', text: '已按你的要求完成。\n\n```pip_memory\n' + JSON.stringify({
      memories: [{ kind: 'decision', key: '角色配色', text, scope, evidence: text }],
    }) + '\n```' },
  ],
});

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pip-learning-'));
  const clock = { value: 1_800_000_000_000 };
  const memoryOptions = { file: join(dir, 'memory.json'), now: () => clock.value };
  const memory = new BotMemory(memoryOptions);
  const codex = new Engine();
  const agy = new Engine();
  const state = {
    bots: [
      { id: 'artist', name: '美术', engine: 'codex', instructions: '保持角色一致。', skills: ['drawing'] },
      { id: 'writer', name: '编剧', engine: 'antigravity', instructions: '使用中文。', skills: [] },
    ],
    bindings: [
      { botId: 'artist', threadId: 'art-a', projectId: 'project-a', cwd: '/work/a' },
      { botId: 'artist', threadId: 'art-b', projectId: 'project-b', cwd: '/work/b' },
      { botId: 'writer', threadId: 'agy-write', projectId: 'project-a', cwd: '/work/a' },
    ],
    runs: [],
  };
  const workbench = {
    snapshot: () => structuredClone(state),
    botForThread: id => state.bots.find(bot => state.bindings.some(row => row.botId === bot.id &&
      (row.threadId === id || row.previousThreadIds?.includes(id))) || state.runs.some(row => row.botId === bot.id && row.threadId === id)),
  };
  const options = { memory, workbench, conversations: codex, antigravity: agy, now: () => clock.value, readTimeoutMs: 20 };
  const learning = new BotLearning(options);
  t.after(async () => { learning.close(); await rm(dir, { recursive: true, force: true }); });
  return { memory, memoryOptions, codex, agy, state, options, learning, clock };
}

test('direct Bot conversation learns once, survives restart and is injected only in its own Bot and project', async t => {
  const { memory, memoryOptions, codex, learning, state } = await setup(t);
  const turn = learnedTurn();
  codex.complete('art-a', { ...turn, turnId: turn.id });
  codex.emit('changed', 'art-a');
  codex.complete('ordinary-conversation', learnedTurn('ordinary-turn', '不属于任何 Bot 的信息。'));
  assert.equal(state.runs.length, 0, 'direct chat does not require a workbench run');
  assert.equal(memory.stats('artist').episodes, 1);
  assert.equal(memory.stats('artist').active, 1);
  assert.equal(memory.stats('writer').episodes, 0);
  assert.equal(new BotMemory(memoryOptions).stats('artist').active, 1);

  const original = { instructions: '请使用简体中文。', skills: ['drawing'], newTurnOnly: true };
  const prepared = await learning.prepare('art-a', '继续绘制角色。', original);
  assert.match(prepared.instructions, /角色采用蓝色配色/);
  assert.doesNotMatch(prepared.instructions, /"type":"work"/);
  assert.match(prepared.instructions, /请使用简体中文/);
  assert.match(prepared.instructions, /drawing/);
  assert.match(prepared.instructions, /Pip 长期记忆协议/);
  assert.deepEqual(original, { instructions: '请使用简体中文。', skills: ['drawing'], newTurnOnly: true });
  assert.equal((await learning.prepare('art-a', '继续绘制角色。', prepared)).instructions, prepared.instructions,
    'preparing again replaces the previous injected block');
  assert.doesNotMatch((await learning.prepare('art-b', '继续绘制角色。')).instructions, /角色采用蓝色配色/);
  assert.doesNotMatch((await learning.prepare('agy-write', '继续写作。')).instructions, /角色采用蓝色配色/);
  assert.equal(await learning.prepare('ordinary-conversation', '任务', original), original);
});

test('both engines capture terminal turns; partial output and uncertain disconnect states do not become experience', async t => {
  const { memory, codex, agy } = await setup(t);
  codex.complete('art-a', { ...learnedTurn('unfinished'), status: 'inProgress' });
  codex.complete('art-a', { ...learnedTurn('lost'), status: 'failed', error: '与电脑端 Codex 的连接已断开，请刷新。' });
  assert.equal(memory.stats('artist').episodes, 0);
  codex.complete('art-a', learnedTurn('lost'));
  agy.complete('agy-write', learnedTurn('agy-turn', '剧本每幕都需明确冲突。', 'bot'));
  assert.equal(memory.stats('artist').episodes, 1);
  assert.equal(memory.list('writer').entries[0].source.engine, 'antigravity');
  assert.equal(memory.list('writer').entries[0].trust, 'user');
});

test('history pages include old bound conversations and reported work without inventing a learned summary', async t => {
  const { memory, learning, state } = await setup(t);
  state.bindings[0].previousThreadIds = ['old-art-a'];
  const page = { turns: [
    { id: 'old-task', status: 'completed', messages: [{ role: 'assistant', text: '完成了两个角色草稿，等待选择。' }] },
    learnedTurn('old-learning'),
    { id: 'still-working', status: 'inProgress', messages: [] },
  ], cursor: 'next-page' };
  assert.equal(learning.observePage('old-art-a', page), page);
  learning.observePage('old-art-a', page);
  assert.equal(memory.stats('artist').episodes, 2);
  assert.equal(memory.stats('artist').pending, 1);
  assert.equal(memory.stats('artist').active, 1);
  assert.equal(memory.list('artist').entries[0].source.threadId, 'old-art-a');
  assert.match((await learning.prepare('art-a', '继续草稿')).instructions, /等待选择/);
});

test('prepare captures the last completed turn before assembling next-turn memory', async t => {
  const { memory, codex, learning } = await setup(t);
  codex.pages.set(JSON.stringify(['art-a', null]), { turns: [learnedTurn('disk-turn')], cursor: null });
  assert.equal(memory.stats('artist').active, 0);
  assert.match((await learning.prepare('art-a', '继续角色')).instructions, /角色采用蓝色配色/);
  assert.deepEqual(codex.reads, [{ id: 'art-a', cursor: undefined, latestOnly: true }]);
});

test('bounded background scans walk pages, skip ordinary threads, and deduplicate after restarting', async t => {
  const { memory, memoryOptions, codex, state, clock, learning, options } = await setup(t);
  state.bindings = [state.bindings[0]];
  state.bindings[0].previousThreadIds = ['old-art-a'];
  codex.pages.set(JSON.stringify(['art-a', null]), { turns: [learnedTurn('newest')], cursor: 'older' });
  codex.pages.set(JSON.stringify(['art-a', 'older']), { turns: [learnedTurn('oldest', '角色采用绿色配色。')], cursor: null });
  codex.pages.set(JSON.stringify(['old-art-a', null]), { turns: [learnedTurn('old-thread-turn')], cursor: null });
  await Promise.all([learning.tick(), learning.tick()]);
  assert.equal(codex.reads.length, 1, 'concurrent ticks issue one bounded read');
  await learning.tick();
  assert.equal(codex.reads.length, 1, 'five-second scan interval is enforced');
  clock.value += 5000;
  await learning.tick();
  clock.value += 5000;
  await learning.tick();
  assert.deepEqual(codex.reads.map(row => [row.id, row.cursor]), [
    ['art-a', undefined], ['old-art-a', undefined], ['art-a', 'older'],
  ]);
  assert.equal(memory.stats('artist').episodes, 3);
  clock.value += 5000;
  await learning.tick();
  assert.equal(codex.reads.length, 3, 'finished scans wait a minute');
  learning.close();
  const restartedMemory = new BotMemory(memoryOptions);
  const restarted = new BotLearning({ ...options, memory: restartedMemory });
  t.after(() => restarted.close());
  for (let index = 0; index < 3; index++) { clock.value += 5000; await restarted.tick(); }
  assert.equal(restartedMemory.stats('artist').episodes, 3);
  assert.equal(codex.reads.length, 6);
});

test('engine history failures do not block work and storage failures are visible without breaking engine events', async t => {
  const { learning, codex, options, memory } = await setup(t);
  t.mock.method(console, 'error', () => {});
  codex.error = new Error('offline');
  const prepared = await learning.prepare('art-a', '继续工作', { instructions: '原工作要求' });
  assert.match(prepared.instructions, /^原工作要求/);
  assert.match(learning.status('artist').notice, /历史暂时无法读取/);
  codex.error = null;
  await learning.prepare('art-a', '继续工作');
  assert.equal(learning.status('artist'), null);

  learning.close();
  const broken = new BotLearning({ ...options, memory: {
    capture() { throw new Error('disk full'); }, context: (...args) => memory.context(...args),
  } });
  t.after(() => broken.close());
  assert.doesNotThrow(() => codex.complete('art-a', learnedTurn()));
  assert.match(broken.status('artist').notice, /记忆暂时无法保存或读取/);
  assert.match((await broken.prepare('art-a', '任务')).instructions, /不能确认新的经验已保存/);
});

test('a hanging history read is bounded, coalesced and cannot write after close', async t => {
  const { learning, codex, memory } = await setup(t);
  t.mock.method(console, 'error', () => {});
  const pending = Promise.withResolvers();
  t.mock.method(codex, 'read', () => pending.promise);
  const prepared = await learning.prepare('art-a', '继续工作');
  assert.match(prepared.instructions, /Pip 长期记忆协议/);
  await learning.prepare('art-a', '第二次发送');
  assert.equal(codex.read.mock.callCount(), 1);
  learning.close();
  assert.equal(codex.listenerCount('changed'), 0);
  pending.resolve({ turns: [learnedTurn('late')], cursor: null });
  await new Promise(resolve => setImmediate(resolve));
  codex.complete('art-a', learnedTurn('after-close'));
  learning.observePage('art-a', { turns: [learnedTurn('late-observation')] });
  assert.equal(memory.stats('artist').episodes, 0);
  const options = { instructions: '原说明' };
  assert.equal(await learning.prepare('art-a', '结束后', options), options);
});

test('runners without event methods remain usable for tests and history capture', async t => {
  const { options, learning, memory } = await setup(t);
  learning.close();
  const source = { read: async () => ({ turns: [learnedTurn()], cursor: null }) };
  const withoutEvents = new BotLearning({ ...options, conversations: source, antigravity: undefined });
  t.after(() => withoutEvents.close());
  await withoutEvents.prepare('art-a', '继续任务');
  assert.equal(memory.stats('artist').active, 1);
  withoutEvents.close();
});

test('live completion preserves a pending user prompt and complete history can upgrade an early partial record', async t => {
  const { memory, codex, learning } = await setup(t);
  const full = learnedTurn('live-with-prompt');
  codex.complete('art-a', { turnId: full.id, status: 'completed', prompt: full.messages[0].text,
    messages: [full.messages[1]] });
  assert.equal(memory.stats('artist').active, 1, 'live prompt supplies evidence before the user item arrives');
  const late = learnedTurn('partial-first', '角色采用紫色配色。');
  codex.complete('art-a', { turnId: late.id, status: 'completed', prompt: late.messages[0].text,
    messages: [{ role: 'assistant', text: '已按要求完成。' }] });
  const initial = memory.list('artist').episodes.find(row => row.turnId === late.id);
  assert.equal(initial.summaryStatus, 'pending');
  learning.observePage('art-a', { turns: [late] });
  const upgraded = memory.list('artist').episodes.find(row => row.turnId === late.id);
  assert.equal(upgraded.id, initial.id);
  assert.equal(upgraded.summaryStatus, 'captured');
  assert.equal(memory.stats('artist').episodes, 2);
  assert.equal(memory.stats('artist').pending, 0);
  assert.match(memory.list('artist').entries.find(row => row.status === 'active').text, /紫色/);
});

test('backfill source dates prevent older history from replacing a newer correction', async t => {
  const { memory, learning, clock } = await setup(t);
  learning.capture('art-a', { ...learnedTurn('new-color', '角色采用紫色配色。'), finishedAt: clock.value });
  learning.capture('art-a', { ...learnedTurn('old-color'), createdAt: new Date(clock.value - 86400000).toISOString() });
  assert.match(memory.list('artist').entries.find(row => row.status === 'active').text, /紫色/);
});

test('old task prompts are not treated as evidence for an unrelated later direct-chat turn', async t => {
  const { memory, learning, state } = await setup(t);
  state.runs.push({ botId: 'artist', threadId: 'art-a', turnId: 'past-task', status: 'completed',
    prompt: '角色采用蓝色配色。', cwd: '/work/a', projectId: 'project-a' });
  const later = learnedTurn('new-direct-turn');
  learning.capture('art-a', { ...later, messages: [later.messages[1]] });
  assert.equal(memory.stats('artist').active, 0, 'no current-turn evidence exists for the proposed decision');
});

test('a replacement conversation reads its previous bound conversation within the same preparation deadline', async t => {
  const { memory, codex, learning, state } = await setup(t);
  state.bindings[0].previousThreadIds = ['old-art-a'];
  codex.pages.set(JSON.stringify(['old-art-a', null]), { turns: [learnedTurn('old-memory')], cursor: null });
  assert.match((await learning.prepare('art-a', '继续角色')).instructions, /角色采用蓝色配色/);
  assert.equal(memory.stats('artist').active, 1);
  assert.deepEqual(codex.reads.map(row => row.id), ['art-a', 'old-art-a']);
});

test('cross-engine handover reads previous Codex thread from Codex runner and shares project memory by cwd', async t => {
  const { memory, codex, agy, learning, state } = await setup(t);
  codex.pages.set(JSON.stringify(['art-a', null]), {
    turns: [learnedTurn('codex-turn', '跨引擎也要沿用蓝色配色。', 'project')],
    cursor: null,
  });
  // Switch artist Bot from Codex to Antigravity on the same /work/a directory with an Antigravity projectId
  state.bots[0].engine = 'antigravity';
  state.bots[0].skills = [];
  state.bots[0].codexConfig = { model: 'gpt-5.4', effort: 'high', skills: ['drawing'] };
  state.bindings[0] = {
    botId: 'artist',
    engine: 'antigravity',
    threadId: 'agy-art-a',
    previousThreadIds: ['art-a'],
    threadEngines: { 'art-a': 'codex' },
    projectId: 'agy-project-a',
    cwd: '/work/a',
  };
  const prepared = await learning.prepare('agy-art-a', '继续蓝色配色绘制。');
  assert.equal(codex.reads.some(row => row.id === 'art-a'), true);
  assert.equal(agy.reads.some(row => row.id === 'agy-art-a'), true);
  assert.equal(agy.reads.some(row => row.id === 'art-a'), false);
  assert.match(prepared.instructions, /跨引擎也要沿用蓝色配色/);
  assert.equal(memory.list('artist').entries[0].source.engine, 'codex');
});
