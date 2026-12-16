import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearAbandonedSocket } from '../lib/service-control.mjs';

test('a second backend that cannot bind leaves the active gateway state untouched', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-owner-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { ...process.env, PIP_RUNTIME_DIR: dir };
  const execute = promisify(execFile);
  const { stdout } = await execute(process.execPath, ['--input-type=module', '-e',
    "import { serviceSocket } from './lib/service-control.mjs'; console.log(serviceSocket(8765))"], { env });
  const owner = createServer(socket => socket.end());
  owner.listen(stdout.trim());
  await once(owner, 'listening');
  t.after(() => owner.close());
  const file = join(dir, 'web-8765.json');
  const snapshot = JSON.stringify({ ready: true, pid: process.pid });
  await writeFile(file, snapshot);
  await assert.rejects(execute(process.execPath, ['server.mjs', '--port', '8765', '--workspace', dir,
    '--codex', join(dir, 'offline-codex')], { env, timeout: 10000 }), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /EADDRINUSE|EACCES/);
    return true;
  });
  assert.equal(await readFile(file, 'utf8'), snapshot);
});

test('only abandoned Unix socket entries are removed before a backend restart', {skip:process.platform==='win32'}, async t => {
  const dir = await mkdtemp(join(tmpdir(),'pip-socket-'));
  t.after(() => rm(dir, { recursive:true, force:true }));
  const socket = join(dir,'service.sock');
  const child = spawn(process.execPath, ['-e', "require('node:net').createServer().listen(process.argv[1],()=>console.log('ready'))",socket]);
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await once(child.stdout,'data');
  await clearAbandonedSocket(socket);
  assert.ok((await stat(socket)).isSocket());
  const done = once(child,'exit'); child.kill('SIGKILL'); await done;
  await clearAbandonedSocket(socket);
  await assert.rejects(stat(socket), {code:'ENOENT'});
});
