import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { homedir } from 'node:os';
import { deliverables, openDeliverable } from './lib/deliverables.mjs';
import { Workbench } from './lib/workbench.mjs';
import { BotMemory, maxMemoryBundleBytes } from './lib/bot-memory.mjs';
import { BotSync } from './lib/bot-sync.mjs';
import { AgyConversations } from './lib/agy-conversations.mjs';
import { createAgyUsageReader } from './lib/agy-usage.mjs';
import { AgyProjects } from './lib/agy-projects.mjs';
import { botEngine, threadEngine } from './lib/engines.mjs';
import { parseArgs, promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { Access, acceptsGzip, selectListener, setWebHeaders } from './lib/access.mjs';
import { Codex, RpcError } from './lib/codex.mjs';
import { Conversations, HttpError, publicError, recentLimits } from './lib/conversations.mjs';
import { Presence, computerDisplayName } from './lib/presence.mjs';
import { ImageStore, imageCount, imageLimit, imageRequestLimit } from './lib/images.mjs';
import { clearAbandonedSocket, runtimeDirectory, runtimeFile, serviceSocket, writeState } from './lib/service-control.mjs';
import { WebService } from './lib/web-service.mjs';
import { connectionSettings, manageDevices, preferredLanAddress, readConnectionSettings, relayOrigin, rememberLanAddress,
  saveConnection, setStartup, startupEnabled, testRelay } from './lib/local-settings.mjs';
import { AgySidecar } from './lib/agy-sidecar.mjs';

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
const readAgyUsage = createAgyUsageReader(workspace);
if (!(await stat(workspace)).isDirectory()) throw new Error('工作目录须是一个文件夹。');

const compress = promisify(gzip);
const access = new Access(runtimeFile('pairing', port));
const initialPin = process.env.PIP_INITIAL_PIN;
delete process.env.PIP_INITIAL_PIN;
const codex = new Codex(options.codex ?? (process.platform === 'win32' ? 'codex.exe' : 'codex'), workspace, runtimeFile('desktop', port), () => access.refreshPin());
const imageStore = new ImageStore(join(runtimeDirectory, 'images'));
const conversations = new Conversations(codex, workspace, imageStore);
const agyProjects = new AgyProjects(runtimeFile('agy-projects', port));
const antigravity = new AgyConversations({ workspace, file: runtimeFile('agy-threads', port),
  rootsForProject: id => agyProjects.get(id), listProjects: () => agyProjects.list(), imageStore });
const runner = engine => engine === 'antigravity' ? antigravity : conversations;
let activeRelay = await readConnectionSettings().then(relayOrigin).catch(() => {
  console.error('无法读取中继设置');
  return '';
});
let botSync;
const memory = new BotMemory({ file: runtimeFile('bot-memory', port), onChange: () => botSync?.schedulePush() });
const workbench = new Workbench({ file: runtimeFile('workbench', port), conversations, antigravity, agyProjects, imageStore, workspace, memory, onBotChange: () => botSync?.schedulePush() });
botSync = new BotSync({ file: runtimeFile('bot-sync', port), workbench, memory, imageStore, getRelayOrigin: () => activeRelay });
const controlToken = randomBytes(32).toString('hex');
const gatewayToken = randomBytes(32).toString('hex');
const web = new WebService(port, gatewayToken);
let changingConnection = false;
let presence;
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
const streams = new Set();
const changes = new Set();
let changeTimer;

function writeEvent(stream, name, value) {
  if (stream.expiry <= Date.now()) {
    stream.res.end();
    return;
  }
  if (stream.res.writableNeedDrain) {
    return false;
  }
  const data = 'event: ' + name + '\ndata: ' + JSON.stringify(value) + '\n\n';
  stream.res.write(data);
  return true;
}

function visibleRun(run, desktop) {
  if (!run?.permission || desktop) return run;
  return { ...run, permission: { id: run.permission.id, options: [] } };
}

function writeRun(stream) {
  if (stream.res.writableNeedDrain) {
    stream.needsRun = true;
    return;
  }
  const run = visibleRun(stream.runner.run(stream.id), stream.desktop);
  const previous = stream.run;
  if (!stream.incremental || !run || previous?.key !== run.key) {
    if (writeEvent(stream, 'run', run)) stream.run = run;
    return;
  }

  const { key, messages, ...fields } = run;
  const changed = Object.fromEntries([...new Set([...Object.keys(fields), ...Object.keys(previous)])]
    .filter(field => field !== 'key' && field !== 'messages' && fields[field] !== previous[field])
    .map(field => [field, fields[field] ?? null]));
  const known = new Map(previous.messages.map((message) => [message.id, message]));
  const updates = [];
  for (const message of messages) {
    const before = known.get(message.id);
    if (before === message) continue;
    if (before && message.text.startsWith(before.text)) {
      const { text, ...metadata } = message;
      updates.push({ ...metadata, append: text.slice(before.text.length) });
    } else {
      updates.push(message);
    }
  }
  if (!updates.length && !Object.keys(changed).length) return;
  if (writeEvent(stream, 'run-patch', { key, fields: changed, updates })) stream.run = run;
}

function queueChange(id) {
  changes.add(id);
  if (changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = undefined;
    for (const stream of streams) {
      if (changes.has(stream.id)) writeRun(stream);
    }
    changes.clear();
  }, 100);
}
conversations.on('changed', queueChange);
antigravity.on('changed', queueChange);

const heartbeat = setInterval(() => {
  for (const stream of streams) writeEvent(stream, 'heartbeat', null);
}, 15_000);
heartbeat.unref();

const follow = setInterval(() => {
  for (const id of new Set([...streams].map((stream) => stream.id))) {
    void runner(threadEngine(id)).follow(id).catch(() => {});
  }
}, 2_000);
follow.unref();

async function json(res, status, data, headers) {
  let output = Buffer.from(JSON.stringify(data));
  if (output.length >= 1024 && acceptsGzip(res.req)) {
    const compressed = await compress(output).catch(() => output);
    if (compressed.length < output.length) {
      output = compressed;
      res.setHeader('Content-Encoding', 'gzip');
    }
  }
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': output.length,
    Vary: 'Accept-Encoding', ...headers,
  });
  res.end(output);
}

async function body(req, limit = 64 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, '请求须使用 JSON。');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, '请求内容太长。');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, '请求内容无效。');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '请求内容无效。');
  return value;
}

function input(value, limit, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new HttpError(400, label + '须为 1 至 ' + limit + ' 个字符。');
  }
  return value.trim();
}

function messageInput({ text = '', images = [] }) {
  if (typeof text !== 'string' || text.length > 16_000) {
    throw new HttpError(400, '消息最多可输入 16000 个字符。');
  }
  if (!Array.isArray(images) || images.length > imageCount) throw new HttpError(400, '每条消息最多发送 3 张图片。');
  const attachments = images.map((url) => {
    const image = imageStore.store(url);
    if (!image) throw new HttpError(400, '请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
    return image;
  });
  if (!text.trim() && !attachments.length) throw new HttpError(400, '请输入消息或添加图片。');
  return [text.trim(), attachments];
}

const idPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
const threadPattern = '(?:agy-)?' + idPattern;
const idRoute = new RegExp('^/api/threads/(' + threadPattern + ')(?:/(models|rename|archive|restore|send|stop|steer))?$');
const validId = new RegExp('^' + idPattern + '$');
const validThreadId = new RegExp('^' + threadPattern + '$');
const queryEngine = url => botEngine(url.searchParams.get('engine') ?? undefined);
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

  const fileRoute = /^\/api\/workbench\/runs\/([a-f0-9-]+)\/files(?:\/([a-f0-9]{64}))?$/.exec(path);
  if (req.method === 'GET' && fileRoute) {
    const state = workbench.snapshot();
    const run = state.runs.find(row => row.id === fileRoute[1]);
    if (!run) throw new HttpError(404, '找不到这次执行。');
    const cwd = run.cwd || state.bindings.find(row => row.threadId === run.threadId)?.cwd;
    let roots = [cwd];
    const engine = botEngine(run.engine);
    if (run.projectId) {
      const project = engine === 'antigravity' ? agyProjects.get(run.projectId) :
        (await conversations.projects().catch(() => [])).find(item => item.id === run.projectId);
      if (project) roots = project.roots;
    }
    if (engine === 'codex') roots = [...roots, join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images')];
    const files = await deliverables(run.result, cwd, roots);
    if (!fileRoute[2]) return json(res, 200, { files: files.map(({ id, name, size }) => ({ id, name, size })) });
    const file = files.find(item => item.id === fileRoute[2]);
    const handle = file && await openDeliverable(file).catch(() => null);
    if (!handle) throw new HttpError(404, '文件已移动或更新，请重新打开运行记录。');
    const filename = encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size,
      'Content-Disposition': "attachment; filename*=UTF-8''" + filename });
    await pipeline(handle.createReadStream(), res);
    return;
  }
  if (path === '/api/workbench/antigravity-usage' && req.method === 'GET') {
    return json(res, 200, await readAgyUsage(), { 'Cache-Control': 'no-store' });
  }
  if (path === '/api/workbench/catalog' && req.method === 'GET') {
    return json(res, 200, await runner(queryEngine(url)).catalog(url.searchParams.get('cwd') || workspace));
  }
  if (path === '/api/workbench' || path.startsWith('/api/workbench/')) {
    const canUploadAvatar = (req.method === 'POST' && path === '/api/workbench/bots') ||
      (req.method === 'PATCH' && /^\/api\/workbench\/bots\/[\w-]+$/.test(path));
    const sendingRoomMessage = req.method === 'POST' && /^\/api\/workbench\/rooms\/[\w-]+\/messages$/.test(path);
    const importingMemory = req.method === 'POST' && /^\/api\/workbench\/bots\/[\w-]+\/memory\/import$/.test(path);
    const limit = importingMemory ? maxMemoryBundleBytes + 64 * 1024 :
      sendingRoomMessage ? imageRequestLimit : 256 * 1024 + (canUploadAvatar ? imageLimit * 4 / 3 : 0);
    const data = ['POST', 'PATCH'].includes(req.method) ? await body(req, limit) : {};
    return json(res, 200, await workbench.request(req.method, path, data) ?? {});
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

  if (path === '/api/events' && req.method === 'GET') {
    const id = url.searchParams.get('id');
    if (!validThreadId.test(id ?? '')) throw new HttpError(400, '会话 ID 无效。');
    if (streams.size >= 24) throw new HttpError(503, '实时连接过多，请关闭多余的页面。');
    const source = runner(threadEngine(id));
    const stream = { id, res, runner: source, expiry: session.expiry, incremental: url.searchParams.get('incremental') === '1',
      desktop: session.desktop && req.headers['x-pip-local-desktop'] === '1' };
    streams.add(stream);
    res.on('close', () => {
      streams.delete(stream);
      if (![...streams].some((other) => other.id === id)) void source.release(id).catch(() => {});
    });
    res.on('drain', () => {
      if (!stream.needsRun) return;
      stream.needsRun = false;
      writeRun(stream);
    });
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n\n');
    writeRun(stream);
    void source.follow(id).catch(() => {});
    return;
  }
  if (path === '/api/threads' && req.method === 'GET') {
    const archived = url.searchParams.get('archived') === '1';
    const paged = url.searchParams.get('paged') === '1';
    const requested = Number(url.searchParams.get('limit') ?? (paged ? 50 : 20));
    const page = { limit: requested, cursor: url.searchParams.get('cursor') };
    if (!paged && !archived && !recentLimits.includes(requested)) throw new HttpError(400, '请选择受支持的会话数量。');
    let result;
    if (queryEngine(url) === 'antigravity') {
      if (archived) throw new HttpError(405, 'Antigravity 会话暂不支持归档。');
      result = paged ? await antigravity.listPage(page) : await antigravity.list(requested);
    } else {
      result = paged ? await conversations.listPage(archived, page) : await conversations.list(archived, archived ? 20 : requested);
    }
    return json(res, 200, { ...result, threads: result.threads.map(thread => {
      const bot = workbench.botForThread(thread.id);
      return bot ? { ...thread, botName: bot.name } : thread;
    }) });
  }
  if (path === '/api/projects' && req.method === 'POST') {
    const data = await body(req);
    const name = input(data.name, 120, '项目名称');
    const project = queryEngine(url) === 'antigravity' ? await agyProjects.create({ name, roots: data.roots }) :
      await conversations.createProject(name, data.roots, input(data.idempotencyKey, 128, '项目请求标识'));
    return json(res, 201, { project });
  }
  if (path === '/api/projects' && req.method === 'GET') {
    const projects = queryEngine(url) === 'antigravity' ? agyProjects.list() : await conversations.projects();
    return json(res, 200, { projects });
  }
  if (path === '/api/threads' && req.method === 'POST') {
    const { cwd, projectId } = await body(req);
    const directory = cwd == null ? undefined : input(cwd, 4096, '工作目录');
    const project = projectId == null ? undefined : input(projectId, 256, '项目');
    return json(res, 201, { thread: await runner(queryEngine(url)).create(directory, project) });
  }
  const match = idRoute.exec(path);
  if (!match) throw new HttpError(404, '页面不存在。');
  const [, id, action] = match;
  const engine = threadEngine(id);
  const source = runner(engine);
  if (action === 'models' && req.method === 'GET') return json(res, 200, await source.models(id));
  if (!action && req.method === 'GET') {
    const cursor = url.searchParams.get('cursor');
    if (cursor && cursor.length > 4096) throw new HttpError(400, '记录位置无效。');
    const result = await source.read(id, cursor, !cursor && url.searchParams.get('latest') === '1');
    workbench.observeBotHistory(id, result);
    if (url.searchParams.get('stream') === '1') delete result.run;
    else if (result.run) result.run = visibleRun(result.run, session.desktop && req.headers['x-pip-local-desktop'] === '1');
    const bot = workbench.botForThread(id);
    if (bot) result.plans = workbench.scheduledForThread(id);
    if (bot) result.bot = { id: bot.id, name: bot.name, model: bot.model, effort: bot.effort, engine,
      avatarUrl: bot.avatarUrl, avatarBackground: bot.avatarBackground };
    return json(res, 200, result);
  }
  if (!action || action === 'models' || req.method !== 'POST') throw new HttpError(405, '此请求方式不可用。');
  if (engine === 'antigravity' && !['send', 'stop'].includes(action)) {
    throw new HttpError(405, '这个操作目前仅适用于 Codex 会话。');
  }

  const payload = await body(req, action === 'send' || action === 'steer' ? imageRequestLimit : undefined);
  if (action === 'rename') await conversations.rename(id, input(payload.name, 160, '标题'));
  if (action === 'archive') await conversations.archive(id, true);
  if (action === 'restore') await conversations.archive(id, false);
  if (action === 'stop') await source.interrupt(id);
  if (action === 'steer') {
    if (typeof payload.turnId !== 'string' || !validId.test(payload.turnId)) {
      throw new HttpError(400, '当前轮次无效，请刷新会话。');
    }
    await conversations.steer(id, payload.turnId, ...messageInput(payload));
  }
  if (action === 'send') {
    const model = payload.model == null ? undefined : input(payload.model, 256, '模型');
    const effort = payload.effort == null ? undefined : input(payload.effort, 128, '推理等级');
    const bot = workbench.botForThread(id);
    const [prompt, images] = messageInput(payload);
    const turnOptions = await workbench.prepareBotTurn(id, prompt, {
      model: bot?.model, skills: bot?.skills, instructions: bot?.instructions, defaultEffort: bot?.effort, effort,
    });
    const result = await source.send(id, prompt, images, model, turnOptions);
    if (result.run) result.run = visibleRun(result.run, session.desktop && req.headers['x-pip-local-desktop'] === '1');
    return json(res, 202, result);
  }
  return json(res, 200, { ok: true });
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
  codex.close();
  antigravity.close();
  process.exitCode = 1;
});
const socket = serviceSocket(port);
await clearAbandonedSocket(socket);
server.listen(socket, async () => {
  try {
    access.start(initialPin);
    // The workbench and its saved plans remain accessible when Codex is offline.
    void codex.connect().catch(() => console.error('Codex 未连接，执行工作时将重试。'));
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
  clearInterval(heartbeat);
  clearInterval(follow);
  clearTimeout(changeTimer);
  botSync.close();
  workbench.close();
  web.close();
  for (const { res } of streams) res.end();
  codex.close();
  try { antigravity.close(); }
  finally { server.close(); }
}

process.once('SIGINT', stop);
process.once('SIGTERM', stop);
