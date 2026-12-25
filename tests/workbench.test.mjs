import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import sharp from 'sharp';
import { HttpError } from '../lib/conversations.mjs';
import { ImageStore } from '../lib/images.mjs';
import { Workbench } from '../lib/workbench.mjs';
import { RunAlerts } from '../lib/run-alerts.mjs';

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
  const options = { file: join(dir, 'work.json'), conversations: threads, imageStore: new ImageStore(join(dir, 'images')),
    workspace: dir, now: () => clock.value };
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

test('rooms isolate Bot threads, share peer replies, and queue follow-ups once across restart', async t => {
  const { api, bot, work, threads, options } = await setup(t);
  const artist = await api('POST','/bots',{name:'美术'});
  const group = await api('POST','/rooms',{title:'制作组',botIds:[bot.id,artist.id]});
  const direct = await api('POST','/rooms',{title:'单聊',botIds:[bot.id]});
  const post = (room, text, clientId, botId) => api('POST','/rooms/' + room.id + '/messages',{text,clientId,botId});
  await post(group,'分别提出建议','g1');
  await post(group,'分别提出建议','g1');
  await post(group,'继续','g2',artist.id);
  await post(direct,'私聊内容','p1');
  await work.tick();
  assert.equal(threads.sends.length,3);
  assert.equal(new Set(threads.sends.map(s => s.id)).size,3);
  const complete = (send,text) => Object.assign(send.turn,{status:'completed',messages:[{role:'assistant',text}]});
  for (const send of threads.sends) complete(send,send.prompt.includes('你是美术') ? '美术的意见' : '编剧的意见');
  await work.tick();
  await work.tick();
  const summary = threads.sends.at(-1);
  for (const send of threads.sends.filter(send => send.prompt.includes('你是'))) {
    assert.equal(send.prompt.split('分别提出建议').length - 1, 1);
  }
  assert.match(summary.prompt,/美术的意见/);
  assert.match(summary.prompt,/编剧的意见/);
  assert.doesNotMatch(summary.prompt,/私聊内容/);
  complete(summary,'汇总完毕');
  await work.tick();
  const restored = new Workbench(options);
  await restored.tick();
  const last = threads.sends.at(-1);
  assert.match(last.prompt,/汇总完毕/);
  assert.match(last.prompt,/你是美术/);
  assert.equal(threads.sends.length,5);
  assert.equal(restored.snapshot().rooms[0].messages.length,2);
});

test('room follow-ups send recent peer replies and restore older context when a thread is replaced', async t => {
  const { api, bot, work, threads } = await setup(t);
  const peer = await api('POST', '/bots', { name: '美术' });
  const room = await api('POST', '/rooms', { title: '设计', botIds: [bot.id, peer.id] });
  const send = async (botId, text, result) => {
    await api('POST', '/rooms/' + room.id + '/messages', { botId, text, clientId: randomUUID() });
    await work.tick();
    const sent = threads.sends.at(-1);
    Object.assign(sent.turn, { status: 'completed', messages: [{ role: 'assistant', text: result }] });
    await work.tick();
    return sent;
  };
  await send(bot.id, '最早的要求', '最早的交付');
  await send(bot.id, '第二轮要求', '第二轮交付');
  const newcomer = await send(peer.id, '画一张图', '美术新稿');
  assert.match(newcomer.prompt, /最早的交付/);
  const next = await send(bot.id, '审阅新稿', '已审阅');
  assert.doesNotMatch(next.prompt, /最早的要求|最早的交付/);
  assert.match(next.prompt, /美术新稿/);
  threads.threads.get(next.id).archived = true;
  const rebound = await send(bot.id, '回顾项目', '已回顾');
  assert.notEqual(rebound.id, next.id);
  assert.match(rebound.prompt, /最早的交付/);
  assert.match(rebound.prompt, /美术新稿/);
});

test('room swarm discovery and dispatch use the same targeted Antigravity thread', async t => {
  const { options, bot } = await setup(t);
  const agy = new Threads();
  const workbenchOptions = { ...options, antigravity: agy };
  const work = new Workbench(workbenchOptions);
  const api = (path, data) => work.request('POST', '/api/workbench' + path, data);
  const coordinator = await api('/bots', { name: '协调员', engine: 'antigravity', instructions: '遵循组内分工。' });
  const room = await api('/rooms', { title: '协作', botIds: [bot.id, coordinator.id] });
  const path = '/rooms/' + room.id;
  const probed = [];
  agy.models = async id => { probed.push(id); return { availableCommands: ['swarm'] }; };
  assert.deepEqual(await api(path + '/commands', { botId: bot.id }), { availableCommands: [] });
  await assert.rejects(api(path + '/commands', { botId: 'outside' }), { status: 400 });
  await Promise.all([1, 2].map(() => api(path + '/commands', { botId: coordinator.id })));
  assert.equal(agy.threads.size, 1);
  assert.deepEqual(probed, [...agy.threads.keys(), ...agy.threads.keys()]);
  const message = { clientId: 'swarm1', text: '/swarm 检查两段脚本' };
  await assert.rejects(api(path + '/messages', message), { status: 400 });
  await assert.rejects(api(path + '/messages', { ...message, text: '/swarm', botId: coordinator.id }), { status: 400 });
  await api(path + '/messages', { ...message, botId: coordinator.id });
  await work.tick();
  assert.equal(agy.sends.length, 1);
  const [send] = agy.sends;
  assert.equal(send.id, probed[0]);
  assert.ok(send.prompt.startsWith(message.text + '\n'));
  assert.match(send.prompt, /群聊成员：编剧、协调员/);
  assert.equal(send.options.instructions, coordinator.instructions);
  send.turn.progress = '正在创建工作成员';
  send.turn.swarmWorkers = [{ name: 'script-review', status: 'added' }, { name: 'timing-review', status: 'adding' }];
  assert.equal(work.snapshot().runs[0].progress, send.turn.progress);
  assert.deepEqual(work.snapshot().runs[0].swarmWorkers, send.turn.swarmWorkers);
  await api('/runs/' + work.snapshot().runs[0].id + '/stop');
  assert.deepEqual(agy.stopped, [send.turn.id]);
  await work.tick();
  const [savedRun] = new Workbench(workbenchOptions).snapshot().runs;
  assert.equal(savedRun.status, 'interrupted');
  assert.deepEqual(savedRun.swarmWorkers, send.turn.swarmWorkers);
});

test('coordinated rooms assign work across engines, ask once, and finish before the next message after restart', async t => {
  const { options, bot: coordinator, threads } = await setup(t);
  const agy = new Threads();
  const workbenchOptions = { ...options, antigravity: agy };
  let work = new Workbench(workbenchOptions);
  const post = (path, data) => work.request('POST', '/api/workbench' + path, data);
  const artist = await post('/bots', { name: '美术', engine: 'antigravity' });
  const editor = await post('/bots', { name: '剪辑' });
  const room = await post('/rooms', { title: '制作组', botIds: [coordinator.id, artist.id, editor.id] });
  const path = '/rooms/' + room.id + '/messages';
  const goal = { clientId: 'goal', text: '准备新品开场片', coordination: true };
  const posted = await post(path, goal);
  assert.equal(posted.coordinatorId, coordinator.id);
  const follow = { clientId: 'follow', text: '给我两条配色建议', botId: artist.id };
  await post(path, follow);

  const runs = stage => work.snapshot().runs.filter(run => run.messageId === goal.clientId && run.roomStage === stage);
  const complete = (send, text) => Object.assign(send.turn, {
    status: 'completed', messages: [{ role: 'assistant', phase: 'final_answer', text }],
  });
  const tickUntilSends = async (codex, antigravity) => {
    for (let i = 0; i < 8 && (threads.sends.length < codex || agy.sends.length < antigravity); i++) await work.tick();
    assert.deepEqual([threads.sends.length, agy.sends.length], [codex, antigravity]);
  };

  await tickUntilSends(1, 0);
  const [planning] = runs('planning');
  assert.equal(planning.botId, coordinator.id);
  assert.equal(planning.status, 'running');
  assert.equal(threads.sends[0].prompt.split(goal.text).length - 1, 1);
  complete(threads.sends[0], JSON.stringify({ assignments: [
    { botId: artist.id, task: '选择开场主色' },
    { botId: editor.id, task: '设计三秒卡点' },
  ] }));

  await tickUntilSends(2, 1);
  assert.deepEqual(runs('work').map(run => [run.botId, run.engine, run.status]).sort(), [
    [artist.id, 'antigravity', 'running'], [editor.id, 'codex', 'running'],
  ].sort());
  assert.match(agy.sends[0].prompt, /选择开场主色/);
  assert.match(threads.sends[1].prompt, /设计三秒卡点/);
  agy.sends[0].turn.progress = '正在比对色板';
  assert.equal(runs('work').find(run => run.botId === artist.id).progress, '正在比对色板');
  complete(agy.sends[0], '美术建议选冷蓝主色');
  await work.tick();
  assert.equal(runs('work').find(run => run.botId === artist.id).result, '美术建议选冷蓝主色');
  assert.deepEqual([threads.sends.length, agy.sends.length], [2, 1]);
  complete(threads.sends[1], '剪辑建议三秒内用暖色闪切');

  await tickUntilSends(3, 1);
  assert.equal(runs('review')[0].botId, coordinator.id);
  assert.match(threads.sends[2].prompt, /美术建议选冷蓝主色/);
  assert.match(threads.sends[2].prompt, /剪辑建议三秒内用暖色闪切/);
  complete(threads.sends[2], JSON.stringify({ questions: [
    { botId: artist.id, task: '暖色闪切能否保留冷蓝主色？' },
  ] }));

  await tickUntilSends(3, 2);
  assert.deepEqual(runs('question').map(run => run.botId), [artist.id]);
  assert.match(agy.sends[1].prompt, /暖色闪切能否保留冷蓝主色/);
  work.close();
  work = new Workbench(workbenchOptions);
  assert.equal((await post(path, goal)).id, goal.clientId);
  await Promise.all([work.tick(), work.tick()]);
  assert.deepEqual([threads.sends.length, agy.sends.length], [3, 2]);
  complete(agy.sends[1], '保留冷蓝，暖色只用作一帧点缀');

  await tickUntilSends(4, 2);
  assert.equal(runs('summary')[0].botId, coordinator.id);
  assert.match(threads.sends[3].prompt, /保留冷蓝，暖色只用作一帧点缀/);
  complete(threads.sends[3], '最终方案：冷蓝主色配一帧暖色卡点。');
  await tickUntilSends(4, 3);
  assert.deepEqual(runs('summary').map(run => run.result), ['最终方案：冷蓝主色配一帧暖色卡点。']);
  assert.match(agy.sends[2].prompt, /给我两条配色建议/);
  assert.match(agy.sends[2].prompt, /最终方案：冷蓝主色配一帧暖色卡点。/);
  assert.deepEqual(work.snapshot().rooms[0].messages.map(message => message.id), [goal.clientId, follow.clientId]);
  assert.equal(runs('planning').length, 1);
  assert.equal(runs('question').length, 1);
});

test('coordinated rooms reject malformed plans and plans containing a Bot outside the room without dispatching work', async t => {
  const { api, bot, work, threads } = await setup(t);
  const member = await api('POST', '/bots', { name: '美术' });
  const outsider = await api('POST', '/bots', { name: '其他项目同事' });
  const room = await api('POST', '/rooms', { title: '制作组', botIds: [bot.id, member.id] });
  const path = '/rooms/' + room.id + '/messages';
  const plans = [
    '这段回复没有任务清单',
    JSON.stringify({ assignments: [
      { botId: member.id, task: '合法成员的任务' },
      { botId: outsider.id, task: '群外成员的任务' },
    ] }),
  ];
  for (const [index, text] of plans.entries()) {
    const clientId = 'bad-plan-' + index;
    await api('POST', path, { text: '拆分开场制作', clientId, coordination: true });
    await work.tick();
    assert.equal(threads.sends.length, index + 1);
    Object.assign(threads.sends[index].turn, {
      status: 'completed', messages: [{ role: 'assistant', phase: 'final_answer', text }],
    });
    for (let i = 0; i < 3; i++) await work.tick();
    const runs = work.snapshot().runs.filter(run => run.messageId === clientId);
    assert.deepEqual(runs.map(run => [run.roomStage, run.status]), [['planning', 'failed']]);
    assert.ok(runs[0].error);
    assert.equal(threads.sends.length, index + 1);
  }
});

test('a coordinator can publish the review as the final report without asking a question', async t => {
  const { api, bot, work, threads } = await setup(t);
  const member = await api('POST', '/bots', { name: '美术' });
  const room = await api('POST', '/rooms', { title: '制作组', botIds: [bot.id, member.id] });
  await api('POST', '/rooms/' + room.id + '/messages', {
    text: '确定开场主色', clientId: 'direct-review', coordination: true,
  });
  const responses = [
    JSON.stringify({ assignments: [{ botId: member.id, task: '从色板选主色' }] }),
    '建议冷蓝。',
    '制作组确定使用冷蓝。',
  ];
  for (const [index, text] of responses.entries()) {
    for (let i = 0; i < 4 && threads.sends.length <= index; i++) await work.tick();
    assert.equal(threads.sends.length, index + 1);
    Object.assign(threads.sends[index].turn, { status: 'completed', messages: [{ role: 'assistant', text }] });
  }
  for (let i = 0; i < 3; i++) await work.tick();
  const runs = work.snapshot().runs.filter(run => run.messageId === 'direct-review');
  assert.deepEqual(runs.map(run => run.roomStage).sort(), ['planning', 'review', 'work']);
  assert.equal(runs.find(run => run.roomStage === 'review').result, '制作组确定使用冷蓝。');
  assert.equal(threads.sends.length, 3);
});

test('room messages accept image attachments, store lightweight references, and forward images to Bot runs', async t => {
  const { api, bot, work, threads } = await setup(t);
  const room = await api('POST', '/rooms', { title: '看图讨论', botIds: [bot.id] });
  const png = 'data:image/png;base64,' + (await sharp({
    create: { width: 64, height: 48, channels: 3, background: '#2a4a73' },
  }).png().toBuffer()).toString('base64');

  await assert.rejects(api('POST', '/rooms/' + room.id + '/messages', { text: '', images: [], clientId: 'empty' }), { status: 400 });
  const saved = await api('POST', '/rooms/' + room.id + '/messages', { text: '', images: [png], clientId: 'img-only' });
  assert.equal(saved.images.length, 1);
  assert.match(saved.images[0].src, /^\/api\/images\/[a-f0-9]{64}\.png$/);

  await work.tick();
  assert.equal(threads.sends.length, 1);
  assert.equal(threads.sends[0].prompt, '');
  assert.equal(threads.sends[0].images.length, 1);
  assert.equal(threads.sends[0].images[0].src, saved.images[0].src);
  assert.match(threads.sends[0].images[0].url, /^data:image\/png;base64,/);
});

test('Bot avatars are normalized, survive ordinary edits and restart, and can be replaced or removed', async t => {
  const { api, bot, work, options } = await setup(t);
  const png = async background => 'data:image/png;base64,' + (await sharp({ create: {
    width: 440, height: 320, channels: 3, background,
  } }).png().toBuffer()).toString('base64');
  const avatar = await png('#0055cc');
  const added = await api('POST', '/bots', { name: 'Editor', engine: 'antigravity', avatar });
  assert.match(added.avatarUrl, /^\/api\/images\/[a-f0-9]{64}\.webp$/);
  const image = await options.imageStore.read(added.avatarUrl.split('/').at(-1));
  assert.equal(image.type, 'image/webp');
  const { width, height } = await sharp(image.bytes).metadata();
  assert.deepEqual([width, height], [256, 256]);

  assert.equal(bot.avatarUrl, undefined);
  const path = '/bots/' + bot.id;
  await api('PATCH', path, { avatar });
  assert.equal((await api('PATCH', path, { avatarBackground: 'tide' })).avatarUrl, added.avatarUrl);
  assert.equal((await api('PATCH', path, { avatarBackground: '#126abc' })).avatarUrl, added.avatarUrl);
  await assert.rejects(api('PATCH', path, { avatarBackground: 'invalid' }), { status: 400 });
  const { threadId } = await api('POST', '/bindings', { botId: bot.id });
  assert.equal(work.botForThread(threadId).avatarUrl, added.avatarUrl);
  assert.equal((await api('PATCH', path, { name: 'Writer' })).avatarUrl, added.avatarUrl);
  const badImage = 'data:image/png;base64,iVBORw0KGgo=';
  await assert.rejects(api('PATCH', path, { name: 'Invalid', avatar: badImage }), { status: 400 });
  const reopened = new Workbench(options);
  assert.equal(reopened.botForThread(threadId).name, 'Writer');
  assert.equal(reopened.botForThread(threadId).avatarBackground, '#126abc');
  assert.equal(reopened.botForThread(threadId).avatarUrl, added.avatarUrl);

  const preset = 'avatars/monster-96.png';
  const recruited = await api('POST', '/bots', { name: '方角犀', avatar: preset });
  assert.equal(recruited.avatarPreset, preset);
  assert.match(recruited.avatarUrl, /^\/api\/images\/[a-f0-9]{64}\.webp$/);
  const sameAppearance = await api('POST', '/bots', { name: '另一位方角犀', avatar: preset });
  assert.notEqual(sameAppearance.id, recruited.id);
  assert.equal(sameAppearance.avatarPreset, preset);
  assert.equal(sameAppearance.avatarUrl, recruited.avatarUrl);
  const restoredBots = new Workbench(options).snapshot().bots;
  for (const companion of [recruited, sameAppearance]) {
    assert.deepEqual(restoredBots.find(item => item.id === companion.id), companion);
  }
  assert.equal((await api('PATCH', '/bots/' + recruited.id, { avatar })).avatarPreset, null);

  const patched = await reopened.request('PATCH', '/api/workbench' + path, { avatar: await png('#cc5500') });
  assert.notEqual(patched.avatarUrl, added.avatarUrl);
  await reopened.request('PATCH', '/api/workbench' + path, { avatar: null });
  assert.equal(new Workbench(options).botForThread(threadId).avatarUrl, null);
});

test('Bot backgrounds accept custom colors, survive edits and restart, and can return to the default', async t => {
  const { api, bot, work, options } = await setup(t);
  assert.equal(bot.avatarBackground, undefined);
  const added = await api('POST', '/bots', { name: '自定义配色', avatarBackground: '#A1b2C3' });
  assert.equal(added.avatarBackground, '#a1b2c3');
  const path = '/bots/' + bot.id;
  await api('PATCH', path, { avatarBackground: '#123AbC' });
  const { threadId } = await api('POST', '/bindings', { botId: bot.id });
  assert.equal(work.botForThread(threadId).avatarBackground, '#123abc');
  assert.equal((await api('PATCH', path, { name: 'Writer' })).avatarBackground, '#123abc');
  assert.equal(work.snapshot().bots.find(item => item.id === bot.id).avatarBackground, '#123abc');

  const reopened = new Workbench(options);
  assert.equal(reopened.botForThread(threadId).avatarBackground, '#123abc');
  const reset = await reopened.request('PATCH', '/api/workbench' + path, { avatarBackground: null });
  assert.equal(reset.avatarBackground, null);
  assert.equal(new Workbench(options).botForThread(threadId).avatarBackground, null);
  assert.equal((await reopened.request('POST', '/api/workbench/bots', { name: '默认配色', avatarBackground: null })).avatarBackground, null);
});

test('invalid Bot background colors reject the entire create or edit without changing saved state', async t => {
  const { api, bot, work, options } = await setup(t);
  const path = '/bots/' + bot.id;
  await api('PATCH', path, { avatarBackground: '#112233' });
  const before = structuredClone(work.snapshot());
  const saved = await readFile(options.file, 'utf8');
  for (const avatarBackground of ['', '#abc', '112233', '#11223344', '#gg1122', '#112233\n', 'red', {}, [], 123, false]) {
    await assert.rejects(api('PATCH', path, { name: 'Must not change', avatarBackground }), { status: 400 });
    await assert.rejects(api('POST', '/bots', { name: 'Must not be created', avatarBackground }), { status: 400 });
    assert.deepEqual(work.snapshot(), before);
    assert.equal(await readFile(options.file, 'utf8'), saved);
  }
  assert.deepEqual(new Workbench(options).snapshot(), before);
});

test('tray alerts follow committed task results and distinct permission requests without leaking content', async t => {
  const { options, threads, bot } = await setup(t);
  const file = join(options.workspace, 'alerts.json');
  const work = new Workbench({ ...options, alerts: new RunAlerts(file) });
  const read = async () => JSON.parse(await readFile(file, 'utf8')).items;
  const task = await work.request('POST', '/api/workbench/tasks', {
    botId: bot.id, title: 'secret title', prompt: 'secret prompt',
  });
  await work.tick();
  const { turn } = threads.sends[0];
  turn.permission = { id: 'first', details: 'secret permission' };
  await work.tick();
  await work.tick();
  const items = await read();
  assert.equal(items.length, 1);
  assert.equal(items[0].id, task.runId);
  assert.equal(items[0].kind, 'waiting');
  assert.equal(items[0].sequence, 1);
  assert.doesNotMatch(JSON.stringify(items), /secret|first/);
  turn.permission.id = 'second';
  await work.tick();
  assert.deepEqual((await read()).map(item => item.sequence), [2]);
  delete turn.permission;
  await work.tick();
  assert.deepEqual(await read(), []);
  turn.status = 'completed';
  await work.tick();
  await work.tick();
  assert.deepEqual((await read()).map(item => item.kind), ['completed']);
  await work.request('POST', '/api/workbench/tasks/' + task.id + '/run');
  await work.tick();
  threads.sends[1].turn.status = 'failed';
  await work.tick();
  assert.deepEqual((await read()).map(item => item.kind), ['completed', 'failed']);
});

test('room notifications wait for the final review and never mask a failed member', async t => {
  const { options } = await setup(t);
  const file = join(options.workspace, 'alerts.json');
  const alerts = new RunAlerts(file);
  const member = { id: randomUUID(), roomId: 'r', messageId: 'm', status: 'completed' };
  const review = { ...member, id: randomUUID(), status: 'queued' };
  alerts.update(member, [member, review]);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  review.status = 'completed';
  alerts.update(review, [member, review]);
  const failed = { ...member, id: randomUUID(), messageId: 'next', status: 'failed' };
  const summary = { ...failed, id: randomUUID(), status: 'completed' };
  alerts.update(failed, [failed, summary]);
  alerts.update(summary, [failed, summary]);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')).items.map(item => item.id), [review.id, failed.id]);
});

test('Antigravity work resolves its own project, exposes permission waiting and reconciles through the same engine', async t => {
  const { options, threads, bot: codex } = await setup(t);
  const antigravity = new Threads();
  const project = { id: 'agy-project', name: '新剧', root: options.workspace, roots: [options.workspace] };
  const work = new Workbench({ ...options, antigravity, agyProjects: { get: id => id === project.id ? project : null } });
  const api = (method, path, data) => work.request(method, '/api/workbench' + path, data);
  const bot = await api('POST', '/bots', { name: '编剧', engine: 'antigravity', instructions: '输出中文。' });
  await assert.rejects(api('POST', '/bots', { name: '编剧', engine: 'antigravity', skills: ['codex'] }), { status: 400 });
  await assert.rejects(api('POST', '/bots', { name: '编剧', engine: 'antigravity', effort: 'high' }), { status: 400 });
  await assert.rejects(api('POST', '/bindings', { botId: bot.id, projectId: 'series' }), { status: 404 });
  await assert.rejects(api('POST', '/bindings', { botId: bot.id, projectId: project.id, cwd: join(options.workspace, 'elsewhere') }),
    { status: 400 });
  const binding = await api('POST', '/bindings', { botId: bot.id, projectId: project.id });
  assert.equal(binding.cwd, project.root);
  const task = await api('POST', '/tasks', { botId: bot.id, projectId: project.id, title: '开场', prompt: '写开场', schedule: { kind: 'now' } });
  await work.tick();
  const call = antigravity.sends[0];
  assert.equal(call.id, binding.threadId);
  assert.equal(call.options.instructions, '输出中文。');
  assert.equal(threads.sends.length, 0);
  assert.equal(work.botForThread(binding.threadId).engine, 'antigravity');
  await api('POST', '/tasks', { botId: codex.id, title: '旧引擎', prompt: '仍使用 Codex', schedule: { kind: 'now' } });
  await work.tick();
  assert.equal(threads.sends.length, 1);
  call.turn.permission = { id: 'one', details: 'desktop only' };
  assert.deepEqual(work.activity(), { running: 1, queued: 0, waiting: 1 });
  const waiting = work.snapshot().runs.find(run => run.id === task.runId);
  assert.equal(waiting.waitingForPermission, true);
  assert.equal(waiting.permission, undefined);
  await assert.rejects(api('PATCH', '/bots/' + bot.id, { engine: 'codex' }), { status: 409 });
  await api('POST', '/runs/' + task.runId + '/stop');
  assert.deepEqual(antigravity.stopped, [call.turn.id]);
  await work.tick();
  assert.deepEqual(work.activity(), { running: 1, queued: 0, waiting: 0 });
  assert.equal(work.snapshot().runs.find(run => run.id === task.runId).status, 'interrupted');
});

test('role, model and skills follow the Bot, each project root has a stable chat and each run links to its own output', async t => {
  const { api, bot, work, threads, task, options } = await setup(t);
  const project = { botId: bot.id, projectId: 'series' };
  const [first, again] = await Promise.all([
    api('POST', '/bindings', project), api('POST', '/bindings', { ...project, cwd: '/scripts' }),
  ]);
  assert.equal(first.threadId, again.threadId);
  const other = await api('POST', '/bindings', { ...project, cwd: '/assets' });
  assert.notEqual(first.threadId, other.threadId);
  await api('PATCH', '/bots/' + bot.id, { effort: 'high' });
  await api('PATCH', '/bots/' + bot.id, { instructions: '用分镜写作。' });
  assert.equal(work.botForThread(first.threadId).instructions, '用分镜写作。');
  const assigned = await task(undefined, project);
  await Promise.all([work.tick(), work.tick()]);
  assert.equal(threads.sends.length, 1);
  const call = threads.sends[0];
  assert.equal(call.id, first.threadId);
  assert.equal(call.model, bot.model);
  assert.equal(call.options.model, bot.model);
  assert.equal(call.options.defaultEffort, 'high');
  assert.equal(call.options.effort, undefined);
  assert.deepEqual(call.options.skills, bot.skills);
  assert.equal(call.options.instructions, '用分镜写作。');
  Object.assign(call.turn, { status: 'completed', messages: [
    { role: 'assistant', phase: 'commentary', text: '正在读取角色档案。' },
    { role: 'assistant', phase: 'final_answer', text: '场景三：雨夜' },
  ] });
  await work.tick();
  const completed = work.snapshot().runs[0];
  assert.equal(completed.taskId, assigned.id);
  assert.equal(completed.id, assigned.runId);
  assert.equal(completed.cwd, '/scripts');
  assert.equal(completed.result, '场景三：雨夜');
  assert.equal(completed.turnId, call.turn.id);
  assert.equal(completed.status, 'completed');
  work.close();
  const restored = new Workbench(options);
  assert.equal(restored.snapshot().runs[0].result, completed.result);
  assert.equal(restored.botForThread(first.threadId).effort, 'high');
  const changed = await restored.request('PATCH', '/api/workbench/bots/' + bot.id, { model: 'another-model' });
  assert.equal(changed.effort, '');
});

test('sync from a client without effort preserves it only while the model matches', async t => {
  const { work, api, bot } = await setup(t);
  await api('PATCH', '/bots/' + bot.id, { effort: 'high' });
  const [legacy] = work.exportSyncBots().bots;
  delete legacy.effort;
  const apply = updates => work.applySyncedBots([{ ...legacy, ...updates }], [], async () => ({}));
  await apply({ revision: 3, name: 'renamed' });
  assert.equal(work.snapshot().bots[0].effort, 'high');
  await apply({ revision: 4, model: 'different-model' });
  assert.equal(work.snapshot().bots[0].effort, '');
});

test('changing a schedule to immediate returns the exact new run without persisting a run pointer on the task', async t => {
  const { api, options, task } = await setup(t);
  const daily = await task({ kind: 'daily', time: '09:30' });
  assert.equal(daily.runId, undefined);
  const path = '/tasks/' + daily.id;
  const started = await api('PATCH', path, { schedule: { kind: 'now' } });
  assert.equal(started.id, daily.id);

  const laterEdit = await api('PATCH', path, { title: '修订稿', schedule: { kind: 'now' } });
  assert.equal(laterEdit.runId, undefined);
  const { runs, tasks } = new Workbench(options).snapshot();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].id, started.runId);
  assert.equal(runs[0].taskId, daily.id);
  assert.equal(runs[0].status, 'queued');
  assert.equal(tasks[0].runId, undefined);
});

test('a larger daily jitter cannot enqueue a second run in the same minute', async t => {
  const { options, bot, clock } = await setup(t);
  const jitter = [10_000, 40_000];
  const work = new Workbench({ ...options, dailyJitterMs: () => jitter.shift() });
  t.after(() => work.close());
  clock.value = new Date(2026, 11, 31, 9, 0).getTime();
  await work.request('POST', '/api/workbench/tasks', {
    botId: bot.id, title: 'Daily', prompt: 'Run', schedule: { kind: 'daily', time: '09:30' },
  });
  clock.value = new Date(2026, 11, 31, 9, 30, 10).getTime();
  await work.tick();
  clock.value += 30_000;
  await work.tick();
  assert.equal(work.snapshot().runs.length, 1);
  assert.equal(work.snapshot().tasks[0].nextAt, new Date(2027, 0, 1, 9, 30, 40).toISOString());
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

test('acknowledged work tolerates a lagging history page and recovers without sending twice', async t => {
  const { task, threads, work, options, clock } = await setup(t);
  await task();
  await work.tick();
  work.close();
  const restored = new Workbench(options);
  const { turn } = threads.sends[0];
  threads.run = () => null;
  const read = threads.read.bind(threads);
  threads.read = async () => ({ turns: [], cursor: null });
  await restored.tick();
  assert.equal(restored.snapshot().runs[0].status, 'running');
  Object.assign(turn, { status: 'completed', messages: [{ role: 'assistant', text: 'done' }] });
  threads.read = read;
  clock.value += 5000;
  await restored.tick();
  assert.equal(new Workbench(options).snapshot().runs[0].result, 'done');
  assert.equal(threads.sends.length, 1);
});

test('two complete history misses interrupt an acknowledged run, without resubmission', async t => {
  const { task, threads, work, clock } = await setup(t);
  await task();
  await work.tick();
  threads.run = () => null;
  threads.read = async () => ({ turns: [], cursor: null });
  await work.tick();
  await work.tick();
  assert.equal(work.snapshot().runs[0].status, 'running');
  clock.value += 5000;
  await work.tick();
  assert.equal(work.snapshot().runs[0].status, 'interrupted');
  assert.equal(threads.sends.length, 1);
});

test('a delayed binding cannot commit to a closed store after a restart', async t => {
  const { api, bot, work, threads, options } = await setup(t);
  const gate = Promise.withResolvers();
  threads.create = () => gate.promise;
  const pending = api('POST', '/bindings', { botId: bot.id });
  work.close();
  const next = new Workbench(options);
  await next.request('POST', '/api/workbench/bots', { name: 'New' });
  gate.resolve({ id: randomUUID(), cwd: options.workspace });
  await assert.rejects(pending, { status: 503 });
  const saved = new Workbench(options).snapshot();
  assert.equal(saved.bots.length, 2);
  assert.equal(saved.bindings.length, 0);
});

test('a late history error cannot overwrite a newer instance after shutdown', async t => {
  const { task, threads, work, options } = await setup(t);
  await task();
  await work.tick();
  const gate = Promise.withResolvers();
  threads.run = () => null;
  threads.read = () => gate.promise;
  const pending = work.tick();
  work.close();
  const next = new Workbench(options);
  await next.request('POST', '/api/workbench/bots', { name: 'New' });
  const saved = await readFile(options.file, 'utf8');
  gate.reject(new HttpError(404, 'missing'));
  await pending;
  assert.equal(await readFile(options.file, 'utf8'), saved);
});

test('failed recovery writes are reported and never publish an uncommitted result', async t => {
  const { task, threads, work, options, clock } = await setup(t);
  await task();
  await work.tick();
  threads.run = () => null;
  threads.sends[0].turn.status = 'completed';
  const saved = await readFile(options.file, 'utf8');
  const blocked = options.file + '.' + process.pid + '.tmp';
  await mkdir(blocked);
  await assert.rejects(work.tick(), error => ['EISDIR', 'EPERM', 'ERR_FS_EISDIR'].includes(error.code));
  assert.equal(work.snapshot().runs[0].status, 'running');
  assert.equal(await readFile(options.file, 'utf8'), saved);
  await rmdir(blocked);
  clock.value += 5000;
  await work.tick();
  assert.equal(new Workbench(options).snapshot().runs[0].status, 'completed');
  assert.equal(threads.sends.length, 1);
});

test('a missing room attachment after restart never degrades to a partial prompt', async t => {
  const { api, bot, options, threads, work } = await setup(t);
  const room = await api('POST', '/rooms', { title: 'Review', botIds: [bot.id] });
  options.imageStore.store = () => ({ src: '/api/images/missing.png' });
  await api('POST', '/rooms/' + room.id + '/messages', { clientId: 'lost', text: 'Review', images: ['image'] });
  work.close();
  const restored = new Workbench(options);
  await restored.tick();
  assert.equal(threads.sends.length, 0);
  assert.equal(restored.snapshot().runs[0].status, 'failed');
  assert.match(restored.snapshot().runs[0].error, /附件/);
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
  const { api, work, bot, task, threads, options } = await setup(t);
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

  assert.equal(work.botForThread(replacement.threadId).id, bot.id);
  assert.equal(new Workbench(options).botForThread(original.threadId).id, bot.id);
  const olderState = JSON.parse(await readFile(options.file, 'utf8'));
  delete olderState.bindings[0].previousThreadIds;
  await writeFile(options.file, JSON.stringify(olderState));
  assert.equal(new Workbench(options).botForThread(original.threadId).id, bot.id);
});

test('an older project chat with no recorded run keeps the latest Bot settings while the Bot exists', async t => {
  const { api, work, bot, threads, options } = await setup(t);
  const original = await api('POST', '/bindings', { botId: bot.id });
  threads.threads.get(original.threadId).archived = true;
  const replacement = await api('POST', '/bindings', { botId: bot.id });
  threads.threads.get(replacement.threadId).archived = true;
  const active = await api('POST', '/bindings', { botId: bot.id });
  assert.deepEqual(active.previousThreadIds, [original.threadId, replacement.threadId]);
  const patch = { model: 'updated-model', skills: ['rewrite'], instructions: '从第三幕开始改稿。' };
  const updated = await api('PATCH', '/bots/' + bot.id, patch);
  assert.deepEqual(updated, { ...bot, ...patch, revision: 2 });
  assert.deepEqual(new Workbench(options).botForThread(original.threadId), updated);
  assert.equal(work.botForThread(randomUUID()), null);
  await api('DELETE', '/bots/' + bot.id);
  assert.equal(work.botForThread(original.threadId), null);
  assert.equal(work.botForThread(active.threadId), null);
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

for (const action of ['stop', 'close']) {
  test(`${action} during attachment loading prevents engine submission`, async t => {
    const { api, bot, work, threads, options } = await setup(t);
    const room = await api('POST', '/rooms', { title: 'Review', botIds: [bot.id] });
    const start = Promise.withResolvers();
    const gate = Promise.withResolvers();
    options.imageStore.store = () => ({ src: '/api/images/test.png' });
    options.imageStore.read = async () => {
      start.resolve();
      return gate.promise;
    };
    await api('POST', '/rooms/' + room.id + '/messages', { clientId: 'slow', images: ['image'] });
    const tick = work.tick();
    await start.promise;
    if (action === 'close') work.close();
    else await api('POST', '/runs/' + work.snapshot().runs[0].id + '/stop');
    gate.resolve({ type: 'image/png', bytes: Buffer.from('image') });
    await tick;
    assert.equal(threads.sends.length, 0);
    assert.equal(work.snapshot().runs[0].status, action === 'close' ? 'queued' : 'interrupted');
  });
}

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

test('Bots can switch engines bidirectionally, preserve Codex config, carry over bindings/tasks/rooms, and take over failed runs', async t => {
  const { api, bot, work, threads, options } = await setup(t);
  const antigravity = new Threads();
  const agyProject = { id: 'agy-project', name: '新剧', root: '/scripts', roots: ['/scripts'] };
  const workWithAgy = new Workbench({
    ...options,
    antigravity,
    agyProjects: { get: id => id === agyProject.id ? agyProject : null, list: () => [agyProject] },
  });
  const callApi = (method, path, data) => workWithAgy.request(method, '/api/workbench' + path, data);

  const writer = await callApi('POST', '/bots', {
    name: '全能编剧',
    engine: 'codex',
    model: 'studio-model',
    effort: 'high',
    skills: ['storyboard'],
    instructions: '保持人物连贯。',
  });

  // Bind Codex project and create a 1-on-1 room with completed history + a failed quota run
  const codexBinding = await callApi('POST', '/bindings', { botId: writer.id, projectId: 'series', cwd: '/scripts' });
  const scheduled = await callApi('POST', '/tasks', {
    botId: writer.id, projectId: 'series', cwd: '/scripts',
    title: '每日大纲', prompt: '输出当日大纲', schedule: { kind: 'daily', time: '09:00' },
  });
  const room = await callApi('POST', '/rooms', { title: '单聊接管', botIds: [writer.id] });
  await callApi('POST', '/rooms/' + room.id + '/messages', { clientId: 'm1', text: '先定下主角性格' });
  await workWithAgy.tick();
  Object.assign(threads.sends.at(-1).turn, {
    status: 'completed', messages: [{ role: 'assistant', phase: 'final_answer', text: '主角性格沉稳果断。' }],
  });
  await workWithAgy.tick();

  // Turn 2 fails on Codex (e.g. quota exhausted)
  await callApi('POST', '/rooms/' + room.id + '/messages', { clientId: 'm2', text: '/swarm 继续写第一幕冲突' });
  await workWithAgy.tick();
  const failedRun = workWithAgy.snapshot().runs.find(r => r.messageId === 'm2');
  Object.assign(threads.sends.at(-1).turn, { status: 'failed', error: 'Codex quota exceeded' });
  await workWithAgy.tick();
  assert.equal(workWithAgy.snapshot().runs.find(r => r.id === failedRun.id).status, 'failed');

  // Cannot handover while a run is queued/running; once failed, handover to Antigravity works
  const takeover = await callApi('POST', '/runs/' + failedRun.id + '/handover', { engine: 'antigravity' });
  assert.equal(takeover.engine, 'antigravity');
  assert.equal(takeover.handoverFrom, failedRun.id);
  assert.equal(takeover.status, 'queued');

  const afterToAgy = workWithAgy.snapshot();
  const agyBot = afterToAgy.bots.find(b => b.id === writer.id);
  assert.equal(agyBot.engine, 'antigravity');
  assert.equal(agyBot.model, '');
  assert.equal(agyBot.effort, '');
  assert.deepEqual(agyBot.skills, []);
  assert.deepEqual(agyBot.codexConfig, { model: 'studio-model', effort: 'high', skills: ['storyboard'] });

  const migratedTask = afterToAgy.tasks.find(t => t.id === scheduled.id);
  assert.equal(migratedTask.engine, 'antigravity');
  assert.equal(migratedTask.projectId, null);
  assert.equal(migratedTask.cwd, '/scripts');

  await workWithAgy.tick();
  assert.equal(antigravity.sends.length, 1);
  assert.match(antigravity.sends[0].prompt, /先定下主角性格/);
  assert.match(antigravity.sends[0].prompt, /主角性格沉稳果断/);
  assert.match(antigravity.sends[0].prompt, /继续写第一幕冲突/);
  Object.assign(antigravity.sends[0].turn, {
    status: 'completed', messages: [{ role: 'assistant', phase: 'final_answer', text: 'Antigravity 已接管完成第一幕。' }],
  });
  await workWithAgy.tick();

  // Subsequent turn on the same Antigravity thread does NOT duplicate prior handover transcript
  await callApi('POST', '/rooms/' + room.id + '/messages', { clientId: 'm3', text: '微调结尾台词' });
  await workWithAgy.tick();
  assert.equal(antigravity.sends[1].prompt, '微调结尾台词');
  Object.assign(antigravity.sends[1].turn, {
    status: 'completed', messages: [{ role: 'assistant', phase: 'final_answer', text: '台词已微调。' }],
  });
  await workWithAgy.tick();

  // Re-opening project binding matches Antigravity project by cwd and keeps old Codex thread linked
  const agyBinding = await callApi('POST', '/bindings', { botId: writer.id, projectId: null, cwd: '/scripts' });
  assert.notEqual(agyBinding.threadId, codexBinding.threadId);
  assert.equal(workWithAgy.botForThread(codexBinding.threadId).id, writer.id);
  assert.equal(workWithAgy.botForThread(agyBinding.threadId).id, writer.id);

  // Switch back to Codex: restores stashed model/effort/skills and original Codex projectId
  const backToCodex = await callApi('PATCH', '/bots/' + writer.id, { engine: 'codex' });
  assert.equal(backToCodex.engine, 'codex');
  assert.equal(backToCodex.model, 'studio-model');
  assert.equal(backToCodex.effort, 'high');
  assert.deepEqual(backToCodex.skills, ['storyboard']);
  assert.equal(Object.hasOwn(backToCodex, 'codexConfig'), false);
  const restoredTask = workWithAgy.snapshot().tasks.find(t => t.id === scheduled.id);
  assert.equal(restoredTask.engine, 'codex');
  assert.equal(restoredTask.projectId, 'series');

  // Switch back and hand over a failed Antigravity /swarm room run to Codex (strips /swarm prefix)
  await callApi('PATCH', '/bots/' + writer.id, { engine: 'antigravity' });
  await callApi('POST', '/rooms/' + room.id + '/messages', { clientId: 'm4', text: '/swarm 检查全集节奏' });
  await workWithAgy.tick();
  const swarmRun = workWithAgy.snapshot().runs.find(r => r.messageId === 'm4');
  Object.assign(antigravity.sends.at(-1).turn, { status: 'failed', error: 'Antigravity quota exceeded' });
  await workWithAgy.tick();
  const codexTakeover = await callApi('POST', '/runs/' + swarmRun.id + '/handover');
  assert.equal(codexTakeover.engine, 'codex');
  assert.equal(codexTakeover.prompt, '检查全集节奏');
  assert.equal(codexTakeover.roomStage, undefined);
  await workWithAgy.tick();
  assert.match(threads.sends.at(-1).prompt, /Antigravity 已接管完成第一幕/);
  assert.match(threads.sends.at(-1).prompt, /检查全集节奏/);
  assert.equal(bot.engine, 'codex');
});
