import { HttpError } from './conversations.mjs';

export function visibleRun(run, desktop) {
  if (!run?.permission || desktop) return run;
  return { ...run, permission: { id: run.permission.id, options: [] } };
}

function send(stream, name, value) {
  stream.res.write('event: ' + name + '\ndata: ' + JSON.stringify(value) + '\n\n');
}

function writeRun(stream) {
  if (stream.expiry <= Date.now()) return stream.end();
  stream.pending = stream.res.writableNeedDrain;
  if (stream.pending) return;
  const run = visibleRun(stream.source.run(stream.id), stream.desktop);
  const previous = stream.run;
  stream.run = run;
  // The client merges updates into an ordered Map; it cannot remove or move entries.
  if (!stream.incremental || !run || !previous || previous.key !== run.key ||
      previous.messages.some((message, i) => message.id !== run.messages[i]?.id)) {
    return send(stream, 'run', run);
  }

  const { key, messages, ...fields } = run;
  const changed = Object.fromEntries([...new Set([...Object.keys(fields), ...Object.keys(previous)])]
    .filter(field => field !== 'key' && field !== 'messages' && fields[field] !== previous[field])
    .map(field => [field, fields[field] ?? null]));
  const updates = [];
  for (const [i, message] of messages.entries()) {
    const before = previous.messages[i];
    if (before === message) continue;
    if (before && message.text.startsWith(before.text)) {
      const { text, ...metadata } = message;
      updates.push({ ...metadata, append: text.slice(before.text.length) });
    } else {
      updates.push(message);
    }
  }
  if (updates.length || Object.keys(changed).length) send(stream, 'run-patch', { key, fields: changed, updates });
}

export class RunEvents {
  #sources;
  #streams = new Set();
  #changes = new Set();
  #timer;
  #heartbeat;
  #follow;
  #closed = false;

  constructor(sources) {
    this.#sources = sources;
    for (const source of sources) source.on('changed', this.#queue);
    this.#heartbeat = setInterval(() => {
      for (const stream of this.#streams) {
        if (stream.expiry <= Date.now()) stream.end();
        else if (!stream.res.writableNeedDrain) send(stream, 'heartbeat', null);
      }
    }, 15_000).unref();
    this.#follow = setInterval(() => {
      const seen = new Set();
      for (const { id, source } of this.#streams) {
        if (!seen.has(id)) void source.follow(id).catch(() => {});
        seen.add(id);
      }
    }, 2_000).unref();
  }

  #queue = id => {
    if (!this.#streams.size) return;
    this.#changes.add(id);
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined;
      for (const stream of this.#streams) {
        if (this.#changes.has(stream.id)) writeRun(stream);
      }
      this.#changes.clear();
    }, 100);
  };

  subscribe(id, source, res, { expiry, incremental, desktop }) {
    if (this.#closed || this.#streams.size >= 24) throw new HttpError(503, '实时连接过多，请关闭多余的页面。');
    const stream = { id, source, res, expiry, incremental, desktop, end: () => {
      detach();
      res.end();
    } };
    const drain = () => {
      if (stream.pending) writeRun(stream);
    };
    const detach = () => {
      res.off('drain', drain);
      res.off('close', detach);
      this.#streams.delete(stream);
      if (![...this.#streams].some(other => other.id === id)) void source.release(id).catch(() => {});
    };
    const first = ![...this.#streams].some(other => other.id === id);
    this.#streams.add(stream);
    res.once('close', detach);
    res.on('drain', drain);
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'X-Accel-Buffering': 'no' });
    res.write('retry: 1500\n\n');
    writeRun(stream);
    if (first && this.#streams.has(stream)) void source.follow(id).catch(() => {});
  }

  close() {
    this.#closed = true;
    clearInterval(this.#heartbeat);
    clearInterval(this.#follow);
    clearTimeout(this.#timer);
    for (const source of this.#sources) source.off('changed', this.#queue);
    for (const stream of this.#streams) stream.end();
  }
}
