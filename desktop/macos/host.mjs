import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { open, mkdir, readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { listenerOptions } from '../../lib/access.mjs';
import { runtimeFile } from '../../lib/service-control.mjs';
import { control } from '../session.mjs';

const runtime = process.env.PIP_RUNTIME_DIR;
if (!runtime || !isAbsolute(runtime)) throw Error('请从 Pip 桌面应用启动。');
const port = Number(process.env.PIP_PORT || 8765);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw Error('Pip 端口无效。');
const root = fileURLToPath(new URL('../../', import.meta.url));
const settingsFile = join(runtime, 'settings.json');
await mkdir(runtime, { recursive: true, mode: 0o700 });

async function jsonFile(path) {
  try { return JSON.parse(await readFile(path, 'utf8')); }
  catch (err) { if (err.code === 'ENOENT') return {}; throw err; }
}
const settings = await jsonFile(settingsFile);
const address = listenerOptions().some(entry => entry.address === settings.listenAddress) ? settings.listenAddress : '127.0.0.1';

async function reach(host, webPort) {
  return new Promise(resolve => {
    const socket = createConnection(webPort, host);
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(300).on('timeout', () => finish(false))
      .on('error', () => finish(false)).on('connect', () => finish(true));
  });
}
async function readyUrl(host) {
  const snapshot = await jsonFile(runtimeFile('web', port));
  const webPort = snapshot.port ?? port;
  return snapshot.ready && (!host || snapshot.address === host) &&
    listenerOptions().some(entry => entry.address === snapshot.address) &&
    await reach(snapshot.address, webPort) ? 'http://' + snapshot.address + ':' + webPort + '/' : null;
}

async function desktopSession(url) {
  const { cookie } = await control('desktop-session', port);
  if (!/^pip_session=[a-f0-9]{64};/.test(cookie)) throw Error('无法获取本机工作台会话。');
  return { url, cookie };
}

async function connect(host) {
  const running = await readyUrl();
  if (running) {
    try { return await desktopSession(running); }
    catch (err) { if (!['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err; }
  }
  const workspace = process.env.PIP_WORKSPACE || join(homedir(), 'Documents', 'Pip Workspace');
  if (!isAbsolute(workspace)) throw Error('PIP_WORKSPACE 须为绝对目录。');
  if (!process.env.PIP_WORKSPACE) await mkdir(workspace, { recursive: true });
  if (!(await stat(workspace)).isDirectory()) throw Error('Pip 工作目录无效。');
  try { await control('start', port, host); }
  catch (err) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err;
    const out = await open(join(runtime, 'server.log'), 'w', 0o600);
    const errLog = await open(join(runtime, 'server-error.log'), 'w', 0o600);
    try {
      const launchArgs = [join(root, 'server.mjs'), '--host', host, '--port', String(port), '--workspace', workspace];
      if (settings.codexExe) launchArgs.push('--codex', settings.codexExe, '--auto-codex');
      const child = spawn(process.execPath, launchArgs, { cwd: workspace,
        detached: true, stdio: ['ignore', out.fd, errLog.fd] });
      child.unref();
    } finally { await out.close(); await errLog.close(); }
  }
  for (let i = 0; i < 100; i++) {
    const url = await readyUrl(host);
    if (url) return desktopSession(url);
    await delay(150);
  }
  throw Error('工作台启动超时。后台日志在 ' + join(runtime, 'server-error.log'));
}

async function main() {
  const [command] = process.argv.slice(2);
  switch (command) {
    case 'open': return connect(address);
    case 'shutdown': return control('shutdown', port);
    case 'apply-connection': return desktopSession((await control('apply-web', port)).url);
    case 'enable-lan': return desktopSession((await control('enable-lan', port)).url);
    default: throw Error('未知桌面操作。');
  }
}
try { console.log(JSON.stringify(await main())); }
catch (err) { console.error(err.message); process.exitCode = 1; }
