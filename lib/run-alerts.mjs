import { writeState } from './service-control.mjs';
import { open } from './workbench-state.mjs';

// A bounded, local-only feed. Never put prompts, paths or permission details in it.
export class RunAlerts {
  #file;
  #items = [];
  #permissions = new Map();
  #sequence = 0;

  constructor(file) {
    this.#file = file;
  }

  update(run, runs, permissionId) {
    const previous = this.#permissions.get(run.id);
    if (previous && previous === permissionId) return;
    if (previous) {
      this.#permissions.delete(run.id);
      this.#items = this.#items.filter(item => item.id !== run.id);
    }
    let kind;
    if (permissionId) {
      this.#permissions.set(run.id, permissionId);
      kind = 'waiting';
    } else if (run.status === 'failed') {
      kind = 'failed';
    } else if (run.status === 'completed') {
      // A room may enqueue a review or another round of questions in the same commit.
      if (!run.roomId || !runs.some(other => other.roomId === run.roomId && other.messageId === run.messageId &&
          (open(other) || other.status === 'failed'))) kind = 'completed';
    }
    if (kind) {
      this.#items.push({ id: run.id, kind, sequence: ++this.#sequence, time: Date.now() });
      this.#items = this.#items.slice(-32);
    }
    if (!kind && !previous) return;
    try {
      writeState(this.#file, { pid: process.pid, items: this.#items });
    } catch (error) {
      // A notification failure must never change an already committed task result.
      console.error('Pip 任务提醒写入失败', error.code ?? error.name);
    }
  }
}
