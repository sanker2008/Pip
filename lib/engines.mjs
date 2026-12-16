import { HttpError } from './conversations.mjs';

export function botEngine(value = 'codex') {
  if (value === 'codex' || value === 'antigravity') return value;
  throw new HttpError(400, '请选择可用的执行引擎。');
}

export function threadEngine(id) {
  return id.startsWith('agy-') ? 'antigravity' : 'codex';
}

export class Engines {
  constructor({ conversations, antigravity, agyProjects }) {
    this.sources = { codex: conversations, antigravity };
    this.agyProjects = agyProjects;
  }

  runner(engine) {
    const name = botEngine(engine);
    const source = this.sources[name];
    if (!source) throw new HttpError(503, `${name === 'codex' ? 'Codex' : 'Antigravity'} 执行引擎不可用。`);
    return source;
  }

  list(engine, { archived, paged, limit, cursor }) {
    const source = this.runner(engine);
    if (engine === 'antigravity') {
      if (archived) throw new HttpError(405, 'Antigravity 会话暂不支持归档。');
      return paged ? source.listPage({ limit, cursor }) : source.list(limit);
    }
    return paged ? source.listPage(archived, { limit, cursor }) : source.list(archived, archived ? 20 : limit);
  }

  projects(engine) {
    return botEngine(engine) === 'antigravity' ? this.agyProjects.list() : this.runner(engine).projects();
  }

  createProject(engine, { name, roots, idempotencyKey }) {
    if (botEngine(engine) === 'antigravity') return this.agyProjects.create({ name, roots });
    if (typeof idempotencyKey !== 'string' || !idempotencyKey.trim() || idempotencyKey.length > 128) {
      throw new HttpError(400, '项目请求标识须为 1 至 128 个字符。');
    }
    return this.runner(engine).createProject(name, roots, idempotencyKey.trim());
  }
}
