import { existsSync, watch } from 'node:fs';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { once } from 'node:events';
import { Access, acceptsGzip, selectListener, setWebHeaders } from './access.mjs';
import { desktopControl } from './desktop-control.mjs';
import { runtimeFile } from './service-control.mjs';
import { connectTunnel, remoteConfig } from './remote.mjs';
import { startDevice } from './device.mjs';
import { TailListener, isTailAddress } from './tailscale.mjs';
import qrcode from 'qrcode-generator';
import { avatarPaths } from '../web/avatar-catalog.js';

const [address, port, socketPath] = process.argv.slice(2);
const token = process.env.PIP_GATEWAY_TOKEN;
if (!socketPath || !token || !process.connected) throw new Error('请使用 Pip 启动网页服务。');
const listener = selectListener(address);
let host;
const control = desktopControl(port, address);
const remote = await remoteConfig(port).catch(() => {
  console.error('远程配置读取失败；请检查远程入口配置文件。');
  return null;
});
let stopTunnel;
let stopDevice;
const compress = promisify(gzip);
const development = existsSync(new URL('../.git', import.meta.url));
const revisions = new Map();
const start = Date.now();
if (development) {
  watch(new URL('../web/', import.meta.url), { recursive: true, persistent: false }, (_, name) => {
    if (!name) return;
    const file = name.replaceAll('\\', '/');
    revisions.set(file, (revisions.get(file) ?? 0) + 1);
  });
}
const assets = new Map(await Promise.all([
  ['/', 'web/pip.html', 'text/html; charset=utf-8'],
  ['/chat', 'web/index.html', 'text/html; charset=utf-8'],
  ['/pip.css', 'web/pip.css', 'text/css; charset=utf-8'],
  ['/cave-workbench.css', 'web/cave-workbench.css', 'text/css; charset=utf-8'],
  ['/theme-tokens.css', 'web/theme-tokens.css', 'text/css; charset=utf-8'],
  ['/workspace.css', 'web/workspace.css', 'text/css; charset=utf-8'],
  ['/workspace.js', 'web/workspace.js', 'text/javascript; charset=utf-8'],
  ['/pip.js', 'web/pip.js', 'text/javascript; charset=utf-8'],
  ['/computers.js', 'web/computers.js', 'text/javascript; charset=utf-8'],
  ['/monster-workbench.js', 'web/monster-workbench.js', 'text/javascript; charset=utf-8'],
  ['/scene-assets.js', 'web/scene-assets.js', 'text/javascript; charset=utf-8'],
  ...['cave-room', 'workbench', ...Array.from({ length: 32 }, (_, index) => 'monster-' + String(index + 1).padStart(2, '0'))]
    .map(name => ['/scene/' + name + '.webp', 'web/scene/' + name + '.webp', 'image/webp']),
  ['/pip-forms.js', 'web/pip-forms.js', 'text/javascript; charset=utf-8'],
  ['/bot-memory.js', 'web/bot-memory.js', 'text/javascript; charset=utf-8'],
  ['/avatar-presets.js', 'web/avatar-presets.js', 'text/javascript; charset=utf-8'],
  ['/avatar-catalog.js', 'web/avatar-catalog.js', 'text/javascript; charset=utf-8'],
  ...avatarPaths.map(path => ['/' + path, 'web/' + path, 'image/png']),
  ['/pip-settings.js', 'web/pip-settings.js', 'text/javascript; charset=utf-8'],
  ['/app.js', 'web/app.js', 'text/javascript; charset=utf-8'],
  ['/reasoning-effort.js', 'web/reasoning-effort.js', 'text/javascript; charset=utf-8'],
  ['/theme.js', 'web/theme.js', 'text/javascript; charset=utf-8'],
  ['/i18n.js', 'web/i18n.js', 'text/javascript; charset=utf-8'],
  ['/en.json', 'web/en.json', 'application/json; charset=utf-8'],
  ['/message-markdown.mjs', 'web/message-markdown.mjs', 'text/javascript; charset=utf-8'],
  ['/memory-protocol.mjs', 'web/memory-protocol.mjs', 'text/javascript; charset=utf-8'],
  ['/markdown-it.mjs', 'node_modules/markdown-it/dist/browser/markdown-it.esm.min.mjs', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'web/styles.css', 'text/css; charset=utf-8'],
  ['/icons.svg', 'web/icons.svg', 'image/svg+xml'],
  ['/pip.png', 'web/pip.png', 'image/png'],
  ['/liquid.webp', 'web/liquid.webp', 'image/webp'],
  ['/fonts/geist-latin.woff2', 'web/fonts/geist-latin.woff2', 'font/woff2'],
].map(async ([url, file, type]) => {
  const path = new URL('../' + file, import.meta.url);
  if (development) return [url, { path, type }];
  const data = await readFile(path);
  const etag = 'W/"' + createHash('sha256').update(data).digest('hex') + '"';
  return [url, { type, data, etag, gzip: type.startsWith('text/') ? await compress(data) : null }];
})));

function sendAsset(req, res, asset) {
  res.setHeader('Cache-Control', asset.type.startsWith('image/') || asset.type.startsWith('font/') ? 'private, max-age=86400' : 'private, no-cache');
  res.setHeader('ETag', asset.etag);
  if (asset.gzip) res.setHeader('Vary', 'Accept-Encoding');
  if (req.headers['if-none-match']?.split(/,\s*/).includes(asset.etag)) {
    res.writeHead(304).end();
    return;
  }
  const compressed = asset.gzip && acceptsGzip(req);
  const data = compressed ? asset.gzip : asset.data;
  if (compressed) res.setHeader('Content-Encoding', 'gzip');
  res.writeHead(200, { 'Content-Type': asset.type, 'Content-Length': data.length }).end(data);
}

function error(res, status, message) {
  if (res.destroyed) return;
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
    .end(JSON.stringify({ error: message }));
}

function endToEnd(headers) {
  const result = { ...headers };
  const announced = (headers.connection ?? '').split(',').map((value) => value.trim().toLowerCase());
  for (const name of ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'proxy-authenticate',
    'upgrade', 'te', 'trailer', 'transfer-encoding', ...announced]) delete result[name];
  return result;
}

let tail;
async function serve(req, res, viaTail = false) {
  setWebHeaders(res);
  const viaTunnel = !viaTail && remote && req.headers.host === remote.hostName &&
    req.socket.remoteAddress === address && req.headers['x-pip-ingress'] === remote.token;
  const publicHost = viaTail ? req.socket.localAddress + ':' + req.socket.localPort : host;
  const accepted = viaTail ? isTailAddress(req.socket.remoteAddress) : listener.accepts(req.socket.remoteAddress);
  if (!accepted || (!viaTunnel && req.headers.host !== publicHost)) {
    return error(res, 403, '请通过配对页面显示的地址访问。');
  }
  if (viaTail && req.method !== 'GET' && req.headers.origin !== 'http://' + publicHost) {
    return error(res, 403, '请从 Tailscale 配对页面操作。');
  }
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) return error(res, 400, '地址无效。');
  const asset = req.method === 'GET' && assets.get(new URL(req.url, 'http://' + host).pathname);
  if (development && req.method === 'GET') {
    if (req.url === '/dev-revisions') {
      return res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        .end(JSON.stringify({ start, files: Object.fromEntries(revisions) }));
    }
    const entry = req.url === '/dev-reload.js'
      ? { path: new URL('./dev-reload.js', import.meta.url), type: 'text/javascript' } : asset;
    if (entry) {
      try {
        let data = await readFile(entry.path);
        if (entry.type.startsWith('text/html')) {
          data = data.toString().replace('</head>', '<script defer src="/dev-reload.js"></script></head>');
        }
        return res.writeHead(200, { 'Content-Type': entry.type, 'Cache-Control': 'no-store' }).end(data);
      } catch { return error(res, 503, '资源正在更新'); }
    }
  }
  if (asset) return sendAsset(req, res, asset);
  const tailSettings = /^\/api\/local-settings\/tailscale(?:\/(enable|disable))?$/.exec(req.url);
  if (tailSettings) {
    if (viaTail || viaTunnel || req.socket.remoteAddress !== address) return error(res, 403, '请在运行 Pip 的电脑上操作。');
    const access = new Access(runtimeFile('pairing', port));
    if (!access.load() || !access.authenticate(req)?.desktop) return error(res, 403, '请在运行 Pip 的电脑上操作。');
    const action = tailSettings[1];
    if (req.method !== (action ? 'POST' : 'GET')) return error(res, 405, '请求方法无效。');
    if (action && req.headers.origin !== 'http://' + host) return error(res, 403, '请从桌面设置操作。');
    try {
      const state = action ? await tail.refresh(action === 'enable') : tail.status();
      if (state.url) {
        const qr = qrcode(0, 'M');
        qr.addData(state.url);
        qr.make();
        state.image = qr.createDataURL(5);
      }
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(state));
    } catch { return error(res, 500, '无法保存 Tailscale 设置。'); }
  }
  if (req.url === '/api/desktop' || req.url.startsWith('/api/desktop/')) {
    const origin = viaTunnel ? 'https://' + remote.hostName : 'http://' + publicHost;
    if (req.method !== 'GET' && req.headers.origin !== origin) return error(res, 403, '请从配对页面操作。');
    try {
      const access = new Access(runtimeFile('pairing', port));
      if (!access.load() || !access.authenticate(req)) return error(res, 401, '请先输入电脑上的配对码。');
      const [status, data] = await control(req.method, req.url);
      return res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(data));
    } catch { return error(res, 503, '电脑控制暂时不可用。'); }
  }

  const headers = endToEnd(req.headers);
  delete headers['x-pip-local-desktop'];
  if (!viaTail && !viaTunnel && req.socket.remoteAddress === address) headers['x-pip-local-desktop'] = '1';
  delete headers['x-pip-device-session'];
  delete headers['x-pip-device-expiry'];
  delete headers['x-pip-ingress'];
  delete headers['x-pip-tunnel'];
  if (viaTunnel) {
    if (req.method !== 'GET' && req.headers.origin !== 'https://' + remote.hostName) {
      return error(res, 403, '请从远程配对页面发起操作。');
    }
  }
  if (viaTunnel || viaTail) {
    headers.host = host;
    headers['x-pip-tunnel'] = '1';
    if (req.method !== 'GET') headers.origin = 'http://' + host;
  }
  delete headers['x-pip-control'];
  headers['x-pip-gateway'] = token;
  headers['x-pip-peer'] = viaTail ? address : req.socket.remoteAddress;
  const upstream = request({ socketPath, headers, path: req.url, method: req.method }, (reply) => {
    const responseHeaders = endToEnd(reply.headers);
    if (viaTunnel && responseHeaders['set-cookie']) {
      responseHeaders['set-cookie'] = responseHeaders['set-cookie'].map(cookie => cookie + '; Secure');
    }
    res.writeHead(reply.statusCode, responseHeaders);
    reply.on('error', () => res.destroy());
    reply.pipe(res);
  });
  upstream.on('error', () => error(res, 502, '共享 Codex 后端暂时不可用。'));
  req.on('aborted', () => upstream.destroy());
  res.on('close', () => upstream.destroy());
  req.pipe(upstream);
}

const gateway = createServer({ requestTimeout: 30000, headersTimeout: 15000 }, serve);

process.once('disconnect', () => {
  void tail?.close();
  stopDevice?.();
  stopTunnel?.();
  gateway.close();
  gateway.closeAllConnections();
});

async function listen(preferred) {
  const ports = preferred < 65535 ? [preferred, preferred + 1, 0] : [preferred, 0];
  for (const candidate of ports) {
    if (!process.connected) return;
    try {
      const listening = once(gateway, 'listening');
      gateway.listen({ port: candidate, host: address, exclusive: true });
      await listening;
      return gateway.address()?.port;
    } catch (error) {
      if (!candidate || !['EADDRINUSE', 'EACCES'].includes(error.code)) throw error;
    }
  }
}

try {
  const boundPort = await listen(Number(port));
  if (boundPort && process.connected) {
    host = address + ':' + boundPort;
    if (remote) stopTunnel = connectTunnel(remote, address, boundPort);
    process.send({ type: 'listening', port: boundPort });
    startRelay();
    tail = new TailListener(runtimeFile('tailscale', port), boundPort, (req, res) => serve(req, res, true));
    void tail.refresh();
  }
} catch (failure) {
  console.error('网页服务启动失败 ' + (failure.code ?? failure.name));
  process.exitCode = 1;
  if (process.connected) process.disconnect();
}

function startRelay() {
  try {
    const origin = process.env.PIP_ACTIVE_RELAY;
    if (!origin) return;
    const url = new URL(origin);
    if (url.protocol !== 'https:' || url.origin !== origin) throw Error('无效的公网入口');
    stopDevice = startDevice({port,host,socketPath,gatewayToken:token,origin:url.origin,control});
  } catch (error) {
    if (error.code !== 'ENOENT') console.error('设备中继配置无效');
  }
}
