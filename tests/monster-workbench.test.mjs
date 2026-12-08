import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { test } from 'node:test';
import { activityRuns, avatarPath, botActivity, computeMarketLayout, createMonsterWorkbench, pickMarketHoppers, workbenchSummary } from '../web/monster-workbench.js';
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

test('market NPCs use CSP-safe data placement in depth order and apply CSS variables via placeMarket', () => {
  const workbench = createMonsterWorkbench({ state: { data: { bots: [], runs: [], bindings: [] } }, html: String });
  const markup = workbench.market();
  assert.equal(/\sstyle="/i.test(markup), false);

  const entries = [...markup.matchAll(/data-x="([^"]+)"\s+data-y="([^"]+)"\s+data-scale="([^"]+)"\s+data-z="([^"]+)"/g)]
    .map(([, x, y, scale, z]) => ({ x: Number(x), y: Number(y), scale: Number(scale), z: Number(z) }));
  assert.equal(entries.length, avatarPresets.length);

  let previousY = -Infinity;
  for (const entry of entries) {
    assert.ok(Number.isFinite(entry.x) && entry.x >= 2 && entry.x <= 98);
    assert.ok(Number.isFinite(entry.y) && entry.y >= 6 && entry.y <= 94);
    assert.ok(Number.isFinite(entry.scale) && entry.scale >= 0.88 && entry.scale <= 1.04);
    assert.ok(Number.isInteger(entry.z) && entry.z >= 1);
    assert.ok(entry.y >= previousY, 'monsters must be ordered back-to-front by data-y');
    previousY = entry.y;
  }

  const nodes = entries.map(entry => {
    const props = new Map();
    return {
      dataset: { x: String(entry.x), y: String(entry.y), scale: String(entry.scale), z: String(entry.z) },
      style: { setProperty: (key, value) => props.set(key, value) },
      props,
    };
  });
  workbench.placeMarket({ querySelectorAll: selector => selector === '.market-monster' ? nodes : [] });
  for (let i = 0; i < nodes.length; i++) {
    assert.equal(nodes[i].props.get('--mx'), entries[i].x + '%');
    assert.equal(nodes[i].props.get('--my'), entries[i].y + '%');
    assert.equal(nodes[i].props.get('--ms'), String(entries[i].scale));
    assert.equal(nodes[i].props.get('--mz'), String(entries[i].z));
  }
});

test('computeMarketLayout avoids overlap when space allows and adapts columns when space is tight', () => {
  const jitters = Array.from({ length: 96 }, (_, i) => ({
    jx: ((i * 37) % 19) / 9 - 1,
    jy: ((i * 53) % 17) / 8 - 1,
  }));

  const roomy = computeMarketLayout(96, 1280, 520, jitters);
  assert.equal(roomy.length, 96);
  assert.ok(roomy[0].cellW >= 66 && roomy[0].cellH >= 74);
  for (let i = 0; i < roomy.length; i++) {
    for (let j = i + 1; j < roomy.length; j++) {
      const overlapX = Math.abs(roomy[i].xPx - roomy[j].xPx) < 66;
      const overlapY = Math.abs(roomy[i].yPx - roomy[j].yPx) < 74;
      assert.equal(overlapX && overlapY, false, `unexpected overlap between items ${i} and ${j}`);
    }
  }

  const tight = computeMarketLayout(96, 900, 180, jitters);
  assert.equal(tight.length, 96);
  assert.ok(tight[0].cols > roomy[0].cols, 'tight height should spread across more columns');
  for (const item of tight) {
    assert.ok(item.x >= 0 && item.x <= 100);
    assert.ok(item.y >= 0 && item.y <= 100);
  }
});

test('overview, sidebar, and empty workbench hide zero-state and placeholder copy', () => {
  const state = { data: { bots: [], runs: [], bindings: [] } };
  const workbench = createMonsterWorkbench({
    state,
    html: String,
    icon: name => `<svg data-icon="${name}"></svg>`,
    action: (label, name, id, cls) => `<button data-action="${name}" data-id="${id}" class="${cls || ''}">${label}</button>`,
    botAvatar: () => '<i>avatar</i>',
    botName: id => id,
    dateTime: value => value,
    statuses: { running: '执行中', queued: '排队中', completed: '已完成' },
  });

  assert.equal(workbench.overview(), '');
  assert.equal(workbench.empty().includes('暂无'), false);
  assert.match(workbench.empty(), /data-action="bot-new"/);

  const emptySidebar = workbench.sidebar();
  assert.equal(emptySidebar.includes('暂无'), false);
  assert.equal(emptySidebar.includes('cave-job-board'), false);
  assert.equal(emptySidebar.includes('cave-delivery'), false);
  assert.match(emptySidebar, /href="#runs"/);
  assert.match(emptySidebar, /href="\.\/chat"/);

  state.data = {
    bots: [{ id: 'writer', name: '编剧' }],
    runs: [
      run('active-1', 'running', { title: '写大纲' }),
      run('done-1', 'completed', { title: '完成初稿' }),
    ],
    bindings: [{ botId: 'writer', projectId: 'p1' }],
  };

  const nonEmptyOverview = workbench.overview();
  assert.match(nonEmptyOverview, /<strong>1<\/strong>伙伴/);
  assert.match(nonEmptyOverview, /<strong>1<\/strong>进行中/);
  assert.match(nonEmptyOverview, /<strong>1<\/strong>项目/);

  const populatedSidebar = workbench.sidebar();
  assert.match(populatedSidebar, /cave-job-board/);
  assert.match(populatedSidebar, /cave-delivery/);
  assert.match(populatedSidebar, /写大纲/);
  assert.match(populatedSidebar, /完成初稿/);
});

test('pickMarketHoppers and hopMarket pick distinct NPCs with speech bubbles and clean up after animation', t => {
  const excluded = new Set([0, 1, 2]);
  const firstPick = pickMarketHoppers(6, 3, excluded, () => 0);
  assert.equal(firstPick.length, 3);
  assert.equal(new Set(firstPick).size, 3);
  for (const idx of firstPick) assert.equal(excluded.has(idx), false);

  const fallbackPick = pickMarketHoppers(4, 3, new Set([0, 1, 2]), () => 0.4);
  assert.equal(fallbackPick.length, 3);
  assert.equal(new Set(fallbackPick).size, 3);

  const workbench = createMonsterWorkbench({ state: { data: { bots: [], runs: [], bindings: [] } }, html: String });
  const markup = workbench.market();
  assert.equal(/\sstyle="/i.test(markup), false);
  const bubbleCount = (markup.match(/<b class="npc-say" aria-hidden="true">选我！<\/b>/g) || []).length;
  assert.equal(bubbleCount, avatarPresets.length);

  const nodes = Array.from({ length: 12 }, () => {
    const classes = new Set();
    const listeners = new Map();
    return {
      classes,
      listeners,
      classList: {
        add: (...names) => names.forEach(name => classes.add(name)),
        remove: (...names) => names.forEach(name => classes.delete(name)),
      },
      addEventListener: (type, fn) => listeners.set(type, fn),
      removeEventListener: (type, fn) => {
        if (listeners.get(type) === fn) listeners.delete(type);
      },
    };
  });
  const root = { querySelectorAll: selector => selector === '.market-monster' ? nodes : [] };

  t.mock.method(Math, 'random', () => 0.5);
  const wave1 = workbench.hopMarket(root);
  assert.ok(wave1.length >= 2 && wave1.length <= 4);
  assert.equal(new Set(wave1).size, wave1.length);

  for (let order = 0; order < wave1.length; order++) {
    const node = nodes[wave1[order]];
    assert.ok(node.classes.has('npc-hop'));
    assert.ok(node.classes.has('npc-hop-' + order));
    const onEnd = node.listeners.get('animationend');
    assert.equal(typeof onEnd, 'function');
    onEnd({ animationName: 'npc-pick-me' });
    assert.ok(node.classes.has('npc-hop'), 'bubble should stay active until npc-say-pop finishes');
    onEnd({ animationName: 'npc-say-pop' });
    assert.equal(node.classes.has('npc-hop'), false);
    assert.equal(node.classes.has('npc-hop-' + order), false);
  }

  const wave2 = workbench.hopMarket(root);
  assert.ok(wave2.length >= 2 && wave2.length <= 4);
  for (const idx of wave2) {
    assert.equal(wave1.includes(idx), false, 'next wave should avoid repeating previous hoppers');
  }
});

test('attentionBanner, card, scene, and progressPanel surface live work without inline styles or 6-bot pagination', () => {
  const bots = Array.from({ length: 8 }, (_, index) => ({
    id: 'bot-' + (index + 1),
    name: '伙伴 ' + (index + 1),
    engine: index % 2 === 0 ? 'codex' : 'antigravity',
    instructions: '负责处理第 ' + (index + 1) + ' 类工作任务。',
  }));
  const runs = [
    run('r-wait', 'running', {
      botId: 'bot-2',
      title: '生成角色三视图',
      waitingForPermission: true,
      threadId: 'thread-wait',
      createdAt: '2026-12-08T03:00:00.000Z',
    }),
    run('r-work', 'running', {
      botId: 'bot-1',
      title: '编写第 6 集剧本',
      progress: '正在整理第三场对白',
      roomId: 'room-1',
      createdAt: '2026-12-08T02:50:00.000Z',
    }),
    run('r-fail', 'failed', {
      botId: 'bot-3',
      title: '导出音频轨',
      error: '缺少 ffmpeg 依赖',
      createdAt: '2026-12-08T02:30:00.000Z',
    }),
    run('r-done', 'completed', {
      botId: 'bot-4',
      title: '整理分镜说明',
      result: '已完成第 5 集全部镜号与景别标注',
      threadId: 'thread-done',
      createdAt: '2026-12-08T02:00:00.000Z',
    }),
  ];
  const workbench = createMonsterWorkbench({
    state: { data: { bots, runs, bindings: [] } },
    html: String,
    icon: name => `<svg data-icon="${name}"></svg>`,
    action: (label, name, id, cls) => `<button data-action="${name}" data-id="${id}" class="${cls || ''}">${label}</button>`,
    botAvatar: bot => `<span class="bot-avatar">${bot.id}</span>`,
    engineLabel: bot => (bot.engine === 'antigravity' ? 'Antigravity' : 'Codex'),
    botName: id => bots.find(b => b.id === id)?.name || id,
    dateTime: value => value.slice(11, 16),
    statuses: { queued: '排队中', running: '执行中', completed: '已完成', failed: '执行失败', interrupted: '已停止' },
  });

  const attention = workbench.attentionBanner();
  assert.equal(/\sstyle="/i.test(attention), false);
  assert.match(attention, /待我处理（2）/);
  assert.match(attention, /立即审批/);
  assert.match(attention, /生成角色三视图/);
  assert.match(attention, /导出音频轨/);

  const grid = workbench.scene(bots, '<p>empty</p>');
  assert.equal(/\sstyle="/i.test(grid), false);
  assert.equal((grid.match(/class="wb-bot-card"/g) || []).length, 8);
  assert.equal(grid.includes('cave-pager'), false);
  assert.match(grid, /data-action="bot-chat" data-id="bot-1"/);
  assert.match(grid, /正在整理第三场对白/);

  const allProgress = workbench.progressPanel('all');
  assert.equal(/\sstyle="/i.test(allProgress), false);
  assert.match(allProgress, /最新工作进度/);
  assert.match(allProgress, /编写第 6 集剧本/);
  assert.match(allProgress, /整理分镜说明/);
  assert.match(allProgress, /查看产出/);

  const completedOnly = workbench.progressPanel('completed');
  assert.match(completedOnly, /整理分镜说明/);
  assert.equal(completedOnly.includes('编写第 6 集剧本'), false);
});
