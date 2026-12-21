import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import MarkdownIt from 'markdown-it';
import { messageMarkdown } from '../web/message-markdown.mjs';
import { RpcError, WslCodex } from './codex.mjs';
import { readMessageTimes } from './message-times.mjs';
import { fromLinuxPath, hostPathKey, parseWslPath, resolveInputDirectory, toLinuxPath } from './wsl.mjs';

export class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const recentLimits = [10, 20, 50, 100];
export function threadPageOptions({ cursor = null, limit = 50 } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, '会话每批数量须为 1 至 100。');
  if (cursor !== null && (typeof cursor !== 'string' || !cursor || cursor.length > 4096)) {
    throw new HttpError(400, '会话列表位置无效。');
  }
  return { cursor, limit };
}
const busy = (run) => run?.status === 'inProgress' || run?.status === 'starting';
const historyPageSize = 6;
const inlineImage = /(!\[[^\]\r\n]*\]\(<?)(data:image\/(?:jpeg|png|webp);base64,[a-zA-Z0-9+/]+={0,2})(?=>?[)\s])/g;
const markdownImages = messageMarkdown(MarkdownIt);
const generatedImages = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'generated_images');
const extraImageRoots = (process.env.PIP_IMAGE_ROOTS || '').split(delimiter).filter(Boolean);
const maxPageCursors = 64;

function messageText(text, imageStore) {
  return text.replace(inlineImage, (_, prefix, url) => prefix + (imageStore.preview(url) ?? '#'));
}

function embeddedImages(text, imageStore, cwd, imageRoots) {
  if (!text.includes('[')) return undefined;
  const references = Object.create(null);
  for (const block of markdownImages.parse(text, {})) {
    for (const token of block.children ?? []) {
      if (token.type !== 'image' && token.type !== 'link_open') continue;
      const source = token.attrGet(token.type === 'image' ? 'src' : 'href');
      if (!source || Object.hasOwn(references, source)) continue;
      let file;
      try {
        file = decodeURIComponent(source);
      } catch {
        continue;
      }
      const reference = imageStore.referenceLocal(file, imageRoots, cwd);
      if (reference) references[source] = reference;
    }
  }
  return Object.keys(references).length ? references : undefined;
}

function metadata(thread) {
  return {
    id: thread.id,
    archived: thread.archived === true || /(?:^|[\\/])archived_sessions[\\/]/.test(thread.path ?? ''),
    title: thread.name || thread.preview || '新会话',
    cwd: thread.cwd,
    projectId: thread.projectId ?? null,
    updatedAt: thread.updatedAt,
    status: thread.status?.type,
    ...(thread.status?.activeFlags?.some(flag => ['waitingOnApproval', 'waitingOnUserInput'].includes(flag)) ? { needsAttention: true } : {}),
  };
}

function projectMessage(item, imageStore, cwd, imageRoots) {
  if (item.type === 'userMessage') {
    const text = [];
    const images = [];
    for (const part of item.content ?? []) {
      if (part.type === 'text') {
        text.push(part.text);
        continue;
      }
      if (part.type === 'image' || part.type === 'localImage') {
        const source = part.type === 'localImage' ? imageStore.referenceLocal(part.path, undefined, cwd) : imageStore.preview(part.url);
        if (source) {
          images.push(source);
          continue;
        }
      }
      text.push('［附件］');
    }
    const body = messageText(text.join('\n'), imageStore);
    return text.length || images.length
      ? { id: item.id, ...(item.clientId ? { clientId: item.clientId } : {}), role: 'user', text: body, images, imageSources: embeddedImages(body, imageStore, cwd, imageRoots) }
      : null;
  }
  if ((item.type === 'agentMessage' || item.type === 'plan') && item.text) {
    const text = messageText(item.text, imageStore);
    return { id: item.id, ...(item.phase ? { phase: item.phase } : {}), role: 'assistant', text, imageSources: embeddedImages(text, imageStore, cwd, imageRoots) };
  }
  return null;
}

function projectTurn(turn, imageStore, cwd, imageRoots, times, liveItems) {
  const messages = [];
  for (const item of turn.items ?? []) {
    const message = projectMessage(item, imageStore, cwd, imageRoots);
    if (!message) continue;
    const live = liveItems?.get(item.id);
    const exact = times?.get(item.id) ?? (live?.approximateTime ? undefined : live?.timestamp);
    const turnTime = message.role === 'user' ? turn.startedAt : turn.completedAt;
    const timestamp = exact ?? (Number.isFinite(turnTime) ? turnTime * 1000 : null);
    messages.push({ ...message, timestamp, approximateTime: exact == null && timestamp != null });
  }
  return { id: turn.id, status: turn.status, messages };
}

function turnInput(prompt, images) {
  return [
    ...(prompt ? [{ type: 'text', text: prompt, text_elements: [] }] : []),
    ...images.map(({ url }) => ({ type: 'image', url })),
  ];
}

export class Conversations extends EventEmitter {
  #codex;
  #workspace;
  #imageStore;
  #listDistros;
  #listWorkspaces;
  #createWslClient;
  #wslClients = new Map();
  #wslCooldown = new Map();
  #rateLimitResetsAt = new Map();
  #threadOwners = new Map();
  #projectOwners = new Map();
  #pageCursors = new Map();
  #drafts = new Map();
  #runs = new Map();
  #mutating = new Set();
  #watchers = new Map();

  constructor(codex, workspace, imageStore, {
    listDistros = async () => [],
    listWorkspaces = async () => [],
    createWslClient = distro => new WslCodex(distro),
  } = {}) {
    super();
    this.#codex = codex;
    this.#workspace = workspace;
    this.#imageStore = imageStore;
    this.#listDistros = listDistros;
    this.#listWorkspaces = listWorkspaces;
    this.#createWslClient = createWslClient;
    this.#bindClient(codex, null);
  }

  #bindClient(client, distro) {
    client.on('notification', (method, params) => this.#onNotification(method, params, distro));
    client.on('disconnect', () => this.#onDisconnect(distro));
    client.on('interactive', (id) => {
      const run = this.#runs.get(id);
      if (!busy(run)) return;
      run.notice = '这一轮请求了交互或额外权限。请在 Codex 桌面客户端处理这类任务。';
      this.emit('changed', id);
    });
  }

  #onDisconnect(distro) {
    for (const [id] of this.#drafts) {
      if ((this.#threadOwners.get(id) ?? null) === distro) this.#drafts.delete(id);
    }
    for (const [id] of this.#watchers) {
      if ((this.#threadOwners.get(id) ?? null) === distro) this.#watchers.delete(id);
    }
    for (const run of this.#runs.values()) {
      if (busy(run) && (this.#threadOwners.get(run.id) ?? null) === distro) {
        this.#finish(run, 'failed', '与电脑端 Codex 的连接已断开，请刷新会话后再试。');
      }
    }
  }

  #wslClient(distro) {
    const key = distro.toLowerCase();
    let entry = this.#wslClients.get(key);
    if (!entry) {
      const client = this.#createWslClient(distro);
      this.#bindClient(client, distro);
      entry = { distro, client };
      this.#wslClients.set(key, entry);
    }
    return entry.client;
  }

  #clientForDistro(distro) {
    return distro ? this.#wslClient(distro) : this.#codex;
  }

  #toClientPath(distro, hostPath) {
    return distro && hostPath ? toLinuxPath(hostPath, distro) : hostPath;
  }

  #fromClientPath(distro, clientPath) {
    return distro && clientPath ? fromLinuxPath(clientPath, distro) : clientPath;
  }

  #mapThread(thread, distro) {
    if (!thread) return thread;
    const mapped = {
      ...thread,
      cwd: this.#fromClientPath(distro, thread.cwd),
      ...(thread.path ? { path: this.#fromClientPath(distro, thread.path) } : {}),
    };
    this.#threadOwners.set(thread.id, distro ?? null);
    return mapped;
  }

  imageRoots(cwd) {
    const wslRoots = [...this.#wslClients.values()]
      .map(({ client }) => client.codexHome && join(client.codexHome, 'generated_images'))
      .filter(Boolean);
    return [cwd, generatedImages, ...wslRoots, ...extraImageRoots].filter(Boolean);
  }

  activeWslDistros() {
    const distros = new Set();
    for (const distro of this.#threadOwners.values()) if (distro) distros.add(distro.toLowerCase());
    for (const distro of this.#projectOwners.values()) if (distro) distros.add(distro.toLowerCase());
    return [...distros];
  }

  #isWslCoolingDown(distro) {
    if (!distro) return false;
    const until = this.#wslCooldown.get(distro.toLowerCase());
    if (!until) return false;
    if (until <= Date.now()) {
      this.#wslCooldown.delete(distro.toLowerCase());
      return false;
    }
    return true;
  }

  #noteWslOutcome(distro, ok) {
    if (!distro) return;
    const key = distro.toLowerCase();
    if (ok) this.#wslCooldown.delete(key);
    else this.#wslCooldown.set(key, Date.now() + 300_000);
  }

  async #runtimeSources({ includeCoolingDown = false } = {}) {
    const distros = await this.#listDistros().catch(() => []);
    return [
      { key: 'host', distro: null, client: this.#codex },
      ...distros
        .filter(distro => includeCoolingDown || !this.#isWslCoolingDown(distro))
        .map(distro => ({ key: 'wsl:' + distro, distro, client: this.#wslClient(distro) })),
    ];
  }

  async #clientForThread(id) {
    const draft = this.#drafts.get(id);
    if (draft) {
      const distro = this.#threadOwners.get(id) ?? null;
      return { distro, client: this.#clientForDistro(distro), draft };
    }
    if (this.#threadOwners.has(id)) {
      const distro = this.#threadOwners.get(id);
      return { distro, client: this.#clientForDistro(distro) };
    }
    const sources = await this.#runtimeSources();
    let firstError;
    for (const source of sources) {
      try {
        const result = await source.client.call('thread/read', { threadId: id, includeTurns: false });
        if (result?.thread) {
          this.#threadOwners.set(id, source.distro);
          return { distro: source.distro, client: source.client, thread: this.#mapThread(result.thread, source.distro) };
        }
      } catch (error) {
        firstError ??= error;
      }
    }
    throw firstError ?? new HttpError(404, '找不到此会话，请刷新列表。');
  }

  async #clientForProject(projectId) {
    if (this.#projectOwners.has(projectId)) {
      const distro = this.#projectOwners.get(projectId);
      const client = this.#clientForDistro(distro);
      const { project } = await client.call('project/read', { projectId });
      return { distro, client, project };
    }
    const sources = await this.#runtimeSources();
    let lastError;
    for (const source of sources) {
      try {
        const { project } = await source.client.call('project/read', { projectId });
        if (project) {
          this.#projectOwners.set(projectId, source.distro);
          return { distro: source.distro, client: source.client, project };
        }
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new RpcError('project/read', 'unknown project');
  }

  #rememberCursor(payload) {
    const token = 'wsl-v1:' + randomUUID();
    this.#pageCursors.set(token, payload);
    if (this.#pageCursors.size > maxPageCursors) {
      this.#pageCursors.delete(this.#pageCursors.keys().next().value);
    }
    return token;
  }

  async list(archived, limit = 20) {
    const sources = await this.#runtimeSources();
    const wslWorkspaces = sources.length > 1 ? await this.#listWorkspaces().catch(() => []) : [];
    if (sources.length === 1) {
      const entries = new Map();
      if (!archived) {
        for (const draft of this.#drafts.values()) entries.set(draft.id, metadata(draft));
      }
      const cursors = new Set();
      let cursor = null;
      do {
        const result = await this.#codex.call('thread/list', {
          archived, cursor, limit, sortKey: 'updated_at', sortDirection: 'desc',
          includeAttachedThreads: false,
        });
        for (const thread of result.data) {
          if (!thread.parentThreadId && !thread.attachedToThreadId && !thread.ephemeral && !entries.has(thread.id)) {
            entries.set(thread.id, metadata(this.#mapThread(thread, null)));
          }
        }
        cursor = result.nextCursor;
        if (cursors.has(cursor)) break;
        cursors.add(cursor);
      } while (cursor && entries.size < limit);
      const threads = [...entries.values()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, limit);
      for (const thread of threads) {
        if (busy(this.#runs.get(thread.id))) thread.status = 'active';
      }
      return { threads, workspace: this.#workspace, ...(wslWorkspaces.length ? { wslWorkspaces } : {}) };
    }

    const perSource = await Promise.allSettled(sources.map(async source => {
      const collected = [];
      const cursors = new Set();
      let cursor = null;
      try {
        do {
          const result = await source.client.call('thread/list', {
            archived, cursor, limit, sortKey: 'updated_at', sortDirection: 'desc',
            includeAttachedThreads: false,
          });
          for (const thread of result.data) {
            if (!thread.parentThreadId && !thread.attachedToThreadId && !thread.ephemeral) {
              collected.push(metadata(this.#mapThread(thread, source.distro)));
            }
          }
          cursor = result.nextCursor;
          if (cursors.has(cursor)) break;
          cursors.add(cursor);
        } while (cursor && collected.length < limit);
        this.#noteWslOutcome(source.distro, true);
        return collected;
      } catch (error) {
        this.#noteWslOutcome(source.distro, false);
        throw error;
      }
    }));
    const fulfilled = perSource.filter(item => item.status === 'fulfilled');
    if (!fulfilled.length) throw perSource[0].reason;
    const entries = new Map();
    if (!archived) {
      for (const draft of this.#drafts.values()) entries.set(draft.id, metadata(draft));
    }
    for (const item of fulfilled) {
      for (const thread of item.value) {
        if (!entries.has(thread.id)) entries.set(thread.id, thread);
      }
    }
    const threads = [...entries.values()].sort((left, right) => right.updatedAt - left.updatedAt).slice(0, limit);
    for (const thread of threads) {
      if (busy(this.#runs.get(thread.id))) thread.status = 'active';
    }
    return { threads, workspace: this.#workspace, ...(wslWorkspaces.length ? { wslWorkspaces } : {}) };
  }

  async listPage(archived, options) {
    const { cursor, limit } = threadPageOptions(options);
    const sources = await this.#runtimeSources();
    const wslWorkspaces = sources.length > 1 ? await this.#listWorkspaces().catch(() => []) : [];
    if (sources.length === 1 && !cursor?.startsWith('wsl-v1:')) {
      const result = await this.#codex.call('thread/list', {
        archived, cursor, limit, sortKey: 'updated_at', sortDirection: 'desc',
        includeAttachedThreads: false,
      });
      const nextCursor = result.nextCursor ?? null;
      if (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor ||
          nextCursor.length > 4096 || nextCursor === cursor)) {
        throw new HttpError(502, 'Codex 返回了无效的会话列表位置，请刷新后重试。');
      }
      const entries = new Map();
      if (!archived && cursor === null) {
        for (const draft of this.#drafts.values()) entries.set(draft.id, metadata(draft));
      }
      for (const thread of result.data) {
        if (!thread.parentThreadId && !thread.attachedToThreadId && !thread.ephemeral && !entries.has(thread.id)) {
          entries.set(thread.id, metadata(this.#mapThread(thread, null)));
        }
      }
      // The cursor belongs to the complete upstream page. Truncating after merging
      // drafts or filtering children would permanently skip legitimate threads.
      const threads = [...entries.values()].sort((left, right) => right.updatedAt - left.updatedAt);
      for (const thread of threads) {
        if (busy(this.#runs.get(thread.id))) thread.status = 'active';
      }
      const rawTimes = result.data.map(thread => thread.updatedAt);
      const boundaryUpdatedAt = rawTimes.length && rawTimes.every(Number.isFinite) ? Math.min(...rawTimes) : null;
      return {
        threads, workspace: this.#workspace, cursor: nextCursor, boundaryUpdatedAt,
        ...(wslWorkspaces.length ? { wslWorkspaces } : {}),
      };
    }

    let state;
    if (cursor === null) {
      state = { archived, sources: Object.fromEntries(sources.map(s => [s.key, { cursor: null, done: false }])), buffer: [] };
    } else {
      state = this.#pageCursors.get(cursor);
      if (!state || state.archived !== archived) throw new HttpError(400, '会话列表位置无效。');
    }

    const fetches = await Promise.allSettled(sources.map(async source => {
      const sourceState = state.sources[source.key];
      if (!sourceState || sourceState.done) return { key: source.key, skipped: true, items: [], nextCursor: null, minRawTime: null };
      try {
        const result = await source.client.call('thread/list', {
          archived, cursor: sourceState.cursor, limit, sortKey: 'updated_at', sortDirection: 'desc',
          includeAttachedThreads: false,
        });
        this.#noteWslOutcome(source.distro, true);
        const nextCursor = result.nextCursor ?? null;
        if (nextCursor !== null && (typeof nextCursor !== 'string' || !nextCursor ||
            nextCursor.length > 4096 || nextCursor === sourceState.cursor)) {
          throw new HttpError(502, 'Codex 返回了无效的会话列表位置，请刷新后重试。');
        }
        const items = [];
        for (const thread of result.data) {
          if (!thread.parentThreadId && !thread.attachedToThreadId && !thread.ephemeral) {
            items.push(metadata(this.#mapThread(thread, source.distro)));
          }
        }
        const rawTimes = result.data.map(thread => thread.updatedAt).filter(Number.isFinite);
        const minRawTime = rawTimes.length ? Math.min(...rawTimes) : null;
        return { key: source.key, skipped: false, items, nextCursor, minRawTime };
      } catch (error) {
        if (!(error instanceof HttpError)) this.#noteWslOutcome(source.distro, false);
        throw error;
      }
    }));

    const activeResults = fetches.filter(f => f.status === 'fulfilled');
    if (!activeResults.some(f => !f.value.skipped) && cursor === null) {
      const failed = fetches.find(f => f.status === 'rejected');
      if (failed) throw failed.reason;
    }

    const nextSources = {};
    const horizons = [];
    const merged = new Map();
    for (const item of state.buffer) merged.set(item.id, item);
    for (const [index, result] of fetches.entries()) {
      const key = sources[index].key;
      if (result.status === 'rejected') {
        nextSources[key] = { cursor: null, done: true };
        continue;
      }
      const value = result.value;
      if (value.skipped) {
        nextSources[key] = state.sources[key] ?? { cursor: null, done: true };
        continue;
      }
      for (const thread of value.items) {
        if (!merged.has(thread.id)) merged.set(thread.id, thread);
      }
      nextSources[key] = { cursor: value.nextCursor, done: value.nextCursor === null };
      if (value.nextCursor !== null && value.minRawTime !== null) {
        horizons.push(value.minRawTime);
      }
    }

    const horizon = horizons.length ? Math.max(...horizons) : -Infinity;
    const sorted = [...merged.values()].sort((left, right) => right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
    const aboveHorizon = sorted.filter(item => item.updatedAt >= horizon);
    const belowHorizon = sorted.filter(item => item.updatedAt < horizon);
    const pageItems = aboveHorizon.slice(0, limit);
    const nextBuffer = [...aboveHorizon.slice(limit), ...belowHorizon];

    const entries = new Map();
    if (!archived && cursor === null) {
      for (const draft of this.#drafts.values()) entries.set(draft.id, metadata(draft));
    }
    for (const item of pageItems) {
      if (!entries.has(item.id)) entries.set(item.id, item);
    }
    const threads = [...entries.values()].sort((left, right) => right.updatedAt - left.updatedAt);
    for (const thread of threads) {
      if (busy(this.#runs.get(thread.id))) thread.status = 'active';
    }

    const hasMore = nextBuffer.length > 0 || Object.values(nextSources).some(s => !s.done);
    const nextCursor = hasMore ? this.#rememberCursor({ archived, sources: nextSources, buffer: nextBuffer }) : null;
    const boundaryUpdatedAt = aboveHorizon.length > limit
      ? pageItems.at(-1).updatedAt
      : horizons.length
        ? horizon
        : pageItems.length
          ? Math.min(...pageItems.map(t => t.updatedAt))
          : null;

    return {
      threads, workspace: this.#workspace, cursor: nextCursor, boundaryUpdatedAt,
      ...(wslWorkspaces.length ? { wslWorkspaces } : {}),
    };
  }

  async projects() {
    const sources = await this.#runtimeSources();
    const results = await Promise.allSettled(sources.map(async source => {
      const list = [];
      const cursors = new Set();
      let cursor = null;
      try {
        do {
          const page = await source.client.call('project/list', { cursor, limit: 50, sortKey: 'position' });
          for (const { id, name, roots } of page.data) {
            this.#projectOwners.set(id, source.distro);
            list.push({ id, name, roots: roots.map(({ path }) => this.#fromClientPath(source.distro, path)) });
          }
          cursor = page.nextCursor;
          if (cursors.has(cursor)) break;
          cursors.add(cursor);
        } while (cursor);
        this.#noteWslOutcome(source.distro, true);
        return list;
      } catch (error) {
        this.#noteWslOutcome(source.distro, false);
        throw error;
      }
    }));
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    if (!fulfilled.length) throw results[0].reason;
    const projects = new Map();
    for (const item of fulfilled) {
      for (const project of item.value) projects.set(project.id, project);
    }
    return [...projects.values()];
  }

  async createProject(name, paths, idempotencyKey) {
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > 32 ||
        paths.some(path => typeof path !== 'string' || path.length > 4096 || !path.trim())) {
      throw new HttpError(400, '请输入电脑上已有目录的绝对路径。');
    }
    const distros = await this.#listDistros().catch(() => []);
    const resolved = [];
    const seen = new Set();
    for (const rawPath of paths) {
      const directory = await resolveInputDirectory(rawPath, distros);
      if (!directory) {
        if (!isAbsolute(rawPath.trim()) && !/^[\w.-]{2,128}:\//.test(rawPath.trim())) {
          throw new HttpError(400, '请输入电脑上已有目录的绝对路径。');
        }
        throw new HttpError(400, '项目目录不存在：' + rawPath.trim());
      }
      const key = hostPathKey(directory);
      if (!seen.has(key)) {
        seen.add(key);
        resolved.push(directory);
      }
    }
    const wslDistros = [...new Set(resolved.map(dir => parseWslPath(dir)?.distro).filter(Boolean).map(d => d.toLowerCase()))];
    if (wslDistros.length > 1) {
      throw new HttpError(400, '同一项目不能同时包含多个不同 WSL 发行版的目录。');
    }
    const targetDistro = resolved.map(dir => parseWslPath(dir)?.distro).find(Boolean) ?? null;
    this.#noteWslOutcome(targetDistro, true);
    const client = this.#clientForDistro(targetDistro);
    const { project } = await client.call('project/create', {
      name,
      roots: resolved.map(path => ({ path: this.#toClientPath(targetDistro, path) })),
      idempotencyKey,
    });
    this.#projectOwners.set(project.id, targetDistro);
    return {
      id: project.id,
      name: project.name,
      roots: project.roots.map(root => this.#fromClientPath(targetDistro, root.path)),
    };
  }

  async #modelList(provider, client = this.#codex) {
    const models = new Map();
    const cursors = new Set();
    let cursor = null;
    do {
      const page = await client.call('model/list', {
        modelProvider: provider, cursor, limit: 50, includeHidden: false,
      });
      for (const entry of page.data) {
        const { model, displayName, hidden, isDefault, supportedReasoningEfforts, defaultReasoningEffort } = entry;
        if (!model || hidden) continue;
        const efforts = (supportedReasoningEfforts ?? []).map(option => option.reasoningEffort)
          .filter(value => typeof value === 'string' && value.length);
        models.set(model, { id: model, name: displayName || model, isDefault: isDefault === true,
          supportedReasoningEfforts: efforts, defaultReasoningEffort: defaultReasoningEffort ?? null });
      }
      cursor = page.nextCursor;
      if (cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursor);
    return models;
  }

  async #skills(cwd, client = this.#codex, distro = null) {
    const clientCwd = this.#toClientPath(distro, cwd);
    const { data } = await client.call('skills/list', { cwds: [clientCwd] });
    return (data.find(item => item.cwd === clientCwd) ?? data[0])?.skills.filter(skill => skill.enabled) ?? [];
  }

  async catalog(cwd = this.#workspace) {
    const wslTarget = parseWslPath(cwd);
    const sources = await this.#runtimeSources();
    const wslWorkspaces = sources.length > 1 ? await this.#listWorkspaces().catch(() => []) : [];
    if (wslTarget) {
      const client = this.#wslClient(wslTarget.distro);
      const [models, skills] = await Promise.all([
        this.#modelList(undefined, client),
        this.#skills(cwd, client, wslTarget.distro),
      ]);
      return {
        workspace: this.#workspace,
        ...(wslWorkspaces.length ? { wslWorkspaces } : {}),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        models: [...models.values()],
        skills: skills.map(({ name, path, description }) => ({ name, path, description })),
      };
    }
    if (sources.length === 1) {
      const [models, skills] = await Promise.all([this.#modelList(), this.#skills(cwd)]);
      return {
        workspace: this.#workspace,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        models: [...models.values()],
        skills: skills.map(({ name, path, description }) => ({ name, path, description })),
      };
    }

    const results = await Promise.allSettled(sources.map(async source => {
      const targetCwd = source.distro
        ? (wslWorkspaces.find(w => w.distro.toLowerCase() === source.distro.toLowerCase())?.workspace ??
           fromLinuxPath('/', source.distro))
        : cwd;
      try {
        const [models, skills] = await Promise.all([
          this.#modelList(undefined, source.client),
          this.#skills(targetCwd, source.client, source.distro),
        ]);
        this.#noteWslOutcome(source.distro, true);
        return { models, skills };
      } catch (error) {
        this.#noteWslOutcome(source.distro, false);
        throw error;
      }
    }));
    const fulfilled = results.filter(r => r.status === 'fulfilled');
    if (!fulfilled.length) throw results[0].reason;
    const models = new Map();
    const skills = new Map();
    for (const item of fulfilled) {
      for (const [id, model] of item.value.models) {
        if (!models.has(id)) models.set(id, model);
      }
      for (const skill of item.value.skills) {
        if (!skills.has(skill.name)) skills.set(skill.name, skill);
      }
    }
    return {
      workspace: this.#workspace,
      ...(wslWorkspaces.length ? { wslWorkspaces } : {}),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      models: [...models.values()],
      skills: [...skills.values()].map(({ name, path, description }) => ({ name, path, description })),
    };
  }

  async models(id) {
    const { distro, client, draft } = await this.#clientForThread(id);
    const thread = draft ?? this.#mapThread((await client.call('thread/read', {
      threadId: id, includeTurns: false,
    })).thread, distro);
    return { current: thread.model ?? null, currentEffort: thread.reasoningEffort ?? null,
      models: [...(await this.#modelList(thread.modelProvider, client)).values()] };
  }

  async read(id, cursor, latestOnly = false) {
    const { distro, client, draft } = await this.#clientForThread(id);
    const thread = draft ?? this.#mapThread((await client.call('thread/read', { threadId: id, includeTurns: false })).thread, distro);
    let page;
    try {
      page = await client.call('thread/turns/list', {
        threadId: id, cursor, limit: latestOnly ? 1 : historyPageSize, sortDirection: 'desc', itemsView: 'full',
      });
    } catch (error) {
      // A newly started turn can stream before the rollout store supports paging it.
      if (!draft || cursor || !(error instanceof RpcError) ||
          !/not found|not materialized|^list_turns is not supported yet$/i.test(error.message)) throw error;
      page = { data: [] };
    }
    const times = await readMessageTimes(thread.path, page.data);
    const run = this.#runs.get(id);
    const roots = this.imageRoots(thread.cwd);
    return {
      thread: { ...metadata(thread), model: thread.model ?? null, effort: thread.reasoningEffort ?? null },
      turns: page.data.map((turn) => projectTurn(turn, this.#imageStore, thread.cwd, roots, times,
        run?.turnId === turn.id ? run.items : undefined)).reverse(),
      cursor: page.nextCursor ?? null,
      run: cursor || latestOnly ? undefined : this.run(id),
    };
  }

  async create(cwd, projectId, bot = {}) {
    let roots = [];
    let distro = null;
    if (projectId) {
      const resolvedProject = await this.#clientForProject(projectId).catch((error) => {
        if (error instanceof RpcError && /not found|unknown project/i.test(error.message)) {
          throw new HttpError(404, '找不到所选项目，请关闭窗口后重新选择。');
        }
        throw error;
      });
      distro = resolvedProject.distro;
      roots = resolvedProject.project.roots.map(({ path }) => this.#fromClientPath(distro, path));
    }
    const distros = await this.#listDistros().catch(() => []);
    if (cwd) {
      const resolvedCwd = await resolveInputDirectory(cwd, distros);
      if (!resolvedCwd) throw new HttpError(400, '此工作目录已不存在。');
      cwd = resolvedCwd;
    } else {
      cwd = roots[0] ?? this.#workspace;
    }
    if (roots.length) {
      if (!roots.some(root => hostPathKey(root) === hostPathKey(cwd))) {
        throw new HttpError(400, '请从所选项目的工作目录中选择。');
      }
      // Keep the exact root string registered on the project when case differs on UNC distro.
      cwd = roots.find(root => hostPathKey(root) === hostPathKey(cwd)) ?? cwd;
    } else {
      distro = parseWslPath(cwd)?.distro ?? null;
      if (hostPathKey(cwd) !== hostPathKey(this.#workspace)) {
        const wslWorkspaces = distros.length ? await this.#listWorkspaces().catch(() => []) : [];
        const matchedWorkspace = wslWorkspaces.find(entry => hostPathKey(entry.workspace) === hostPathKey(cwd));
        if (matchedWorkspace) {
          distro ??= matchedWorkspace.distro;
        } else if (!bot?.trustedCwd) {
          const { threads } = await this.list(false, recentLimits.at(-1));
          if (!threads.some((entry) => hostPathKey(entry.cwd) === hostPathKey(cwd))) {
            const archived = await this.list(true);
            if (!archived.threads.some((entry) => hostPathKey(entry.cwd) === hostPathKey(cwd))) {
              throw new HttpError(400, '请从列表中选择一个工作目录。');
            }
          }
        }
      }
    }
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) {
      throw new HttpError(400, '此工作目录已不存在。');
    }
    if (this.#drafts.size >= 20) throw new HttpError(409, '请先使用或归档已有的空会话。');
    this.#noteWslOutcome(distro, true);
    const client = this.#clientForDistro(distro);
    const result = await client.call('thread/start', {
      cwd: this.#toClientPath(distro, cwd),
      ...(projectId ? { projectId } : {}),
      ...(roots.length ? { runtimeWorkspaceRoots: roots.map(root => this.#toClientPath(distro, root)) } : {}),
      ...(bot.model ? { model: bot.model } : {}),
    });
    const mapped = this.#mapThread(result.thread, distro);
    const thread = { ...mapped, model: result.model ?? mapped.model,
      reasoningEffort: result.reasoningEffort ?? mapped.reasoningEffort };
    this.#drafts.set(thread.id, thread);
    return metadata(thread);
  }

  async rename(id, name) {
    if (busy(this.#runs.get(id)) || this.#mutating.has(id)) {
      throw new HttpError(409, '请等待当前操作结束。');
    }
    this.#mutating.add(id);
    try {
      const { client } = await this.#clientForThread(id);
      await client.call('thread/name/set', { threadId: id, name });
      const draft = this.#drafts.get(id);
      if (draft) draft.name = name;
    } finally {
      this.#mutating.delete(id);
    }
  }

  async archive(id, archived) {
    if (busy(this.#runs.get(id)) || this.#mutating.has(id)) {
      throw new HttpError(409, '请等待当前操作结束。');
    }
    this.#mutating.add(id);
    try {
      const { client, draft } = await this.#clientForThread(id);
      if (archived && draft && !this.#runs.has(id)) {
        await client.call('thread/unsubscribe', { threadId: id });
      } else {
        await client.call(archived ? 'thread/archive' : 'thread/unarchive', { threadId: id });
      }
      this.#drafts.delete(id);
    } finally {
      this.#mutating.delete(id);
    }
  }

  run(id) {
    const run = this.#runs.get(id);
    if (!run) return null;
    const { key, turnId, status, prompt, images, error, errorCode, retryAfterAt, notice, promptTimestamp } = run;
    const messages = [...run.items.values()];
    const pending = !messages.some((message) => message.role === 'user');
    return {
      key, turnId, status, error, notice, messages,
      ...(errorCode ? { errorCode } : {}),
      ...(retryAfterAt ? { retryAfterAt } : {}),
      prompt: pending ? prompt : undefined,
      images: pending ? images : undefined,
      promptTimestamp: pending ? promptTimestamp : undefined,
    };
  }

  async follow(id) {
    const watch = this.#watchers.get(id) ?? { attached: false, checking: false };
    this.#watchers.set(id, watch);
    if (watch.checking || watch.attached || busy(this.#runs.get(id)) ||
        this.#mutating.has(id) || this.#drafts.has(id)) return;
    watch.checking = true;
    try {
      const { distro, client } = await this.#clientForThread(id);
      const { thread } = await client.call('thread/read', { threadId: id, includeTurns: false });
      if (!this.#watchers.has(id) || busy(this.#runs.get(id)) || this.#mutating.has(id)) return;
      if (!['idle', 'active'].includes(thread.status?.type)) return;
      const { thread: resumedRaw } = await client.call('thread/resume', { threadId: id, excludeTurns: true });
      const resumed = this.#mapThread(resumedRaw, distro);
      const current = this.#watchers.get(id);
      if (!current && !busy(this.#runs.get(id))) {
        await client.call('thread/unsubscribe', { threadId: id });
        return;
      }
      if (current) {
        current.attached = true;
        current.cwd = resumed.cwd;
      }
      if (resumed.status?.type === 'active') await this.#readActive(id, resumed.cwd, client);
    } finally {
      watch.checking = false;
    }
  }

  async release(id) {
    const watch = this.#watchers.get(id);
    this.#watchers.delete(id);
    if (watch?.attached && !busy(this.#runs.get(id)) && !this.#drafts.has(id) && !this.#mutating.has(id)) {
      const { client } = await this.#clientForThread(id);
      await client.call('thread/unsubscribe', { threadId: id });
    }
  }

  #trackActive(id, turn, cwd) {
    const existing = this.#runs.get(id);
    if (existing?.turnId === turn.id) return existing;
    const messages = projectTurn(turn, this.#imageStore, cwd, this.imageRoots(cwd)).messages;
    const run = {
      id, key: randomUUID(), status: 'inProgress', turnId: turn.id, cwd,
      prompt: messages.find((message) => message.role === 'user')?.text ?? '',
      items: new Map(messages.map((message) => [message.id, message])),
    };
    this.#runs.set(id, run);
    this.emit('changed', id);
    return run;
  }

  async #readActive(id, cwd, client) {
    const result = await client.call('thread/turns/list', {
      threadId: id, limit: 1, sortDirection: 'desc', itemsView: 'full',
    });
    const turn = result.data.find((entry) => entry.status === 'inProgress');
    if (turn) return this.#trackActive(id, turn, cwd);
    const current = this.#runs.get(id);
    return busy(current) && current.turnId ? current : null;
  }

  async send(id, prompt, images = [], model, options = {}) {
    const existing = this.#runs.get(id);
    const occupied = () => new HttpError(409, '会话正在执行其他工作。', 'thread_busy');
    const pendingSelection = model || options.effort;
    const selectionConflict = () => new HttpError(409, '这一轮已开始，所选模型或推理等级可在下一轮使用。');
    if (options.newTurnOnly && (busy(existing) || this.#mutating.has(id))) throw occupied();
    if (existing?.status === 'inProgress' && existing.turnId) {
      if (pendingSelection) throw selectionConflict();
      await this.steer(id, existing.turnId, prompt, images);
      return { run: this.run(id), modelApplied: false, effortApplied: false };
    }
    if (busy(existing) || this.#mutating.has(id)) {
      throw new HttpError(409, '请等待当前操作结束。');
    }
    for (const [key, run] of this.#runs) {
      if (!busy(run) && Date.now() - run.finishedAt > 20 * 60_000) this.#runs.delete(key);
    }
    const run = {
      id, key: randomUUID(), status: 'starting', prompt, promptTimestamp: Date.now(),
      images: images.map(({ src }) => src), items: new Map(), turnId: null, cwd: this.#drafts.get(id)?.cwd,
    };
    this.#runs.set(id, run);
    this.emit('changed', id);
    try {
      const { distro, client, draft } = await this.#clientForThread(id);
      let currentModel = draft?.model;
      let provider = draft?.modelProvider;
      if (!draft) {
        const result = await client.call('thread/resume', { threadId: id, excludeTurns: true });
        const thread = this.#mapThread(result.thread, distro);
        currentModel = result.model ?? thread.model;
        provider = result.modelProvider ?? thread.modelProvider;
        run.cwd = thread.cwd;
        const watch = this.#watchers.get(id);
        if (watch) {
          watch.attached = true;
          watch.cwd = thread.cwd;
        }
        if (thread.status?.type === 'active') {
          const active = await this.#readActive(id, thread.cwd, client);
          if (options.newTurnOnly) throw occupied();
          if (!active) throw new HttpError(409, '本轮状态已变化。消息仍在输入框，可以再发送。');
          if (pendingSelection) throw selectionConflict();
          await this.steer(id, active.turnId, prompt, images);
          return { run: this.run(id), modelApplied: false, effortApplied: false };
        }
      }
      // A Bot's default effort belongs to its configured model. Explicit turn settings take priority.
      const defaultEffort = !model || model === options.model ? options.defaultEffort : undefined;
      model ||= options.model || undefined;
      if (!model && options.model === '') {
        const { config } = await client.call('config/read', { cwd: this.#toClientPath(distro, run.cwd) });
        model = config?.model || undefined;
      }
      let effort = options.effort;
      if (model || effort || defaultEffort) {
        const models = await this.#modelList(provider, client);
        const effectiveModel = models.get(model || currentModel);
        if (model && !effectiveModel) throw new HttpError(400, '这个模型已不可用，请重新选择。');
        if (effort && !effectiveModel?.supportedReasoningEfforts.includes(effort)) {
          throw new HttpError(400, '当前模型未提供这个推理等级，请重新选择。');
        }
        if (!effort && effectiveModel?.supportedReasoningEfforts.includes(defaultEffort)) effort = defaultEffort;
      }
      const watch = this.#watchers.get(id);
      if (watch) {
        watch.attached = true;
        watch.cwd = run.cwd;
      }
      const input = turnInput(prompt, images);
      if (options.skills?.length) {
        const available = await this.#skills(run.cwd, client, distro);
        for (const name of options.skills) {
          const skill = available.find(entry => entry.name === name);
          if (!skill) throw new HttpError(400, '工作目录中没有启用技能「' + name + '」。');
          input.push({ type: 'skill', name, path: skill.path });
        }
      }
      const result = await client.call('turn/start', {
        threadId: id, input, ...(model ? { model } : {}), ...(effort ? { effort } : {}),
        ...(options.clientUserMessageId ? { clientUserMessageId: options.clientUserMessageId } : {}),
        ...(options.instructions ? { additionalContext: {
          pip_bot: { kind: 'application', value: options.instructions },
        } } : {}),
      });
      if (draft) {
        if (model && model !== draft.model) {
          draft.model = model;
          draft.reasoningEffort = null;
        }
        if (effort) draft.reasoningEffort = effort;
      }
      run.turnId ??= result.turn.id;
      if (run.status === 'starting') run.status = 'inProgress';
      this.emit('changed', id);
      return { run: this.run(id), modelApplied: Boolean(model), effortApplied: Boolean(effort) };
    } catch (error) {
      const failure = publicError(error);
      if (failure.code === 'thread_in_use' && !run.turnId) {
        this.#runs.delete(id);
        this.emit('changed', id);
      } else if (busy(run) && this.#runs.get(id) === run) {
        this.#finish(run, 'failed', failure.message);
      }
      throw error;
    }
  }

  async interrupt(id, expectedTurnId) {
    const run = this.#runs.get(id);
    if (expectedTurnId && run?.turnId !== expectedTurnId) throw new HttpError(409, '任务轮次已变化。');
    if (!run?.turnId || !busy(run)) throw new HttpError(409, '没有可中断的网页任务。');
    const { client } = await this.#clientForThread(id);
    let error;
    for (const wait of [0, 150, 400, 750]) {
      if (wait) await delay(wait);
      if (!busy(run) || this.#runs.get(id) !== run) return;
      try {
        await client.call('turn/interrupt', { threadId: id, turnId: run.turnId });
        return;
      } catch (failure) {
        if (!(failure instanceof RpcError)) throw failure;
        // A resumed turn can acquire its interrupt handle just after turn/start replies.
        error = failure;
      }
    }
    throw error;
  }

  async steer(id, expectedTurnId, prompt, images = []) {
    const run = this.#runs.get(id);
    const retry = new HttpError(409, '本轮状态已变化。消息仍在输入框，可以再发送。');
    if (!busy(run) || run.turnId !== expectedTurnId) throw retry;
    try {
      const { client } = await this.#clientForThread(id);
      await client.call('turn/steer', {
        threadId: id,
        expectedTurnId,
        input: turnInput(prompt, images),
      });
    } catch (error) {
      if (!(error instanceof RpcError)) throw error;
      if (!busy(run)) throw retry;
      throw new HttpError(409, '当前阶段无法追加指令。可以等本轮结束，或停止本轮后再发送。');
    }
  }

  #onNotification(method, params, distro) {
    if (method === 'account/rateLimits/updated') {
      const runtime = distro ? distro.toLowerCase() : '';
      const limits = params?.rateLimits;
      const resetSec = limits?.primary?.resetsAt ?? limits?.secondary?.resetsAt;
      if (limits?.rateLimitReachedType && Number.isFinite(resetSec) && resetSec * 1000 > Date.now()) {
        this.#rateLimitResetsAt.set(runtime, resetSec * 1000);
      } else if (limits && !limits.rateLimitReachedType) {
        this.#rateLimitResetsAt.delete(runtime);
      }
      return;
    }
    if (!['turn/started', 'item/agentMessage/delta', 'item/completed', 'turn/completed'].includes(method)) return;
    const id = params?.threadId;
    let run = this.#runs.get(id);
    if (!busy(run) && method === 'turn/started' && this.#watchers.has(id)) {
      run = this.#trackActive(id, params.turn, this.#watchers.get(id).cwd);
    }
    if (!busy(run)) return;
    const turnId = params.turnId ?? params.turn?.id;
    if (!turnId || (run.turnId && turnId !== run.turnId)) return;
    run.turnId = turnId;
    if (method === 'turn/started') run.status = 'inProgress';
    if (method === 'item/agentMessage/delta') {
      const existing = run.items.get(params.itemId);
      const text = (existing?.text ?? '') + params.delta;
      const timestamp = existing?.timestamp ?? Date.now();
      run.items.set(params.itemId, { id: params.itemId, role: 'assistant', text, timestamp });
    }
    if (method === 'item/completed') {
      const item = projectMessage(params.item, this.#imageStore, run.cwd, this.imageRoots(run.cwd));
      if (item) run.items.set(item.id, { ...item, timestamp: params.completedAtMs ?? Date.now() });
    }
    if (method === 'turn/completed') {
      this.#drafts.delete(run.id);
      let error;
      if (params.turn.status === 'failed') {
        const cause = params.turn.error;
        const info = cause?.codexErrorInfo;
        const rawMessage = cause?.message || '';
        const runtime = distro ? distro.toLowerCase() : '';
        if (info === 'usageLimitExceeded' || /usage.?limit|rate.?limit|quota.?exceeded/i.test(rawMessage)) {
          run.errorCode = 'codex_rate_limited';
          run.retryAfterAt = this.#rateLimitResetsAt.get(runtime) ?? null;
          error = '当前 Codex 账号已达到套餐使用限额，请等待额度窗口重置后再试。';
        } else if (info === 'unauthorized' || /unauthorized|\b401\b|login required|not logged in|authentication/i.test(rawMessage)) {
          run.errorCode = 'codex_auth_required';
          error = 'Codex 登录状态已失效或未授权，请在运行 Pip 的电脑上运行 codex login 重新登录。';
        } else if (info === 'contextWindowExceeded') {
          error = '当前会话上下文已超出模型上限，请新建会话后继续。';
        } else if (info === 'sandboxError') {
          error = 'Codex 沙箱执行受限，请在电脑端检查工作目录与沙箱权限设置。';
        } else if (['modelNotFound', 'model_not_found'].includes(info) || /model.not.found|未設定模型|未设置模型/i.test(rawMessage)) {
          error = '当前账号或所选配置暂不支持此模型，请切换可用模型并使用新会话重试。';
        } else {
          error = '这一轮未完成。请在电脑端检查 Codex 登录状态、所选模型或网络连接后重试。';
        }
      }
      this.#finish(run, params.turn.status, error);
      if (this.#watchers.has(run.id)) return;
      this.#mutating.add(run.id);
      this.#clientForDistro(distro).call('thread/unsubscribe', { threadId: run.id })
        .catch(() => undefined)
        .finally(() => this.#mutating.delete(run.id));
      return;
    }
    this.emit('changed', run.id);
  }

  #finish(run, status, error) {
    run.status = status;
    run.error = error;
    run.finishedAt = Date.now();
    this.emit('changed', run.id);
  }

  closeIfIdle(maxIdleMs, now = Date.now()) {
    if ([...this.#runs.values()].some(busy) || this.#watchers.size > 0 ||
        this.#mutating.size > 0 || this.#drafts.size > 0) return false;
    let closedAny = Boolean(this.#codex.suspendIfIdle?.(maxIdleMs, now));
    for (const { client } of this.#wslClients.values()) {
      if (client.suspendIfIdle?.(maxIdleMs, now)) closedAny = true;
    }
    return closedAny;
  }

  close() {
    for (const { client } of this.#wslClients.values()) client.close?.();
    this.#wslClients.clear();
  }
}

export function publicError(error) {
  if (error instanceof HttpError) return error;
  if (error instanceof RpcError) {
    if (error.code === -32001 || /server overloaded/i.test(error.message)) {
      return new HttpError(503, 'Codex 服务当前繁忙，请稍后重试。', 'codex_overloaded');
    }
    if (/unauthorized|not logged in|authentication required/i.test(error.message)) {
      return new HttpError(503, '请在运行 Pip 的电脑上运行 codex login 登录 Codex。', 'codex_auth_required');
    }
    if (/already has an active writer/i.test(error.message)) {
      return new HttpError(409, '这条会话由旧的桌面 Codex 占用。请在电脑控制面板用「打开共享 Codex」连接，然后重试原会话。', 'thread_in_use');
    }
    if (/not found|no rollout file|unknown thread/i.test(error.message)) {
      return new HttpError(404, '找不到此会话，请刷新列表。');
    }
    return new HttpError(502, 'Codex 操作未完成，请检查电脑端配置后刷新会话。');
  }
  return new HttpError(500, '服务暂时无法处理此请求。');
}
