import { memoryInstructions } from './bot-memory.mjs';
import { Engines, threadEngine } from './engines.mjs';

const terminal = new Set(['completed', 'failed', 'interrupted']);
const contextStart = '\n\n<PipMemoryContext>\n';
const contextEnd = '\n</PipMemoryContext>';
const historyNotice = '部分工作历史暂时无法读取，恢复连接后会继续补记。';
const storageNotice = '记忆暂时无法保存或读取；本轮工作可继续，不能确认新的经验已保存。';

// History reads must not hold up a user's next task when an engine is offline.
function deadline(promise, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('memory_history_timeout')), timeoutMs);
    Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); });
  });
}

export class BotLearning {
  #memory;
  #workbench;
  #engines;
  #now;
  #isIdle;
  #timeoutMs;
  #listeners = [];
  #reads = new Map();
  #scans = new Map();
  #notices = new Map();
  #closed = false;
  #scanning = false;
  #nextIndex = 0;
  #lastTick = -Infinity;

  constructor({ memory, workbench, conversations, antigravity, engines = new Engines({ conversations, antigravity }),
    now = Date.now, readTimeoutMs = 5000, isIdle = () => false }) {
    this.#memory = memory;
    this.#workbench = workbench;
    this.#engines = engines;
    this.#now = now;
    this.#timeoutMs = readTimeoutMs;
    this.#isIdle = isIdle;
    for (const source of Object.values(engines.sources)) {
      if (!source?.on) continue;
      const listener = id => {
        if (this.#closed) return;
        try {
          const turn = source.run(id);
          if (terminal.has(turn?.status)) this.capture(id, turn);
        } catch {
          const target = this.#target(id);
          if (target) this.#notice(target.bot.id, 'storage', storageNotice);
        }
      };
      source.on('changed', listener);
      this.#listeners.push([source, listener]);
    }
  }

  #target(threadId, turnId) {
    const bot = this.#workbench.botForThread(threadId);
    if (!bot) return null;
    const { bindings = [], runs = [] } = this.#workbench.snapshot();
    const binding = bindings.find(row => row.botId === bot.id &&
      (row.threadId === threadId || row.previousThreadIds?.includes(threadId)));
    const exactRun = turnId && runs.find(row => row.botId === bot.id && row.threadId === threadId && row.turnId === turnId);
    const run = exactRun ?? runs.find(row => row.botId === bot.id && row.threadId === threadId);
    const place = run ?? binding ?? {};
    const recordedEngine = binding?.threadEngines?.[threadId] ?? exactRun?.engine ?? run?.engine
      ?? (binding?.threadId === threadId ? binding.engine : undefined);
    const engine = recordedEngine ?? (binding && binding.threadId !== threadId
      ? threadEngine(threadId)
      : (place.engine ?? bot.engine ?? threadEngine(threadId)));
    return { bot, engine, projectId: place.projectId ?? null,
      cwd: place.cwd ?? '', prompt: exactRun?.prompt ?? (run?.status === 'running' ? run.prompt : '') ?? '' };
  }

  #notice(botId, kind, message) {
    const notices = this.#notices.get(botId) ?? {};
    if (message && notices[kind] !== message) console.error('Pip Bot 记忆：' + message);
    if (message) notices[kind] = message;
    else delete notices[kind];
    if (Object.keys(notices).length) this.#notices.set(botId, notices);
    else this.#notices.delete(botId);
  }

  status(botId) {
    const notices = this.#notices.get(botId);
    return notices ? { notice: Object.values(notices).join(' ') } : null;
  }

  capture(threadId, turn) {
    if (this.#closed || !terminal.has(turn?.status)) return null;
    const turnId = turn.turnId ?? turn.id;
    if (!turnId) return null;
    const target = this.#target(threadId, turnId);
    if (!target) return null;
    // A disconnected live view is not evidence that the engine's actual turn failed.
    // The saved history can later supply the real terminal state for the same turn.
    if (turn.status !== 'completed' && /连接已断开|CLI 已断开|无法确认/.test(turn.error ?? '')) return null;
    try {
      const skills = target.engine === 'codex'
        ? (target.bot.engine === 'codex' ? target.bot.skills : target.bot.codexConfig?.skills) ?? []
        : [];
      const result = this.#memory.capture({ botId: target.bot.id, engine: target.engine, threadId, turnId,
        projectId: target.projectId, cwd: target.cwd, status: turn.status,
        messages: turn.messages ?? [], prompt: turn.prompt ?? target.prompt, skills,
        sourceAt: turn.finishedAt ?? turn.completedAt ?? turn.createdAt ?? turn.timestamp });
      this.#notice(target.bot.id, 'storage', null);
      return result;
    } catch {
      this.#notice(target.bot.id, 'storage', storageNotice);
      return null;
    }
  }

  observePage(threadId, page) {
    if (!this.#closed) {
      for (const turn of page?.turns ?? []) this.capture(threadId, turn);
      if (page?.run) this.capture(threadId, page.run);
    }
    return page;
  }

  #read(threadId, cursor, latestOnly) {
    const existing = this.#reads.get(threadId);
    if (existing) {
      if (existing.cursor === cursor && existing.latestOnly === latestOnly) return existing.promise;
      // An old-page backfill cannot substitute for the latest page needed by a
      // new task. Wait for that one read, then fetch the requested page.
      return existing.promise.then(() => this.#read(threadId, cursor, latestOnly));
    }
    const target = this.#target(threadId);
    if (!target || this.#closed) return Promise.resolve(null);
    const request = { cursor, latestOnly };
    const pending = Promise.resolve().then(() => this.#engines.runner(target.engine).read(threadId, cursor, latestOnly)).then(page => {
      if (this.#closed) return null;
      this.observePage(threadId, page);
      this.#notice(target.bot.id, 'history', null);
      return page;
    }).finally(() => {
      if (this.#reads.get(threadId) === request) this.#reads.delete(threadId);
    });
    request.promise = pending;
    this.#reads.set(threadId, request);
    return pending;
  }

  async prepare(threadId, prompt, options = {}) {
    const target = this.#target(threadId);
    if (this.#closed || !target) return options;
    const previous = this.#workbench.snapshot().bindings?.find(row => row.threadId === threadId)?.previousThreadIds?.at(-1);
    const history = [threadId, ...(previous ? [previous] : [])];
    try { await deadline(Promise.all(history.map(id => this.#read(id, undefined, true))), this.#timeoutMs); }
    catch { if (!this.#closed) this.#notice(target.bot.id, 'history', historyNotice); }
    if (this.#closed) return options;
    let context = '';
    try {
      const skills = target.engine === 'codex'
        ? (options.skills ?? (target.bot.engine === 'codex' ? target.bot.skills : target.bot.codexConfig?.skills) ?? [])
        : undefined;
      context = this.#memory.context(target.bot.id, { engine: target.engine, projectId: target.projectId, cwd: target.cwd,
        threadId, prompt, skills });
    } catch { this.#notice(target.bot.id, 'storage', storageNotice); }
    let original = options.instructions ?? target.bot.instructions ?? '';
    const previousContext = original.lastIndexOf(contextStart);
    if (previousContext !== -1 && original.endsWith(contextEnd)) original = original.slice(0, previousContext);
    const notes = [context, this.status(target.bot.id)?.notice, memoryInstructions].filter(Boolean).join('\n\n');
    return { ...options, instructions: original + contextStart + notes + contextEnd };
  }

  // At most one page every five seconds. Per-thread cursors spread an initial
  // backfill over ticks; once backfilled, background rescans sleep completely
  // while Pip is idle (no connected views and no active work), and only check
  // the latest page every five minutes while active.
  async tick() {
    const now = this.#now();
    if (this.#closed || this.#scanning || now - this.#lastTick < 5000) return;
    this.#lastTick = now;
    this.#scanning = true;
    try {
      const idle = Boolean(this.#isIdle?.());
      const { bots = [], bindings = [], runs = [] } = this.#workbench.snapshot();
      const botIds = new Set(bots.map(bot => bot.id));
      const ids = [...new Set([
        ...bindings.filter(row => botIds.has(row.botId)).flatMap(row => [row.threadId, ...row.previousThreadIds ?? []]),
        ...runs.filter(row => botIds.has(row.botId)).map(row => row.threadId),
      ].filter(Boolean))];
      const currentIds = new Set(ids);
      for (const id of this.#scans.keys()) if (!currentIds.has(id)) this.#scans.delete(id);
      for (let offset = 0; offset < ids.length; offset++) {
        const index = (this.#nextIndex + offset) % ids.length;
        const id = ids[index];
        const scan = this.#scans.get(id) ?? { cursor: undefined, nextAt: 0, seen: new Set(), completed: false };
        if (scan.completed && idle) continue;
        if (scan.nextAt > now || this.#reads.has(id)) continue;
        this.#scans.set(id, scan);
        this.#nextIndex = (index + 1) % ids.length;
        try {
          const latestOnly = scan.completed;
          const page = await deadline(this.#read(id, latestOnly ? undefined : scan.cursor, latestOnly), this.#timeoutMs);
          if (this.#closed) return;
          const cursor = latestOnly ? null : page?.cursor;
          if (cursor != null && !scan.seen.has(cursor)) {
            scan.seen.add(cursor);
            scan.cursor = cursor;
            scan.nextAt = now;
          } else {
            scan.cursor = undefined;
            scan.seen.clear();
            scan.completed = true;
            scan.nextAt = now + 300_000;
          }
        } catch {
          const target = this.#target(id);
          if (target && !this.#closed) this.#notice(target.bot.id, 'history', historyNotice);
          scan.nextAt = now + (scan.completed ? 300_000 : 60_000);
        }
        return;
      }
    } finally { this.#scanning = false; }
  }

  close() {
    this.#closed = true;
    for (const [source, listener] of this.#listeners) source.off?.('changed', listener);
    this.#listeners = [];
    this.#scans.clear();
  }
}
