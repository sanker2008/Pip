import { locale, t } from './i18n.js';
import { createForms } from './pip-forms.js';
import { createSettings } from './pip-settings.js';
import { icon, insertSwarmCommand, setWorkspacePage, workspaceNav } from './workspace.js';
import { avatarPath, botActivity, createMonsterWorkbench, restPeriod, workbenchSummary } from './monster-workbench.js';
import { applyAvatarBackgrounds, avatarBackground, avatarPresets } from './avatar-presets.js';
import { createMemoryPanel } from './bot-memory.js';
import { setupComputers } from './computers.js';

const $ = id => document.getElementById(id);
const wb = 'api/workbench';
const remote = location.pathname.startsWith('/link/');
const computers = remote ? setupComputers() : null;
const isDesktop = navigator.userAgent.includes('PipDesktop/1.0') && !remote;
const engineOf = bot => bot?.engine === 'antigravity' ? 'antigravity' : 'codex';
const engineLabel = bot => engineOf(bot) === 'antigravity' ? 'Antigravity' : 'Codex';
const emptyCatalog = () => ({models:[],skills:[],workspace:'',timeZone:''});
const newEngineState = () => ({catalog:emptyCatalog(),catalogLoaded:false,projects:[],catalogError:'',projectsError:''});
const state = {
  data: { bots: [], tasks: [], bindings: [], runs: [] },
  engines: {codex:newEngineState(),antigravity:newEngineState()}, online: false, paired: false,
};
const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[c]);
const idPath = (collection, id) => wb + '/' + collection + '/' + encodeURIComponent(id);
const chat = (thread, run) => './chat?' + new URLSearchParams({thread, ...(run ? {run} : {})});
const statuses = { queued:t('排队中'), running:t('执行中'), completed:t('已完成'), failed:t('执行失败'), interrupted:t('已停止') };
const dateTime = value => value ? new Intl.DateTimeFormat(locale, {
  ...(new Date(value).getFullYear() !== new Date().getFullYear() ? {year:'numeric'} : {}),
  month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
}).format(new Date(value)) : '—';
const byId = (collection, id) => state.data[collection].find(entry => entry.id === id);
const botName = id => byId('bots', id)?.name ?? t('已移除的伙伴');
const roleTemplates = {
  writer: { name:t('编剧'), instructions:t('根据项目中的人物设定和已有剧情撰写剧本，保持角色和情节连贯，按集整理分场稿。'), skills:[] },
  artist: { name:t('美术'), instructions:t('根据定稿剧本和角色参考图制作场景与角色资产，保持风格一致，并按集整理产出。'), skills:['newapi-imagegen'] },
};
let refreshRequest;
let snapshot = '';
let lastRestPeriod;
let toastTimer;
const catalogJobs = new Map();
let seq = 0;
let currentPage;
let landingPage = 'team';
let drawerOpen = false;
let progressFilter = 'all';
const filters = {
  runs: {query:'', status:'all', labels:[['all',t('全部')],['attention',t('等我处理')],['active',t('进行中')],['completed',t('已完成')],['failed',t('执行失败')],['interrupted',t('已停止')]]},
  team: {query:'', status:'all', labels:[['all',t('全部')],['active',t('工作中')],['idle',t('待命')]]},
};
const pageNames = {room:t('对话'),runs:t('运行记录'),team:t('工作台'),settings:t('设置')};
const routeId = (page, id) => '#' + (page === 'team' ? 'bot' : page) + '/' + encodeURIComponent(id);
const viewId = Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2,'0')).join('');

async function api(path, method = 'GET', body, signal) {
  const resp = await fetch('./' + path, {
    method, cache:'no-store', credentials:'same-origin', signal,
    ...(body !== undefined ? { headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) } : {}),
  });
  const result = resp.status === 204 ? null : await resp.json().catch(() => null);
  signal?.throwIfAborted();
  if (!resp.ok) {
    if (resp.status === 401 && path !== 'api/pair') gate(true);
    throw Object.assign(new Error(t(result?.error) || t('工作台请求失败（') + resp.status + t('）。')), {status:resp.status,code:result?.code});
  }
  return result;
}
function gate(needPair, message = '') {
  if (needPair) computers?.revoked();
  document.body?.classList?.remove('cave-home');
  drawerOpen = false;
  state.online = false;
  state.paired = false;
  refreshRequest?.abort();
  refreshRequest = undefined;
  updateRoomCommands();
  snapshot = '';
  catalogJobs.clear();
  document.querySelectorAll('dialog[open]').forEach(el => el.close());
  state.data = {bots:[], bindings:[], tasks:[], runs:[]};
  state.engines = {codex:newEngineState(),antigravity:newEngineState()};
  currentPage = undefined;
  stopDesktopStatus();
  desktopVisible = false;
  showSettings();
  forms.clearDetail();
  rendered.clear();
  for (const id of ['content','inspector-body','inspector-heading','workspace-device']) $(id).replaceChildren();
  $('workspace-device').textContent = t('本机服务');
  $('shell').hidden = true;
  $('gate').hidden = false;
  $('pair').hidden = !needPair || remote;
  $('reconnect').hidden = needPair && !remote;
  $('gate-description').textContent = needPair ? remote ?
    t('请在电脑的远程访问设置中生成配对二维码，用这台设备扫码并在电脑上确认。') :
    t('输入电脑上的 8 位配对码，即可管理伙伴和安排工作。') : t('请确认电脑上的 Pip 服务已启动，然后重新连接。');
  $('gate-error').textContent = message;
}
function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2600);
}
function projectLabel(item) {
  const found = state.engines[engineOf(item.engine ? item : byId('bots',item.botId))].projects.find(p => p.id === item.projectId)?.name;
  if (found) return found;
  if (!item.cwd) return t('默认工作目录');
  const leaf = item.cwd.split(/[/\\]/).filter(Boolean).at(-1) || item.cwd;
  const wsl = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec(item.cwd.trim());
  return wsl ? 'WSL (' + wsl[1] + ')' + (leaf.toLowerCase() !== wsl[1].toLowerCase() ? ' · ' + leaf : '') : leaf;
}
function scheduleLabel(task) {
  if (task.schedule.kind === 'now') return t('按需执行');
  if (task.schedule.kind === 'once') return dateTime(task.schedule.at);
  return `${t('每天')} ` + task.schedule.time;
}
const empty = message => '<p class="empty">' + html(message) + '</p>';
function action(label, name, id, css='') {
  const add = label.startsWith('＋ ');
  return '<button type="button" data-action="' + html(name) + '" data-id="' + html(id) +
    '" class="' + html(css) + '">' + (add ? icon('plus') : name === 'group-new' ? icon('conversation') : '') + html(add ? label.slice(2) : label) + '</button>';
}
function botAvatar(bot, lazy = false) {
  const url = bot?.avatarUrl;
  const fallback = avatarPath(bot);
  const src = typeof url === 'string' && /^\/api\/images\/[a-f0-9]{64}\.webp$/.test(url) ? '.' + url : fallback;
  return '<span class="bot-avatar" data-avatar-background="' + avatarBackground(bot?.avatarBackground) +
    '" aria-hidden="true">' + icon('robot') + '<img alt="" decoding="async"' +
    (lazy ? ' loading="lazy"' : '') + (bot ? ' src="' + src + '" data-fallback="' + fallback + '"' : '') + '></span>';
}
document.addEventListener('load', event => {
  const image = event.target;
  if (image instanceof HTMLImageElement && image.parentElement?.classList.contains('bot-avatar')) {
    image.setAttribute('data-loaded','');
  }
},true);
document.addEventListener('error', event => {
  const image = event.target;
  if (image instanceof HTMLImageElement && image.dataset.fallback && image.getAttribute('src') !== image.dataset.fallback) {
    image.src = image.dataset.fallback;
  }
},true);
const monsters = createMonsterWorkbench({ state, html, icon, action, botAvatar, engineLabel, engineOf, botName, dateTime, statuses });
function row(href, title, sub, flag, selected, leading = '') {
  return '<a class="row" href="' + html(href) + '"' + (selected ? ' aria-current="true"' : '') +
    '>' + leading + '<span class="row-main"><strong>' + html(title) + '</strong><span>' + html(sub) +
    '</span></span>' + flag + '</a>';
}
const chip = (label, kind = '') => '<span class="chip ' + html(kind) + '">' + html(label) + '</span>';
const sortedRuns = () => [...state.data.runs].sort((a,b) => b.createdAt.localeCompare(a.createdAt));
const liveRun = run => run.status === 'running' || run.status === 'queued';
function matchesRunFilter(run, filter) {
  if (filter === 'attention') return run.status === 'failed' || (liveRun(run) && run.waitingForPermission === true);
  if (filter === 'active') return liveRun(run);
  return filter === 'all' || filter === run.status;
}
function runRow(run, selected) {
  const waiting = liveRun(run) && run.waitingForPermission;
  return row(routeId('runs',run.id), run.title, [botName(run.botId),projectLabel(run),dateTime(run.createdAt)].join(' · '),
    chip(waiting ? t('等待授权') : statuses[run.status] || run.status,waiting ? 'waiting' : run.status),selected);
}
function roomList(botId) {
  const rooms = (state.data.rooms || []).filter(room => !botId || room.botIds.includes(botId)).toReversed();
  if (!rooms.length) return '';
  return `<section><h3>${t('我的对话')}</h3><div class="sheet">` + rooms.map(room =>
    '<a class="row" href="#room/' + encodeURIComponent(room.id) + '"><span class="row-main"><strong>' + html(room.title) +
    '</strong></span><small>' + (room.botIds.length > 1 ? t('群聊') : t('私聊')) + '</small></a>').join('') + '</div></section>';
}

function newRoom(group, botId) {
  const dialog = $('dialog');
  $('dialog-title').textContent = group ? t('发起群聊') : t('新建对话');
  $('dialog-body').innerHTML = `<form class="detail-stack"><label class="field">${t('对话名称')}<input name="title" maxlength="120" placeholder="` +
    (group ? t('例如：新品发布') : t('例如：选题讨论')) + '"></label>' +
    (group ? `<fieldset class="room-members"><legend>${t('群成员')}</legend><div class="room-member-list">` + state.data.bots.map(bot =>
      '<label><input type="checkbox" name="members" value="' + html(bot.id) + '"><span>' + html(bot.name) + '</span></label>').join('') + '</div></fieldset>' : '') +
    `<p role="alert"></p><button class="primary">${t('开始对话')}</button></form>`;
  const form = $('dialog-body').querySelector('form');
  form.onsubmit = async event => {
    event.preventDefault();
    const fields = new FormData(form);
    const botIds = group ? fields.getAll('members') : [botId];
    const error = form.querySelector('[role=alert]');
    if (group && botIds.length < 2) { error.textContent = t('请选择至少两位伙伴。'); return; }
    const title = fields.get('title').trim() || (group ? t('伙伴群聊') : t('与{0}的对话', botName(botId)));
    event.submitter.disabled = true;
    try {
      const room = await api(wb + '/rooms','POST',{title,botIds});
      dialog.close();
      await refresh();
      location.hash = 'room/' + room.id;
    } catch (e) { error.textContent = e.message; event.submitter.disabled = false; }
  };
  dialog.showModal();
}

const roomDrafts = new Map();
const roomAttachments = new Map();
const coordinationRecipient = 'coordinate-group';
const roomStageLabels = {
  planning: t('任务分工'), work: t('执行任务'), review: t('核对结果'),
  question: t('定向追问'), summary: t('群内汇总'), swarm: 'Antigravity Swarm',
};
const swarmWorkerLabels = { adding: t('正在加入'), added: t('已加入'), failed: t('加入失败') };
const roomImageLimit = 3 * 1024 * 1024;
const roomImageMax = 3;
let composingRoom;
let roomCommandKey;
let roomCommandRequest;
const currentRoomImages = (id = composingRoom) => {
  if (!id) return [];
  if (!roomAttachments.has(id)) roomAttachments.set(id, []);
  return roomAttachments.get(id);
};
function renderRoomAttachments() {
  const box = $('room-attachments');
  const list = currentRoomImages();
  box.hidden = !list.length;
  update('room-attachments', list.map((item, idx) =>
    '<div class="room-attachment-tile"><img src="' + html(item.url) + '" alt="' + html(item.name || t('待发送图片')) + '">' +
    '<button type="button" class="room-attachment-remove" data-action="room-remove-image" data-id="' + idx + `" aria-label="${t('移除图片')}">×</button></div>`
  ).join(''));
}
async function addRoomFiles(files) {
  if (!composingRoom) return;
  const list = currentRoomImages();
  for (const file of files) {
    if (list.length >= roomImageMax) { toast(t('每条消息最多添加 3 张图片。')); break; }
    if (!/^image\/(jpeg|png|webp)$/.test(file.type) || !file.size || file.size > roomImageLimit) {
      toast(t('请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。'));
      continue;
    }
    try {
      const url = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(file);
      });
      const probe = new Image();
      probe.src = url;
      await probe.decode();
      if (currentRoomImages().length >= roomImageMax) break;
      currentRoomImages().push({ url, name: file.name || 'image' });
    } catch {
      toast(t('无法读取图片，请选择其他图片。'));
    }
  }
  renderRoomAttachments();
}
function isRoomNearLatest(scroller) {
  return scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 80;
}

function updateRoomCommands(room) {
  const botId = room?.botIds.length === 1 ? room.botIds[0] : $('room-recipient').value;
  const eligible = botId !== coordinationRecipient && room?.botIds.includes(botId) &&
    engineOf(byId('bots',botId)) === 'antigravity';
  const key = eligible ? room.id + '/' + botId : null;
  if (key === roomCommandKey) return;
  roomCommandKey = key;
  roomCommandRequest?.abort();
  roomCommandRequest = null;
  const tools = $('room-swarm-tools');
  const setToolsHidden = hidden => {
    if (tools.hidden === hidden) return;
    const scroller = $('room-scroll');
    const atLatest = isRoomNearLatest(scroller);
    tools.hidden = hidden;
    if (atLatest) scroller.scrollTop = scroller.scrollHeight;
  };
  setToolsHidden(true);
  if (!key) return;
  const request = new AbortController();
  roomCommandRequest = request;
  async function probe(retry) {
    if (request.signal.aborted) return;
    try {
      const {availableCommands} = await api(idPath('rooms',room.id) + '/commands','POST',{botId},request.signal);
      if (request.signal.aborted) return;
      if (Array.isArray(availableCommands)) {
        setToolsHidden(!availableCommands.includes('swarm'));
        return;
      }
    } catch {
      if (request.signal.aborted) return;
    }
    if (retry) setTimeout(() => probe(false), 2000);
  }
  void probe(true);
}

function drawRoom(id) {
  const room = state.data.rooms?.find(item => item.id === id);
  $('room-compose').hidden = !room;
  $('room-delete').hidden = !room;
  $('room-delete').dataset.id = id;
  $('room-title').textContent = room?.title || t('找不到这段对话');
  $('room-members').textContent = room?.botIds.map(botName).join('、') || '';
  const memberIds = room?.botIds.filter(id => byId('bots',id)) || [];
  update('room-avatar', memberIds.length === 1 ? botAvatar(byId('bots',memberIds[0]),true) :
    memberIds.length ? '<span class="bot-avatar">' + icon('conversation') + '</span>' : '');
  const roomChanged = composingRoom !== id;
  if (roomChanged) {
    if (composingRoom) roomDrafts.set(composingRoom, $('room-text').value);
    $('room-text').value = roomDrafts.get(id) || '';
    composingRoom = id;
  }
  renderRoomAttachments();
  const canCoordinate = memberIds.length > 1;
  $('room-to').hidden = !canCoordinate;
  const recipient = $('room-recipient');
  const previousRecipient = roomChanged ? '' : recipient.value;
  const coordinationOption = canCoordinate ? '<option value="' + coordinationRecipient + `">${t('协作分工 ·')} ` +
    html(botName(memberIds[0])) + `${t('协调')}</option>` : '';
  update('room-recipient',`<option value="">${t('全体成员')}</option>` + coordinationOption + memberIds.map(id =>
    '<option value="' + html(id) + '">' + html(botName(id)) + '</option>').join(''));
  const keepRecipient = memberIds.includes(previousRecipient) || (canCoordinate && previousRecipient === coordinationRecipient);
  const nextRecipient = keepRecipient ? previousRecipient : '';
  if (recipient.value !== nextRecipient) recipient.value = nextRecipient;
  updateRoomCommands(room);
  const replies = state.data.runs.filter(run => run.roomId === id).toReversed();
  const safeImageSrc = src => typeof src === 'string' && /^\/api\/images\/[a-f0-9]{64}\.(jpeg|png|webp|gif)$/.test(src) ? src : '';
  const roomScroll = $('room-scroll');
  const atLatest = isRoomNearLatest(roomScroll);
  const historyChanged = update('room-history',(room?.messages || []).map(message => {
    const media = (message.images || []).map(item => safeImageSrc(item?.src)).filter(Boolean);
    const mediaMarkup = media.length ? '<div class="room-bubble-media">' + media.map(src =>
      '<a href=".' + html(src) + '" target="_blank" rel="noopener"><img src=".' + html(src) + `?thumbnail=1" alt="${t('已发送的图片')}" loading="lazy"></a>`
    ).join('') + '</div>' : '';
    const textMarkup = message.text ? '<pre class="result">' + html(message.text) + '</pre>' : '';
    const coordinator = message.coordinatorId ? ' · ' + html(botName(message.coordinatorId)) + t('协调') : '';
    return `<article class="sheet pg-bubble-user"><strong class="pg-speaker">${t('你')}</strong><small> · ` +
      html(dateTime(message.createdAt)) + coordinator + '</small>' + mediaMarkup + textMarkup + '</article>' +
      replies.filter(run => run.messageId === message.id).map(run => {
        const stage = roomStageLabels[run.roomStage] || (run.review ? t('群内汇总') : '');
        const assignmentLabel = run.roomStage === 'work' ? t('分配任务') : run.roomStage === 'question' ? t('追问内容') : '';
        const assignment = assignmentLabel && run.prompt
          ? '<small>' + assignmentLabel + '</small><pre class="result">' + html(run.prompt) + '</pre>' : '';
        const workers = (run.swarmWorkers || []).map(worker =>
          '<li>' + html(worker.name) + ' <small>' + html(swarmWorkerLabels[worker.status]) + '</small></li>').join('');
        const workerList = workers ? `<ul aria-label="${t('Swarm 协作成员')}">` + workers + '</ul>' : '';
        const reply = run.result || t(run.error) || run.progress;
        const speaker = byId('bots',run.botId);
        const canHandover = (run.status === 'failed' || run.status === 'interrupted') && Boolean(speaker) &&
          !state.data.runs.some(r => r.botId === run.botId && liveRun(r)) &&
          !replies.some(r => r.handoverFrom === run.id);
        const handoverEngine = engineOf(run.engine ? run : speaker) === 'antigravity' ? 'Codex' : 'Antigravity';
        return '<article class="sheet pg-bubble-bot"><div class="room-speaker">' +
          (speaker ? '<span aria-hidden="true">' + botAvatar(speaker,true) + '</span>' : '') +
          '<strong class="pg-speaker">' + html(run.speaker) +
          (stage ? ' · ' + html(stage) : '') + '</strong> <a href="#runs/' + encodeURIComponent(run.id) + '">' +
          html(run.waitingForPermission ? t('等待授权') : statuses[run.status]) + '</a>' +
          (canHandover ? ' ' + action(t('换用 {0} 接管', handoverEngine), 'run-handover', run.id, 'compact') : '') +
          '</div>' + assignment + workerList +
          (reply ? '<pre class="result">' + html(reply) + '</pre>' : '') + '</article>';
      }).join('');
  }).join(''));
  if (roomChanged || (atLatest && historyChanged)) roomScroll.scrollTop = roomScroll.scrollHeight;
}
const pendingMessages = new Map();
$('room-recipient').addEventListener('change', () => updateRoomCommands(state.data.rooms?.find(room => room.id === composingRoom)));
$('room-insert-swarm').addEventListener('click', () => insertSwarmCommand($('room-text')));
$('room-attach').onclick = () => $('room-image-picker').click();
$('room-image-picker').addEventListener('change', event => {
  const files = [...(event.currentTarget.files || [])];
  event.currentTarget.value = '';
  if (files.length) void addRoomFiles(files);
});
$('room-text').addEventListener('paste', event => {
  const files = [...(event.clipboardData?.files || [])].filter(file => /^image\/(jpeg|png|webp)$/.test(file.type));
  if (files.length) {
    event.preventDefault();
    void addRoomFiles(files);
  }
});
$('room-compose').addEventListener('dragover', event => {
  if ([...(event.dataTransfer?.types || [])].includes('Files')) {
    event.preventDefault();
    $('room-compose').classList.toggle('is-dragover', true);
  }
});
$('room-compose').addEventListener('dragleave', () => $('room-compose').classList.toggle('is-dragover', false));
$('room-compose').addEventListener('drop', event => {
  $('room-compose').classList.toggle('is-dragover', false);
  const files = [...(event.dataTransfer?.files || [])].filter(file => /^image\/(jpeg|png|webp)$/.test(file.type));
  if (files.length) {
    event.preventDefault();
    void addRoomFiles(files);
  }
});
$('room-compose').onsubmit = async event => {
  event.preventDefault();
  const id = composingRoom;
  const input = $('room-text');
  const text = input.value.trim();
  const images = currentRoomImages(id).map(item => item.url);
  if ((!text && !images.length) || !id) return;
  const recipient = $('room-recipient').value;
  const coordination = recipient === coordinationRecipient;
  if (coordination && /^\/swarm(?:\s|$)/.test(text)) return toast(t('请在收件人中选择一位 Antigravity 伙伴执行 /swarm。'));
  const signature = JSON.stringify([text, recipient]);
  const previous = pendingMessages.get(id);
  const retry = previous?.signature === signature && previous.payload.images.length === images.length &&
    images.every((url, index) => previous.payload.images[index] === url);
  const message = retry ? previous.payload : {
    text, ...(coordination ? { coordination: true } : { botId: recipient }), images,
    clientId: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
  };
  pendingMessages.set(id, { signature, payload: message });
  const button = event.submitter;
  button.disabled = true;
  try {
    await api(idPath('rooms',id) + '/messages','POST',message);
    pendingMessages.delete(id);
    if (id === composingRoom && input.value.trim() === text) input.value = '';
    if (roomDrafts.get(id)?.trim() === text) roomDrafts.delete(id);
    roomAttachments.delete(id);
    if (id === composingRoom) renderRoomAttachments();
    await refresh();
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
};

function botProfile(bot, planId) {
  const {tasks,bindings} = state.data;
  const sessionRows = bindings.filter(b => b.botId === bot.id && !b.roomId).map(b =>
    '<div class="binding-row"><div class="binding-project"><strong>' + html(projectLabel(b)) + '</strong><span class="sub">' +
    html(b.cwd || t('默认工作目录')) + '</span></div><div class="actions">' +
    action(t('打开会话'),'resume-binding',b.id,'compact') + '</div></div>').join('');
  const jobs = tasks.filter(t => t.botId === bot.id).reverse().map(task =>
    '<details class="sheet" ' + (task.id === planId ? 'open' : '') + '><summary>' + html(task.title) + ' · ' +
    html(scheduleLabel(task)) + (task.schedule.kind !== 'now' && !task.enabled ? ` ${t('· 未启用')}` : '') + '</summary>' +
    forms.taskDetail(task).markup + '</details>').join('');
  const runs = sortedRuns().filter(r => r.botId === bot.id).slice(0,5).map(r => runRow(r,false)).join('');
  const busy = state.data.runs.some(r => r.botId === bot.id && liveRun(r));
  const nextEngineName = engineOf(bot) === 'antigravity' ? 'Codex' : 'Antigravity';
  return '<div class="detail-stack"><div class="actions profile-actions">' + action(t('进入对话'),'bot-chat',bot.id,'primary') +
    action(t('新话题'),'room-new',bot.id) +
    action(t('编辑伙伴'),'bot-edit',bot.id) +
    (!busy ? action(t('切换至 {0}', nextEngineName),'bot-switch-engine',bot.id) : '') +
    action(t('记忆与成长'),'bot-memory',bot.id) +
    (isDesktop && engineOf(bot) === 'antigravity' ? action(t('在 Antigravity 桌面新建会话'),'agy-sidecar',bot.id) : '') + '</div>' +
    `<section><h3>${t('工作说明')}</h3><pre class="result">` + html(bot.instructions || t('尚未填写。')) + '</pre></section>' +
    roomList(bot.id) + `<section><div class="section-head"><h3>${t('项目会话')}</h3>` + action(t('＋ 绑定项目'),'bind',bot.id,'compact') +
    '</div><div class="sheet">' + (sessionRows || empty(t('绑定项目后，可以安排工作，也可以和这位伙伴继续对话。'))) + '</div></section>' +
    `<section><h3>${t('最近运行')}</h3><div class="sheet">` + (runs || empty(t('这位伙伴还没有运行记录。'))) + '</div></section>' +
    (jobs ? `<section><h3>${t('已有计划')}</h3>` + jobs + '</section>' : '') +
    (() => {
      if (!bot.skills.length) return '';
      const codexCatalog = engineOf(bot) === 'codex' ? state.engines.codex : null;
      if (codexCatalog && !codexCatalog.catalogLoaded && !codexCatalog.catalogError) void loadCatalog('codex');
      const installed = codexCatalog?.catalogLoaded && !codexCatalog.catalogError
        ? new Set(codexCatalog.catalog.skills.map(skill => skill.name)) : null;
      return `<section><h3>${t('技能')}</h3><div class="taglist">` + bot.skills.map(s =>
        installed && !installed.has(s) ? chip(s + ` ${t('· 本机未安装')}`, 'missing') : chip(s)).join('') + '</div></section>';
    })() + '</div>';
}
const rendered = new Map();
function update(id, markup) {
  if (rendered.get(id) === markup) return false;
  rendered.set(id,markup);
  const node = $(id);
  const active = document.activeElement;
  const href = node.contains(active) && active?.getAttribute('href');
  const key = node.contains(active) && active?.dataset.action;
  const focusKey = node.contains(active) && active?.dataset.focusKey;
  const dataId = active?.dataset?.id || '';
  node.innerHTML = markup;
  applyAvatarBackgrounds(node);
  if (focusKey) node.querySelector('[data-focus-key="' + CSS.escape(focusKey) + '"]')?.focus({preventScroll:true});
  else if (href) node.querySelector('a[href="' + CSS.escape(href) + '"]')?.focus({preventScroll:true});
  else if (key) node.querySelector('[data-action="' + CSS.escape(key) + '"][data-id="' + CSS.escape(dataId) + '"]')?.focus({preventScroll:true});
  return true;
}
function locationView() {
  const [route,id,planId] = location.hash.slice(1).split('/');
  if (route === 'bot' || route === 'team') return {page:'team',id,planId};
  if (route === 'room') return {page:'room',id};
  if (route === 'tasks') {
    const task = byId('tasks',id);
    const target = task ? 'bot/' + encodeURIComponent(task.botId) + '/' + encodeURIComponent(task.id) : 'team';
    if (state.paired) history.replaceState(history.state,'','#' + target);
    return {page:'team',id:task?.botId,planId:task?.id};
  }
  if (route === 'runs' || route === 'settings') return {page:route,id};
  return {page:landingPage};
}
function syncDrawer(teamHome) {
  const aside = $('workbench-aside');
  const toggle = $('drawer-toggle');
  const open = Boolean(teamHome && drawerOpen);
  aside.hidden = !teamHome;
  aside.dataset.open = open ? 'true' : 'false';
  toggle.hidden = !teamHome;
  toggle.dataset.open = open ? 'true' : 'false';
  toggle.setAttribute?.('aria-expanded', String(open));
  toggle.setAttribute?.('aria-label', open ? t('收起任务抽屉') : t('展开任务抽屉'));
}
function syncDeck() {
  const deck = $('content').querySelector('.wb-bot-grid');
  if (!deck) return;
  const controls = $('deck-controls');
  const end = deck.scrollWidth - deck.clientWidth;
  controls.hidden = end < 2;
  controls.firstElementChild.disabled = deck.scrollLeft < 1;
  controls.lastElementChild.disabled = deck.scrollLeft >= end - 1;
}
window.addEventListener('resize', syncDeck);

function draw(navigate=false) {
  if (!state.paired) return;
  const {page,id,planId} = locationView();
  const changed = currentPage !== page;
  currentPage = page;
  document.body?.classList?.remove('cave-home');
  setWorkspacePage(page);
  if (page !== 'team') $('team-actions').hidden = true;
  $('settings').hidden = page !== 'settings';
  $('board').hidden = page === 'settings' || page === 'room';
  $('room-view').hidden = page !== 'room';
  showSettings(page === 'settings' ? id || 'general' : undefined);
  const showDesktop = page === 'settings' && !$('settings-general').hidden;
  if (desktopVisible !== showDesktop) {
    desktopVisible = showDesktop;
    if (showDesktop) void checkDesktop(true);
    else stopDesktopStatus();
  }
  document.title = pageNames[page] + ' · Pip';
  if (page === 'room') {
    forms.clearDetail();
    drawRoom(id);
    if (navigate) $('room-title').focus({preventScroll:true});
    return;
  }
  updateRoomCommands();
  if (page === 'settings') {
    forms.clearDetail();
    if (navigate) $('settings').querySelector('h1')?.focus();
    return;
  }

  const {bots} = state.data;
  const entries = page === 'team' ? bots :
    sortedRuns().sort((a,b) => Number(liveRun(b)) - Number(liveRun(a)));
  const filter = filters[page];
  const query = filter.query.trim().toLocaleLowerCase();
  const visible = entries.filter(entry => {
    const matchesStatus = page === 'runs' ? matchesRunFilter(entry, filter.status) :
      filter.status === 'all' || filter.status === (botActivity(entry.id, state.data.runs).run ? 'active' : 'idle');
    const words = page === 'team' ? [entry.name,engineLabel(entry),entry.model,entry.instructions,...entry.skills] :
      [entry.title,botName(entry.botId),projectLabel(entry)];
    return matchesStatus && words.join(' ').toLocaleLowerCase().includes(query);
  });
  // Preserve a deep link even when the target is outside the current filter.
  const selected = id ? entries.find(entry => encodeURIComponent(entry.id) === id) : page === 'team' ? undefined : visible[0];
  const hasDetail = Boolean(selected);
  const teamHome = page === 'team' && !hasDetail;
  const title = page === 'team' && hasDetail ? t('伙伴详情') : pageNames[page];
  document.title = title + ' · Pip';
  drawerOpen = false;
  $('board').dataset.page = page;
  $('board').classList.toggle('team-home', teamHome);
  $('board').classList.toggle('team-detail', page === 'team' && hasDetail);
  const attentionMarkup = teamHome ? monsters.attentionBanner() : '';
  $('team-overview').hidden = !attentionMarkup;
  if (attentionMarkup) update('team-overview', attentionMarkup);
  $('talent-market').hidden = true;
  $('collection-heading').hidden = !teamHome;
  if (teamHome) update('collection-heading', `${t('伙伴工位')} <span class="page-count">` + visible.length + (visible.length !== bots.length ? ' / ' + bots.length : '') + '</span>');
  $('board-layout').classList.toggle('team-layout', false);
  syncDrawer(false);
  $('board-layout').dataset.selected = id && hasDetail ? 'true' : 'false';
  $('inspector').hidden = !hasDetail;
  $('board-layout').classList.toggle('has-detail',hasDetail);
  $('filters').hidden = !entries.length;
  if (changed) {
    $('search').value = filter.query;
    $('search').placeholder = page === 'team' ? t('搜索伙伴或技能') : t('搜索名称、伙伴或项目');
  }
  const primary = page === 'team' ? (bots.length >= 2 ? action(t('群聊'),'group-new','') : '') + action(t('＋ 添加伙伴'),'bot-new','','') :
    '';
  const refreshBtn = action(t('刷新'),'refresh-view','','refresh-button');
  const hour = new Date().getHours();
  const headingTitle = teamHome ? t(hour < 6 || hour >= 18 ? '晚上好，我的伙伴们！' : hour < 12 ? '早上好，我的伙伴们！' : '下午好，我的伙伴们！') : title;
  $('team-actions').hidden = !teamHome;
  if (teamHome) update('team-actions', '<button type="button" data-action="progress-jump">' + icon('calendar') + t('工作进度') + '</button>' + primary);
  const summary = workbenchSummary(state.data);
  const subtitleParts = [summary.companions ? summary.companions + ` ${t('位伙伴')}` : '', summary.active ? summary.active + ` ${t('项进行中')}` : '', summary.waiting ? summary.waiting + ` ${t('项待授权')}` : '', summary.projects ? summary.projects + ` ${t('个项目')}` : ''].filter(Boolean);
  const subtitle = teamHome ? (subtitleParts.length ? subtitleParts.join(' · ') : t('查看伙伴动态、最新工作进度与产出交付。')) :
    page === 'team' ? t('查看伙伴配置、项目会话和工作记录。') :
    t('查看任务进度、执行结果和交付文件。');
  update('page-heading','<div class="page-breadcrumb"><span>Pip</span><span aria-hidden="true">/</span>' + pageNames[page] + '</div>' +
    '<header class="page-head"><div class="page-title"><div class="pg-head-brand"><img class="pg-head-logo" src="./pip.png" width="44" height="44" alt=""><div>' + (teamHome ? '' : '<p class="pg-eyebrow">PIP WORKSPACE</p>') + '<h1 tabindex="-1">' + headingTitle + '</h1></div></div>' + (subtitle ? '<p>' + subtitle + '</p>' : '') + '</div>' +
    '<div class="actions">' + refreshBtn + (teamHome ? '' : primary) + '</div></header>');
  update('status-filters',filter.labels.map(([value,label]) =>
    '<button type="button" data-action="filter" data-id="' + value + '" aria-pressed="' + (filter.status === value) + '">' +
    label + '</button>').join(''));
  const rows = teamHome ? '' : visible.map(entry => {
    const active = selected === entry;
    if (page === 'runs') return runRow(entry,active);
    const activity = botActivity(entry.id, state.data.runs);
    return row(routeId('team',entry.id),entry.name,engineLabel(entry),chip(activity.label,activity.kind),active,botAvatar(entry,true));
  }).join('');
  const emptyTitle = filter.status === 'attention' && !query ? t('暂无需要处理的任务') : t('没有匹配的结果');
  const emptyState = query || filter.status !== 'all' ? '<div class="empty-state"><h2>' + emptyTitle + '</h2>' +
    action(t('清除筛选'),'clear-filters','') + '</div>' : page === 'runs' ? '<div class="empty-state">' + icon('terminal') +
    `<h2>${t('还没有运行记录')}</h2><p>${t('在对话里给伙伴交代工作后，可以在这里查看进度和结果。')}</p><a class="button" href="#team">${t('前往工作台')}</a></div>` : monsters.empty();
  const homeMarkup = teamHome
    ? '<div class="wb-home-grid">' +
        `<section class="wb-home-bots" aria-label="${t('伙伴工位')}">` +
          monsters.scene(visible, emptyState) +
        '</section>' +
        '<section class="wb-home-progress">' + monsters.progressPanel(progressFilter) + '</section>' +
      '</div>'
    : rows ? '<div class="record-list">' + rows + '</div>' : emptyState;
  const oldDeck = $('content').querySelector('.wb-bot-grid');
  const deckKey = JSON.stringify([filter.status, query]);
  const offset = oldDeck?.dataset.filter === deckKey ? oldDeck.scrollLeft : 0;
  const replaced = update('content', homeMarkup);
  const deck = teamHome && $('content').querySelector('.wb-bot-grid');
  $('deck-controls').hidden = !deck;
  if (deck && replaced) {
    deck.dataset.filter = deckKey;
    deck.scrollLeft = offset;
    deck.onscroll = syncDeck;
  }
  if (deck) syncDeck();
  if (!selected) {
    forms.clearDetail();
  } else {
    const detail = page === 'team' ? {title:selected.name,summary:[engineLabel(selected),selected.model].filter(Boolean).join(' · '),
      markup:botProfile(selected,planId)} :
      forms.runDetail(selected);
    const heading = '<h2 id="inspector-title" tabindex="-1">' + html(detail.title) + '</h2>' +
      (page === 'runs' ? chip(detail.summary,detail.kind) : (detail.summary ? '<p class="sub">' + html(detail.summary) + '</p>' : ''));
    update('inspector-heading','<a class="inspector-back" href="#' + page + '">← ' + pageNames[page] + '</a>' +
      (page === 'team' ? '<div class="bot-heading">' + botAvatar(selected) + '<div>' + heading + '</div></div>' : heading));
    update('inspector-body',detail.markup);
    forms.attachRunFiles(page === 'runs' && detail.hasFiles ? selected.id : null);
  }
  if (navigate) {
    window.scrollTo(0,0);
    const heading = id && selected ? $('inspector-title') : $('page-heading').querySelector('h1');
    heading?.focus({preventScroll:true});
  }
}
async function loadCatalog(engine='codex', force=false) {
  if (!force && catalogJobs.has(engine)) return catalogJobs.get(engine);
  const query = engine === 'antigravity' ? '?engine=antigravity' : '';
  const catalogRequest = api(wb + '/catalog' + query);
  const projectsRequest = api('api/projects' + query);
  const job = Promise.allSettled([catalogRequest,projectsRequest]).then(([catalog,projects]) => {
    if (!state.paired || job !== catalogJobs.get(engine)) return;
    const context = state.engines[engine];
    if (catalog.status === 'fulfilled') { context.catalog = catalog.value; context.catalogLoaded = true; }
    if (projects.status === 'fulfilled') context.projects = projects.value.projects;
    context.catalogError = catalog.status === 'rejected' ? catalog.reason.message : '';
    context.projectsError = projects.status === 'rejected' ? projects.reason.message : '';
    if (context.catalogError || context.projectsError) catalogJobs.delete(engine);
    if (!document.hidden) draw();
  });
  catalogJobs.set(engine,job);
  return job;
}
async function refresh(force=false) {
  refreshRequest?.abort();
  const request = new AbortController();
  refreshRequest = request;
  const timeout = setTimeout(() => request.abort(new Error(t('工作台刷新超时。'))), 15_000);
  try {
    const data = await api(wb, 'GET', undefined, request.signal);
    if (refreshRequest !== request) return;
    const first = !state.paired;
    if (first) {
      landingPage = 'team';
      computers?.connected();
    }
    state.online = state.paired = true;
    $('shell').hidden = false;
    $('gate').hidden = true;
    $('offline').hidden = true;
    $('workspace-device').parentElement?.removeAttribute('data-offline');
    const next = JSON.stringify(data);
    state.data = data;
    const period = restPeriod();
    if (next !== snapshot || first || force || (!$('talent-market').hidden && lastRestPeriod !== period)) {
      lastRestPeriod = period;
      snapshot = next;
      for (const label of [$('workbench-version'), $('mobile-version')]) {
        label.textContent = data.appVersion ? 'v' + data.appVersion : '';
        label.hidden = !data.appVersion;
      }
      draw();
    }
    if (first || force) {
      const engines = new Set(data.bots.map(engineOf));
      for (const engine of engines) void loadCatalog(engine,force);
      void presence();
    }
  } catch (error) {
    if (refreshRequest !== request) return;
    state.online = false;
    if (!state.paired) gate(false,error.message);
    else {
      $('offline').hidden = false;
      $('offline').querySelector('span').textContent = t('连接中断，当前显示上次同步的数据。正在重试。') + error.message;
      $('workspace-device').parentElement?.setAttribute('data-offline','');
    }
  } finally {
    clearTimeout(timeout);
    if (refreshRequest === request) refreshRequest = undefined;
  }
}
async function presence() {
  if (!state.paired || document.hidden) return;
  try {
    const r = await api('api/presence','POST',{ viewId, sequence:++seq, online:true });
    if (state.paired && r.computerName) {
      $('workspace-device').textContent = r.computerName;
      computers?.rename(r.computerName);
    }
  } catch { /* Workbench polling handles disconnects. */ }
}
let desktopStatus;
let desktopTimer;
let desktopVisible = false;
const desktopLabels = {
  connected: t('已启动并连接 Pip'),
  standalone: t('Codex 桌面独立运行'),
  running: t('已启动，未连接 Pip'),
  stopped: t('未启动'),
  unavailable: t('未找到 Codex 桌面应用'),
  unknown: t('暂时无法确认 Codex 状态'),
};
function stopDesktopStatus() {
  clearTimeout(desktopTimer);
  desktopStatus?.abort();
  desktopStatus = undefined;
}
function desktopView(message, mode, feedback = '', error = false) {
  const status = $('desktop-status');
  if (message && status.textContent !== message) status.textContent = message;
  const detail = $('desktop-feedback');
  if (detail.textContent !== feedback) detail.textContent = feedback;
  detail.classList.toggle('error',error);
  $('desktop-restart').hidden = mode === 'confirm';
  $('desktop-restart').disabled = mode !== 'ready';
  for (const name of ['confirm','cancel']) $('desktop-' + name).hidden = mode !== 'confirm';
}
function pollDesktop(delay) {
  desktopTimer = setTimeout(() => {
    if (document.hidden) pollDesktop(delay);
    else void checkDesktop();
  }, delay);
}
async function checkDesktop(initial = false, action) {
  stopDesktopStatus();
  const controller = new AbortController();
  desktopStatus = controller;
  const deadline = setTimeout(() => controller.abort(new Error(t('读取 Codex 状态超时。'))),8000);
  if (initial) desktopView(t('正在读取 Codex 状态…'),'busy');
  if (action) desktopView(t('正在发送重启指令…'),'busy');
  try {
    const job = await api('api/desktop' + (action ? '/' + action : ''),action ? 'POST' : 'GET',action ? {} : undefined,controller.signal);
    if (desktopStatus !== controller) return;
    if (job.state === 'running') {
      desktopView(job.action === 'restart' ? t('正在重启 Codex…') : t('正在启动 Codex…'),'busy');
      pollDesktop(2500);
    } else {
      desktopView(desktopLabels[job.desktop] || desktopLabels.unknown,'ready',job.state === 'error' ? job.message : '',job.state === 'error');
      pollDesktop(5000);
    }
  } catch (error) {
    if (desktopStatus !== controller) return;
    if (error.status === 404) desktopView(t('请更新运行 Pip 的电脑。'),'busy');
    else if (!error.status || error.status >= 500) {
      desktopView(t('暂时无法读取状态，正在重新连接…'),'busy');
      pollDesktop(2500);
    } else desktopView(error.message,'busy');
  } finally { clearTimeout(deadline); }
}
const forms = createForms({state,html,api,wb,idPath,chat,byId,botName,projectLabel,scheduleLabel,dateTime,statuses,
  action,toast,refresh,loadCatalog,engineOf,engineLabel,botAvatar,
  showStation(id) {
    filters.team.query = '';
    $('search').value = '';
    filters.team.status = 'all';
    monsters.showStation(id);
    draw();
    $('content').querySelector('[data-focus-key="identity-' + CSS.escape(id) + '"]')?.focus();
  }});
let memoryPanel;
const showSettings = createSettings({ $, api, html, dateTime, refreshName: presence, refreshWorkbench: () => refresh(true) });
workspaceNav(locationView().page);
$('desktop-restart').onclick = () => {
  stopDesktopStatus();
  desktopView(null,'confirm',t('重启会关闭当前 Codex 桌面，可能中断它正在执行的工作。'));
};
$('desktop-cancel').onclick = () => void checkDesktop();
$('desktop-confirm').onclick = () => void checkDesktop(false,'restart');
$('skip-workspace').onclick = event => { event.preventDefault(); $('main').focus(); };
$('search').addEventListener('input',event => {
  if (!filters[currentPage]) return;
  filters[currentPage].query = event.currentTarget.value;
  draw();
});
document.addEventListener('click', async event => {
  if (drawerOpen && !$('workbench-aside').contains(event.target) && !$('drawer-toggle').contains(event.target)) {
    drawerOpen = false;
    draw();
  }
  const el = event.target.closest('button[data-action]');
  if (!el) return;
  const {action:name,id} = el.dataset;
  if (name === 'room-delete') {
    const room = state.data.rooms.find(item => item.id === id);
    if (!room) return;
    return forms.confirm(t('删除对话'), t('删除“') + room.title + t('”及其工作台消息和运行记录？伙伴、伙伴记忆及底层会话会保留。'), t('删除对话'), async () => {
      await api(idPath('rooms', id), 'DELETE');
      roomDrafts.delete(id);
      roomAttachments.delete(id);
      composingRoom = null;
      location.hash = 'team';
    });
  }
  if (name === 'progress-jump') {
    const panel = $('content').querySelector('.wb-home-progress');
    panel.tabIndex = -1;
    panel.focus({preventScroll:true});
    return panel.scrollIntoView({block:'center'});
  }
  if (name === 'deck') {
    const deck = $('content').querySelector('.wb-bot-grid');
    if (!deck || deck.children.length < 2) return;
    const step = deck.children[1].offsetLeft - deck.children[0].offsetLeft;
    const count = Math.max(1, Math.round(deck.clientWidth / step));
    return deck.scrollBy({left: Number(id) * step * count, behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth'});
  }
  if (name === 'drawer-toggle') {
    drawerOpen = !drawerOpen;
    return draw();
  }
  if (name === 'drawer-close') {
    drawerOpen = false;
    return draw();
  }
  if (name === 'cave-page') {
    monsters.movePage(id === '-1' ? -1 : 1);
    draw();
    $('content').querySelector('.cave-character')?.focus({preventScroll:true});
    return;
  }
  if (name === 'filter') {
    filters[currentPage].status = id;
    const view = locationView();
    if (view.page === 'runs' && view.id) {
      const selected = state.data.runs.find(run => encodeURIComponent(run.id) === view.id);
      if (selected && !matchesRunFilter(selected, id)) history.replaceState(history.state,'','#runs');
    }
    return draw();
  }
  if (name === 'clear-filters') {
    Object.assign(filters[currentPage],{status:'all',query:''});
    $('search').value = '';
    $('search').focus();
    return draw();
  }
  if (name === 'refresh-view') {
    el.disabled = true;
    try {
      await refresh(true);
      if (state.online) toast(t('已刷新'));
    } finally { el.disabled = false; }
    return;
  }
  if (name === 'refresh') return void refresh(true);
  if (name === 'close') return $('dialog').close();
  if (name === 'progress-filter') {
    progressFilter = id;
    return draw();
  }
  if (name === 'room-remove-image') {
    const index = Number(id);
    const list = currentRoomImages();
    if (Number.isInteger(index) && index >= 0 && index < list.length) {
      list.splice(index, 1);
      renderRoomAttachments();
    }
    return;
  }
  if (name === 'bot-chat') {
    const existing = (state.data.rooms || []).filter(r => r.botIds?.length === 1 && r.botIds[0] === id).at(-1);
    if (existing) {
      location.hash = 'room/' + encodeURIComponent(existing.id);
      return;
    }
    el.disabled = true;
    try {
      const room = await api(wb + '/rooms', 'POST', { title: t('与{0}的对话', botName(id)), botIds: [id] });
      await refresh();
      location.hash = 'room/' + encodeURIComponent(room.id);
    } catch (e) {
      toast(e.message);
      el.disabled = false;
    }
    return;
  }
  if (name === 'bot-template') return forms.openBot(null,roleTemplates[id]);
  if (name === 'room-new' || name === 'group-new') return newRoom(name === 'group-new', id);
  if (name === 'recruit') {
    const preset = avatarPresets.find(item => item.path === id);
    if (preset) forms.openBot(null, {name:preset.name, instructions:t('根据安排完成工作，并汇报进展和结果。')}, preset);
    return;
  }
  if (name === 'bot-new') return forms.openBot();
  if (name === 'bot-edit') return forms.openBot(byId('bots',id));
  if (name === 'bot-memory') {
    memoryPanel ??= createMemoryPanel({api,html,dateTime,chat,toast,state});
    return memoryPanel.open(byId('bots',id));
  }
  if (name === 'agy-sidecar' && isDesktop) return forms.openSidecar(byId('bots',id));
  if (name === 'bind') return forms.openBinding(id);
  void forms.handle(name,id,el);
});
$('pair').addEventListener('submit',async event => {
  event.preventDefault();
  const button = event.submitter;
  button.disabled = true;
  try {
    await api('api/pair','POST',{ pin:$('pin').value });
    $('pin').value = '';
    await refresh(true);
  } catch (error) { $('gate-error').textContent = error.message; }
  finally { button.disabled = false; }
});
$('reconnect').onclick = () => refresh(true);
window.addEventListener('hashchange',() => draw(true));
window.addEventListener('online', () => refresh(true));
window.addEventListener('pageshow', event => { if (event.persisted) void refresh(true); });
window.addEventListener('pagehide', () => {
  if (!state.paired) return;
  const body = new Blob([JSON.stringify({ viewId, sequence: ++seq, online: false })], { type: 'application/json' });
  navigator.sendBeacon('./api/presence', body);
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && drawerOpen) {
    drawerOpen = false;
    draw();
  }
});
document.addEventListener('visibilitychange',() => {
  if (!document.hidden) { if (!refreshRequest) void refresh(); void presence(); }
});
setInterval(() => { if (!document.hidden && state.paired && !refreshRequest) void refresh(); },4500);
setInterval(presence,10000);
if (remote && 'serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
void refresh();
