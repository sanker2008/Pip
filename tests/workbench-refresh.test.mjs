import assert from 'node:assert/strict';
import { test } from 'node:test';

test('workbench polling resumes after a superseded request and after a response body times out', async t => {
  const elements = new Map(), events = new Map(), intervals = new Map(), timeouts = new Set();
  const workbench = [];
  const snapshot = { bots: [], bindings: [], tasks: [], runs: [] };
  const flush = () => new Promise(resolve => setImmediate(resolve));
  const on = (event, handler) => events.set(event, handler);
  const element = id => {
    if (!elements.has(id)) elements.set(id, {
      addEventListener() {}, replaceChildren() {}, querySelector: () => ({}), contains: () => false,
      dataset: {}, classList: { toggle() {} },
    });
    return elements.get(id);
  };
  Object.assign(globalThis, {
    location: { pathname: '/', hash: '' },
    document: { hidden: false, getElementById: element, addEventListener: on, querySelectorAll: () => [] },
    window: { addEventListener: on },
  });
  t.after(() => {
    delete globalThis.location;
    delete globalThis.document;
    delete globalThis.window;
  });
  t.mock.method(globalThis, 'setInterval', (callback, ms) => intervals.set(ms, callback));
  t.mock.method(globalThis, 'setTimeout', (callback, ms) => {
    const timer = { callback, ms };
    timeouts.add(timer);
    return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timeouts.delete(timer));
  t.mock.method(globalThis, 'fetch', async (url, { signal }) => {
    if (url !== './api/workbench') return Response.json({ projects: [] });
    const { promise, resolve } = Promise.withResolvers();
    workbench.push({ signal, resolve });
    return promise;
  });

  await import('../web/pip.js');
  workbench[0].resolve(Response.json(snapshot));
  await flush();
  const poll = intervals.get(4500);
  poll();
  poll();
  assert.equal(workbench.length, 2);
  const superseded = workbench[1];
  const resumed = events.get('online')();
  assert.equal(superseded.signal.aborted, true);
  workbench[2].resolve(Response.json(snapshot));
  await resumed;
  poll();
  assert.equal(workbench.length, 4);

  // Even if the stale request reaches the server, its response cannot unpair the page.
  superseded.resolve(Response.json({}, { status: 401 }));
  await flush();
  assert.equal(element('shell').hidden, false);

  const hanging = workbench[3];
  hanging.resolve({ ok: true, status: 200, json: () => new Promise((resolve, reject) => {
    hanging.signal.addEventListener('abort', () => reject(hanging.signal.reason), { once: true });
  }) });
  await flush();
  const timer = [...timeouts].find(timer => timer.ms === 15_000);
  timer.callback();
  await flush();
  assert.equal(element('offline').hidden, false);
  poll();
  assert.equal(workbench.length, 5);
  workbench[4].resolve(Response.json(snapshot));
  await flush();
  assert.equal(element('offline').hidden, true);
  assert.equal(timeouts.size, 0);
});
