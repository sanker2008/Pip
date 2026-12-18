import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { homedir } from 'node:os';
import { deliverables, openDeliverable } from './deliverables.mjs';
import { maxMemoryBundleBytes } from './bot-memory.mjs';
import { HttpError } from './conversations.mjs';
import { botEngine } from './engines.mjs';
import { imageLimit, imageRequestLimit } from './images.mjs';
import { body, json, queryEngine } from './http-json.mjs';

export async function workbenchRoutes(req, res, url, { workbench, engines, workspace, readAgyUsage }) {
  const path = url.pathname;
  if (path === '/api/workbench/activity' && req.method === 'GET') {
    return json(res, 200, workbench.activity(), { 'Cache-Control': 'no-store' });
  }
  const fileRoute = /^\/api\/workbench\/runs\/([a-f0-9-]+)\/files(?:\/([a-f0-9]{64}))?$/.exec(path);
  if (req.method === 'GET' && fileRoute) {
    const state = workbench.snapshot();
    const run = state.runs.find(row => row.id === fileRoute[1]);
    if (!run) throw new HttpError(404, '找不到这次执行。');
    const cwd = run.cwd || state.bindings.find(row => row.threadId === run.threadId)?.cwd;
    let roots = [cwd];
    const engine = botEngine(run.engine);
    if (run.projectId) {
      const project = engine === 'antigravity' ? engines.agyProjects.get(run.projectId) :
        (await engines.projects(engine).catch(() => [])).find(item => item.id === run.projectId);
      if (project) roots = project.roots;
    }
    if (engine === 'codex') {
      const extraRoots = engines.sources.codex.imageRoots?.(cwd) ??
        [join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images')];
      roots = [...roots, ...extraRoots];
    }
    const files = await deliverables(run.result, cwd, roots);
    if (!fileRoute[2]) return json(res, 200, { files: files.map(({ id, name, size }) => ({ id, name, size })) });
    const file = files.find(item => item.id === fileRoute[2]);
    const handle = file && await openDeliverable(file).catch(() => null);
    if (!handle) throw new HttpError(404, '文件已移动或更新，请重新打开运行记录。');
    const filename = encodeURIComponent(file.name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16));
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': file.size,
      'Content-Disposition': "attachment; filename*=UTF-8''" + filename });
    await pipeline(handle.createReadStream(), res);
    return;
  }
  if (path === '/api/workbench/antigravity-usage' && req.method === 'GET') {
    return json(res, 200, await readAgyUsage(), { 'Cache-Control': 'no-store' });
  }
  if (path === '/api/workbench/catalog' && req.method === 'GET') {
    return json(res, 200, await engines.runner(queryEngine(url)).catalog(url.searchParams.get('cwd') || workspace));
  }
  const canUploadAvatar = (req.method === 'POST' && path === '/api/workbench/bots') ||
    (req.method === 'PATCH' && /^\/api\/workbench\/bots\/[\w-]+$/.test(path));
  const sendingRoomMessage = req.method === 'POST' && /^\/api\/workbench\/rooms\/[\w-]+\/messages$/.test(path);
  const importingMemory = req.method === 'POST' && /^\/api\/workbench\/bots\/[\w-]+\/memory\/import$/.test(path);
  const limit = importingMemory ? maxMemoryBundleBytes + 64 * 1024 :
    sendingRoomMessage ? imageRequestLimit : 256 * 1024 + (canUploadAvatar ? imageLimit * 4 / 3 : 0);
  const data = ['POST', 'PATCH'].includes(req.method) ? await body(req, limit) : {};
  return json(res, 200, await workbench.request(req.method, path, data) ?? {});
}
