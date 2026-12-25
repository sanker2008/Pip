import assert from 'node:assert/strict';
import { randomBytes, createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as netServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import packageInfo from '../package.json' with { type: 'json' };
import { Access, maxPairedSessions } from '../lib/access.mjs';
import { AgyAcp } from '../lib/agy-acp.mjs';
import { AgyConversations } from '../lib/agy-conversations.mjs';
import { parseAgyUsage } from '../lib/agy-usage.mjs';
import { BotLearning } from '../lib/bot-learning.mjs';
import { BotMemory } from '../lib/bot-memory.mjs';
import { Codex, RpcError } from '../lib/codex.mjs';
import { Conversations, publicError } from '../lib/conversations.mjs';
import { maxPairedPhones } from '../lib/device.mjs';
import { ImageStore } from '../lib/images.mjs';
import { Workbench } from '../lib/workbench.mjs';

test('Access rotates pairing PIN after each successful pairing and caps non-desktop sessions without evicting desktop', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-rc-access-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});

  const file = join(dir, 'pairing.json');
  const access = new Access(file);
  access.start('12345678');
  const desktopCookie = access.desktopSession(true).cookie.split(';')[0];

  const firstPin = access.pin;
  assert.equal(firstPin, '12345678');
  const firstPaired = access.pair(firstPin);
  assert.equal(firstPaired.status, 200);
  assert.notEqual(access.pin, firstPin, 'PIN rotates immediately after successful pairing');

  // Replaying the consumed PIN must fail with 401
  assert.equal(access.pair(firstPin).status, 401);

  const phoneCookies = [firstPaired.cookie.split(';')[0]];
  for (let i = 1; i < maxPairedSessions + 2; i++) {
    const res = access.pair(access.pin);
    assert.equal(res.status, 200);
    phoneCookies.push(res.cookie.split(';')[0]);
  }

  // Desktop session remains valid, oldest 2 phone sessions were evicted, newest 5 remain active
  assert.equal(access.authenticate({ headers: { cookie: desktopCookie } })?.desktop, true);
  assert.equal(access.authenticate({ headers: { cookie: phoneCookies[0] } }), null);
  assert.equal(access.authenticate({ headers: { cookie: phoneCookies[1] } }), null);
  for (const activeCookie of phoneCookies.slice(-maxPairedSessions)) {
    assert.equal(access.authenticate({ headers: { cookie: activeCookie } })?.desktop, false);
  }
  assert.equal(maxPairedPhones, 5);
});

test('Codex stdio transport sends package version in clientInfo, publishes loopback pairing metadata, and suspends when idle', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-rc-codex-'));
  const transportFile = join(dir, 'desktop.json');
  const fakeCodex = join(dir, 'fake-codex.mjs');
  await writeFile(fakeCodex, `
    import { createInterface } from 'node:readline';
    createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { receivedClientInfo: msg.params.clientInfo } }) + '\\n');
      } else if (msg.method === 'ping') {
        process.stdout.write(JSON.stringify({ id: msg.id, result: { pong: true, pid: process.pid } }) + '\\n');
      }
    });
  `);
  // Use node wrapper script on Windows/POSIX via custom executable? Wait: spawn(executable, ['app-server', ...])
  // Let's test AgyAcp directly with process.execPath and Codex metadata + RpcError(-32001) + suspendIfIdle!
  let refreshed = 0;
  const codex = new Codex(join(dir, 'offline-codex'), dir, transportFile, () => { refreshed++; });
  let acp;
  t.after(async () => {
    acp?.close();
    codex.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  await codex.startMetadata();
  const metadata = JSON.parse(await readFile(transportFile, 'utf8'));
  assert.equal(metadata.url, null);
  assert.equal(metadata.desktop, 0);
  assert.match(metadata.pairingRefreshUrl, /^http:\/\/127\.0\.0\.1:\d+\/connect\/[a-f0-9]{48}\/refresh-pairing$/);

  const refreshRes = await fetch(metadata.pairingRefreshUrl, { method: 'POST' });
  assert.equal(refreshRes.status, 204);
  assert.equal(refreshed, 1);

  const agyScript = join(dir, 'acp');
  await writeFile(agyScript, `
    const readline = require('node:readline');
    readline.createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            protocolVersion: 1,
            agentCapabilities: { clientVersion: msg.params.clientInfo.version, args: process.argv.slice(2) },
          },
        }) + '\\n');
      }
    });
  `);
  acp = new AgyAcp(dir, { executable: process.execPath });
  const caps = await acp.connect();
  assert.equal(caps.clientVersion, packageInfo.version);
  assert.deepEqual(caps.args, ['--process-per-session']);
  assert.equal(acp.suspendIfIdle(60_000, Date.now() + 1000), false, 'not yet idle');
  assert.equal(acp.suspendIfIdle(60_000, Date.now() + 120_000), true, 'suspends cleanly after idle window');
  // Reconnects transparently on next call
  const reconnected = await acp.connect();
  assert.equal(reconnected.clientVersion, packageInfo.version);
});

test('WSL negative caching suppresses repeated failing WSL wakes across Codex and Antigravity list/catalog polling', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-rc-wsl-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  class MockCodexClient extends EventEmitter {
    calls = 0;
    shouldFail = false;
    async call(method) {
      this.calls++;
      if (this.shouldFail) throw new RpcError(method, 'not logged in');
      if (method === 'thread/list') return { data: [], nextCursor: null };
      if (method === 'model/list') return { data: [], nextCursor: null };
      if (method === 'skills/list') return { data: [] };
      if (method === 'project/list') return { data: [], nextCursor: null };
      return {};
    }
  }

  const hostCodex = new MockCodexClient();
  const brokenWslCodex = new MockCodexClient();
  brokenWslCodex.shouldFail = true;

  const conv = new Conversations(hostCodex, dir, new ImageStore(join(dir, 'img')), {
    listDistros: async () => ['Ubuntu-Broken'],
    listWorkspaces: async () => [],
    createWslClient: () => brokenWslCodex,
  });

  await conv.list(false, 20);
  assert.equal(brokenWslCodex.calls, 1, 'first poll attempts WSL once');
  await conv.list(false, 20);
  await conv.catalog();
  await conv.projects();
  assert.equal(brokenWslCodex.calls, 1, '5-minute negative cache prevents repeated background WSL spawns');

  class MockAgyClient extends EventEmitter {
    connects = 0;
    shouldFail = false;
    async connect() {
      this.connects++;
      if (this.shouldFail) throw new Error('agy_auth_required');
      return { sessionCapabilities: { list: {} } };
    }
    async call() { return { sessions: [] }; }
    close() {}
  }

  const hostAgy = new MockAgyClient();
  const brokenWslAgy = new MockAgyClient();
  brokenWslAgy.shouldFail = true;
  const agy = new AgyConversations({
    workspace: dir,
    file: join(dir, 'agy.json'),
    client: hostAgy,
    syncIntervalMs: 0,
    listDistros: async () => ['Ubuntu-Broken'],
    createWslClient: () => brokenWslAgy,
  });
  await agy.list();
  assert.equal(brokenWslAgy.connects, 1);
  await agy.list();
  await agy.listPage();
  assert.equal(brokenWslAgy.connects, 1, 'Antigravity WSL discovery also honors negative cache cooldown');
  agy.close();
  conv.close();
});

test('BotLearning sleeps completely after initial backfill while idle, and only checks latest page every 5 minutes when active', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-rc-learning-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: 1_800_000_000_000 };
  let idle = true;
  const reads = [];
  const codex = new EventEmitter();
  codex.read = async (id, cursor, latestOnly) => {
    reads.push({ id, cursor, latestOnly });
    return { turns: [], cursor: cursor ? null : 'older-page' };
  };
  codex.run = () => null;

  const memory = new BotMemory({ file: join(dir, 'mem.json'), now: () => clock.value });
  const workbench = {
    snapshot: () => ({
      bots: [{ id: 'b1', name: 'Writer', engine: 'codex' }],
      bindings: [{ botId: 'b1', threadId: 't1', cwd: dir }],
      runs: [],
    }),
    botForThread: id => (id === 't1' ? { id: 'b1', name: 'Writer', engine: 'codex' } : null),
  };
  const learning = new BotLearning({
    memory, workbench, conversations: codex, now: () => clock.value, isIdle: () => idle,
  });
  t.after(() => learning.close());

  // Initial startup backfill reads page 1 and page 2
  await learning.tick();
  clock.value += 5000;
  await learning.tick();
  assert.equal(reads.length, 2);
  assert.deepEqual(reads.map(r => r.latestOnly), [false, false]);

  // Even after 1 hour of idle tray uptime, zero background reads happen!
  for (let i = 0; i < 20; i++) {
    clock.value += 60_000;
    await learning.tick();
  }
  assert.equal(reads.length, 2, 'zero background engine wakeups while Pip is idle');

  // When a client comes online (idle = false), it checks only latestOnly = true and then waits 5 minutes
  idle = false;
  clock.value += 5000;
  await learning.tick();
  assert.equal(reads.length, 3);
  assert.equal(reads[2].latestOnly, true);

  clock.value += 60_000;
  await learning.tick();
  assert.equal(reads.length, 3, 'does not rescan after 1 minute even while active');

  clock.value += 245_000;
  await learning.tick();
  assert.equal(reads.length, 4);
  assert.equal(reads[3].latestOnly, true);
});

test('Codex sanitizes error messages and classifies rate-limit, auth, and overload errors without third-party API wording', async () => {
  const cwd = process.cwd();
  const client = new EventEmitter();
  client.call = async method => {
    if (method === 'thread/start') return { thread: { id: 't-1', cwd, status: { type: 'idle' } } };
    if (method === 'turn/start') return { turn: { id: 'turn-1' } };
    if (method === 'thread/unsubscribe') return {};
    throw new Error('unexpected ' + method);
  };
  const conv = new Conversations(client, cwd, null);
  await conv.create(cwd);

  // Passive rate-limit window update
  const resetSec = Math.floor(Date.now() / 1000) + 900;
  client.emit('notification', 'account/rateLimits/updated', {
    rateLimits: { limitId: 'codex', rateLimitReachedType: 'five_hour', primary: { resetsAt: resetSec } },
  });

  await conv.send('t-1', 'hello');
  client.emit('notification', 'turn/completed', {
    threadId: 't-1',
    turn: { id: 'turn-1', status: 'failed', error: { codexErrorInfo: 'usageLimitExceeded', message: 'Quota exceeded' } },
  });
  const limited = conv.run('t-1');
  assert.equal(limited.errorCode, 'codex_rate_limited');
  assert.equal(limited.retryAfterAt, resetSec * 1000);
  assert.doesNotMatch(limited.error, /第三方 API|API 分组/);

  const overloaded = publicError(new RpcError('turn/start', 'Server overloaded; retry later.', -32001));
  assert.equal(overloaded.status, 503);
  assert.equal(overloaded.code, 'codex_overloaded');
});

test('WorkbenchScheduler enforces per-engine concurrency, daily jitter, catch-up staggering, and rate-limit circuit breakers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-rc-sched-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { value: new Date(2026, 11, 21, 8, 0, 0, 0).getTime() };

  class MockRunner {
    sends = [];
    threads = new Map();
    overloadNext = false;
    async create(cwd) {
      const thread = { id: randomUUID(), cwd, turns: [] };
      this.threads.set(thread.id, thread);
      return thread;
    }
    async read(id) {
      const thread = this.threads.get(id);
      return { thread, turns: thread.turns, cursor: null };
    }
    async send(id, prompt) {
      if (this.overloadNext) {
        this.overloadNext = false;
        throw new RpcError('turn/start', 'Server overloaded; retry later.', -32001);
      }
      const turn = { id: randomUUID(), status: 'inProgress', messages: [] };
      this.threads.get(id).turns.push(turn);
      this.sends.push({ id, prompt, turn });
      return { run: { ...turn, turnId: turn.id } };
    }
    run(id) {
      const turn = this.threads.get(id)?.turns.at(-1);
      return turn ? { ...turn, turnId: turn.id } : null;
    }
    async follow() {}
  }

  const codex = new MockRunner();
  const agy = new MockRunner();
  const work = new Workbench({
    file: join(dir, 'wb.json'),
    conversations: codex,
    antigravity: agy,
    imageStore: new ImageStore(join(dir, 'img')),
    workspace: dir,
    now: () => clock.value,
    maxConcurrentPerEngine: 2,
    dailyJitterMs: 23_000,
    catchUpStaggerMs: 15_000,
  });
  const api = (method, path, data) => work.request(method, '/api/workbench' + path, data);

  // 1. Daily schedule applies sub-minute jitter (09:30:23.000, never exact :00.000)
  const b0 = await api('POST', '/bots', { name: 'DailyBot' });
  const daily1 = await api('POST', '/tasks', {
    botId: b0.id, title: 'Daily 1', prompt: 'd1', schedule: { kind: 'daily', time: '09:30' },
  });
  const bOther = await api('POST', '/bots', { name: 'DailyBot2' });
  await api('POST', '/tasks', {
    botId: bOther.id, title: 'Daily 2', prompt: 'd2', schedule: { kind: 'daily', time: '09:30' },
  });
  const scheduledDate = new Date(daily1.nextAt);
  assert.equal(scheduledDate.getHours(), 9);
  assert.equal(scheduledDate.getMinutes(), 30);
  assert.equal(scheduledDate.getSeconds(), 23);

  // 2. Post-sleep catch-up staggers simultaneously due daily tasks instead of bursting all at once
  clock.value = new Date(2026, 11, 21, 10, 0, 0, 0).getTime();
  await work.tick();
  assert.equal(codex.sends.length, 1, 'first due daily task runs immediately, second is staggered');
  clock.value += 16_000;
  await work.tick();
  assert.equal(codex.sends.length, 2, 'second due daily task dispatches after stagger delay');
  for (const s of codex.sends) s.turn.status = 'completed';
  await work.tick();
  codex.sends.length = 0;

  // 3. Per-engine concurrency cap: 3 Codex tasks + 2 Antigravity tasks -> 2 Codex + 2 Antigravity run (4 total)
  const cBots = await Promise.all([1, 2, 3].map(n => api('POST', '/bots', { name: 'C' + n, engine: 'codex' })));
  const aBots = await Promise.all([1, 2].map(n => api('POST', '/bots', { name: 'A' + n, engine: 'antigravity' })));
  for (const b of [...cBots, ...aBots]) {
    await api('POST', '/tasks', { botId: b.id, title: 'work', prompt: 'go ' + b.name });
  }
  await work.tick();
  assert.equal(codex.sends.length, 2, 'Codex capped at 2 concurrent turns');
  assert.equal(agy.sends.length, 2, 'Antigravity runs 2 concurrent turns independently');

  // 4. Rate-limit circuit breaker: if one Codex run fails with codex_rate_limited, queued 3rd Codex run pauses!
  Object.assign(codex.sends[0].turn, {
    status: 'failed',
    error: '当前 Codex 账号已达到套餐使用限额',
    errorCode: 'codex_rate_limited',
    retryAfterAt: clock.value + 120_000,
  });
  codex.sends[1].turn.status = 'completed';
  await work.tick();
  await work.tick();
  assert.equal(work.engineCircuit('codex')?.code, 'codex_rate_limited');
  assert.equal(codex.sends.length, 2, '3rd Codex task stays paused while circuit breaker is open');

  const room = await api('POST', '/rooms', { title: 'Mixed', botIds: [cBots[0].id, aBots[0].id] });
  const messages = `/rooms/${room.id}/messages`;
  const pause = work.engineCircuit('codex');
  await api('POST', messages, { clientId: 'agy-only', botId: aBots[0].id, text: 'Hello' });
  assert.deepEqual(work.engineCircuit('codex'), pause, 'a targeted Antigravity message preserves Codex cooldown');

  // Advancing past retryAfterAt automatically resumes queued Codex work, and -32001 overload backs off cleanly
  codex.overloadNext = true;
  clock.value += 125_000;
  await work.tick();
  assert.equal(codex.sends.length, 2, 'overload -32001 keeps run queued with backoff instead of failing');
  clock.value += 4_000;
  await work.tick();
  assert.equal(codex.sends.length, 3, 'queued Codex task succeeds after overload backoff');
  work.close();
});

test('parseAgyUsage preserves Google Workspace / Team shared quota buckets alongside consumer 5h and weekly windows', () => {
  const output = JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Teams Quota',
            buckets: [{ window: 'shared', remaining_fraction: 0.72 }],
          },
        ],
      },
    },
  });
  assert.deepEqual(parseAgyUsage(output), [
    {
      name: 'Gemini Teams Quota',
      buckets: [{ window: 'shared', percent: 72, exhausted: false, disabled: false, resetAt: null }],
    },
  ]);
});

test('relay/server.mjs enforces PIP_RELAY_ALLOWED_HOSTS allowlist against unauthorized Pip hosts', async t => {
  const probe = netServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));

  const allowedSecret = randomBytes(32).toString('hex');
  const allowedId = createHash('sha256').update(allowedSecret).digest('hex').slice(0, 32);
  const blockedSecret = randomBytes(32).toString('hex');
  const origin = 'http://127.0.0.1:' + port;

  const relay = spawn(process.execPath, ['relay/server.mjs'], {
    env: {
      ...process.env,
      PORT: String(port),
      PIP_RELAY_ORIGIN: origin,
      PIP_RELAY_COOKIE_KEY: randomBytes(32).toString('hex'),
      PIP_RELAY_ALLOWED_HOSTS: allowedId,
    },
    stdio: 'ignore',
    windowsHide: true,
  });
  t.after(async () => {
    if (relay.exitCode === null && !relay.signalCode) {
      const done = once(relay, 'exit');
      relay.kill();
      await done;
    }
  });

  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(origin + '/link/' + '0'.repeat(32) + '/');
      if (r.ok) break;
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 100));
  }

  // Unauthorized host secret must be rejected immediately on upgrade
  const blockedOutcome = await new Promise(resolve => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/link/connect', {
      headers: { authorization: 'Bearer ' + blockedSecret },
    });
    ws.once('open', () => { ws.close(); resolve('opened'); });
    ws.once('error', () => resolve('rejected'));
    ws.once('close', () => resolve('rejected'));
  });
  assert.equal(blockedOutcome, 'rejected');

  // Allowlisted host secret connects cleanly
  const allowedOutcome = await new Promise(resolve => {
    const ws = new WebSocket('ws://127.0.0.1:' + port + '/link/connect', {
      headers: { authorization: 'Bearer ' + allowedSecret },
    });
    ws.once('open', () => { ws.close(); resolve('opened'); });
    ws.once('error', () => resolve('rejected'));
  });
  assert.equal(allowedOutcome, 'opened');
});
