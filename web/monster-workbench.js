import { avatarPresets } from './avatar-presets.js';
import { sceneSprite } from './scene-assets.js';

const live = run => run.status === 'running' || run.status === 'queued';
const priority = run => run.waitingForPermission && live(run) ? 0 : run.status === 'running' ? 1 : run.status === 'queued' ? 2 : 3;
export const activityRuns = runs => [...runs].sort((a, b) => priority(a) - priority(b) || b.createdAt.localeCompare(a.createdAt));

export function botActivity(botId, runs) {
  const run = activityRuns(runs.filter(item => item.botId === botId && live(item)))[0];
  if (!run) return { kind: 'idle', label: '待命', run: null };
  if (run.waitingForPermission) return { kind: 'waiting', label: '等待授权', run };
  return { kind: run.status, label: run.status === 'queued' ? '排队中' : '工作中', run };
}

export function workbenchSummary({ bots, runs, bindings }) {
  return {
    companions: bots.length,
    active: runs.filter(live).length,
    waiting: runs.filter(run => live(run) && run.waitingForPermission).length,
    projects: new Set(bindings.map(binding => binding.projectId || binding.cwd).filter(Boolean)).size,
  };
}

export const restPeriod = () => Math.floor(Date.now() / 120000);

export function avatarPath(bot) {
  const seed = String(bot?.id || bot?.name || 'Pip');
  const index = Array.from(seed).reduce((hash, char) => (hash * 31 + char.codePointAt(0)) >>> 0, 0) % avatarPresets.length;
  return './' + avatarPresets[index].path;
}

export function computeMarketLayout(count, width, height, jitters = []) {
  if (!count || width <= 0 || height <= 0) return [];
  const itemW = width <= 600 ? 54 : 66;
  const itemH = width <= 600 ? 60 : 74;
  const padX = Math.min(itemW * 0.55, width * 0.08);
  const padTop = Math.min(itemH * 0.58, height * 0.16);
  const padBottom = Math.min(itemH * 0.48, height * 0.16);
  const spanX = Math.max(1, width - padX * 2);
  const spanY = Math.max(1, height - padTop - padBottom);

  let best = { cols: 1, rows: count, cellW: spanX, cellH: count > 1 ? spanY / (count - 1) : spanY, score: -Infinity };
  for (let c = 1; c <= count; c++) {
    const r = Math.ceil(count / c);
    const cellW = c > 1 ? spanX / (c - (r > 1 ? 0.5 : 1)) : spanX;
    const cellH = r > 1 ? spanY / (r - 1) : spanY;
    const score = Math.min(cellW / itemW, cellH / itemH) - (c * r - count) * 0.002;
    if (score > best.score) best = { cols: c, rows: r, cellW, cellH, score };
  }

  const { cols, rows, cellW, cellH } = best;
  const slackX = Math.max(0, cellW - itemW);
  const slackY = Math.max(0, cellH - itemH);
  const jitterX = slackX > 0 ? Math.min(slackX * 0.45, cellW * 0.22) : Math.min(5, cellW * 0.08);
  const jitterY = slackY > 0 ? Math.min(slackY * 0.45, cellH * 0.22) : Math.min(4, cellH * 0.08);

  return Array.from({ length: count }, (_, index) => {
    const row = Math.floor(index / cols);
    const col = index % cols;
    const inRow = row === rows - 1 ? count - row * cols : cols;
    let baseX;
    if (cols === 1) {
      baseX = padX + spanX * 0.5;
    } else if (inRow < cols) {
      baseX = padX + (spanX - (inRow - 1) * cellW) * 0.5 + col * cellW;
    } else {
      const stagger = rows > 1 ? (row % 2 ? 0.5 : 0) * cellW : 0;
      baseX = padX + stagger + col * cellW;
    }
    const baseY = rows === 1 ? padTop + spanY * 0.5 : padTop + row * cellH;
    const jx = jitters[index]?.jx ?? 0;
    const jy = jitters[index]?.jy ?? 0;
    const xPx = Math.min(width - padX, Math.max(padX, baseX + jx * jitterX));
    const yPx = Math.min(height - padBottom, Math.max(padTop, baseY + jy * jitterY));
    const depth = spanY > 0 ? Math.min(1, Math.max(0, (yPx - padTop) / spanY)) : 0.5;
    return {
      x: Number(((xPx / width) * 100).toFixed(2)),
      y: Number(((yPx / height) * 100).toFixed(2)),
      scale: Number((0.88 + depth * 0.16).toFixed(3)),
      z: Math.max(1, Math.round(yPx)),
      xPx,
      yPx,
      cols,
      rows,
      cellW,
      cellH,
    };
  });
}

export function pickMarketHoppers(total, count, exclude = new Set(), random = Math.random) {
  if (total <= 0 || count <= 0) return [];
  let pool = [];
  for (let i = 0; i < total; i++) {
    if (!exclude.has(i)) pool.push(i);
  }
  if (pool.length < count) {
    pool = Array.from({ length: total }, (_, i) => i);
  }
  const target = Math.min(count, pool.length);
  for (let i = 0; i < target; i++) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, target);
}

export function createMonsterWorkbench({ state, html, icon, action, botAvatar, botName, dateTime, statuses }) {
  const badge = (label, kind) => '<span class="monster-status ' + html(kind) + '"><i aria-hidden="true"></i>' + html(label) + '</span>';
  let room = 0;
  let filterKey = '';
  const pageSize = 6;
  let lastHoppers = new Set();
  let hopTicks = 0;
  const hopCleanups = new WeakMap();

  // Sample once so live status refreshes do not move the characters around.
  const pool = [...avatarPresets];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  const jitters = pool.map(() => ({ jx: Math.random() * 2 - 1, jy: Math.random() * 2 - 1 }));
  const initialLayout = computeMarketLayout(pool.length, 1280, 520, jitters);
  const candidates = pool.map((preset, index) => ({
    preset,
    jx: jitters[index].jx,
    jy: jitters[index].jy,
    ...initialLayout[index],
  })).sort((a, b) => a.y - b.y || a.x - b.x);
  const jitterById = new Map(candidates.map(item => [item.preset.path, { jx: item.jx, jy: item.jy }]));

  function market() {
    // Presets are reusable appearances, not unique companions reserved by a bot.
    return '<div class="market-floor">' + candidates.map(({ preset, x, y, scale, z }) =>
        '<button type="button" class="market-monster" data-action="recruit" data-id="' + preset.path +
        '" data-x="' + x + '" data-y="' + y + '" data-scale="' + scale + '" data-z="' + z +
        (x > 86 ? '" data-edge="right' : '') +
        '" aria-label="使用' + html(preset.name) + '外观"><span>' + html(preset.name) + '</span><b class="npc-say" aria-hidden="true">选我！</b><img loading="lazy" decoding="async" src="./' +
        preset.path + '" alt="" width="58" height="58"></button>').join('') + '</div>';
  }

  function placeMarket(root) {
    if (!root?.querySelectorAll) return;
    const nodes = [...root.querySelectorAll('.market-monster')];
    if (!nodes.length) return;
    const rect = root.getBoundingClientRect?.();
    if (rect && rect.width > 0 && rect.height > 0) {
      const nodeJitters = nodes.map(node => jitterById.get(node.dataset.id) ?? { jx: 0, jy: 0 });
      const placed = computeMarketLayout(nodes.length, rect.width, rect.height, nodeJitters);
      for (let i = 0; i < nodes.length; i++) {
        nodes[i].style.setProperty('--mx', placed[i].x + '%');
        nodes[i].style.setProperty('--my', placed[i].y + '%');
        nodes[i].style.setProperty('--ms', String(placed[i].scale));
        nodes[i].style.setProperty('--mz', String(placed[i].z));
        nodes[i].dataset.edge = placed[i].x > 86 ? 'right' : '';
      }
      return;
    }
    for (const node of nodes) {
      node.style.setProperty('--mx', node.dataset.x + '%');
      node.style.setProperty('--my', node.dataset.y + '%');
      node.style.setProperty('--ms', node.dataset.scale);
      node.style.setProperty('--mz', node.dataset.z || '1');
    }
  }

  function hopMarket(root) {
    if (!root?.querySelectorAll) return [];
    const nodes = [...root.querySelectorAll('.market-monster')];
    if (!nodes.length) return [];
    for (const node of nodes) {
      const prevCleanup = hopCleanups.get(node);
      if (prevCleanup) {
        node.removeEventListener?.('animationend', prevCleanup);
        hopCleanups.delete(node);
      }
      node.classList?.remove?.('npc-hop', 'npc-hop-0', 'npc-hop-1', 'npc-hop-2', 'npc-hop-3');
    }
    hopTicks++;
    if (hopTicks > 1 && Math.random() < 0.25) return [];
    const count = 2 + Math.floor(Math.random() * 3);
    const picked = pickMarketHoppers(nodes.length, count, lastHoppers);
    lastHoppers = new Set(picked);
    for (let order = 0; order < picked.length; order++) {
      const node = nodes[picked[order]];
      const orderClass = 'npc-hop-' + order;
      node.classList?.add?.('npc-hop', orderClass);
      const cleanup = event => {
        if (event?.animationName && event.animationName !== 'npc-say-pop') return;
        node.classList?.remove?.('npc-hop', orderClass);
        node.removeEventListener?.('animationend', cleanup);
        hopCleanups.delete(node);
      };
      hopCleanups.set(node, cleanup);
      node.addEventListener?.('animationend', cleanup);
    }
    return picked;
  }

  function overview() {
    const summary = workbenchSummary(state.data);
    const items = [[summary.companions, '伙伴'], [summary.active, '进行中'], [summary.projects, '项目']].filter(([count]) => count > 0);
    if (!items.length) return '';
    return '<div class="cave-overview"><div class="cave-counts" aria-label="工作台概览">' +
      items.map(([count, label]) => '<span><strong>' + count + '</strong>' + label + '</span>').join('') + '</div></div>';
  }

  function card(bot) {
    const activity = botActivity(bot.id, state.data.runs);
    const href = '#bot/' + encodeURIComponent(bot.id);
    const preset = avatarPresets.find(item => item.path === bot.avatarPreset);
    const sprite = preset ? './' + preset.path : sceneSprite(bot, avatarPath(bot)) || (!bot.avatarUrl && avatarPath(bot));
    const rest = (restPeriod() + Array.from(bot.id).reduce((sum, ch) => sum + ch.codePointAt(0), 0)) % 2;
    const label = activity.label;
    const symbol = {running:'⚙', waiting:'!', queued:'…', idle:rest ? 'Zzz' : '☁'}[activity.kind];
    return '<article class="cave-station" data-status="' + activity.kind + '"><div class="cave-station-scene">' +
      '<a class="cave-character' + (sprite ? '' : ' cave-portrait') + '" data-focus-key="identity-' + html(bot.id) +
      '" href="' + href + '" aria-label="查看' + html(bot.name) + '的工位" title="' + html(bot.instructions || bot.name) + '">' +
      '<span class="station-bubble" aria-hidden="true">' + symbol + '</span>' +
      (sprite ? '<img src="' + sprite + '" alt="" width="256" height="256" decoding="async">' : botAvatar(bot)) + '</a>' +
      '<div class="cave-desk"><img class="cave-bench" src="./scene/workbench.webp" alt="" width="512" height="512" decoding="async" aria-hidden="true">' +
      '<i class="cave-task-light" aria-hidden="true"></i>' +
      '<div class="cave-nameplate"><div class="cave-name-line"><a data-focus-key="profile-' + html(bot.id) + '" href="' + href +
      '" title="' + html(bot.name) + '"><h3>' + html(bot.name) + '</h3></a></div></div>' +
      '<div class="cave-desk-status">' +
      (activity.run ? '<a class="cave-task-slip ' + activity.kind + '" href="#runs/' + encodeURIComponent(activity.run.id) +
        '" title="' + html(activity.run.title) + '" aria-label="' + html(label + '：' + activity.run.title) + '">' +
        (activity.kind === 'waiting' ? icon('alert-circle') : icon('terminal')) + '<span>' + html(label) + '</span>' +
        '</a>' : badge(label, activity.kind)) + '</div></div></div>' +
      '<div class="cave-station-actions">' + action('对话', 'room-new', bot.id, 'cave-assign') + '</div></article>';
  }

  function scene(bots, emptyMarkup, key = '') {
    if (key !== filterKey) { room = 0; filterKey = key; }
    const pages = Math.max(1, Math.ceil(bots.length / pageSize));
    room = Math.max(0, Math.min(room, pages - 1));
    const visible = bots.slice(room * pageSize, (room + 1) * pageSize);
    return '<div class="cave-world"><div class="cave-ground" aria-hidden="true"></div>' +
      (visible.length ? '<div class="cave-stations">' + visible.map(card).join('') + '</div>' : '<div class="cave-vacant">' + emptyMarkup + '</div>') +
      (pages > 1 ? '<footer class="cave-room-footer"><div class="cave-pager" aria-label="工位分页"><button type="button" data-action="cave-page" data-id="-1" aria-label="上一组工位"' +
      (room === 0 ? ' disabled' : '') + '>←</button><span role="status">' + (room + 1) + ' / ' + pages + '</span>' +
      '<button type="button" data-action="cave-page" data-id="1" aria-label="下一组工位"' + (room === pages - 1 ? ' disabled' : '') + '>→</button></div></footer>' : '') + '</div>';
  }

  function sidebar() {
    const runs = activityRuns(state.data.runs).filter(live).slice(0, 3);
    const completed = state.data.runs.filter(run => run.status === 'completed').sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 2);
    const waiting = workbenchSummary(state.data).waiting;
    const jobsSection = runs.length || waiting ? '<section class="cave-job-board"><header><h2>任务</h2><a href="#runs" aria-label="查看全部运行记录">' + icon('arrow-right') + '</a></header>' +
      (waiting ? '<p class="activity-attention">' + icon('alert-circle') + waiting + ' 项待确认</p>' : '') +
      (runs.length ? '<div class="activity-list">' + runs.map(run => {
        const kind = run.waitingForPermission && live(run) ? 'waiting' : run.status;
        return '<a class="activity-item cave-job ' + kind + '" href="' + (run.roomId && !run.waitingForPermission ? '#room/' + encodeURIComponent(run.roomId) : '#runs/' + encodeURIComponent(run.id)) + '"><div class="activity-item-head">' +
          badge(kind === 'waiting' ? '等待授权' : statuses[run.status] || run.status, kind) + '</div><strong>' + html(run.title) +
          '</strong><span>' + html(botName(run.botId)) + '</span>' + (kind === 'waiting' ? '<b class="cave-review-action">去处理 ' + icon('arrow-right') + '</b>' :
          '<time datetime="' + html(run.createdAt) + '">' + html(dateTime(run.createdAt)) + '</time>') + '</a>';
      }).join('') + '</div>' : '') + '</section>' : '';
    const deliverySection = completed.length ? '<section class="cave-delivery"><header><h2>已完成</h2>' + icon('folder') + '</header>' +
      completed.map(run => '<a class="cave-delivery-file" href="#runs/' + encodeURIComponent(run.id) + '">' + icon('folder') +
      '<div><strong>' + html(run.title) + '</strong><span>' + html(botName(run.botId)) + ' · 已完成</span></div>' + icon('arrow-right') + '</a>').join('') +
      '</section>' : '';
    return jobsSection + deliverySection +
      (!jobsSection ? '<a class="cave-conversation" href="#runs">' + icon('terminal') + '<span>运行记录</span>' + icon('arrow-right') + '</a>' : '') +
      '<a class="cave-conversation" href="./chat">' + icon('conversation') + '<span>打开会话</span>' + icon('arrow-right') + '</a>';
  }

  function empty() {
    return '<div class="empty-state cave-empty"><button type="button" class="cave-empty-trigger" data-action="bot-new" aria-label="添加伙伴" title="点击添加伙伴">' +
      '<img class="cave-empty-bench" src="./scene/workbench.webp" alt="" width="512" height="512"></button></div>';
  }

  return { overview, market, placeMarket, hopMarket, card, sidebar, empty, scene,
    showStation(id) {
      filterKey = 'all:';
      room = Math.max(0, Math.floor(state.data.bots.findIndex(bot => bot.id === id) / pageSize));
    }, movePage(delta) { room += delta; } };
}
