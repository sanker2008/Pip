import { once } from 'node:events';
import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { isIPv4 } from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeState } from './service-control.mjs';

const run = promisify(execFile);

export function isTailAddress(ip) {
  if (!isIPv4(ip)) return false;
  const [first, second] = ip.split('.').map(Number);
  return first === 100 && second >= 64 && second <= 127;
}

export async function tailAddress(interfaces = networkInterfaces()) {
  const macTunnels = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal || !isTailAddress(entry.address)) continue;
      if (/^tailscale(?:\d+)?$/i.test(name)) return entry.address;
      if (process.platform === 'darwin' && /^utun\d+$/.test(name)) macTunnels.push(entry.address);
    }
  }
  if (macTunnels.length) {
    for (const cli of ['/Applications/Tailscale.app/Contents/MacOS/Tailscale', 'tailscale']) {
      try {
        const { stdout } = await run(cli, ['ip', '-4'], { timeout: 3000 });
        if (macTunnels.includes(stdout.trim())) return stdout.trim();
      } catch { /* Try the other macOS distribution. */ }
    }
  }
  return null;
}

// Only the extra socket is replaced when the overlay appears or disappears.
export class TailListener {
  #enabled = false;
  #server;
  #timer;
  #pending = Promise.resolve();
  #message = '';
  constructor(file, port, handler, discover = tailAddress) {
    this.file = file;
    this.port = port;
    this.handler = handler;
    this.discover = discover;
    try { this.#enabled = JSON.parse(readFileSync(file, 'utf8')).enabled === true; }
    catch (error) { if (error.code !== 'ENOENT') console.error('无法读取 Tailscale 设置'); }
  }

  status() {
    const bound = this.#server?.address();
    return { enabled: this.#enabled, url: bound ? 'http://' + bound.address + ':' + bound.port + '/' : '', message: this.#message };
  }

  refresh(enabled) {
    const operation = this.#pending.then(async () => {
      if (enabled !== undefined) {
        writeState(this.file, { enabled });
        this.#enabled = enabled;
      }
      clearTimeout(this.#timer);
      this.#message = '';
      try {
        const address = this.#enabled && await this.discover();
        if (this.#server && this.#server.address()?.address !== address) this.#closeSocket();
        if (address && !this.#server) {
          const server = createServer({ requestTimeout: 30000, headersTimeout: 15000 }, this.handler);
          const ready = once(server, 'listening');
          server.listen({ host: address, port: this.port, exclusive: true });
          await ready;
          this.#server = server;
        }
        if (this.#enabled && !address) this.#message = '等待电脑连接 Tailscale。手机和电脑需加入同一 Tailscale 网络。';
      } catch {
        this.#closeSocket();
        this.#message = '无法监听 Tailscale 地址，请检查客户端连接和端口占用。';
      }
      if (this.#enabled) this.#timer = setTimeout(() => this.refresh(), 15000).unref();
      return this.status();
    });
    this.#pending = operation.catch(() => {});
    return operation;
  }

  #closeSocket() {
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = undefined;
  }

  async close() {
    await this.#pending;
    clearTimeout(this.#timer);
    this.#closeSocket();
  }
}
