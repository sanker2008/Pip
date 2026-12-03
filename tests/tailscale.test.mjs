import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TailListener, isTailAddress, tailAddress } from '../lib/tailscale.mjs';

test('only overlay peers and an identified Tailscale adapter qualify', async () => {
  for (const ip of ['100.64.0.1', '100.127.255.254']) assert.equal(isTailAddress(ip), true);
  for (const ip of ['100.63.255.255', '100.128.0.0', '192.168.1.1', '127.0.0.1', undefined]) {
    assert.equal(isTailAddress(ip), false);
  }
  const ethernet = [{ internal: false, address: '100.64.1.2' }];
  assert.equal(await tailAddress({ Ethernet: ethernet }), null);
  assert.equal(await tailAddress({ tailscale0: ethernet }), '100.64.1.2');
});

test('enabled preference survives restarts and an offline adapter becomes usable again', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-overlay-'));
  let address = null;
  const make = () => new TailListener(join(dir, 'setting.json'), 0,
    (_req, res) => res.end('paired gateway'), () => address);
  let listener = make();
  t.after(async () => { await listener.close(); await rm(dir, { recursive: true, force: true }); });
  assert.equal(listener.status().enabled, false);
  const waiting = await listener.refresh(true);
  assert.equal(waiting.enabled, true);
  assert.equal(waiting.url, '');
  assert.ok(waiting.message);
  await listener.close();
  listener = make();
  address = '127.0.0.1';
  const ready = await listener.refresh();
  assert.equal(await (await fetch(ready.url)).text(), 'paired gateway');
  address = null;
  assert.equal((await listener.refresh()).url, '');
  assert.equal((await listener.refresh(false)).enabled, false);
  assert.equal(make().status().enabled, false);
});
