import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from './conversations.mjs';

const sidecarConnection = join(homedir(), '.gemini', 'antigravity', 'sidecar_data', 'pip-desktop', 'bridge', 'data', 'connection.json');
const blocked = () => new HttpError(503, 'Pip Desktop 插件未连接。请打开 Antigravity 并启用绑定到项目的 Sidecar。', 'agy_sidecar_offline');
const unconfirmed = () => new HttpError(504, 'Antigravity 未返回确认。请先在桌面项目中查看会话是否已创建。', 'agy_sidecar_unconfirmed');

async function readConnection(file) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 1024) return null;
    const bytes = Buffer.alloc(1025);
    const { bytesRead } = await handle.read(bytes);
    if (bytesRead > 1024) return null;
    const { port, key } = JSON.parse(bytes.subarray(0, bytesRead).toString('utf8'));
    return Number.isInteger(port) && port > 0 && port <= 65535 && typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)
      ? { port, key } : null;
  } finally {
    await handle.close();
  }
}

async function replyOk(response) {
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    return false;
  }
  const reader = response.body?.getReader();
  if (!reader) return false;
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) return JSON.parse(Buffer.concat(chunks).toString('utf8'))?.ok === true;
      size += value.length;
      if (size > 1024) {
        await reader.cancel();
        return false;
      }
      chunks.push(value);
    }
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

function request({ port, key }, path, timeout, prompt) {
  const headers = { Authorization: 'Bearer ' + key };
  const options = { headers, redirect: 'error', signal: AbortSignal.timeout(timeout) };
  if (prompt !== undefined) {
    headers['Content-Type'] = 'application/json';
    options.method = 'POST';
    options.body = JSON.stringify({ prompt });
  }
  return fetch('http://127.0.0.1:' + port + path, options);
}

export class AgySidecar {
  #file;

  constructor(file = sidecarConnection) { this.#file = file; }

  async #available() {
    try {
      const connection = await readConnection(this.#file);
      if (connection && await replyOk(await request(connection, '/status', 2000))) return connection;
    } catch { /* Missing, invalid or stale connection. */ }
    return null;
  }

  async status() {
    return { online: Boolean(await this.#available()) };
  }

  async create(prompt) {
    if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > 8000 || prompt.includes('\0')) {
      throw new HttpError(400, '请输入有效的首条消息，最多 8000 个字符。');
    }
    const connection = await this.#available();
    if (!connection) throw blocked();
    const response = await request(connection, '/conversation', 35_000, prompt).catch(() => { throw unconfirmed(); });
    if (await replyOk(response)) return { ok: true };
    if (response.status === 401 || response.status === 403) throw blocked();
    if (response.status === 409) throw new HttpError(409, '正在提交另一条桌面会话。', 'agy_sidecar_busy');
    if (response.ok || response.status === 504) throw unconfirmed();
    throw new HttpError(502, 'Antigravity 未确认创建会话，请检查 Sidecar 是否已绑定项目。', 'agy_sidecar_failed');
  }
}
