import { execFile, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { controlMacDesktop, macDesktopStatus } from './macos-desktop.mjs';
import { runtimeFile, writeState } from './service-control.mjs';

const messages = {
  20: '共享服务未就绪，可以选择重启 Codex。',
  21: 'Codex 已在电脑上运行。如需重新连接，请选择重启。',
  22: 'Codex 已运行并连接。',
  23: '电脑上未找到 Codex 桌面应用。',
  24: 'Codex 未能退出。',
  25: '已发出启动命令，但未确认 Codex 桌面就绪。',
  26: '共享服务未能重新启动。',
  27: '电脑未能启动 Codex。',
};

function read(file) {
  try { return JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function launch(port, address, action, id) {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), port, address, action, id], {
    detached: true, windowsHide: true, stdio: 'ignore',
  });
  child.once('error', () => writeState(runtimeFile('desktop-result', port), { id, code: 27 }));
  child.unref();
}

const runFile = promisify(execFile);

async function inspectDesktop() {
  try {
    if (process.platform === 'darwin') return macDesktopStatus();
    if (process.platform === 'win32') {
      const [powershell, args] = windowsCommand();
      await runFile(powershell, [...args, '-ReadStatus'], { windowsHide: true, timeout: 4500 });
    }
  } catch (error) {
    if (error.code === 31) return 'standalone';
    if (error.code === 30) return 'stopped';
    if (error.code === 23) return 'unavailable';
  }
  return 'unknown';
}

export function desktopControl(port, address, run = launch, inspect = inspectDesktop) {
  const file = runtimeFile('desktop-action', port);
  let inspection;
  let inspectUntil = 0;

  function desktopState() {
    const shared = read(runtimeFile('desktop', port));
    if (shared?.desktop > 0 && shared.pid === read(runtimeFile('web', port))?.pid) return 'connected';
    if (Date.now() >= inspectUntil) {
      inspectUntil = Date.now() + 5000;
      inspection = inspect();
    }
    return inspection;
  }

  function status() {
    const job = read(file);
    if (!job) return { state: 'idle' };
    const result = read(runtimeFile('desktop-result', port));
    if (result?.id === job.id) {
      const code = result.code;
      return { ...job, state: [0, 22, 28].includes(code) ? 'done' : 'error',
        message: code === 28 ? 'Codex 桌面已启动。' :
          code === 0 ? 'Codex 已连接。' : messages[code] || '操作未完成，请检查电脑上的 Pip。' };
    }
    if (Date.now() - job.time > 150000) return { ...job, state: 'error', message: '等待结果超时，请检查电脑连接。' };
    return { ...job, state: 'running' };
  }
  return async (method, path) => {
    if (method === 'GET' && path === '/api/desktop') {
      const job = status();
      if (job.state === 'running') return [200, job];
      const desktop = await desktopState();
      return [200, { ...status(), desktop }];
    }
    const action = path === '/api/desktop/start' ? 'start' : path === '/api/desktop/restart' ? 'restart' : null;
    if (method !== 'POST' || !action) return [404, { error: '地址无效。' }];
    const current = status();
    if (current.state === 'running') return [202, current];
    const job = { action, id: randomUUID(), time: Date.now() };
    writeState(file, job);
    run(port, address, action, job.id);
    return [202, { ...job, state: 'running' }];
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [port, address, action, id] = process.argv.slice(2);
  let code = 23;
  try {
    if (process.platform === 'darwin') code = await controlMacDesktop(port, action);
    if (process.platform === 'win32') code = controlWindowsDesktop(port, address, action);
  } catch { code = 27; }
  writeState(runtimeFile('desktop-result', port), { id, code });
}

function windowsCommand() {
  const script = fileURLToPath(new URL('../open-desktop.ps1', import.meta.url));
  const powershell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
  return [powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script]];
}

function controlWindowsDesktop(port, address, action) {
  const [powershell, command] = windowsCommand();
  const args = [...command, '-Port', port, '-Address', address, '-WaitForDesktop', '-Standalone'];
  if (action === 'restart') args.push('-Restart');
  return spawnSync(powershell, args, { windowsHide: true, stdio: 'ignore', timeout: 120000 }).status ?? 27;
}
