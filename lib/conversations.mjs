import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, normalize } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import MarkdownIt from 'markdown-it';
import { messageMarkdown } from '../web/message-markdown.mjs';
import { RpcError } from './codex.mjs';
import { readMessageTimes } from './message-times.mjs';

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

function messageText(text, imageStore) {
  return text.replace(inlineImage, (_, prefix, url) => prefix + (imageStore.preview(url) ?? '#'));
}

function embeddedImages(text, imageStore, cwd) {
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
      const reference = imageStore.referenceLocal(file, [cwd, generatedImages, ...extraImageRoots], cwd);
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

function projectMessage(item, imageStore, cwd) {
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
      ? { id: item.id, ...(item.clientId ? { clientId: item.clientId } : {}), role: 'user', text: body, images, imageSources: embeddedImages(body, imageStore, cwd) }
      : null;
  }
  if ((item.type === 'agentMessage' || item.type === 'plan') && item.text) {
    const text = messageText(item.text, imageStore);
    return { id: item.id, ...(item.phase ? { phase: item.phase } : {}), role: 'assistant', text, imageSources: embeddedImages(text, imageStore, cwd) };
  }
  return null;
}

function projectTurn(turn, imageStore, cwd, times, liveItems) {
  const messages = [];
  for (const item of turn.items ?? []) {
    const message = projectMessage(item, imageStore, cwd);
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
  #drafts = new Map();
  #runs = new Map();
  #mutating = new Set();
  #watchers = new Map();

  constructor(codex, workspace, imageStore) {
    super();
    this.#codex = codex;
    this.#workspace = workspace;
    this.#imageStore = imageStore;
    codex.on('notification', (method, params) => this.#onNotification(method, params));
    codex.on('disconnect', () => {
      this.#drafts.clear();
      this.#watchers.clear();
      for (const run of this.#runs.values()) {
        if (busy(run)) this.#finish(run, 'failed', '与电脑端 Codex 的连接已断开，请刷新会话后再试。');
      }
    });
    codex.on('interactive', (id) => {
      const run = this.#runs.get(id);
      if (!busy(run)) return;
      run.notice = '这一轮请求了交互或额外权限。请在 Codex 桌面客户端处理这类任务。';
      this.emit('changed', id);
    });
  }

  async list(archived, limit = 20) {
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
          entries.set(thread.id, metadata(thread));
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
    return { threads, workspace: this.#workspace };
  }

  async listPage(archived, options) {
    const { cursor, limit } = threadPageOptions(options);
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
        entries.set(thread.id, metadata(thread));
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
    return { threads, workspace: this.#workspace, cursor: nextCursor, boundaryUpdatedAt };
  }

  async projects() {
    const projects = new Map();
    const cursors = new Set();
    let cursor = null;
    do {
      const page = await this.#codex.call('project/list', { cursor, limit: 50, sortKey: 'position' });
      for (const { id, name, roots } of page.data) {
        projects.set(id, { id, name, roots: roots.map(({ path }) => path) });
      }
      cursor = page.nextCursor;
      if (cursors.has(cursor)) break;
      cursors.add(cursor);
    } while (cursor);
    return [...projects.values()];
  }

  async createProject(name, paths, idempotencyKey) {
    if (!Array.isArray(paths) || paths.length < 1 || paths.length > 32 ||
        paths.some(path => typeof path !== 'string' || path.length > 4096 || !isAbsolute(path))) {
      throw new HttpError(400, '请输入电脑上已有目录的绝对路径。');
    }
    const roots = [...new Set(paths.map(path => normalize(path)))];
    for (const root of roots) {
      if (!(await stat(root).catch(() => null))?.isDirectory()) throw new HttpError(400, '项目目录不存在：' + root);
    }
    const { project } = await this.#codex.call('project/create', {
      name, roots: roots.map(path => ({ path })), idempotencyKey,
    });
    return { id: project.id, name: project.name, roots: project.roots.map(root => root.path) };
  }

  async #modelList(provider) {
    const models = new Map();
    const cursors = new Set();
    let cursor = null;
    do {
      const page = await this.#codex.call('model/list', {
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

  async #skills(cwd) {
    const { data } = await this.#codex.call('skills/list', { cwds: [cwd] });
    return (data.find(item => item.cwd === cwd) ?? data[0])?.skills.filter(skill => skill.enabled) ?? [];
  }

  async catalog(cwd = this.#workspace) {
    const [models, skills] = await Promise.all([this.#modelList(), this.#skills(cwd)]);
    return {
      workspace: this.#workspace,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      models: [...models.values()],
      skills: skills.map(({ name, path, description }) => ({ name, path, description })),
    };
  }

  async models(id) {
    const thread = this.#drafts.get(id) ?? (await this.#codex.call('thread/read', {
      threadId: id, includeTurns: false,
    })).thread;
    return { current: thread.model ?? null, currentEffort: thread.reasoningEffort ?? null,
      models: [...(await this.#modelList(thread.modelProvider)).values()] };
  }

  async read(id, cursor, latestOnly = false) {
    const draft = this.#drafts.get(id);
    const thread = draft ?? (await this.#codex.call('thread/read', { threadId: id, includeTurns: false })).thread;
    let page;
    try {
      page = await this.#codex.call('thread/turns/list', {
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
    return {
      thread: { ...metadata(thread), model: thread.model ?? null, effort: thread.reasoningEffort ?? null },
      turns: page.data.map((turn) => projectTurn(turn, this.#imageStore, thread.cwd, times,
        run?.turnId === turn.id ? run.items : undefined)).reverse(),
      cursor: page.nextCursor ?? null,
      run: cursor || latestOnly ? undefined : this.run(id),
    };
  }

  async create(cwd, projectId, bot = {}) {
    let roots = [];
    if (projectId) {
      const { project } = await this.#codex.call('project/read', { projectId }).catch((error) => {
        if (error instanceof RpcError && /not found|unknown project/i.test(error.message)) {
          throw new HttpError(404, '找不到所选项目，请关闭窗口后重新选择。');
        }
        throw error;
      });
      roots = project.roots.map(({ path }) => path);
    }
    cwd ??= roots[0] ?? this.#workspace;
    if (roots.length) {
      if (!roots.includes(cwd)) throw new HttpError(400, '请从所选项目的工作目录中选择。');
    } else if (cwd !== this.#workspace) {
      const { threads } = await this.list(false, recentLimits.at(-1));
      if (!threads.some((entry) => entry.cwd === cwd)) {
        const archived = await this.list(true);
        if (!archived.threads.some((entry) => entry.cwd === cwd)) {
          throw new HttpError(400, '请从列表中选择一个工作目录。');
        }
      }
    }
    if (!(await stat(cwd).catch(() => null))?.isDirectory()) {
      throw new HttpError(400, '此工作目录已不存在。');
    }
    if (this.#drafts.size >= 20) throw new HttpError(409, '请先使用或归档已有的空会话。');
    const result = await this.#codex.call('thread/start', {
      cwd, ...(projectId ? { projectId } : {}), ...(roots.length ? { runtimeWorkspaceRoots: roots } : {}),
      ...(bot.model ? { model: bot.model } : {}),
    });
    const thread = { ...result.thread, model: result.model ?? result.thread.model,
      reasoningEffort: result.reasoningEffort ?? result.thread.reasoningEffort };
    this.#drafts.set(thread.id, thread);
    return metadata(thread);
  }

  async rename(id, name) {
    if (busy(this.#runs.get(id)) || this.#mutating.has(id)) {
      throw new HttpError(409, '请等待当前操作结束。');
    }
    this.#mutating.add(id);
    try {
      await this.#codex.call('thread/name/set', { threadId: id, name });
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
      const draft = archived && this.#drafts.get(id);
      if (draft && !this.#runs.has(id)) {
        await this.#codex.call('thread/unsubscribe', { threadId: id });
      } else {
        await this.#codex.call(archived ? 'thread/archive' : 'thread/unarchive', { threadId: id });
      }
      this.#drafts.delete(id);
    } finally {
      this.#mutating.delete(id);
    }
  }

  run(id) {
    const run = this.#runs.get(id);
    if (!run) return null;
    const { key, turnId, status, prompt, images, error, notice, promptTimestamp } = run;
    const messages = [...run.items.values()];
    const pending = !messages.some((message) => message.role === 'user');
    return {
      key, turnId, status, error, notice, messages,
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
      const { thread } = await this.#codex.call('thread/read', { threadId: id, includeTurns: false });
      if (!this.#watchers.has(id) || busy(this.#runs.get(id)) || this.#mutating.has(id)) return;
      if (!['idle', 'active'].includes(thread.status?.type)) return;
      const { thread: resumed } = await this.#codex.call('thread/resume', { threadId: id, excludeTurns: true });
      const current = this.#watchers.get(id);
      if (!current && !busy(this.#runs.get(id))) {
        await this.#codex.call('thread/unsubscribe', { threadId: id });
        return;
      }
      if (current) {
        current.attached = true;
        current.cwd = resumed.cwd;
      }
      if (resumed.status?.type === 'active') await this.#readActive(id, resumed.cwd);
    } finally {
      watch.checking = false;
    }
  }

  async release(id) {
    const watch = this.#watchers.get(id);
    this.#watchers.delete(id);
    if (watch?.attached && !busy(this.#runs.get(id)) && !this.#drafts.has(id) && !this.#mutating.has(id)) {
      await this.#codex.call('thread/unsubscribe', { threadId: id });
    }
  }

  #trackActive(id, turn, cwd) {
    const existing = this.#runs.get(id);
    if (existing?.turnId === turn.id) return existing;
    const messages = projectTurn(turn, this.#imageStore, cwd).messages;
    const run = {
      id, key: randomUUID(), status: 'inProgress', turnId: turn.id, cwd,
      prompt: messages.find((message) => message.role === 'user')?.text ?? '',
      items: new Map(messages.map((message) => [message.id, message])),
    };
    this.#runs.set(id, run);
    this.emit('changed', id);
    return run;
  }

  async #readActive(id, cwd) {
    const result = await this.#codex.call('thread/turns/list', {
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
      const draft = this.#drafts.get(id);
      let currentModel = draft?.model;
      let provider = draft?.modelProvider;
      if (!draft) {
        const result = await this.#codex.call('thread/resume', { threadId: id, excludeTurns: true });
        const { thread } = result;
        currentModel = result.model ?? thread.model;
        provider = result.modelProvider ?? thread.modelProvider;
        run.cwd = thread.cwd;
        const watch = this.#watchers.get(id);
        if (watch) {
          watch.attached = true;
          watch.cwd = thread.cwd;
        }
        if (thread.status?.type === 'active') {
          const active = await this.#readActive(id, thread.cwd);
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
        const { config } = await this.#codex.call('config/read', { cwd: run.cwd });
        model = config?.model || undefined;
      }
      let effort = options.effort;
      if (model || effort || defaultEffort) {
        const models = await this.#modelList(provider);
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
        const available = await this.#skills(run.cwd);
        for (const name of options.skills) {
          const skill = available.find(entry => entry.name === name);
          if (!skill) throw new HttpError(400, '工作目录中没有启用技能「' + name + '」。');
          input.push({ type: 'skill', name, path: skill.path });
        }
      }
      const result = await this.#codex.call('turn/start', {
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
    let error;
    for (const wait of [0, 150, 400, 750]) {
      if (wait) await delay(wait);
      if (!busy(run) || this.#runs.get(id) !== run) return;
      try {
        await this.#codex.call('turn/interrupt', { threadId: id, turnId: run.turnId });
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
      await this.#codex.call('turn/steer', {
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

  #onNotification(method, params) {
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
      const item = projectMessage(params.item, this.#imageStore, run.cwd);
      if (item) run.items.set(item.id, { ...item, timestamp: params.completedAtMs ?? Date.now() });
    }
    if (method === 'turn/completed') {
      this.#drafts.delete(run.id);
      let error;
      if (params.turn.status === 'failed') {
        const cause = params.turn.error;
        const unavailable = ['modelNotFound', 'model_not_found'].includes(cause?.codexErrorInfo)
          || /model.not.found|未設定模型|未设置模型/i.test(cause?.message || '');
        error = unavailable ? '此会话使用的模型在当前 API 分组不可用。请检查模型设置，并使用新的底层会话重试。'
          : '这一轮未完成。请在电脑端检查模型、第三方 API 配置和余额。';
      }
      this.#finish(run, params.turn.status, error);
      if (this.#watchers.has(run.id)) return;
      this.#mutating.add(run.id);
      this.#codex.call('thread/unsubscribe', { threadId: run.id })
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
}

export function publicError(error) {
  if (error instanceof HttpError) return error;
  if (error instanceof RpcError) {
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
