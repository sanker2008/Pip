import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { HttpError } from '../lib/conversations.mjs';
import { Workbench } from '../lib/workbench.mjs';

class Threads {
  threads = new Map();
  sends = [];
  stopped = [];
  async projects() { return [{ id: 'series', roots: ['/scripts', '/assets'] }]; }
  async create(cwd, projectId, bot) {
    const thread = { id: randomUUID(), cwd, projectId, bot, turns: [] };
    this.threads.set(thread.id, thread);
    return thread;
  }
  async read(id) {
    const thread = this.threads.get(id);
    if (!thread) throw new HttpError(404, 'missing');
    return { thread, turns: thread.turns, cursor: null };
  }
  async send(id, prompt, images, model, options) {
    assert.equal(options.newTurnOnly, true);
    const turn = { id: randomUUID(), status: 'inProgress', messages: [] };
    this.threads.get(id).turns.push(turn);
    this.sends.push({ id, prompt, images, model, options, turn });
    return { run: { ...turn, turnId: turn.id } };
  }
  run(id) {
    const turn = this.threads.get(id)?.turns.at(-1);
    return turn ? { ...turn, turnId: turn.id } : null;
  }
  async interrupt(id, turnId) {
    const turn = this.threads.get(id).turns.at(-1);
    assert.equal(turnId, turn.id);
    turn.status = 'interrupted';
    this.stopped.push(turnId);
  }
  async follow() {}
}

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pip-workbench-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: new Date(2026, 9, 19, 8, 25).getTime() };
  const threads = new Threads();
  const options = { file: join(dir, 'work.json'), conversations: threads, workspace: dir, now: () => clock.value };
  const work = new Workbench(options);
  const api = (method, path, data) => work.request(method, '/api/workbench' + path, data);
  const bot = await api('POST', '/bots', {
    name: '编剧', instructions: '用中文写剧本。', skills: ['storyboard'], model: 'studio-model',
  });
  const task = (schedule = { kind: 'now' }, fields = {}) => api('POST', '/tasks', {
    botId: bot.id, title: '今日剧本', prompt: '续写第三幕', schedule, ...fields,
  });
  return { options, clock, threads, work, bot, api, task };
}

test('role, model and skills follow the Bot, each project root has a stable chat and each run links to its own output', async t => {
  const { api, bot, work, threads, task, options } = await setup(t);
  const project = { botId: bot.id, projectId: 'series' };
  const [first, again] = await Promise.all([
    api('POST', '/bindings', project), api('POST', '/bindings', { ...project, cwd: '/scripts' }),
  ]);
  assert.equal(first.threadId, again.threadId);
  const other = await api('POST', '/bindings', { ...project, cwd: '/assets' });
  assert.notEqual(first.threadId, other.threadId);
  await api('PATCH', '/bots/' + bot.id, { instructions: '用分镜写作。' });
  assert.equal(work.botForThread(first.threadId).instructions, '用分镜写作。');
  const assigned = await task(undefined, project);
  await Promise.all([work.tick(), work.tick()]);
  assert.equal(threads.sends.length, 1);
  const call = threads.sends[0];
  assert.equal(call.id, first.threadId);
  assert.equal(call.model, bot.model);
  assert.deepEqual(call.options.skills, bot.skills);
  assert.equal(call.options.instructions, '用分镜写作。');
  Object.assign(call.turn, { status: 'completed', messages: [
    { role: 'assistant', phase: 'commentary', text: '正在读取角色档案。' },
    { role: 'assistant', phase: 'final_answer', text: '场景三：雨夜' },
  ] });
  await work.tick();
  const completed = work.snapshot().runs[0];
  assert.equal(completed.taskId, assigned.id);
  assert.equal(completed.cwd, '/scripts');
  assert.equal(completed.result, '场景三：雨夜');
  assert.equal(completed.turnId, call.turn.id);
  assert.equal(completed.status, 'completed');
  work.close();
  assert.equal(new Workbench(options).snapshot().runs[0].result, completed.result);
});

test('daily catch-up is queued once after downtime, with the next occurrence preserved across restart', async t => {
  const { task, api, work, threads, options, clock } = await setup(t);
  const daily = await task({ kind: 'daily', time: '09:30' });
  assert.equal(new Date(daily.nextAt).getHours(), 9);
  assert.equal(work.snapshot().runs.length, 0);
  clock.value = new Date(2026, 9, 24, 12, 20).getTime();
  const instance = new Workbench(options);
  await instance.tick();
  assert.equal(instance.snapshot().runs.length, 1);
  assert.equal(new Date(instance.snapshot().tasks[0].nextAt).getDate(), 25);
  instance.close();
  const reopened = new Workbench(options);
  await reopened.tick();
  assert.equal(threads.sends.length, 1);
  assert.equal(reopened.snapshot().runs[0].status, 'running');
  threads.sends[0].turn.status = 'completed';
  await reopened.tick();
  assert.equal(reopened.snapshot().runs[0].status, 'completed');
  assert.equal(reopened.snapshot().runs.length, 1);
});

test('a busy chat queues work without steering; separate bindings can execute concurrently; stopping targets the correct turn', async t => {
  const { api, work, task, bot, threads, clock } = await setup(t);
  await task();
  await task();
  await task(undefined, { projectId: 'series', cwd: '/assets' });
  await work.tick();
  assert.equal(threads.sends.length, 2);
  const queued = work.snapshot().runs.find(run => run.status === 'queued');
  const active = work.snapshot().runs.find(run => run.cwd === queued.cwd && run.status === 'running');
  await assert.rejects(api('DELETE', '/bots/' + bot.id), { status: 409 });
  await api('POST', '/runs/' + active.id + '/stop');
  await work.tick();
  assert.equal(work.snapshot().runs.find(run => run.id === active.id).status, 'interrupted');
  const external = { id: 'desktop', status: 'inProgress' };
  threads.threads.get(active.threadId).turns.push(external);
  await work.tick();
  assert.equal(threads.sends.length, 2);
  external.status = 'completed';
  clock.value += 3000;
  await work.tick();
  assert.equal(threads.sends.length, 3);
  assert.equal(threads.sends[2].id, active.threadId);
  assert.deepEqual(threads.stopped, [active.turnId]);
});

test('an uncertain dispatch is surfaced after restart and never submitted twice', async t => {
  const { api, task, threads, work, options } = await setup(t);
  const entry = await task();
  await work.tick();
  const persisted = JSON.parse(await readFile(options.file, 'utf8'));
  persisted.runs[0].turnId = null; // process lost between turn/start and persisting the ACK
  await writeFile(options.file, JSON.stringify(persisted));
  const resumed = new Workbench(options);
  await Promise.all([resumed.tick(), resumed.tick()]);
  assert.equal(resumed.snapshot().runs[0].status, 'interrupted');
  assert.match(resumed.snapshot().runs[0].error, /原会话/);
  assert.equal(threads.sends.length, 1);
  await resumed.request('POST', '/api/workbench/tasks/' + entry.id + '/run', {});
  assert.equal(resumed.snapshot().runs.length, 2);
});

test('invalid writes preserve state, queued work can be cancelled and schedules can be paused or deleted', async t => {
  const { work, api, task, clock, bot } = await setup(t);
  await assert.rejects(task({ kind: 'daily', time: '25:00' }), { status: 400 });
  await assert.rejects(api('PATCH', '/bots/' + bot.id, { name: '' }), { status: 400 });
  assert.equal(work.snapshot().bots[0].name, bot.name);
  const once = await task({ kind: 'once', at: new Date(clock.value + 60000).toISOString() });
  await api('PATCH', '/tasks/' + once.id, { enabled: false });
  clock.value += 60000;
  await work.tick();
  assert.equal(work.snapshot().runs.length, 0);
  await api('PATCH', '/tasks/' + once.id, { enabled: true, title: '改稿' });
  await work.tick();
  assert.equal(work.snapshot().tasks[0].enabled, false);
  assert.equal(work.snapshot().runs[0].title, '改稿');
  await api('POST', '/runs/' + work.snapshot().runs[0].id + '/stop');
  await work.tick();
  await api('DELETE', '/tasks/' + once.id);
  await task();
  const queued = work.snapshot().runs[0];
  await api('POST', '/runs/' + queued.id + '/stop');
  await api('DELETE', '/bots/' + bot.id);
  assert.equal(work.snapshot().tasks.length, 0);
  assert.equal(work.snapshot().bindings.length, 0);
  assert.equal(work.snapshot().runs.length, 2);
});

test('recovery matches the recorded turn even if the user chatted again; temporary backend errors keep the run open', async t => {
  const { task, threads, options, clock, work } = await setup(t);
  await task();
  await work.tick();
  const { turn } = threads.sends[0];
  const oldRead = threads.read.bind(threads);
  threads.run = () => null;
  threads.read = async () => { throw new Error('offline'); };
  const recovered = new Workbench(options);
  await recovered.tick();
  assert.equal(recovered.snapshot().runs[0].status, 'running');
  clock.value += 5000;
  threads.read = oldRead;
  Object.assign(turn, { status: 'completed', messages: [{ role: 'assistant', text: 'ours' }] });
  [...threads.threads.values()][0].turns.push({ id: 'later', status: 'completed', messages: [{ role: 'assistant', text: 'other' }] });
  await recovered.tick();
  assert.equal(recovered.snapshot().runs[0].result, 'ours');
  assert.equal(threads.sends.length, 1);
});

test('lost ACK is recovered using the exact client message ID, including after another task sent identical text', async t => {
  const { work, threads, options, task } = await setup(t);
  await task();
  await work.tick();
  const saved = JSON.parse(await readFile(options.file, 'utf8'));
  saved.runs[0].turnId = null;
  await writeFile(options.file, JSON.stringify(saved));
  const { turn, options: sent, id } = threads.sends[0];
  assert.equal(sent.clientUserMessageId, saved.runs[0].id);
  Object.assign(turn, { status: 'completed', messages: [
    { role: 'user', text: '续写第三幕', clientId: sent.clientUserMessageId },
    { role: 'assistant', text: '正确的稿件' },
  ] });
  threads.threads.get(id).turns.push({ id: 'other', status: 'completed', messages: [
    { role: 'user', text: '续写第三幕', clientId: randomUUID() },
    { role: 'assistant', text: '另一份稿件' },
  ] });
  const restored = new Workbench(options);
  await restored.tick();
  assert.equal(restored.snapshot().runs[0].status, 'completed');
  assert.equal(restored.snapshot().runs[0].turnId, turn.id);
  assert.equal(restored.snapshot().runs[0].result, '正确的稿件');
  assert.equal(threads.sends.length, 1);
});

test('an archived Bot binding reopens on a fresh thread and its prior work still links to the archived original', async t => {
  const { api, work, bot, task, threads } = await setup(t);
  await task();
  await work.tick();
  const original = work.snapshot().bindings[0];
  const previous = threads.threads.get(original.threadId);
  previous.turns[0].status = 'completed';
  await work.tick();
  previous.archived = true;
  const replacement = await api('POST', '/bindings', { botId: bot.id });
  assert.equal(replacement.id, original.id);
  assert.notEqual(replacement.threadId, original.threadId);
  assert.equal(work.snapshot().bindings.length, 1);
  assert.equal(previous.archived, true);
  assert.equal(work.snapshot().runs[0].threadId, original.threadId);
});

test('many simultaneously due roles stay queued until capacity frees, even with overlapping scheduler ticks', async t => {
  const { api, work, threads } = await setup(t);
  for (let i = 0; i < 6; i++) {
    const bot = await api('POST', '/bots', { name: 'worker ' + i });
    await api('POST', '/tasks', { botId: bot.id, title: 'rush', prompt: 'run ' + i });
  }
  await Promise.all([work.tick(), work.tick(), work.tick()]);
  const first = threads.sends.length;
  assert.equal(first, 4);
  const freed = threads.sends[0];
  freed.turn.status = 'completed';
  await work.tick();
  await work.tick();
  assert.equal(threads.sends.length, first + 1);
  for (const { turn } of threads.sends) turn.status = 'completed';
  await work.tick();
  await work.tick();
  assert.equal(threads.sends.length, 6);
  assert.equal(new Set(threads.sends.map(row => row.prompt)).size, 6);
});

test('cancelling while a slow binding is being created never submits a turn', async t => {
  const { api, work, threads, task } = await setup(t);
  const start = Promise.withResolvers();
  const gate = Promise.withResolvers();
  const create = threads.create.bind(threads);
  threads.create = async (...args) => {
    start.resolve(); await gate.promise; return create(...args);
  };
  await task();
  const runningTick = work.tick();
  await start.promise;
  const id = work.snapshot().runs[0].id;
  await api('POST', '/runs/' + id + '/stop');
  gate.resolve();
  await runningTick;
  assert.equal(threads.sends.length, 0);
  assert.equal(work.snapshot().runs[0].status, 'interrupted');
});
