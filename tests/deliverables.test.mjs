import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deliverables, openDeliverable } from '../lib/deliverables.mjs';

test('a recorded result exposes only linked assets inside project roots, including another project directory', async t => {
  const base = await mkdtemp(join(tmpdir(), 'pip-files-'));
  t.after(() => rm(base, { recursive: true, force: true }));
  const cwd = join(base, 'script'), art = join(base, 'art');
  await Promise.all([mkdir(cwd), mkdir(art)]);
  const script = join(cwd, '第一场 剧本.md'), asset = join(art, 'asset.jpg'), outside = join(base, 'elsewhere.md');
  await Promise.all([writeFile(script, '第 1 集'), writeFile(asset, 'asset'), writeFile(outside, 'outside')]);
  const links = ['[剧本](<第一场 剧本.md>)', '[重复](<第一场 剧本.md>)', '![图片](../art/asset.jpg)',
    '[外部](../elsewhere.md)', '[网页](https://example.org/notes.md)'];
  if (process.platform !== 'win32') {
    await symlink(outside, join(cwd, 'moved.md'));
    links.push('[重定向](moved.md)');
  }
  const files = await deliverables(links.join('\n'), cwd, [cwd, art]);
  assert.deepEqual(files.map(x => x.name), ['第一场 剧本.md', 'asset.jpg']);
  const handle = await openDeliverable(files[0]);
  try { assert.equal(await handle.readFile('utf8'), '第 1 集'); } finally { await handle.close(); }
  await writeFile(script, '第 2 集已经更新');
  await assert.rejects(() => openDeliverable(files[0]));
});
