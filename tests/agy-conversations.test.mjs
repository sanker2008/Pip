import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextEvent } from 'node:timers/promises';
import { test } from 'node:test';
import { AgyAcp } from '../lib/agy-acp.mjs';
import { AgyConversations } from '../lib/agy-conversations.mjs';

const modelOptions = (currentValue = 'default-model') => [{ id: 'model', type: 'select', category: 'model',
  currentValue, options: [{ group: 'available', name: '可选模型', options: [
    { value: 'default-model', name: '默认模型' }, { value: 'new-model', name: '新模型' },
  ] }] }];

class Agent extends EventEmitter {
  calls = [];
  capabilities = { loadSession: true, promptCapabilities: { image: true },
    sessionCapabilities: { resume: {}, additionalDirectories: {} } };
  sessionId = 'upstream-id';
  pending;
  respondsToModel = true;

  async connect() { return this.capabilities; }

  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'session/new') return { sessionId: this.sessionId, configOptions: modelOptions() };
    if (method === 'session/set_config_option') return this.respondsToModel ? { configOptions: modelOptions(params.value) } : {};
    if (method === 'session/resume' || method === 'session/load') return { configOptions: modelOptions() };
    if (method === 'session/prompt') {
      this.pending = Promise.withResolvers();
      return this.pending.promise;
    }
    throw Error('Unexpected method ' + method);
  }

  notify(method, params) { this.calls.push({ method, params }); }

  update(update) { this.emit('update', { sessionId: this.sessionId, update }); }

  close() {
    this.pending?.reject(Object.assign(new Error('disconnected'), { code: 'agy_disconnected' }));
    this.emit('disconnect');
  }
}

async function setup(t) {
  const workspace = await mkdtemp(join(tmpdir(), 'pip-agy-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const extra = join(workspace, 'assets');
  await mkdir(extra);
  const options = { workspace, file: join(workspace, 'agy.json'),
    rootsForProject: async id => id === 'series' ? [workspace, extra] : [],
    imageStore: { preview: () => '/api/images/preview' } };
  const client = new Agent();
  const engine = new AgyConversations({ ...options, client });
  return { engine, client, options, extra };
}

test('Pip starts a multi-root ACP session, confirms a model, streams chunks, and persists the exact turn', async t => {
  const { engine, client, options, extra } = await setup(t);
  const thread = await engine.create(extra, 'series');
  assert.match(thread.id, /^agy-[\da-f-]{36}$/);
  assert.equal(thread.engine, 'antigravity');
  assert.equal(thread.supportsImages, true);
  assert.equal(thread.cwd, extra);
  assert.deepEqual(client.calls[0], { method: 'session/new',
    params: { cwd: extra, mcpServers: [], additionalDirectories: [options.workspace] } });
  const catalog = await engine.models(thread.id);
  assert.deepEqual(catalog.models.map(model => model.id), ['default-model', 'new-model']);
  assert.equal(catalog.supportsImages, true);
  const { run, modelApplied } = await engine.send(thread.id, '修订第六场',
    [{ src: '/api/images/reference', url: 'data:image/png;base64,YQ==' }], 'new-model',
    { newTurnOnly: true, clientUserMessageId: 'workbench-run-id', instructions: '按工作目录中的角色设定。' });
  assert.equal(modelApplied, true);
  assert.equal(run.status, 'inProgress');
  assert.equal(run.messages[0].clientId, 'workbench-run-id');
  assert.deepEqual(client.calls[1], { method: 'session/set_config_option',
    params: { sessionId: client.sessionId, configId: 'model', value: 'new-model' } });
  assert.deepEqual(client.calls[2], { method: 'session/prompt', params: { sessionId: client.sessionId, prompt: [
    { type: 'text', text: 'Pip Bot 工作说明：\n按工作目录中的角色设定。' }, { type: 'text', text: '修订第六场' },
    { type: 'image', mimeType: 'image/png', data: 'YQ==' },
  ] } });
  await assert.rejects(engine.send(thread.id, 'another', []), { code: 'thread_busy' });
  for (const content of [{ type: 'text', text: '已修改。' }, { type: 'text', text: '[稿](draft.md)' },
    { type: 'image', mimeType: 'image/png', data: 'YQ==' }]) {
    client.update({ sessionUpdate: 'agent_message_chunk', content });
  }
  assert.equal(engine.run(thread.id).messages[1].text, '已修改。[稿](draft.md)');
  assert.deepEqual(engine.run(thread.id).messages[1].images, ['/api/images/preview']);
  const changed = once(engine, 'changed');
  client.pending.resolve({ stopReason: 'end_turn' });
  assert.deepEqual(await changed, [thread.id]);
  assert.equal(engine.run(thread.id).status, 'completed');
  const reopened = new AgyConversations({ ...options, client: new Agent() });
  const history = await reopened.read(thread.id);
  assert.equal(history.thread.model, 'new-model');
  assert.equal(history.thread.supportsImages, null);
  assert.equal(history.turns[0].id, run.turnId);
  assert.equal(history.turns[0].messages[0].text, '修订第六场');
  assert.equal(history.run.messages[0].clientId, 'workbench-run-id');
  assert.equal((await reopened.list()).threads[0].id, thread.id);
});

test('unknown work after restart is interrupted and never submitted twice, and new work resumes the same ACP session', async t => {
  const { engine, client, options } = await setup(t);
  const thread = await engine.create();
  const { run } = await engine.send(thread.id, '第一轮', [], undefined, { clientUserMessageId: 'scheduled-1' });
  const otherClient = new Agent();
  const reopened = new AgyConversations({ ...options, client: otherClient });
  assert.equal(reopened.run(thread.id).status, 'interrupted');
  assert.match(reopened.run(thread.id).error, /后台已重启/);
  const persistedStatus = async () => JSON.parse(await readFile(options.file, 'utf8')).threads[0].turns[0].status;
  assert.equal(await persistedStatus(), 'inProgress');
  reopened.start();
  assert.equal(await persistedStatus(), 'interrupted');
  const duplicate = await reopened.send(thread.id, '第一轮', [], undefined, { clientUserMessageId: 'scheduled-1' });
  assert.equal(duplicate.run.turnId, run.turnId);
  assert.equal(otherClient.calls.length, 0);
  const { run: second } = await reopened.send(thread.id, '第二轮');
  assert.deepEqual(otherClient.calls[0], { method: 'session/resume', params: {
    sessionId: client.sessionId, cwd: options.workspace, mcpServers: [],
  } });
  await assert.rejects(reopened.interrupt(thread.id, run.turnId), { status: 409 });
  await reopened.interrupt(thread.id, second.turnId);
  assert.deepEqual(otherClient.calls[2], { method: 'session/cancel', params: { sessionId: client.sessionId } });
  otherClient.pending.resolve({ stopReason: 'cancelled' });
  await nextEvent();
  assert.equal(reopened.run(thread.id).status, 'interrupted');
  assert.equal((await reopened.read(thread.id)).turns.length, 2);
  assert.equal(otherClient.calls.filter(call => call.method === 'session/prompt').length, 1);
});

test('Pip refuses unsupported ACP capabilities and reports unsuccessful model and prompt outcomes', async t => {
  const { engine, client, options, extra } = await setup(t);
  client.capabilities = { loadSession: true };
  await assert.rejects(engine.create(extra, 'series'), { status: 409 });
  assert.equal(client.calls.length, 0);
  const thread = await engine.create();
  assert.equal(thread.supportsImages, false);
  await assert.rejects(engine.send(thread.id, '输入', [{ url: 'data:image/png;base64,YQ==' }]), { status: 400 });
  await assert.rejects(engine.send(thread.id, '输入', [], 'unknown-model'), { status: 400 });
  await assert.rejects(engine.send(thread.id, '输入', [], undefined, { skills: ['codex-skill'] }), { status: 400 });
  client.respondsToModel = false;
  await assert.rejects(engine.send(thread.id, '输入', [], 'new-model'), { status: 502 });
  assert.equal(engine.run(thread.id), null);
  const restoredClient = new Agent();
  restoredClient.capabilities = { loadSession: true };
  const restored = new AgyConversations({ ...options, client: restoredClient });
  await restored.send(thread.id, '继续');
  assert.equal(restoredClient.calls[0].method, 'session/load');
  restoredClient.pending.resolve({ stopReason: 'max_tokens' });
  await nextEvent();
  assert.equal(restored.run(thread.id).status, 'failed');
  assert.match(restored.run(thread.id).error, /输出上限/);
});

test('permission requests expose only one-time choices, validate replies, and clear on stop', async t => {
  const { engine, client } = await setup(t);
  const thread = await engine.create();
  const { run } = await engine.send(thread.id, '检查素材');
  const answers = [];
  const reply = answer => { answers.push(answer); return true; };
  const request = (options, toolCall = { title: '读取素材', rawInput: { command: 'Get-ChildItem' },
    locations: [{ path: '素材目录' }] }) => client.emit('permission', { sessionId: client.sessionId, toolCall, options }, reply);
  request([{ optionId: 'once', name: '允许一次', kind: 'allow_once' }, { optionId: 'always', name: '始终允许', kind: 'allow_always' }]);
  const permission = engine.run(thread.id).permission;
  assert.equal(permission.title, '读取素材');
  assert.equal(permission.details, 'Get-ChildItem\n素材目录');
  assert.deepEqual(permission.options, [{ id: 'once', label: '允许一次', kind: 'allow_once' }]);
  assert.throws(() => engine.respondPermission(thread.id, permission.id, 'always'), { status: 400 });
  engine.respondPermission(thread.id, permission.id, 'once');
  assert.deepEqual(answers, [{ outcome: 'selected', optionId: 'once' }]);
  assert.equal(engine.run(thread.id).permission, undefined);
  assert.throws(() => engine.respondPermission(thread.id, permission.id, 'once'), { status: 409 });

  request([{ optionId: 'oversize', kind: 'allow_once' }], { rawInput: { command: 'x'.repeat(15_000) } });
  request([{ optionId: 'always', kind: 'allow_always' }]);
  assert.match(engine.run(thread.id).notice, /已取消/);
  request([{ optionId: 'no', name: '拒绝一次', kind: 'reject_once' }]);
  assert.equal(engine.run(thread.id).permission.options[0].id, 'no');
  await engine.interrupt(thread.id, run.turnId);
  assert.equal(engine.run(thread.id).permission, undefined);
  request([{ optionId: 'late', kind: 'allow_once' }]);
  assert.deepEqual(answers.slice(1), Array.from({ length: 4 }, () => ({ outcome: 'cancelled' })));
  client.pending.resolve({ stopReason: 'cancelled' });
  await nextEvent();
});

test('discovery matches projects and preserves legacy IDs alongside external CLI sessions', async t => {
  const { options, extra } = await setup(t);
  const client = new Agent();
  const first = 'aaaaaaaa-1234-1234-1234-123456789abc';
  const second = 'bbbbbbbb-1234-1234-1234-123456789abc';
  const legacy = 'agy-cccccccc-1234-1234-1234-123456789abc';
  await writeFile(options.file, JSON.stringify({ version: 1, threads: [
    { id: legacy, sessionId: first.toUpperCase(), cwd: extra, title: 'old', updatedAt: 1, turns: [], additionalDirectories: [] },
  ] }));
  const cwd = process.platform === 'win32' ? '/' + extra[0].toLowerCase() + extra.slice(1).replaceAll('\\', '/') : extra;
  client.capabilities.sessionCapabilities.list = {};
  let calls = 0;
  client.call = async method => {
    assert.equal(method, 'session/list');
    calls++;
    return { sessions: [{ sessionId: first, title: 'updated', updatedAt: 2 },
      { sessionId: second, title: ' external ', cwd, updatedAt: '2026-01-01T00:00:00Z' }, { sessionId: 'invalid' }] };
  };
  const engine = new AgyConversations({ ...options, client, listProjects: () => [{ id: 'series', roots: [extra] }] });
  await assert.rejects(engine.listPage({ cursor: 'bad' }), { status: 400 });
  assert.equal(calls, 0);
  const [list, page] = await Promise.all([engine.list(), engine.listPage()]);
  assert.deepEqual(list.threads, page.threads);
  assert.deepEqual(list.threads.map(t => [t.id, t.title, t.projectId, t.cwd]), [
    ['agy-' + second, 'external', 'series', extra], [legacy, 'updated', 'series', extra],
  ]);
  assert.equal(list.threads[0].updatedAt, Date.UTC(2026, 0, 1) / 1000);
  assert.ok(JSON.parse(await readFile(options.file)).threads.every(entry => entry.needsHydration));
  await engine.list();
  assert.equal(calls, 1);
});

test('history replay merges known message identities, skips bot instructions and persists external turns', async t => {
  const { engine, client, options } = await setup(t);
  client.sessionId = 'aaaaaaaa-1234-1234-1234-123456789abc';
  const { id } = await engine.create();
  assert.equal(id, 'agy-' + client.sessionId);
  await engine.send(id, 'first', [], undefined, { clientUserMessageId: 'job' });
  client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old' } });
  client.pending.resolve({ stopReason: 'end_turn' });
  await nextEvent();
  const original = (await engine.read(id)).turns[0];
  client.capabilities.sessionCapabilities.list = {};
  let loads = 0;
  client.call = async method => {
    if (method === 'session/list') return { sessions: [{ sessionId: client.sessionId, updatedAt: Date.now() / 1000 + 10 }] };
    assert.equal(method, 'session/load');
    loads++;
    const chunk = (role, text) => client.update({ sessionUpdate: role + '_message_chunk', content: { type: 'text', text } });
    chunk('user', 'Pip Bot 工作说明：\ninternal');
    chunk('user', 'first');
    client.update({ sessionUpdate: 'agent_thought_chunk' });
    chunk('agent', 'complete');
    chunk('user', 'second');
    client.update({ sessionUpdate: 'tool_call' });
    chunk('user', 'Pip Bot 工作说明：\nfallback');
    chunk('agent', 'done');
  };
  await engine.list();
  const [{ turns }, page] = await Promise.all([engine.read(id), engine.read(id, '2', true)]);
  assert.equal(page.turns[0].messages[0].text, 'second');
  assert.deepEqual(turns.map(turn => turn.messages.map(msg => msg.text)), [
    ['first', 'complete'], ['second'], ['Pip Bot 工作说明：\nfallback', 'done'],
  ]);
  assert.equal(turns[0].id, original.id);
  assert.deepEqual(turns[0].messages.map(({ id, timestamp, clientId }) => [id, timestamp, clientId]),
    original.messages.map(({ id, timestamp, clientId }) => [id, timestamp, clientId]));
  assert.deepEqual((await engine.read(id)).turns, turns);
  assert.deepEqual((await new AgyConversations({ ...options, client }).read(id)).turns, turns);
  assert.equal(loads, 1);
});

test('external history retries a failed load and serves cached turns during a later outage', async t => {
  const { engine, client } = await setup(t);
  client.sessionId = 'dddddddd-1234-1234-1234-123456789abc';
  client.capabilities = { session_capabilities: { list: {}, resume: {} } };
  let time = 1;
  let offline = false;
  client.call = async method => {
    if (method === 'session/list') return { sessions: [{ sessionId: client.sessionId, updatedAt: time }] };
    assert.equal(method, 'session/load');
    if (offline) throw Error('offline');
    client.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'external' } });
    client.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply' } });
  };
  const { threads: [{ id }] } = await engine.list();
  await assert.rejects(engine.read(id), { status: 409 });
  client.capabilities.load_session = true;
  const { turns } = await engine.read(id);
  assert.deepEqual(turns[0].messages.map(message => message.text), ['external', 'reply']);
  time++;
  client.emit('disconnect');
  await engine.list();
  offline = true;
  assert.deepEqual((await engine.read(id)).turns, turns);
});

test('offline discovery returns persisted threads for both listing APIs', async t => {
  const { engine, options } = await setup(t);
  const thread = await engine.create();
  for (const failure of ['connect', 'call']) {
    const client = new Agent();
    client.capabilities.sessionCapabilities.list = {};
    client[failure] = async () => { throw Error('offline'); };
    const reopened = new AgyConversations({ ...options, client });
    assert.equal((await reopened.list()).threads[0].id, thread.id);
    assert.equal((await reopened.listPage()).threads[0].id, thread.id);
  }
});

test('the ACP transport cancels unhandled permissions and sends an explicit selection only once', { timeout: 5000 }, async t => {
  const workspace = await mkdtemp(join(tmpdir(), 'pip-acp-transport-'));
  const client = new AgyAcp(workspace);
  const executable = process.env.PIP_AGY_EXECUTABLE;
  process.env.PIP_AGY_EXECUTABLE = process.execPath;
  t.after(async () => {
    client.close();
    if (executable === undefined) delete process.env.PIP_AGY_EXECUTABLE;
    else process.env.PIP_AGY_EXECUTABLE = executable;
    await rm(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  await writeFile(join(workspace, 'acp'), `
    const readline = require('node:readline');
    const write = message => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
    let turn;
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const { method, id, result } = JSON.parse(line);
      if (method === 'initialize') write({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
      if (method === 'session/prompt') {
        turn = id;
        write({ method: 'session/request_permission', id: 'permission', params: { sessionId: 'session' } });
      }
      if (id === 'permission') write({ id: turn, result });
    });
  `);
  assert.deepEqual(await client.call('session/prompt', { sessionId: 'session', prompt: [] }),
    { outcome: { outcome: 'cancelled' } });
  client.on('permission', (params, reply) => {
    assert.equal(params.sessionId, 'session');
    assert.equal(reply({ outcome: 'selected', optionId: 'no' }), true);
    assert.equal(reply({ outcome: 'selected', optionId: 'once' }), false);
  });
  assert.deepEqual(await client.call('session/prompt', { sessionId: 'session', prompt: [] }),
    { outcome: { outcome: 'selected', optionId: 'no' } });
});
