import { fork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { runtimeFile, serviceSocket, writeState } from './service-control.mjs';

export class WebService extends EventEmitter {
  #port;
  #token;
  #address;
  #relay;
  #child;
  #listeningPort;
  #retry;
  #stateRetry;
  #failures = 0;
  #ready = false;
  #closed = false;

  constructor(port, token) {
    super();
    this.#port = port;
    this.#token = token;
  }

  get enabled() { return Boolean(this.#address); }
  get port() { return this.#ready ? this.#listeningPort : undefined; }

  start(address, relay) {
    if (this.#address) return;
    this.#address = address;
    this.#relay = relay;
    this.#failures = 0;
    if (!this.#child) this.#launch();
  }

  stop() {
    this.#address = undefined;
    clearTimeout(this.#retry);
    this.#retry = undefined;
    this.#ready = false;
    this.#publish();
    if (this.#child?.connected) {
      const child = this.#child;
      child.disconnect();
      // A gateway can still be draining IPC, upstream sockets or a legacy SSH tunnel.
      const deadline = setTimeout(() => child.kill(), 1500).unref();
      child.once('exit', () => clearTimeout(deadline));
    }
  }

  close() {
    this.#closed = true;
    this.stop();
  }

  #launch() {
    if (this.#closed || !this.#address) return;
    const child = fork(new URL('./web-gateway.mjs', import.meta.url),
      [this.#address, String(this.#port), serviceSocket(this.#port)], {
        env: { ...process.env, CODEX_LINK_GATEWAY_TOKEN: this.#token, PIP_ACTIVE_RELAY: this.#relay },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'], windowsHide: true,
      });
    this.#child = child;
    this.#publish();
    let onlineAt;
    child.on('message', (message) => {
      if (message?.type !== 'listening' || !Number.isInteger(message.port) || message.port < 1024 ||
          message.port > 65535 || child !== this.#child || !child.connected || !this.#address) return;
      this.#listeningPort = message.port;
      this.#ready = true;
      onlineAt = Date.now();
      this.#publish();
    });
    const stopped = () => {
      if (child !== this.#child) return;
      this.#child = undefined;
      this.#ready = false;
      this.#publish();
      if (!this.#address || this.#closed) return;
      if (onlineAt && Date.now() - onlineAt >= 15_000) this.#failures = 0;
      const delay = Math.min(1000 * 2 ** this.#failures++, 8000);
      this.#retry = setTimeout(() => {
        this.#retry = undefined;
        if (!this.#child) this.#launch();
      }, delay);
    };
    // With inherited stdio the process may exit before Node emits "close".
    child.once('exit', stopped);
    child.on('error', (error) => {
      console.error('网页进程操作失败 ' + (error.code ?? error.name));
      if (child.pid === undefined) stopped();
    });
  }

  #publish() {
    const snapshot = {
      pid: process.pid, gatewayPid: this.#child?.pid ?? null, address: this.#address ?? null,
      enabled: this.enabled, ready: this.#ready, port: this.port ?? null,
    };
    clearTimeout(this.#stateRetry);
    this.#saveSnapshot(snapshot);
    this.emit('status', snapshot);
  }

  #saveSnapshot(snapshot, attempt = 0) {
    try {
      writeState(runtimeFile('web', this.#port), snapshot);
    } catch (error) {
      if (!this.#closed && attempt < 5 && ['EPERM', 'EBUSY', 'EACCES'].includes(error.code)) {
        this.#stateRetry = setTimeout(() => this.#saveSnapshot(snapshot, attempt + 1), 100).unref();
      } else {
        console.error('网页状态写入失败 ' + (error.code ?? error.name));
      }
    }
  }
}
