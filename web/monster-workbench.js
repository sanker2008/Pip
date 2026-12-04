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

export function createMonsterWorkbench({ state, html, icon, action, botAvatar, engineLabel, engineOf, botName, dateTime, statuses }) {
  const badge = (label, kind) => '<span class="monster-status ' + html(kind) + '"><i aria-hidden="true"></i>' + html(label) + '</span>';
  let room = 0;
  let filterKey = '';
  const pageSize = 6;

  const candidates = avatarPresets.map(preset => ({preset, offset:Math.floor(Math.random() * 8)}));
  for (let i = candidates.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }

  function market() {
    const occupied = new Set(state.data.bots.map(bot => {
      if (bot.avatarPreset) return bot.avatarPreset;
      if (!bot.avatarUrl) return avatarPath(bot).slice(2);
      return sceneSprite(bot)?.replace('./scene/', 'avatars/').replace('.webp', '.png');
    }));
    const waiting = candidates.filter(({preset}) => !occupied.has(preset.path));
    return '<header class="market-header"><div><h2 id="market-title">怪兽人才市场</h2><p>点选小怪兽，为它安排工作</p></div><strong>' +
      waiting.length + ' 位候场</strong></header><div class="market-floor">' + waiting.map(({preset, offset}) =>
        '<button type="button" class="market-monster scatter-' + offset + '" data-action="recruit" data-id="' + preset.path +
        '" aria-label="招募' + html(preset.name) + '"><span>' + html(preset.name) + '</span><img loading="lazy" decoding="async" src="./' +
        preset.path + '" alt="" width="74" height="74"></button>').join('') +
      (waiting.length ? '' : '<p>所有小怪兽都已入职。</p>') + '</div>';
  }

  function overview() {
    const summary = workbenchSummary(state.data);
    return '<div class="cave-overview"><div class="cave-place"><span class="cave-place-mark" aria-hidden="true">' + icon('sparkles') +
      '</span><div><span class="eyebrow">当前场景</span><strong>洞穴工坊</strong></div></div>' +
      '<div class="cave-counts" aria-label="工作台概览">' +
      [[summary.companions, '位伙伴'], [summary.active, '项进行中'], [summary.projects, '个项目']].map(([count, label]) =>
        '<span><strong>' + count + '</strong>' + label + '</span>').join('') + '</div></div>';
  }

  function card(bot) {
    const activity = botActivity(bot.id, state.data.runs);
    const bindings = state.data.bindings.filter(binding => binding.botId === bot.id);
    const projects = new Set(bindings.map(binding => binding.projectId || binding.cwd).filter(Boolean)).size;
    const skills = engineOf(bot) === 'antigravity' ? '本机技能' : bot.skills.length + ' 项技能';
    const href = '#bot/' + encodeURIComponent(bot.id);
    const preset = avatarPresets.find(item => item.path === bot.avatarPreset);
    const sprite = preset ? './' + preset.path : sceneSprite(bot, avatarPath(bot)) || (!bot.avatarUrl && avatarPath(bot));
    const rest = (restPeriod() + Array.from(bot.id).reduce((sum, ch) => sum + ch.codePointAt(0), 0)) % 2;
    const label = activity.kind === 'idle' ? (rest ? '摸鱼' : '放空') : activity.label;
    const symbol = {running:'⚙', waiting:'!', queued:'…', idle:rest ? 'Zzz' : '☁'}[activity.kind];
    return '<article class="cave-station" data-status="' + activity.kind + '">' +
      '<a class="cave-character' + (sprite ? '' : ' cave-portrait') + '" data-focus-key="identity-' + html(bot.id) +
      '" href="' + href + '" aria-label="查看' + html(bot.name) + '的工位" title="' + html(bot.instructions || bot.name) + '">' +
      '<span class="station-bubble" aria-hidden="true">' + symbol + '</span>' +
      (sprite ? '<img src="' + sprite + '" alt="" width="256" height="256" decoding="async">' : botAvatar(bot)) + '</a>' +
      '<img class="cave-bench" src="./scene/workbench.webp" alt="" width="768" height="512" decoding="async" aria-hidden="true">' +
      '<i class="cave-task-light" aria-hidden="true"></i>' +
      '<div class="cave-nameplate"><div class="cave-name-line"><a data-focus-key="profile-' + html(bot.id) + '" href="' + href +
      '"><h3>' + html(bot.name) + '</h3></a>' + badge(label, activity.kind) + '</div>' +
      '<p class="cave-station-meta">' + html(engineLabel(bot)) + '<span>·</span>' + projects + ' 个项目<span>·</span>' + html(skills) + '</p>' +
      '<div class="cave-station-actions">' + action('发起对话', 'room-new', bot.id, 'cave-assign') +
      '<a href="' + href + '" data-focus-key="details-' + html(bot.id) + '">详情 ' + icon('arrow-right') + '</a></div></div>' +
      (activity.run ? '<a class="cave-task-slip ' + activity.kind + '" href="#runs/' + encodeURIComponent(activity.run.id) + '">' +
        (activity.kind === 'waiting' ? icon('alert-circle') : icon('terminal')) + '<span>' + html(activity.run.title) + '</span>' +
        (activity.kind === 'waiting' ? '<b>去处理</b>' : icon('arrow-right')) + '</a>' :
        '<p class="cave-task-slip idle">' + icon('sparkles') + '<span>这里准备好了，随时开工</span></p>') + '</article>';
  }

  function scene(bots, emptyMarkup, key = '') {
    if (key !== filterKey) { room = 0; filterKey = key; }
    const pages = Math.max(1, Math.ceil(bots.length / pageSize));
    room = Math.max(0, Math.min(room, pages - 1));
    const visible = bots.slice(room * pageSize, (room + 1) * pageSize);
    return '<div class="cave-world"><div class="cave-ground" aria-hidden="true"></div>' +
      (visible.length ? '<div class="cave-stations">' + visible.map(card).join('') + '</div>' : '<div class="cave-vacant">' + emptyMarkup + '</div>') +
      '<footer class="cave-room-footer"><span>' + icon('folder') + '每个工位，连接一个想法</span>' +
      (pages > 1 ? '<div class="cave-pager" aria-label="工位分页"><button type="button" data-action="cave-page" data-id="-1" aria-label="上一组工位"' +
      (room === 0 ? ' disabled' : '') + '>←</button><span role="status">' + (room + 1) + ' / ' + pages + '</span>' +
      '<button type="button" data-action="cave-page" data-id="1" aria-label="下一组工位"' + (room === pages - 1 ? ' disabled' : '') + '>→</button></div>' :
      '<span class="cave-room-hint">点选伙伴，查看工位</span>') + '</footer></div>';
  }

  function sidebar() {
    const runs = activityRuns(state.data.runs).filter(live).slice(0, 3);
    const completed = state.data.runs.filter(run => run.status === 'completed').sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, 2);
    const waiting = workbenchSummary(state.data).waiting;
    return '<section class="cave-job-board"><i class="cave-board-pin" aria-hidden="true"></i><header><div><span class="eyebrow">正在发生</span><h2>工作板</h2></div><a href="#runs" aria-label="查看全部运行记录">' + icon('arrow-right') + '</a></header>' +
      (waiting ? '<p class="activity-attention">' + icon('alert-circle') + waiting + ' 项工作需要你确认</p>' : '') +
      (runs.length ? '<div class="activity-list">' + runs.map(run => {
        const kind = run.waitingForPermission && live(run) ? 'waiting' : run.status;
        return '<a class="activity-item cave-job ' + kind + '" href="' + (run.roomId && !run.waitingForPermission ? '#room/' + encodeURIComponent(run.roomId) : '#runs/' + encodeURIComponent(run.id)) + '"><div class="activity-item-head">' +
          badge(kind === 'waiting' ? '等待授权' : statuses[run.status] || run.status, kind) + '</div><strong>' + html(run.title) +
          '</strong><span>' + html(botName(run.botId)) + '</span>' + (kind === 'waiting' ? '<b class="cave-review-action">去处理 ' + icon('arrow-right') + '</b>' :
          '<time datetime="' + html(run.createdAt) + '">' + html(dateTime(run.createdAt)) + '</time>') + '</a>';
      }).join('') + '</div>' : '<div class="activity-empty">' + icon('terminal') + '<p>现在没有进行中的工作</p><span>在对话里给伙伴交代工作。</span></div>') +
      '</section>' +
      '<section class="cave-delivery"><header><div><span class="eyebrow">好消息放这里</span><h2>成果架</h2></div>' + icon('folder') + '</header>' +
      (completed.length ? completed.map(run => '<a class="cave-delivery-file" href="#runs/' + encodeURIComponent(run.id) + '">' + icon('folder') +
      '<div><strong>' + html(run.title) + '</strong><span>' + html(botName(run.botId)) + ' · 已完成</span></div>' + icon('arrow-right') + '</a>').join('') :
      '<p class="cave-delivery-empty">完成的工作会收在这里。</p>') + '</section>' +
      '<a class="cave-conversation" href="./chat">' + icon('conversation') + '<span>坐下来，聊聊想法</span>' + icon('arrow-right') + '</a>';
  }

  function empty() {
    return '<div class="empty-state cave-empty"><img class="cave-empty-bench" src="./scene/workbench.webp" alt="空着的木质工位" width="384" height="256">' +
      '<h2>工位准备好了</h2><p>添加第一位伙伴，给它一个擅长的角色。<br>绑定项目后，就可以一起开工。</p>' +
      action('＋ 添加伙伴', 'bot-new', '', 'primary') + '<div class="empty-templates"><span>也可以使用角色模板</span><div class="actions">' +
      action('编剧伙伴', 'bot-template', 'writer') + action('美术伙伴', 'bot-template', 'artist') + '</div></div></div>';
  }

  return { overview, market, card, sidebar, empty, scene,
    showStation(id) {
      filterKey = 'all:';
      room = Math.max(0, Math.floor(state.data.bots.findIndex(bot => bot.id === id) / pageSize));
    }, movePage(delta) { room += delta; } };
}
