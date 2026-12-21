import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import packageInfo from '../package.json' with { type: 'json' };
import { HttpError } from './conversations.mjs';
import { shellQuote, spawnWsl, toLinuxPath } from './wsl.mjs';

export function agyExecutable() {
  const configured = process.env.PIP_AGY_EXECUTABLE;
  if (configured) return configured;
  const candidates = process.platform === 'win32'
    ? [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe')]
    : [join(homedir(), '.local', 'bin', 'agy'), '/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  return candidates.find(path => path && existsSync(path)) || (process.platform === 'win32' ? 'agy.exe' : 'agy');
}

function failure(method, error, distro) {
  if (error?.code === -32000) {
    return new HttpError(503, distro
      ? '请在 WSL（' + distro + '）中运行 agy acp --login 登录 Antigravity CLI。'
      : '请在运行 Pip 的电脑上登录 Antigravity CLI。', 'agy_auth_required');
  }
  if (error?.code === -32002 || ['session/load', 'session/resume'].includes(method) && /session not found\b/i.test(error?.message)) {
    return new HttpError(409, 'Antigravity 已无法继续原会话。可以在 Pip 查看保留的历史。', 'agy_session_missing');
  }
  return new HttpError(502, distro
    ? 'Antigravity 未能完成操作（' + method + '）。请检查 WSL（' + distro + '）中的 Antigravity CLI。'
    : 'Antigravity 未能完成操作（' + method + '）。请检查这台电脑的 Antigravity CLI。');
}

export class AgyAcp extends EventEmitter {
  #workspace;
  #distro;
  #executable;
  #child;
  #ready;
  #requestId = 0;
  #pending = new Map();
  #lastActivityAt = Date.now();

  constructor(workspace, { distro = null, executable } = {}) {
    super();
    this.#workspace = workspace;
    this.#distro = distro;
    this.#executable = executable;
  }

  connect() {
    this.#lastActivityAt = Date.now();
    if (this.#ready) return this.#ready;
    const child = this.#distro
      ? spawnWsl(this.#distro, 'exec ' + shellQuote(this.#executable || process.env.PIP_WSL_AGY_EXECUTABLE || 'agy') + ' acp --process-per-session', {
          cwd: toLinuxPath(this.#workspace, this.#distro) || '~',
        })
      : spawn(this.#executable || agyExecutable(), ['acp', '--process-per-session'], {
          cwd: this.#workspace, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
        });
    this.#child = child;
    const disconnected = error => {
      if (child !== this.#child) return;
      this.close(error?.code === 'ENOENT'
        ? new HttpError(503, this.#distro
          ? '在 WSL（' + this.#distro + '）中找不到 agy，请在 WSL 内安装并登录 Antigravity CLI。'
          : '找不到 agy。请在电脑上安装并登录 Antigravity CLI。', 'agy_missing')
        : undefined);
    };
    child.once('error', disconnected);
    child.once('close', disconnected);
    child.stdin.on('error', disconnected);
    createInterface({ input: child.stdout }).on('line', line => {
      if (child === this.#child) this.#receive(line);
    });
    const ready = this.#request('initialize', {
      protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: 'pip', title: 'Pip', version: packageInfo.version },
    }).then(result => {
      if (result?.protocolVersion !== 1) throw new HttpError(502, '这个 Antigravity CLI 版本与 Pip 的 ACP 协议不兼容。');
      return result.agentCapabilities ?? {};
    }).catch(error => {
      if (child === this.#child) this.close(error);
      throw error;
    });
    this.#ready = ready;
    return ready;
  }

  async call(method, params) {
    this.#lastActivityAt = Date.now();
    await this.connect();
    return this.#request(method, params);
  }

  notify(method, params) {
    this.#lastActivityAt = Date.now();
    this.#write({ method, params });
  }

  suspendIfIdle(maxIdleMs, now = Date.now()) {
    if (!this.#child || this.#pending.size > 0) return false;
    if (now - this.#lastActivityAt < maxIdleMs) return false;
    this.close();
    return true;
  }

  #write(message) {
    if (!this.#child?.stdin.writable) throw new HttpError(503, 'Antigravity CLI 已断开。', 'agy_disconnected');
    this.#child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  #request(method, params) {
    return new Promise((resolve, reject) => {
      const id = ++this.#requestId;
      const timer = method === 'session/prompt' ? undefined : setTimeout(() => {
        this.#pending.delete(id);
        reject(new HttpError(504, 'Antigravity CLI 响应超时，请在电脑上检查后再试。'));
      }, 30_000);
      this.#pending.set(id, { method, resolve, reject, timer });
      try { this.#write({ id, method, params }); }
      catch (error) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  }

  #receive(line) {
    this.#lastActivityAt = Date.now();
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (!message || typeof message !== 'object') return;
    const { id, method, params } = message;
    if (typeof method === 'string') {
      if (id == null) {
        if (method === 'session/update') this.emit('update', params);
        return;
      }
      try {
        if (method === 'session/request_permission') {
          const child = this.#child;
          let answered = false;
          const reply = outcome => {
            if (answered || child !== this.#child) return false;
            answered = true;
            try { this.#write({ id, result: { outcome } }); }
            catch (error) { this.close(error); return false; }
            return true;
          };
          if (!this.emit('permission', params, reply)) reply({ outcome: 'cancelled' });
        } else {
          this.#write({ id, error: { code: -32601, message: 'Pip does not implement this request' } });
        }
      } catch (error) {
        this.close(error);
      }
      return;
    }
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(failure(pending.method, message.error, this.#distro));
    else pending.resolve(message.result);
  }

  close(error = new HttpError(503, 'Antigravity CLI 已断开。', 'agy_disconnected')) {
    const child = this.#child;
    if (!child) return;
    this.#child = this.#ready = undefined;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.#pending.clear();
    child.stdin.end();
    child.kill();
    this.emit('disconnect');
  }
}
