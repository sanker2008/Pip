import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import { acceptsGzip } from './access.mjs';
import { HttpError } from './conversations.mjs';
import { botEngine } from './engines.mjs';

const compress = promisify(gzip);
export const idPattern = '[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}';
export const validId = new RegExp('^' + idPattern + '$');
export const queryEngine = url => botEngine(url.searchParams.get('engine') ?? undefined);

export async function json(res, status, data, headers) {
  let output = Buffer.from(JSON.stringify(data));
  if (output.length >= 1024 && acceptsGzip(res.req)) {
    const compressed = await compress(output).catch(() => output);
    if (compressed.length < output.length) {
      output = compressed;
      res.setHeader('Content-Encoding', 'gzip');
    }
  }
  if (res.destroyed) return;
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Content-Length': output.length,
    Vary: 'Accept-Encoding', ...headers,
  });
  res.end(output);
}

export async function body(req, limit = 64 * 1024) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw new HttpError(415, '请求须使用 JSON。');
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) throw new HttpError(413, '请求内容太长。');
    chunks.push(chunk);
  }
  let value;
  try {
    value = JSON.parse(Buffer.concat(chunks));
  } catch {
    throw new HttpError(400, '请求内容无效。');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, '请求内容无效。');
  return value;
}

export function input(value, limit, label) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    throw new HttpError(400, label + '须为 1 至 ' + limit + ' 个字符。');
  }
  return value.trim();
}
