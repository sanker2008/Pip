import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { AgyProjects } from '../lib/agy-projects.mjs';

test('Pip stores Antigravity projects separately, preserves the first root, and deduplicates simultaneous creation', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pip-agy-projects-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const assets = join(root, 'assets'), file = join(root, 'data', 'agy-projects.json');
  await mkdir(assets);

  const projects = new AgyProjects(file);
  assert.deepEqual(projects.list(), []);
  const [first, repeated] = await Promise.all([
    projects.create({ name: '  短片  ', roots: [assets + sep, root, assets] }),
    projects.create({ name: '短片', roots: [assets, root] }),
  ]);
  assert.match(first.id, /^agy-[\da-f-]{36}$/);
  assert.deepEqual(first, repeated);
  assert.deepEqual(first.roots, [assets, root]);
  assert.equal(first.name, '短片');
  assert.equal(first.root, assets);
  assert.deepEqual(new AgyProjects(file).get(first.id), first);
  assert.equal(projects.get('codex-project'), null);
  const reverse = await projects.create({ name: '短片', roots: [root, assets] });
  assert.notEqual(reverse.id, first.id);
  assert.equal(reverse.root, root);
});

test('Antigravity project creation requires a name and existing absolute directories', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pip-agy-projects-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const existingFile = join(root, 'file.md');
  await writeFile(existingFile, 'file');
  const store = new AgyProjects(join(root, 'projects.json'));
  await assert.rejects(store.create({ name: ' ', roots: [root] }), { status: 400 });
  for (const roots of [[], ['relative'], [existingFile], [join(root, 'missing')]]) {
    await assert.rejects(store.create({ name: '短片', roots }), { status: 400 });
  }
  assert.deepEqual(store.list(), []);
});
