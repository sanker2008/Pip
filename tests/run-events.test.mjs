import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { RunEvents } from '../lib/run-events.mjs';

function setup(t) {
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'] });
  const source = Object.assign(new EventEmitter(), {
    value: { key: 'turn', messages: [{ id: 'a', text: 'A' }] },
    run() { return this.value; },
    follow: t.mock.fn(async () => {}),
    release: t.mock.fn(async () => {}),
  });
  const events = new RunEvents([source]);
  t.after(() => events.close());
  function open(options = {}) {
    const res = Object.assign(new EventEmitter(), {
      frames: [],
      writeHead(status) { assert.equal(status, 200); },
      write(data) {
        if (data.startsWith('retry:')) return;
        const [name, body] = data.split('\n');
        this.frames.push([name.slice(7), JSON.parse(body.slice(6))]);
      },
      end() { this.ended = true; },
    });
    events.subscribe('thread', source, res, { expiry: Infinity, incremental: true, ...options });
    return res;
  }
  function update(messages) {
    source.value = { key: 'turn', messages };
    source.emit('changed', 'thread');
    t.mock.timers.tick(100);
  }
  return { source, events, open, update };
}

test('slow clients catch up from the last delivered snapshot; reorder and removal reset the list', t => {
  const { open, update, source } = setup(t);
  const res = open();
  res.writableNeedDrain = true;
  update([{ id: 'a', text: 'AB' }]);
  const a = { id: 'a', text: 'ABC' }, b = { id: 'b', text: 'B' };
  update([a, b]);
  assert.equal(res.frames.length, 1);
  res.writableNeedDrain = false;
  res.emit('drain');
  assert.deepEqual(res.frames[1], ['run-patch', { key: 'turn', fields: {}, updates: [{ id: 'a', append: 'BC' }, b] }]);
  update([b, a]);
  assert.deepEqual(res.frames[2], ['run', source.value]);
  update([b]);
  assert.deepEqual(res.frames[3], ['run', source.value]);
});

test('same thread shares follow but keeps desktop permissions private and releases once', t => {
  const { open, source, events } = setup(t);
  source.value.permission = { id: 'p', options: ['allow'] };
  const desktop = open({ desktop: true });
  const remote = open();
  assert.deepEqual(desktop.frames[0][1].permission.options, ['allow']);
  assert.deepEqual(remote.frames[0][1].permission.options, []);
  assert.equal(source.follow.mock.callCount(), 1);
  t.mock.timers.tick(2000);
  assert.equal(source.follow.mock.callCount(), 2);
  desktop.emit('close');
  assert.equal(source.release.mock.callCount(), 0);
  source.emit('changed', 'thread');
  events.close();
  remote.emit('close');
  t.mock.timers.tick(15000);
  assert.equal(remote.ended, true);
  assert.equal(remote.frames.length, 1);
  assert.equal(source.release.mock.callCount(), 1);
  assert.equal(source.listenerCount('changed'), 0);
});

test('expiry detaches a blocked client before drain can deliver more data', t => {
  const { open, source, update } = setup(t);
  const res = open({ expiry: 100 });
  res.writableNeedDrain = true;
  update([]);
  assert.equal(res.ended, true);
  assert.equal(res.listenerCount('drain'), 0);
  assert.equal(source.release.mock.callCount(), 1);
});
