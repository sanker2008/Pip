import { randomUUID } from 'node:crypto';
import { HttpError, publicError } from './conversations.mjs';
import { RpcError } from './codex.mjs';
import { stripMemoryBlocks } from './bot-memory.mjs';
import { bindingKey, find, missing, newRun, open, stringField } from './workbench-state.mjs';
import { nativeRoomSwarm } from './workbench-rooms.mjs';

const concurrentTasks = 4;
const terminal = new Set(['completed', 'failed', 'interrupted']);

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

export class WorkbenchScheduler {
  #timer;
  #closed = false;
  #working = new Set();
  #dispatching = new Set();
  #probes = new Map();
  #backoff = new Map();

  constructor({ store, engines, rooms, imageStore, learning, bind, target, alerts }) {
    Object.assign(this, { store, engines, rooms, imageStore, learning, bind, target, alerts });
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
  }

  task(method, id, data) {
    return this.store.save(state => {
      const creating = method === 'POST' && !id;
      const task = creating ? { id: randomUUID(), ...this.target(data), createdAt: this.store.stamp() } : find(state.tasks, id);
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
        task.nextAt = task.enabled ? nextAt(schedule, this.store.now()) : null;
        if (schedule.kind === 'now' && (creating || changed)) {
          const run = newRun(task, this.store.stamp());
          state.runs.push(run);
          runId = run.id;
        }
      }
      if (creating) state.tasks.push(task);
      return runId ? { ...task, runId } : task;
    });
  }

  async stop(id) {
    const run = find(this.store.state.runs, id);
    if (run.status === 'queued') {
      this.#backoff.delete(id);
      return this.#update(id, { status: 'interrupted', finishedAt: this.store.stamp() });
    }
    if (run.status !== 'running') return run;
    if (!run.turnId) throw new HttpError(409, '正在派发，请稍后重试。');
    const runner = this.engines.runner(run.engine);
    if (runner.run(run.threadId)?.turnId !== run.turnId) await runner.follow(run.threadId);
    await runner.interrupt(run.threadId, run.turnId);
    return find(this.store.state.runs, id);
  }

  #update(id, fields) {
    const saved = this.store.save(state => {
      const run = find(state.runs, id);
      const wasOpen = open(run);
      Object.assign(run, fields);
      if (wasOpen && run.status === 'completed' && (run.roomStage === 'planning' || run.roomStage === 'review')) {
        this.rooms.advance(state, run);
      }
      return run;
    });
    if (!open(saved)) this.alerts?.update(saved, this.store.state.runs);
    return saved;
  }

  async tick() {
    if (this.#closed) return;
    void this.learning?.tick().catch(error => console.error('Pip 记忆补采集失败', error.message));
    const now = this.store.stamp();
    if (this.store.state.tasks.some(task => task.enabled && task.nextAt <= now)) {
      this.store.save(state => {
        for (const task of state.tasks) {
          if (!task.enabled || task.nextAt > now) continue;
          state.runs.push(newRun(task, now));
          task.enabled = task.schedule.kind === 'daily';
          task.nextAt = task.enabled ? nextAt(task.schedule, this.store.now()) : null;
        }
      });
    }
    const claimed = new Set();
    const work = [];
    const active = new Set([...this.#dispatching, ...this.store.state.runs.filter(run => run.status === 'running').map(run => run.id)]);
    // A binding gets one turn at a time. A slow runner does not hold up another Bot or project.
    const openRuns = this.store.state.runs.filter(open);
    const pendingRooms = new Map();
    for (const run of openRuns) {
      if (!run.roomId) continue;
      const pendingMessages = pendingRooms.get(run.roomId) ?? new Map();
      pendingRooms.set(run.roomId, pendingMessages);
      pendingMessages.set(run.messageId, !run.review || pendingMessages.get(run.messageId) === true);
    }
    const roomHeads = new Map();
    for (const room of this.store.state.rooms) {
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
      if (this.#working.has(run.id) || this.#backoff.get(run.id) > this.store.now()) continue;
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
    const canSubmit = () => !this.#closed && find(this.store.state.runs, run.id).status === 'queued';
    let submitted = false;
    let actual;
    try {
      const binding = await this.bind(run);
      if (!canSubmit()) return;
      const runner = this.engines.runner(binding.engine);
      const current = runner.run(binding.threadId);
      if (current?.status === 'inProgress' || current?.status === 'starting') {
        this.#backoff.set(run.id, this.store.now() + 2000);
        return;
      }
      const bot = find(this.store.state.bots, run.botId);
      const prompt = run.roomId ? this.rooms.prompt(run, binding.threadId) : run.prompt;
      const defaults = { newTurnOnly: true, clientUserMessageId: run.id, instructions: bot.instructions, skills: bot.skills,
        model: bot.model, defaultEffort: bot.effort };
      const turnOptions = await this.learning?.prepare(binding.threadId, prompt, defaults) ?? defaults;
      const images = [];
      for (const item of run.images ?? []) {
        if (!canSubmit()) return;
        const name = String(item?.src || '').replace(/^\/api\/images\//, '');
        const file = name && await this.imageStore?.read(name).catch(() => null);
        if (!file) throw new HttpError(400, '无法读取任务附件，请重新上传图片后再执行。');
        images.push({ url: 'data:' + file.type + ';base64,' + file.bytes.toString('base64'), src: item.src });
      }
      // No await between the final queue check and engine submission.
      if (!canSubmit()) return;
      this.#backoff.delete(run.id);
      this.#update(run.id, { status: 'running', threadId: binding.threadId, cwd: binding.cwd, startedAt: this.store.stamp() });
      submitted = true;
      const response = await runner.send(binding.threadId, prompt, images, bot.model || undefined,
        turnOptions);
      actual = response.run;
    } catch (error) {
      if (this.#closed || !open(find(this.store.state.runs, run.id))) return;
      if (submitted && error.code === 'thread_busy') {
        this.#backoff.set(run.id, this.store.now() + 3000);
        this.#update(run.id, { status: 'queued', startedAt: null });
        return;
      }
      // Transport loss after turn/start is ambiguous. Resolve it against history using the client ID.
      if (submitted && error instanceof RpcError && error.method === 'turn/start' &&
          /超时|断开|timeout|disconnect|closed/i.test(error.message)) return;
      this.#update(run.id, { status: 'failed', error: publicError(error).message, finishedAt: this.store.stamp() });
      return;
    }
    // A persistence failure after the ACK is recoverable from the turn's client message ID.
    if (this.#closed) return;
    if (!this.#finish(run.id, actual)) this.#update(run.id, { turnId: actual.turnId });
  }

  #finish(id, turn) {
    if (!terminal.has(turn.status)) return false;
    const run = find(this.store.state.runs, id);
    this.learning?.capture(run.threadId, { ...turn, prompt: turn.prompt || run.prompt });
    const messages = (turn.messages ?? []).filter(message => message.role === 'assistant');
    const finals = messages.filter(message => message.phase === 'final_answer');
    const result = stripMemoryBlocks((finals.length ? finals : messages).map(message => message.text).join('\n\n')).slice(0, 32000);
    const swarmWorkers = run.roomId && nativeRoomSwarm(run) ? turn.swarmWorkers : null;
    this.#update(id, {
      turnId: run.turnId ?? turn.turnId ?? turn.id,
      status: turn.status, result, error: turn.error ?? '', finishedAt: this.store.stamp(),
      ...(swarmWorkers?.length ? { swarmWorkers } : {}),
    });
    this.#probes.delete(id);
    return true;
  }

  async #reconcile(run) {
    const runner = this.engines.runner(run.engine);
    const live = runner.run(run.threadId);
    if (run.turnId && live?.turnId === run.turnId && !terminal.has(live.status)) {
      this.alerts?.update(run, this.store.state.runs, live.permission?.id);
    }
    if (run.turnId && live?.turnId === run.turnId && (live.status !== 'failed' || !live.error?.includes('连接已断开'))) {
      if (this.#finish(run.id, live) || live.status === 'inProgress' || live.status === 'starting') return;
    }
    // The service may restart while Codex is executing. Match the exact persisted turn, even if the
    // user has since sent more messages in the desktop app. A failed read is safe to retry.
    const previous = this.#probes.get(run.id);
    if (previous?.next > this.store.now()) return;
    const probe = { next: this.store.now() + 5000, missing: false };
    this.#probes.set(run.id, probe);
    let cursor = null;
    const seen = new Set();
    do {
      let page;
      try {
        page = await runner.read(run.threadId, cursor);
      } catch (error) {
        if (this.#closed || publicError(error).status !== 404) return;
        this.#update(run.id, { status: 'failed', error: '此次执行的原会话已不存在。', finishedAt: this.store.stamp() });
        this.#probes.delete(run.id);
        return;
      }
      if (this.#closed) return;
      this.learning?.observePage(run.threadId, page);
      const turn = page.turns.find(item => run.turnId
        ? item.id === run.turnId
        : item.messages?.some(message => message.role === 'user' && message.clientId === run.id));
      if (turn) {
        if (this.#finish(run.id, turn)) return;
        if (!run.turnId) this.#update(run.id, { turnId: turn.id });
        await runner.follow(run.threadId);
        return;
      }
      cursor = page.cursor;
      if (cursor && seen.has(cursor)) return;
      seen.add(cursor);
    } while (cursor);
    // An acknowledged turn may briefly be absent from the engine's persisted history.
    if (run.turnId && !previous?.missing) {
      probe.missing = true;
      return;
    }
    this.#update(run.id, {
      status: 'interrupted', finishedAt: this.store.stamp(),
      error: '在原会话中找不到这次派发的轮次。请检查原会话后再决定是否重新执行。',
    });
    this.#probes.delete(run.id);
  }
}
