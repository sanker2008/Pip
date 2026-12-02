import { execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { runtimeFile } from './service-control.mjs';

function installedApp() {
  for (const parent of ['/Applications', join(homedir(), 'Applications')]) {
    for (const name of ['Codex', 'ChatGPT']) {
      const app = join(parent, name + '.app');
      const binary = join(app, 'Contents/MacOS', name);
      if (existsSync(binary)) return binary;
    }
  }
}

function desktopPids(binary) {
  const output = execFileSync('/bin/ps', ['-axo', 'pid=,comm='], { encoding: 'utf8' });
  return output.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    return match?.[2] === binary ? [Number(match[1])] : [];
  });
}

export function macDesktopStatus() {
  const binary = installedApp();
  if (!binary) return 'unavailable';
  return desktopPids(binary).length ? 'running' : 'stopped';
}

async function connection(port) {
  try { return JSON.parse(await readFile(runtimeFile('desktop', port), 'utf8')); }
  catch { return null; }
}

// Only act on the main executable of the selected Codex installation. Its helpers exit with it.
export async function controlMacDesktop(port, action) {
  const binary = installedApp();
  if (!binary) return 23;
  const current = await connection(port);
  if (!current?.url || !current.url.startsWith('ws://127.0.0.1:')) return 20;
  const pids = desktopPids(binary);
  if (pids.length && action === 'start') return current.desktop > 0 ? 22 : 21;
  if (pids.length) {
    for (const pid of pids) {
      try { process.kill(pid, 'SIGTERM'); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    for (let i = 0; i < 50 && desktopPids(binary).length; i++) await delay(200);
    if (desktopPids(binary).length) return 24;
  }
  const launch = spawn(binary, [], {
    detached: true, stdio: 'ignore', cwd: homedir(),
    env: { ...process.env, CODEX_APP_SERVER_WS_URL: current.url, CODEX_APP_SERVER_FORCE_CLI: '0',
      NO_PROXY: [process.env.NO_PROXY, '127.0.0.1', 'localhost'].filter(Boolean).join(',') },
  });
  const started = await new Promise(resolve => {
    launch.once('spawn', () => resolve(true));
    launch.once('error', () => resolve(false));
  });
  if (!started) return 27;
  launch.unref();
  for (let i = 0; i < 100; i++) {
    if ((await connection(port))?.desktop > 0) return 0;
    await delay(250);
  }
  return 25;
}
