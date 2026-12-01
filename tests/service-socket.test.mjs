import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { clearAbandonedSocket } from '../lib/service-control.mjs';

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
