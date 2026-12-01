import { request } from 'node:http';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { runtimeFile, serviceSocket } from '../lib/service-control.mjs';

export async function control(action, port, address) {
  const { token } = JSON.parse(await readFile(runtimeFile('service', port), 'utf8'));
  if (!/^[a-f0-9]{64}$/.test(token)) throw Error('本机服务状态无效。');
  const body = JSON.stringify({ action, address });
  return new Promise((resolve, reject) => {
    const req = request({ socketPath: serviceSocket(port), path: '/_control', method: 'POST',
      headers: { 'X-Codex-Link-Control': token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
    }, res => {
      let text = '';
      res.setEncoding('utf8').on('data', chunk => { text += chunk; });
      res.on('error', reject).on('end', () => {
        try {
          const result = text ? JSON.parse(text) : {};
          if (res.statusCode >= 400) throw Error(result.error || '本机服务拒绝此操作。');
          resolve(result);
        } catch (err) { reject(err); }
      });
    });
    req.setTimeout(5000, () => req.destroy(Error('本机服务响应超时。')));
    req.on('error', reject).end(body);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = await control('desktop-session', Number(process.argv[2]));
    if (!/^codex_lan=[a-f0-9]{64};/.test(result.cookie)) throw Error('本机会话无效。');
    process.stdout.write(result.cookie.split(';')[0].slice('codex_lan='.length));
  } catch (err) { console.error(err.message); process.exitCode = 1; }
}
