import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Conversations } from '../lib/conversations.mjs';
import { AgyConversations } from '../lib/agy-conversations.mjs';

const thread = (index, extra = {}) => ({ id: 'thread-' + index, name: '会话 ' + index,
  cwd: process.cwd(), updatedAt: 10_000 - index, status: { type: 'idle' }, ...extra });

class Codex extends EventEmitter {
  calls = [];
  records = [];
  draft;
  async call(method, params) {
    this.calls.push({ method, params });
    if (method === 'thread/start') return { thread: this.draft };
    assert.equal(method, 'thread/list');
    const start = Number(params.cursor ?? 0);
    const data = this.records.slice(start, start + params.limit);
    const end = start + data.length;
    return { data, nextCursor: end < this.records.length ? String(end) : null };
  }
}

test('Codex pagination reaches all conversations beyond 100 without loading message bodies', async () => {
  const client = new Codex();
  const expected = Array.from({ length: 137 }, (_, index) => thread(index));
  client.records = [...expected.slice(0, 40), thread(900, { parentThreadId: 'parent' }),
    thread(901, { attachedToThreadId: 'parent' }), thread(902, { ephemeral: true }),
    expected[39], ...expected.slice(40)];
  const engine = new Conversations(client, process.cwd());
  const entries = new Map();
  let cursor = null;
  do {
    const page = await engine.listPage(false, { cursor });
    assert.equal(page.workspace, process.cwd());
    const raw = client.records.slice(Number(cursor ?? 0), Number(cursor ?? 0) + 50);
    assert.equal(page.boundaryUpdatedAt, Math.min(...raw.map(row => row.updatedAt)));
    for (const row of page.threads) entries.set(row.id, row);
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual([...entries.keys()], expected.map(row => row.id));
  assert.equal(client.calls.length, 3);
  assert.ok(client.calls.every(({ method, params }) => method === 'thread/list' &&
    params.limit === 50 && params.includeAttachedThreads === false && params.sortKey === 'updated_at'));
});

test('a filtered empty Codex page retains its cursor, including archive pagination', async () => {
  const client = new Codex();
  client.records = [...Array.from({ length: 50 }, (_, index) => thread(index, { parentThreadId: 'parent' })),
    thread(50, { archived: true })];
  const engine = new Conversations(client, process.cwd());
  const empty = await engine.listPage(true);
  assert.deepEqual(empty.threads, []);
  assert.equal(empty.cursor, '50');
  assert.equal(empty.boundaryUpdatedAt, thread(49).updatedAt, 'filtered rows still define the upstream page boundary');
  const older = await engine.listPage(true, { cursor: empty.cursor });
  assert.deepEqual(older.threads.map(row => row.id), ['thread-50']);
  assert.equal(older.threads[0].archived, true);
  assert.equal(older.cursor, null);
  assert.equal(older.boundaryUpdatedAt, thread(50).updatedAt);
  assert.ok(client.calls.every(({ params }) => params.archived === true));
});

test('first-page drafts and duplicate records cannot truncate fetched Codex conversations', async () => {
  const client = new Codex();
  const engine = new Conversations(client, process.cwd());
  client.draft = thread(-1, { updatedAt: 1 });
  await engine.create();
  client.draft = thread(0);
  await engine.create();
  client.records = Array.from({ length: 51 }, (_, index) => thread(index));
  const first = await engine.listPage(false);
  assert.equal(first.threads.length, 51, 'one extra local draft must not displace the last upstream row');
  assert.equal(new Set(first.threads.map(row => row.id)).size, 51);
  assert.ok(first.threads.some(row => row.id === 'thread-49'));
  assert.equal(first.boundaryUpdatedAt, thread(49).updatedAt, 'an older local draft must not move the upstream boundary');
  const second = await engine.listPage(false, { cursor: first.cursor });
  assert.deepEqual(second.threads.map(row => row.id), ['thread-50']);
  assert.equal(second.cursor, null);
  const archive = await engine.listPage(true);
  assert.equal(archive.threads.some(row => row.id === 'thread--1'), false);
  const legacy = await engine.list(false);
  assert.equal(legacy.threads.length, 20);
  assert.equal('cursor' in legacy, false);
  assert.equal('boundaryUpdatedAt' in legacy, false);
  client.records = [];
  const draftsOnly = await engine.listPage(false);
  assert.equal(draftsOnly.threads.length, 2);
  assert.equal(draftsOnly.boundaryUpdatedAt, null, 'an empty upstream page has no boundary even when local drafts remain');
});

test('Codex pagination rejects invalid input and stalled upstream cursors', async () => {
  const client = new Codex();
  const engine = new Conversations(client, process.cwd());
  for (const options of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { cursor: '' },
    { cursor: 7 }, { cursor: 'x'.repeat(4097) }]) {
    await assert.rejects(engine.listPage(false, options), { status: 400 });
  }
  assert.equal(client.calls.length, 0);
  client.call = async () => ({ data: [], nextCursor: 'same' });
  await assert.rejects(engine.listPage(false, { cursor: 'same' }), { status: 502 });
  client.call = async () => ({ data: [], nextCursor: 123 });
  await assert.rejects(engine.listPage(false), { status: 502 });
});

const agyThread = (index, extra = {}) => ({
  id: 'agy-' + index.toString(16).padStart(8, '0') + '-0000-4000-8000-000000000000',
  title: '历史 ' + index, cwd: process.cwd(), updatedAt: 1_000 - Math.floor(index / 4),
  projectId: 'project', turns: [], additionalDirectories: [], ...extra,
});

async function agyStore(t, entries) {
  const directory = await mkdtemp(join(tmpdir(), 'pip-list-pages-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'agy.json');
  const write = records => writeFile(file, JSON.stringify({ version: 1, threads: records }));
  await write(entries);
  const open = () => new AgyConversations({ file, workspace: directory, client: new EventEmitter() });
  return { open, write };
}

test('Antigravity pagination reaches all history with stable ordering for equal timestamps', async t => {
  const entries = Array.from({ length: 127 }, (_, index) => agyThread(index));
  const { open } = await agyStore(t, entries.toReversed());
  const engine = open();
  const found = [];
  let cursor = null;
  do {
    const page = await engine.listPage({ cursor });
    assert.equal(page.boundaryUpdatedAt, page.threads.at(-1).updatedAt);
    found.push(...page.threads);
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(found.map(row => row.id), entries.map(row => row.id));
  assert.equal(new Set(found.map(row => row.id)).size, 127);
  assert.ok(found.every(row => !('turns' in row) && row.engine === 'antigravity'));
  assert.equal((await engine.list()).threads.length, 20, 'legacy clients keep their bounded response');
});

test('Antigravity cursors survive newer insertions and deletion of the boundary entry', async t => {
  const entries = Array.from({ length: 103 }, (_, index) => agyThread(index));
  const { open, write } = await agyStore(t, entries);
  const first = await open().listPage();
  assert.deepEqual(first.threads.map(row => row.id), entries.slice(0, 50).map(row => row.id));
  await write([agyThread(999, { updatedAt: 2_000 }), ...entries.slice(50)]);
  const second = await open().listPage({ cursor: first.cursor });
  assert.deepEqual(second.threads.map(row => row.id), entries.slice(50, 100).map(row => row.id));
  const last = await open().listPage({ cursor: second.cursor });
  assert.deepEqual(last.threads.map(row => row.id), entries.slice(100).map(row => row.id));
  assert.equal(last.cursor, null);
});

test('Antigravity rejects malformed or unsupported cursor payloads', async t => {
  const { open } = await agyStore(t, []);
  const engine = open();
  const encoded = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  for (const cursor of ['', 'not-a-cursor', '0', '*', encoded([2, 10, agyThread(1).id]),
    encoded([1, -1, agyThread(1).id]), encoded([1, 10, 'other-engine']), encoded([1, 10]),
    encoded({ updatedAt: 10, id: agyThread(1).id }), 'x'.repeat(4097)]) {
    await assert.rejects(() => engine.listPage({ cursor }), { status: 400 });
  }
  await assert.rejects(() => engine.listPage({ limit: 101 }), { status: 400 });
  assert.deepEqual((await engine.listPage()).threads, []);
  assert.equal((await engine.listPage()).cursor, null);
  assert.equal((await engine.listPage()).boundaryUpdatedAt, null);
});

test('HTTP thread lists expose pagination while keeping legacy clients compatible', { timeout: 20_000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'pip-list-api-'));
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const threads = Array.from({ length: 121 }, (_, index) => agyThread(index));
  await writeFile(join(directory, 'agy-threads-' + port + '.json'), JSON.stringify({ version: 1, threads }));
  const backend = spawn(process.execPath, ['--import', './tests/fixtures/tail-network.mjs', 'server.mjs',
    '--host', '127.0.0.1', '--port', String(port), '--workspace', directory, '--codex', join(directory, 'no-codex')], {
    env: { ...process.env, PIP_RUNTIME_DIR: directory, PIP_AGY_EXECUTABLE: join(directory, 'no-agy'), PIP_INITIAL_PIN: '12345678' },
    stdio: 'ignore', windowsHide: true,
  });
  const closed = once(backend, 'exit');
  t.after(async () => {
    if (backend.exitCode === null && backend.signalCode === null) { backend.kill(); await closed; }
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const base = 'http://127.0.0.1:' + port;
  let ready = false;
  for (let attempt = 0; attempt < 80; attempt++) {
    try { if ((await fetch(base, { signal: AbortSignal.timeout(500) })).ok) { ready = true; break; } } catch {}
    await delay(100);
  }
  assert.equal(ready, true, 'temporary backend must start');
  const paired = await fetch(base + '/api/pair', { method: 'POST',
    headers: { origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ pin: '12345678' }) });
  assert.equal(paired.status, 200);
  const cookie = paired.headers.get('set-cookie').split(';')[0];
  const get = query => fetch(base + '/api/threads?' + query, { headers: { cookie } });
  const legacy = await (await get('engine=antigravity')).json();
  assert.equal(legacy.threads.length, 20);
  assert.equal('cursor' in legacy, false);
  assert.equal('boundaryUpdatedAt' in legacy, false);
  const found = [];
  let cursor = null;
  do {
    const query = new URLSearchParams({ engine: 'antigravity', paged: '1' });
    if (cursor) query.set('cursor', cursor);
    const response = await get(query);
    assert.equal(response.status, 200);
    const page = await response.json();
    assert.ok(page.threads.length <= 50);
    assert.equal(page.boundaryUpdatedAt, page.threads.at(-1).updatedAt);
    found.push(...page.threads.map(row => row.id));
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(found, threads.map(row => row.id));
  const beyondLast = Buffer.from(JSON.stringify([1, 0, threads.at(-1).id])).toString('base64url');
  const emptyPage = await (await get('paged=1&engine=antigravity&cursor=' + beyondLast)).json();
  assert.deepEqual(emptyPage.threads, []);
  assert.equal(emptyPage.boundaryUpdatedAt, null);
  for (const query of ['paged=1&limit=101', 'paged=1&cursor=', 'paged=1&limit=0',
    'paged=1&engine=antigravity&cursor=broken', 'engine=antigravity&limit=13']) {
    assert.equal((await get(query)).status, 400, query);
  }
  assert.equal((await get('paged=1&engine=antigravity&archived=1')).status, 405);
});
