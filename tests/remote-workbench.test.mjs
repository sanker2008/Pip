import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomBytes } from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as netServer, connect } from 'node:net';
import { createServer as tlsServer } from 'node:tls';
import { request as httpsRequest } from 'node:https';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';

async function port() {
  const server = netServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function waitFor(check) {
  for (let i = 0; i < 80; i++) {
    try { const value = await check(); if (value) return value; } catch {}
    await delay(125);
  }
  throw Error('Timed out waiting for test service');
}

test('a paired HTTPS device manages the real Pip workbench and sees local changes; revocation closes access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-https-'));
  const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
  const children = [];
  const sockets = new Set();
  const relayPort = await port(), webPort = await port();
  let proxy;
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode !== null || child.signalCode) continue;
      const done = once(child, 'exit'); child.kill(); await done;
    }
    for (const socket of sockets) socket.destroy();
    if (proxy) await new Promise(resolve => proxy.close(resolve));
    await rm(dir, { recursive:true, force:true, maxRetries:5, retryDelay:100 });
  });
  await writeFile(join(dir,'openssl.cnf'), '[req]\ndistinguished_name=dn\nx509_extensions=cert\nprompt=no\n[dn]\nCN=localhost\n[cert]\nsubjectAltName=IP:127.0.0.1\nbasicConstraints=critical,CA:TRUE\n');
  execFileSync('openssl', ['req','-new','-x509','-newkey','rsa:2048','-nodes','-days','1','-config',join(dir,'openssl.cnf'),
    '-keyout',key,'-out',cert], { stdio:'ignore' });
  const ca = await readFile(cert);
  proxy = tlsServer({ key:await readFile(key), cert:ca }, front => {
    const back = connect(relayPort, '127.0.0.1');
    for (const socket of [front,back]) { sockets.add(socket); socket.once('close',() => sockets.delete(socket)); }
    front.on('error', () => back.destroy()); back.on('error', () => front.destroy());
    front.on('close', () => back.destroy()); back.on('close', () => front.destroy());
    front.pipe(back).pipe(front);
  }).listen(0,'127.0.0.1');
  await once(proxy, 'listening');
  const origin = 'https://127.0.0.1:' + proxy.address().port;
  const base = 'http://127.0.0.1:' + webPort;
  const env = { ...process.env, PIP_RUNTIME_DIR:dir, NODE_EXTRA_CA_CERTS:cert, PIP_AGY_EXECUTABLE:join(dir,'offline-agy') };
  await writeFile(join(dir,'settings.json'), JSON.stringify({ relayOrigin:origin }));
  children.push(spawn(process.execPath,['relay/server.mjs'],{ stdio:'ignore', env:{ ...env,
    PORT:String(relayPort), PIP_RELAY_ORIGIN:origin, PIP_RELAY_COOKIE_KEY:randomBytes(32).toString('hex') } }));
  children.push(spawn(process.execPath,['--import','./tests/fixtures/tail-network.mjs','server.mjs','--workspace',dir,'--port',String(webPort),'--codex',join(dir,'offline-codex')],{env,stdio:'ignore'}));
  const manager = new URL((await waitFor(async () => JSON.parse(await readFile(join(dir,'manager-' + webPort + '.json'))))).url);
  const manage = async path => {
    const res = await fetch(new URL(path,manager),{method:path==='/status'?'GET':'POST',headers:{
      Origin:manager.origin, Authorization:'Bearer ' + manager.hash.slice(1) }});
    assert.equal(res.status,200); return res.json();
  };
  await manage('/enable');
  await waitFor(async () => (await manage('/status')).online);
  const invite = new URL((await manage('/invite')).url);
  const prefix = new URL('./', invite);
  let cookie = '';
  const remote = (path,method='GET',body) => new Promise((resolve,reject) => {
    const req = httpsRequest(new URL(path,prefix),{method,ca,headers:{ Origin:origin,Cookie:cookie,'Content-Type':'application/json' }},res => {
      const chunks=[];
      res.on('data', chunk=>chunks.push(chunk)).on('error',reject).on('end',()=>{
        const bytes = Buffer.concat(chunks), type = res.headers['content-type'];
        resolve({ status:res.statusCode, cookies:res.headers['set-cookie'], type,
          data:type?.startsWith('image/') ? bytes : JSON.parse(bytes) });
      });
    });
    req.on('error',reject).end(body===undefined?undefined:JSON.stringify(body));
  });
  assert.equal((await remote('api/workbench')).status,401);
  const quotaPath = 'api/workbench/antigravity-usage';
  const activityPath = 'api/workbench/activity';
  assert.equal((await remote(activityPath)).status, 401);
  assert.equal((await remote(quotaPath)).status,401);
  const claim = await remote('claim','POST',{invite:invite.hash.slice(1)}); assert.equal(claim.status,202);
  cookie = claim.cookies[0].split(';')[0];
  const approved = await manage('/approve/' + claim.data.code);
  const paired = await remote('pair/complete','POST'); assert.equal(paired.status,200);
  cookie = paired.cookies[0].split(';')[0];
  const quota = await remote(quotaPath);
  assert.equal(quota.status,503);
  assert.match(quota.data.error, /安装 Antigravity CLI/);
  const desktopToken = execFileSync(process.execPath, ['desktop/session.mjs', String(webPort)], { env, encoding: 'utf8' }).trim();
  async function toggleTail(action) {
    const response = await fetch(base + '/api/local-settings/tailscale/' + action, {
      method: 'POST', headers: { origin: base, cookie: 'pip_session=' + desktopToken },
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  assert.equal((await toggleTail('enable')).url, 'http://100.64.1.2:' + webPort + '/');
  assert.equal((await remote('api/workbench')).status, 200);
  assert.equal((await toggleTail('disable')).enabled, false);
  assert.equal((await remote('api/workbench')).status, 200);
  const png = await sharp({ create: { width: 40, height: 40, channels: 3, background: '#2d6ddd' } }).png().toBuffer();
  const avatar = 'data:image/png;base64,' + png.toString('base64');
  const created = await remote('api/workbench/bots','POST',{name:'编辑',avatar,avatarBackground:'#A1B2C3'}); assert.equal(created.status,200);
  assert.equal(created.data.avatarBackground,'#a1b2c3');
  assert.deepEqual((await remote(activityPath)).data, { running: 0, queued: 0, waiting: 0 });
  const avatarRoute = '.' + created.data.avatarUrl;
  const image = await remote(avatarRoute);
  assert.equal(image.status,200);
  assert.equal(image.type,'image/webp');
  assert.equal((await sharp(image.data).metadata()).width,40);
  const route = 'api/workbench/bots/' + created.data.id;
  const memoryRoute = route + '/memory';
  const memoryView = await remote(memoryRoute);
  assert.equal(memoryView.status, 200);
  assert.deepEqual(memoryView.data.entries, []);
  assert.equal(memoryView.data.stats.active, 0);
  const memoryExport = await remote(memoryRoute + '/export');
  assert.equal(memoryExport.status, 200);
  assert.equal(memoryExport.data.format, 'pip-bot-memory');
  assert.equal((await remote(memoryRoute + '/import', 'POST', { bundle: memoryExport.data })).status, 200);
  assert.equal((await remote(memoryRoute + '/import', 'POST', { bundle: {}, mapping: null })).status, 400);
  assert.equal((await remote(memoryRoute + '/missing', 'PATCH', { text: 'invalid ID' })).status, 404);
  assert.equal((await remote(route,'PATCH',{name:'编剧'})).data.name,'编剧');
  const { pin } = JSON.parse(await readFile(join(dir,'pairing-' + webPort + '.json')));
  const lanPair = await fetch(base+'/api/pair',{method:'POST',headers:{Origin:base,'Content-Type':'application/json'},body:JSON.stringify({pin})});
  const lanCookie = lanPair.headers.getSetCookie()[0].split(';')[0];
  const local = await fetch(base+'/api/workbench',{headers:{Cookie:lanCookie}}).then(r=>r.json());
  assert.equal(local.bots[0].name,'编剧');
  assert.equal(local.bots[0].avatarUrl,created.data.avatarUrl);
  assert.equal(local.bots[0].avatarBackground,'#a1b2c3');
  assert.equal((await remote(route,'PATCH',{avatarBackground:'#123456'})).data.avatarBackground,'#123456');
  assert.equal((await remote(route,'PATCH',{avatarBackground:'red'})).status,400);
  assert.equal((await remote(route,'PATCH',{avatarBackground:null})).data.avatarBackground,null);
  assert.equal((await remote(route,'PATCH',{avatar:null})).data.avatarUrl,null);
  assert.equal((await remote('api/workbench/tasks','POST',{botId:created.data.id,title:'每日剧本',prompt:'写剧本',
    schedule:{kind:'daily',time:'23:59'},enabled:false})).status,200);
  assert.equal((await remote(route,'DELETE')).status,200);
  assert.equal((await remote('api/workbench')).data.bots.length,0);
  await manage('/revoke/'+approved.phones[0].id);
  assert.equal((await remote(activityPath)).status, 401);
  assert.equal((await remote('api/workbench')).status,401);
});
