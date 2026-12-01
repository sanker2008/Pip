import { spawn } from 'node:child_process';
import { createConnection } from 'node:net';
import { open, mkdir, readFile, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir, networkInterfaces } from 'node:os';
import { join, isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeFile, writeState } from '../../lib/service-control.mjs';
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
const address = settings.listenAddress || '127.0.0.1';
const network = Object.entries(networkInterfaces()).flatMap(([name, entries]) =>
  entries.filter(entry => entry.family === 'IPv4' && !entry.internal &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(entry.address))
    .map(entry => ({ name, address: entry.address })));
network.unshift({ name: '仅本机', address: '127.0.0.1' });

async function reach(host) {
  return new Promise(resolve => {
    const socket = createConnection(port, host);
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(300).on('timeout', () => finish(false))
      .on('error', () => finish(false)).on('connect', () => finish(true));
  });
}
async function ready(host) {
  const snapshot = await jsonFile(runtimeFile('web', port));
  return snapshot.ready && snapshot.address === host && await reach(host);
}
async function connect(host) {
  const workspace = process.env.PIP_WORKSPACE || join(homedir(), 'Documents', 'Pip Workspace');
  if (!isAbsolute(workspace)) throw Error('PIP_WORKSPACE 须为绝对目录。');
  if (!process.env.PIP_WORKSPACE) await mkdir(workspace, { recursive: true });
  if (!(await stat(workspace)).isDirectory()) throw Error('Pip 工作目录无效。');
  try { await control('start', port, host); }
  catch (err) {
    if (!['ENOENT', 'ECONNREFUSED'].includes(err.code)) throw err;
    if (await reach(host)) throw Error('端口已被其他服务占用，请先停止旧服务。');
    const out = await open(join(runtime, 'server.log'), 'w', 0o600);
    const errLog = await open(join(runtime, 'server-error.log'), 'w', 0o600);
    try {
      const launchArgs = [join(root, 'server.mjs'), '--host', host, '--port', String(port), '--workspace', workspace];
      if (settings.codexExe) launchArgs.push('--codex', settings.codexExe);
      const child = spawn(process.execPath, launchArgs, { cwd: workspace,
        detached: true, stdio: ['ignore', out.fd, errLog.fd] });
      child.unref();
    } finally { await out.close(); await errLog.close(); }
  }
  for (let i = 0; i < 100; i++) {
    if (await ready(host)) {
      const { cookie } = await control('desktop-session', port);
      if (!/^codex_lan=[a-f0-9]{64};/.test(cookie)) throw Error('无法获取本机工作台会话。');
      return { url: 'http://' + host + ':' + port + '/', cookie };
    }
    await delay(150);
  }
  throw Error('工作台启动超时，请确认 Codex CLI 已安装并登录，或在连接设置中选择程序。后台日志在 ' + join(runtime, 'server-error.log'));
}

async function remote(path, post) {
  const manager = await jsonFile(runtimeFile('manager', port));
  if (typeof manager.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/#([a-f0-9]{64})$/.test(manager.url))
    throw Error('请先在连接设置中保存自建 HTTPS 中继地址。');
  const url = new URL(manager.url);
  const res = await fetch(url.origin + path, { method: post ? 'POST' : 'GET', redirect: 'error',
    headers: { authorization: 'Bearer ' + url.hash.slice(1), origin: url.origin }, signal: AbortSignal.timeout(7000) });
  const result = await res.json();
  if (!res.ok) throw Error(result.error || '远程设备操作失败。');
  return result;
}

async function main() {
  const [command, param] = process.argv.slice(2);
  switch (command) {
    case 'open': return connect(address);
    case 'shutdown': return control('shutdown', port);
    case 'settings': {
      const pairing = await jsonFile(runtimeFile('pairing', port));
      return { network, address, pin: pairing.pin || '', relay: settings.relayOrigin || '', codexExe: settings.codexExe || '',
        url: 'http://' + address + ':' + port + '/' };
    }
    case 'configure': {
      const { address: host, relay, codexExe } = JSON.parse(param);
      if (!network.some(n => n.address === host)) throw Error('所选网卡已断开，请重新选择。');
      if (relay && (new URL(relay).origin !== relay || !relay.startsWith('https://'))) throw Error('请输入 HTTPS 中继源地址，例如 https://relay.example.com');
      if (codexExe && (!isAbsolute(codexExe) || !(await stat(codexExe)).isFile())) throw Error('Codex 路径须为可执行文件的绝对路径。');
      const next = { ...settings, listenAddress: host, relayOrigin: relay, relayDisabled: !relay, codexExe };
      if (codexExe !== (settings.codexExe || '')) {
        // A running conversation belongs to the backend process, so retain that process until an explicit restart.
        const snapshot = await jsonFile(runtimeFile('web', port));
        if (snapshot.pid) { try { process.kill(snapshot.pid, 0); throw Error('更换 Codex 程序前，请先退出 Pip 后台服务。'); }
          catch (err) { if (err.code !== 'ESRCH') throw err; } }
      }
      try { await control('stop', port); } catch (err) { if (!['ENOENT','ECONNREFUSED'].includes(err.code)) throw err; }
      for (let i = 0; i < 50 && await ready(address); i++) await delay(100);
      writeState(settingsFile, next);
      return { ok: true };
    }
    case 'refresh-pin': {
      const state = await jsonFile(runtimeFile('desktop', port));
      if (!/^http:\/\/127\.0\.0\.1:\d+\/connect\/[a-f0-9]{48}\/refresh-pairing$/.test(state.pairingRefreshUrl || ''))
        throw Error('配对码刷新暂不可用。');
      const res = await fetch(state.pairingRefreshUrl, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw Error('刷新配对码失败。');
      return { ok: true };
    }
    case 'remote':
      if (!/^\/(status|enable|disable|invite|approve\/[0-9]{6}|revoke\/[a-f0-9]{16})$/.test(param)) throw Error('无效的设备操作。');
      return remote(param, param !== '/status');
    default: throw Error('未知桌面操作。');
  }
}
try { console.log(JSON.stringify(await main())); }
catch (err) { console.error(err.message); process.exitCode = 1; }
