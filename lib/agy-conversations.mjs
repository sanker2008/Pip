import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { AgyAcp, agyExecutable } from './agy-acp.mjs';
import { HttpError, threadPageOptions } from './conversations.mjs';
import { writeState } from './service-control.mjs';
import { execWsl, fromLinuxPath, hostPathKey, normalizeHostPath, parseWslPath, resolveInputDirectory, shellQuote, toLinuxPath } from './wsl.mjs';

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
const exec = promisify(execFile);
const selectOption = (options, category) => options.find(option => option.type === 'select' && option.category === category);
const sessionConfig = capabilities => capabilities.sessionCapabilities ?? {};
const outside = () => new HttpError(404, '在 Pip 中找不到这条 Antigravity 会话。');
const timestamp = () => Math.floor(Date.now() / 1000);
const compareThreadPosition = (left, right) => right.updatedAt - left.updatedAt ||
  (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

function normalizeSessionCwd(cwd, fallback, distro = null) {
  if (typeof cwd !== 'string' || !cwd.trim()) return normalizeHostPath(fallback);
  let cleaned = cwd.trim();
  if (distro) cleaned = fromLinuxPath(cleaned, distro);
  if (process.platform === 'win32' && /^\/[a-z]:(?:[\\/]|$)/i.test(cleaned)) cleaned = cleaned.slice(1);
  if (!isAbsolute(cleaned)) return normalizeHostPath(fallback);
  return normalizeHostPath(cleaned);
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

function publicRun(turn, permission) {
  return turn && { key: turn.id, turnId: turn.id, status: turn.status,
    error: turn.error, ...(turn.errorCode ? { errorCode: turn.errorCode } : {}), notice: turn.notice,
    ...(turn.progress ? { progress: turn.progress } : {}),
    ...(turn.swarmWorkers?.length ? { swarmWorkers: turn.swarmWorkers.map(worker => ({ ...worker })) } : {}),
    messages: [...turn.messages], ...(permission ? { permission } : {}) };
}

const isSwarmPrompt = prompt => typeof prompt === 'string' && /^\/swarm(?:\s|$)/.test(prompt);
const botInstructionPrefix = 'Pip Bot 工作说明：\n';
const maxSwarmWorkers = 32;
const maxSwarmCalls = maxSwarmWorkers * 4;
const swarmWorkerStatuses = new Map([
  ['pending', 'adding'], ['in_progress', 'adding'], ['completed', 'added'], ['failed', 'failed'],
]);

function updateSwarmWorker(turn, calls, update) {
  if (!['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return;
  const toolCallId = typeof update.toolCallId === 'string' && update.toolCallId.length <= 256 ? update.toolCallId : '';
  const status = swarmWorkerStatuses.get(update.status ?? 'pending');
  if (!status) return;
  const tracked = calls.get(toolCallId);
  if (tracked) {
    // ACP often sends just the call ID and status, including for a superseded attempt.
    if (!turn.swarmWorkers.includes(tracked)) return;
    const changed = tracked.status === 'adding' && status !== 'adding';
    if (changed) tracked.status = status;
    return { worker: tracked, changed };
  }
  const rawName = update.rawInput?.name;
  if (update.name !== 'swarm' || update.rawInput?.action !== 'add' || typeof rawName !== 'string') return;
  const name = rawName.trim().slice(0, 100);
  if (!name || toolCallId && calls.size >= maxSwarmCalls) return;
  const workers = turn.swarmWorkers ??= [];
  const index = workers.findIndex(worker => worker.name === name);
  const previous = workers[index];
  if (previous?.status === 'added' || index < 0 && workers.length >= maxSwarmWorkers) return;
  const worker = { name, status };
  if (index < 0) workers.push(worker);
  else workers[index] = worker;
  if (toolCallId) calls.set(toolCallId, worker);
  return { worker, changed: previous?.status !== status };
}

function swarmProgress(update, worker) {
  if (update.sessionUpdate === 'plan' && Array.isArray(update.entries)) {
    const entry = update.entries.find(item => item?.status === 'in_progress');
    return typeof entry?.content === 'string' ? entry.content.trim().slice(0, 250) : '';
  }
  if (!['tool_call', 'tool_call_update'].includes(update.sessionUpdate)) return '';
  const title = typeof update.title === 'string' ? update.title.trim().slice(0, 200) : '';
  if (worker) {
    if (worker.status === 'added') return '已添加协作成员 ' + worker.name;
    if (worker.status === 'adding') return '正在添加协作成员 ' + worker.name;
    if (worker.status === 'failed') return '添加协作成员 ' + worker.name + ' 失败';
  }
  if (!title) return '';
  const status = { pending: '等待执行', in_progress: '执行中', completed: '已完成', failed: '失败' }[update.status];
  return status ? title + ' · ' + status : title;
}

function mergeReplay(turns, cached) {
  let prefix = true;
  for (const [index, turn] of turns.entries()) {
    const user = turn.messages.find(message => message.role === 'user');
    if (user && !user.text && !user.images.length && turn._botInstruction) user.text = turn._botInstruction;
    delete turn._botInstruction;
    const previous = cached[index];
    const previousUser = previous?.messages.find(message => message.role === 'user');
    if (prefix && user && isSwarmPrompt(previousUser?.text) && user.text.startsWith(previousUser.text + '\n\n' + botInstructionPrefix)) {
      user.text = previousUser.text;
    }
    prefix = prefix && user && previousUser && user.text.trim() === previousUser.text.trim();
    if (!prefix) continue;
    turn.id = previous.id;
    if (previous.swarmWorkers?.length) turn.swarmWorkers = previous.swarmWorkers;
    // ACP replays messages without the stop reason returned by the original swarm prompt.
    if (isSwarmPrompt(previousUser.text) &&
        (previous.status === 'failed' || previous.status === 'interrupted' && !previous.error)) {
      turn.status = previous.status;
      if (previous.error) turn.error = previous.error;
    }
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

function availableChoices(option) {
  // ACP allows select choices to be presented in named groups.
  return (option?.options ?? []).flatMap(choice => choice.options ?? [choice])
    .filter(choice => typeof choice.value === 'string' && typeof choice.name === 'string')
    .map(({ value, name, description }) => ({ id: value, name, description }));
}

function parseModelsReport(stdout) {
  const report = JSON.parse(stdout);
  const models = report.command?.data?.models;
  return report.status === 'SUCCESS' && report.command?.name === 'models' && Array.isArray(models)
    ? models.filter(model => typeof model?.id === 'string' && typeof model.label === 'string') : [];
}

async function listModelVariants(cwd) {
  const { stdout } = await exec(agyExecutable(), ['--output-format', 'json', 'models'], {
    cwd, windowsHide: true, timeout: 10_000, maxBuffer: 512 * 1024,
  });
  return parseModelsReport(stdout);
}

async function listWslModelVariants(distro) {
  const { stdout } = await execWsl(distro, shellQuote(process.env.PIP_WSL_AGY_EXECUTABLE || 'agy') + ' --output-format json models', {
    timeout: 10_000, maxBuffer: 512 * 1024,
  });
  return parseModelsReport(stdout);
}

// ACP advertises the active model's levels. The CLI catalog lists the other models'
// exact variants, e.g. "gemini-4-carbon-low" / "Gemini 4 Carbon (Low)".
function variantEfforts(model, variants) {
  const prefix = model.id + '-';
  const efforts = variants.flatMap(({ id, label }) => {
    if (!id.startsWith(prefix)) return [];
    const effort = id.slice(prefix.length);
    const suffix = label.slice(model.name.length);
    return effort && label.startsWith(model.name) && suffix.toLowerCase() === ' (' + effort + ')' ? [effort] : [];
  });
  if (efforts.length) return [...new Set(efforts)];
  if (variants.some(variant => variant.id === model.id && variant.label === model.name)) return [];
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

async function checkedDirectory(path, distros = []) {
  const resolved = await resolveInputDirectory(path, distros);
  if (!resolved) {
    throw new HttpError(400, 'Antigravity 的工作目录在运行 Pip 的电脑上不可用。');
  }
  return resolved;
}

export class AgyConversations extends EventEmitter {
  #workspace;
  #file;
  #client;
  #wslClients = new Map();
  #wslCooldown = new Map();
  #listDistros;
  #listWorkspaces;
  #createWslClient;
  #readWslModelVariants;
  #projectRoots;
  #listProjects;
  #syncIntervalMs;
  #syncing;
  #lastSyncedAt = 0;
  #hydrating = new Map();
  #images;
  #entries;
  #sessionIds = new Map();
  #commands = new Map();
  #swarmCalls = new WeakMap();
  #opening = new Map();
  #options = new Map();
  #listModelVariants;
  #variantCache = new Map();
  #permissions = new Map();
  #supportsImages = new Map();
  #submitting = new Set();
  #loading = new Map();
  #closed = false;
  #recoveryPending;

  constructor({ workspace, file, rootsForProject = async () => [], listProjects = () => [],
    imageStore, client = new AgyAcp(workspace), syncIntervalMs = 3_000, readModelVariants = listModelVariants,
    listDistros = async () => [], listWorkspaces = async () => [],
    createWslClient = distro => new AgyAcp(workspace, { distro }),
    readWslModelVariants = listWslModelVariants }) {
    super();
    this.#workspace = workspace;
    this.#file = file;
    this.#client = client;
    this.#listDistros = listDistros;
    this.#listWorkspaces = listWorkspaces;
    this.#createWslClient = createWslClient;
    this.#readWslModelVariants = readWslModelVariants;
    this.#projectRoots = rootsForProject;
    this.#listProjects = listProjects;
    this.#syncIntervalMs = syncIntervalMs;
    this.#listModelVariants = readModelVariants;
    this.#images = imageStore;
    this.#entries = new Map(threadsOnDisk(file).map(entry => [entry.id, entry]));
    // A duplicate server may read the file before it acquires the service socket.
    this.#recoveryPending = this.#interrupted(restart).length > 0;
    this.#bindClient(client, null);
  }

  activeWslDistros() {
    return [...new Set([...this.#entries.values()].map(entry => this.#entryDistro(entry)?.toLowerCase()).filter(Boolean))];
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

  #runtimeKey(distro) {
    return distro ? distro.toLowerCase() : '';
  }

  #entryDistro(entry) {
    return entry?.wslDistro ?? parseWslPath(entry?.cwd)?.distro ?? null;
  }

  #clientForDistro(distro) {
    if (!distro) return this.#client;
    const key = distro.toLowerCase();
    let item = this.#wslClients.get(key);
    if (!item) {
      const client = this.#createWslClient(distro);
      this.#bindClient(client, distro);
      item = { distro, client };
      this.#wslClients.set(key, item);
    }
    return item.client;
  }

  #bindClient(client, distro) {
    const runtime = this.#runtimeKey(distro);
    client.on('update', params => this.#update(params, runtime));
    client.on('permission', (params, reply) => this.#requestPermission(params, reply, runtime));
    client.on('disconnect', () => {
      this.#lastSyncedAt = 0;
      const idleWithCommands = [...this.#sessionIds.values()].filter(entry =>
        this.#runtimeKey(this.#entryDistro(entry)) === runtime &&
        this.#commands.has(entry.sessionId) && !busy(entry.turns.at(-1)));
      for (const [sid, entry] of this.#sessionIds) {
        if (this.#runtimeKey(this.#entryDistro(entry)) === runtime) {
          this.#sessionIds.delete(sid);
          this.#commands.delete(sid);
          this.#options.delete(entry.id);
        }
      }
      this.#opening.get(runtime)?.commands.clear();
      this.#variantCache.delete(runtime);
      this.#supportsImages.delete(runtime);
      for (const [id] of this.#permissions) {
        if (this.#runtimeKey(this.#entryDistro(this.#entries.get(id))) === runtime) this.#cancelPermissions(id);
      }
      try { this.#recover(connectionLost, runtime); }
      catch (error) { console.error('保存 Antigravity 运行状态失败：' + error.message); }
      for (const entry of idleWithCommands) this.emit('changed', entry.id);
    });
  }

  #write() {
    writeState(this.#file, { version: 1, threads: [...this.#entries.values()] });
    this.#recoveryPending = false;
  }

  start() {
    if (this.#recoveryPending) this.#write();
  }

  #interrupted(message, runtime = null) {
    const recovered = [...this.#entries.values()].filter(entry =>
      busy(entry.turns.at(-1)) && (runtime === null || this.#runtimeKey(this.#entryDistro(entry)) === runtime));
    for (const entry of recovered) {
      const turn = entry.turns.at(-1);
      Object.assign(turn, { status: 'interrupted', error: message });
      delete turn.cancelling;
      delete turn.progress;
      entry.updatedAt = timestamp();
    }
    return recovered;
  }

  #recover(message, runtime = null) {
    const recovered = this.#interrupted(message, runtime);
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
    const distro = this.#entryDistro(entry);
    const cwd = distro ? toLinuxPath(entry.cwd, distro) : entry.cwd;
    const additionalDirectories = distro
      ? entry.additionalDirectories.map(dir => toLinuxPath(dir, distro))
      : entry.additionalDirectories;
    return { cwd, mcpServers: [],
      ...(additionalDirectories.length ? { additionalDirectories } : {}) };
  }

  async #connect(distro = null) {
    const client = this.#clientForDistro(distro);
    const capabilities = await client.connect();
    this.#supportsImages.set(this.#runtimeKey(distro), capabilities.promptCapabilities?.image === true);
    return capabilities;
  }

  #receiveOptions(entry, options) {
    if (!Array.isArray(options)) return;
    const model = selectOption(options, 'model');
    const effort = selectOption(options, 'thought_level');
    const knownEfforts = this.#options.get(entry.id)?.knownEfforts ?? new Map();
    entry.model = model?.currentValue ?? null;
    entry.effort = effort?.currentValue ?? null;
    if (entry.model) knownEfforts.set(entry.model, availableChoices(effort).map(choice => choice.id));
    this.#options.set(entry.id, { model, effort, knownEfforts });
  }

  async create(cwd, projectId, bot = {}) {
    if (this.#closed) throw new HttpError(503, 'Pip 已停止。');
    const distros = await this.#listDistros().catch(() => []);
    let roots = [];
    if (projectId) {
      const project = await this.#projectRoots(projectId);
      roots = Array.isArray(project) ? project : project?.roots ?? [];
      if (!roots.length) throw new HttpError(404, '找不到所选项目的工作目录。');
      roots = [...new Set(await Promise.all(roots.map(root => checkedDirectory(root, distros))))];
    }
    const directory = await checkedDirectory(cwd ?? roots[0] ?? this.#workspace, distros);
    if (roots.length && !roots.some(root => hostPathKey(root) === hostPathKey(directory))) {
      throw new HttpError(400, '请在所选项目的目录中选择工作目录。');
    }
    const matchedRoot = roots.find(root => hostPathKey(root) === hostPathKey(directory)) ?? directory;
    let matchedWorkspaceDistro = null;
    if (!roots.length && hostPathKey(matchedRoot) !== hostPathKey(normalizeHostPath(this.#workspace))) {
      const wslWorkspaces = distros.length ? await this.#listWorkspaces().catch(() => []) : [];
      matchedWorkspaceDistro = wslWorkspaces.find(entry => hostPathKey(entry.workspace) === hostPathKey(matchedRoot))?.distro ?? null;
      if (!matchedWorkspaceDistro && !bot?.trustedCwd &&
          ![...this.#entries.values()].some(entry => hostPathKey(entry.cwd) === hostPathKey(matchedRoot))) {
        throw new HttpError(400, '请使用默认工作目录，或从项目中选择目录。');
      }
    }
    const distro = parseWslPath(matchedRoot)?.distro ??
      matchedWorkspaceDistro ??
      roots.map(root => parseWslPath(root)?.distro).find(Boolean) ?? null;
    this.#noteWslOutcome(distro, true);
    const entry = { cwd: matchedRoot, projectId: projectId ?? null, title: '新会话',
      ...(distro ? { wslDistro: distro } : {}),
      updatedAt: timestamp(), additionalDirectories: roots.filter(root => hostPathKey(root) !== hostPathKey(matchedRoot)), turns: [], model: null };
    const runtime = this.#runtimeKey(distro);
    const client = this.#clientForDistro(distro);
    const capabilities = await this.#connect(distro);
    // A new session can announce commands before the response gives us its ID.
    let opening = this.#opening.get(runtime);
    if (!opening) {
      opening = { pending: 0, commands: new Map() };
      this.#opening.set(runtime, opening);
    }
    opening.pending++;
    let result;
    try {
      result = await client.call('session/new', this.#sessionParams(entry, capabilities));
    } finally {
      if (--opening.pending === 0) this.#opening.delete(runtime);
    }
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
    if (opening.commands.has(entry.sessionId)) this.#commands.set(entry.sessionId, opening.commands.get(entry.sessionId));
    this.#receiveOptions(entry, result.configOptions);
    try { this.#write(); }
    catch (error) {
      this.#entries.delete(entry.id);
      this.#sessionIds.delete(entry.sessionId);
      this.#commands.delete(entry.sessionId);
      this.#options.delete(entry.id);
      throw error;
    }
    return this.#listThread(entry);
  }

  async #load(entry, capabilities, { forceHistory = false } = {}) {
    if (this.#loading.has(entry.sessionId)) return this.#loading.get(entry.sessionId);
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
    const client = this.#clientForDistro(this.#entryDistro(entry));
    if (collector) this.#hydrating.set(entry.sessionId, collector);
    const load = Promise.resolve().then(() => client.call(method, params)).then(result => {
      if (collector) {
        const turns = mergeReplay(collector.turns, entry.turns);
        if (turns.length || !entry.turns.length) entry.turns = turns;
        delete entry.needsHydration;
      }
      this.#sessionIds.set(entry.sessionId, entry);
      this.#receiveOptions(entry, result?.configOptions);
      if (collector) this.#write();
    }).catch(error => {
      if (!this.#sessionIds.has(entry.sessionId)) this.#commands.delete(entry.sessionId);
      throw error;
    }).finally(() => {
      this.#hydrating.delete(entry.sessionId);
      this.#loading.delete(entry.sessionId);
    });
    this.#loading.set(entry.sessionId, load);
    return load;
  }

  #listThread(entry) {
    const { id, title, cwd, projectId, updatedAt, model, effort } = entry;
    const runtime = this.#runtimeKey(this.#entryDistro(entry));
    return { id, title, cwd, projectId, updatedAt, model, ...(effort ? { effort } : {}), engine: 'antigravity', archived: false,
      supportsImages: this.#supportsImages.get(runtime) ?? null, availableCommands: this.#commands.get(entry.sessionId) ?? null,
      ...(this.#permissions.has(id) ? { needsAttention: true } : {}), status: busy(entry.turns.at(-1)) ? 'active' : 'idle' };
  }

  #projectForCwd(cwd) {
    const key = hostPathKey(normalizeHostPath(cwd));
    return this.#listProjects().find(project =>
      project.roots.some(root => hostPathKey(normalizeHostPath(root)) === key))?.id ?? null;
  }

  async #syncList() {
    if (this.#closed) return;
    if (this.#syncing) return this.#syncing;
    if (Date.now() - this.#lastSyncedAt < this.#syncIntervalMs) return;
    this.#syncing = this.#discover().finally(() => { this.#syncing = null; });
    return this.#syncing;
  }

  async #discover() {
    try {
      const distros = await this.#listDistros().catch(() => []);
      const sources = [
        { distro: null, client: this.#client },
        ...distros
          .filter(distro => !this.#isWslCoolingDown(distro))
          .map(distro => ({ distro, client: this.#clientForDistro(distro) })),
      ];
      const results = await Promise.allSettled(sources.map(async ({ distro, client }) => {
        if (typeof client?.connect !== 'function' || typeof client?.call !== 'function') return null;
        try {
          const capabilities = await this.#connect(distro);
          const caps = capabilities.sessionCapabilities ?? capabilities.session_capabilities ?? {};
          if (!caps.list) {
            this.#noteWslOutcome(distro, true);
            return null;
          }
          const result = await client.call('session/list', {});
          this.#noteWslOutcome(distro, true);
          return { distro, sessions: Array.isArray(result?.sessions) ? result.sessions : [] };
        } catch (error) {
          this.#noteWslOutcome(distro, false);
          throw error;
        }
      }));
      if (this.#closed) return;
      const known = new Map([...this.#entries.values()].map(entry => [entry.sessionId?.toLowerCase(), entry]));
      let dirty = false;
      let anySucceeded = false;
      for (const settled of results) {
        if (settled.status !== 'fulfilled' || !settled.value) continue;
        anySucceeded = true;
        const { distro, sessions } = settled.value;
        for (const item of sessions) {
          const sid = sessionUuid(item?.sessionId);
          if (!sid) continue;
          const id = 'agy-' + sid;
          const title = typeof item.title === 'string' ? item.title.trim().slice(0, 200) : '';
          const time = parseUpdatedAt(item.updatedAt);
          const entry = known.get(sid) ?? this.#entries.get(id);
          if (!entry) {
            const fallback = distro ? fromLinuxPath('/', distro) : this.#workspace;
            const cwd = normalizeSessionCwd(item.cwd, fallback, distro);
            this.#entries.set(id, { id, sessionId: sid, cwd, ...(distro ? { wslDistro: distro } : {}),
              projectId: this.#projectForCwd(cwd),
              title: title || '新会话', updatedAt: time, syncedUpdatedAt: time, additionalDirectories: [],
              turns: [], model: null, needsHydration: true });
            dirty = true;
            continue;
          }
          if (entry.sessionId == null) { entry.sessionId = sid; dirty = true; }
          if (distro && !entry.wslDistro) { entry.wslDistro = distro; dirty = true; }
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
      }
      if (anySucceeded) this.#lastSyncedAt = Date.now();
      if (dirty) {
        try { this.#write(); }
        catch (error) { console.error('保存 Antigravity 会话索引失败：' + error.message); }
      }
    } catch { /* Local history remains available while the CLI is offline. */ }
  }

  async list(limit = 20) {
    await this.#syncList();
    const wslWorkspaces = await this.#listWorkspaces().catch(() => []);
    const threads = [...this.#entries.values()].map(entry => this.#listThread(entry))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
    return { threads, workspace: this.#workspace, ...(wslWorkspaces.length ? { wslWorkspaces } : {}) };
  }

  async listPage(options) {
    const { cursor, limit } = threadPageOptions(options);
    const position = listPosition(cursor);
    await this.#syncList();
    const wslWorkspaces = await this.#listWorkspaces().catch(() => []);
    const entries = [...this.#entries.values()]
      .filter(entry => !position || compareThreadPosition(entry, position) > 0)
      .sort(compareThreadPosition);
    const page = entries.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = entries.length > page.length
      ? Buffer.from(JSON.stringify([1, last.updatedAt, last.id])).toString('base64url') : null;
    return { threads: page.map(entry => this.#listThread(entry)),
      workspace: this.#workspace, ...(wslWorkspaces.length ? { wslWorkspaces } : {}),
      cursor: nextCursor,
      boundaryUpdatedAt: Number.isFinite(last?.updatedAt) ? last.updatedAt : null };
  }

  async catalog() {
    const wslWorkspaces = await this.#listWorkspaces().catch(() => []);
    return { workspace: this.#workspace, ...(wslWorkspaces.length ? { wslWorkspaces } : {}),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      models: [], skills: [] };
  }

  async read(id, cursor, latestOnly = false) {
    const entry = this.#entry(id);
    const distro = this.#entryDistro(entry);
    this.#noteWslOutcome(distro, true);
    const client = this.#clientForDistro(distro);
    if (entry.needsHydration && !busy(entry.turns.at(-1)) && !this.#submitting.has(id) &&
        typeof client?.connect === 'function') {
      try { await this.#load(entry, await this.#connect(distro), { forceHistory: true }); }
      catch (error) { if (!entry.turns.length) throw error; }
    }
    const end = cursor == null ? entry.turns.length : Number(cursor);
    if (!Number.isSafeInteger(end) || end < 0 || end > entry.turns.length) throw new HttpError(400, '记录位置无效。');
    const start = Math.max(0, end - (latestOnly ? 1 : pageSize));
    return { thread: this.#listThread(entry), turns: structuredClone(entry.turns.slice(start, end)),
      cursor: start ? String(start) : null, run: cursor || latestOnly ? undefined : this.run(id) };
  }

  run(id) {
    return publicRun(this.#entries.get(id)?.turns.at(-1), this.#permissions.get(id)?.values().next().value?.view) ?? null;
  }

  #variants(distro = null) {
    const runtime = this.#runtimeKey(distro);
    const cached = this.#variantCache.get(runtime);
    if (!cached || cached.expires <= Date.now()) {
      const loader = distro
        ? this.#readWslModelVariants(distro)
        : this.#listModelVariants(this.#workspace);
      this.#variantCache.set(runtime, { expires: Date.now() + 300_000, result: loader.catch(() => []) });
    }
    return this.#variantCache.get(runtime).result;
  }

  async #availableCommands(entry, timeoutMs) {
    if (this.#commands.has(entry.sessionId)) return this.#commands.get(entry.sessionId);
    const client = this.#clientForDistro(this.#entryDistro(entry));
    // ACP may send the command list shortly after answering session/new or session/resume.
    await new Promise(resolve => {
      const finish = () => {
        clearTimeout(timer);
        this.off('commands', onCommands);
        client.off('disconnect', finish);
        resolve();
      };
      const onCommands = sessionId => { if (sessionId === entry.sessionId) finish(); };
      const timer = setTimeout(finish, timeoutMs);
      this.on('commands', onCommands);
      client.once('disconnect', finish);
    });
    return this.#commands.get(entry.sessionId) ?? null;
  }

  async models(id) {
    const entry = this.#entry(id);
    const distro = this.#entryDistro(entry);
    await this.#load(entry, await this.#connect(distro));
    const options = this.#options.get(id);
    const models = availableChoices(options?.model);
    const [variants, availableCommands] = await Promise.all([
      models.some(model => !options.knownEfforts.has(model.id)) ? this.#variants(distro) : [],
      this.#availableCommands(entry, 400),
    ]);
    for (const model of models) {
      const efforts = options.knownEfforts.get(model.id) ?? variantEfforts(model, variants);
      if (efforts !== undefined) model.supportedReasoningEfforts = efforts;
    }
    return { current: entry.model, currentEffort: entry.effort ?? null, models,
      supportsImages: this.#supportsImages.get(this.#runtimeKey(distro)) ?? null, availableCommands };
  }

  async #setOption(entry, key, selected) {
    if (selected == null) return false;
    const option = this.#options.get(entry.id)?.[key];
    if (!availableChoices(option).some(choice => choice.id === selected)) {
      throw new HttpError(400, key === 'effort' ? '当前 Antigravity 模型未提供所选推理等级。' :
        'Antigravity 没有提供这个模型，请从会话中的模型列表选择。');
    }
    if (option.currentValue === selected) return true;
    const client = this.#clientForDistro(this.#entryDistro(entry));
    const result = await client.call('session/set_config_option', {
      sessionId: entry.sessionId, configId: option.id, value: selected,
    });
    this.#receiveOptions(entry, result?.configOptions);
    if (this.#options.get(entry.id)?.[key]?.currentValue !== selected) {
      throw new HttpError(502, 'Antigravity 未确认所选' + (key === 'effort' ? '推理等级' : '模型') + '，消息尚未发送。');
    }
    return true;
  }

  async send(id, prompt, images = [], model, options = {}) {
    const entry = this.#entry(id);
    const clientId = options.clientUserMessageId;
    const previous = clientId && entry.turns.find(turn => turn.messages[0]?.clientId === clientId);
    if (previous) return { run: publicRun(previous), modelApplied: false, effortApplied: false };
    if (this.#closed) throw new HttpError(503, 'Pip 已停止。');
    if (busy(entry.turns.at(-1)) || this.#submitting.has(id)) {
      throw new HttpError(409, 'Antigravity 正在执行这一轮，请等待完成。', 'thread_busy');
    }
    if (options.skills?.length) throw new HttpError(400, 'Antigravity 使用自己的本机技能，请移除此 Bot 的 Codex 技能配置。');
    const distro = this.#entryDistro(entry);
    this.#noteWslOutcome(distro, true);
    const client = this.#clientForDistro(distro);
    this.#submitting.add(id);
    try {
      const capabilities = await this.#connect(distro);
      if (images.length && !capabilities.promptCapabilities?.image) {
        throw new HttpError(400, '当前 Antigravity CLI 没有启用图片输入。');
      }
      await this.#load(entry, capabilities);
      const swarm = isSwarmPrompt(prompt);
      if (swarm && !prompt.slice('/swarm'.length).trim()) throw new HttpError(400, '请在 /swarm 后面写下协作任务。');
      const previousModel = entry.model;
      const previousEffort = entry.effort;
      const modelApplied = await this.#setOption(entry, 'model', model || options.model || undefined);
      let effortApplied;
      try {
        effortApplied = await this.#setOption(entry, 'effort', options.effort);
        if (swarm) {
          const commands = await this.#availableCommands(entry, 2_000);
          if (!commands?.includes('swarm')) {
            throw new HttpError(409, commands ? '当前 Antigravity 会话未提供 /swarm 命令。' :
              '当前 Antigravity 会话尚未报告可用命令，请稍后重试。', 'swarm_unavailable');
          }
        }
      } catch (error) {
        if (previousModel && entry.model !== previousModel) {
          await this.#setOption(entry, 'model', previousModel);
          await this.#setOption(entry, 'effort', previousEffort);
        } else if (swarm && effortApplied && previousEffort && entry.effort !== previousEffort) {
          await this.#setOption(entry, 'effort', previousEffort);
        }
        throw error;
      }
      if (this.#closed) throw new HttpError(503, 'Pip 已停止。');
      const input = [];
      const instructions = options.instructions && botInstructionPrefix + options.instructions;
      if (instructions && !swarm) input.push({ type: 'text', text: instructions });
      // Keep the command and its arguments together so Antigravity expands /swarm with the Bot's instructions.
      if (prompt) input.push({ type: 'text', text: swarm && instructions ? prompt + '\n\n' + instructions : prompt });
      for (const image of images) {
        const match = /^data:(image\/(?:jpeg|png|webp));base64,([a-z0-9+/=]+)$/i.exec(image.url);
        if (!match) throw new HttpError(400, '请选择 JPG、PNG 或 WebP 图片。');
        input.push({ type: 'image', mimeType: match[1], data: match[2] });
      }
      const turn = { id: randomUUID(), status: 'inProgress', messages: [{ id: randomUUID(), role: 'user', text: prompt,
        timestamp: Date.now(), images: images.map(image => image.src), ...(clientId ? { clientId } : {}) }] };
      if (swarm) this.#swarmCalls.set(turn, new Map());
      entry.turns.push(turn);
      const prior = { title: entry.title, updatedAt: entry.updatedAt };
      if (entry.turns.length === 1 && prompt) entry.title = prompt.slice(0, 80).replace(/\s+/g, ' ');
      entry.updatedAt = timestamp();
      try { this.#write(); }
      catch (error) { entry.turns.pop(); Object.assign(entry, prior); throw error; }
      this.emit('changed', id);
      void client.call('session/prompt', { sessionId: entry.sessionId, prompt: input }).then(result => {
        const stopReason = result?.stopReason;
        if (stopReason === 'cancelled') this.#finish(entry, turn, 'interrupted');
        else if (stopReason === 'end_turn') this.#finish(entry, turn, 'completed');
        else this.#finish(entry, turn, 'failed', stopErrors.get(stopReason) || 'Antigravity 未确认任务已完成。');
      }).catch(error => {
        const interrupted = error.code === 'agy_disconnected';
        this.#finish(entry, turn, interrupted ? 'interrupted' : 'failed', error.message, error.code);
      }).catch(error => console.error('保存 Antigravity 运行结果失败：' + error.message));
      return { run: this.run(id), modelApplied, effortApplied };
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
    if (user && text.startsWith(botInstructionPrefix)) turn._botInstruction = text;
    else message.text += text;
    if (image) (message.images ??= []).push(image);
  }

  #update({ sessionId, update } = {}, runtime = '') {
    if (update?.sessionUpdate === 'available_commands_update') {
      if (typeof sessionId !== 'string' || !Array.isArray(update.availableCommands)) return;
      const advertised = update.availableCommands.map(command => command?.name)
        .filter(name => typeof name === 'string' && name);
      const names = Object.freeze([...new Set(advertised)]);
      if (!this.#sessionIds.has(sessionId) && !this.#loading.has(sessionId)) {
        this.#opening.get(runtime)?.commands.set(sessionId, names);
        return;
      }
      this.#commands.set(sessionId, names);
      this.emit('commands', sessionId);
      const entry = this.#sessionIds.get(sessionId);
      if (entry) this.emit('changed', entry.id);
      return;
    }
    const collector = this.#hydrating.get(sessionId);
    if (collector && update) return this.#replay(collector, update);
    const entry = this.#sessionIds.get(sessionId);
    if (!entry || !update) return;
    if (update.sessionUpdate === 'config_option_update') this.#receiveOptions(entry, update.configOptions);
    const turn = entry.turns.at(-1);
    if (!busy(turn)) return;
    const swarmCalls = this.#swarmCalls.get(turn);
    if (swarmCalls && !turn.cancelling) {
      const membership = updateSwarmWorker(turn, swarmCalls, update);
      const progress = swarmProgress(update, membership?.worker);
      const progressChanged = progress && turn.progress !== progress;
      if (progressChanged) turn.progress = progress;
      if (progressChanged || membership?.changed) this.emit('changed', entry.id);
    }
    if (update.sessionUpdate !== 'agent_message_chunk') return;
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

  #finish(entry, turn, status, error, errorCode) {
    if (!busy(turn)) return;
    Object.assign(turn, { status, error, ...(errorCode ? { errorCode } : {}) });
    delete turn.cancelling;
    delete turn.progress;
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
    this.#clientForDistro(this.#entryDistro(entry)).notify('session/cancel', { sessionId: entry.sessionId });
    turn.cancelling = true;
    this.#cancelPermissions(id);
    this.emit('changed', id);
  }

  async follow() { /* ACP already delivers updates for every Pip-started turn. */ }
  async release() { /* Sessions also serve scheduled work when the browser disconnects. */ }

  closeIfIdle(maxIdleMs, now = Date.now()) {
    if (this.#closed || this.#syncing || this.#submitting.size > 0 || this.#loading.size > 0 ||
        this.#hydrating.size > 0 || this.#permissions.size > 0 ||
        [...this.#entries.values()].some(entry => busy(entry.turns.at(-1)))) {
      return false;
    }
    let closedAny = Boolean(this.#client.suspendIfIdle?.(maxIdleMs, now));
    for (const { client } of this.#wslClients.values()) {
      if (client.suspendIfIdle?.(maxIdleMs, now)) closedAny = true;
    }
    return closedAny;
  }

  close() {
    this.#closed = true;
    for (const id of this.#permissions.keys()) this.#cancelPermissions(id);
    try { this.#recover(restart); }
    finally {
      this.#client.close();
      for (const { client } of this.#wslClients.values()) client.close();
      this.#wslClients.clear();
    }
  }
}
