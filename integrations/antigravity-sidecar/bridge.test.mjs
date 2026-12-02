import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startSidecar } from './sidecars/bridge/bridge.mjs';

async function connect(t, submit) {
  const folder = await mkdtemp(join(tmpdir(), 'pip-sidecar-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const bridge = await startSidecar(folder, submit);
  t.after(() => new Promise(resolve => bridge.close(resolve)));
  const { port, key } = JSON.parse(await readFile(join(folder, 'connection.json'), 'utf8'));
  assert.equal(bridge.address().address, '127.0.0.1');
  assert.equal(bridge.address().port, port);
  assert.match(key, /^[a-f0-9]{64}$/);
  const origin = 'http://127.0.0.1:' + port;
  const authorization = 'Bearer ' + key;
  const post = (body, headers) => fetch(origin + '/conversation', {
    method: 'POST', body, headers: { 'Content-Type': 'application/json', Authorization: authorization, ...headers },
  });
  return { origin, authorization, post };
}

test('the local bridge accepts only authenticated first-message requests', async t => {
  const calls = [];
  const { origin, authorization, post } = await connect(t, prompt => calls.push(prompt));
  const auth = { Authorization: authorization };
  assert.equal((await fetch(origin + '/status')).status, 401);
  assert.equal((await fetch(origin + '/status', { headers: { Authorization: 'Bearer ' + '0'.repeat(64) } })).status, 401);
  assert.equal((await fetch(origin + '/status', { headers: { ...auth, Origin: 'https://example.test' } })).status, 403);
  assert.deepEqual(await (await fetch(origin + '/status', { headers: auth })).json(), { ok: true });
  assert.equal((await fetch(origin + '/message', { method: 'POST', headers: auth })).status, 404);
  assert.equal((await post('{}', { 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await post('{')).status, 400);
  assert.equal((await post(JSON.stringify({ prompt: ' ' }))).status, 400);
  assert.equal((await post(JSON.stringify({ prompt: 'x'.repeat(8001) }))).status, 400);
  assert.equal((await post('x'.repeat(64 * 1024 + 1))).status, 413);
  const prompt = '--title "保持原样"\n写一段对话';
  const result = await post(JSON.stringify({ prompt }));
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), { ok: true });
  assert.deepEqual(calls, [prompt]);
});

test('another request cannot create a conversation while submission is pending', async t => {
  const submitted = Promise.withResolvers();
  const complete = Promise.withResolvers();
  const { post } = await connect(t, () => {
    submitted.resolve();
    return complete.promise;
  });
  const body = JSON.stringify({ prompt: '首条消息' });
  const first = post(body);
  await submitted.promise;
  try {
    assert.equal((await post(body)).status, 409);
  } finally {
    complete.reject(Object.assign(new Error('timeout'), { killed: true }));
  }
  assert.equal((await first).status, 504);
});
