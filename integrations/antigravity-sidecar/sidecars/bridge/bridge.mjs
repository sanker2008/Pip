import { execFile } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const submit = promisify(execFile);
const host = '127.0.0.1';
const bodyLimit = 64 * 1024;
const promptLimit = 8000;

function send(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', Connection: 'close' });
  res.end(JSON.stringify(value));
}

function fail(res, status, error) {
  send(res, status, { error });
}

async function readPrompt(req, res) {
  if (!/^application\/json(?:\s*;|\s*$)/i.test(req.headers['content-type'] || '')) {
    return fail(res, 415, '请求须使用 JSON。');
  }
  if (Number(req.headers['content-length']) > bodyLimit) return fail(res, 413, '请求超过 64 KiB。');
  const parts = [];
  let length = 0;
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length;
    if (length > bodyLimit) {
      req.resume();
      return fail(res, 413, '请求超过 64 KiB。');
    }
    parts.push(part);
  }
  let data;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)));
  } catch {
    return fail(res, 400, '无法读取 JSON 请求。');
  }
  if (typeof data?.prompt !== 'string' || !data.prompt.trim() || data.prompt.length > promptLimit || data.prompt.includes('\0')) {
    return fail(res, 400, '请输入有效的首条消息，最多 8000 个字符。');
  }
  return data.prompt;
}

function submitConversation(prompt) {
  return submit('agentapi', ['new-conversation', '--', prompt], { timeout: 30_000, windowsHide: true });
}

export async function startSidecar(dataDirectory, createConversation = submitConversation) {
  if (!dataDirectory || !isAbsolute(dataDirectory)) throw new Error('ANTIGRAVITY_EXECUTABLE_DATA_DIR must be an absolute path');
  const key = randomBytes(32).toString('hex');
  const credentials = Buffer.from('Bearer ' + key);
  const connectionFile = join(dataDirectory, 'connection.json');
  const temp = join(dataDirectory, '.connection-' + randomBytes(12).toString('hex') + '.tmp');
  let submitting = false;
  const server = createServer({
    requestTimeout: 10_000, headersTimeout: 5000, connectionsCheckingInterval: 1000,
  }, async (req, res) => {
    try {
      if (req.headers.host !== host + ':' + server.address()?.port || req.headers.origin) return fail(res, 403, '连接来源无效。');
      const auth = Buffer.from(req.headers.authorization || '');
      if (auth.length !== credentials.length || !timingSafeEqual(auth, credentials)) return fail(res, 401, '连接密钥无效。');
      if (req.method === 'GET' && req.url === '/status') return send(res, 200, { ok: true });
      if (req.method !== 'POST' || req.url !== '/conversation') return fail(res, 404, '找不到该操作。');
      if (submitting) return fail(res, 409, '正在提交另一条桌面会话。');
      submitting = true;
      try {
        const prompt = await readPrompt(req, res);
        if (prompt === undefined) return;
        try {
          await createConversation(prompt);
        } catch (error) {
          if (error.killed) return fail(res, 504, '等待 Antigravity 超时，请先在桌面端确认这条会话是否已创建。');
          return fail(res, 502, 'Antigravity 未确认创建会话，请检查 Sidecar 是否已绑定项目。');
        }
        send(res, 200, { ok: true });
      } finally {
        submitting = false;
      }
    } catch {
      if (!res.destroyed && !res.headersSent) fail(res, 400, '无法读取请求。');
    }
  });
  server.listen(0, host);
  try {
    await once(server, 'listening');
    await mkdir(dataDirectory, { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify({ port: server.address().port, key }), { flag: 'wx', mode: 0o600 });
    await rename(temp, connectionFile);
  } catch (error) {
    server.close();
    await rm(temp, { force: true }).catch(() => {});
    throw error;
  }
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dataDirectory = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR;
  const server = await startSidecar(dataDirectory);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => server.close());
  }
}
