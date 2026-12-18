import { EventEmitter } from 'node:events';
import { createInterface } from 'node:readline';
import { WebSocket } from 'ws';
import { SharedTransport } from './shared-transport.mjs';
import { fromLinuxPath, shellQuote, spawnWsl } from './wsl.mjs';

export class RpcError extends Error {
  constructor(method, message) {
    super(message);
    this.method = method;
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

  async connect() {
    if (this.#closed) throw new RpcError('initialize', '服务已停止。');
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
        clientInfo: { name: 'pip', title: 'Pip', version: '0.1.0' },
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
    await this.connect();
    return this.#request(method, params);
  }

  close() {
    this.#closed = true;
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
    if (message.error) pending.reject(new RpcError(pending.method, message.error.message));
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

export class Codex extends CodexRpcClient {
  #executable;
  #workspace;
  #transportFile;
  #refreshPairing;

  constructor(executable, workspace, transportFile, refreshPairing) {
    super();
    this.#executable = executable;
    this.#workspace = workspace;
    this.#transportFile = transportFile;
    this.#refreshPairing = refreshPairing;
  }

  async _openChannel({ onLine, onClose }) {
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
