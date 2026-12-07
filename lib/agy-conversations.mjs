import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { AgyAcp } from './agy-acp.mjs';
import { HttpError, threadPageOptions } from './conversations.mjs';
import { writeState } from './service-control.mjs';

const busy = turn => turn?.status === 'inProgress';
const connectionLost = 'Antigravity CLI 已断开，Pip 无法确认这轮的结果。请查看记录后再决定是否重试。';
const restart = 'Pip 后台已重启，无法确认这一轮是否完成。请查看记录后再决定是否重新执行。';
const stopErrors = new Map([
  ['max_tokens', 'Antigravity 达到输出上限，当前结果可能不完整。'],
  ['max_turn_requests', 'Antigravity 达到本轮请求次数上限，当前结果可能不完整。'],
  ['refusal', 'Antigravity 拒绝继续这轮任务。'],
]);
const pageSize = 6;
const permissionTimeout = 90_000;
const permissionKinds = new Set(['allow_once', 'reject_once']);
const permissionDisplayLimit = 12_000;
const maximumPermissions = 16;
const modelOption = options => options?.find(option => option.type === 'select' && option.category === 'model');
const sessionConfig = capabilities => capabilities.sessionCapabilities ?? {};
const outside = () => new HttpError(404, '在 Pip 中找不到这条 Antigravity 会话。');
const timestamp = () => Math.floor(Date.now() / 1000);
const compareThreadPosition = (left, right) => right.updatedAt - left.updatedAt ||
  (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

const pathKey = p => process.platform === 'win32' ? p.toLowerCase() : p;

function normalizeSessionCwd(cwd, fallback) {
  if (typeof cwd !== 'string' || !cwd.trim()) return resolve(fallback);
  let cleaned = cwd.trim();
  if (process.platform === 'win32' && /^\/[a-z]:(?:[\\/]|$)/i.test(cleaned)) cleaned = cleaned.slice(1);
  if (!isAbsolute(cleaned)) return resolve(fallback);
  const resolved = resolve(cleaned);
  return process.platform === 'win32' && /^[a-z]:/.test(resolved)
    ? resolved[0].toUpperCase() + resolved.slice(1) : resolved;
}

function sessionUuid(value) {
  return typeof value === 'string' && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(value)
    ? value.toLowerCase() : null;
}

function parseUpdatedAt(value) {
  const seconds = typeof value === 'string' ? Date.parse(value) / 1000 : value;
  const time = Number.isFinite(seconds) ? Math.floor(seconds) : 0;
  return Number.isSafeInteger(time) && time >= 0 ? time : 0;
}

function listPosition(cursor) {
  if (cursor === null) return null;
  try {
    if (!/^[\w-]+$/.test(cursor)) throw Error();
    const data = Buffer.from(cursor, 'base64url');
    if (data.toString('base64url') !== cursor) throw Error();
    const position = JSON.parse(data.toString('utf8'));
    if (!Array.isArray(position) || position.length !== 3 || position[0] !== 1 ||
        !Number.isSafeInteger(position[1]) || position[1] < 0 ||
        typeof position[2] !== 'string' || !/^agy-[\da-f-]{36}$/.test(position[2])) throw Error();
    return { updatedAt: position[1], id: position[2] };
  } catch {
    throw new HttpError(400, 'Antigravity 会话列表位置无效。');
  }
}

function threadsOnDisk(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.version !== 1 || !Array.isArray(data.threads)) throw Error('Pip 的 Antigravity 会话记录格式无效。');
    return data.threads;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function publicThread(entry, supportsImages = null) {
  const { id, title, cwd, projectId, updatedAt, model } = entry;
  return { id, title, cwd, projectId, updatedAt, model, supportsImages, engine: 'antigravity', archived: false,
    status: busy(entry.turns.at(-1)) ? 'active' : 'idle' };
}

function publicRun(turn, permission) {
  return turn && { key: turn.id, turnId: turn.id, status: turn.status,
    error: turn.error, notice: turn.notice, messages: [...turn.messages], ...(permission ? { permission } : {}) };
}

function mergeReplay(turns, cached) {
  let prefix = true;
  for (const [index, turn] of turns.entries()) {
    const user = turn.messages.find(message => message.role === 'user');
    if (user && !user.text && !user.images.length && turn._botInstruction) user.text = turn._botInstruction;
    delete turn._botInstruction;
    const previous = cached[index];
    const previousUser = previous?.messages.find(message => message.role === 'user');
    prefix = prefix && user && previousUser && user.text.trim() === previousUser.text.trim();
    if (!prefix) continue;
    turn.id = previous.id;
    for (const message of turn.messages) {
      const original = previous.messages.find(item => item.role === message.role);
      if (!original) continue;
      for (const key of ['id', 'timestamp', 'clientId']) {
        if (key in original) message[key] = original[key];
      }
    }
  }
  return turns;
}

function availableModels(option) {
  // ACP allows select choices to be presented in named groups.
  return (option?.options ?? []).flatMap(choice => choice.options ?? [choice])
    .filter(choice => typeof choice.value === 'string' && typeof choice.name === 'string')
    .map(({ value, name, description }) => ({ id: value, name, description }));
}

function permissionOperation(toolCall) {
  const input = toolCall?.rawInput;
  const commands = typeof input === 'string' && toolCall?.kind === 'execute' ? [input] :
    [input?.command, input?.cmd].flat();
  const locations = Array.isArray(toolCall?.locations) ? toolCall.locations.map(location => location?.path) : [];
  const paths = [...locations, ...[input?.path, input?.paths, input?.cwd, input?.filePath, input?.file_path,
    input?.directory, input?.source, input?.destination].flat()];
  const known = new Set([...commands, ...paths].filter(value => typeof value === 'string' && value));
  const details = [...known].join('\n');
  return { details: details.length <= permissionDisplayLimit ? details : 'Antigravity 请求的操作详情过长。请在 Antigravity 中检查该操作。',
    oversize: details.length > permissionDisplayLimit };
}

async function checkedDirectory(path) {
  if (!path || !isAbsolute(path) || !(await stat(path).catch(() => null))?.isDirectory()) {
    throw new HttpError(400, 'Antigravity 的工作目录在运行 Pip 的电脑上不可用。');
  }
  return resolve(path);
}

export class AgyConversations extends EventEmitter {
  #workspace;
  #file;
  #client;
  #projectRoots;
  #listProjects;
  #syncIntervalMs;
  #syncing;
  #lastSyncedAt = 0;
  #hydrating = new Map();
  #images;
  #entries;
  #sessionIds = new Map();
  #options = new Map();
  #permissions = new Map();
  #supportsImages = null;
  #submitting = new Set();
  #loading = new Map();
  #closed = false;
  #recoveryPending;

  constructor({ workspace, file, rootsForProject = async () => [], listProjects = () => [],
    imageStore, client = new AgyAcp(workspace), syncIntervalMs = 3_000 }) {
    super();
    this.#workspace = workspace;
    this.#file = file;
    this.#client = client;
    this.#projectRoots = rootsForProject;
    this.#listProjects = listProjects;
    this.#syncIntervalMs = syncIntervalMs;
    this.#images = imageStore;
    this.#entries = new Map(threadsOnDisk(file).map(entry => [entry.id, entry]));
    // A duplicate server may read the file before it acquires the service socket.
    this.#recoveryPending = this.#interrupted(restart).length > 0;
    client.on('update', params => this.#update(params));
    client.on('permission', (params, reply) => this.#requestPermission(params, reply));
    client.on('disconnect', () => {
      this.#lastSyncedAt = 0;
      this.#sessionIds.clear();
      this.#options.clear();
      this.#supportsImages = null;
      for (const id of this.#permissions.keys()) this.#cancelPermissions(id);
      try { this.#recover(connectionLost); }
      catch (error) { console.error('保存 Antigravity 运行状态失败：' + error.message); }
    });
  }

  #write() {
    writeState(this.#file, { version: 1, threads: [...this.#entries.values()] });
    this.#recoveryPending = false;
  }

  start() {
    if (this.#recoveryPending) this.#write();
  }

  #interrupted(message) {
    const recovered = [...this.#entries.values()].filter(entry => busy(entry.turns.at(-1)));
    for (const entry of recovered) {
      const turn = entry.turns.at(-1);
      Object.assign(turn, { status: 'interrupted', error: message });
      delete turn.cancelling;
      entry.updatedAt = timestamp();
    }
    return recovered;
  }

  #recover(message) {
    const recovered = this.#interrupted(message);
    if (!recovered.length) return;
    try { this.#write(); }
    finally { for (const entry of recovered) this.emit('changed', entry.id); }
  }

  #entry(id) {
    const entry = this.#entries.get(id);
    if (!entry) throw outside();
    return entry;
  }

  #sessionParams(entry, capabilities) {
    if (entry.additionalDirectories.length && !sessionConfig(capabilities).additionalDirectories) {
      throw new HttpError(409, '此 Antigravity CLI 版本未启用额外项目目录，请更新 CLI 或使用单目录项目。');
    }
    return { cwd: entry.cwd, mcpServers: [],
      ...(entry.additionalDirectories.length ? { additionalDirectories: entry.additionalDirectories } : {}) };
  }

  async #connect() {
    const capabilities = await this.#client.connect();
    this.#supportsImages = capabilities.promptCapabilities?.image === true;
    return capabilities;
  }

  #receiveOptions(entry, options) {
    if (!Array.isArray(options)) return;
    const option = modelOption(options);
    this.#options.set(entry.id, option);
    entry.model = option?.currentValue ?? null;
  }

  async create(cwd, projectId) {
    if (this.#closed) throw new HttpError(503, 'Pip 已停止。');
    let roots = [];
    if (projectId) {
      const project = await this.#projectRoots(projectId);
      roots = Array.isArray(project) ? project : project?.roots ?? [];
      if (!roots.length) throw new HttpError(404, '找不到所选项目的工作目录。');
      roots = [...new Set(await Promise.all(roots.map(checkedDirectory)))];
    }
    const directory = await checkedDirectory(cwd ?? roots[0] ?? this.#workspace);
    if (roots.length && !roots.some(root => pathKey(root) === pathKey(directory))) throw new HttpError(400, '请在所选项目的目录中选择工作目录。');
    if (!roots.length && pathKey(directory) !== pathKey(resolve(this.#workspace)) &&
        ![...this.#entries.values()].some(entry => pathKey(entry.cwd) === pathKey(directory))) {
      throw new HttpError(400, '请使用默认工作目录，或从项目中选择目录。');
    }
    const entry = { cwd: directory, projectId: projectId ?? null, title: '新会话',
      updatedAt: timestamp(), additionalDirectories: roots.filter(root => pathKey(root) !== pathKey(directory)), turns: [], model: null };
    const capabilities = await this.#connect();
    const result = await this.#client.call('session/new', this.#sessionParams(entry, capabilities));
    if (this.#closed) throw new HttpError(503, 'Pip 已停止。');
    if (typeof result?.sessionId !== 'string' || !result.sessionId ||
        [...this.#entries.values()].some(entry => entry.sessionId === result.sessionId)) {
      throw new HttpError(502, 'Antigravity 返回了无效的会话标识。');
    }
    const sid = sessionUuid(result.sessionId);
    entry.id = 'agy-' + (sid && !this.#entries.has('agy-' + sid) ? sid : randomUUID());
    entry.syncedUpdatedAt = entry.updatedAt;
    this.#lastSyncedAt = 0;
    entry.sessionId = result.sessionId;
    this.#entries.set(entry.id, entry);
    this.#sessionIds.set(entry.sessionId, entry);
    this.#receiveOptions(entry, result.configOptions);
    try { this.#write(); }
    catch (error) {
      this.#entries.delete(entry.id);
      this.#sessionIds.delete(entry.sessionId);
      this.#options.delete(entry.id);
      throw error;
    }
    return publicThread(entry, this.#supportsImages);
  }

  async #load(entry, capabilities, { forceHistory = false } = {}) {
    if (this.#loading.has(entry.id)) return this.#loading.get(entry.id);
    const shouldHydrate = (forceHistory || entry.needsHydration) && !busy(entry.turns.at(-1));
    if (!shouldHydrate && this.#sessionIds.has(entry.sessionId)) return;
    const canResume = sessionConfig(capabilities).resume || capabilities.session_capabilities?.resume;
    const canLoad = capabilities.loadSession || capabilities.load_session ||
      sessionConfig(capabilities).load || capabilities.session_capabilities?.load;
    if (!canResume && !canLoad) throw new HttpError(409, '此 Antigravity CLI 版本不支持恢复会话。');
    if (shouldHydrate && !canLoad && forceHistory && !entry.turns.length) {
      throw new HttpError(409, '此 Antigravity CLI 版本不支持加载历史会话。');
    }
    const method = shouldHydrate && canLoad || !canResume ? 'session/load' : 'session/resume';
    const collector = shouldHydrate && canLoad ? { entry, turns: [], phase: 'idle' } : null;
    const params = { sessionId: entry.sessionId, ...this.#sessionParams(entry, capabilities) };
    if (collector) this.#hydrating.set(entry.sessionId, collector);
    const load = Promise.resolve().then(() => this.#client.call(method, params)).then(result => {
      if (collector) {
        const turns = mergeReplay(collector.turns, entry.turns);
        if (turns.length || !entry.turns.length) entry.turns = turns;
        delete entry.needsHydration;
      }
      this.#sessionIds.set(entry.sessionId, entry);
      this.#receiveOptions(entry, result?.configOptions);
      if (collector) this.#write();
    }).finally(() => {
      this.#hydrating.delete(entry.sessionId);
      this.#loading.delete(entry.id);
    });
    this.#loading.set(entry.id, load);
    return load;
  }

  #listThread(entry) {
    const thread = publicThread(entry, this.#supportsImages);
    if (this.#permissions.has(entry.id)) thread.needsAttention = true;
    return thread;
  }

  #projectForCwd(cwd) {
    return this.#listProjects().find(project =>
      project.roots.some(root => pathKey(resolve(root)) === pathKey(cwd)))?.id ?? null;
  }

  async #syncList() {
    if (this.#closed || typeof this.#client?.connect !== 'function' || typeof this.#client?.call !== 'function') return;
    if (this.#syncing) return this.#syncing;
    if (Date.now() - this.#lastSyncedAt < this.#syncIntervalMs) return;
    this.#syncing = this.#discover().finally(() => { this.#syncing = null; });
    return this.#syncing;
  }

  async #discover() {
    try {
      const capabilities = await this.#connect();
      const caps = capabilities.sessionCapabilities ?? capabilities.session_capabilities ?? {};
      if (!caps.list) return;
      const result = await this.#client.call('session/list', {});
      if (this.#closed || !Array.isArray(result?.sessions)) return;
      const known = new Map([...this.#entries.values()].map(entry => [entry.sessionId?.toLowerCase(), entry]));
      let dirty = false;
      for (const item of result.sessions) {
        const sid = sessionUuid(item?.sessionId);
        if (!sid) continue;
        const id = 'agy-' + sid;
        const title = typeof item.title === 'string' ? item.title.trim().slice(0, 200) : '';
        const time = parseUpdatedAt(item.updatedAt);
        const entry = known.get(sid) ?? this.#entries.get(id);
        if (!entry) {
          const cwd = normalizeSessionCwd(item.cwd, this.#workspace);
          this.#entries.set(id, { id, sessionId: sid, cwd, projectId: this.#projectForCwd(cwd),
            title: title || '新会话', updatedAt: time, syncedUpdatedAt: time, additionalDirectories: [],
            turns: [], model: null, needsHydration: true });
          dirty = true;
          continue;
        }
        if (entry.sessionId == null) { entry.sessionId = sid; dirty = true; }
        if (entry.projectId == null) {
          const matched = this.#projectForCwd(entry.cwd);
          if (matched) { entry.projectId = matched; dirty = true; }
        }
        if (busy(entry.turns.at(-1)) || this.#submitting.has(entry.id)) continue;
        const previous = entry.syncedUpdatedAt ?? entry.updatedAt;
        if (title && title !== entry.title && (!entry.title || entry.title === '新会话' || time > previous)) {
          entry.title = title;
          dirty = true;
        }
        if (time > previous) {
          entry.updatedAt = Math.max(entry.updatedAt, time);
          entry.needsHydration = true;
          dirty = true;
        }
        if (time > (entry.syncedUpdatedAt ?? 0)) { entry.syncedUpdatedAt = time; dirty = true; }
      }
      this.#lastSyncedAt = Date.now();
      if (dirty) {
        try { this.#write(); }
        catch (error) { console.error('保存 Antigravity 会话索引失败：' + error.message); }
      }
    } catch { /* Local history remains available while the CLI is offline. */ }
  }

  async list(limit = 20) {
    await this.#syncList();
    const threads = [...this.#entries.values()].map(entry => this.#listThread(entry))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    return { threads, workspace: this.#workspace };
  }

  async listPage(options) {
    const { cursor, limit } = threadPageOptions(options);
    const position = listPosition(cursor);
    await this.#syncList();
    const entries = [...this.#entries.values()]
      .filter(entry => !position || compareThreadPosition(entry, position) > 0)
      .sort(compareThreadPosition);
    const page = entries.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = entries.length > page.length
      ? Buffer.from(JSON.stringify([1, last.updatedAt, last.id])).toString('base64url') : null;
    return { threads: page.map(entry => this.#listThread(entry)),
      workspace: this.#workspace, cursor: nextCursor,
      boundaryUpdatedAt: Number.isFinite(last?.updatedAt) ? last.updatedAt : null };
  }

  catalog() {
    return { workspace: this.#workspace, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      models: [], skills: [] };
  }

  async read(id, cursor, latestOnly = false) {
    const entry = this.#entry(id);
    if (entry.needsHydration && !busy(entry.turns.at(-1)) && !this.#submitting.has(id) &&
        typeof this.#client?.connect === 'function') {
      try { await this.#load(entry, await this.#connect(), { forceHistory: true }); }
      catch (error) { if (!entry.turns.length) throw error; }
    }
    const end = cursor == null ? entry.turns.length : Number(cursor);
    if (!Number.isSafeInteger(end) || end < 0 || end > entry.turns.length) throw new HttpError(400, '记录位置无效。');
    const start = Math.max(0, end - (latestOnly ? 1 : pageSize));
    return { thread: publicThread(entry, this.#supportsImages), turns: structuredClone(entry.turns.slice(start, end)),
      cursor: start ? String(start) : null, run: cursor || latestOnly ? undefined : this.run(id) };
  }

  run(id) {
    return publicRun(this.#entries.get(id)?.turns.at(-1), this.#permissions.get(id)?.values().next().value?.view) ?? null;
  }

  async models(id) {
    const entry = this.#entry(id);
    await this.#load(entry, await this.#connect());
    const option = this.#options.get(id);
    return { current: option?.currentValue ?? null, models: availableModels(option), supportsImages: this.#supportsImages };
  }

  async #setModel(entry, selected) {
    if (!selected) return false;
    const option = this.#options.get(entry.id);
    if (!availableModels(option).some(model => model.id === selected)) {
      throw new HttpError(400, 'Antigravity 没有提供这个模型，请从会话中的模型列表选择。');
    }
    if (option.currentValue === selected) return true;
    const result = await this.#client.call('session/set_config_option', {
      sessionId: entry.sessionId, configId: option.id, value: selected,
    });
    this.#receiveOptions(entry, result?.configOptions);
    if (this.#options.get(entry.id)?.currentValue !== selected) {
      throw new HttpError(502, 'Antigravity 未确认所选模型，消息尚未发送。');
    }
    return true;
  }

  async send(id, prompt, images = [], model, options = {}) {
    const entry = this.#entry(id);
    const clientId = options.clientUserMessageId;
    const previous = clientId && entry.turns.find(turn => turn.messages[0]?.clientId === clientId);
    if (previous) return { run: publicRun(previous), modelApplied: false };
    if (this.#closed) throw new HttpError(503, 'Pip 已停止。');
    if (busy(entry.turns.at(-1)) || this.#submitting.has(id)) {
      throw new HttpError(409, 'Antigravity 正在执行这一轮，请等待完成。', 'thread_busy');
    }
    if (options.skills?.length) throw new HttpError(400, 'Antigravity 使用自己的本机技能，请移除此 Bot 的 Codex 技能配置。');
    this.#submitting.add(id);
    try {
      const capabilities = await this.#connect();
      if (images.length && !capabilities.promptCapabilities?.image) {
        throw new HttpError(400, '当前 Antigravity CLI 没有启用图片输入。');
      }
      await this.#load(entry, capabilities);
      const modelApplied = await this.#setModel(entry, model || options.model);
      if (this.#closed) throw new HttpError(503, 'Pip 已停止。');
      const input = [];
      if (options.instructions) input.push({ type: 'text', text: 'Pip Bot 工作说明：\n' + options.instructions });
      if (prompt) input.push({ type: 'text', text: prompt });
      for (const image of images) {
        const match = /^data:(image\/(?:jpeg|png|webp));base64,([a-z0-9+/=]+)$/i.exec(image.url);
        if (!match) throw new HttpError(400, '请选择 JPG、PNG 或 WebP 图片。');
        input.push({ type: 'image', mimeType: match[1], data: match[2] });
      }
      const turn = { id: randomUUID(), status: 'inProgress', messages: [{ id: randomUUID(), role: 'user', text: prompt,
        timestamp: Date.now(), images: images.map(image => image.src), ...(clientId ? { clientId } : {}) }] };
      entry.turns.push(turn);
      const prior = { title: entry.title, updatedAt: entry.updatedAt };
      if (entry.turns.length === 1 && prompt) entry.title = prompt.slice(0, 80).replace(/\s+/g, ' ');
      entry.updatedAt = timestamp();
      try { this.#write(); }
      catch (error) { entry.turns.pop(); Object.assign(entry, prior); throw error; }
      this.emit('changed', id);
      void this.#client.call('session/prompt', { sessionId: entry.sessionId, prompt: input }).then(result => {
        const stopReason = result?.stopReason;
        if (stopReason === 'cancelled') this.#finish(entry, turn, 'interrupted');
        else if (stopReason === 'end_turn') this.#finish(entry, turn, 'completed');
        else this.#finish(entry, turn, 'failed', stopErrors.get(stopReason) || 'Antigravity 未确认任务已完成。');
      }).catch(error => {
        const interrupted = error.code === 'agy_disconnected';
        this.#finish(entry, turn, interrupted ? 'interrupted' : 'failed', error.message);
      }).catch(error => console.error('保存 Antigravity 运行结果失败：' + error.message));
      return { run: this.run(id), modelApplied };
    } finally { this.#submitting.delete(id); }
  }

  #content(update) {
    const part = update.content;
    const text = part?.type === 'text' && typeof part.text === 'string' ? part.text : '';
    const image = part?.type === 'image' && this.#images?.preview('data:' + part.mimeType + ';base64,' + part.data);
    return { text, image };
  }

  #replay(collector, update) {
    const kind = update.sessionUpdate;
    if (kind === 'config_option_update') this.#receiveOptions(collector.entry, update.configOptions);
    if (['agent_thought_chunk', 'tool_call', 'tool_call_update'].includes(kind) && collector.turns.length) {
      collector.phase = 'agent';
    }
    if (kind !== 'user_message_chunk' && kind !== 'agent_message_chunk') return;
    const { text, image } = this.#content(update);
    if (!text && !image) return;
    const user = kind === 'user_message_chunk';
    let turn = collector.turns.at(-1);
    if (!turn || (user && collector.phase !== 'user')) {
      turn = { id: randomUUID(), status: 'completed', messages: [] };
      collector.turns.push(turn);
    }
    collector.phase = user ? 'user' : 'agent';
    const role = user ? 'user' : 'assistant';
    let message = turn.messages.at(-1);
    if (message?.role !== role) {
      message = { id: randomUUID(), role, text: '', timestamp: null,
        ...(user ? { images: [] } : { phase: 'final_answer' }) };
      turn.messages.push(message);
    }
    if (user && text.startsWith('Pip Bot 工作说明：\n')) turn._botInstruction = text;
    else message.text += text;
    if (image) (message.images ??= []).push(image);
  }

  #update({ sessionId, update } = {}) {
    const collector = this.#hydrating.get(sessionId);
    if (collector && update) return this.#replay(collector, update);
    const entry = this.#sessionIds.get(sessionId);
    if (!entry || !update) return;
    if (update.sessionUpdate === 'config_option_update') this.#receiveOptions(entry, update.configOptions);
    const turn = entry.turns.at(-1);
    if (!busy(turn) || update.sessionUpdate !== 'agent_message_chunk') return;
    const { text, image } = this.#content(update);
    if (!text && !image) return;
    const previous = turn.messages.at(-1);
    const message = previous?.role === 'assistant' ? { ...previous } :
      { id: randomUUID(), role: 'assistant', phase: 'final_answer', text: '', timestamp: Date.now() };
    message.text += text || '';
    if (image) message.images = [...(message.images ?? []), image];
    turn.messages[previous?.role === 'assistant' ? turn.messages.length - 1 : turn.messages.length] = message;
    this.emit('changed', entry.id);
  }

  #requestPermission({ sessionId, toolCall, options } = {}, reply) {
    const entry = this.#sessionIds.get(sessionId);
    const turn = entry?.turns.at(-1);
    if (!busy(turn) || turn.cancelling) return reply({ outcome: 'cancelled' });
    const pending = this.#permissions.get(entry.id) ?? new Map();
    if (pending.size >= maximumPermissions) return reply({ outcome: 'cancelled' });
    const { details, oversize } = permissionOperation(toolCall);
    const choices = (Array.isArray(options) ? options.slice(0, 32) : [])
      .filter(option => typeof option?.optionId === 'string' && option.optionId && option.optionId.length <= 256 &&
        permissionKinds.has(option.kind) && !(oversize && option.kind === 'allow_once'))
      .map(({ optionId, name, kind }) => ({ id: optionId, label: typeof name === 'string' ? name.slice(0, 250) : optionId, kind }));
    if (!choices.length) {
      turn.notice = 'Antigravity 请求了权限，但未提供一次性选项。Pip 已取消该请求。';
      this.emit('changed', entry.id);
      return reply({ outcome: 'cancelled' });
    }
    const id = randomUUID();
    const title = typeof toolCall?.title === 'string' && toolCall.title ? toolCall.title.slice(0, 500) : 'Antigravity 请求权限';
    const view = { id, title, ...(details ? { details } : {}), options: choices };
    const timer = setTimeout(() => {
      this.#takePermission(entry.id, id)?.reply({ outcome: 'cancelled' });
      if (busy(turn)) turn.notice = 'Antigravity 权限请求已超时并取消。';
      this.emit('changed', entry.id);
    }, permissionTimeout).unref();
    pending.set(id, { view, reply, timer, turn });
    this.#permissions.set(entry.id, pending);
    this.emit('changed', entry.id);
  }

  #takePermission(threadId, permissionId) {
    const pending = this.#permissions.get(threadId);
    const request = pending?.get(permissionId);
    if (!request) return;
    clearTimeout(request.timer);
    pending.delete(permissionId);
    if (!pending.size) this.#permissions.delete(threadId);
    return request;
  }

  #cancelPermissions(id) {
    const pending = this.#permissions.get(id);
    if (!pending) return;
    this.#permissions.delete(id);
    for (const { reply, timer } of pending.values()) {
      clearTimeout(timer);
      reply({ outcome: 'cancelled' });
    }
  }

  respondPermission(threadId, permissionId, optionId) {
    const request = this.#permissions.get(threadId)?.get(permissionId);
    if (!request || !busy(request.turn) || request.turn.cancelling) throw new HttpError(409, '这条权限请求已结束。');
    if (!request.view.options.some(option => option.id === optionId)) throw new HttpError(400, '请选择有效的一次性权限选项。');
    this.#takePermission(threadId, permissionId);
    const delivered = request.reply({ outcome: 'selected', optionId });
    this.emit('changed', threadId);
    if (!delivered) throw new HttpError(409, 'Antigravity 已断开，未能提交权限选择。');
  }

  #finish(entry, turn, status, error) {
    if (!busy(turn)) return;
    Object.assign(turn, { status, error });
    delete turn.cancelling;
    this.#cancelPermissions(entry.id);
    entry.updatedAt = timestamp();
    try { this.#write(); }
    finally { this.emit('changed', entry.id); }
  }

  async interrupt(id, expectedTurnId) {
    const entry = this.#entry(id);
    const turn = entry.turns.at(-1);
    if (!busy(turn) || expectedTurnId && expectedTurnId !== turn.id) throw new HttpError(409, 'Antigravity 当前没有可停止的这次运行。');
    if (turn.cancelling) return;
    this.#client.notify('session/cancel', { sessionId: entry.sessionId });
    turn.cancelling = true;
    this.#cancelPermissions(id);
    this.emit('changed', id);
  }

  async follow() { /* ACP already delivers updates for every Pip-started turn. */ }
  async release() { /* Sessions also serve scheduled work when the browser disconnects. */ }

  close() {
    this.#closed = true;
    for (const id of this.#permissions.keys()) this.#cancelPermissions(id);
    try { this.#recover(restart); }
    finally { this.#client.close(); }
  }
}
