import assert from 'node:assert/strict';
import { test } from 'node:test';
import { memoryView, memoryImportMapping } from '../web/bot-memory.js';

const html = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]);
const ctx = { html, dateTime: value => new Date(value).toISOString(), chat: thread => './chat?thread=' + encodeURIComponent(thread) };
const entry = fields => ({ id: 'entry', text: '经验', kind: 'lesson', status: 'active', scope: 'bot', trust: 'reported', ...fields });

test('memory view keeps reported knowledge distinct from user corrections and actual work counts', () => {
  const view = memoryView({
    entries: [entry({}), entry({ id: 'corrected', text: '更正', trust: 'user', correctedByUser: true }),
      entry({ id: 'old', text: '旧说法', status: 'superseded' }), entry({ id: 'deleted', text: '不应显示', status: 'deleted' })],
    episodes: [{ prompt: '工作内容', status: 'completed', summaryStatus: 'empty', result: '助手声称完成' }],
    stats: { active: 2, episodes: 5, pending: 1 }, notice: '历史读取失败，请稍后重试。',
  }, ctx);
  assert.match(view, /模型总结 · 待验证/);
  assert.match(view, /用户修正/);
  assert.match(view, /历史读取失败，请稍后重试。/);
  assert.match(view, /<strong>2<\/strong><span>有效记忆/);
  assert.match(view, /<strong>5<\/strong><span>记录工作/);
  assert.match(view, /尚未形成有效总结/);
  assert.match(view, /会话已结束/);
  assert.match(view, /本轮无新增记忆/);
  assert.match(view, /已替代的记忆（1）/);
  assert.doesNotMatch(view, /不应显示|已掌握|已验证/);
});

test('memory view escapes imported content and treats missing project binding honestly', () => {
  const dangerous = '<img src=x onerror=alert(1)>';
  const view = memoryView({ entries: [entry({ id: '"><svg onload=x>', key: dangerous, text: dangerous,
    scope: 'project', cwd: '', projectId: null, updatedAt: 'bad timestamp', source: { threadId: '"><script>' } })],
    episodes: [{ prompt: dangerous, result: dangerous, status: 'failed', source: { threadId: dangerous } }], stats: {},
  }, ctx);
  assert.doesNotMatch(view, /<img|<svg|<script/);
  assert.match(view, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(view, /项目待绑定/);
  assert.match(view, /thread=%22%3E%3Cscript%3E/);
});

test('memory import mapping uses only an explicit target and preserves bot-wide scope', () => {
  const bundle = { entries: [
    { scope: 'bot', projectId: 'ignore', cwd: '/ignore' },
    { scope: 'project', projectId: 'old-project', cwd: '/old' },
    { scope: 'project', projectId: null, cwd: '', originScope: { projectId: 'previous', cwd: '/previous' } },
  ], episodes: [{ projectId: 'work', cwd: '/work' }] };
  const before = structuredClone(bundle);
  assert.equal(memoryImportMapping(bundle), undefined);
  const result = memoryImportMapping(bundle, { projectId: 'new-project', cwd: '/new' });
  assert.deepEqual(Object.keys(result.projectMap), ['old-project', 'previous', 'work']);
  assert.deepEqual(Object.keys(result.cwdMap), ['/old', '/previous', '/work']);
  assert.deepEqual(result.projectMap.previous, { projectId: 'new-project', cwd: '/new' });
  assert.deepEqual(bundle, before);
});

test('malformed imported entries cannot throw before server validation', () => {
  const mapping = memoryImportMapping({ entries: [null, 'bad', []], episodes: [false] }, { projectId: 'target', cwd: '/new' });
  assert.deepEqual(Object.keys(mapping.projectMap), []);
  assert.deepEqual(Object.keys(mapping.cwdMap), []);
});
