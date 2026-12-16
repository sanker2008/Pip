import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { networkInterfaces } from 'node:os';
import sharp from 'sharp';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rm, readdir, rmdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeFile, serviceSocket, writeState } from '../lib/service-control.mjs';
import { desktopControl } from '../lib/desktop-control.mjs';
import { startDevice } from '../lib/device.mjs';
import { readPairingInvite } from '../lib/access.mjs';

const exampleInvite = randomBytes(24).toString('hex');
assert.equal(readPairingInvite(Buffer.from(JSON.stringify({ invite: exampleInvite }))), exampleInvite);
for (const invalid of ['', 'null', '{}', '{"invite":42}']) assert.equal(readPairingInvite(invalid), null);

const ids = [0, 1].map(() => randomBytes(8).toString('hex'));
let origin = process.env.PIP_TEST_ORIGIN,
  relay;
const devices = [];
const original = await sharp(randomBytes(2048 * 2048 * 3), { raw: { width: 2048, height: 2048, channels: 3 } }).png().toBuffer();
const thumbnail = await sharp(original).resize(320).webp().toBuffer();
const downloadPath = 'api/workbench/runs/abcd/files/' + 'b'.repeat(64);
const imagePath = 'api/images/' + 'a'.repeat(64) + '.png';
async function until(check) {
  for (let i = 0; i < 60; i++) {
    try {
      const value = await check();
      if (value) return value;
    } catch {}
    await delay(200);
  }
  throw Error('Timed out waiting for relay or device');
}
async function checkSceneAssets(get) {
  const images = ['cave-room', 'workbench', ...Array.from({ length: 32 }, (_, index) => 'monster-' + String(index + 1).padStart(2, '0'))];
  for (const [path, type] of [
    ['liquid.webp', 'image/webp'],
    ['fonts/geist-latin.woff2', 'font/woff2'],
    ['cave-workbench.css', 'text/css'],
    ['scene-assets.js', 'text/javascript'],
    ['avatar-catalog.js', 'text/javascript'],
    ['computers.js', 'text/javascript'],
    ...images.map(name => ['scene/' + name + '.webp', 'image/webp']),
  ]) {
    const response = await get(path);
    assert.equal(response.status, 200, 'scene asset status: ' + path);
    assert.equal(response.headers.get('content-type')?.split(';')[0], type, 'scene asset MIME: ' + path);
    const expected = await readFile(new URL('../web/' + path, import.meta.url));
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(expected), 'scene asset content: ' + path);
  }
}
async function makeDevice(id) {
  const local = createServer((req, res) => {
    if (req.url === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      res.write('data: ready\n\n');
    } else if (req.url === '/' + downloadPath) {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Disposition': "attachment; filename*=UTF-8''asset.png" }).end(original);
    } else if (req.url === '/' + imagePath || req.url === '/' + imagePath + '?thumbnail=1') {
      const small = req.url.endsWith('?thumbnail=1');
      res.writeHead(200, { 'Content-Type': small ? 'image/webp' : 'image/png' }).end(small ? thumbnail : original);
    } else res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id }));
  });
  const socketPath = serviceSocket(id);
  await new Promise((resolve) => local.listen(socketPath, resolve));
  let launches = 0;
  const start = () => startDevice({ port: id, host: '127.0.0.1:8765', socketPath, gatewayToken: 'test',
    origin, control: desktopControl(id, '127.0.0.1', () => launches++, () => 'stopped') });
  const d = { id, local, stop: start() };
  devices.push(d);
  async function manager(path = '/status', body, expected = 200) {
    const { url } = JSON.parse(await readFile(runtimeFile('manager', id)));
    const u = new URL(url);
    const res = await fetch(new URL(path, u), {
      method: path === '/status' ? 'GET' : 'POST',
      body,
      headers: {
        Authorization: 'Bearer ' + u.hash.slice(1),
        origin: u.origin,
      },
    });
    assert.equal(res.status, expected);
    return res.json();
  }
  async function withWriteFailure(check) {
    const key = createHash('sha256').update(origin).digest('hex').slice(0, 16);
    const temporary = runtimeFile('device-' + key, id) + '.' + process.pid + '.tmp';
    await mkdir(temporary);
    try { await check(); } finally { await rmdir(temporary); }
  }
  await until(() => manager());
  await manager('/enable');
  await until(async () => (await manager()).online);
  const invite = await manager('/invite');
  const url = new URL(invite.url);
  const base = new URL('./', url);
  const claim = (inviteUrl = url, currentCookie = '') =>
    fetch(new URL('claim', base), {
      method: 'POST',
      headers: { origin, cookie: currentCookie, 'content-type': 'application/json' },
      body: JSON.stringify({ invite: inviteUrl.hash.slice(1) }),
    });
  const response = await claim();
  assert.equal(response.status, 202);
  const candidate = response.headers.get('set-cookie').split(';')[0];
  assert.match(candidate.split('=')[0], /-pending$/);
  let cookie = candidate;
  const finish = credentials => fetch(new URL('pair/complete', base), {
    method: 'POST', headers: { origin, cookie: credentials },
  });
  assert.equal((await claim()).status, 403);
  const get = (path, other = cookie) => fetch(new URL(path, base), { headers: { cookie: other } });
  assert.equal((await get('api/threads')).status, 401);
  const command = action => fetch(new URL('api/desktop/' + action, base), {
    method: 'POST', headers: { origin, cookie, 'content-type': 'application/json' }, body: '{}',
  });
  assert.equal((await command('restart')).status, 401);
  const { code } = await response.json();
  await withWriteFailure(async () => {
    await manager('/approve/' + code, undefined, 500);
    assert.equal((await manager()).phones.length, 0);
    assert.equal((await finish(candidate)).status, 401);
  });
  const approved = await manager('/approve/' + code);
  assert.equal(approved.phones[0].lastSeenAt, null);
  const renamed = await manager('/rename/' + approved.phones[0].id, '备用手机');
  assert.equal(renamed.phones[0].name, '备用手机');
  assert.equal(renamed.phones[0].lastSeenAt, null);
  const firstContact = Date.now();
  const completed = await finish(candidate);
  assert.equal(completed.status, 200);
  const [active, cleared] = completed.headers.getSetCookie();
  cookie = active.split(';')[0];
  assert.match(cleared, /-pending=;.*Max-Age=0/);
  assert.equal((await (await get('api/threads')).json()).id, id);
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
    const route = new URL('api/workbench/bots/test', base);
    const forwarded = await fetch(route, { method, headers: { origin, cookie } });
    assert.equal(forwarded.status, 200);
    assert.equal((await forwarded.json()).id, id);
    if (method !== 'GET') assert.equal((await fetch(route, { method, headers: { cookie } })).status, 403);
  }
  const workbenchPage = await (await get('')).text();
  const chatPage = await (await get('chat')).text();
  for (const page of [workbenchPage,chatPage]) {
    assert.match(page, /id="workspace-nav"/);
    assert.match(page, /href="\.\/workspace\.css"/);
  }
  assert.match(chatPage, /id="send"/);
  assert.equal((await get('workspace.css')).status,200);
  assert.equal((await get('workspace.js')).status,200);
  const monsterWorkbench = await get('monster-workbench.js');
  assert.equal(monsterWorkbench.status,200);
  assert.match(monsterWorkbench.headers.get('content-type'),/^text\/javascript\b/);
  assert.equal(await monsterWorkbench.text(),await readFile(new URL('../web/monster-workbench.js',import.meta.url),'utf8'));
  assert.equal((await (await get('en.json')).json())['工作台'], 'Workbench');
  for (const name of ['i18n.js', 'bot-memory.js', 'memory-protocol.mjs', 'reasoning-effort.js']) {
    const asset = await get(name);
    assert.equal(asset.status, 200);
    assert.match(asset.headers.get('content-type'), /^text\/javascript\b/);
    assert.equal(await asset.text(), await readFile(new URL('../web/' + name, import.meta.url), 'utf8'));
  }
  assert.equal((await get('pip-settings.js')).status,200);
  assert.equal((await get('api/local-settings')).status,404);
  const seen = (await manager()).phones[0].lastSeenAt;
  assert.ok(seen >= firstContact && seen <= Date.now());
  const secondInvite = await manager('/invite');
  const second = await claim(new URL(secondInvite.url), cookie);
  assert.equal(second.status, 202);
  const secondCandidate = second.headers.get('set-cookie').split(';')[0];
  assert.equal(secondCandidate.split('=')[0], candidate.split('=')[0]);
  const both = cookie + '; ' + secondCandidate;
  assert.equal((await finish(both)).status, 401);
  assert.equal((await get('api/threads', both)).status, 200);
  await manager('/invite'); // Supersede the unfinished pairing.
  assert.equal((await get('api/threads', both)).status, 200);
  await withWriteFailure(async () => {
    await manager('/disable', undefined, 500);
    assert.equal((await manager()).enabled, true);
    await manager('/revoke/' + approved.phones[0].id, undefined, 500);
    assert.equal((await manager()).phones.length, 1);
    assert.equal((await get('api/threads')).status, 200);
  });
  const desktopStatus = async () => (await get('api/desktop')).json();
  assert.deepEqual(await desktopStatus(), { state: 'idle', desktop: 'stopped' });
  const shared = runtimeFile('desktop', id);
  writeState(shared, { pid: process.pid, desktop: 1 });
  assert.equal((await desktopStatus()).desktop, 'stopped');
  writeState(runtimeFile('web', id), { pid: process.pid });
  assert.equal((await desktopStatus()).desktop, 'connected');
  writeState(shared, { pid: process.pid, desktop: 0 });
  assert.equal((await desktopStatus()).desktop, 'stopped');
  for (const action of ['start', 'restart']) {
    const [one, two] = await Promise.all([command(action), command(action)]);
    assert.equal(one.status, 202);
    const job = await one.json();
    assert.equal(job.action, action);
    assert.equal((await two.json()).id, job.id);
    assert.equal((await desktopStatus()).state, 'running');
    writeState(runtimeFile('desktop-result', id), { id: job.id, code: action === 'start' ? 28 : 25 });
    const status = await desktopStatus();
    assert.equal(status.state, action === 'start' ? 'done' : 'error');
    if (action === 'start') assert.equal(status.message, 'Codex 桌面已启动。');
    assert.equal(status.desktop, 'stopped');
  }
  assert.equal(launches, 2);
  Object.assign(d, { manager, get, cookie, phone: approved.phones[0].id, start });
  return d;
}
try {
  if (!origin) {
    const reservation = createServer();
    await new Promise((r) => reservation.listen(0, '127.0.0.1', r));
    const port = reservation.address().port;
    await new Promise((r) => reservation.close(r));
    origin = 'http://127.0.0.1:' + port;
    relay = spawn(process.execPath, ['relay/server.mjs'], {
      env: {
        ...process.env,
        PORT: String(port),
        PIP_RELAY_COOKIE_KEY: randomBytes(32).toString('hex'),
        PIP_RELAY_ORIGIN: origin,
      },
      stdio: 'inherit',
    });
  }
  await until(async () => (await fetch(origin + '/link/' + '0'.repeat(32) + '/')).ok);
  const a = await makeDevice(ids[0]),
    b = await makeDevice(ids[1]);
  await checkSceneAssets(a.get);
  async function checkImages(get) {
    const response = await get(imagePath);
    assert.equal(response.status, 200);
    await delay(300); // A mobile reader may stall before consuming a large original.
    assert.ok(Buffer.from(await response.arrayBuffer()).equals(original));
    const preview = await get(imagePath + '?thumbnail=1');
    assert.equal(preview.headers.get('content-type'), 'image/webp');
    assert.ok(Buffer.from(await preview.arrayBuffer()).equals(thumbnail));
  }
  assert.equal((await a.get(imagePath, '')).status, 401);
  await checkImages(a.get);
  const download = await a.get(downloadPath);
  assert.equal(download.headers.get('content-disposition'), "attachment; filename*=UTF-8''asset.png");
  assert.ok(Buffer.from(await download.arrayBuffer()).equals(original));
  const lan = Object.values(networkInterfaces()).flat().find(n => n.family === 'IPv4' &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(n.address))?.address ?? '127.0.0.1';
  const reservation = createServer();
  await new Promise(resolve => reservation.listen(0, lan, resolve));
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  const gateway = fork(new URL('../lib/web-gateway.mjs', import.meta.url), [lan, String(port), serviceSocket(a.id)],
    { env: { ...process.env, PIP_GATEWAY_TOKEN: 'test' } });
  try {
    await until(async () => (await fetch('http://' + lan + ':' + port + '/')).ok);
    const monsterModule = await fetch('http://' + lan + ':' + port + '/monster-workbench.js');
    assert.equal(monsterModule.status,200);
    assert.match(monsterModule.headers.get('content-type'),/^text\/javascript\b/);
    assert.equal(await monsterModule.text(),await readFile(new URL('../web/monster-workbench.js',import.meta.url),'utf8'));
    const catalog = await fetch('http://' + lan + ':' + port + '/en.json');
    assert.equal((await catalog.json())['界面语言'], 'Interface language');
    for (const name of ['i18n.js', 'bot-memory.js', 'memory-protocol.mjs', 'reasoning-effort.js']) {
      const asset = await fetch('http://' + lan + ':' + port + '/' + name);
      assert.equal(asset.status, 200);
      assert.match(asset.headers.get('content-type'), /^text\/javascript\b/);
      assert.equal(await asset.text(), await readFile(new URL('../web/' + name, import.meta.url), 'utf8'));
    }
    await checkSceneAssets(path => fetch('http://' + lan + ':' + port + '/' + path));
    await checkImages(path => fetch('http://' + lan + ':' + port + '/' + path));
  } finally {
    const done = once(gateway, 'exit');
    gateway.disconnect();
    await done;
  }
  console.log('PASS: LAN gateway and paired relay delivered identical large PNG and WebP thumbnail bytes');
  const forged = b.cookie.split('=')[0] + '=' + a.cookie.split('=')[1];
  assert.equal((await b.get('api/threads', forged)).status, 401);
  const stream = await a.get('api/events');
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /ready/);
  await a.manager('/revoke/' + a.phone);
  const ended = await Promise.race([
    reader.read().then(
      (v) => v.done,
      () => true,
    ),
    delay(3000).then(() => false),
  ]);
  assert.equal(ended, true, 'revocation must close an open stream');
  await until(async () => (await a.get('api/threads')).status === 401);
  assert.equal((await (await b.get('api/threads')).json()).id, b.id);
  const savedSeen = (await b.manager('/disable')).phones[0].lastSeenAt;
  await until(async () => (await b.get('api/threads')).status === 503);
  b.stop();
  b.stop = b.start();
  await until(() => b.manager());
  await b.manager('/enable');
  const savedPhone = (await b.manager()).phones[0];
  assert.equal(savedPhone.name, '备用手机');
  assert.equal(savedPhone.lastSeenAt, savedSeen);
  assert.equal((await b.manager('/rename/' + b.phone, '')).phones[0].name, '');
  await until(async () => (await b.get('api/threads')).status === 200);
  console.log(
    'PASS: two devices, single-use invitations, explicit approval, tenant isolation, SSE revocation, restart',
  );
} finally {
  for (const d of devices) {
    d.stop();
    d.local.closeAllConnections();
    d.local.close();
  }
  relay?.kill();
  const dir = new URL('../.runtime/', import.meta.url);
  for (const file of await readdir(dir))
    if (ids.some((id) => file.endsWith('-' + id + '.json')))
      await rm(new URL(file, dir), { force: true });
}
