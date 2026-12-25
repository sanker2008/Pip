import { execFile, spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { isAbsolute, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const distroPattern = /^[a-z0-9_][\w.-]{0,127}$/i;
const wslSharePattern = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i;
const distroShorthandPattern = /^([a-z0-9_][\w.-]{1,127}):(\/.*)$/i;
const drivePattern = /^([a-z]):(?:[\\/](.*))?$/i;
const linuxMountPattern = /^\/mnt\/([a-z])(?:\/(.*))?$/i;
const ignoredDistros = new Set(['docker-desktop', 'docker-desktop-data']);
const distroCacheTtl = 15_000;

let distroCache = null;
const homeCache = new Map();

export function shellQuote(value) {
  return "'" + String(value).replaceAll("'", "'\\''") + "'";
}

export function wslExecutable() {
  return process.env.PIP_WSL_EXECUTABLE || join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
}

export function cleanWslEnv(env = process.env) {
  const cleaned = { ...env };
  for (const key of Object.keys(cleaned)) {
    if (/^(home|wslenv|codex_windows_registered_core|codex_windows_sandbox_package_family)$/i.test(key)) {
      delete cleaned[key];
    }
  }
  return cleaned;
}

export function parseWslPath(value, platform = process.platform) {
  if (platform !== 'win32' || typeof value !== 'string') return null;
  const match = wslSharePattern.exec(value.trim());
  if (!match) return null;
  const [, distro, rest = ''] = match;
  if (!distroPattern.test(distro)) return null;
  const normalized = posix.normalize('/' + rest.replaceAll('\\', '/'));
  const linuxPath = normalized.length > 1 ? normalized.replace(/\/+$/, '') : '/';
  return {
    distro,
    linuxPath,
    shareRoot: '\\\\wsl.localhost\\' + distro,
  };
}

export function isWslPath(value, platform = process.platform) {
  return parseWslPath(value, platform) !== null;
}

export function fromLinuxPath(linuxPath, distro, platform = process.platform) {
  if (typeof linuxPath !== 'string' || !linuxPath) return linuxPath;
  if (platform !== 'win32' || !distro || !distroPattern.test(distro)) return linuxPath;
  const mount = linuxMountPattern.exec(linuxPath);
  if (mount) {
    const [, drive, rest = ''] = mount;
    return drive.toUpperCase() + ':\\' + rest.replaceAll('/', '\\');
  }
  if (linuxPath.startsWith('/')) {
    const normalized = posix.normalize(linuxPath);
    const cleaned = normalized.length > 1 ? normalized.replace(/\/+$/, '') : '/';
    return '\\\\wsl.localhost\\' + distro + (cleaned === '/' ? '' : cleaned.replaceAll('/', '\\'));
  }
  return linuxPath;
}

export function toLinuxPath(hostPath, distro, platform = process.platform) {
  if (typeof hostPath !== 'string' || !hostPath) return hostPath;
  const trimmed = hostPath.trim();
  const parsed = parseWslPath(trimmed, platform);
  if (parsed) {
    if (distro && parsed.distro.toLowerCase() !== distro.toLowerCase()) {
      return parsed.linuxPath;
    }
    return parsed.linuxPath;
  }
  if (platform === 'win32') {
    const drive = drivePattern.exec(trimmed.replace(/^\/([a-z]:)/i, '$1'));
    if (drive) {
      const [, letter, rest = ''] = drive;
      const tail = rest.replaceAll('\\', '/').replace(/\/+$/, '');
      return '/mnt/' + letter.toLowerCase() + (tail ? '/' + tail : '');
    }
  }
  if (trimmed.startsWith('/')) {
    const normalized = posix.normalize(trimmed);
    return normalized.length > 1 ? normalized.replace(/\/+$/, '') : '/';
  }
  return trimmed;
}

export function normalizeHostPath(inputPath, platform = process.platform) {
  if (typeof inputPath !== 'string') return '';
  let value = inputPath.trim();
  if (!value) return '';
  if (platform === 'win32') {
    const shorthand = distroShorthandPattern.exec(value);
    if (shorthand) {
      value = fromLinuxPath(shorthand[2], shorthand[1], platform);
    }
    const parsed = parseWslPath(value, platform);
    if (parsed) {
      return parsed.shareRoot + (parsed.linuxPath === '/' ? '' : parsed.linuxPath.replaceAll('/', '\\'));
    }
    if (/^\/[a-z]:(?:[\\/]|$)/i.test(value)) value = value.slice(1);
    const resolved = resolve(value);
    return /^[a-z]:/.test(resolved) ? resolved[0].toUpperCase() + resolved.slice(1) : resolved;
  }
  return resolve(value);
}

export function hostPathKey(value, platform = process.platform) {
  if (typeof value !== 'string' || !value) return '';
  const parsed = parseWslPath(value, platform);
  if (parsed) {
    return '\\\\wsl.localhost\\' + parsed.distro.toLowerCase() +
      (parsed.linuxPath === '/' ? '' : parsed.linuxPath.replaceAll('/', '\\'));
  }
  return platform === 'win32' ? value.toLowerCase() : value;
}

export async function resolveInputDirectory(inputPath, distros = [], platform = process.platform, checkStat = stat) {
  if (typeof inputPath !== 'string') return null;
  const trimmed = inputPath.trim();
  if (!trimmed) return null;
  let candidate = normalizeHostPath(trimmed, platform);
  if (platform === 'win32' && /^\/(?!\/)(?![a-z]:(?:\/|$))/i.test(trimmed)) {
    const nativeInfo = await checkStat(candidate).catch(() => null);
    if (!nativeInfo?.isDirectory() && distros.length === 1) {
      const wslCandidate = fromLinuxPath(trimmed, distros[0], platform);
      const wslInfo = await checkStat(wslCandidate).catch(() => null);
      if (wslInfo?.isDirectory()) candidate = wslCandidate;
    }
  }
  const info = await checkStat(candidate).catch(() => null);
  return info?.isDirectory() ? candidate : null;
}

export function resolveMarkdownPath(href, cwd, platform = process.platform) {
  if (typeof href !== 'string' || !href) return undefined;
  let path = href;
  if (/^file:/i.test(path)) {
    let url;
    try {
      url = new URL(path);
    } catch {
      return undefined;
    }
    if (url.host) {
      if (platform !== 'win32' || !/^wsl(?:\.localhost|\$)$/i.test(url.host)) return undefined;
      const decoded = decodeURIComponent(url.pathname);
      path = '//' + url.host + decoded;
    } else if (platform === 'win32' && /^\/(?![a-z]:\/)/i.test(url.pathname)) {
      path = decodeURIComponent(url.pathname);
    } else {
      try {
        path = fileURLToPath(url);
      } catch {
        return undefined;
      }
    }
  }
  if (platform === 'win32') {
    const parsedShare = parseWslPath(path, platform);
    if (parsedShare) {
      return parsedShare.shareRoot + (parsedShare.linuxPath === '/' ? '' : parsedShare.linuxPath.replaceAll('/', '\\'));
    }
    path = path.replace(/^\/mnt\/([a-z])(\/|$)/i, (_, drive, sep) => drive.toUpperCase() + ':' + (sep || '/'))
      .replace(/^\/([a-z]:\/)/i, '$1');
    if (/^\/(?!\/)/.test(path)) {
      const cwdWsl = parseWslPath(cwd, platform);
      if (cwdWsl) return fromLinuxPath(path, cwdWsl.distro, platform);
    }
  }
  if (isAbsolute(path)) return path;
  if (!cwd || /^[a-z][a-z\d+.-]*:/i.test(path)) return undefined;
  const cwdWsl = parseWslPath(cwd, platform);
  if (cwdWsl) {
    const joined = posix.resolve(cwdWsl.linuxPath, path.replaceAll('\\', '/'));
    return fromLinuxPath(joined, cwdWsl.distro, platform);
  }
  if (!isAbsolute(cwd)) return undefined;
  return resolve(cwd, path);
}

function wslArgs(distro, command, cwd) {
  if (!distroPattern.test(distro)) throw new Error('Invalid WSL distribution name: ' + distro);
  const pathPrefix = 'export PATH="$HOME/.local/bin:$HOME/.npm-global/bin:/usr/local/bin:$PATH"; ';
  return [
    '-d', distro,
    ...(cwd ? ['--cd', cwd] : []),
    '--', 'sh', '-lc', pathPrefix + command,
  ];
}

export function spawnWsl(distro, command, { cwd = '~', stdio = ['pipe', 'pipe', 'ignore'], env = process.env } = {}) {
  return spawn(wslExecutable(), wslArgs(distro, command, cwd), {
    env: cleanWslEnv(env),
    windowsHide: true,
    stdio,
  });
}

export async function execWsl(distro, command, { cwd = '~', timeout = 15_000, maxBuffer = 512 * 1024, env = process.env } = {}) {
  return execFileAsync(wslExecutable(), wslArgs(distro, command, cwd), {
    env: cleanWslEnv(env),
    windowsHide: true,
    timeout,
    maxBuffer,
  });
}

function decodeWslOutput(buffer) {
  if (!Buffer.isBuffer(buffer)) return String(buffer ?? '');
  const text = buffer.includes(0) ? buffer.toString('utf16le') : buffer.toString('utf8');
  return text.replace(/^\uFEFF/, '').replaceAll('\0', '');
}

export async function listWslDistros({ refresh = false } = {}) {
  if (process.platform !== 'win32') return [];
  if (!refresh && distroCache && distroCache.expires > Date.now()) {
    return distroCache.value;
  }
  try {
    const { stdout } = await execFileAsync(wslExecutable(), ['-l', '-q'], {
      encoding: 'buffer',
      windowsHide: true,
      timeout: 4000,
    });
    const distros = decodeWslOutput(stdout)
      .split(/\r?\n/)
      .map(line => line.trim())
      .filter(line => line && !ignoredDistros.has(line.toLowerCase()) && distroPattern.test(line));
    distroCache = { expires: Date.now() + distroCacheTtl, value: distros };
    return distros;
  } catch {
    distroCache = { expires: Date.now() + 5000, value: [] };
    return [];
  }
}

async function wslHome(distro) {
  if (homeCache.has(distro)) return homeCache.get(distro);
  const promise = execWsl(distro, 'printf "%s" "$HOME"', { cwd: undefined, timeout: 4000 })
    .then(({ stdout }) => {
      const value = stdout.trim();
      return value.startsWith('/') ? value : '/';
    })
    .catch(() => '/');
  homeCache.set(distro, promise);
  return promise;
}

async function resolveWslWorkspace(distro) {
  const linuxHome = await wslHome(distro);
  const workspace = fromLinuxPath(linuxHome, distro);
  const info = await stat(workspace).catch(() => null);
  return info?.isDirectory() ? { distro, linuxHome, workspace } : null;
}

export async function listWslWorkspaces({ refresh = false, distros, resolveWorkspace = resolveWslWorkspace } = {}) {
  const selected = distros ?? await listWslDistros({ refresh });
  const results = await Promise.all(selected.map(distro => resolveWorkspace(distro)));
  return results.filter(Boolean);
}
