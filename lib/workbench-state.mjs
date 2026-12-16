import { randomUUID } from 'node:crypto';
import { HttpError } from './conversations.mjs';
import { readFileSync } from 'node:fs';
import { writeState } from './service-control.mjs';

export const open = run => run.status === 'queued' || run.status === 'running';
export const missing = () => new HttpError(404, '找不到指定的工作台记录。');
export const bindingKey = ({ botId, projectId, cwd, roomId }) => JSON.stringify([botId, projectId, cwd, roomId]);

export function stringField(value, field, max, required = false) {
  if (value == null && !required) return '';
  if (typeof value !== 'string' || value.trim().length > max || (required && !value.trim())) {
    throw new HttpError(400, field + '格式无效或长度超限。');
  }
  return value.trim();
}

export function newRun(task, createdAt) {
  const { id: taskId, botId, engine = 'codex', projectId, cwd, title, prompt } = task;
  return {
    id: randomUUID(), taskId, botId, engine, projectId, cwd, title, prompt, createdAt,
    status: 'queued', threadId: null, turnId: null, result: '', error: '', startedAt: null, finishedAt: null,
  };
}

export function find(rows, id) {
  const row = rows.find(item => item.id === id);
  if (!row) throw missing();
  return row;
}

function load(file) {
  try {
    const state = JSON.parse(readFileSync(file, 'utf8'));
    if (state?.version !== 1 || !['bots', 'bindings', 'tasks', 'runs'].every(key => Array.isArray(state[key])) ||
        !['rooms', 'deletedBots'].every(key => state[key] == null || Array.isArray(state[key]))) {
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

export class WorkbenchState {
  #closed = false;

  constructor(file, now) {
    this.file = file;
    this.now = now;
    this.state = load(file);
  }

  stamp() {
    return new Date(this.now()).toISOString();
  }

  close() {
    this.#closed = true;
  }

  save(change) {
    const next = structuredClone(this.state);
    const result = change(next);
    this.commit(next);
    return result;
  }

  commit(next) {
    if (this.#closed) throw new HttpError(503, '工作台已关闭。');
    // Publish only after the temporary file has been flushed and atomically renamed.
    writeState(this.file, next, { flush: true });
    this.state = next;
  }
}
