import assert from 'node:assert/strict';
import test from 'node:test';
import { checkActivity, computerDirectory } from '../web/computers.js';

test('manual activity checks cap concurrency, skip removed rows and never fetch full workspaces', async t => {
  const rows = Array.from({ length: 7 }, (_, i) => [
    { href: `/link/${String(i).repeat(32)}/` }, { isConnected: i !== 6 },
  ]);
  let pending = 0, peak = 0;
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    urls.push(url);
    peak = Math.max(peak, ++pending);
    await new Promise(resolve => setImmediate(resolve));
    pending--;
    const index = rows.findIndex(([entry]) => url === entry.href + 'api/workbench/activity');
    if (index === 2) throw new Error('timeout');
    const status = [200, 401, 503, 404, 200, 200][index];
    return { ok: status === 200, status, json: async () => ({
      running: index === 0 ? 2 : 0, queued: index === 0 ? 3 : 0, waiting: index === 5 ? -1 : 0,
    }) };
  });
  await checkActivity(rows);
  assert.equal(peak, 3);
  assert.deepEqual(urls, rows.slice(0, 6).map(([entry]) => entry.href + 'api/workbench/activity'));
  assert.deepEqual(rows.map(([, status]) => status.textContent), [
    '执行中 2 · 排队中 3', '需要重新配对', '电脑暂不可用', '请更新电脑端 Pip', '暂无进行中的任务', '电脑暂不可用', undefined,
  ]);
});

function storage() {
  const data = new Map();
  return {
    get length() { return data.size; },
    key: index => [...data.keys()][index],
    getItem: key => data.get(key) ?? null,
    setItem: (key, value) => data.set(key, value),
    removeItem: key => data.delete(key),
  };
}

test('only remote workbench roots create shortcuts; stored text cannot change the destination', () => {
  const local = storage();
  const id = 'a'.repeat(32);
  for (const path of ['/', '/link/short/', `/link/${id}/pair`, `/link/${id}/chat`]) {
    assert.equal(computerDirectory(local, path), null);
  }
  local.setItem('pip.language', 'en');
  local.setItem('pip.computer.//example.com', 'untrusted');
  const dir = computerDirectory(local, `/link/${id}/`);
  assert.deepEqual(dir.list(), []);
  dir.remember();
  dir.rename(' https://example.com/ ');
  assert.deepEqual(dir.list(), [{ id, name: 'https://example.com/', current: true, href: `/link/${id}/` }]);
});

test('two computers retain independent names, removal survives stale heartbeats and reconnect restores only its own entry', () => {
  const local = storage();
  const a = computerDirectory(local, `/link/${'a'.repeat(32)}/`);
  const b = computerDirectory(local, `/link/${'b'.repeat(32)}/`);
  a.remember();
  a.rename('Studio');
  b.remember();
  b.rename('Office');
  assert.deepEqual(a.list().map(item => item.name), ['Studio', 'Office']);
  assert.deepEqual(b.list().map(item => item.name), ['Office', 'Studio']);
  a.forget(b.id);
  b.rename('Old tab');
  assert.deepEqual(a.list().map(item => item.id), [a.id]);
  b.remember();
  b.rename('Office');
  a.forget(a.id);
  assert.deepEqual(b.list().map(item => item.id), [b.id]);
});
