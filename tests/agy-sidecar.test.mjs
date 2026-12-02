import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AgySidecar } from '../lib/agy-sidecar.mjs';
import { startSidecar } from '../integrations/antigravity-sidecar/sidecars/bridge/bridge.mjs';

async function testClient(t) {
  const folder = await mkdtemp(join(tmpdir(), 'pip-sidecar-client-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const file = join(folder, 'connection.json');
  return { folder, file, client: new AgySidecar(file) };
}

test('Pip reads and verifies the current Sidecar connection and submits only the first message', async t => {
  const { folder, file, client } = await testClient(t);
  assert.deepEqual(await client.status(), { online: false });
  await assert.rejects(client.create('hello'), { status: 503, code: 'agy_sidecar_offline' });
  await assert.rejects(client.create(''), { status: 400 });
  const calls = [];
  const bridge = await startSidecar(folder, prompt => calls.push(prompt));
  try {
    const valid = await readFile(file, 'utf8');
    await writeFile(file, JSON.stringify({ ...JSON.parse(valid), key: '0'.repeat(64) }));
    assert.deepEqual(await client.status(), { online: false });
    await writeFile(file, valid);
    assert.deepEqual(await client.status(), { online: true });
    const prompt = '首条消息\n一个场景';
    assert.deepEqual(await client.create(prompt), { ok: true });
    assert.deepEqual(calls, [prompt]);
  } finally {
    await new Promise(resolve => bridge.close(resolve));
  }
  assert.deepEqual(await client.status(), { online: false });
});

test('Pip does not retry a Sidecar submission when its outcome is unknown', async t => {
  const { folder, client } = await testClient(t);
  let count = 0;
  const bridge = await startSidecar(folder, () => {
    count++;
    throw Object.assign(new Error('timeout'), { killed: true });
  });
  t.after(() => new Promise(resolve => bridge.close(resolve)));
  await assert.rejects(client.create('hello'), { status: 504, code: 'agy_sidecar_unconfirmed' });
  assert.equal(count, 1);
});

test('Pip refuses redirects and oversized health replies from the registered loopback port', async t => {
  const { file, client } = await testClient(t);
  let redirects = 0;
  const server = createServer((req, res) => {
    if (req.url === '/redirect') { redirects++; res.end(); }
    else res.writeHead(302, { Location: '/redirect' }).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await writeFile(file, JSON.stringify({ port: server.address().port, key: '0'.repeat(64) }));
  assert.deepEqual(await client.status(), { online: false });
  assert.equal(redirects, 0);
  server.removeAllListeners('request');
  server.on('request', (_req, res) => res.end(JSON.stringify({ ok: true, padding: 'x'.repeat(1024) })));
  assert.deepEqual(await client.status(), { online: false });
});
