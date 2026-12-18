import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer } from 'node:net';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import sharp from 'sharp';
import { BotMemory } from '../lib/bot-memory.mjs';
import { BotSync, decryptVaultPayload, encryptVaultPayload, generateSyncKey, parseSyncKey } from '../lib/bot-sync.mjs';
import { HttpError } from '../lib/conversations.mjs';
import { ImageStore } from '../lib/images.mjs';
import { Workbench } from '../lib/workbench.mjs';

class FakeThreads {
  threads = new Map();
  async projects() { return [{ id: 'proj-local', roots: ['/local-project'] }]; }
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
  async send(id, prompt) {
    const turn = { id: randomUUID(), status: 'inProgress', messages: [{ role: 'user', text: prompt }] };
    this.threads.get(id).turns.push(turn);
    return { run: { ...turn, turnId: turn.id } };
  }
  run(id) {
    const turn = this.threads.get(id)?.turns.at(-1);
    return turn ? { ...turn, turnId: turn.id } : null;
  }
  async interrupt() {}
  async follow() {}
}

async function freePort() {
  const reservation = createNetServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  return port;
}

async function waitFor(check, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const value = await check();
      if (value) return value;
    } catch {}
    await delay(50);
  }
  throw new Error('Timed out waiting for condition');
}

async function startTestRelay(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pip-sync-relay-'));
  const port = await freePort();
  const origin = 'http://127.0.0.1:' + port;
  const syncDir = join(dir, 'sync');
  const relay = fork(new URL('../relay/server.mjs', import.meta.url), [], {
    env: {
      ...process.env,
      PORT: String(port),
      PIP_RELAY_ORIGIN: origin,
      PIP_RELAY_COOKIE_KEY: randomBytes(32).toString('hex'),
      PIP_RELAY_DATA_DIR: syncDir,
    },
    stdio: 'ignore',
  });
  t.after(async () => {
    relay.kill();
    await once(relay, 'exit').catch(() => {});
    await rm(dir, { recursive: true, force: true });
  });
  await waitFor(async () => (await fetch(origin + '/link/' + '0'.repeat(32) + '/pair')).ok);
  return { origin, syncDir };
}

async function makeMachine(t, name, relayOrigin) {
  const dir = await mkdtemp(join(tmpdir(), 'pip-sync-' + name + '-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let clock = new Date('2026-12-06T12:00:00.000Z').getTime();
  const now = () => { clock += 1000; return clock; };
  const threads = new FakeThreads();
  const imageStore = new ImageStore(join(dir, 'images'));
  let sync;
  const memory = new BotMemory({ file: join(dir, 'memory.json'), now, onChange: () => sync?.schedulePush() });
  const workbench = new Workbench({
    file: join(dir, 'workbench.json'),
    conversations: threads,
    imageStore,
    workspace: dir,
    memory,
    now,
    onBotChange: () => sync?.schedulePush(),
  });
  sync = new BotSync({
    file: join(dir, 'bot-sync.json'),
    workbench,
    memory,
    imageStore,
    getRelayOrigin: () => relayOrigin,
    now,
    pollIntervalMs: 60_000,
    debounceMs: 60_000,
  });
  t.after(() => sync.close());
  const api = (method, path, data) => workbench.request(method, '/api/workbench' + path, data);
  return { dir, threads, imageStore, memory, workbench, sync, api };
}

test('sync key derivation and AES-256-GCM payload encryption validate integrity', () => {
  const key = generateSyncKey();
  const derived = parseSyncKey(key);
  assert.match(key, /^pip-sync-v1-[A-Za-z0-9_-]{43}$/);
  assert.match(derived.vaultId, /^[a-f0-9]{64}$/);
  assert.match(derived.authToken, /^[a-f0-9]{64}$/);
  assert.notEqual(derived.vaultId, derived.authToken);
  assert.equal(derived.encKey.length, 32);

  assert.throws(() => parseSyncKey('not-a-key'), /同步密钥格式无效/);
  assert.throws(() => parseSyncKey('pip-sync-v1-' + 'A'.repeat(42) + '='), /同步密钥格式无效/);

  const payload = {
    format: 'pip-bot-sync',
    version: 1,
    exportedAt: '2026-12-06T12:00:00.000Z',
    bots: [{ id: 'bot-1', name: '编剧' }],
    deletedBots: [],
    generalMemories: { 'bot-1': [] },
    avatars: {},
  };
  const envelope = encryptVaultPayload(payload, derived);
  assert.deepEqual(decryptVaultPayload(envelope, derived), payload);

  const wrongDerived = parseSyncKey(generateSyncKey());
  assert.throws(() => decryptVaultPayload(envelope, wrongDerived), /无法解密/);

  const tampered = Buffer.from(envelope.ciphertext, 'base64');
  tampered[0] ^= 0xff;
  assert.throws(() => decryptVaultPayload({ ...envelope, ciphertext: tampered.toString('base64') }, derived), /无法解密/);

  const aadMismatch = encryptVaultPayload(payload, wrongDerived);
  assert.throws(() => decryptVaultPayload(aadMismatch, derived), /无法解密/);
});

test('unavailable presets preserve local state and retry without losing explicit removal', async t => {
  const { origin } = await startTestRelay(t);
  const a = await makeMachine(t, 'a', origin);
  const b = await makeMachine(t, 'b', origin);
  const bot = await a.api('POST', '/bots', { name: 'Writer', avatar: 'avatars/monster-01.png' });
  const { key } = await a.sync.create();
  await b.sync.join(key);
  await a.api('PATCH', '/bots/' + bot.id, { avatar: 'avatars/monster-02.png' });
  await a.sync.syncNow();
  const store = t.mock.method(b.imageStore, 'storeAvatar', async () => null);
  await assert.rejects(b.sync.syncNow(), { status: 409 });
  assert.equal(b.workbench.snapshot().bots[0].avatarUrl, bot.avatarUrl);
  store.mock.restore();
  await b.sync.syncNow();
  assert.equal(b.workbench.snapshot().bots[0].avatarPreset, 'avatars/monster-02.png');
  await a.api('PATCH', '/bots/' + bot.id, { avatar: null });
  await a.sync.syncNow();
  await b.sync.syncNow();
  assert.equal(b.workbench.snapshot().bots[0].avatarUrl, null);
});

test('two machines sync bot identity, skills, avatars, and general memories without leaking local state', async t => {
  const { origin, syncDir } = await startTestRelay(t);
  const a = await makeMachine(t, 'a', origin);
  const b = await makeMachine(t, 'b', origin);

  const customPng = await sharp({
    create: { width: 48, height: 48, channels: 4, background: { r: 40, g: 130, b: 90, alpha: 1 } },
  }).png().toBuffer();
  const customDataUrl = 'data:image/png;base64,' + customPng.toString('base64');

  const writer = await a.api('POST', '/bots', {
    name: '金牌编剧',
    engine: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    instructions: '负责撰写分集大纲与对白。',
    skills: ['storyboard', 'remote-only-skill'],
    avatar: 'avatars/monster-01.png',
    avatarBackground: '#1f6f54',
  });
  const artist = await a.api('POST', '/bots', {
    name: '概念美术',
    engine: 'codex',
    instructions: '绘制角色设定图。',
    skills: ['newapi-imagegen'],
    avatar: customDataUrl,
  });
  const missingImage = t.mock.method(a.imageStore, 'read', async () => null);
  await assert.rejects(a.sync.buildLocalSnapshot(), { status: 409 });
  missingImage.mock.restore();

  // Add general memory (synced) and project memory + episode (must stay local)
  a.memory.capture({
    botId: writer.id,
    engine: 'codex',
    threadId: 'thread-a-1',
    turnId: 'turn-a-1',
    projectId: 'proj-local',
    cwd: '/local-project',
    status: 'completed',
    prompt: '请记住跨项目规范和本机项目路径。',
    messages: [
      { role: 'user', text: '我喜欢对白简短有力，不要超过三句。' },
      {
        role: 'assistant',
        phase: 'final_answer',
        text: '收到。\n' +
          '```pip_memory\n' +
          JSON.stringify({
            memories: [
              {
                kind: 'preference',
                key: 'dialogue-style',
                text: '对白简短有力，不要超过三句。',
                scope: 'bot',
                evidence: '我喜欢对白简短有力，不要超过三句。',
              },
              {
                kind: 'knowledge',
                key: 'local-path',
                text: '本机素材放在 /local-project/raw。',
                scope: 'project',
                evidence: '收到。',
              },
            ],
          }) +
          '\n```',
      },
    ],
  });

  // Create local binding, scheduled task, room, and run on A (none should sync)
  await a.api('POST', '/bindings', { botId: writer.id, cwd: a.dir });
  await a.api('POST', '/tasks', {
    botId: writer.id,
    cwd: a.dir,
    title: '本地任务',
    prompt: '写第一集',
    schedule: { kind: 'daily', time: '09:30' },
  });
  await a.api('POST', '/rooms', { title: '本地讨论群', botIds: [writer.id] });

  const created = await a.sync.create();
  assert.equal(created.enabled, true);
  assert.equal(created.lastVersion, 1);
  assert.deepEqual(created.lastSummary, { bots: 2, memories: 1 });

  // Verify zero-knowledge storage on relay disk
  const files = await readdir(syncDir);
  assert.equal(files.length, 1);
  const storedRaw = await readFile(join(syncDir, files[0]), 'utf8');
  assert.doesNotMatch(storedRaw, /金牌编剧/);
  assert.doesNotMatch(storedRaw, /对白简短有力/);
  assert.doesNotMatch(storedRaw, /remote-only-skill/);

  // Machine B joins with sync key
  const joined = await b.sync.join(created.key);
  assert.equal(joined.lastVersion, 1);
  assert.deepEqual(joined.lastSummary, { bots: 2, memories: 1 });

  const bSnap = b.workbench.snapshot();
  assert.equal(bSnap.bots.length, 2);
  assert.equal(bSnap.bindings.length, 0);
  assert.equal(bSnap.tasks.length, 0);
  assert.equal(bSnap.runs.length, 0);
  assert.equal(bSnap.rooms.length, 0);

  const bWriter = bSnap.bots.find(bot => bot.id === writer.id);
  assert.equal(bWriter.name, '金牌编剧');
  assert.equal(bWriter.model, 'gpt-5.4');
  assert.equal(bWriter.effort, 'high');
  assert.deepEqual(bWriter.skills, ['storyboard', 'remote-only-skill']);
  assert.equal(bWriter.avatarPreset, 'avatars/monster-01.png');
  assert.equal(bWriter.avatarBackground, '#1f6f54');

  const bArtist = bSnap.bots.find(bot => bot.id === artist.id);
  assert.equal(bArtist.avatarUrl, artist.avatarUrl);
  const aImgBytes = (await a.imageStore.read(artist.avatarUrl.split('/').at(-1))).bytes;
  const bImgBytes = (await b.imageStore.read(bArtist.avatarUrl.split('/').at(-1))).bytes;
  assert.equal(
    createHash('sha256').update(aImgBytes).digest('hex'),
    createHash('sha256').update(bImgBytes).digest('hex'),
  );

  // B gets general memory, but NOT project memory or episodes
  const bMem = b.memory.list(writer.id);
  assert.equal(bMem.entries.length, 1);
  assert.equal(bMem.entries[0].scope, 'bot');
  assert.equal(bMem.entries[0].text, '对白简短有力，不要超过三句。');
  assert.equal(bMem.episodes.length, 0);

  // Idle poll hits 304 without bumping version
  const idle = await b.sync.syncNow();
  assert.equal(idle.lastVersion, 1);

  // B edits writer, deletes artist, edits general memory, and creates a new bot
  await b.api('PATCH', '/bots/' + writer.id, { instructions: '新版大纲规范：每场不超过 800 字。', skills: ['storyboard', 'remote-only-skill'], effort: '' });
  b.memory.edit(writer.id, bMem.entries[0].id, { text: '对白简短有力，最多两句。' });
  await b.api('DELETE', '/bots/' + artist.id);
  const director = await b.api('POST', '/bots', { name: '导演', instructions: '统筹节奏。' });

  const bPushed = await b.sync.syncNow();
  assert.equal(bPushed.lastVersion, 2);

  // A pulls B's updates; A's local bindings/tasks/rooms for writer remain intact, artist is deleted
  const aPulled = await a.sync.syncNow();
  assert.equal(aPulled.lastVersion, 2);
  const aSnap = a.workbench.snapshot();
  assert.equal(aSnap.bots.length, 2);
  assert.equal(aSnap.bots.some(bot => bot.id === artist.id), false);
  assert.equal(aSnap.bots.find(bot => bot.id === writer.id).instructions, '新版大纲规范：每场不超过 800 字。');
  assert.equal(aSnap.bots.find(bot => bot.id === writer.id).effort, '');
  assert.equal(aSnap.bots.find(bot => bot.id === director.id).name, '导演');
  assert.equal(aSnap.bindings.length, 1);
  assert.equal(aSnap.tasks.length, 1);
  assert.equal(aSnap.rooms.length, 1);

  const aMem = a.memory.list(writer.id);
  assert.equal(aMem.entries.find(e => e.scope === 'bot').text, '对白简短有力，最多两句。');
  assert.equal(aMem.entries.find(e => e.scope === 'project').text, '本机素材放在 /local-project/raw。');
  assert.equal(aMem.episodes.length, 1);

  // Subsequent sync does not resurrect deleted artist
  await b.sync.syncNow();
  assert.equal(b.workbench.snapshot().bots.some(bot => bot.id === artist.id), false);
});

test('deferred deletion protects active local runs without resurrecting remote tombstones', async t => {
  const { origin } = await startTestRelay(t);
  const a = await makeMachine(t, 'defer-a', origin);
  const b = await makeMachine(t, 'defer-b', origin);

  const bot = await a.api('POST', '/bots', { name: '执行者', instructions: '执行长任务。' });
  const { key } = await a.sync.create();
  await b.sync.join(key);

  // Start an active run on A
  const run = await a.api('POST', '/tasks', {
    botId: bot.id,
    cwd: a.dir,
    title: '长任务',
    prompt: '正在运行中',
    schedule: { kind: 'now' },
  });
  await a.workbench.tick();
  assert.equal(a.workbench.snapshot().runs.find(r => r.taskId === run.id).status, 'running');

  // B deletes the bot and pushes
  await b.api('DELETE', '/bots/' + bot.id);
  await b.sync.syncNow();

  // A syncs while run is still active -> bot stays alive locally, AND relay keeps tombstone (version stays 2)
  const mid = await a.sync.syncNow();
  assert.equal(mid.lastVersion, 2);
  assert.equal(a.workbench.snapshot().bots.some(item => item.id === bot.id), true);

  // Poll again while running -> still does not overwrite B's tombstone
  const mid2 = await a.sync.syncNow();
  assert.equal(mid2.lastVersion, 2);

  // Complete the run on A
  const binding = a.workbench.snapshot().bindings.find(item => item.botId === bot.id);
  const turn = a.threads.threads.get(binding.threadId).turns[0];
  turn.status = 'completed';
  turn.messages.push({ role: 'assistant', phase: 'final_answer', text: '完成了' });
  await a.workbench.tick();
  assert.equal(a.workbench.snapshot().runs.find(r => r.taskId === run.id).status, 'completed');

  // Next sync on A applies deferred delete cleanly
  await a.sync.syncNow();
  assert.equal(a.workbench.snapshot().bots.some(item => item.id === bot.id), false);
});

test('concurrent edits resolve 409 CAS conflicts and converge on both machines', async t => {
  const { origin } = await startTestRelay(t);
  const a = await makeMachine(t, 'cas-a', origin);
  const b = await makeMachine(t, 'cas-b', origin);

  const shared = await a.api('POST', '/bots', { name: '共享伙伴', instructions: '初始说明' });
  const { key } = await a.sync.create();
  await b.sync.join(key);

  // Both machines make independent edits against version 1
  const botA = await a.api('POST', '/bots', { name: 'A 创建的伙伴', instructions: 'A 说明' });
  const botB = await b.api('POST', '/bots', { name: 'B 创建的伙伴', instructions: 'B 说明' });

  await Promise.all([a.sync.syncNow(), b.sync.syncNow()]);
  await a.sync.syncNow();
  await b.sync.syncNow();

  const idsA = a.workbench.snapshot().bots.map(bot => bot.id).sort();
  const idsB = b.workbench.snapshot().bots.map(bot => bot.id).sort();
  assert.deepEqual(idsA, [shared.id, botA.id, botB.id].sort());
  assert.deepEqual(idsB, idsA);
});

test('relay enforces Origin rejection, auth validation, and old-relay detection', async t => {
  const { origin } = await startTestRelay(t);
  const derived = parseSyncKey(generateSyncKey());
  const url = origin + '/link/sync/' + derived.vaultId;

  // Browser Origin header must be rejected with 403
  const withOrigin = await fetch(url, {
    method: 'GET',
    headers: { origin, authorization: 'Bearer ' + derived.authToken },
  });
  assert.equal(withOrigin.status, 403);
  assert.equal(withOrigin.headers.get('x-pip-sync'), '1');

  // Put version 1 then verify wrong auth token gets 401
  const payload = encryptVaultPayload({
    format: 'pip-bot-sync', version: 1, exportedAt: '2026-12-06T12:00:00.000Z',
    bots: [], deletedBots: [], generalMemories: {}, avatars: {},
  }, derived);
  const putRes = await fetch(url, {
    method: 'PUT',
    headers: { authorization: 'Bearer ' + derived.authToken, 'content-type': 'application/json' },
    body: JSON.stringify({ baseVersion: 0, ...payload }),
  });
  assert.equal(putRes.status, 200);

  const wrongToken = '0'.repeat(64);
  const badGet = await fetch(url, { headers: { authorization: 'Bearer ' + wrongToken } });
  assert.equal(badGet.status, 401);

  // Legacy relay without X-Pip-Sync header produces clear upgrade error
  const legacyServer = createHttpServer((req, res) => {
    res.writeHead(404, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: '地址无效' }));
  });
  await new Promise(resolve => legacyServer.listen(0, '127.0.0.1', resolve));
  t.after(() => legacyServer.close());
  const legacyOrigin = 'http://127.0.0.1:' + legacyServer.address().port;
  const machine = await makeMachine(t, 'legacy', legacyOrigin);
  await assert.rejects(() => machine.sync.create(), /当前中继服务版本较旧，尚未支持 Bot 同步/);
});

test('server.mjs local-settings bot-sync routes require desktop auth and sync across instances', async t => {
  const { origin } = await startTestRelay(t);
  const dirA = await mkdtemp(join(tmpdir(), 'pip-srv-a-'));
  const dirB = await mkdtemp(join(tmpdir(), 'pip-srv-b-'));
  t.after(async () => {
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  });

  async function bootServer(dir) {
    const port = await freePort();
    await writeFile(join(dir, 'settings.json'), JSON.stringify({ relayOrigin: origin }));
    const env = { ...process.env, PIP_RUNTIME_DIR: dir, PIP_PORT: String(port) };
    const base = 'http://127.0.0.1:' + port;
    const proc = spawn(process.execPath, [
      'server.mjs', '--host', '127.0.0.1', '--port', String(port),
      '--workspace', dir, '--codex', join(dir, 'no-codex'),
    ], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    const exited = once(proc, 'exit');
    function callHelper(...args) {
      return new Promise((resolve, reject) => {
        const child = spawn(process.execPath, args, { env, windowsHide: true });
        let out = '';
        let err = '';
        child.stdout.setEncoding('utf8').on('data', c => { out += c; });
        child.stderr.setEncoding('utf8').on('data', c => { err += c; });
        child.on('error', reject);
        child.on('close', code => code ? reject(new Error(err)) : resolve(out));
      });
    }
    t.after(async () => {
      await callHelper('desktop/macos/host.mjs', 'shutdown').catch(() => proc.kill());
      await exited.catch(() => {});
    });
    await waitFor(async () => (await fetch(base)).ok);
    const cookie = 'pip_session=' + (await callHelper('desktop/session.mjs', String(port))).trim();
    const req = (path, data, authCookie = cookie) => fetch(base + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { origin: base, cookie: authCookie, 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    return { base, cookie, req };
  }

  const srvA = await bootServer(dirA);
  const srvB = await bootServer(dirB);

  // Pair a non-desktop cookie on A and confirm bot-sync rejects it with 403
  const settingsRes = await srvA.req('/api/local-settings');
  const { pin } = await settingsRes.json();
  const pairRes = await fetch(srvA.base + '/api/pair', {
    method: 'POST',
    headers: { origin: srvA.base, 'content-type': 'application/json' },
    body: JSON.stringify({ pin }),
  });
  const pairedCookie = pairRes.headers.get('set-cookie').split(';')[0];
  assert.equal((await srvA.req('/api/local-settings/bot-sync', undefined, pairedCookie)).status, 403);

  // Create a bot on A, create sync group via HTTP endpoint
  const botRes = await srvA.req('/api/workbench/bots', { name: '服务端同步伙伴', instructions: '验证端到端接口。' });
  assert.equal(botRes.status, 200);
  const createdRes = await srvA.req('/api/local-settings/bot-sync/create', {});
  assert.equal(createdRes.status, 200);
  const created = await createdRes.json();
  assert.equal(created.enabled, true);
  assert.match(created.key, /^pip-sync-v1-/);

  const revealed = await (await srvA.req('/api/local-settings/bot-sync/key')).json();
  assert.equal(revealed.key, created.key);

  // Join on B via HTTP endpoint and verify bot appears in B's workbench
  const joinedRes = await srvB.req('/api/local-settings/bot-sync/join', { key: created.key });
  assert.equal(joinedRes.status, 200);
  const snapB = await (await srvB.req('/api/workbench')).json();
  assert.equal(snapB.bots.length, 1);
  assert.equal(snapB.bots[0].name, '服务端同步伙伴');

  // Disable on B and verify key is no longer revealed
  const disabledRes = await srvB.req('/api/local-settings/bot-sync/disable', {});
  assert.equal(disabledRes.status, 200);
  assert.equal((await disabledRes.json()).enabled, false);
  assert.equal((await srvB.req('/api/local-settings/bot-sync/key')).status, 404);
});

test('bot sync propagates engine switches, codexConfig stash/restore, and migrates local bindings/tasks', async t => {
  const { origin } = await startTestRelay(t);
  const a = await makeMachine(t, 'eng-a', origin);
  const b = await makeMachine(t, 'eng-b', origin);

  const writer = await a.api('POST', '/bots', {
    name: '跨端引擎伙伴',
    engine: 'codex',
    model: 'gpt-5.4',
    effort: 'high',
    skills: ['storyboard'],
    instructions: '支持切换引擎。',
  });
  await a.api('POST', '/bindings', { botId: writer.id, cwd: a.dir });
  await a.api('POST', '/tasks', { botId: writer.id, cwd: a.dir, title: '日报', prompt: '写日报', schedule: { kind: 'daily', time: '09:00' } });

  const { key } = await a.sync.create();
  await b.sync.join(key);

  // Machine B switches the Bot to Antigravity and pushes
  await b.api('PATCH', '/bots/' + writer.id, { engine: 'antigravity' });
  await b.sync.syncNow();

  // Machine A pulls the engine switch; local bindings & tasks migrate cleanly and codexConfig is preserved
  await a.sync.syncNow();
  const aSnap = a.workbench.snapshot();
  const aBot = aSnap.bots.find(item => item.id === writer.id);
  assert.equal(aBot.engine, 'antigravity');
  assert.deepEqual(aBot.codexConfig, { model: 'gpt-5.4', effort: 'high', skills: ['storyboard'] });
  assert.equal(aSnap.bindings[0].engine, 'antigravity');
  assert.equal(aSnap.bindings[0].threadId, null);
  assert.equal(aSnap.bindings[0].previousThreadIds.length, 1);
  assert.equal(aSnap.tasks[0].engine, 'antigravity');

  // Machine A switches back to Codex and restores codexConfig
  await a.api('PATCH', '/bots/' + writer.id, { engine: 'codex' });
  await a.sync.syncNow();
  await b.sync.syncNow();
  const bBot = b.workbench.snapshot().bots.find(item => item.id === writer.id);
  assert.equal(bBot.engine, 'codex');
  assert.equal(bBot.model, 'gpt-5.4');
  assert.equal(bBot.effort, 'high');
  assert.deepEqual(bBot.skills, ['storyboard']);
});
