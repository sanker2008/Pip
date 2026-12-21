import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Workbench } from './lib/workbench.mjs';
import { BotMemory } from './lib/bot-memory.mjs';
import { BotSync } from './lib/bot-sync.mjs';
import { AgyConversations } from './lib/agy-conversations.mjs';
import { createAgyUsageReader } from './lib/agy-usage.mjs';
import { AgyProjects } from './lib/agy-projects.mjs';
import { Engines } from './lib/engines.mjs';
import { RunEvents } from './lib/run-events.mjs';
import { RunAlerts } from './lib/run-alerts.mjs';
import { body, json, validId } from './lib/http-json.mjs';
import { threadRoutes, validThreadId } from './lib/thread-routes.mjs';
import { workbenchRoutes } from './lib/workbench-routes.mjs';
import { parseArgs } from 'node:util';
import { Access, selectListener, setWebHeaders } from './lib/access.mjs';
import { Codex, RpcError } from './lib/codex.mjs';
import { Conversations, HttpError, publicError } from './lib/conversations.mjs';
import { Presence, computerDisplayName } from './lib/presence.mjs';
import { ImageStore } from './lib/images.mjs';
import { clearAbandonedSocket, runtimeDirectory, runtimeFile, serviceSocket, writeState } from './lib/service-control.mjs';
import { WebService } from './lib/web-service.mjs';
import { connectionSettings, manageDevices, preferredLanAddress, readConnectionSettings, relayOrigin, rememberLanAddress,
  saveConnection, setStartup, startupEnabled, testRelay } from './lib/local-settings.mjs';
import { AgySidecar } from './lib/agy-sidecar.mjs';
import { listWslDistros, listWslWorkspaces, parseWslPath } from './lib/wsl.mjs';

const agySidecar = new AgySidecar();

const { values: options } = parseArgs({
  options: {
    host: { type: 'string', default: '127.0.0.1' },
    port: { type: 'string', default: '8765' },
    workspace: { type: 'string', default: process.cwd() },
    codex: { type: 'string', default: process.env.PIP_CODEX_EXECUTABLE },
    'auto-codex': { type: 'boolean' },
  },
});
let listener = selectListener(options.host);
const port = Number(options.port);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('端口须为 1024 到 65535。');
const workspace = resolve(options.workspace);
const wslDisabledForCodex = options.codex && !options['auto-codex'] && !['codex', 'codex.exe'].includes(options.codex) && !existsSync(options.codex);
const wslDisabledForAgy = process.env.PIP_AGY_EXECUTABLE && !process.env.PIP_WSL_AGY_EXECUTABLE && !existsSync(process.env.PIP_AGY_EXECUTABLE);
let conversations;
let agyProjects;
let antigravity;
let workbench;
let presence;

// Avoid waking all WSL distros on every poll unless explicitly enabled or referenced by a project/thread/binding.
function referencedWslDistros() {
  const referenced = new Set();
  const wsParsed = parseWslPath(workspace);
  if (wsParsed?.distro) referenced.add(wsParsed.distro.toLowerCase());
  for (const distro of conversations?.activeWslDistros?.() ?? []) referenced.add(distro);
  for (const distro of antigravity?.activeWslDistros?.() ?? []) referenced.add(distro);
  for (const distro of workbench?.activeWslDistros?.() ?? []) referenced.add(distro);
  for (const project of agyProjects?.list?.() ?? []) {
    for (const root of project.roots ?? []) {
      const parsed = parseWslPath(root);
      if (parsed?.distro) referenced.add(parsed.distro.toLowerCase());
    }
  }
  return referenced;
}

async function activeWslDistros() {
  if (process.platform !== 'win32') return [];
  if (process.env.PIP_ENABLE_WSL === '1') return listWslDistros();
  const settings = await readConnectionSettings().catch(() => ({}));
  if (settings.wslEnabled === true) return listWslDistros();
  const referenced = referencedWslDistros();
  if (!referenced.size) return [];
  const installed = await listWslDistros();
  return installed.filter(distro => referenced.has(distro.toLowerCase()));
}

async function activeWslWorkspaces() {
  const allowed = new Set((await activeWslDistros()).map(distro => distro.toLowerCase()));
  if (!allowed.size) return [];
  const workspaces = await listWslWorkspaces();
  return workspaces.filter(item => allowed.has(item.distro.toLowerCase()));
}

const wslBase = process.platform === 'win32'
  ? { listDistros: activeWslDistros, listWorkspaces: activeWslWorkspaces }
  : {};
const codexWslOptions = wslDisabledForCodex ? {} : wslBase;
const agyWslOptions = wslDisabledForAgy ? {} : wslBase;
const readAgyUsage = createAgyUsageReader(workspace, agyWslOptions);
if (!(await stat(workspace)).isDirectory()) throw new Error('工作目录须是一个文件夹。');

const access = new Access(runtimeFile('pairing', port));
const initialPin = process.env.PIP_INITIAL_PIN;
delete process.env.PIP_INITIAL_PIN;
const codex = new Codex(options.codex ?? (process.platform === 'win32' ? 'codex.exe' : 'codex'), workspace, runtimeFile('desktop', port), () => access.refreshPin());
const imageStore = new ImageStore(join(runtimeDirectory, 'images'));
conversations = new Conversations(codex, workspace, imageStore, codexWslOptions);
agyProjects = new AgyProjects(runtimeFile('agy-projects', port), process.platform === 'win32' && !wslDisabledForAgy ? { listDistros: listWslDistros } : {});
antigravity = new AgyConversations({ workspace, file: runtimeFile('agy-threads', port),
  rootsForProject: id => agyProjects.get(id), listProjects: () => agyProjects.list(), imageStore, ...agyWslOptions });
const engines = new Engines({ conversations, antigravity, agyProjects });
let activeRelay = await readConnectionSettings().then(relayOrigin).catch(() => {
  console.error('无法读取中继设置');
  return '';
});
let botSync;
const maxConcurrentPerEngine = Math.max(1, Math.min(4, Number(process.env.PIP_MAX_ENGINE_CONCURRENCY) || 2));
const memory = new BotMemory({ file: runtimeFile('bot-memory', port), onChange: () => botSync?.schedulePush() });
workbench = new Workbench({ file: runtimeFile('workbench', port), engines, imageStore, workspace, memory,
  alerts: process.platform === 'win32' ? new RunAlerts(runtimeFile('run-alerts', port)) : undefined,
  onBotChange: () => botSync?.schedulePush(),
  hasActiveClients: () => (presence?.onlineCount ?? 0) > 0,
  maxConcurrentPerEngine });
botSync = new BotSync({ file: runtimeFile('bot-sync', port), workbench, memory, imageStore, getRelayOrigin: () => activeRelay });
const controlToken = randomBytes(32).toString('hex');
const gatewayToken = randomBytes(32).toString('hex');
const web = new WebService(port, gatewayToken);
let changingConnection = false;
let stopping = false;
web.on('status', ({ address, ready, port: webPort }) => {
  if (!ready && presence) {
    presence.close();
    presence = undefined;
  }
  if (ready && !presence) {
    presence = new Presence(runtimeFile('connections', port), address);
    presence.start();
    console.log('Pip 已启动 http://' + address + ':' + webPort);
    access.printPin();
  }
});
const events = new RunEvents(Object.values(engines.sources));
const routes = { engines, events, workbench, imageStore, workspace, readAgyUsage };
const deviceAction = /^(enable|disable|invite|approve\/[0-9]{6}|(?:rename|revoke)\/[a-f0-9]{16})$/;

function awaitWeb(address) {
  if (web.port && listener.address === address) return Promise.resolve(web.port);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      web.off('status', onStatus);
      reject(new HttpError(503, '新连接未能启动，请检查网卡和端口。'));
    }, 8500);
    function onStatus(state) {
      if (!state.ready || state.address !== address) return;
      clearTimeout(timer);
      web.off('status', onStatus);
      resolve(state.port);
    }
    web.on('status', onStatus);
  });
}

async function applyConnection(enableLan = false) {
  if (changingConnection) throw new HttpError(409, '上一项连接修改仍在应用。');
  changingConnection = true;
  try {
    const configured = await readConnectionSettings();
    const previous = listener;
    const previousRelay = activeRelay;
    if (enableLan && previous.address !== '127.0.0.1') {
      return { url: 'http://' + previous.address + ':' + await awaitWeb(previous.address) + '/' };
    }
    const relay = enableLan ? previousRelay : await relayOrigin(configured);
    const address = enableLan ? await preferredLanAddress() : configured.listenAddress || previous.address;
    let next;
    try { next = selectListener(address); }
    catch (error) { throw new HttpError(400, error.message); }
    if (!web.enabled || next.address !== listener.address || relay !== activeRelay) {
      web.stop();
      listener = next;
      activeRelay = relay;
      const ready = awaitWeb(next.address);
      web.start(next.address, relay);
      try {
        await ready;
        if (enableLan) rememberLanAddress(configured, next.address);
        if (relay !== previousRelay) botSync.onRelayChanged();
      }
      catch (error) {
        web.stop();
        listener = previous;
        activeRelay = previousRelay;
        web.start(previous.address, previousRelay);
        throw error;
      }
    }
    return { url: 'http://' + listener.address + ':' + await awaitWeb(listener.address) + '/' };
  } finally { changingConnection = false; }
}

async function handleLocalSettings(req, res, path) {
  if (req.headers['x-pip-local-desktop'] !== '1' || !access.authenticate(req)?.desktop) {
    throw new HttpError(403, '请在运行 Pip 的电脑上打开桌面应用。');
  }
  const action = path.slice('/api/local-settings'.length);
  if (req.method === 'GET') {
    if (action === '') return json(res, 200, await connectionSettings(listener.address, web.port, access.pin, activeRelay));
    if (action === '/presence') return json(res, 200, { online: presence?.lanOnline ?? 0 });
    if (action === '/startup') return json(res, 200, { enabled: await startupEnabled() });
    if (action === '/devices') return json(res, 200, await manageDevices(port, 'status'));
    if (action === '/antigravity-sidecar') return json(res, 200, await agySidecar.status(), { 'Cache-Control': 'no-store' });
    if (action === '/bot-sync') return json(res, 200, botSync.status(), { 'Cache-Control': 'no-store' });
    if (action === '/bot-sync/key') return json(res, 200, botSync.revealKey(), { 'Cache-Control': 'no-store' });
  }
  if (req.method === 'POST') {
    if (action === '/bot-sync/create') return json(res, 200, await botSync.create(), { 'Cache-Control': 'no-store' });
    if (action === '/bot-sync/join') return json(res, 200, await botSync.join((await body(req, 4096)).key), { 'Cache-Control': 'no-store' });
    if (action === '/bot-sync/now') return json(res, 200, await botSync.syncNow(), { 'Cache-Control': 'no-store' });
    if (action === '/bot-sync/disable') return json(res, 200, botSync.disable(), { 'Cache-Control': 'no-store' });
    if (action === '/antigravity-sidecar/conversation') {
      const { prompt } = await body(req);
      return json(res, 200, await agySidecar.create(prompt), { 'Cache-Control': 'no-store' });
    }
    const payload = await body(req, 16 * 1024);
    if (action === '') {
      if (changingConnection) throw new HttpError(409, '上一项连接修改仍在应用。');
      changingConnection = true;
      try {
        const saved = await saveConnection(payload, listener.address);
        return json(res, 200, { codexChanged: saved.codexChanged,
          reconnect: saved.address !== listener.address || saved.relay !== activeRelay });
      } finally { changingConnection = false; }
    }
    if (action === '/refresh-pin') {
      access.refreshPin();
      return json(res, 200, { pin: access.pin });
    }
    if (action === '/test-relay') return json(res, 200, await testRelay(payload.relay));
    if (action === '/startup') return json(res, 200, await setStartup(payload.enabled));
    if (action === '/antigravity-permission') {
      const { threadId, permissionId, optionId } = payload;
      if (typeof threadId !== 'string' || !threadId.startsWith('agy-') || !validThreadId.test(threadId)) {
        throw new HttpError(400, 'Antigravity 会话 ID 无效。');
      }
      if (typeof permissionId !== 'string' || !validId.test(permissionId) ||
          typeof optionId !== 'string' || !optionId.length || optionId.length > 512) {
        throw new HttpError(400, '权限请求无效，请刷新会话。');
      }
      await antigravity.respondPermission(threadId, permissionId, optionId);
      return json(res, 200, { ok: true });
    }
    const device = action.startsWith('/devices/') && action.slice('/devices/'.length);
    if (device && deviceAction.test(device)) return json(res, 200, await manageDevices(port, device, payload.name));
  }
  throw new HttpError(404, '没有此设置项。');
}

async function handle(req, res) {
  setWebHeaders(res);
  if (req.method === 'POST' && req.url === '/_control' && req.headers['x-pip-control'] === controlToken) {
    const { action, address } = await body(req);
    if (action === 'shutdown') {
      res.writeHead(204).end(stop);
      return;
    }
    if (action === 'desktop-session' && web.enabled) {
      return json(res, 200, { cookie: access.desktopSession().cookie });
    }
    if (action === 'apply-web') return json(res, 200, await applyConnection());
    if (action === 'enable-lan') return json(res, 200, await applyConnection(true));
    if (action === 'stop') {
      web.stop();
    } else if (action === 'start') {
      let next;
      try { next = selectListener(address); }
      catch (error) { throw new HttpError(400, error.message); }
      if (web.enabled && listener.address !== next.address) throw new HttpError(409, '请先停止当前网页服务。');
      listener = next;
      if (!web.enabled) {
        activeRelay = await relayOrigin(await readConnectionSettings());
        web.start(listener.address, activeRelay);
      }
    } else {
      throw new HttpError(400, '网页服务操作无效。');
    }
    res.writeHead(204).end();
    return;
  }
  if (req.headers['x-pip-gateway'] !== gatewayToken || !web.port) {
    throw new HttpError(403, '请通过 Pip 网页服务连接。');
  }
  const host = listener.address + ':' + web.port;
  const origin = 'http://' + host;
  if (!listener.accepts(req.headers['x-pip-peer']) || req.headers.host !== host) {
    throw new HttpError(403, '请通过服务启动时显示的局域网地址访问。');
  }
  if (!req.url?.startsWith('/') || req.url.startsWith('//')) throw new HttpError(400, '地址无效。');
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(req.method)) throw new HttpError(405, '此请求方式不可用。');
  if (req.method !== 'GET' && req.headers.origin !== origin) {
    throw new HttpError(403, '请从配对页面发起操作。');
  }
  const url = new URL(req.url, origin);
  const path = url.pathname;
  if (path === '/api/local-settings' || path.startsWith('/api/local-settings/')) return handleLocalSettings(req, res, path);
  if (path === '/api/pair' && req.method === 'POST') {
    const { pin } = await body(req);
    const result = access.pair(pin);
    return json(res, result.status, result.cookie ? { paired: true } : { error: result.error },
      result.cookie ? { 'Set-Cookie': result.cookie } : undefined);
  }
  const deviceSession = req.headers['x-pip-device-session'];
  const deviceExpiry = Number(req.headers['x-pip-device-expiry']);
  const session = typeof deviceSession === 'string' && /^[a-f0-9]{64}$/.test(deviceSession) &&
    Number.isSafeInteger(deviceExpiry) && deviceExpiry > Date.now()
    ? { token: deviceSession, expiry: deviceExpiry } : access.authenticate(req);
  if (!session) throw new HttpError(401, '请先输入电脑上的配对码。');

  if (path === '/api/workbench' || path.startsWith('/api/workbench/')) {
    return workbenchRoutes(req, res, url, routes);
  }
  if (req.method === 'GET' && path.startsWith('/api/images/')) {
    const name = path.slice('/api/images/'.length);
    const image = await (url.searchParams.get('thumbnail') === '1' ? imageStore.thumbnail(name) : imageStore.read(name));
    if (!image) throw new HttpError(404, '图片不存在。');
    res.writeHead(200, { 'Content-Type': image.type, 'Content-Length': image.bytes.length });
    res.end(image.bytes);
    return;
  }

  if (path === '/api/presence' && req.method === 'POST') {
    const { viewId, sequence, online } = await body(req);
    if (typeof viewId !== 'string' || !/^[0-9a-f]{24}$/.test(viewId) ||
        !Number.isSafeInteger(sequence) || sequence < 1 || typeof online !== 'boolean') {
      throw new HttpError(400, '连接状态无效。');
    }
    const lan = !session.desktop && !deviceSession && req.headers['x-pip-tunnel'] !== '1';
    presence?.touch(session.token, viewId, sequence, online, lan);
    return json(res, 200, online ? { ok: true, computerName: await computerDisplayName() } : { ok: true });
  }

  return threadRoutes(req, res, url, session, routes);
}

const server = createServer({ requestTimeout: 30_000, headersTimeout: 15_000 }, (req, res) => {
  handle(req, res).catch((error) => {
    if (error instanceof RpcError) console.error('Codex 请求失败 ' + error.method);
    else if (!(error instanceof HttpError)) console.error('请求失败 ' + error.name);
    if (res.headersSent) return res.end();
    const report = publicError(error);
    void json(res, report.status, { error: report.message, code: report.code }).catch(() => res.destroy());
  });
});

server.on('error', (error) => {
  console.error('共享服务启动失败 ' + (error.code ?? error.name));
  stop();
  process.exitCode = 1;
});
const socket = serviceSocket(port);
await clearAbandonedSocket(socket);
server.listen(socket, async () => {
  try {
    access.start(initialPin);
    // Do not spawn codex app-server eagerly on boot; publish loopback pairing metadata and connect lazily on demand.
    void codex.startMetadata().catch(() => {});
    if (stopping) return;
    antigravity.start();
    writeState(runtimeFile('service', port), {
      token: controlToken, workspace, codexOverride: options['auto-codex'] ? undefined : options.codex,
    });
    web.start(listener.address, activeRelay);
    workbench.start();
    botSync.start();
  } catch (error) {
    console.error('Codex App Server 启动失败 ' + (error.code ?? error.name));
    stop();
    process.exitCode = 1;
  }
});

function stop() {
  if (stopping) return;
  stopping = true;
  events.close();
  botSync.close();
  workbench.close();
  // A failed bind never owned the gateway or the engine's persisted sessions.
  if (!server.listening) return;
  web.close();
  codex.close();
  conversations.close();
  try { antigravity.close(); }
  finally { server.close(); }
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
