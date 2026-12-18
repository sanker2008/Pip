import { HttpError, recentLimits } from './conversations.mjs';
import { threadEngine } from './engines.mjs';
import { visibleRun } from './run-events.mjs';
import { imageCount, imageRequestLimit } from './images.mjs';
import { body, idPattern, input, json, queryEngine, validId } from './http-json.mjs';

const threadPattern = '(?:agy-)?' + idPattern;
const idRoute = new RegExp('^/api/threads/(' + threadPattern + ')(?:/(models|rename|archive|restore|send|stop|steer))?$');
export const validThreadId = new RegExp('^' + threadPattern + '$');

function messageInput(imageStore, { text = '', images = [] }) {
  if (typeof text !== 'string' || text.length > 16_000) {
    throw new HttpError(400, '消息最多可输入 16000 个字符。');
  }
  if (!Array.isArray(images) || images.length > imageCount) throw new HttpError(400, '每条消息最多发送 3 张图片。');
  const attachments = images.map((url) => {
    const image = imageStore.store(url);
    if (!image) throw new HttpError(400, '请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
    return image;
  });
  if (!text.trim() && !attachments.length) throw new HttpError(400, '请输入消息或添加图片。');
  return [text.trim(), attachments];
}

export async function threadRoutes(req, res, url, session, { engines, events, workbench, imageStore }) {
  const path = url.pathname;
  if (path === '/api/events' && req.method === 'GET') {
    const id = url.searchParams.get('id');
    if (!validThreadId.test(id ?? '')) throw new HttpError(400, '会话 ID 无效。');
    return events.subscribe(id, engines.runner(threadEngine(id)), res, {
      expiry: session.expiry, incremental: url.searchParams.get('incremental') === '1',
      desktop: session.desktop && req.headers['x-pip-local-desktop'] === '1',
    });
  }
  if (path === '/api/threads' && req.method === 'GET') {
    const archived = url.searchParams.get('archived') === '1';
    const paged = url.searchParams.get('paged') === '1';
    const requested = Number(url.searchParams.get('limit') ?? (paged ? 50 : 20));
    const page = { limit: requested, cursor: url.searchParams.get('cursor') };
    if (!paged && !archived && !recentLimits.includes(requested)) throw new HttpError(400, '请选择受支持的会话数量。');
    const result = await engines.list(queryEngine(url), { archived, paged, ...page });
    return json(res, 200, { ...result, threads: result.threads.map(thread => {
      const bot = workbench.botForThread(thread.id);
      return bot ? { ...thread, botName: bot.name } : thread;
    }) });
  }
  if (path === '/api/projects' && req.method === 'POST') {
    const data = await body(req);
    const name = input(data.name, 120, '项目名称');
    const project = await engines.createProject(queryEngine(url), { ...data, name });
    return json(res, 201, { project });
  }
  if (path === '/api/projects' && req.method === 'GET') {
    const projects = await engines.projects(queryEngine(url));
    return json(res, 200, { projects });
  }
  if (path === '/api/threads' && req.method === 'POST') {
    const { cwd, projectId } = await body(req);
    const directory = cwd == null ? undefined : input(cwd, 4096, '工作目录');
    const project = projectId == null ? undefined : input(projectId, 256, '项目');
    return json(res, 201, { thread: await engines.runner(queryEngine(url)).create(directory, project) });
  }
  const match = idRoute.exec(path);
  if (!match) throw new HttpError(404, '页面不存在。');
  const [, id, action] = match;
  const engine = threadEngine(id);
  const source = engines.runner(engine);
  if (action === 'models' && req.method === 'GET') return json(res, 200, await source.models(id));
  if (!action && req.method === 'GET') {
    const cursor = url.searchParams.get('cursor');
    if (cursor && cursor.length > 4096) throw new HttpError(400, '记录位置无效。');
    const result = await source.read(id, cursor, !cursor && url.searchParams.get('latest') === '1');
    workbench.observeBotHistory(id, result);
    if (url.searchParams.get('stream') === '1') delete result.run;
    else if (result.run) result.run = visibleRun(result.run, session.desktop && req.headers['x-pip-local-desktop'] === '1');
    const bot = workbench.botForThread(id);
    const botCodex = engine === 'codex' ? (bot?.engine === 'codex' ? bot : bot?.codexConfig) : null;
    if (bot) result.plans = workbench.scheduledForThread(id);
    if (bot) result.bot = { id: bot.id, name: bot.name, model: botCodex?.model || '', effort: botCodex?.effort || '', engine,
      avatarUrl: bot.avatarUrl, avatarBackground: bot.avatarBackground };
    return json(res, 200, result);
  }
  if (!action || action === 'models' || req.method !== 'POST') throw new HttpError(405, '此请求方式不可用。');
  if (engine === 'antigravity' && !['send', 'stop'].includes(action)) {
    throw new HttpError(405, '这个操作目前仅适用于 Codex 会话。');
  }

  const payload = await body(req, action === 'send' || action === 'steer' ? imageRequestLimit : undefined);
  if (action === 'rename') await source.rename(id, input(payload.name, 160, '标题'));
  if (action === 'archive') await source.archive(id, true);
  if (action === 'restore') await source.archive(id, false);
  if (action === 'stop') await source.interrupt(id);
  if (action === 'steer') {
    if (typeof payload.turnId !== 'string' || !validId.test(payload.turnId)) {
      throw new HttpError(400, '当前轮次无效，请刷新会话。');
    }
    await source.steer(id, payload.turnId, ...messageInput(imageStore, payload));
  }
  if (action === 'send') {
    const model = payload.model == null ? undefined : input(payload.model, 256, '模型');
    const effort = payload.effort == null ? undefined : input(payload.effort, 128, '推理等级');
    const bot = workbench.botForThread(id);
    const botCodex = engine === 'codex' ? (bot?.engine === 'codex' ? bot : bot?.codexConfig) : null;
    const [prompt, images] = messageInput(imageStore, payload);
    const turnOptions = await workbench.prepareBotTurn(id, prompt, {
      model: botCodex?.model, skills: botCodex?.skills, instructions: bot?.instructions, defaultEffort: botCodex?.effort, effort,
    });
    const result = await source.send(id, prompt, images, model, turnOptions);
    if (result.run) result.run = visibleRun(result.run, session.desktop && req.headers['x-pip-local-desktop'] === '1');
    return json(res, 202, result);
  }
  return json(res, 200, { ok: true });
}
