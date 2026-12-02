import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { Access } from '../lib/access.mjs';
import { preferredLanAddress } from '../lib/local-settings.mjs';

test('Pip applies saved local connection settings without replacing the shared backend', { timeout: 40000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pip-local-settings-'));
  const settings = join(directory, 'settings.json');
  const reservation = createServer();
  await new Promise(resolve => reservation.listen(0, '127.0.0.1', resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  await writeFile(settings, JSON.stringify({ relayDisabled: true, additional: 'preserved' }));
  const env = { ...process.env, PIP_RUNTIME_DIR: directory, PIP_PORT: String(port) };
  const base = 'http://127.0.0.1:' + port;
  const backend = spawn(process.execPath, ['server.mjs', '--host', '127.0.0.1', '--port', String(port),
    '--workspace', directory, '--codex', join(directory, 'no-codex')], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let logs = '';
  backend.stderr.setEncoding('utf8').on('data', chunk => { logs += chunk; });
  const closed = once(backend, 'exit');
  async function waitFor(check) {
    for (let attempt = 0; attempt < 100; ++attempt) {
      try { const result = await check(); if (result) return result; } catch { /* Starting. */ }
      await delay(65);
    }
    throw Error('Pip did not become ready');
  }
  function callHelper(...args) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, args, { env, windowsHide: true });
      let output = '', error = '';
      child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
      child.stderr.setEncoding('utf8').on('data', chunk => { error += chunk; });
      child.on('error', reject);
      child.on('close', code => { if (code) reject(Error(error)); else resolve(output); });
    });
  }
  let desktop;
  async function request(path = '', data, cookie = desktop, origin = base) {
    return fetch(base + '/api/local-settings' + path, {
      method: data === undefined ? 'GET' : 'POST', headers: { origin, cookie: cookie || '', 'content-type': 'application/json' },
      body: data === undefined ? undefined : JSON.stringify(data),
    });
  }
  try {
    await waitFor(async () => (await fetch(base)).ok);
    const before = JSON.parse(await readFile(join(directory, 'web-' + port + '.json'), 'utf8'));
    desktop = 'codex_lan=' + await callHelper('desktop/session.mjs', String(port));
    const view = await request();
    assert.equal(view.status, 200);
    const initial = await view.json();
    assert.equal(initial.address, '127.0.0.1');
    assert.equal(initial.reconnect, false);
    const startup = await request('/startup');
    assert.equal(startup.status, 200);
    const { enabled } = await startup.json();
    if (process.platform === 'win32') assert.equal(typeof enabled, 'boolean');
    else assert.equal(enabled, null);
    assert.equal((await request('/devices')).status, 200);
    assert.equal((await request('/devices', undefined, '')).status, 403);
    assert.equal((await request('/refresh-pin', {}, desktop, 'http://example.invalid')).status, 403);
    const pair = await fetch(base + '/api/pair', { method: 'POST', headers: { origin: base, 'content-type': 'application/json' },
      body: JSON.stringify({ pin: initial.pin }) });
    assert.equal(pair.status, 200);
    const paired = pair.headers.get('set-cookie').split(';')[0];
    assert.equal((await request('', undefined, paired)).status, 403);
    assert.equal((await request('/startup', undefined, paired)).status, 403);
    assert.equal((await request('/refresh-pin', {}, paired)).status, 403);
    const sidecar = '/antigravity-sidecar';
    assert.equal(typeof (await (await request(sidecar)).json()).online, 'boolean');
    assert.equal((await request(sidecar, undefined, paired)).status, 403);
    assert.equal((await request(sidecar + '/conversation', { prompt: 'first message' }, paired)).status, 403);
    assert.equal((await request(sidecar + '/conversation', { prompt: 'first message' }, desktop, 'http://example.invalid')).status, 403);
    assert.equal((await request(sidecar + '/conversation', { prompt: '' })).status, 400);
    const rotation = await request('/refresh-pin', {});
    assert.equal(rotation.status, 200);
    assert.notEqual((await rotation.json()).pin, initial.pin);

    const changes = { address: '127.0.0.1', relay: 'https://relay.example.invalid', codexExe: '', computerName: 'Pip Test' };
    assert.equal((await request('', { ...changes, relay: 'https://relay.example.invalid/extra' })).status, 400);
    const saved = await request('', changes);
    assert.equal(saved.status, 200);
    assert.equal((await saved.json()).reconnect, true);
    assert.equal((await (await request()).json()).reconnect, true);
    assert.equal(JSON.parse(await readFile(settings, 'utf8')).additional, 'preserved');

    const applied = JSON.parse(await callHelper('desktop/macos/host.mjs', 'apply-connection'));
    assert.equal(applied.url, base + '/');
    desktop = applied.cookie.split(';')[0];
    const state = await (await request()).json();
    assert.equal(state.reconnect, false);
    assert.equal(state.computerName, 'Pip Test');
    const remote = await waitFor(async () => { const response = await request('/devices'); return response.ok && await response.json(); });
    assert.equal(remote.configured, true);
    assert.equal(remote.enabled, false);
    const after = JSON.parse(await readFile(join(directory, 'web-' + port + '.json'), 'utf8'));
    assert.equal(after.pid, before.pid);
    assert.notEqual(after.gatewayPid, before.gatewayPid);
    assert.equal((await request('', undefined, paired)).status, 403);
    assert.equal((await fetch(base + '/pip-settings.js')).status, 200);

    const lan = await preferredLanAddress().catch(error => {
      if (error.status !== 409) throw error;
      return null;
    });
    if (lan) {
      const reserved = createServer();
      await new Promise((resolve, reject) => {
        reserved.once('error', reject).listen(port, lan, resolve);
      });
      try {
        const url = await callHelper('desktop/session.mjs', String(port), 'enable-lan');
        const endpoint = new URL(url);
        assert.equal(endpoint.hostname, lan);
        assert.notEqual(Number(endpoint.port), port);
        assert.equal(reserved.listening, true);
        assert.equal(await callHelper('desktop/session.mjs', String(port), 'enable-lan'), url);
        const reopened = JSON.parse(await callHelper('desktop/macos/host.mjs', 'open'));
        assert.equal(reopened.url, url);

        const localCookie = reopened.cookie.split(';')[0];
        const response = await fetch(new URL('api/local-settings', url), { headers: { cookie: localCookie } });
        assert.equal(response.status, 200);
        const lanSettings = await response.json();
        assert.equal(lanSettings.url, url);
        assert.match(lanSettings.image, /^data:image\//);
        const phone = await fetch(new URL('api/pair', url), { method: 'POST',
          headers: { origin: endpoint.origin, 'content-type': 'application/json' },
          body: JSON.stringify({ pin: lanSettings.pin }) });
        assert.equal(phone.status, 200);
        const phoneCookie = phone.headers.get('set-cookie').split(';')[0];
        assert.equal((await fetch(new URL('api/local-settings', url), { headers: { cookie: phoneCookie } })).status, 403);
        const onlineStatus = cookie => fetch(new URL('api/local-settings/presence', url), { headers: { cookie } });
        const heartbeat = async (cookie, view, sequence, online) => {
          const reply = await fetch(new URL('api/presence', url), { method: 'POST',
            headers: { cookie, origin: endpoint.origin, 'content-type': 'application/json' },
            body: JSON.stringify({ viewId: view.repeat(24), sequence, online }) });
          assert.equal(reply.status, 200);
        };
        assert.equal((await onlineStatus(phoneCookie)).status, 403);
        await heartbeat(localCookie, 'a', 1, true);
        assert.deepEqual(await (await onlineStatus(localCookie)).json(), { online: 0 });
        await heartbeat(phoneCookie, 'b', 1, true);
        await heartbeat(phoneCookie, 'c', 1, true);
        assert.deepEqual(await (await onlineStatus(localCookie)).json(), { online: 1 });
        await heartbeat(phoneCookie, 'b', 2, false);
        assert.deepEqual(await (await onlineStatus(localCookie)).json(), { online: 1 });
        await heartbeat(phoneCookie, 'c', 2, false);
        assert.deepEqual(await (await onlineStatus(localCookie)).json(), { online: 0 });
        const persisted = JSON.parse(await readFile(settings, 'utf8'));
        assert.equal(persisted.listenAddress, lan);
        assert.equal(persisted.additional, 'preserved');
        assert.equal(persisted.relayOrigin, changes.relay);
        const snapshot = JSON.parse(await readFile(join(directory, 'web-' + port + '.json'), 'utf8'));
        assert.equal(snapshot.pid, before.pid);
        assert.equal(snapshot.port, Number(endpoint.port));
      } finally { await new Promise(resolve => reserved.close(resolve)); }
    }
  } catch (error) {
    if (logs) error.message += '\n' + logs;
    throw error;
  } finally {
    await callHelper('desktop/macos/host.mjs', 'shutdown').catch(() => backend.kill());
    await closed;
    await rm(directory, { recursive: true, force: true });
  }
});

test('persisted settings access stays limited to the desktop session', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'pip-local-access-'));
  try {
    const file = join(directory, 'pairing.json');
    const first = new Access(file);
    first.start('42561028');
    const session = first.desktopSession().cookie.split(';')[0];
    const paired = first.pair(first.pin).cookie.split(';')[0];
    const restored = new Access(file);
    assert.equal(restored.load(), true);
    assert.equal(restored.authenticate({ headers: { cookie: session } }).desktop, true);
    assert.equal(restored.authenticate({ headers: { cookie: paired } }).desktop, false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});
