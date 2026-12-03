import { createForms } from './pip-forms.js';
import { createSettings } from './pip-settings.js';
import { icon, setWorkspacePage, workspaceNav } from './workspace.js';
import { avatarPath, botActivity, createMonsterWorkbench } from './monster-workbench.js';
import { applyAvatarBackgrounds, avatarBackground } from './avatar-presets.js';
import { createMemoryPanel } from './bot-memory.js';

const $ = id => document.getElementById(id);
const wb = 'api/workbench';
const remote = location.pathname.startsWith('/link/');
const isDesktop = navigator.userAgent.includes('PipDesktop/1.0') && !remote;
const phoneView = !isDesktop && window.matchMedia?.('(max-width: 760px)').matches;
const engineOf = bot => bot?.engine === 'antigravity' ? 'antigravity' : 'codex';
const engineLabel = bot => engineOf(bot) === 'antigravity' ? 'Antigravity' : 'Codex';
const emptyCatalog = () => ({models:[],skills:[],workspace:'',timeZone:''});
const newEngineState = () => ({catalog:emptyCatalog(),projects:[],catalogError:'',projectsError:''});
const state = {
  data: { bots: [], tasks: [], bindings: [], runs: [] },
  engines: {codex:newEngineState(),antigravity:newEngineState()}, online: false, paired: false,
};
const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[c]);
const idPath = (collection, id) => wb + '/' + collection + '/' + encodeURIComponent(id);
const chat = (thread, run) => './chat?' + new URLSearchParams({thread, ...(run ? {run} : {})});
const statuses = { queued:'排队中', running:'执行中', completed:'已完成', failed:'执行失败', interrupted:'已停止' };
const dateTime = value => value ? new Intl.DateTimeFormat('zh-CN', {
  ...(new Date(value).getFullYear() !== new Date().getFullYear() ? {year:'numeric'} : {}),
  month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
}).format(new Date(value)) : '—';
const byId = (collection, id) => state.data[collection].find(entry => entry.id === id);
const botName = id => byId('bots', id)?.name ?? '已移除的伙伴';
const roleTemplates = {
  writer: { name:'编剧', instructions:'根据项目中的人物设定和已有剧情撰写剧本，保持角色和情节连贯，按集整理分场稿。', skills:[] },
  artist: { name:'美术', instructions:'根据定稿剧本和角色参考图制作场景与角色资产，保持风格一致，并按集整理产出。', skills:['newapi-imagegen'] },
};
let refreshRequest;
let snapshot = '';
let toastTimer;
const catalogJobs = new Map();
let seq = 0;
let currentPage;
let landingPage = 'team';
const filters = {
  tasks: {query:'', status:'all', labels:[['all','全部'],['active','进行中'],['scheduled','已安排'],['manual','按需'],['paused','已暂停'],['ended','已结束']]},
  runs: {query:'', status:'all', labels:[['all','全部'],['active','进行中'],['completed','已完成'],['failed','执行失败'],['interrupted','已停止']]},
  team: {query:'', status:'all', labels:[['all','全部'],['active','工作中'],['idle','待命']]},
};
const pageNames = {tasks:'工作安排',runs:'运行记录',team:'工作台',settings:'设置'};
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
    throw Object.assign(new Error(result?.error || '工作台请求失败（' + resp.status + '）。'), {status:resp.status,code:result?.code});
  }
  return result;
}
function gate(needPair, message = '') {
  document.body.classList.remove('cave-home');
  state.online = false;
  state.paired = false;
  refreshRequest?.abort();
  refreshRequest = undefined;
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
  $('workspace-device').textContent = '本机服务';
  $('shell').hidden = true;
  $('gate').hidden = false;
  $('pair').hidden = !needPair || remote;
  $('reconnect').hidden = needPair && !remote;
  $('gate-description').textContent = needPair ? remote ?
    '请在电脑的远程访问设置中生成配对二维码，用这台设备扫码并在电脑上确认。' :
    '输入电脑上的 8 位配对码，即可管理伙伴和安排工作。' : '请确认电脑上的 Pip 服务已启动，然后重新连接。';
  $('gate-error').textContent = message;
}
function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2600);
}
function projectLabel(item) {
  return state.engines[engineOf(item.engine ? item : byId('bots',item.botId))].projects.find(p => p.id === item.projectId)?.name ??
    (item.cwd ? item.cwd.split(/[/\\]/).filter(Boolean).at(-1) || item.cwd : '默认工作目录');
}
function scheduleLabel(task) {
  if (task.schedule.kind === 'now') return '按需执行';
  if (task.schedule.kind === 'once') return dateTime(task.schedule.at);
  return '每天 ' + task.schedule.time;
}
const empty = message => '<p class="empty">' + html(message) + '</p>';
function action(label, name, id, css='') {
  const add = label.startsWith('＋ ');
  return '<button type="button" data-action="' + html(name) + '" data-id="' + html(id) +
    '" class="' + html(css) + '">' + (add ? icon('plus') : '') + html(add ? label.slice(2) : label) + '</button>';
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
function taskState(task, activeTasks) {
  if (activeTasks.has(task.id)) return 'active';
  if (task.schedule.kind === 'now') return 'manual';
  if (task.enabled) return 'scheduled';
  return task.schedule.kind === 'once' && new Date(task.schedule.at) <= Date.now() ? 'ended' : 'paused';
}
function taskRow(task, activeTasks, selected) {
  const status = taskState(task, activeTasks);
  return row(routeId('tasks',task.id),task.title,
    [botName(task.botId),projectLabel(task),scheduleLabel(task)].join(' · '),
    chip(filters.tasks.labels.find(([value]) => value === status)[1],status),selected);
}
function runRow(run, selected) {
  return row(routeId('runs',run.id), run.title, [botName(run.botId),projectLabel(run),dateTime(run.createdAt)].join(' · '),
    chip(run.waitingForPermission ? '等待授权' : statuses[run.status] || run.status,run.status),selected);
}
function botProfile(bot, activeTasks) {
  const {tasks,bindings} = state.data;
  const sessionRows = bindings.filter(b => b.botId === bot.id).map(b =>
    '<div class="binding-row"><div class="binding-project"><strong>' + html(projectLabel(b)) + '</strong><span class="sub">' +
    html(b.cwd || '默认工作目录') + '</span></div><div class="actions">' +
    action('安排工作','task-for-binding',b.id,'compact') + action('打开会话','resume-binding',b.id,'compact') + '</div></div>').join('');
  const jobs = tasks.filter(t => t.botId === bot.id).reverse().map(t => taskRow(t,activeTasks,false)).join('');
  const runs = sortedRuns().filter(r => r.botId === bot.id).slice(0,5).map(r => runRow(r,false)).join('');
  return '<div class="detail-stack"><div class="actions">' + action('＋ 安排工作','task-new',bot.id,'primary') +
    action('编辑伙伴','bot-edit',bot.id) + action('记忆与成长','bot-memory',bot.id) +
    (isDesktop && engineOf(bot) === 'antigravity' ? action('在 Antigravity 桌面新建会话','agy-sidecar',bot.id) : '') + '</div>' +
    '<section><div class="section-head"><h3>项目会话</h3>' + action('＋ 绑定项目','bind',bot.id,'compact') +
    '</div><div class="sheet">' + (sessionRows || empty('绑定项目后，可以安排工作，也可以和这位伙伴继续对话。')) + '</div></section>' +
    '<section><h3>最近运行</h3><div class="sheet">' + (runs || empty('这位伙伴还没有运行记录。')) + '</div></section>' +
    '<section><h3>工作安排</h3><div class="sheet">' + (jobs || empty('这位伙伴还没有工作安排。')) + '</div></section>' +
    '<section><h3>工作说明</h3><pre class="result">' + html(bot.instructions || '尚未填写。') + '</pre></section>' +
    (bot.skills.length ? '<section><h3>技能</h3><div class="taglist">' + bot.skills.map(s => chip(s)).join('') + '</div></section>' : '') + '</div>';
}
const rendered = new Map();
function update(id, markup) {
  if (rendered.get(id) === markup) return;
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
}
function locationView() {
  const [route,id] = location.hash.slice(1).split('/');
  if (route === 'bot' || route === 'team') return {page:'team',id};
  if (route === 'tasks' || route === 'runs' || route === 'settings') return {page:route,id};
  return {page:landingPage};
}
function draw(navigate=false) {
  if (!state.paired) return;
  const {page,id} = locationView();
  const changed = currentPage !== page;
  currentPage = page;
  if (page !== 'team') document.body.classList.remove('cave-home');
  setWorkspacePage(page);
  $('settings').hidden = page !== 'settings';
  $('board').hidden = page === 'settings';
  showSettings(page === 'settings' ? id || 'general' : undefined);
  const showDesktop = page === 'settings' && !$('settings-general').hidden;
  if (desktopVisible !== showDesktop) {
    desktopVisible = showDesktop;
    if (showDesktop) void checkDesktop(true);
    else stopDesktopStatus();
  }
  document.title = pageNames[page] + ' · Pip';
  if (page === 'settings') {
    forms.clearDetail();
    if (navigate) $('settings').querySelector('h1')?.focus();
    return;
  }

  const {tasks,bots} = state.data;
  const entries = page === 'team' ? bots : page === 'tasks' ? [...tasks].reverse() :
    sortedRuns().sort((a,b) => Number(liveRun(b)) - Number(liveRun(a)));
  const filter = filters[page];
  const activeTasks = new Set(state.data.runs.filter(liveRun).map(r => r.taskId));
  const query = filter.query.trim().toLocaleLowerCase();
  const visible = entries.filter(entry => {
    const status = page === 'team' ? (botActivity(entry.id, state.data.runs).run ? 'active' : 'idle') :
      page === 'tasks' ? taskState(entry,activeTasks) : liveRun(entry) ? 'active' : entry.status;
    const words = page === 'team' ? [entry.name,engineLabel(entry),entry.model,entry.instructions,...entry.skills] :
      [entry.title,botName(entry.botId),projectLabel(entry)];
    return (filter.status === 'all' || filter.status === status) && words.join(' ').toLocaleLowerCase().includes(query);
  });
  // Preserve a deep link even when the target is outside the current filter.
  const selected = id ? entries.find(entry => encodeURIComponent(entry.id) === id) : page === 'team' ? undefined : visible[0];
  const hasDetail = Boolean(selected);
  const teamHome = page === 'team' && !hasDetail;
  document.body.classList.toggle('cave-home', teamHome);
  $('board').dataset.page = page;
  $('board').classList.toggle('team-home', teamHome);
  $('board').classList.toggle('team-detail', page === 'team' && hasDetail);
  $('team-overview').hidden = !teamHome;
  $('workbench-aside').hidden = !teamHome;
  $('collection-heading').hidden = !teamHome;
  $('board-layout').classList.toggle('team-layout', teamHome);
  if (teamHome) {
    update('team-overview', monsters.overview());
    update('workbench-aside', monsters.sidebar());
  }
  $('board-layout').dataset.selected = id && hasDetail ? 'true' : 'false';
  $('inspector').hidden = !hasDetail;
  $('board-layout').classList.toggle('has-detail',hasDetail);
  $('filters').hidden = !entries.length;
  if (changed) {
    $('search').value = filter.query;
    $('search').placeholder = page === 'team' ? '搜索伙伴、引擎或技能' : '搜索名称、伙伴或项目';
  }
  const primary = page === 'team' ? action('＋ 添加伙伴','bot-new','','primary') :
    page === 'tasks' && entries.length ? action('＋ 安排工作','task-new','','primary') : '';
  const title = pageNames[page];
  const subtitle = teamHome ? '欢迎回来，伙伴们都在这里。' : page === 'team' ? '查看伙伴配置、项目会话和工作记录。' :
    page === 'tasks' ? '为伙伴安排任务，选择立即执行或定时运行。' : '查看任务进度、执行结果和交付文件。';
  update('page-heading','<div class="page-breadcrumb"><span>Pip</span><span aria-hidden="true">/</span>' + pageNames[page] + '</div>' +
    '<header class="page-head"><div class="page-title"><h1 tabindex="-1">' + title + '</h1><p>' + subtitle + '</p></div>' +
    '<div class="actions">' + action('刷新','refresh-view','','refresh-button') + primary + '</div></header>');
  update('status-filters',filter.labels.map(([value,label]) =>
    '<button type="button" data-action="filter" data-id="' + value + '" aria-pressed="' + (filter.status === value) + '">' +
    label + '</button>').join(''));
  const rows = visible.map(entry => {
    const active = selected === entry;
    if (page === 'tasks') return taskRow(entry,activeTasks,active);
    if (page === 'runs') return runRow(entry,active);
    if (teamHome) return monsters.card(entry);
    const activity = botActivity(entry.id, state.data.runs);
    return row(routeId('team',entry.id),entry.name,engineLabel(entry),chip(activity.label,activity.kind),active,botAvatar(entry,true));
  }).join('');
  const emptyState = query || filter.status !== 'all' ? '<div class="empty-state"><h2>没有匹配的结果</h2>' +
    action('清除筛选','clear-filters','') + '</div>' : page === 'runs' ? '<div class="empty-state">' + icon('terminal') +
    '<h2>还没有运行记录</h2><p>到工作安排运行一项工作，就能在这里查看进度和交付文件。</p><a class="button" href="#tasks">查看工作安排</a></div>' :
    page === 'tasks' ? '<div class="empty-state">' + icon('calendar') +
    '<h2>还没有工作安排</h2><p>为伙伴指定项目和工作要求，再选择立即执行或定时运行。</p>' +
    action(bots.length ? '＋ 安排工作' : '＋ 添加伙伴',bots.length ? 'task-new' : 'bot-new','','primary') + '</div>' : monsters.empty();
  update('content',teamHome ? monsters.scene(visible,emptyState,filter.status + ':' + query) : rows ? '<div class="record-list">' + rows + '</div>' : emptyState);
  if (!selected) {
    forms.clearDetail();
  } else {
    const detail = page === 'team' ? {title:selected.name,summary:[engineLabel(selected),selected.model].filter(Boolean).join(' · '),
      markup:botProfile(selected,activeTasks)} :
      page === 'tasks' ? forms.taskDetail(selected) : forms.runDetail(selected);
    const heading = '<h2 id="inspector-title" tabindex="-1">' + html(detail.title) + '</h2>' +
      (detail.summary ? '<p class="sub">' + html(detail.summary) + '</p>' : '');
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
    if (catalog.status === 'fulfilled') context.catalog = catalog.value;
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
  const timeout = setTimeout(() => request.abort(new Error('工作台刷新超时。')), 15_000);
  try {
    const data = await api(wb, 'GET', undefined, request.signal);
    if (refreshRequest !== request) return;
    const first = !state.paired;
    if (first) landingPage = phoneView && data.runs.length ? 'runs' : 'team';
    state.online = state.paired = true;
    $('shell').hidden = false;
    $('gate').hidden = true;
    $('offline').hidden = true;
    $('workspace-device').parentElement?.removeAttribute('data-offline');
    const next = JSON.stringify(data);
    state.data = data;
    if (next !== snapshot || first || force) {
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
      $('offline').querySelector('span').textContent = '连接中断，当前显示上次同步的数据。正在重试。' + error.message;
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
    if (r.computerName) $('workspace-device').textContent = r.computerName;
  } catch { /* Workbench polling handles disconnects. */ }
}
let desktopStatus;
let desktopTimer;
let desktopVisible = false;
const desktopLabels = {
  connected: '已启动并连接 Pip',
  standalone: 'Codex 桌面独立运行',
  running: '已启动，未连接 Pip',
  stopped: '未启动',
  unavailable: '未找到 Codex 桌面应用',
  unknown: '暂时无法确认 Codex 状态',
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
  const deadline = setTimeout(() => controller.abort(new Error('读取 Codex 状态超时。')),8000);
  if (initial) desktopView('正在读取 Codex 状态…','busy');
  if (action) desktopView('正在发送重启指令…','busy');
  try {
    const job = await api('api/desktop' + (action ? '/' + action : ''),action ? 'POST' : 'GET',action ? {} : undefined,controller.signal);
    if (desktopStatus !== controller) return;
    if (job.state === 'running') {
      desktopView(job.action === 'restart' ? '正在重启 Codex…' : '正在启动 Codex…','busy');
      pollDesktop(2500);
    } else {
      desktopView(desktopLabels[job.desktop] || desktopLabels.unknown,'ready',job.state === 'error' ? job.message : '',job.state === 'error');
      pollDesktop(5000);
    }
  } catch (error) {
    if (desktopStatus !== controller) return;
    if (error.status === 404) desktopView('请更新运行 Pip 的电脑。','busy');
    else if (!error.status || error.status >= 500) {
      desktopView('暂时无法读取状态，正在重新连接…','busy');
      pollDesktop(2500);
    } else desktopView(error.message,'busy');
  } finally { clearTimeout(deadline); }
}
const forms = createForms({state,html,api,wb,idPath,chat,byId,botName,projectLabel,scheduleLabel,dateTime,statuses,
  action,toast,refresh,loadCatalog,engineOf,engineLabel,botAvatar});
let memoryPanel;
const showSettings = createSettings({ $, api, html, dateTime, refreshName: presence });
workspaceNav(locationView().page);
$('desktop-restart').onclick = () => {
  stopDesktopStatus();
  desktopView(null,'confirm','重启会关闭当前 Codex 桌面，可能中断它正在执行的工作。');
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
  const el = event.target.closest('button[data-action]');
  if (!el) return;
  const {action:name,id} = el.dataset;
  if (name === 'cave-page') {
    monsters.movePage(id === '-1' ? -1 : 1);
    draw();
    $('content').querySelector('.cave-character')?.focus({preventScroll:true});
    return;
  }
  if (name === 'filter') {
    filters[currentPage].status = id;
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
      if (state.online) toast('已刷新');
    } finally { el.disabled = false; }
    return;
  }
  if (name === 'refresh') return void refresh(true);
  if (name === 'close') return $('dialog').close();
  if (name === 'bot-template') return forms.openBot(null,roleTemplates[id]);
  if (name === 'bot-new') return forms.openBot();
  if (name === 'bot-edit') return forms.openBot(byId('bots',id));
  if (name === 'bot-memory') {
    memoryPanel ??= createMemoryPanel({api,html,dateTime,chat,toast,state});
    return memoryPanel.open(byId('bots',id));
  }
  if (name === 'agy-sidecar' && isDesktop) return forms.openSidecar(byId('bots',id));
  if (name === 'task-new') return forms.openTask(null,id);
  if (name === 'task-for-binding') {
    const binding = byId('bindings',id);
    if (binding) forms.openTask(null,binding.botId,binding);
    return;
  }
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
document.addEventListener('visibilitychange',() => {
  if (!document.hidden) { if (!refreshRequest) void refresh(); void presence(); }
});
setInterval(() => { if (!document.hidden && state.paired && !refreshRequest) void refresh(); },4500);
setInterval(presence,10000);
if (remote && 'serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
void refresh();
