import { HttpError } from './conversations.mjs';

export function botEngine(value = 'codex') {
  if (value === 'codex' || value === 'antigravity') return value;
  throw new HttpError(400, '请选择可用的执行引擎。');
}

export function threadEngine(id) {
  return id.startsWith('agy-') ? 'antigravity' : 'codex';
}
