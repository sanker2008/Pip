import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Access } from '../lib/access.mjs';
import { importLink } from '../scripts/import-link.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const save = (path, obj) => writeFile(path, JSON.stringify(obj));
const load = async path => JSON.parse(await readFile(path, 'utf8'));

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pip-link-import-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const from = join(dir, 'Codex Link');
  const runtime = join(from, '.runtime');
  const to = join(dir, 'Pip', 'runtime');
  await mkdir(join(runtime, 'images'), { recursive: true });
  const origin = 'https://relay.example.test';
  await save(join(from, 'distribution.json'), { relayOrigin: origin });
  const access = new Access(join(runtime, 'pairing-8765.json'));
  access.start('12345678');
  const cookie = access.pair('12345678').cookie.split(';')[0];
  const device = { enabled: true, secret: randomBytes(32).toString('hex'), phones: [
    { key: randomBytes(32).toString('hex'), id: '1234567890abcdef', added: Date.now(), expires: Date.now() + 60000 },
  ] };
  const identity = 'device-' + digest(origin).slice(0, 16) + '-8765.json';
  await save(join(runtime, identity), device);
  await save(join(runtime, 'remote-8765.json'), { configFile: join(dir, 'old-ssh-settings.json') });
  await save(join(runtime, 'settings.json'), { computerName: 'Studio PC' });
  await save(join(runtime, 'pairing-8766.json'), { pin: '87658765', sessions: [] });
  await save(join(runtime, 'service-8765.json'), { token: 'old-control' });
  await save(join(runtime, 'manager-8765.json'), { url: 'old-manager' });
  await save(join(runtime, 'workbench-8765.json'), { version: 1 });
  const file = Buffer.from('fixture bytes');
  const filename = digest(file) + '.png';
  await writeFile(join(runtime, 'images', filename), file);
  return { from, runtime, to, cookie, device, identity, origin, filename };
}

test('a migrated Codex Link cookie authenticates in Pip and the relay identity keeps the original device grants', async t => {
  const { from, runtime, to, cookie, device, identity, origin, filename } = await fixture(t);
  assert.equal((await importLink({ from, to })).copied, 5);
  const access = new Access(join(to, 'pairing-8765.json'));
  assert.equal(access.load(), true);
  assert.ok(access.authenticate({ headers: { cookie } }));
  assert.deepEqual(await load(join(to, identity)), device);
  assert.deepEqual(await load(join(to, 'settings.json')), { computerName: 'Studio PC', relayOrigin: origin });
  assert.deepEqual(await load(join(to, 'remote-8765.json')), await load(join(runtime, 'remote-8765.json')));
  assert.deepEqual(await readFile(join(to, 'images', filename)), await readFile(join(runtime, 'images', filename)));
  assert.deepEqual((await readdir(to)).sort(), [identity, 'images', 'pairing-8765.json', 'remote-8765.json', 'settings.json'].sort());
  assert.deepEqual(await load(join(runtime, 'settings.json')), { computerName: 'Studio PC' });
  if (process.platform !== 'win32') assert.equal((await stat(join(to, identity))).mode & 0o777, 0o600);
  assert.deepEqual(await importLink({ from: runtime, to }), { copied: 0, unchanged: 5, conflicts: 0, conflictKinds: [] });
});

test('previously initialized Pip state survives migration, concurrent retries, and conflicting old credentials', async t => {
  const { from, to, identity } = await fixture(t);
  await mkdir(to, { recursive: true });
  const pin = '00001111';
  const mine = new Access(join(to, 'pairing-8765.json'));
  mine.start(pin);
  const cookie = mine.pair(pin).cookie.split(';')[0];
  const pipSettings = { computerName: 'New machine' };
  const pipIdentity = { enabled: false, secret: null, phones: [] };
  const botState = { version: 1, bots: [{ id: 'existing' }] };
  await save(join(to, 'settings.json'), pipSettings);
  await save(join(to, identity), pipIdentity);
  await save(join(to, 'workbench-8765.json'), botState);
  const [first, again] = await Promise.all([importLink({ from, to }), importLink({ from, to })]);
  assert.equal(first.conflicts, 3);
  assert.equal(again.conflicts, 3);
  assert.equal(first.copied + again.copied, 2);
  assert.equal(mine.load(), true);
  assert.ok(mine.authenticate({ headers: { cookie } }));
  assert.deepEqual(await load(join(to, identity)), pipIdentity);
  assert.deepEqual(await load(join(to, 'settings.json')), pipSettings);
  assert.deepEqual(await load(join(to, 'workbench-8765.json')), botState);
  assert.equal((await readdir(to)).some(name => name.startsWith('.pip-import-')), false);
});

test('a specific port is selected and an explicit disabled old relay takes precedence over distribution defaults', async t => {
  const { from, runtime, to } = await fixture(t);
  await save(join(runtime, 'settings.json'), { relayDisabled: true });
  await importLink({ from, to, port: 8766 });
  assert.deepEqual(await load(join(to, 'settings.json')), { relayDisabled: true });
  assert.equal((await load(join(to, 'pairing-8766.json'))).pin, '87658765');
  assert.equal((await readdir(to)).some(name => name.includes('8765')), false);
  await assert.rejects(importLink({ from, to: runtime }), /不同/);
});
