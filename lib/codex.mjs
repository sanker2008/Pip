import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { WebSocket } from 'ws';
import packageInfo from '../package.json' with { type: 'json' };
import { SharedTransport } from './shared-transport.mjs';
import { fromLinuxPath, shellQuote, spawnWsl } from './wsl.mjs';

export class RpcError extends Error {
  constructor(method, message, code) {
    super(message);
    this.method = method;
    if (code !== undefined) this.code = code;
  }
}

const interactiveDeclines = {
  'item/commandExecution/requestApproval': { decision: 'decline' },
  'item/fileChange/requestApproval': { decision: 'decline' },
  'item/permissions/requestApproval': { permissions: {}, scope: 'turn' },
  'mcpServer/elicitation/request': { action: 'decline', content: null, _meta: null },
};

class CodexRpcClient extends EventEmitter {
  #channel;
  #ready;
  #nextId = 1;
  #pending = new Map();
  #closed = false;
  #lastActivityAt = Date.now();

  async connect() {
    if (this.#closed) throw new RpcError('initialize', '服务已停止。');
    this.#lastActivityAt = Date.now();
    if (this.#ready) return this.#ready;
    let current;
    this.#ready = (async () => {
      const channel = await this._openChannel({
        onLine: line => this.#receive(channel, line),
        onClose: () => this.#disconnected(channel),
      });
      current = channel;
      if (this.#closed) {
        channel.close();
        throw new RpcError('initialize', 'Codex App Server 已断开。');
      }
      this.#channel = channel;
      const init = await this.#request('initialize', {
        clientInfo: { name: 'pip', title: 'Pip', version: packageInfo.version },
        capabilities: { experimentalApi: true },
      });
      this.#write({ method: 'initialized' });
      this._onInitialized?.(init);
    })();
    try {
      await this.#ready;
    } catch (error) {
      if (current) this.#disconnected(current);
      else this.#ready = undefined;
      throw error;
    }
  }

  async call(method, params) {
    this.#lastActivityAt = Date.now();
    await this.connect();
    return this.#request(method, params);
  }

  suspendIfIdle(maxIdleMs, now = Date.now()) {
    if (this.#closed || !this.#channel || this.#pending.size > 0) return false;
    if (now - this.#lastActivityAt < maxIdleMs) return false;
    this.#disconnected(this.#channel);
    return true;
  }

  close() {
    this.#closed = true;
    this._onClose?.();
    if (this.#channel) this.#disconnected(this.#channel);
  }

  #write(message) {
    if (!this.#channel?.isOpen()) throw new RpcError('connection', 'Codex App Server 未连接。');
    this.#channel.send(JSON.stringify({ jsonrpc: '2.0', ...message }));
  }

  #request(method, params) {
    return new Promise((resolve, reject) => {
      const id = this.#nextId++;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new RpcError(method, 'Codex App Server 请求超时。'));
      }, 45_000);
      this.#pending.set(id, { method, resolve, reject, timer });
      try {
        this.#write({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }

  #receive(channel, line) {
    if (this.#channel !== channel) return;
    this.#lastActivityAt = Date.now();
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.method && message.id !== undefined) {
      const { id, method, params } = message;
      const result = Object.hasOwn(interactiveDeclines, method) ? interactiveDeclines[method] : null;
      try {
        this.#write(result
          ? { id, result }
          : { id, error: { code: -32601, message: 'Pip does not handle this interactive request' } });
      } catch {
        this.#disconnected(channel);
      }
      if (params?.threadId) this.emit('interactive', params.threadId);
      return;
    }
    if (message.method) {
      this.emit('notification', message.method, message.params);
      return;
    }
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    this.#pending.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new RpcError(pending.method, message.error.message, message.error.code));
    else pending.resolve(message.result);
  }

  #disconnected(channel) {
    if (this.#channel !== channel) {
      channel.close();
      return;
    }
    this.#ready = undefined;
    this.#channel = undefined;
    channel.close();
    for (const { method, reject, timer } of this.#pending.values()) {
      clearTimeout(timer);
      reject(new RpcError(method, 'Codex App Server 已断开。'));
    }
    this.#pending.clear();
    this.emit('disconnect');
  }
}

function codexHostEnvironment() {
  const environment = { ...process.env };
  if (process.platform === 'win32') {
    delete environment.CODEX_WINDOWS_REGISTERED_CORE;
    delete environment.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY;
  }
  return environment;
}

function windowsCodexInstallations(environment) {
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

function spawnHostCodexStdio(executable, workspace) {
  const environment = codexHostEnvironment();
  const candidates = [executable, ...(process.platform === 'win32' && executable === 'codex.exe' ? windowsCodexInstallations(environment) : [])];
  return new Promise((resolve, reject) => {
    function attempt() {
      const binary = candidates.shift();
      const child = spawn(binary, ['app-server', '--listen', 'stdio://'], {
        cwd: workspace, env: environment, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
      });
      const onError = error => {
        if (candidates.length && ['ENOENT', 'EACCES', 'EPERM'].includes(error?.code)) attempt();
        else reject(error);
      };
      child.once('error', onError);
      child.once('spawn', () => {
        child.off('error', onError);
        resolve(child);
      });
    }
    attempt();
  });
}

export class Codex extends CodexRpcClient {
  #executable;
  #workspace;
  #transportFile;
  #refreshPairing;
  #sharedWs;
  #metadataServer;
  #metadataReady;
  #refreshPath = '/connect/' + randomBytes(24).toString('hex') + '/refresh-pairing';

  constructor(executable, workspace, transportFile, refreshPairing, { sharedWs = process.env.PIP_SHARED_CODEX_WS === '1' } = {}) {
    super();
    this.#executable = executable;
    this.#workspace = workspace;
    this.#transportFile = transportFile;
    this.#refreshPairing = refreshPairing;
    this.#sharedWs = sharedWs;
  }

  async startMetadata() {
    if (this.#sharedWs || !this.#transportFile || !this.#refreshPairing) return;
    if (this.#metadataReady) return this.#metadataReady;
    this.#metadataReady = new Promise((resolve, reject) => {
      const server = createServer((request, response) => {
        const port = server.address()?.port;
        if (request.method !== 'POST' || request.url !== this.#refreshPath ||
            request.headers.host !== '127.0.0.1:' + port || request.headers.origin !== undefined) {
          response.writeHead(404, { Connection: 'close' }).end();
          return;
        }
        try {
          this.#refreshPairing();
          response.writeHead(204, { Connection: 'close' }).end();
        } catch {
          response.writeHead(500, { Connection: 'close' }).end();
        }
      });
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        server.unref();
        this.#metadataServer = server;
        const temporary = this.#transportFile + '.' + process.pid + '.tmp';
        try {
          mkdirSync(dirname(this.#transportFile), { recursive: true });
          writeFileSync(temporary, JSON.stringify({
            url: null,
            pid: process.pid,
            desktop: 0,
            pairingRefreshUrl: 'http://127.0.0.1:' + server.address().port + this.#refreshPath,
          }), { mode: 0o600 });
          renameSync(temporary, this.#transportFile);
        } catch {
          rmSync(temporary, { force: true });
        }
        resolve();
      });
    });
    return this.#metadataReady;
  }

  _onClose() {
    this.#metadataServer?.close();
    this.#metadataServer?.closeAllConnections?.();
    this.#metadataServer = undefined;
    if (!this.#sharedWs && this.#transportFile) {
      try { rmSync(this.#transportFile, { force: true }); } catch {}
    }
  }

  async _openChannel({ onLine, onClose }) {
    if (this.#sharedWs) {
      const transport = new SharedTransport(this.#transportFile, this.#refreshPairing);
      let socket;
      try {
        socket = await transport.open(this.#executable, this.#workspace);
      } catch (error) {
        transport.close();
        throw error;
      }
      const channel = {
        isOpen: () => socket.readyState === WebSocket.OPEN,
        send: payload => socket.send(payload),
        close: () => {
          socket.close();
          transport.close();
        },
      };
      socket.addEventListener('message', ({ data }) => onLine(data));
      socket.addEventListener('error', onClose);
      socket.addEventListener('close', onClose);
      return channel;
    }

    await this.startMetadata().catch(() => {});
    const child = await spawnHostCodexStdio(this.#executable, this.#workspace);
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      child.stdin.end();
      child.kill();
    };
    const channel = {
      isOpen: () => open && child.stdin.writable,
      send: payload => child.stdin.write(payload + '\n'),
      close,
    };
    child.once('error', onClose);
    child.once('close', onClose);
    child.stdin.on('error', onClose);
    createInterface({ input: child.stdout }).on('line', onLine);
    return channel;
  }
}

export class WslCodex extends CodexRpcClient {
  #executable;

  constructor(distro, executable = process.env.PIP_WSL_CODEX_EXECUTABLE || 'codex') {
    super();
    this.distro = distro;
    this.codexHome = null;
    this.#executable = executable;
  }

  _onInitialized(result) {
    if (typeof result?.codexHome === 'string' && result.codexHome) {
      this.codexHome = fromLinuxPath(result.codexHome, this.distro);
    }
  }

  async _openChannel({ onLine, onClose }) {
    const child = spawnWsl(this.distro, 'exec ' + shellQuote(this.#executable) + ' app-server --listen stdio://');
    let open = true;
    const close = () => {
      if (!open) return;
      open = false;
      child.stdin.end();
      child.kill();
    };
    const channel = {
      isOpen: () => open && child.stdin.writable,
      send: payload => child.stdin.write(payload + '\n'),
      close,
    };
    child.once('error', onClose);
    child.once('close', onClose);
    child.stdin.on('error', onClose);
    createInterface({ input: child.stdout }).on('line', onLine);
    return channel;
  }
}
