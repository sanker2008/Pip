import { spawn } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const [executable, workspace, port, tokenFile] = process.argv.slice(2);
const environment = { ...process.env };
if (process.platform === 'win32') {
  // The separately launched CLI cannot reuse another process's registered app runtime.
  delete environment.CODEX_WINDOWS_REGISTERED_CORE;
  delete environment.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY;
}

function windowsInstallations() {
  const candidates = [];
  if (environment.LOCALAPPDATA) {
    try {
      const bin = join(environment.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin');
      const cached = readdirSync(bin, { withFileTypes: true }).filter(entry => entry.isDirectory())
        .map(entry => join(bin, entry.name, 'codex.exe'))
        .map(path => ({ path, info: statSync(path, { throwIfNoEntry: false }) }))
        .filter(({ info }) => info?.isFile()).sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
      candidates.push(...cached.map(({ path }) => path));
    } catch { /* The desktop CLI cache is optional. */ }
  }
  const target = { x64: 'x86_64', arm64: 'aarch64' }[process.arch];
  if (environment.APPDATA && target) {
    const packages = join(environment.APPDATA, 'npm', 'node_modules', '@openai');
    const vendor = ['codex-win32-' + process.arch, 'vendor', target + '-pc-windows-msvc', 'bin', 'codex.exe'];
    candidates.push(join(packages, 'codex', 'node_modules', '@openai', ...vendor), join(packages, ...vendor));
  }
  return candidates;
}

const args = [
  'app-server', '--listen', 'ws://127.0.0.1:' + port,
  '--ws-auth', 'capability-token', '--ws-token-file', tokenFile,
];
const candidates = [executable, ...(process.platform === 'win32' && executable === 'codex.exe' ? windowsInstallations() : [])];
let server;

function exit(code) {
  process.exitCode = code;
  if (process.connected) process.disconnect();
}

function start() {
  server = spawn(candidates.shift(), args, { cwd: workspace, env: environment, stdio: 'ignore', windowsHide: true });
  server.once('error', error => {
    if (process.connected && candidates.length && ['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) start();
    else exit(1);
  });
  server.once('exit', code => exit(code ?? 1));
}

// The IPC pipe closes when the LAN service exits, including Windows Stop-Process.
process.on('disconnect', () => server?.kill());
start();
