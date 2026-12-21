import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { isIPv4 } from 'node:net';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import qrcode from 'qrcode-generator';
import { listenerOptions, selectListener } from './access.mjs';
import { HttpError } from './conversations.mjs';
import { computerDisplayName } from './presence.mjs';
import { runtimeDirectory, runtimeFile, writeState } from './service-control.mjs';

const settingsFile = join(runtimeDirectory, 'settings.json');
const run = promisify(execFile);
const runKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const approvalKey = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run';
const trayCommand = '"' + join(dirname(runtimeDirectory), 'Pip.exe') + '" --tray';

async function jsonFile(file) {
  try { return JSON.parse(await readFile(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

export async function relayOrigin(settings) {
  return settings.relayDisabled ? '' : settings.relayOrigin ||
    (await jsonFile(new URL('../distribution.json', import.meta.url))).relayOrigin || '';
}

export function readConnectionSettings() { return jsonFile(settingsFile); }

function relayUrl(value) {
  if (!value) return '';
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && [url.origin, url.origin + '/'].includes(value)) return url.origin;
  } catch { /* Report the same validation error for any invalid URL. */ }
  throw new HttpError(400, '请输入 HTTPS 中继根地址。');
}

export async function preferredLanAddress() {
  const candidates = listenerOptions().slice(1);
  if (!candidates.length) throw new HttpError(409, '请先把电脑连上 Wi-Fi 或网线。');
  let preferred;
  if (process.platform === 'win32') {
    const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const script = `$physical = @(Get-NetAdapter -Physical -ErrorAction Stop | Where-Object Status -eq Up).ifIndex
      Get-NetIPConfiguration -ErrorAction Stop | Where-Object { $_.InterfaceIndex -in $physical } |
        Sort-Object @{Expression={[bool]$_.IPv4DefaultGateway}; Descending=$true}, @{Expression={$_.NetIPv4Interface.InterfaceMetric}} |
        ForEach-Object { $_.IPv4Address.IPAddress }`;
    const result = await run(powershell, ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, timeout: 5000 }).catch(() => null);
    preferred = result?.stdout.split(/\s+/).find(address => candidates.some(entry => entry.address === address));
  } else if (process.platform === 'darwin') {
    const result = await run('/sbin/route', ['-n', 'get', 'default'], { timeout: 2000 }).catch(() => null);
    const name = /^\s*interface:\s*(en\d+)\s*$/m.exec(result?.stdout ?? '')?.[1];
    const physical = candidates.filter(entry => /^en\d+$/.test(entry.name));
    preferred = physical.find(entry => entry.name === name)?.address ??
      (physical.length === 1 ? physical[0].address : undefined);
  } else if (candidates.length === 1) preferred = candidates[0].address;
  if (!preferred) throw new HttpError(409, '无法自动确定手机所在的网络。请确认电脑和手机已连接同一局域网后重试。');
  return preferred;
}

export function rememberLanAddress(settings, address) {
  writeState(settingsFile, { ...settings, listenAddress: address });
}

export async function saveConnection(settings, activeAddress) {
  const { relay, codexExe, computerName, wslEnabled } = settings;
  const stored = await readConnectionSettings();
  const address = settings.address === undefined
    ? (listenerOptions().some(entry => entry.address === stored.listenAddress) ? stored.listenAddress : activeAddress)
    : settings.address;
  if (typeof address !== 'string' || !isIPv4(address) || typeof relay !== 'string' || relay.length > 2048 ||
      typeof codexExe !== 'string' || codexExe.length > 4096 || typeof computerName !== 'string' ||
      computerName.length > 64 || /[\x00-\x1f\x7f]/.test(computerName) ||
      (wslEnabled !== undefined && typeof wslEnabled !== 'boolean')) throw new HttpError(400, '连接配置无效。');
  try { selectListener(address); }
  catch (error) { throw new HttpError(400, error.message); }
  const origin = relayUrl(relay.trim());
  const path = codexExe.trim();
  if (path && path !== (stored.codexExe || '')) {
    const file = isAbsolute(path) && await stat(path).catch(() => null);
    if (!file?.isFile() || (process.platform === 'win32' && basename(path).toLowerCase() !== 'codex.exe') ||
        (process.platform !== 'win32' && !(file.mode & 0o111))) throw new HttpError(400, '请输入有效的 Codex 可执行文件绝对路径。');
  }
  const nextWsl = wslEnabled === undefined ? Boolean(stored.wslEnabled) : wslEnabled;
  writeState(settingsFile, { ...stored, listenAddress: address, relayOrigin: origin,
    relayDisabled: !origin, codexExe: path, computerName: computerName.trim(),
    ...(nextWsl ? { wslEnabled: true } : { wslEnabled: false }) });
  return { address, relay: origin, codexChanged: path !== (stored.codexExe || ''), wslEnabled: nextWsl };
}

async function registry(...args) { return (await run('reg.exe', args, { windowsHide: true, timeout: 4000 })).stdout; }

export async function startupEnabled() {
  if (process.platform !== 'win32') return null;
  const value = await registry('query', runKey, '/v', 'Pip').catch(() => '');
  if (!value.split(/\r?\n/).some(line => line.trim().split(/\s{2,}/).at(-1)?.toLowerCase() === trayCommand.toLowerCase())) return false;
  const flag = await registry('query', approvalKey, '/v', 'Pip').catch(() => '');
  const first = /REG_BINARY\s+([a-f0-9]{2})/i.exec(flag)?.[1];
  return !first || (parseInt(first, 16) & 1) === 0;
}

export async function connectionSettings(address, port, pin, activeRelay) {
  const stored = await readConnectionSettings();
  const url = 'http://' + address + ':' + port + '/';
  const qr = qrcode(0, 'M');
  qr.addData(url);
  qr.make();
  const relay = await relayOrigin(stored);
  const network = listenerOptions();
  const selected = stored.listenAddress && network.some(item => item.address === stored.listenAddress) ? stored.listenAddress : address;
  return { address: selected, network, pin, url, image: qr.createDataURL(5), reconnect: selected !== address || relay !== activeRelay,
    relay, codexExe: stored.codexExe || '', computerName: await computerDisplayName(), wslEnabled: stored.wslEnabled === true };
}

export async function setStartup(enabled) {
  if (process.platform !== 'win32' || typeof enabled !== 'boolean') throw new HttpError(400, '启动选项不可用。');
  try {
    if (enabled) {
      await registry('add', runKey, '/v', 'Pip', '/t', 'REG_SZ', '/d', trayCommand, '/f');
      if (await startupEnabled() === false) await registry('delete', approvalKey, '/v', 'Pip', '/f');
    } else if (await registry('query', runKey, '/v', 'Pip').catch(() => '')) {
      await registry('delete', runKey, '/v', 'Pip', '/f');
    }
    return { enabled: await startupEnabled() };
  } catch { throw new HttpError(500, '无法修改 Windows 登录启动设置。'); }
}

export async function testRelay(value) {
  const origin = relayUrl(typeof value === 'string' ? value.trim() : '');
  if (!origin) throw new HttpError(400, '请先输入 HTTPS 中继地址。');
  try {
    const res = await fetch(origin + '/link/' + '0'.repeat(32) + '/pair', { redirect: 'error', signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new HttpError(400, '中继入口返回 HTTP ' + res.status + '。');
    let html = '';
    const decoder = new TextDecoder();
    for await (const chunk of res.body) {
      html += decoder.decode(chunk, { stream: true });
      if (html.length > 32768) break;
    }
    if (!html.includes('Pip') || !html.includes('./pair.js')) throw new HttpError(400, '该地址未返回 Pip 配对页。');
    return { ok: true };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, '中继连接失败，请检查域名、HTTPS 证书和网络。');
  }
}

export async function manageDevices(port, action, name) {
  const { url } = await jsonFile(runtimeFile('manager', port));
  if (typeof url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\/#([a-f0-9]{64})$/.test(url)) {
    if (!await relayOrigin(await readConnectionSettings()) && action === 'status') return { configured: false, phones: [] };
    throw new HttpError(503, '远程设备服务暂未就绪，请稍后重试。');
  }
  if (action.startsWith('rename/') && (typeof name !== 'string' || name.length > 64 || /[\x00-\x1f\x7f]/.test(name))) {
    throw new HttpError(400, '请输入有效的设备备注。');
  }
  const { origin, hash } = new URL(url);
  try {
    const response = await fetch(origin + '/' + action, { method: action === 'status' ? 'GET' : 'POST', redirect: 'error',
      headers: { authorization: 'Bearer ' + hash.slice(1), origin }, body: name, signal: AbortSignal.timeout(5000) });
    const result = await response.json();
    if (!response.ok) throw new HttpError(response.status, result.error || '设备操作未完成，请重试。');
    return { configured: true, ...result };
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, '远程设备服务暂未就绪，请稍后重试。');
  }
}
