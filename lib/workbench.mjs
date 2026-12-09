import { randomUUID } from 'node:crypto';
import { avatarPresets, avatarBackgroundStyle } from '../web/avatar-presets.js';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { RpcError } from './codex.mjs';
import { HttpError, publicError } from './conversations.mjs';
import { writeState } from './service-control.mjs';
import packageInfo from '../package.json' with { type: 'json' };
import { botEngine } from './engines.mjs';
import { BotLearning } from './bot-learning.mjs';
import { stripMemoryBlocks } from './bot-memory.mjs';
import { imageCount } from './images.mjs';

const open = run => run.status === 'queued' || run.status === 'running';
const concurrentTasks = 4;
const terminal = new Set(['completed', 'failed', 'interrupted']);
const missing = () => new HttpError(404, '找不到指定的工作台记录。');
const bindingKey = ({ botId, projectId, cwd, roomId }) => JSON.stringify([botId, projectId, cwd, roomId]);
const swarmCommand = /^\/swarm(?:\s|$)/;
const nativeRoomSwarm = run => !run.review && (!run.roomStage || run.roomStage === 'swarm') &&
  run.engine === 'antigravity' && swarmCommand.test(run.prompt);
const botVersion = item => Number.isSafeInteger(item?.revision) && item.revision > 0 ? item.revision : 1;
const botTimestamp = item => String(item?.updatedAt || item?.deletedAt || item?.createdAt || '');
function compareBotVersion(a, b) {
  const revDiff = botVersion(a) - botVersion(b);
  if (revDiff !== 0) return revDiff;
  const timeA = botTimestamp(a);
  const timeB = botTimestamp(b);
  if (timeA !== timeB) return timeA < timeB ? -1 : 1;
  return Number(Boolean(a?.deletedAt)) - Number(Boolean(b?.deletedAt));
}

function stringField(value, field, max, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) {
    throw new HttpError(400, field + '格式无效或长度超限。');
  }
  return value.trim();
}

function botFields(data) {
  const engine = botEngine(data.engine);
  const skills = data.skills ?? [];
  if (!Array.isArray(skills) || skills.length > 80) throw new HttpError(400, '请选择有效的技能列表。');
  if (engine === 'antigravity' && (skills.length || data.model || data.effort)) {
    throw new HttpError(400, 'Antigravity 技能由本机配置管理，模型设置由会话提供。');
  }
  return {
    engine,
    name: stringField(data.name, 'Bot 名称', 100, true),
    model: stringField(data.model, '模型', 200),
    effort: stringField(data.effort, '推理等级', 64),
    instructions: stringField(data.instructions, '工作说明', 24000),
    skills: [...new Set(skills.map(skill => stringField(skill, '技能名称', 200, true)))],
  };
}

function normalizeSchedule(input = { kind: 'now' }) {
  if (input?.kind === 'now') return { kind: 'now' };
  if (input?.kind === 'once' && typeof input.at === 'string' &&
      /^\d{4}-\d\d-\d\dT.+(?:Z|[+-]\d\d:\d\d)$/i.test(input.at) && Number.isFinite(Date.parse(input.at))) {
    return { kind: 'once', at: new Date(input.at).toISOString() };
  }
  if (input?.kind === 'daily' && typeof input.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(input.time)) {
    return { kind: 'daily', time: input.time };
  }
  throw new HttpError(400, '请选择有效的执行时间。');
}

// Daily work follows the date and wall clock of the computer that executes it.
function nextAt(schedule, now) {
  if (schedule.kind === 'once') return schedule.at;
  if (schedule.kind === 'now') return null;
  const [hour, minute] = schedule.time.split(':').map(Number);
  const next = new Date(now);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= now) {
    next.setDate(next.getDate() + 1);
    next.setHours(hour, minute, 0, 0);
  }
  return next.toISOString();
}

function load(file) {
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (state.version !== 1 || !['bots', 'bindings', 'tasks', 'runs'].every(key => Array.isArray(state[key]))) {
      throw new Error('Pip 工作台数据版本或格式无法识别。');
    }
    state.rooms ??= [];
    state.deletedBots ??= [];
    return state;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { version: 1, rooms: [], bots: [], deletedBots: [], bindings: [], tasks: [], runs: [] };
  }
}

function newRun(task, createdAt) {
  const { id: taskId, botId, engine = 'codex', projectId, cwd, title, prompt } = task;
  return {
    id: randomUUID(), taskId, botId, engine, projectId, cwd, title, prompt, createdAt,
    status: 'queued', threadId: null, turnId: null, result: '', error: '', startedAt: null, finishedAt: null,
  };
}

function roomActions(text, key, eligibleIds) {
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(text.trim());
  let actions;
  try { actions = JSON.parse(fenced?.[1] ?? text)?.[key]; } catch { return null; }
  if (!Array.isArray(actions) || !actions.length || actions.length > eligibleIds.length) return null;
  const remaining = new Set(eligibleIds);
  const validated = [];
  for (const action of actions) {
    const task = typeof action?.task === 'string' ? action.task.trim() : '';
    if (!task || task.length > 4000 || !remaining.delete(action?.botId)) return null;
    validated.push({ botId: action.botId, task });
  }
  return validated;
}

function find(rows, id) {
  const row = rows.find(item => item.id === id);
  if (!row) throw missing();
  return row;
}

export class Workbench {
  #state;
  #file;
  #conversations;
  #antigravity;
  #agyProjects;
  #imageStore;
  #workspace;
  #now;
  #memory;
  #learning;
  #onBotChange;
  #timer;
  #closed = false;
  #creating = new Map();
  #working = new Set();
  #dispatching = new Set();
  #probes = new Map();
  #backoff = new Map();

  constructor({ file, conversations, antigravity, agyProjects, imageStore, workspace, memory, onBotChange, now = Date.now }) {
    this.#file = file;
    this.#state = load(file);
    this.#conversations = conversations;
    this.#antigravity = antigravity;
    this.#agyProjects = agyProjects;
    this.#imageStore = imageStore;
    this.#workspace = workspace;
    this.#now = now;
    this.#memory = memory;
    this.#onBotChange = onBotChange;
    if (memory) this.#learning = new BotLearning({ memory, workbench: this, conversations, antigravity, now });
  }

  start() {
    if (this.#timer || this.#closed) return;
    const advance = () => this.tick().catch(error => console.error('Pip 任务调度失败', error.message));
    this.#timer = setInterval(advance, 1000);
    this.#timer.unref();
    advance();
  }

  close() {
    this.#closed = true;
    clearInterval(this.#timer);
    this.#learning?.close();
  }

  async prepareBotTurn(threadId, prompt, options = {}) {
    return this.#learning ? this.#learning.prepare(threadId, prompt, options) : options;
  }

  observeBotHistory(threadId, page) {
    this.#learning?.observePage(threadId, page);
    return page;
  }

  snapshot() {
    const { bots, tasks, bindings, runs } = this.#state;
    const latestRuns = runs.toReversed().map(run => {
      if (run.engine !== 'antigravity' || run.status !== 'running' || !run.turnId) return run;
      const turn = this.#antigravity?.run(run.threadId);
      return turn?.turnId === run.turnId && turn.permission ? { ...run, waitingForPermission: true } : run;
    });
    for (const [index, run] of latestRuns.entries()) {
      if (!run.roomId || run.status !== 'running' || !run.turnId) continue;
      const live = this.#runner(run.engine).run(run.threadId);
      if (live?.turnId !== run.turnId) continue;
      const progress = live.progress || live.messages?.filter(m => m.role === 'assistant').at(-1)?.text;
      const swarmWorkers = nativeRoomSwarm(run) ? live.swarmWorkers : null;
      if (progress || swarmWorkers?.length) latestRuns[index] = {
        ...run,
        ...(progress ? { progress: stripMemoryBlocks(progress).slice(-4000) } : {}),
        ...(swarmWorkers?.length ? { swarmWorkers } : {}),
      };
    }
    return { rooms: this.#state.rooms, appVersion: packageInfo.version, bots, tasks, bindings, runs: latestRuns, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  }

  scheduledForThread(threadId) {
    const {bindings, tasks, runs} = this.#state;
    const binding = bindings.find(row => row.threadId === threadId && !row.roomId);
    const previous = new Set(runs.filter(run => run.threadId === threadId).map(run => run.taskId));
    return tasks.filter(task => task.schedule.kind !== 'now' && (previous.has(task.id) ||
      (binding && task.botId === binding.botId && task.projectId === binding.projectId &&
        task.cwd === binding.cwd))).map(({id,title,schedule,enabled}) => ({id,title,schedule,enabled}));
  }

  botForThread(threadId) {
    if (!threadId) return null;
    const { bindings, runs, bots } = this.#state;
    const source = bindings.find(row => row.threadId === threadId)
      ?? bindings.find(row => row.previousThreadIds?.includes(threadId))
      ?? runs.find(row => row.threadId === threadId);
    return bots.find(bot => bot.id === source?.botId) ?? null;
  }

  // All state transitions (including schedule advancement + enqueue) commit before any awaited side effect.
  #save(change) {
    const next = structuredClone(this.#state);
    const value = change(next);
    writeState(this.#file, next);
    this.#state = next;
    return value;
  }

  #stamp() {
    return new Date(this.#now()).toISOString();
  }

  #target(input) {
    const bot = find(this.#state.bots, input.botId);
    const engine = botEngine(bot.engine);
    const projectId = stringField(input.projectId, '项目', 256) || null;
    const cwd = stringField(input.cwd, '工作目录', 4096) || (projectId ? null : this.#workspace);
    if (cwd && !isAbsolute(cwd)) throw new HttpError(400, '请选择绝对工作目录。');
    if (engine === 'antigravity' && projectId) {
      const project = this.#agyProjects?.get(projectId);
      if (!project) throw new HttpError(404, '找不到所选 Antigravity 项目。');
      if (cwd && !project.roots.includes(cwd)) throw new HttpError(400, '请从所选项目中选择工作目录。');
      return { botId: bot.id, engine, projectId, cwd: cwd ?? project.root };
    }
    return { botId: bot.id, engine, projectId, cwd };
  }

  #runner(engine) {
    if (engine !== 'antigravity') return this.#conversations;
    if (!this.#antigravity) throw new HttpError(503, 'Antigravity 执行引擎不可用。');
    return this.#antigravity;
  }

  async #bind(input) {
    const target = this.#target(input);
    if (input.roomId) target.roomId = find(this.#state.rooms, input.roomId).id;
    const runner = this.#runner(target.engine);
    // Resolve the project's default root before deduplicating, including explicit requests for the same root.
    if (!target.cwd) {
      const project = (await this.#conversations.projects()).find(item => item.id === target.projectId);
      if (!project) throw new HttpError(404, '找不到所选项目。');
      target.cwd = project.roots[0] || this.#workspace;
    }
    const key = bindingKey(target);
    const binding = this.#state.bindings.find(item => bindingKey(item) === key);
    if (this.#creating.has(key)) return this.#creating.get(key);
    const create = async () => {
      if (binding) {
        // Codex may discard an empty, never-used draft when its host restarts.
        try {
          const { thread } = await runner.read(binding.threadId, undefined, true);
          if (!thread.archived) return binding;
        } catch (error) {
          if (publicError(error).status !== 404) throw error;
        }
      }
      const bot = find(this.#state.bots, target.botId);
      const thread = await runner.create(target.cwd, target.projectId, bot);
      return this.#save(state => {
        find(state.bots, target.botId);
        const item = { ...target, cwd: thread.cwd, id: binding?.id ?? randomUUID(), threadId: thread.id };
        if (binding) item.previousThreadIds = [...(binding.previousThreadIds ?? []), binding.threadId];
        state.bindings = state.bindings.filter(row => row.id !== item.id);
        state.bindings.push(item);
        return item;
      });
    };
    const pending = create().finally(() => this.#creating.delete(key));
    this.#creating.set(key, pending);
    return pending;
  }

  async request(method, path, data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, '请求格式无效。');
    const deletingRoom = method === 'DELETE' && /^\/api\/workbench\/rooms\/([\w-]+)$/.exec(path);
    if (deletingRoom) return this.#save(state => {
      const room = find(state.rooms, deletingRoom[1]);
      if (state.runs.some(run => run.roomId === room.id && open(run))) {
        throw new HttpError(409, '请等本对话中的任务结束，或先停止执行。');
      }
      state.rooms = state.rooms.filter(item => item.id !== room.id);
      state.bindings = state.bindings.filter(item => item.roomId !== room.id);
      state.runs = state.runs.filter(item => item.roomId !== room.id);
      return { ok: true };
    });
    const roomRoute = /^\/api\/workbench\/rooms(?:\/([\w-]+)\/(messages|commands))?$/.exec(path);
    if (roomRoute && method === 'POST') {
      if (roomRoute[2] === 'commands') {
        const room = find(this.#state.rooms, roomRoute[1]);
        if (!room.botIds.includes(data.botId)) throw new HttpError(400, '请选择本群中的伙伴。');
        const bot = find(this.#state.bots, data.botId);
        if (botEngine(bot.engine) !== 'antigravity') return { availableCommands: [] };
        const binding = await this.#bind({ roomId: room.id, botId: bot.id });
        const { availableCommands } = await this.#antigravity.models(binding.threadId);
        return { availableCommands: availableCommands ?? null };
      }
      return this.#room(roomRoute[1], data);
    }
    const memoryRoute = /^\/api\/workbench\/bots\/([\w-]+)\/memory(?:\/([\w-]+))?$/.exec(path);
    if (memoryRoute) {
      const [, botId, action] = memoryRoute;
      find(this.#state.bots, botId);
      if (!this.#memory) throw new HttpError(503, '此服务尚未启用 Bot 记忆。');
      if (method === 'GET' && !action) return { ...this.#memory.list(botId), ...this.#learning.status(botId) };
      if (method === 'GET' && action === 'export') return this.#memory.export(botId);
      if (method === 'POST' && action === 'import') return this.#memory.import(botId, data.bundle, data.mapping);
      if (action && !['export', 'import'].includes(action)) {
        if (method === 'PATCH') return this.#memory.edit(botId, action, data);
        if (method === 'DELETE') return this.#memory.remove(botId, action);
      }
      throw missing();
    }
    const match = /^\/api\/workbench(?:\/(bots|tasks|bindings|runs)(?:\/([\w-]+)(?:\/(run|stop))?)?)?$/.exec(path);
    if (!match) throw missing();
    const [, collection, id, action] = match;
    if (method === 'GET' && !collection) return this.snapshot();
    if (collection === 'bindings' && !id && method === 'POST') return this.#bind({ botId: data.botId, projectId: data.projectId, cwd: data.cwd });
    if (collection === 'runs' && action === 'stop' && method === 'POST') return this.#stop(id);
    if (collection === 'tasks' && action === 'run' && method === 'POST') {
      return this.#save(state => {
        const run = newRun(find(state.tasks, id), this.#stamp());
        state.runs.push(run);
        return run;
      });
    }
    if (action) throw missing();
    if (collection === 'bots') return this.#bot(method, id, data);
    if (collection === 'tasks') return this.#task(method, id, data);
    throw missing();
  }

  #room(id, data) {
    return this.#save(state => {
      if (!id) {
        if (!Array.isArray(data.botIds) || !data.botIds.length) throw new HttpError(400, '请选择伙伴。');
        const botIds = [...new Set(data.botIds)];
        botIds.forEach(botId => find(state.bots, botId));
        const room = { id: randomUUID(), title: stringField(data.title, '对话名称', 120, true), botIds, messages: [] };
        state.rooms.push(room);
        return room;
      }
      const room = find(state.rooms, id);
      const clientId = stringField(data.clientId, '消息编号', 100, true);
      const existing = room.messages.find(message => message.id === clientId);
      if (existing) return existing;
      const rawImages = data.images ?? [];
      if (!Array.isArray(rawImages) || rawImages.length > imageCount) {
        throw new HttpError(400, '每条消息最多发送 ' + imageCount + ' 张图片。');
      }
      const attachments = rawImages.map(url => {
        const stored = this.#imageStore?.store(url);
        if (!stored) throw new HttpError(400, '请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
        return { src: stored.src };
      });
      const prompt = stringField(data.text ?? '', '消息', 24000, false);
      if (!prompt && !attachments.length) throw new HttpError(400, '请输入消息或添加图片。');
      const recipients = data.botId ? [data.botId] : room.botIds.filter(botId => state.bots.some(bot => bot.id === botId));
      if (!recipients.length || recipients.some(botId => !room.botIds.includes(botId))) throw new HttpError(400, '请选择本群中的伙伴。');
      const coordination = data.coordination === true;
      if (coordination && (data.botId || recipients.length < 2 || !prompt || swarmCommand.test(prompt))) {
        throw new HttpError(400, '协作分工需要至少两位群成员和一条任务说明。使用 /swarm 时请选择一位 Antigravity 伙伴。');
      }
      const swarm = swarmCommand.test(prompt) && recipients.some(id => find(state.bots, id).engine === 'antigravity');
      if (swarm) {
        if (recipients.length > 1) throw new HttpError(400, '请在收件人中选择一位 Antigravity 伙伴执行 /swarm。');
        if (prompt === '/swarm') throw new HttpError(400, '请在 /swarm 后输入任务。');
      }
      const createdAt = this.#stamp();
      const message = {
        id: clientId, text: prompt, createdAt, recipients,
        ...(coordination ? { coordinatorId: recipients[0] } : {}),
        ...(attachments.length ? { images: attachments } : {}),
      };
      room.messages.push(message);
      if (coordination) {
        this.#enqueueRoomRun(state, id, message, message.coordinatorId, { roomStage: 'planning' });
      } else {
        for (const botId of recipients) this.#enqueueRoomRun(state, id, message, botId, { roomStage: swarm ? 'swarm' : undefined });
        if (recipients.length > 1) this.#enqueueRoomRun(state, id, message, recipients[0], { review: true });
      }
      return message;
    });
  }

  #enqueueRoomRun(state, roomId, message, botId, { roomStage, review = false, prompt = message.text } = {}) {
    const title = (message.text || ('发送了 ' + message.images.length + ' 张图片')).slice(0, 100);
    const run = newRun({ ...this.#target({ botId }), title, prompt }, this.#stamp());
    state.runs.push({
      ...run, roomId, messageId: message.id, review, speaker: find(state.bots, botId).name,
      ...(roomStage ? { roomStage } : {}),
      ...(message.images?.length ? { images: message.images } : {}),
    });
  }

  #advanceRoom(state, run) {
    const room = find(state.rooms, run.roomId);
    const message = find(room.messages, run.messageId);
    const planning = run.roomStage === 'planning';
    const key = planning ? 'assignments' : 'questions';
    const eligibleIds = planning ? message.recipients : state.runs
      .filter(member => member.roomId === room.id && member.messageId === message.id && member.roomStage === 'work')
      .map(member => member.botId);
    const actions = roomActions(run.result, key, eligibleIds.filter(id => state.bots.some(bot => bot.id === id)));
    if (!actions) {
      if (planning) Object.assign(run, { status: 'failed', result: '', error: '协调 Bot 未给出有效分工。请补充任务目标后重试。' });
      return;
    }
    run.result = actions.map(({ botId, task }) => find(state.bots, botId).name + '：' + task).join('\n');
    for (const { botId, task } of actions) {
      this.#enqueueRoomRun(state, room.id, message, botId, { roomStage: planning ? 'work' : 'question', prompt: task });
    }
    this.#enqueueRoomRun(state, room.id, message, message.coordinatorId, { roomStage: planning ? 'review' : 'summary', review: true });
  }

  #roomPrompt(run) {
    const room = find(this.#state.rooms, run.roomId);
    if (room.botIds.length === 1) return run.prompt;
    const swarm = nativeRoomSwarm(run);
    const history = [];
    for (const message of room.messages) {
      if (swarm && message.id === run.messageId) break;
      history.push('用户：' + message.text);
      if (message.id === run.messageId && !run.review && run.roomStage !== 'question') break;
      for (const reply of this.#state.runs.filter(r => r.roomId === room.id && r.messageId === message.id && !open(r))) {
        history.push(reply.speaker + '：' + (reply.result || reply.error || reply.status));
      }
      if (message.id === run.messageId) break;
    }
    const members = room.botIds.map(id => this.#state.bots.find(bot => bot.id === id)?.name).filter(Boolean);
    const instruction = run.review ? '结合伙伴刚才的实际回复，回应分歧并给用户汇总进展、结果与待办。请勿重复执行工作。' :
      '按用户的分工和你的职责回应，只执行自己的部分。需要讨论时直接向群里提出意见。';
    const speaker = '群聊成员：' + members.join('、') + '。你是' + run.speaker + '。';
    const transcript = '\n群聊记录：\n' + history.join('\n').slice(-28000);
    const context = speaker + transcript;
    if (run.roomStage === 'planning') {
      const message = find(room.messages, run.messageId);
      const roster = this.#state.bots.filter(bot => message.recipients.includes(bot.id))
        .map(bot => ({ botId: bot.id, name: bot.name, role: (bot.instructions ?? '').slice(0, 600) }));
      return context + '\n当前目标：' + run.prompt + '\n可分派成员：' + JSON.stringify(roster) +
        '\n你负责协调。请按用户明确指定的分工及成员职责，将目标拆成尽量可独立并行的任务，' +
        '只给确实需要参与的人派活。每位成员最多一项，可以给自己分配一项。此轮只分工，不执行。' +
        '只返回 JSON 对象，格式为 {"assignments":[{"botId":"成员的完整 ID","task":"具体任务和预期结果"}]}。';
    }
    if (run.roomStage === 'review') {
      return context + '\n' + instruction + '如果有具体分歧或缺项且能由已分工成员补齐，' +
        '只返回 {"questions":[{"botId":"成员的完整 ID","task":"需要补充的问题"}]}，每人最多一问。' +
        '不用追问时直接写给用户的汇报。成员 ID：' + JSON.stringify(this.#state.runs
          .filter(member => member.roomId === room.id && member.messageId === run.messageId && member.roomStage === 'work')
          .map(member => ({ botId: member.botId, name: member.speaker })));
    }
    if (run.roomStage === 'summary') return context + '\n' + instruction + '把本轮追问后的结果纳入最终汇报，说明仍缺少的内容。';
    if (run.roomStage === 'work' || run.roomStage === 'question') {
      return context + '\n只处理分给你的任务，并在群里回报结果或阻碍。\n本轮分给你的任务：' + run.prompt;
    }
    const ordinary = speaker + instruction + transcript;
    return swarm ? run.prompt + '\n\n' + ordinary : ordinary + '\n本轮用户消息：' + run.prompt;
  }

  async #bot(method, id, data) {
    const creating = method === 'POST' && !id;
    const updating = method === 'PATCH' && id;
    const avatar = {};
    if ((creating || updating) && Object.hasOwn(data, 'avatarBackground')) {
      const value = data.avatarBackground;
      if (value !== null && !avatarBackgroundStyle(value)) {
        throw new HttpError(400, '请选择预设背景或有效的 #RRGGBB 颜色。');
      }
      avatar.avatarBackground = value === null ? null : value.toLowerCase();
    }
    if ((creating || updating) && Object.hasOwn(data, 'avatar')) {
      const preset = avatarPresets.find(item => item.path === data.avatar);
      const source = preset ? 'data:image/png;base64,' + readFileSync(new URL('../web/' + preset.path, import.meta.url)).toString('base64') : data.avatar;
      avatar.avatarUrl = source === null ? null : await this.#imageStore?.storeAvatar(source);
      avatar.avatarPreset = preset?.path || null;
      if (data.avatar !== null && !avatar.avatarUrl) {
        throw new HttpError(400, '请选择可读取且不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
      }
    }
    const result = this.#save(state => {
      if (creating) {
        const stamp = this.#stamp();
        const bot = { id: randomUUID(), createdAt: stamp, updatedAt: stamp, revision: 1, ...botFields(data), ...avatar };
        state.bots.push(bot);
        state.deletedBots = (state.deletedBots ?? []).filter(item => item.id !== bot.id);
        return bot;
      }
      const bot = find(state.bots, id);
      if (method === 'PATCH') {
        const fields = botFields({ ...bot, ...data });
        if (fields.model !== (bot.model || '') && !Object.hasOwn(data, 'effort')) fields.effort = '';
        if (fields.engine !== botEngine(bot.engine)) throw new HttpError(409, '要使用另一执行引擎，请创建新的 Bot。');
        return Object.assign(bot, fields, avatar, { updatedAt: this.#stamp(), revision: botVersion(bot) + 1 });
      }
      if (method !== 'DELETE') throw missing();
      if (state.runs.some(run => run.botId === id && open(run))) throw new HttpError(409, '请先停止此 Bot 正在处理的任务。');
      const stamp = this.#stamp();
      state.deletedBots = [
        ...(state.deletedBots ?? []).filter(item => item.id !== id),
        { id, deletedAt: stamp, updatedAt: stamp, revision: botVersion(bot) + 1 },
      ].slice(-2000);
      state.bots = state.bots.filter(item => item.id !== id);
      state.bindings = state.bindings.filter(item => item.botId !== id);
      state.tasks = state.tasks.filter(item => item.botId !== id);
      return null;
    });
    this.#onBotChange?.();
    return result;
  }

  exportSyncBots() {
    return {
      bots: this.#state.bots.map(bot => ({
        id: bot.id,
        engine: botEngine(bot.engine),
        name: bot.name,
        model: bot.model || '',
        effort: bot.effort || '',
        instructions: bot.instructions || '',
        skills: [...(bot.skills || [])],
        avatarUrl: bot.avatarUrl ?? null,
        avatarPreset: bot.avatarPreset ?? null,
        avatarBackground: bot.avatarBackground ?? null,
        createdAt: bot.createdAt,
        updatedAt: bot.updatedAt || bot.createdAt,
        revision: botVersion(bot),
      })),
      deletedBots: (this.#state.deletedBots ?? []).map(item => ({
        id: item.id,
        deletedAt: item.deletedAt || item.updatedAt,
        updatedAt: item.updatedAt || item.deletedAt,
        revision: botVersion(item),
      })),
    };
  }

  async applySyncedBots(remoteBots, remoteDeletedBots, resolveAvatar) {
    const currentBots = new Map(this.#state.bots.map(bot => [bot.id, bot]));
    const currentDeleted = new Map((this.#state.deletedBots ?? []).map(item => [item.id, item]));
    const remoteTombstoneById = new Map();
    for (const rt of remoteDeletedBots) {
      if (!rt || typeof rt.id !== 'string' || !/^[\w-]{1,128}$/.test(rt.id)) continue;
      const prev = remoteTombstoneById.get(rt.id);
      if (!prev || compareBotVersion(rt, prev) > 0) remoteTombstoneById.set(rt.id, rt);
    }
    const resolvedAvatars = new Map();
    for (const rb of remoteBots) {
      if (!rb || typeof rb.id !== 'string' || !/^[\w-]{1,128}$/.test(rb.id)) continue;
      const rt = remoteTombstoneById.get(rb.id);
      if (rt && compareBotVersion(rt, rb) >= 0) continue;
      const lb = currentBots.get(rb.id);
      const localRec = lb || currentDeleted.get(rb.id);
      if (!localRec || compareBotVersion(rb, localRec) > 0) {
        const samePreset = Boolean(lb && rb.avatarPreset && lb.avatarPreset === rb.avatarPreset && lb.avatarUrl);
        const sameCustom = Boolean(lb && !rb.avatarPreset && rb.avatarHash && lb.avatarUrl?.startsWith('/api/images/' + rb.avatarHash + '.'));
        if (samePreset || sameCustom) {
          resolvedAvatars.set(rb.id, { avatarUrl: lb.avatarUrl, avatarPreset: lb.avatarPreset ?? null });
        } else {
          resolvedAvatars.set(rb.id, await resolveAvatar(rb));
        }
      }
    }

    const next = structuredClone(this.#state);
    next.deletedBots ??= [];
    let changed = false;
    let added = 0;
    let updated = 0;
    let deleted = 0;
    const deferredDeletes = [];
    const activeById = new Map(next.bots.map(bot => [bot.id, bot]));
    const deletedById = new Map(next.deletedBots.map(item => [item.id, item]));

    for (const rb of remoteBots) {
      if (!rb || typeof rb.id !== 'string' || !/^[\w-]{1,128}$/.test(rb.id)) continue;
      const rt = remoteTombstoneById.get(rb.id);
      if (rt && compareBotVersion(rt, rb) >= 0) continue;
      const lb = activeById.get(rb.id);
      const lt = deletedById.get(rb.id);
      const localRec = lb || lt;
      if (localRec && compareBotVersion(rb, localRec) <= 0) continue;
      const avatarInfo = resolvedAvatars.get(rb.id) ?? { avatarUrl: null, avatarPreset: null };
      const bg = rb.avatarBackground && avatarBackgroundStyle(rb.avatarBackground) ? rb.avatarBackground.toLowerCase() : null;
      const createdAt = typeof rb.createdAt === 'string' && rb.createdAt ? rb.createdAt : this.#stamp();
      const updatedAt = typeof rb.updatedAt === 'string' && rb.updatedAt ? rb.updatedAt : createdAt;
      const revision = botVersion(rb);
      if (lb) {
        const sameEngine = botEngine(lb.engine) === botEngine(rb.engine);
        // Older clients omit effort when syncing unrelated edits to a Bot.
        const sameModel = (lb.model || '') === (rb.model || '');
        const fields = botFields(sameEngine ? { ...rb, effort: rb.effort ?? (sameModel ? lb.effort : '') }
          : { ...rb, engine: lb.engine, model: lb.model, effort: lb.effort, skills: lb.skills });
        Object.assign(lb, fields, {
          avatarUrl: avatarInfo.avatarUrl ?? null,
          avatarPreset: avatarInfo.avatarPreset ?? null,
          avatarBackground: bg,
          updatedAt,
          revision,
        });
        updated++;
      } else {
        const fields = botFields(rb);
        const bot = {
          id: rb.id,
          createdAt,
          updatedAt,
          revision,
          ...fields,
          avatarUrl: avatarInfo.avatarUrl ?? null,
          avatarPreset: avatarInfo.avatarPreset ?? null,
          avatarBackground: bg,
        };
        next.bots.push(bot);
        activeById.set(bot.id, bot);
        if (lt) {
          next.deletedBots = next.deletedBots.filter(item => item.id !== rb.id);
          deletedById.delete(rb.id);
        }
        added++;
      }
      changed = true;
    }

    for (const rt of remoteTombstoneById.values()) {
      const lb = activeById.get(rt.id);
      const lt = deletedById.get(rt.id);
      if (!lb && !lt) {
        const entry = {
          id: rt.id,
          deletedAt: rt.deletedAt || rt.updatedAt || this.#stamp(),
          updatedAt: rt.updatedAt || rt.deletedAt || this.#stamp(),
          revision: botVersion(rt),
        };
        next.deletedBots.push(entry);
        deletedById.set(rt.id, entry);
        changed = true;
      } else if (lb && compareBotVersion(rt, lb) >= 0) {
        if (next.runs.some(run => run.botId === rt.id && open(run))) {
          deferredDeletes.push({
            id: rt.id,
            deletedAt: rt.deletedAt || rt.updatedAt || this.#stamp(),
            updatedAt: rt.updatedAt || rt.deletedAt || this.#stamp(),
            revision: botVersion(rt),
          });
        } else {
          next.bots = next.bots.filter(item => item.id !== rt.id);
          next.bindings = next.bindings.filter(item => item.botId !== rt.id);
          next.tasks = next.tasks.filter(item => item.botId !== rt.id);
          activeById.delete(rt.id);
          const entry = {
            id: rt.id,
            deletedAt: rt.deletedAt || rt.updatedAt || this.#stamp(),
            updatedAt: rt.updatedAt || rt.deletedAt || this.#stamp(),
            revision: botVersion(rt),
          };
          next.deletedBots = [...next.deletedBots.filter(item => item.id !== rt.id), entry];
          deletedById.set(rt.id, entry);
          changed = true;
          deleted++;
        }
      } else if (lt && compareBotVersion(rt, lt) > 0) {
        lt.deletedAt = rt.deletedAt || rt.updatedAt || lt.deletedAt;
        lt.updatedAt = rt.updatedAt || rt.deletedAt || lt.updatedAt;
        lt.revision = botVersion(rt);
        changed = true;
      }
    }

    if (next.deletedBots.length > 2000) {
      next.deletedBots = next.deletedBots
        .sort((a, b) => String(a.updatedAt || a.deletedAt || '').localeCompare(String(b.updatedAt || b.deletedAt || '')))
        .slice(-2000);
    }
    if (changed) {
      writeState(this.#file, next);
      this.#state = next;
    }
    return { changed, added, updated, deleted, deferredDeletes };
  }

  #task(method, id, data) {
    return this.#save(state => {
      const creating = method === 'POST' && !id;
      const task = creating ? { id: randomUUID(), ...this.#target(data), createdAt: this.#stamp() } : find(state.tasks, id);
      if (method === 'DELETE') {
        if (state.runs.some(run => run.taskId === id && open(run))) throw new HttpError(409, '请先停止此任务的执行。');
        state.tasks = state.tasks.filter(item => item.id !== id);
        return null;
      }
      if (!creating && method !== 'PATCH') throw missing();
      const input = { ...task, ...data };
      task.title = stringField(input.title, '任务名称', 200, true);
      task.prompt = stringField(input.prompt, '任务内容', 32000, true);
      const schedule = normalizeSchedule(input.schedule);
      if (Object.hasOwn(data, 'enabled') && typeof data.enabled !== 'boolean') throw new HttpError(400, '启用状态无效。');
      const changed = JSON.stringify(schedule) !== JSON.stringify(task.schedule);
      let runId;
      if (creating || changed || (data.enabled !== undefined && data.enabled !== task.enabled)) {
        task.schedule = schedule;
        task.enabled = schedule.kind !== 'now' && (data.enabled ?? true);
        task.nextAt = task.enabled ? nextAt(schedule, this.#now()) : null;
        if (schedule.kind === 'now' && (creating || changed)) {
          const run = newRun(task, this.#stamp());
          state.runs.push(run);
          runId = run.id;
        }
      }
      if (creating) state.tasks.push(task);
      return runId ? { ...task, runId } : task;
    });
  }

  async #stop(id) {
    const run = find(this.#state.runs, id);
    if (run.status === 'queued') return this.#update(id, { status: 'interrupted', finishedAt: this.#stamp() });
    if (run.status !== 'running') return run;
    if (!run.turnId) throw new HttpError(409, '正在派发，请稍后重试。');
    const runner = this.#runner(run.engine);
    if (runner.run(run.threadId)?.turnId !== run.turnId) await runner.follow(run.threadId);
    await runner.interrupt(run.threadId, run.turnId);
    return find(this.#state.runs, id);
  }

  #update(id, fields) {
    return this.#save(state => {
      const run = find(state.runs, id);
      const wasOpen = open(run);
      Object.assign(run, fields);
      if (wasOpen && run.status === 'completed' && (run.roomStage === 'planning' || run.roomStage === 'review')) {
        this.#advanceRoom(state, run);
      }
      return run;
    });
  }

  async tick() {
    if (this.#closed) return;
    void this.#learning?.tick().catch(error => console.error('Pip 记忆补采集失败', error.message));
    const now = this.#stamp();
    if (this.#state.tasks.some(task => task.enabled && task.nextAt <= now)) {
      this.#save(state => {
        for (const task of state.tasks) {
          if (!task.enabled || task.nextAt > now) continue;
          state.runs.push(newRun(task, now));
          task.enabled = task.schedule.kind === 'daily';
          task.nextAt = task.enabled ? nextAt(task.schedule, this.#now()) : null;
        }
      });
    }
    const claimed = new Set();
    const work = [];
    const active = new Set([...this.#dispatching, ...this.#state.runs.filter(run => run.status === 'running').map(run => run.id)]);
    // A binding gets one turn at a time. A slow runner does not hold up another Bot or project.
    const openRuns = this.#state.runs.filter(open);
    const pendingRooms = new Map();
    for (const run of openRuns) {
      if (!run.roomId) continue;
      const pendingMessages = pendingRooms.get(run.roomId) ?? new Map();
      pendingRooms.set(run.roomId, pendingMessages);
      pendingMessages.set(run.messageId, !run.review || pendingMessages.get(run.messageId) === true);
    }
    const roomHeads = new Map();
    for (const room of this.#state.rooms) {
      const pending = pendingRooms.get(room.id);
      const message = pending && room.messages.find(item => pending.has(item.id));
      if (message) roomHeads.set(room.id, { id: message.id, waitingForMembers: pending.get(message.id) });
    }
    for (const run of openRuns) {
      const head = roomHeads.get(run.roomId);
      if (head && (head.id !== run.messageId || (run.review && head.waitingForMembers))) continue;
      const key = bindingKey(run);
      if (claimed.has(key)) continue;
      claimed.add(key);
      if (this.#working.has(run.id) || this.#backoff.get(run.id) > this.#now()) continue;
      if (run.status === 'queued') {
        if (active.size >= concurrentTasks) continue;
        active.add(run.id);
        this.#dispatching.add(run.id);
      }
      this.#working.add(run.id);
      const operation = run.status === 'queued' ? this.#dispatch(run) : this.#reconcile(run);
      work.push(operation.finally(() => {
        this.#working.delete(run.id);
        this.#dispatching.delete(run.id);
      }));
    }
    await Promise.all(work);
  }

  async #dispatch(run) {
    let submitted = false;
    let actual;
    try {
      const binding = await this.#bind(run);
      if (this.#closed || find(this.#state.runs, run.id).status !== 'queued') return;
      const runner = this.#runner(binding.engine);
      const current = runner.run(binding.threadId);
      if (current?.status === 'inProgress' || current?.status === 'starting') {
        this.#backoff.set(run.id, this.#now() + 2000);
        return;
      }
      const bot = find(this.#state.bots, run.botId);
      const prompt = run.roomId ? this.#roomPrompt(run) : run.prompt;
      const turnOptions = await this.prepareBotTurn(binding.threadId, prompt,
        { newTurnOnly: true, clientUserMessageId: run.id, instructions: bot.instructions, skills: bot.skills,
          model: bot.model, defaultEffort: bot.effort });
      if (this.#closed || find(this.#state.runs, run.id).status !== 'queued') return;
      this.#backoff.delete(run.id);
      const images = [];
      if (run.images?.length && this.#imageStore) {
        for (const item of run.images) {
          const name = String(item?.src || '').replace(/^\/api\/images\//, '');
          const file = name ? await this.#imageStore.read(name).catch(() => null) : null;
          if (file) images.push({ url: 'data:' + file.type + ';base64,' + file.bytes.toString('base64'), src: item.src });
        }
      }
      this.#update(run.id, { status: 'running', threadId: binding.threadId, cwd: binding.cwd, startedAt: this.#stamp() });
      submitted = true;
      const response = await runner.send(binding.threadId, prompt, images, bot.model || undefined,
        turnOptions);
      actual = response.run;
    } catch (error) {
      if (this.#closed || !open(find(this.#state.runs, run.id))) return;
      if (submitted && error.code === 'thread_busy') {
        this.#backoff.set(run.id, this.#now() + 3000);
        this.#update(run.id, { status: 'queued', startedAt: null });
        return;
      }
      // Transport loss after turn/start is ambiguous. Resolve it against history using the client ID.
      if (submitted && error instanceof RpcError && error.method === 'turn/start' &&
          /超时|断开|timeout|disconnect|closed/i.test(error.message)) return;
      this.#update(run.id, { status: 'failed', error: publicError(error).message, finishedAt: this.#stamp() });
      return;
    }
    // A persistence failure after the ACK is recoverable from the turn's client message ID.
    if (this.#closed) return;
    this.#update(run.id, { turnId: actual.turnId });
    this.#finish(run.id, actual);
  }

  #finish(id, turn) {
    if (!terminal.has(turn.status)) return false;
    const run = find(this.#state.runs, id);
    this.#learning?.capture(run.threadId, { ...turn, prompt: turn.prompt || run.prompt });
    const messages = (turn.messages ?? []).filter(message => message.role === 'assistant');
    const finals = messages.filter(message => message.phase === 'final_answer');
    const result = stripMemoryBlocks((finals.length ? finals : messages).map(message => message.text).join('\n\n')).slice(0, 32000);
    const swarmWorkers = run.roomId && nativeRoomSwarm(run) ? turn.swarmWorkers : null;
    this.#update(id, {
      status: turn.status, result, error: turn.error ?? '', finishedAt: this.#stamp(),
      ...(swarmWorkers?.length ? { swarmWorkers } : {}),
    });
    this.#probes.delete(id);
    return true;
  }

  async #reconcile(run) {
    const runner = this.#runner(run.engine);
    const live = runner.run(run.threadId);
    if (run.turnId && live?.turnId === run.turnId && (live.status !== 'failed' || !live.error?.includes('连接已断开'))) {
      if (this.#finish(run.id, live) || live.status === 'inProgress' || live.status === 'starting') return;
    }
    // The service may restart while Codex is executing. Match the exact persisted turn, even if the
    // user has since sent more messages in the desktop app. A failed read is safe to retry.
    if (this.#probes.get(run.id) > this.#now()) return;
    this.#probes.set(run.id, this.#now() + 5000);
    try {
      let cursor = null;
      const seen = new Set();
      do {
        const page = await runner.read(run.threadId, cursor);
        if (this.#closed) return;
        this.observeBotHistory(run.threadId, page);
        const turn = page.turns.find(item => run.turnId
          ? item.id === run.turnId
          : item.messages?.some(message => message.role === 'user' && message.clientId === run.id));
        if (turn) {
          if (!run.turnId) this.#update(run.id, { turnId: turn.id });
          if (!this.#finish(run.id, turn)) await runner.follow(run.threadId);
          return;
        }
        cursor = page.cursor;
        if (cursor && seen.has(cursor)) return;
        seen.add(cursor);
      } while (cursor);
      this.#update(run.id, {
        status: 'interrupted', finishedAt: this.#stamp(),
        error: '在原会话中找不到这次派发的轮次。请检查原会话后再决定是否重新执行。',
      });
      this.#probes.delete(run.id);
    } catch (error) {
      if (publicError(error).status === 404) {
        this.#update(run.id, { status: 'failed', error: '此次执行的原会话已不存在。', finishedAt: this.#stamp() });
        this.#probes.delete(run.id);
      }
    }
  }
}
