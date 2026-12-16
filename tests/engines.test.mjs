import assert from 'node:assert/strict';
import test from 'node:test';
import { Engines, threadEngine } from '../lib/engines.mjs';

test('engine selection defaults only for omitted values and never falls back from unavailable engines', () => {
  const conversations = {};
  const engines = new Engines({ conversations });
  assert.equal(engines.runner(), conversations);
  assert.equal(engines.runner(threadEngine('thread')), conversations);
  assert.throws(() => engines.runner(threadEngine('agy-thread')), { status: 503 });
  for (const unknown of ['unknown', '', null]) assert.throws(() => engines.runner(unknown), { status: 400 });
});

test('shared list and project contracts preserve engine-specific parameters', () => {
  const args = (...values) => values;
  const engines = new Engines({
    conversations: { list: args, listPage: args, projects: () => ['local'], createProject: args },
    antigravity: { list: args, listPage: args },
    agyProjects: { list: () => ['agy'], create: args },
  });
  const page = { limit: 50, cursor: 'next' };
  assert.deepEqual(engines.list('codex', { ...page, paged: true, archived: true }), [true, page]);
  assert.deepEqual(engines.list('codex', { archived: true, limit: 50 }), [true, 20]);
  assert.deepEqual(engines.list('antigravity', { ...page, paged: true }), [page]);
  assert.deepEqual(engines.list('antigravity', page), [50]);
  assert.throws(() => engines.list('antigravity', { archived: true }), { status: 405 });
  assert.deepEqual(engines.projects('codex'), ['local']);
  assert.deepEqual(engines.projects('antigravity'), ['agy']);
  const project = { name: 'Pip', roots: ['/pip'] };
  assert.throws(() => engines.createProject('codex', project), { status: 400 });
  assert.deepEqual(engines.createProject('codex', { ...project, idempotencyKey: ' one ' }), ['Pip', ['/pip'], 'one']);
  assert.deepEqual(engines.createProject('antigravity', project), [project]);
});
