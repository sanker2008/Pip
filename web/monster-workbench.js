import { t } from './i18n.js';
import { avatarPresets } from './avatar-presets.js';

const live = run => run.status === 'running' || run.status === 'queued';
const priority = run => run.waitingForPermission && live(run) ? 0 : run.status === 'running' ? 1 : run.status === 'queued' ? 2 : 3;
export const activityRuns = runs => [...runs].sort((a, b) => priority(a) - priority(b) || b.createdAt.localeCompare(a.createdAt));

export function botActivity(botId, runs) {
  const run = activityRuns(runs.filter(item => item.botId === botId && live(item)))[0];
  if (!run) return { kind: 'idle', label: t('待命'), run: null };
  if (run.waitingForPermission) return { kind: 'waiting', label: t('等待授权'), run };
  return { kind: run.status, label: run.status === 'queued' ? t('排队中') : t('工作中'), run };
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

function lastActivityAt(run) {
  return run.finishedAt || run.startedAt || run.createdAt;
}

export function createMonsterWorkbench({ state, html, icon, action, botAvatar, engineLabel, engineOf, botName, dateTime, statuses }) {
  const badge = (label, kind) => '<span class="monster-status ' + html(kind) + '"><i aria-hidden="true"></i>' + html(label) + '</span>';
  const iconMarkup = name => icon ? icon(name) : '';
  const formatDate = value => dateTime ? dateTime(value) : String(value || '');
  const statusText = kind => statuses?.[kind] || kind;
  const chatHref = (thread, run) => './chat?' + new URLSearchParams({ thread, ...(run ? { run } : {}) });
  const runKind = run => run.waitingForPermission && live(run) ? 'waiting' : run.status;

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
        '" aria-label="' + html(t('使用{0}外观', preset.name)) + '"><span>' + html(preset.name) + `</span><b class="npc-say" aria-hidden="true">${t('选我！')}</b><img loading="lazy" decoding="async" src="./` +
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
    const items = [[summary.companions, t('伙伴')], [summary.active, t('进行中')], [summary.projects, t('项目')]].filter(([count]) => count > 0);
    if (!items.length) return '';
    return `<div class="cave-overview"><div class="cave-counts" aria-label="${t('工作台概览')}">` +
      items.map(([count, label]) => '<span><strong>' + count + '</strong>' + label + '</span>').join('') + '</div></div>';
  }

  function attentionBanner() {
    const waitingRuns = activityRuns(state.data.runs).filter(run => live(run) && run.waitingForPermission);
    const failedRuns = state.data.runs
      .filter(run => run.status === 'failed')
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, 2);
    const items = [...waitingRuns, ...failedRuns];
    if (!items.length) return '';
    return `<section class="wb-attention" aria-label="${t('待我处理')}">` +
      '<div class="wb-attention-head">' + iconMarkup('alert-circle') +
      `<strong>${t('待我处理（')}` + items.length + '）</strong></div>' +
      '<div class="wb-attention-list">' + items.map(run => {
        const waiting = live(run) && run.waitingForPermission;
        const kind = waiting ? 'waiting' : 'failed';
        const label = waiting ? t('等待授权') : t('执行失败');
        const detailHref = '#runs/' + encodeURIComponent(run.id);
        const bot = state.data.bots.find(item => item.id === run.botId);
        const canHandover = !waiting && action && bot && !state.data.runs.some(r => r.botId === run.botId && live(r)) &&
          !state.data.runs.some(r => r.handoverFrom === run.id);
        const runEngine = engineOf ? engineOf(run.engine ? run : bot) : (run.engine === 'antigravity' ? 'antigravity' : 'codex');
        const nextName = runEngine === 'antigravity' ? 'Codex' : 'Antigravity';
        const actions = (waiting && run.threadId
          ? '<a class="button primary compact" href="' + html(chatHref(run.threadId, run.id)) + `">${t('立即审批')}</a>`
          : '<a class="button ' + (waiting ? 'primary ' : '') + 'compact" href="' + detailHref + '">' +
            (waiting ? t('去处理') : t('查看详情')) + '</a>') +
          (canHandover ? action(t('换用 {0} 接管', nextName), 'run-handover', run.id, 'compact') : '');
        return '<div class="wb-attention-item" data-status="' + kind + '">' +
          '<span class="chip ' + kind + '">' + html(label) + '</span>' +
          '<span class="wb-attention-bot">' + html(botName(run.botId)) + '</span>' +
          '<a class="wb-attention-title" href="' + detailHref + '">' + html(run.title) + '</a>' +
          '<div class="wb-attention-actions">' + actions + '</div></div>';
      }).join('') + '</div></section>';
  }

  function card(bot, index) {
    const activity = botActivity(bot.id, state.data.runs);
    const href = '#bot/' + encodeURIComponent(bot.id);
    const latestFinished = !activity.run
      ? state.data.runs.filter(run => run.botId === bot.id).sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]
      : null;
    let activityMarkup;
    if (activity.run) {
      const snippet = activity.run.progress ? '<span class="wb-bot-snippet">' + html(activity.run.progress) + '</span>' : '';
      activityMarkup = '<a class="wb-bot-run" href="#runs/' + encodeURIComponent(activity.run.id) + '">' +
        iconMarkup(activity.kind === 'waiting' ? 'alert-circle' : 'terminal') +
        '<div><strong>' + html(activity.run.title) + '</strong>' + snippet + '</div></a>';
    } else if (latestFinished) {
      activityMarkup = '<a class="wb-bot-run is-recent" href="#runs/' + encodeURIComponent(latestFinished.id) + '">' +
        `<div><span class="wb-bot-recent-label">${t('最近 ·')} ` + html(formatDate(latestFinished.createdAt)) + '</span>' +
        '<strong>' + html(latestFinished.title) + '</strong></div></a>';
    } else {
      activityMarkup = '<p class="wb-bot-instructions">' + html(bot.instructions || t('尚未填写工作说明。')) + '</p>';
    }
    return '<article class="wb-bot-card" data-status="' + html(activity.kind) + '">' +
      botAvatar(bot) +
      '<span class="wb-number" aria-hidden="true">' + String(index + 1).padStart(2,'0') + '</span>' +
      '<div class="wb-bot-card-head"><h3><button type="button" data-action="bot-chat" data-id="' + html(bot.id) +
        '" class="wb-bot-chat" aria-label="' + html(t('与{0}进入对话', bot.name)) + '">' + html(bot.name) + '</button></h3>' +
        '<a class="wb-profile" data-focus-key="profile-' + html(bot.id) + '" href="' + href + `">${t('档案')}</a></div>` +
      '<div class="wb-bot-activity">' + activityMarkup + '</div>' +
      '<div class="wb-bot-meta"><span class="chip ' + html(activity.kind) + '">' + html(activity.label) + '</span>' +
        '<small>' + html(engineLabel ? engineLabel(bot) : bot.engine || 'Codex') + '</small></div></article>';
  }

  function scene(bots, emptyMarkup) {
    if (!bots.length) return emptyMarkup;
    const latest = new Map();
    for (const run of state.data.runs) {
      const time = lastActivityAt(run);
      if (time > (latest.get(run.botId) || '')) latest.set(run.botId, time);
    }
    const ordered = [...bots].sort((a, b) =>
      (latest.get(b.id) || '').localeCompare(latest.get(a.id) || ''));
    return '<div class="wb-bot-grid">' + ordered.map(card).join('') + '</div>';
  }

  function progressPanel(progressFilter = 'all') {
    const tabs = [['all', t('全部')], ['active', t('进行中')], ['completed', t('已完成')]];
    const sorted = [...state.data.runs].sort((a, b) => lastActivityAt(b).localeCompare(lastActivityAt(a)));
    const filtered = sorted.filter(run => {
      if (progressFilter === 'active') return live(run);
      if (progressFilter === 'completed') return run.status === 'completed';
      return true;
    });
    const items = filtered.slice(0, 8);
    const emptyText = progressFilter === 'active' ? t('当前没有进行中的任务。')
      : progressFilter === 'completed' ? t('还没有已完成的任务。')
        : t('还没有工作记录，点任意伙伴即可开始协作。');
    const body = items.length ? '<div class="wb-progress-list">' + items.map(run => {
      const kind = runKind(run);
      const chipLabel = kind === 'waiting' ? t('等待授权') : statusText(run.status);
      const detailHref = '#runs/' + encodeURIComponent(run.id);
      return '<article class="wb-progress-item" data-status="' + html(kind) + '">' +
        '<div class="wb-progress-meta"><span class="chip ' + html(kind) + '">' + html(chipLabel) + '</span>' +
          '<span class="wb-progress-bot">' + html(botName(run.botId)) + '</span>' +
          '<time datetime="' + html(lastActivityAt(run)) + '">' + html(formatDate(lastActivityAt(run))) + '</time></div>' +
        '<a class="wb-progress-title" href="' + detailHref + '">' + html(run.title) +
          (run.status === 'completed' ? `<span class="visually-hidden"> ${t('· 查看产出')}</span>` : '') + '</a></article>';
    }).join('') + '</div>' : '<p class="wb-progress-empty">' + html(emptyText) + '</p>';

    return `<section class="wb-progress-panel" aria-label="${t('最新工作进度')}">` +
      '<header class="wb-progress-head">' +
        `<div><h2>${t('最新工作进度')}</h2><a class="wb-more-link" href="#runs">${t('全部记录')} ` + iconMarkup('arrow-right') + '</a></div>' +
        `<div class="status-filters" role="group" aria-label="${t('按进度筛选')}">` +
          tabs.map(([id, label]) =>
            '<button type="button" data-action="progress-filter" data-id="' + id + '" aria-pressed="' + (progressFilter === id) + '">' + label + '</button>'
          ).join('') +
        '</div>' +
      '</header>' +
      body +
    '</section>';
  }

  function sidebar() {
    const runs = activityRuns(state.data.runs).filter(live).slice(0, 3);
    const completed = state.data.runs.filter(run => run.status === 'completed').sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 2);
    const waiting = workbenchSummary(state.data).waiting;
    const jobsSection = runs.length || waiting ? `<section class="cave-job-board"><header><h2>${t('任务')}</h2><a href="#runs" aria-label="${t('查看全部运行记录')}">` + iconMarkup('arrow-right') + '</a></header>' +
      (waiting ? '<p class="activity-attention">' + iconMarkup('alert-circle') + waiting + ` ${t('项待确认')}</p>` : '') +
      (runs.length ? '<div class="activity-list">' + runs.map(run => {
        const kind = run.waitingForPermission && live(run) ? 'waiting' : run.status;
        return '<a class="activity-item cave-job ' + kind + '" href="' + (run.roomId && !run.waitingForPermission ? '#room/' + encodeURIComponent(run.roomId) : '#runs/' + encodeURIComponent(run.id)) + '"><div class="activity-item-head">' +
          badge(kind === 'waiting' ? t('等待授权') : statusText(run.status), kind) + '</div><strong>' + html(run.title) +
          '</strong><span>' + html(botName(run.botId)) + '</span>' + (kind === 'waiting' ? `<b class="cave-review-action">${t('去处理')} ` + iconMarkup('arrow-right') + '</b>' :
          '<time datetime="' + html(run.createdAt) + '">' + html(formatDate(run.createdAt)) + '</time>') + '</a>';
      }).join('') + '</div>' : '') + '</section>' : '';
    const deliverySection = completed.length ? `<section class="cave-delivery"><header><h2>${t('已完成')}</h2>` + iconMarkup('folder') + '</header>' +
      completed.map(run => '<a class="cave-delivery-file" href="#runs/' + encodeURIComponent(run.id) + '">' + iconMarkup('folder') +
      '<div><strong>' + html(run.title) + '</strong><span>' + html(botName(run.botId)) + ` ${t('· 已完成')}</span></div>` + iconMarkup('arrow-right') + '</a>').join('') +
      '</section>' : '';
    return jobsSection + deliverySection +
      (!jobsSection ? '<a class="cave-conversation" href="#runs">' + iconMarkup('terminal') + `<span>${t('运行记录')}</span>` + iconMarkup('arrow-right') + '</a>' : '') +
      '<a class="cave-conversation" href="./chat">' + iconMarkup('conversation') + `<span>${t('打开会话')}</span>` + iconMarkup('arrow-right') + '</a>';
  }

  function empty() {
    return '<div class="empty-state wb-empty">' + iconMarkup('robot') +
      `<h2>${t('还没有工作伙伴')}</h2><p>${t('创建一个伙伴，绑定项目后即可开始对话、安排工作并追踪产出进度。')}</p>` +
      action(t('＋ 添加伙伴'), 'bot-new', '', 'primary') + '</div>';
  }

  return { overview, attentionBanner, progressPanel, market, placeMarket, hopMarket, card, sidebar, empty, scene,
    showStation(id) {
      filterKey = 'all:';
      room = Math.max(0, Math.floor(state.data.bots.findIndex(bot => bot.id === id) / pageSize));
    }, movePage(delta) { room += delta; } };
}
