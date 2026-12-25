import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { HttpError, publicError } from './conversations.mjs';
import { hostPathKey, isWslPath, normalizeHostPath } from './wsl.mjs';
import packageInfo from '../package.json' with { type: 'json' };
import { botEngine, Engines, threadEngine } from './engines.mjs';
import { BotLearning } from './bot-learning.mjs';
import { stripMemoryBlocks } from './bot-memory.mjs';
import { bindingKey, find, missing, newRun, open, stringField, WorkbenchState } from './workbench-state.mjs';
import { WorkbenchBots } from './workbench-bots.mjs';
import { nativeRoomSwarm, WorkbenchRooms } from './workbench-rooms.mjs';
import { WorkbenchScheduler } from './workbench-scheduler.mjs';

export class Workbench {
  #store;
  #engines;
  #bots;
  #rooms;
  #scheduler;
  #workspace;
  #memory;
  #learning;
  #creating = new Map();

  constructor({ file, conversations, antigravity, agyProjects, engines = new Engines({ conversations, antigravity, agyProjects }),
    imageStore, workspace, memory, alerts, onBotChange, now = Date.now,
    hasActiveClients = () => true, maxConcurrentPerEngine, dailyJitterMs, catchUpStaggerMs, engineIdleMs }) {
    this.#store = new WorkbenchState(file, now);
    this.#engines = engines;
    this.#workspace = workspace;
    this.#memory = memory;
    const isIdle = () => !hasActiveClients() && !this.#store.state.runs.some(open);
    if (memory) this.#learning = new BotLearning({ memory, workbench: this, engines, now, isIdle });
    this.#bots = new WorkbenchBots(this.#store, imageStore, onBotChange);
    const target = input => this.#target(input);
    this.#rooms = new WorkbenchRooms(this.#store, imageStore, target);
    this.#scheduler = new WorkbenchScheduler({ store: this.#store, engines, rooms: this.#rooms, alerts,
      imageStore, learning: this.#learning, bind: input => this.#bind(input), target,
      ...(maxConcurrentPerEngine !== undefined ? { maxConcurrentPerEngine } : {}),
      ...(dailyJitterMs !== undefined ? { dailyJitterMs } : {}),
      ...(catchUpStaggerMs !== undefined ? { catchUpStaggerMs } : {}),
      ...(engineIdleMs !== undefined ? { engineIdleMs } : {}) });
  }

  start() { this.#scheduler.start(); }
  tick() { return this.#scheduler.tick(); }
  engineCircuit(engine) { return this.#scheduler.engineCircuit(engine); }
  activeWslDistros() {
    const distros = new Set();
    const { bindings = [], tasks = [], runs = [] } = this.#store.state;
    for (const row of [...bindings, ...tasks, ...runs]) {
      if (typeof row?.cwd === 'string' && isWslPath(row.cwd)) {
        const match = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(row.cwd.trim());
        if (match?.[1]) distros.add(match[1].toLowerCase());
      }
    }
    return [...distros];
  }
  close() {
    this.#store.close();
    this.#scheduler.close();
    this.#learning?.close();
  }

  exportSyncBots() { return this.#bots.exportSyncBots(); }
  applySyncedBots(bots, deleted, resolveAvatar) {
    return this.#bots.applySyncedBots(bots, deleted, resolveAvatar);
  }

  async prepareBotTurn(threadId, prompt, options = {}) {
    return this.#learning ? this.#learning.prepare(threadId, prompt, options) : options;
  }

  observeBotHistory(threadId, page) {
    this.#learning?.observePage(threadId, page);
    return page;
  }

  #waiting(run) {
    if (run.engine !== 'antigravity' || run.status !== 'running' || !run.turnId) return false;
    const turn = this.#engines.sources.antigravity?.run(run.threadId);
    return turn?.turnId === run.turnId && Boolean(turn.permission);
  }

  activity() {
    const counts = { running: 0, queued: 0, waiting: 0 };
    for (const run of this.#store.state.runs) {
      if (run.status === 'queued') counts.queued++;
      if (run.status === 'running') counts[this.#waiting(run) ? 'waiting' : 'running']++;
    }
    return counts;
  }

  snapshot() {
    const { bots, tasks, bindings, runs } = this.#store.state;
    const latestRuns = runs.toReversed().map(run => this.#waiting(run) ? { ...run, waitingForPermission: true } : run);
    for (const [index, run] of latestRuns.entries()) {
      if (!run.roomId || run.status !== 'running' || !run.turnId) continue;
      const live = this.#engines.runner(run.engine).run(run.threadId);
      if (live?.turnId !== run.turnId) continue;
      const progress = live.progress || live.messages?.filter(m => m.role === 'assistant').at(-1)?.text;
      const swarmWorkers = nativeRoomSwarm(run) ? live.swarmWorkers : null;
      if (progress || swarmWorkers?.length) latestRuns[index] = {
        ...run,
        ...(progress ? { progress: stripMemoryBlocks(progress).slice(-4000) } : {}),
        ...(swarmWorkers?.length ? { swarmWorkers } : {}),
      };
    }
    return { rooms: this.#store.state.rooms, appVersion: packageInfo.version, bots, tasks, bindings, runs: latestRuns, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone };
  }

  scheduledForThread(threadId) {
    const {bindings, tasks, runs} = this.#store.state;
    const binding = bindings.find(row => row.threadId === threadId && !row.roomId);
    const previous = new Set(runs.filter(run => run.threadId === threadId).map(run => run.taskId));
    return tasks.filter(task => task.schedule.kind !== 'now' && (previous.has(task.id) ||
      (binding && task.botId === binding.botId && task.projectId === binding.projectId &&
        task.cwd === binding.cwd))).map(({id,title,schedule,enabled}) => ({id,title,schedule,enabled}));
  }

  botForThread(threadId) {
    if (!threadId) return null;
    const { bindings, runs, bots } = this.#store.state;
    const source = bindings.find(row => row.threadId === threadId)
      ?? bindings.find(row => row.previousThreadIds?.includes(threadId))
      ?? runs.find(row => row.threadId === threadId);
    return bots.find(bot => bot.id === source?.botId) ?? null;
  }

  #target(input) {
    const bot = find(this.#store.state.bots, input.botId);
    const engine = botEngine(bot.engine);
    const projectId = stringField(input.projectId, '项目', 256) || null;
    const rawCwd = stringField(input.cwd, '工作目录', 4096);
    let cwd = rawCwd || (projectId ? null : this.#workspace);
    if (cwd) {
      if (!isAbsolute(cwd) && !/^[\w.-]{2,128}:\//.test(cwd)) throw new HttpError(400, '请选择绝对工作目录。');
      if (isWslPath(cwd) || /^[\w.-]{2,128}:\//.test(cwd)) cwd = normalizeHostPath(cwd);
    }
    if (engine === 'antigravity' && projectId) {
      const project = this.#engines.agyProjects?.get(projectId);
      if (!project) throw new HttpError(404, '找不到所选 Antigravity 项目。');
      if (cwd && !project.roots.some(root => hostPathKey(root) === hostPathKey(cwd))) {
        throw new HttpError(400, '请从所选项目中选择工作目录。');
      }
      const matched = cwd ? project.roots.find(root => hostPathKey(root) === hostPathKey(cwd)) : project.root;
      return { botId: bot.id, engine, projectId, cwd: matched };
    }
    return { botId: bot.id, engine, projectId, cwd };
  }

  async #bind(input) {
    const target = this.#target(input);
    if (input.roomId) target.roomId = find(this.#store.state.rooms, input.roomId).id;
    const runner = this.#engines.runner(target.engine);
    // Resolve the project's default root before deduplicating, including explicit requests for the same root.
    if (!target.cwd) {
      const project = (await this.#engines.projects(target.engine)).find(item => item.id === target.projectId);
      if (!project) throw new HttpError(404, '找不到所选项目。');
      target.cwd = project.roots[0] || this.#workspace;
    }
    const key = bindingKey(target);
    const binding = this.#store.state.bindings.find(item => bindingKey(item) === key);
    if (this.#creating.has(key)) return this.#creating.get(key);
    const create = async () => {
      if (binding?.threadId && (binding.engine ?? threadEngine(binding.threadId)) === target.engine) {
        // Codex may discard an empty, never-used draft when its host restarts.
        try {
          const { thread } = await runner.read(binding.threadId, undefined, true);
          if (!thread.archived) return binding;
        } catch (error) {
          if (publicError(error).status !== 404) throw error;
        }
      }
      const bot = find(this.#store.state.bots, target.botId);
      let effectiveProjectId = target.projectId;
      if (!effectiveProjectId && binding && target.cwd) {
        const projects = await (async () => this.#engines.projects(target.engine))().catch(() => []);
        const matched = Array.isArray(projects)
          ? projects.find(project => project.roots?.some(root => hostPathKey(root) === hostPathKey(target.cwd)))
          : null;
        if (matched) effectiveProjectId = matched.id;
      }
      const thread = await runner.create(target.cwd, effectiveProjectId, binding ? { ...bot, trustedCwd: true } : bot);
      return this.#store.save(state => {
        find(state.bots, target.botId);
        if (target.roomId) find(state.rooms, target.roomId);
        const previousThreadIds = [...new Set([
          ...(binding?.previousThreadIds ?? []),
          ...(binding?.threadId ? [binding.threadId] : []),
        ])];
        const threadEngines = {
          ...(binding?.threadEngines ?? {}),
          ...(binding?.threadId ? { [binding.threadId]: binding.engine ?? threadEngine(binding.threadId) } : {}),
          [thread.id]: target.engine,
        };
        const item = {
          ...target,
          cwd: thread.cwd,
          id: binding?.id ?? randomUUID(),
          threadId: thread.id,
          ...(previousThreadIds.length ? { previousThreadIds } : {}),
          ...(Object.keys(threadEngines).length ? { threadEngines } : {}),
          ...(binding?.previousProjectIds ? { previousProjectIds: binding.previousProjectIds } : {}),
        };
        state.bindings = state.bindings.filter(row => row.id !== item.id);
        state.bindings.push(item);
        return item;
      });
    };
    const pending = create().finally(() => this.#creating.delete(key));
    this.#creating.set(key, pending);
    return pending;
  }

  async #handover(runId, data = {}) {
    const run = find(this.#store.state.runs, runId);
    if (open(run)) throw new HttpError(409, '请先停止这次执行，再切换引擎接管。');
    const bot = find(this.#store.state.bots, run.botId);
    const nextEngine = data.engine !== undefined
      ? botEngine(data.engine)
      : (botEngine(run.engine) === 'codex' ? 'antigravity' : 'codex');
    if (this.#store.state.runs.some(row => row.botId === bot.id && open(row))) {
      throw new HttpError(409, '请先停止此 Bot 正在处理的任务。');
    }
    if (botEngine(bot.engine) !== nextEngine) {
      await this.#bots.request('PATCH', bot.id, { engine: nextEngine });
    }
    return this.#store.save(state => {
      const currentRun = find(state.runs, runId);
      const currentBot = find(state.bots, currentRun.botId);
      if (state.runs.some(row => row.botId === currentBot.id && open(row))) {
        throw new HttpError(409, '请先停止此 Bot 正在处理的任务。');
      }
      const createdAt = this.#store.stamp();
      if (currentRun.roomId) {
        const room = find(state.rooms, currentRun.roomId);
        find(room.messages, currentRun.messageId);
        if (!room.botIds.includes(currentBot.id)) {
          throw new HttpError(400, '该伙伴已不在当前对话中。');
        }
        const strippedPrompt = nextEngine === 'codex' && /^\/swarm(?:\s|$)/.test(currentRun.prompt)
          ? (currentRun.prompt.replace(/^\/swarm(?:\s+|$)/, '').trim() || currentRun.prompt)
          : currentRun.prompt;
        const roomStage = nextEngine === 'codex' && currentRun.roomStage === 'swarm' ? undefined : currentRun.roomStage;
        const nextRun = {
          ...newRun({
            ...this.#target({ botId: currentBot.id, cwd: currentRun.cwd }),
            title: currentRun.title,
            prompt: strippedPrompt,
          }, createdAt),
          roomId: currentRun.roomId,
          messageId: currentRun.messageId,
          review: Boolean(currentRun.review),
          speaker: currentBot.name,
          handoverFrom: currentRun.id,
          ...(roomStage ? { roomStage } : {}),
          ...(currentRun.images?.length ? { images: structuredClone(currentRun.images) } : {}),
        };
        state.runs.push(nextRun);
        return nextRun;
      }
      const task = currentRun.taskId ? state.tasks.find(item => item.id === currentRun.taskId) : null;
      const projectId = botEngine(currentRun.engine) === nextEngine
        ? currentRun.projectId
        : (task?.projectId ?? null);
      const nextRun = {
        ...newRun({
          id: task?.id ?? currentRun.taskId ?? null,
          botId: currentBot.id,
          engine: nextEngine,
          projectId,
          cwd: currentRun.cwd,
          title: currentRun.title,
          prompt: currentRun.prompt,
        }, createdAt),
        handoverFrom: currentRun.id,
        ...(currentRun.images?.length ? { images: structuredClone(currentRun.images) } : {}),
      };
      state.runs.push(nextRun);
      return nextRun;
    });
  }

  async request(method, path, data = {}) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new HttpError(400, '请求格式无效。');
    const deletingRoom = method === 'DELETE' && /^\/api\/workbench\/rooms\/([\w-]+)$/.exec(path);
    if (deletingRoom) return this.#rooms.remove(deletingRoom[1]);
    const roomRoute = /^\/api\/workbench\/rooms(?:\/([\w-]+)\/(messages|commands))?$/.exec(path);
    if (roomRoute && method === 'POST') {
      if (roomRoute[2] === 'commands') {
        const room = find(this.#store.state.rooms, roomRoute[1]);
        if (!room.botIds.includes(data.botId)) throw new HttpError(400, '请选择本群中的伙伴。');
        const bot = find(this.#store.state.bots, data.botId);
        if (botEngine(bot.engine) !== 'antigravity') return { availableCommands: [] };
        const binding = await this.#bind({ roomId: room.id, botId: bot.id });
        const { availableCommands } = await this.#engines.runner(bot.engine).models(binding.threadId);
        return { availableCommands: availableCommands ?? null };
      }
      const firstNewRun = this.#store.state.runs.length;
      const result = this.#rooms.post(roomRoute[1], data);
      for (const run of this.#store.state.runs.slice(firstNewRun)) this.#scheduler.resetCircuit(run.engine);
      return result;
    }
    const memoryRoute = /^\/api\/workbench\/bots\/([\w-]+)\/memory(?:\/([\w-]+))?$/.exec(path);
    if (memoryRoute) {
      const [, botId, action] = memoryRoute;
      find(this.#store.state.bots, botId);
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
    const match = /^\/api\/workbench(?:\/(bots|tasks|bindings|runs)(?:\/([\w-]+)(?:\/(run|stop|handover))?)?)?$/.exec(path);
    if (!match) throw missing();
    const [, collection, id, action] = match;
    if (method === 'GET' && !collection) return this.snapshot();
    if (collection === 'bindings' && !id && method === 'POST') return this.#bind({ botId: data.botId, projectId: data.projectId, cwd: data.cwd });
    if (collection === 'runs' && action === 'stop' && method === 'POST') return this.#scheduler.stop(id);
    if (collection === 'runs' && action === 'handover' && method === 'POST') return this.#handover(id, data);
    if (collection === 'tasks' && action === 'run' && method === 'POST') {
      const task = find(this.#store.state.tasks, id);
      this.#scheduler.resetCircuit(task.engine);
      return this.#store.save(state => {
        const run = newRun(find(state.tasks, id), this.#store.stamp());
        state.runs.push(run);
        return run;
      });
    }
    if (action) throw missing();
    if (collection === 'bots') return this.#bots.request(method, id, data);
    if (collection === 'tasks') return this.#scheduler.task(method, id, data);
    throw missing();
  }

}
