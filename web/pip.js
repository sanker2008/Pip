import { createForms } from './pip-forms.js';

const $ = id => document.getElementById(id);
const wb = 'api/workbench';
const remote = location.pathname.startsWith('/link/');
const state = {
  data: { bots: [], tasks: [], bindings: [], runs: [] },
  catalog: { models: [], skills: [], workspace: '', timeZone: '' },
  projects: [], online: false, paired: false,
};
const html = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;',
})[c]);
const idPath = (collection, id) => wb + '/' + collection + '/' + encodeURIComponent(id);
const chat = thread => './chat?thread=' + encodeURIComponent(thread);
const statuses = { queued:'排队中', running:'执行中', completed:'已完成', failed:'执行失败', interrupted:'已停止' };
const dateTime = value => value ? new Intl.DateTimeFormat('zh-CN', {
  ...(new Date(value).getFullYear() !== new Date().getFullYear() ? {year:'numeric'} : {}),
  month:'numeric', day:'numeric', hour:'2-digit', minute:'2-digit', hourCycle:'h23',
}).format(new Date(value)) : '—';
const byId = (collection, id) => state.data[collection].find(entry => entry.id === id);
const botName = id => byId('bots', id)?.name ?? '已移除的 Bot';
const roleTemplates = {
  writer: { name:'编剧', instructions:'根据项目中的人物设定和已有剧情撰写剧本，保持角色和情节连贯，按集整理分场稿。', skills:[] },
  artist: { name:'美术', instructions:'根据定稿剧本和角色参考图制作场景与角色资产，保持风格一致，并按集整理产出。', skills:['newapi-imagegen'] },
};
let version = 0;
let pendingRefreshes = 0;
let snapshot = '';
let toastTimer;
let catalogPromise;
let catalogScope = '';
let seq = 0;
const viewId = Array.from(crypto.getRandomValues(new Uint8Array(12)), n => n.toString(16).padStart(2,'0')).join('');

async function api(path, method = 'GET', body) {
  const resp = await fetch('./' + path, {
    method, cache:'no-store', credentials:'same-origin',
    ...(body !== undefined ? { headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) } : {}),
  });
  const result = resp.status === 204 ? null : await resp.json().catch(() => null);
  if (!resp.ok) {
    if (resp.status === 401 && path !== 'api/pair') gate(true);
    throw Object.assign(new Error(result?.error || '工作台请求失败（' + resp.status + '）。'), {status:resp.status});
  }
  return result;
}
function gate(needPair, message = '') {
  state.online = false;
  state.paired = false;
  version++;
  snapshot = '';
  catalogPromise = null;
  document.querySelectorAll('dialog[open]').forEach(el => el.close());
  state.data = {bots:[], bindings:[], tasks:[], runs:[]};
  state.catalog = {models:[],skills:[],workspace:'',timeZone:''};
  state.projects = [];
  $('content').replaceChildren();
  $('shell').hidden = true;
  $('gate').hidden = false;
  $('pair').hidden = !needPair || remote;
  $('reconnect').hidden = needPair && !remote;
  $('gate-description').textContent = needPair ? remote ?
    '请在电脑的远程访问设置中生成配对二维码，用这台设备扫码并在电脑上确认。' :
    '输入电脑上的 8 位配对码，即可管理 Bot 和安排工作。' : '请确认电脑上的 Pip 服务已启动，然后重新连接。';
  $('gate-error').textContent = message;
}
function toast(message) {
  clearTimeout(toastTimer);
  $('toast').textContent = message;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 2600);
}
function projectLabel(item) {
  return state.projects.find(p => p.id === item.projectId)?.name ??
    (item.cwd ? item.cwd.split(/[/\\]/).filter(Boolean).at(-1) || item.cwd : '默认工作目录');
}
function scheduleLabel(task) {
  if (task.schedule.kind === 'now') return '按需执行';
  if (task.schedule.kind === 'once') return dateTime(task.schedule.at);
  return '每天 ' + task.schedule.time;
}
function section(title, list, more) {
  return '<section class="section"><div class="section-head"><h2>' + title + '</h2>' +
    (more ? '<a class="text-button" href="#' + more + '">查看全部 →</a>' : '') +
    '</div><div class="sheet">' + list + '</div></section>';
}
const empty = message => '<p class="empty">' + html(message) + '</p>';
function action(label, name, id, css='') {
  return '<button type="button" data-action="' + html(name) + '" data-id="' + html(id) +
    '" class="' + html(css) + '">' + html(label) + '</button>';
}
function taskRows(tasks) {
  return tasks.map(task => {
    const schedule = scheduleLabel(task);
    const detail = [botName(task.botId), projectLabel(task), schedule].join(' · ');
    let status = '手动';
    if (task.schedule.kind !== 'now') status = task.enabled ? '已安排' :
      task.schedule.kind === 'once' && new Date(task.schedule.at) <= Date.now() ? '已结束' : '已暂停';
    return row('task', task.id, task.title, detail, status);
  }).join('') || empty('还没有工作安排。');
}
function runRows(runs) {
  return runs.map(run => row('run', run.id, run.title, botName(run.botId) + ' · ' +
    dateTime(run.createdAt), statuses[run.status] || run.status, run.status)).join('') || empty('任务执行后，结果会出现在这里。');
}
function row(type,id,title,detail,status,css='') {
  return '<button type="button" class="row" data-action="' + html(type) + '" data-id="' + html(id) +
    '"><span class="row-main"><strong>' + html(title) + '</strong><span>' + html(detail) +
    '</span></span><span class="chip ' + html(css) + '">' + html(status) + '</span></button>';
}
function head(title, sub, buttons='') {
  return '<header class="page-head"><div><h1 tabindex="-1">' + title + '</h1><p class="sub">' +
    html(sub) + '</p></div><div class="actions">' + buttons + '</div></header>';
}
function tone(bot) {
  let sum = 0;
  for (const ch of bot.name) sum += ch.codePointAt(0);
  return 'tone' + (sum % 4);
}
function team() {
  const {bots,tasks,runs} = state.data;
  const running = runs.filter(r => r.status === 'running' || r.status === 'queued').length;
  const top = head('Bot 团队', bots.length + ' 个 Bot · ' + running + ' 项工作进行中', action('＋ 新建 Bot','bot-new','','primary'));
  const cards = bots.map(bot => '<a href="#bot/' + encodeURIComponent(bot.id) +
    '" class="bot-card button"><span class="face ' + tone(bot) +
    '" aria-hidden="true"></span><strong>' + html(bot.name) + '</strong><span class="card-copy">' +
    html(bot.instructions || '工作说明尚未填写。') + '</span><span class="metadata"><span class="ellip">' +
    html(bot.model || '默认模型') + '</span><span>·</span><span>' + bot.skills.length + ' 技能</span></span></a>').join('');
  const welcome = '<section class="launch"><span class="face" aria-hidden="true"></span><div><h2>创建第一个 Bot</h2>' +
    '<p class="sub">从一个角色开始，为它选择模型、技能和工作说明。</p><div class="actions">' +
    action('使用编剧模板','bot-template','writer') + action('使用美术模板','bot-template','artist') +
    '</div></div></section>';
  return top + (cards ? '<div class="team-grid">' + cards + '</div>' : welcome) +
    '<div class="split">' + section('工作安排',taskRows([...tasks].reverse().slice(0,4)),'tasks') +
    section('最近运行',runRows(sortedRuns().slice(0,4)),'runs') + '</div>';
}
function sortedRuns() { return [...state.data.runs].sort((a,b) => b.createdAt.localeCompare(a.createdAt)); }
function profile(bot) {
  const {tasks,bindings} = state.data;
  const jobs = tasks.filter(t => t.botId === bot.id);
  const sessions = bindings.filter(b => b.botId === bot.id);
  const title = '<header class="page-head"><div class="profile"><span aria-hidden="true" class="face ' + tone(bot) +
    '"></span><div><h1 tabindex="-1">' + html(bot.name) + '</h1><p class="sub">' + html(bot.model || '默认模型') + '</p></div></div><div class="actions">' +
    action('编辑 Bot','bot-edit',bot.id) + action('＋ 安排工作','task-new',bot.id,'primary') + '</div></header>';
  const sessionRows = sessions.map(b => '<button type="button" class="row" data-action="resume-binding" data-id="' + html(b.id) + '"><span class="row-main"><strong>' +
    html(projectLabel(b)) + '</strong><span>' + html(b.cwd || '默认工作目录') + '</span></span><span>↗</span></button>').join('');
  return '<a class="crumb" href="#team">← Bot 团队</a>' + title +
    '<section class="sheet profile-description"><h2>工作说明</h2><p class="sub">' + html(bot.instructions || '尚未填写。') +
    '</p>' + (bot.skills.length ? '<div class="taglist">' + bot.skills.map(s => '<span class="chip">' + html(s) + '</span>').join('') + '</div>' : '') +
    '</section><section class="section"><div class="section-head"><h2>项目会话</h2>' + action('＋ 绑定项目','bind',bot.id) +
    '</div><div class="sheet">' + (sessionRows || empty('绑定工作目录后，可与这个 Bot 持续对话。')) + '</div></section>' +
    '<div class="split">' + section('工作安排', taskRows([...jobs].reverse())) +
    section('运行记录', runRows(sortedRuns().filter(r => r.botId === bot.id))) + '</div>';
}
function draw(navigate=false) {
  if (!state.paired) return;
  const active = document.activeElement?.closest('[data-action],a[href]');
  const focusKey = active && (active.dataset.action ?
    'button[data-action="' + CSS.escape(active.dataset.action) + '"][data-id="' + CSS.escape(active.dataset.id ?? '') + '"]' :
    'a[href="' + CSS.escape(active.getAttribute('href')) + '"]');
  const [view,id] = location.hash.slice(1).split('/');
  let tab = view;
  let page;
  if (view === 'tasks') {
    const {tasks,bots} = state.data;
    page = head('工作安排', tasks.length + ' 项工作', bots.length ?
      action('＋ 安排工作','task-new','','primary') : action('＋ 新建 Bot','bot-new','','primary')) +
      '<div class="sheet">' + taskRows([...tasks].reverse()) + '</div>';
  } else if (view === 'runs') {
    const runs = sortedRuns();
    page = head('运行记录', runs.length + ' 条记录') + '<div class="sheet">' + runRows(runs) + '</div>';
  } else {
    tab = 'team';
    const bot = view === 'bot' ? byId('bots',id) : null;
    page = bot ? profile(bot) : team();
  }
  $('content').innerHTML = page;
  document.querySelectorAll('.rail nav a').forEach(link => {
    if (link.getAttribute('href') === '#' + tab) link.setAttribute('aria-current','page');
    else link.removeAttribute('aria-current');
  });
  if (navigate) {
    window.scrollTo(0,0);
    $('content').querySelector('h1')?.focus({ preventScroll:true });
  } else if (focusKey && !document.contains(active)) {
    $('content').querySelector(focusKey)?.focus({ preventScroll:true });
  }
  forms.refreshDetail();
}
async function loadCatalog(cwd='', force=false) {
  if (!force && catalogPromise && cwd === catalogScope) return catalogPromise;
  catalogScope = cwd;
  const catalogRequest = api(wb + '/catalog' + (cwd ? '?cwd=' + encodeURIComponent(cwd) : ''));
  const projectsRequest = api('api/projects');
  const job = Promise.allSettled([catalogRequest,projectsRequest]).then(([catalog,projects]) => {
    if (!state.paired || job !== catalogPromise) return;
    if (catalog.status === 'fulfilled') state.catalog = catalog.value;
    if (projects.status === 'fulfilled') state.projects = projects.value.projects;
    state.catalogError = catalog.status === 'rejected' ? catalog.reason.message : '';
    state.projectsError = projects.status === 'rejected' ? projects.reason.message : '';
    if (!document.hidden) draw();
  });
  catalogPromise = job;
  return job;
}
async function refresh(force=false) {
  const token = ++version;
  pendingRefreshes++;
  try {
    const data = await api(wb);
    if (token !== version) return;
    const first = !state.paired;
    state.online = state.paired = true;
    $('shell').hidden = false;
    $('gate').hidden = true;
    $('offline').hidden = true;
    const next = JSON.stringify(data);
    state.data = data;
    if (next !== snapshot || first || force) {
      snapshot = next;
      draw();
    }
    if (first || force) { void loadCatalog('',force); void presence(); }
  } catch (error) {
    if (error.status === 401 || token !== version) return;
    state.online = false;
    if (!state.paired) gate(false,error.message);
    else {
      $('offline').hidden = false;
      $('offline').querySelector('span').textContent = '连接中断，正在重试。' + error.message;
    }
  } finally { pendingRefreshes--; }
}
async function presence() {
  if (!state.paired || document.hidden) return;
  try {
    const r = await api('api/presence','POST',{ viewId, sequence:++seq, online:true });
    if (r.computerName) $('device-name').textContent = r.computerName;
  } catch { /* Workbench polling handles disconnects. */ }
}
const forms = createForms({state,html,api,wb,idPath,chat,byId,botName,projectLabel,scheduleLabel,dateTime,statuses,action,toast,refresh,loadCatalog});
document.addEventListener('click', event => {
  const el = event.target.closest('button[data-action]');
  if (!el) return;
  const {action:name,id} = el.dataset;
  if (name === 'settings') return $('settings').showModal();
  if (name === 'refresh') return void refresh(true);
  if (name === 'close') return $('dialog').close();
  if (name === 'bot-template') return forms.openBot(null,roleTemplates[id]);
  if (name === 'bot-new') return forms.openBot();
  if (name === 'bot-edit') return forms.openBot(byId('bots',id));
  if (name === 'task-new') return forms.openTask(null,id);
  if (name === 'bind') return forms.openBinding(id);
  if (name === 'task') return forms.showTask(id);
  if (name === 'run') return forms.showRun(id);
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
$('date').textContent = new Intl.DateTimeFormat('zh-CN',{month:'long',day:'numeric',weekday:'long'}).format(new Date());
window.addEventListener('hashchange',() => draw(true));
window.addEventListener('online', () => refresh(true));
window.addEventListener('pageshow', event => { if (event.persisted) void refresh(true); });
document.addEventListener('visibilitychange',() => {
  if (!document.hidden) { if (!pendingRefreshes) void refresh(); void presence(); }
});
setInterval(() => { if (!document.hidden && state.paired && !pendingRefreshes) void refresh(); },4500);
setInterval(presence,10000);
if (remote && 'serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
void refresh();
