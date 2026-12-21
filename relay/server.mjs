import { createServer } from 'node:http';
import { randomBytes, createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import { avatarPaths } from '../web/avatar-catalog.js';
import { readPairingInvite, setWebHeaders } from '../lib/access.mjs';

const sockets = new Map();
const pending = new Map();
let bufferedRequests = 0;
const syncMaxBytes = 10 * 1024 * 1024;
let bufferedSync = 0;
const syncLocks = new Map();
const syncDir = process.env.PIP_RELAY_DATA_DIR ||
  (process.env.STATE_DIRECTORY ? join(process.env.STATE_DIRECTORY, 'sync') : fileURLToPath(new URL('./data/sync', import.meta.url)));
const prefix = '/link/';
const origin = new URL(process.env.PIP_RELAY_ORIGIN).origin;
const signingKey = process.env.PIP_RELAY_COOKIE_KEY;
if (!/^[a-f0-9]{64}$/.test(signingKey || '')) throw Error('Missing relay cookie signing key');
const maxRelayHosts = Math.max(1, Math.min(512, Number(process.env.PIP_RELAY_MAX_HOSTS) || 16));
const allowedHostIds = new Set(
  (process.env.PIP_RELAY_ALLOWED_HOSTS || '')
    .split(/[\s,]+/)
    .map(item => item.trim().toLowerCase())
    .filter(item => /^[a-f0-9]{32}$/.test(item)),
);
const sign = (id, grant) =>
  createHmac('sha256', signingKey)
    .update(id + grant)
    .digest('hex');
const downloadRoute = /^api\/workbench\/runs\/[a-f0-9-]+\/files\/[a-f0-9]{64}$/;
const assets = new Map();
for (const [name, file, type] of [
  ['', 'web/pip.html', 'text/html'],
  ['chat', 'web/index.html', 'text/html'],
  ['pip.css', 'web/pip.css', 'text/css'],
  ['cave-workbench.css', 'web/cave-workbench.css', 'text/css'],
  ['theme-tokens.css', 'web/theme-tokens.css', 'text/css'],
  ['workspace.css', 'web/workspace.css', 'text/css'],
  ['workspace.js', 'web/workspace.js', 'text/javascript'],
  ['pip.js', 'web/pip.js', 'text/javascript'],
  ['computers.js', 'web/computers.js', 'text/javascript'],
  ['monster-workbench.js', 'web/monster-workbench.js', 'text/javascript'],
  ['scene-assets.js', 'web/scene-assets.js', 'text/javascript'],
  ...['cave-room', 'workbench', ...Array.from({ length: 32 }, (_, index) => 'monster-' + String(index + 1).padStart(2, '0'))]
    .map(name => ['scene/' + name + '.webp', 'web/scene/' + name + '.webp', 'image/webp']),
  ['pip-forms.js', 'web/pip-forms.js', 'text/javascript'],
  ['bot-memory.js', 'web/bot-memory.js', 'text/javascript'],
  ['avatar-presets.js', 'web/avatar-presets.js', 'text/javascript'],
  ['avatar-catalog.js', 'web/avatar-catalog.js', 'text/javascript'],
  ...avatarPaths.map(path => [path, 'web/' + path, 'image/png']),
  ['pip-settings.js', 'web/pip-settings.js', 'text/javascript'],
  ['app.js', 'web/app.js', 'text/javascript'],
  ['reasoning-effort.js', 'web/reasoning-effort.js', 'text/javascript'],
  ['theme.js', 'web/theme.js', 'text/javascript'],
  ['i18n.js', 'web/i18n.js', 'text/javascript'],
  ['en.json', 'web/en.json', 'application/json'],
  ['message-markdown.mjs', 'web/message-markdown.mjs', 'text/javascript'],
  ['memory-protocol.mjs', 'web/memory-protocol.mjs', 'text/javascript'],
  ['styles.css', 'web/styles.css', 'text/css'],
  ['icons.svg', 'web/icons.svg', 'image/svg+xml'],
  ['pip.png', 'web/pip.png', 'image/png'],
  ['liquid.webp', 'web/liquid.webp', 'image/webp'],
  ['fonts/geist-latin.woff2', 'web/fonts/geist-latin.woff2', 'font/woff2'],
  ['manifest.webmanifest', 'relay/manifest.webmanifest', 'application/manifest+json'],
  ['sw.js', 'relay/sw.js', 'text/javascript'],
  ['pwa-192.png', 'relay/pwa-192.png', 'image/png'],
  ['pwa-512.png', 'relay/pwa-512.png', 'image/png'],
  [
    'markdown-it.mjs',
    'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs',
    'text/javascript',
  ],
  ['pair', 'relay/pair.html', 'text/html'],
  ['pair.js', 'relay/pair.js', 'text/javascript'],
]) {
  let data = await readFile(new URL('../' + file, import.meta.url));
  if (name === '') {
    data = data.toString('utf8').replace('</head>', [
      '  <link rel="manifest" href="./manifest.webmanifest">',
      '  <link rel="apple-touch-icon" href="./pwa-192.png">',
      '</head>',
    ].join('\n'));
  }
  assets.set(name, [data, type]);
}
const wsServer = new WebSocketServer({
  noServer: true,
  maxPayload: 256 * 1024,
  perMessageDeflate: false,
});
const hex = (n) => randomBytes(n).toString('hex');
const cookieOptions = '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=';
function readCookie(header, name) {
  return header?.split(/;\s*/).find(part => part.startsWith(name + '='))?.slice(name.length + 1);
}
const fail = (res, status, error, extra = {}) => {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error, ...extra }));
};
const isBase64 = value => typeof value === 'string' && value.length > 0 && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
function withVaultLock(vaultId, fn) {
  const prev = syncLocks.get(vaultId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  syncLocks.set(vaultId, next);
  return next.finally(() => {
    if (syncLocks.get(vaultId) === next) syncLocks.delete(vaultId);
  });
}
async function readVault(vaultId) {
  try {
    return JSON.parse(await readFile(join(syncDir, vaultId + '.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}
function matchesAuth(existing, authHash) {
  return typeof existing?.authHash === 'string' && /^[a-f0-9]{64}$/.test(existing.authHash) &&
    timingSafeEqual(authHash, Buffer.from(existing.authHash, 'hex'));
}
async function handleSync(req, res, vaultId) {
  res.setHeader('X-Pip-Sync', '1');
  res.setHeader('Cache-Control', 'no-store');
  if (req.headers.origin) return fail(res, 403, '禁止浏览器直接访问同步接口');
  if (!['GET', 'PUT'].includes(req.method)) return fail(res, 405, '请求方式无效');
  const token = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (!token) return fail(res, 401, '缺少同步凭证');
  const authHash = createHash('sha256').update(token).digest();

  if (req.method === 'GET') {
    const record = await readVault(vaultId);
    if (!record) return fail(res, 404, '同步仓尚未创建', { version: 0 });
    if (!matchesAuth(record, authHash)) return fail(res, 401, '同步密钥无效');
    const etag = '"' + record.version + '"';
    const ifNoneMatch = req.headers['if-none-match'];
    if (typeof ifNoneMatch === 'string' && ifNoneMatch.split(',').some(part =>
      part.trim().replace(/^W\//, '').replace(/^"|"$/g, '') === String(record.version))) {
      return res.writeHead(304, { ETag: etag }).end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: etag });
    return res.end(JSON.stringify({
      version: record.version, updatedAt: record.updatedAt,
      iv: record.iv, tag: record.tag, ciphertext: record.ciphertext,
    }));
  }

  const chunks = [];
  let length = 0;
  try {
    for await (const chunk of req) {
      if (length + chunk.length > syncMaxBytes) return fail(res, 413, '同步数据过大');
      if (bufferedSync + chunk.length > 24 * 1024 * 1024) return fail(res, 503, '中继繁忙');
      bufferedSync += chunk.length;
      length += chunk.length;
      chunks.push(chunk);
    }
  } finally {
    bufferedSync -= length;
  }
  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks));
  } catch {
    return fail(res, 400, '同步请求格式无效');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      !Number.isSafeInteger(body.baseVersion) || body.baseVersion < 0 ||
      !isBase64(body.iv) || Buffer.from(body.iv, 'base64').length !== 12 ||
      !isBase64(body.tag) || Buffer.from(body.tag, 'base64').length !== 16 ||
      !isBase64(body.ciphertext)) {
    return fail(res, 400, '同步载荷格式无效');
  }
  return withVaultLock(vaultId, async () => {
    const existing = await readVault(vaultId);
    let next;
    if (!existing) {
      if (body.baseVersion !== 0) return fail(res, 409, '云端同步仓不存在，请重新同步', { version: 0 });
      next = {
        version: 1, updatedAt: new Date().toISOString(), authHash: authHash.toString('hex'),
        iv: body.iv, tag: body.tag, ciphertext: body.ciphertext,
      };
    } else {
      if (!matchesAuth(existing, authHash)) return fail(res, 401, '同步密钥无效');
      if (body.baseVersion !== existing.version) {
        res.setHeader('ETag', '"' + existing.version + '"');
        return fail(res, 409, '云端已有更新版本', {
          version: existing.version, updatedAt: existing.updatedAt,
          iv: existing.iv, tag: existing.tag, ciphertext: existing.ciphertext,
        });
      }
      next = {
        version: existing.version + 1, updatedAt: new Date().toISOString(), authHash: existing.authHash,
        iv: body.iv, tag: body.tag, ciphertext: body.ciphertext,
      };
    }
    const target = join(syncDir, vaultId + '.json');
    const temporary = join(syncDir, vaultId + '.' + process.pid + '.' + hex(6) + '.tmp');
    try {
      await mkdir(syncDir, { recursive: true, mode: 0o700 });
      await writeFile(temporary, JSON.stringify(next), { mode: 0o600 });
      await rename(temporary, target);
    } catch (error) {
      if (['EACCES', 'EROFS', 'EPERM'].includes(error.code)) {
        return fail(res, 503, '中继未配置可写的同步存储目录，请检查服务器目录权限或 PIP_RELAY_DATA_DIR 配置。');
      }
      throw error;
    } finally {
      await rm(temporary, { force: true }).catch(() => {});
    }
    res.writeHead(200, { 'Content-Type': 'application/json', ETag: '"' + next.version + '"' });
    return res.end(JSON.stringify({ version: next.version, updatedAt: next.updatedAt }));
  });
}
const server = createServer({ requestTimeout: 30000 }, async (req, res) => {
  setWebHeaders(res);
  try {
    const syncMatch = /^\/link\/sync\/([a-f0-9]{64})$/.exec(req.url);
    if (syncMatch) return await handleSync(req, res, syncMatch[1]);
    const match = /^\/link\/([a-f0-9]{32})\/([^?#]*)(\?[^#]*)?$/.exec(req.url);
    if (!match) return fail(res, 404, '地址无效');
    const [, id, path, query = ''] = match;
    if (req.method === 'GET' && assets.has(path)) {
      const [file, type] = assets.get(path);
      const binary = type.startsWith('image/') || type.startsWith('font/');
      return res.writeHead(200, {
        'Content-Type': binary ? type : type + '; charset=utf-8',
        'Cache-Control': binary ? 'private, max-age=86400' : 'private, no-cache',
      }).end(file);
    }
    const claim = path === 'claim' && req.method === 'POST';
    const complete = path === 'pair/complete' && req.method === 'POST';
    if (!claim && !complete && (!/^api\/[a-z0-9/-]+(?:\.(?:jpeg|png|webp|gif))?$/.test(path) || path === 'api/pair'))
      return fail(res, 404, '地址无效');
    if (
      !['POST', 'GET', 'PATCH', 'DELETE'].includes(req.method) ||
      (req.method !== 'GET' && req.headers.origin !== origin)
    )
      return fail(res, 403, '来源无效');
    const cookieName = '__Host-pip-' + id;
    const pendingCookie = cookieName + '-pending';
    const candidate = readCookie(req.headers.cookie, pendingCookie);
    // Older pairing pages poll remote-status directly.
    const promote = complete || (path === 'api/remote-status' && req.method === 'GET' && Boolean(candidate));
    const credential = promote ? candidate : readCookie(req.headers.cookie, cookieName);
    const [saved, signature] = (credential || '').split('.');
    const grant = claim ? hex(32) : saved;
    if (!grant || !/^[a-f0-9]{64}$/.test(grant)) return fail(res, 401, '请在电脑上扫码配对');
    if (!claim && signature !== sign(promote ? 'pending:' + id : id, grant)) return fail(res, 401, '请重新配对');
    const ws = sockets.get(id);
    if (!ws) return fail(res, 503, '电脑离线，请启动 Pip');
    if (ws.jobs.size >= 32 || pending.size >= 512) return fail(res, 429, '请求过多');
    const key = hex(12);
    const job = { ws, res, claim, promote, cookieName, pendingCookie, grant, path };
    pending.set(key, job);
    ws.jobs.add(key);
    const timer = setTimeout(() => {
      if (!res.headersSent) fail(res, 504, '电脑响应超时');
    }, 50000);
    res.on('close', () => {
      clearTimeout(timer);
      pending.delete(key);
      ws.jobs.delete(key);
      if (ws.readyState === 1) ws.send(JSON.stringify({ cancel: key }));
    });
    const chunks = [];
    let length = 0;
    try {
      for await (const chunk of req) {
        if (length + chunk.length > (claim ? 1024 : 13 * 1024 * 1024)) return fail(res, 413, '请求过大');
        if (bufferedRequests + chunk.length > 24 * 1024 * 1024) return fail(res, 503, '中继繁忙');
        bufferedRequests += chunk.length;
        length += chunk.length;
        chunks.push(chunk);
      }
      if (ws.readyState !== 1 || res.destroyed) return fail(res, 503, '电脑已离线');
      if (ws.bufferedAmount > 1024 * 1024) return fail(res, 503, '电脑连接繁忙');
      const body = Buffer.concat(chunks);
      if (claim && !readPairingInvite(body)) return fail(res, 400, '配对请求格式无效。');
      ws.send(
        JSON.stringify({
          key,
          method: promote ? 'GET' : req.method,
          imageFlow: (path.startsWith('api/images/') || downloadRoute.test(path)) || undefined,
          path: promote ? '/api/remote-status' : '/' + path + query,
          grant,
          body: body.toString('base64'),
        }),
      );
    } finally {
      bufferedRequests -= length;
    }
  } catch {
    if (!res.destroyed) fail(res, 502, '中继连接中断');
  }
});
server.on('upgrade', (req, socket, head) => {
  const secret = req.headers.authorization?.match(/^Bearer ([a-f0-9]{64})$/)?.[1];
  if (req.url !== prefix + 'connect' || req.headers.origin || !secret)
    return socket.destroy();
  const id = createHash('sha256').update(secret).digest('hex').slice(0, 32);
  if (allowedHostIds.size > 0 && !allowedHostIds.has(id)) return socket.destroy();
  if (!sockets.has(id) && wsServer.clients.size >= maxRelayHosts) return socket.destroy();
  wsServer.handleUpgrade(req, socket, head, (ws) => {
    sockets.get(id)?.terminate();
    sockets.set(id, ws);
    ws.jobs = new Set();
    ws.alive = true;
    ws.on('pong', () => {
      ws.alive = true;
    });
    ws.on('error', () => ws.terminate());
    ws.on('close', () => {
      if (sockets.get(id) === ws) sockets.delete(id);
      for (const key of ws.jobs) {
        const job = pending.get(key);
        if (job) fail(job.res, 503, '电脑已离线');
      }
    });
    ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw);
        const job = pending.get(msg.key);
        if (!job || job.ws !== ws) return;
        const { res, path } = job;
        if (msg.abort) return res.destroy();
        if (msg.status) {
          const type = msg.type?.split(';')[0];
          const allowed =
            type === 'application/json' ||
            (downloadRoute.test(path) && type === 'application/octet-stream') ||
            (path === 'api/events' && type === 'text/event-stream') ||
            (path.startsWith('api/images/') && ['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(type));
          if (
            !allowed ||
            !Number.isInteger(msg.status) ||
            msg.status < 200 ||
            msg.status > 599 ||
            res.headersSent
          )
            return ws.terminate();
          if (job.claim && msg.status === 202) {
            res.setHeader('Set-Cookie', job.pendingCookie + '=' + job.grant + '.' +
              sign('pending:' + id, job.grant) + cookieOptions + '300');
          } else if (job.promote && msg.status === 200) {
            res.setHeader('Set-Cookie', [
              job.cookieName + '=' + job.grant + '.' + sign(id, job.grant) + cookieOptions + '2592000',
              job.pendingCookie + '=' + cookieOptions + '0',
            ]);
          }
          if (downloadRoute.test(path) && type === 'application/octet-stream') {
            const safe = typeof msg.disposition === 'string' && /^attachment; filename\*=UTF-8''[A-Za-z0-9%._!~-]{1,1024}$/.test(msg.disposition);
            res.setHeader('Content-Disposition', safe ? msg.disposition : 'attachment');
          }
          res.writeHead(msg.status, { 'Content-Type': type, 'X-Accel-Buffering': 'no' });
        }
        if (msg.data && res.headersSent) {
          if (res.writableLength > 1024 * 1024) return res.destroy();
          res.write(Buffer.from(msg.data, 'base64'), msg.drain && (path.startsWith('api/images/') || downloadRoute.test(path)) ? () => {
            if (ws.readyState === 1 && !res.destroyed) ws.send(JSON.stringify({ imageDrain: msg.key }));
          } : undefined);
        }
        if (msg.end) res.end();
      } catch {
        ws.terminate();
      }
    });
  });
});
setInterval(() => {
  for (const ws of wsServer.clients) {
    if (!ws.alive) ws.terminate();
    else {
      ws.alive = false;
      ws.ping();
    }
  }
}, 30000).unref();
server.listen(Number(process.env.PORT || 18776), '127.0.0.1');
