import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { test } from 'node:test';
import { activityRuns, avatarPath, botActivity, createMonsterWorkbench, workbenchSummary } from '../web/monster-workbench.js';
import { avatarPresets } from '../web/avatar-presets.js';

const run = (id, status, extra = {}) => ({
  id, botId: 'writer', status, createdAt: '2026-12-03T01:00:00.000Z', ...extra,
});

test('workbench activity puts permission requests before running and queued work without mutating the snapshot', () => {
  const rows = [
    run('finished', 'completed', { createdAt: '2026-12-03T05:00:00.000Z', waitingForPermission: true }),
    run('queued', 'queued', { createdAt: '2026-12-03T04:00:00.000Z' }),
    run('running-old', 'running'),
    run('permission', 'running', { waitingForPermission: true }),
    run('running-new', 'running', { createdAt: '2026-12-03T03:00:00.000Z' }),
  ];
  const before = structuredClone(rows);

  assert.deepEqual(activityRuns(rows).map(item => item.id), [
    'permission', 'running-new', 'running-old', 'queued', 'finished',
  ]);
  assert.deepEqual(rows, before);
  assert.deepEqual(botActivity('writer', rows), {
    kind: 'waiting', label: '等待授权', run: rows[3],
  });
});

test('a companion reports its own running or queued work and ignores completed work and other companions', () => {
  const queued = run('queue', 'queued');
  const running = run('work', 'running');
  const closed = [
    run('done', 'completed', { waitingForPermission: true }),
    run('error', 'failed'),
    run('stopped', 'interrupted'),
    run('other-permission', 'running', { botId: 'artist', waitingForPermission: true }),
  ];

  assert.deepEqual(botActivity('writer', [...closed, queued, running]), {
    kind: 'running', label: '工作中', run: running,
  });
  assert.deepEqual(botActivity('writer', [...closed, queued]), {
    kind: 'queued', label: '排队中', run: queued,
  });
  assert.deepEqual(botActivity('writer', closed), { kind: 'idle', label: '待命', run: null });
  assert.deepEqual(botActivity('missing', closed), { kind: 'idle', label: '待命', run: null });
});

test('workbench summary counts live work and deduplicates shared project bindings', () => {
  const summary = workbenchSummary({
    bots: [{ id: 'writer' }, { id: 'artist' }],
    runs: [
      run('first', 'running'),
      run('second', 'queued'),
      run('approval', 'running', { waitingForPermission: true }),
      run('finished', 'completed', { waitingForPermission: true }),
      run('failed', 'failed'),
    ],
    bindings: [
      { botId: 'writer', projectId: 'story', cwd: '/story/scripts' },
      { botId: 'artist', projectId: 'story', cwd: '/story/art' },
      { botId: 'writer', projectId: 'website', cwd: '/website' },
      { botId: 'writer', cwd: '/scratch' },
      { botId: 'artist', cwd: '/scratch' },
      { botId: 'artist', projectId: null, cwd: '' },
    ],
  });

  assert.deepEqual(summary, { companions: 2, active: 3, waiting: 1, projects: 3 });
});

test('an empty workbench has zero counts and no active companion', () => {
  assert.deepEqual(workbenchSummary({ bots: [], runs: [], bindings: [] }), {
    companions: 0, active: 0, waiting: 0, projects: 0,
  });
  assert.deepEqual(activityRuns([]), []);
  assert.deepEqual(botActivity('writer', []), { kind: 'idle', label: '待命', run: null });
});

test('fallback avatars stay stable through renaming and always point to a shipped preset', async () => {
  const original = { id: 'a-stable-companion-id', name: '编剧' };
  assert.equal(avatarPath(original), avatarPath({ ...original }));
  assert.equal(avatarPath(original), avatarPath({ ...original, name: '分镜伙伴' }));
  assert.equal(avatarPath({ name: '奶团蝠' }), avatarPath({ name: '奶团蝠' }));
  assert.equal(avatarPath(), avatarPath({}));

  const shipped = new Set(avatarPresets.map(preset => './' + preset.path));
  const paths = [undefined, {}, original, { name: '奶团蝠' }, { id: '🦇 小怪兽' }, { id: '../invalid-path' }]
    .map(bot => avatarPath(bot));
  for (const path of paths) {
    assert.ok(shipped.has(path), 'fallback must use a configured preset: ' + path);
    assert.match(path, /^\.\/avatars\/monster-\d{2}\.png$/);
    await access(new URL('../web/' + path, import.meta.url));
  }
});

test('appearance choices remain complete and in the same order when multiple Bots reuse a preset', () => {
  const state = { data: { bots: [], runs: [], bindings: [] } };
  const workbench = createMonsterWorkbench({ state, html: String });
  const choices = () => [...workbench.market().matchAll(/data-id="([^"]+)"/g)].map(match => match[1]);
  const original = choices();
  assert.deepEqual([...original].sort(), avatarPresets.map(preset => preset.path).sort());

  const preset = original[0];
  for (const id of ['writer', 'artist']) {
    state.data.bots.push({ id, name: id, avatarPreset: preset });
    assert.deepEqual(choices(), original);
    assert.ok(choices().includes(preset));
  }
  state.data = { ...state.data, runs: [run('working', 'running')] };
  assert.deepEqual(choices(), original);
});
