import { locale, t } from './i18n.js';
import { messageMarkdown } from './message-markdown.mjs';
import { stripMemoryBlocks } from './memory-protocol.mjs';
import { insertSwarmCommand, workspaceNav } from './workspace.js';
import { avatarBackground, setAvatarBackground } from './avatar-presets.js';
import { effortLabel, orderedEfforts } from './reasoning-effort.js';

const $ = (id) => document.getElementById(id);
workspaceNav('chat');
let markdown;
let markdownRequest;
const renderedMessages = new WeakMap();
const modelChoices = new Map();
const listPagination = $('list-pagination');
const imageLimit = 3 * 1024 * 1024;
const imageType = /^image\/(jpeg|png|webp)$/;
const messageClock = new Intl.DateTimeFormat(locale, {
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const messageDateTime = new Intl.DateTimeFormat(locale, {
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});
const params = new URLSearchParams(location.search);
const isId = value => /^(?:agy-)?[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value || '');
const sourceRun = isId(params.get('run')) ? params.get('run') : null;
const sourceThread = params.get('thread');
const engineNames = { codex: 'Codex', antigravity: 'Antigravity' };
const engineForThread = id => id?.startsWith('agy-') ? 'antigravity' : 'codex';
function engineForLocation() {
  const query = new URLSearchParams(location.search);
  const id = query.get('thread');
  return isId(id) ? engineForThread(id) : query.get('engine') === 'antigravity' ? 'antigravity' : 'codex';
}
function chatUrl(engine, thread, run) {
  const query = new URLSearchParams();
  if (engine === 'antigravity') query.set('engine', engine);
  if (thread) query.set('thread', thread);
  if (run) query.set('run', run);
  return location.pathname + (query.size ? '?' + query : '');
}
const state = {
  engine: engineForLocation(), archived: false, threads: [], projects: { codex: [], antigravity: [] },
  workspace: '', wslWorkspaces: [], selected: null, turns: [], bot: null, hasModelOptions: null,
  currentModelName: '', supportsImages: null, permissionSending: null,
  cursor: null, events: null, reconnect: null, run: null, selection: 0, refreshing: 0, conversationRequest: null,
  sending: false, stopping: false, steered: false, chatLoading: false, readingImages: false, attachments: [],
  listCursor: null, listLoaded: false, listHeadBoundary: null, listTailBoundary: null,
};
const isRunning = (run) => run?.status === 'starting' || run?.status === 'inProgress';
const selectedArchived = () => state.selected?.archived ?? state.archived;
const selectedAntigravity = () => state.engine === 'antigravity';
const canAttachImage = () => !selectedAntigravity() || (state.supportsImages ?? state.selected?.supportsImages) === true;
const projectsPath = engine => '/api/projects' + (engine === 'antigravity' ? '?engine=antigravity' : '');
const threadPath = (id, action = '') => '/api/threads/' + id + (action ? '/' + action : '');
const remotePage = location.pathname.startsWith('/link/');
const desktopPage = navigator.userAgent.includes('PipDesktop/1.0');
const canChoosePermission = desktopPage && !remotePage;
let connectionRetry;
const viewId = [...crypto.getRandomValues(new Uint8Array(12))]
  .map((byte) => byte.toString(16).padStart(2, '0')).join('');
const draftPrefix = 'pip.draft:' + location.pathname.replace(/chat$/, '') + ':';
const memoryDrafts = new Map();
const sendingThreads = new Set();
function readDraft(id) {
  if (memoryDrafts.has(id)) return memoryDrafts.get(id);
  try { return localStorage.getItem(draftPrefix + id) ?? ''; } catch { return ''; }
}
function writeDraft(id, value) {
  const hadText = Boolean(readDraft(id).trim());
  try {
    if (value) localStorage.setItem(draftPrefix + id, value);
    else localStorage.removeItem(draftPrefix + id);
    memoryDrafts.delete(id);
  } catch { memoryDrafts.set(id, value); }
  if (hadText !== Boolean(value.trim())) renderList();
}
window.addEventListener('storage', ({ key }) => {
  if (key === null || key.startsWith(draftPrefix)) renderList();
});
$('message').addEventListener('input', () => {
  if (state.selected) writeDraft(state.selected.id, $('message').value);
});
let sequence = 0;
let presenceTimer;
let computerName = '';
let projectLoad = 0;
let modelLoad = 0;
const imageCacheLimit = 32 * 1024 * 1024;
const cachedImages = new Map();
const pendingImages = new Map();
let cachedImageBytes = 0;
let imageRequests = new AbortController();

function clearImageCache() {
  imageRequests.abort();
  imageRequests = new AbortController();
  pendingImages.clear();
  cachedImages.clear();
  cachedImageBytes = 0;
}

async function downloadImage(src, signal) {
  const response = await fetch(src, { signal });
  if (!response.ok) throw new Error('Image request failed: ' + response.status);
  const blob = await response.blob();
  if (!blob.size || !/^image\/(jpeg|png|gif|webp)$/i.test(blob.type)) throw new Error('Invalid image response');
  const data = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  // Budget for the encoded string, including browsers using two bytes per character.
  const bytes = data.length * 2;
  if (!signal.aborted && bytes <= imageCacheLimit) {
    while (cachedImageBytes + bytes > imageCacheLimit || cachedImages.size >= 256) {
      const oldest = cachedImages.keys().next().value;
      cachedImageBytes -= cachedImages.get(oldest).length * 2;
      cachedImages.delete(oldest);
    }
    cachedImages.set(src, data);
    cachedImageBytes += bytes;
  }
  return data;
}

async function loadMessageImage(image, src) {
  if (!src.startsWith('./api/images/')) {
    image.src = src;
    return;
  }
  image.addEventListener('error', () => {
    const invalid = cachedImages.get(src);
    if (invalid && image.getAttribute('src') === invalid) {
      cachedImageBytes -= invalid.length * 2;
      cachedImages.delete(src);
    }
  }, { once: true });
  const cached = cachedImages.get(src);
  if (cached) {
    cachedImages.delete(src);
    cachedImages.set(src, cached);
    image.src = cached;
    return;
  }
  const signal = imageRequests.signal;
  try {
    let request = pendingImages.get(src);
    if (!request) {
      request = downloadImage(src, signal).finally(() => {
        if (!signal.aborted) pendingImages.delete(src);
      });
      pendingImages.set(src, request);
    }
    const data = await request;
    if (!signal.aborted) image.src = data;
  } catch {
    if (!signal.aborted) image.dispatchEvent(new Event('error'));
  }
}

const thumbnailObserver = typeof IntersectionObserver === 'function' ? new IntersectionObserver((entries) => {
  if (document.hidden) return;
  for (const { target, isIntersecting } of entries) {
    if (!isIntersecting || !target.isConnected) continue;
    thumbnailObserver.unobserve(target);
    const image = target.querySelector('img[data-thumbnail]');
    if (image) {
      void loadMessageImage(image, image.dataset.thumbnail);
      delete image.dataset.thumbnail;
    }
  }
}, { root: $('transcript'), rootMargin: '96px 0px' }) : null;

async function api(path, data, signal) {
  const response = await fetch("." + path, data === undefined ? { signal } : {
    method: 'POST',
    signal,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
  const result = await response.json();
  signal?.throwIfAborted();
  if (!response.ok) {
    if (response.status === 401 && path !== '/api/pair') showGate();
    const error = new Error(t(result.error) || t('操作失败，请再试一次。'));
    error.status = response.status;
    error.code = result.code;
    throw error;
  }
  return result;
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.classList.add('icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(svg.namespaceURI, 'use');
  use.setAttribute('href', './icons.svg#' + name);
  svg.append(use);
  return svg;
}

function wslDistroOf(path) {
  const match = /^[\\/]{2}wsl(?:\.localhost|\$)[\\/]([^\\/]+)/i.exec((path || '').trim());
  return match ? match[1] : '';
}

function folderName(path) {
  const name = path?.split(/[\\/]/).filter(Boolean).at(-1);
  const distro = wslDistroOf(path);
  if (distro) return 'WSL (' + distro + ')' + (name && name.toLowerCase() !== distro.toLowerCase() ? ' · ' + name : '');
  return name ?? t('本机');
}

function rowDate(timestamp) {
  const date = new Date(timestamp * 1000);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat(locale, date.toDateString() === new Date().toDateString()
    ? { hour: '2-digit', minute: '2-digit', hour12: false }
    : { month: 'numeric', day: 'numeric' }).format(date);
}

function setThreadRun(run) {
  state.run = run;
  const thread = state.threads.find(entry => entry.id === state.selected?.id);
  if (!thread || !run) return;
  const running = isRunning(run);
  const needsAttention = running && (selectedAntigravity() ? Boolean(run.permission) : Boolean(thread.needsAttention));
  if ((thread.status === 'active') === running && Boolean(thread.needsAttention) === needsAttention) return;
  thread.needsAttention = needsAttention;
  thread.status = running ? 'active' : 'idle';
  renderList();
}

const projectExpansion = new Map();
const grouping = $('thread-grouping');
try { grouping.value = localStorage.getItem('pip.threadGrouping') === 'status' ? 'status' : 'project'; } catch {}
grouping.addEventListener('change', () => {
  try { localStorage.setItem('pip.threadGrouping', grouping.value); } catch {}
  renderList();
});

function projectPath(path) {
  const value = (path || '').replaceAll('\\', '/').replace(/\/+$/, '');
  const wsl = /^\/\/wsl(?:\.localhost|\$)\/([^/]+)(\/.*)?$/i.exec(value);
  if (wsl) return '//wsl.localhost/' + wsl[1].toLowerCase() + (wsl[2] || '');
  return /^[A-Za-z]:/.test(value) ? value.toLowerCase() : value;
}

function renderList() {
  const focused = document.activeElement?.dataset;
  const scroller = $('threads');
  const scrollTop = scroller.scrollTop;
  const top = scroller.getBoundingClientRect().top;
  const anchor = [...scroller.querySelectorAll('[data-thread-id], [data-project-key]')]
    .find(node => node.getClientRects().length && node.getBoundingClientRect().bottom > top);
  const anchorTop = anchor?.getBoundingClientRect().top;
  const query = $('thread-search').value.trim().toLocaleLowerCase();
  const projects = state.projects[state.engine];
  const groups = new Map();
  const byStatus = grouping.value === 'status';
  if (byStatus) {
    for (const label of [t('等你处理'), t('进行中'), t('最近会话')]) groups.set(label, { label, threads: [] });
  }
  const ordered = [...state.threads].sort((left, right) =>
    right.updatedAt - left.updatedAt || left.id.localeCompare(right.id));
  for (const thread of ordered) {
    const cwd = projectPath(thread.cwd);
    const project = thread.projectId ? projects.find(p => p.id === thread.projectId) :
      projects.find(p => cwd && p.roots?.some(root => projectPath(root) === cwd));
    const id = project?.id || thread.projectId || '';
    const label = project?.name || (id ? folderName(thread.cwd) : t('未分组'));
    const key = byStatus ? (thread.needsAttention ? t('等你处理') : thread.status === 'active' ? t('进行中') : t('最近会话')) : id;
    if (![label, thread.title, thread.cwd, thread.botName].join(' ').toLocaleLowerCase().includes(query)) continue;
    if (!groups.has(key)) groups.set(key, { label, threads: [] });
    groups.get(key).threads.push({ thread, project, projectLabel: label });
  }
  const nodes = [];
  let restoreFocus;
  for (const [id, { label, threads }] of groups) {
    if (!threads.length) continue;
    const key = JSON.stringify([state.engine, state.archived, grouping.value, id]);
    const group = element('details', 'thread-group');
    group.open = Boolean(query) || (projectExpansion.get(key) ?? (byStatus || threads.some(t => t.thread.id === state.selected?.id)));
    const summary = element('summary', 'thread-group-heading');
    summary.dataset.projectKey = key;
    summary.append(element('span', 'group-name', label), element('span', 'group-count', threads.length));
    summary.addEventListener('click', () => { projectExpansion.set(key, !group.open); });
    group.append(summary);
    if (focused?.projectKey === key) restoreFocus = summary;
    for (const { thread, project, projectLabel } of threads) {
      const button = element('button', 'thread');
      button.type = 'button';
      button.dataset.threadId = thread.id;
      button.setAttribute('aria-current', String(state.selected?.id === thread.id));
      const title = element('span', 'thread-title', thread.title);
      if (readDraft(thread.id).trim()) title.prepend(element('span', 'thread-draft', t('草稿')));
      const sub = element('span', 'thread-sub');
      const context = [thread.botName, byStatus && project && projectLabel,
        (!project || project.roots?.length > 1) && thread.cwd && folderName(thread.cwd)].filter(Boolean).join(' · ');
      if (context) {
        const meta = element('span', 'thread-project', context);
        meta.title = [context, thread.cwd].filter(Boolean).join(' · ');
        sub.append(meta);
      }
      sub.append(element('time', '', rowDate(thread.updatedAt)));
      if (thread.status === 'active') {
        sub.append(element('span', 'thread-running', thread.needsAttention ? t('待处理') : t('执行中')));
      }
      const arrow = icon('chevron-right');
      arrow.classList.add('thread-chevron');
      button.append(title, sub, arrow);
      group.append(button);
      if (focused?.threadId === thread.id) restoreFocus = button;
    }
    nodes.push(group);
  }
  const unfinished = !state.listLoaded || state.listCursor;
  const empty = query ? (unfinished ? ($('list-error').textContent ? t('搜索尚未完成，请重试加载。') : t('正在查找历史会话…')) : t('没有匹配的会话')) :
    !state.listLoaded ? t('正在加载会话…') : state.archived ? t('暂无归档会话') :
    selectedAntigravity() ? t('暂无 Antigravity CLI（agy）会话。桌面版会话独立存储，不在此列表。') : t('暂无会话');
  scroller.replaceChildren(...(nodes.length ? nodes : [element('p', 'empty', empty)]), listPagination);
  scroller.scrollTop = scrollTop;
  if (anchor) {
    const replacement = [...scroller.querySelectorAll('[data-thread-id], [data-project-key]')].find(node =>
      anchor.dataset.threadId ? node.dataset.threadId === anchor.dataset.threadId : node.dataset.projectKey === anchor.dataset.projectKey);
    if (replacement?.getClientRects().length) scroller.scrollTop += replacement.getBoundingClientRect().top - anchorTop;
  }
  restoreFocus?.focus({ preventScroll: true });
  renderListStatus();
}

let listPending = false;
let listRequest;
let listLoadTimer;
let searchTimer;
const listCursors = new Set();

function renderListStatus() {
  const query = $('thread-search').value.trim();
  const error = $('list-error').textContent;
  const more = Boolean(state.listCursor) || !state.listLoaded || Boolean(error);
  $('threads').setAttribute('aria-busy', String(listPending));
  $('list-more').hidden = listPending || !more;
  $('list-more').textContent = error ? t('重试加载') : query ? t('继续搜索') : t('加载更多');
  $('list-status').textContent = listPending ? (query ? t('正在搜索历史会话…') : t('正在加载会话…')) :
    error ? (query ? t('搜索尚未完成') : '') : query && more ? t('正在搜索历史会话…') :
    !more && state.threads.length ? (query ? `${t("已搜索")} ${state.threads.length} ${t("条会话")}` : t('已显示全部会话')) : '';
}

function cancelListRequest() {
  if (listRequest) {
    listRequest.controller.abort();
    clearTimeout(listRequest.timer);
    listRequest = null;
  }
  clearTimeout(listLoadTimer);
  listPending = false;
  state.refreshing++;
}

function beginListRequest() {
  cancelListRequest();
  const controller = new AbortController();
  const request = { controller, seq: state.refreshing };
  resetListTimeout(request);
  listRequest = request;
  listPending = true;
  $('list-error').textContent = '';
  renderListStatus();
  return request;
}

function resetListTimeout(request) {
  clearTimeout(request.timer);
  request.timer = setTimeout(() => request.controller.abort(new Error(t('加载会话超时，请重试。'))), 20000);
}

function threadListPath(cursor) {
  const query = new URLSearchParams({ paged: '1', limit: '50' });
  if (state.archived) query.set('archived', '1');
  if (selectedAntigravity()) query.set('engine', state.engine);
  if (cursor) query.set('cursor', cursor);
  return '/api/threads?' + query;
}

function nextListCursor(result, seen) {
  const cursor = result.cursor ?? null;
  if (cursor && (typeof cursor !== 'string' || seen.has(cursor))) throw new Error(t('会话分页没有前进，请刷新列表。'));
  if (cursor) seen.add(cursor);
  return cursor;
}

function finishListRequest(request) {
  clearTimeout(request.timer);
  if (request.seq !== state.refreshing) return;
  listRequest = null;
  listPending = false;
  renderListStatus();
  scheduleListLoad();
}

function scheduleListLoad() {
  clearTimeout(listLoadTimer);
  listLoadTimer = setTimeout(() => {
    if (document.hidden || $('app').hidden || listPending || !state.listCursor || $('list-error').textContent) return;
    const searching = Boolean($('thread-search').value.trim());
    const scroller = $('threads');
    const visible = scroller.getClientRects().length &&
      listPagination.getBoundingClientRect().top < scroller.getBoundingClientRect().bottom + 100;
    if (searching || visible) void loadMoreThreads().catch(() => {});
  }, 50);
}

async function refreshList(background = false, full = false) {
  if (background && (listPending || $('thread-search').value.trim())) return;
  const request = beginListRequest();
  const { seq, controller } = request;
  const previous = new Map(state.threads.map(thread => [thread.id, thread]));
  const seen = new Set();
  const entries = new Map();
  let cursor = null;
  let boundary = null;
  let headBoundary = null;
  try {
    const engine = state.engine;
    const [result, catalog] = await Promise.all([
      api(threadListPath(), undefined, controller.signal),
      background && state.projects[engine].length ? null : api(projectsPath(engine), undefined, controller.signal).catch(() => null),
    ]);
    if (seq !== state.refreshing) return;
    let page = result;
    do {
      for (const thread of page.threads) entries.set(thread.id, thread);
      cursor = nextListCursor(page, seen);
      if (Number.isFinite(page.boundaryUpdatedAt)) boundary = page.boundaryUpdatedAt;
      headBoundary ??= boundary;
      // Cross the previous head's timestamp, including ties. An old draft or a
      // recently updated thread at the top cannot hide intervening new threads.
      const bridgeNewThreads = state.listLoaded && state.listHeadBoundary !== null &&
        (boundary === null || boundary >= state.listHeadBoundary);
      const rebuildLoaded = full && (!state.listCursor || entries.size < previous.size);
      if (!cursor || !(full ? rebuildLoaded : bridgeNewThreads)) break;
      resetListTimeout(request);
      page = await api(threadListPath(cursor), undefined, controller.signal);
      if (seq !== state.refreshing) return;
    } while (cursor);
    if (catalog) state.projects[engine] = catalog.projects;
    state.workspace = result.workspace;
    state.wslWorkspaces = result.wslWorkspaces || [];
    $('list-error').textContent = '';
    if (!full && state.listLoaded && cursor && boundary !== null && state.listTailBoundary !== null && boundary > state.listTailBoundary) {
      // Replace the refreshed range so externally archived/deleted rows vanish;
      // keep older pages and their continuation when they are beyond this range.
      const older = new Map([...previous].filter(([, thread]) => thread.updatedAt <= boundary));
      for (const [id, thread] of entries) older.set(id, thread);
      state.threads = [...older.values()];
    } else {
      state.threads = [...entries.values()];
      state.listCursor = cursor;
      state.listTailBoundary = boundary;
      listCursors.clear();
      for (const value of seen) listCursors.add(value);
    }
    state.listHeadBoundary = headBoundary;
    state.listLoaded = true;
    renderList();
  } catch (error) {
    if (seq !== state.refreshing || error.name === 'AbortError') return;
    $('list-error').textContent = error.message;
    renderList();
    throw error;
  } finally {
    finishListRequest(request);
  }
}

async function loadMoreThreads() {
  if (listPending || !state.listCursor) return;
  const cursor = state.listCursor;
  const request = beginListRequest();
  try {
    const result = await api(threadListPath(cursor), undefined, request.controller.signal);
    if (request.seq !== state.refreshing) return;
    const next = nextListCursor(result, listCursors);
    const entries = new Map(state.threads.map(thread => [thread.id, thread]));
    for (const thread of result.threads) entries.set(thread.id, thread);
    state.threads = [...entries.values()];
    state.listCursor = next;
    if (Number.isFinite(result.boundaryUpdatedAt)) {
      state.listTailBoundary = result.boundaryUpdatedAt;
      state.listHeadBoundary ??= result.boundaryUpdatedAt;
    }
    renderList();
  } catch (error) {
    if (request.seq !== state.refreshing || error.name === 'AbortError') return;
    $('list-error').textContent = error.message;
    renderList();
    throw error;
  } finally {
    finishListRequest(request);
  }
}

function showGate() {
  cancelListRequest();
  clearTimeout(connectionRetry);
  connectionRetry = undefined;
  clearImageCache();
  setComputerName('');
  $('pair-instructions').textContent = desktopPage ? t('请从 Pip 菜单选择「重新连接工作台」。') :
    remotePage ? t('请在电脑控制面板打开远程访问，生成二维码并用这部手机扫码。') :
      t('输入电脑上的 Pip 显示的 8 位配对码。');
  const needsPin = !desktopPage && !remotePage;
  for (const item of $('pair-form').querySelectorAll('label,input,button')) item.hidden = !needsPin;
  clearInterval(presenceTimer);
  presenceTimer = undefined;
  clearSelection();
  document.querySelectorAll('dialog[open]').forEach((dialog) => dialog.close());
  $('app').hidden = true;
  $('chat-shell').hidden = true;
  $('gate').hidden = false;
}

function showApp() {
  $('gate').hidden = true;
  $('app').hidden = false;
  $('chat-shell').hidden = false;
  startPresence();
  updateListControls();
  const thread = new URLSearchParams(location.search).get('thread');
  if (isId(thread) && !history.state?.chatThread && !history.state?.codexThread) {
    history.replaceState(null, '', chatUrl(state.engine));
    void openThread({ id: thread, title: '' });
  } else {
    restoreRoute();
  }
}

function updateChatLocation() {
  const cwd = state.selected?.cwd || '';
  const project = state.bot && state.projects[state.engine].find(({ id }) => id === state.selected?.projectId);
  const folder = state.bot && cwd ? `${t('工作目录')} ` + cwd : cwd;
  $('cwd').textContent = project ? [`${t('项目')} ` + project.name, folder].filter(Boolean).join(' · ') : folder;
  $('cwd').title = $('cwd').textContent;
}

const planForm = $('plans-form');
function selectPlan() {
  const plan = state.plans.find(item => item.id === planForm.elements.plan.value);
  if (!plan) return;
  const daily = plan.schedule.kind === 'daily';
  const input = planForm.elements.time;
  input.type = daily ? 'time' : 'datetime-local';
  if (daily) input.value = plan.schedule.time;
  else {
    const date = new Date(plan.schedule.at);
    input.value = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0,16);
  }
  $('plans-zone').textContent = daily ? t('每天按运行 Pip 的电脑时区执行。') : t('按当前设备的本地时间填写。');
  input.defaultValue = input.value;
  planForm.elements.enabled.checked = plan.enabled;
}
$('thread-plans').onclick = () => {
  planForm.elements.plan.replaceChildren(...state.plans.map(plan => new Option(plan.title,plan.id)));
  $('plans-error').textContent = '';
  selectPlan();
  $('plans-dialog').showModal();
};
planForm.elements.plan.onchange = selectPlan;
$('plans-close').onclick = () => $('plans-dialog').close();
planForm.onsubmit = async event => {
  event.preventDefault();
  const plan = state.plans.find(item => item.id === planForm.elements.plan.value);
  if (!plan) return;
  const selection = state.selection;
  const button = event.submitter;
  const input = planForm.elements.time;
  const schedule = plan.schedule.kind === 'daily' ? {kind:'daily',time:input.value} :
    {kind:'once',at:new Date(input.value).toISOString()};
  const enabled = planForm.elements.enabled.checked;
  button.disabled = true;
  try {
    const response = await fetch('./api/workbench/tasks/' + encodeURIComponent(plan.id),{
      method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify(
        input.value === input.defaultValue ? {enabled} : {schedule,enabled})
    });
    const saved = await response.json();
    if (selection !== state.selection) return;
    if (!response.ok) throw Error(t(saved.error) || t('计划保存失败。'));
    state.plans = state.plans.map(item => item.id === plan.id ? saved : item);
    $('plans-dialog').close();
  } catch (error) {
    if (selection === state.selection) $('plans-error').textContent = error.message;
  } finally { button.disabled = false; }
};
function updateChatContext() {
  $('thread-plans').hidden = !state.plans?.length;
  const run = state.selected?.id === sourceThread ? sourceRun : null;
  const bot = state.bot;
  const botName = $('chat-bot-name');
  const returnRun = $('return-run');
  const returnBot = $('return-bot');
  $('chat-context').hidden = !run && !bot;
  botName.hidden = !bot;
  const avatarPath = /^\/api\/images\/[a-f0-9]{64}\.webp$/.test(bot?.avatarUrl) ? bot.avatarUrl : '';
  const background = avatarBackground(bot?.avatarBackground);
  if (bot && (botName.title !== bot.name || botName.dataset.avatar !== avatarPath || botName.dataset.avatarBackground !== background)) {
    const avatar = element('span', 'chat-bot-avatar');
    avatar.setAttribute('aria-hidden', 'true');
    setAvatarBackground(avatar, background);
    const fallback = icon('robot');
    avatar.append(fallback);
    if (avatarPath) {
      const image = element('img');
      image.alt = '';
      image.hidden = true;
      image.addEventListener('load', () => {
        fallback.setAttribute('hidden', '');
        image.hidden = false;
      }, { once: true });
      image.src = '.' + avatarPath;
      avatar.append(image);
    }
    botName.replaceChildren(avatar, element('span', 'chat-bot-label', `${t('伙伴 ·')} ` + bot.name));
    botName.title = bot.name;
    botName.dataset.avatar = avatarPath;
    botName.dataset.avatarBackground = background;
  }
  returnRun.hidden = !run;
  if (run) returnRun.href = './#runs/' + encodeURIComponent(run);
  else returnRun.removeAttribute('href');
  returnBot.hidden = !bot || Boolean(run);
  if (bot && !run) returnBot.href = './#bot/' + encodeURIComponent(bot.id);
  else returnBot.removeAttribute('href');
}

function setComputerName(name) {
  computerName = name;
  $('workspace-device').textContent = name || t('本机服务');
  $('workspace-device').title = name;
}

function heartbeat() {
  if (document.hidden || $('app').hidden) return;
  const sent = ++sequence;
  void api('/api/presence', { viewId, sequence: sent, online: true }).then(({ computerName: name }) => {
    if (!$('app').hidden && sent === sequence && typeof name === 'string' && name !== computerName)
      setComputerName(name);
  }).catch(() => {});
}

function startPresence() {
  if (presenceTimer || $('app').hidden) return;
  heartbeat();
  presenceTimer = setInterval(heartbeat, 6_000);
}

function renderPermission(permission) {
  const row = $('agy-permission');
  const buttons = $('agy-permission-options');
  row.hidden = !permission;
  if (row.dataset.requestId !== (permission?.id ?? '')) {
    row.dataset.requestId = permission?.id ?? '';
    $('agy-permission-title').textContent = permission?.title || t('Antigravity 请求权限');
    const details = canChoosePermission ? permission?.details : '';
    $('agy-permission-details').textContent = details || '';
    $('agy-permission-details').hidden = !details;
    $('agy-permission-instructions').textContent = canChoosePermission ? t('请选择本次工具调用的权限。') :
      t('请在运行 Pip 的电脑上打开这条会话，处理本次权限请求。');
    const choices = canChoosePermission ? (permission?.options ?? []).map(({ id, kind }) => {
      const allow = kind === 'allow_once';
      const button = element('button', allow ? 'primary' : 'secondary', allow ? t('允许一次') : t('拒绝一次'));
      button.type = 'button';
      button.dataset.optionId = id;
      return button;
    }) : [];
    buttons.replaceChildren(...choices);
  }
  for (const button of buttons.children) button.disabled = state.permissionSending === permission?.id;
}

function renderChat(scrollDown = false) {
  if (!state.selected) return;
  const historyUnavailable = state.chatLoading || !$('retry-history').hidden;
  $('title').textContent = state.selected.title;
  updateChatLocation();
  updateChatContext();
  const antigravity = selectedAntigravity();
  const actor = state.bot?.name || engineNames[state.engine];
  const choice = modelChoices.get(state.selected.id);
  const model = choice?.name || state.bot?.model || state.currentModelName || state.selected.model;
  const modelId = choice?.id || state.bot?.model || state.selected.model;
  const effort = choice?.effort || ((!choice?.id || choice.id === state.bot?.model) && state.bot?.effort) ||
    (modelId === state.selected.model && state.selected.effort);
  const modelButton = $('choose-model');
  modelButton.replaceChildren(element('span', 'chat-model-name', model || t('模型')));
  if (effort) modelButton.append(element('span', 'chat-effort', effortLabel(effort)));
  const modelSummary = [model, effort && t('推理等级') + effortLabel(effort)].filter(Boolean).join('，');
  modelButton.title = t('选择下一轮模型') + (modelSummary ? `${t('，当前选择')} ` + modelSummary : '');
  modelButton.setAttribute('aria-label', modelButton.title);
  modelButton.hidden = selectedArchived() || (antigravity && state.hasModelOptions === false);
  modelButton.disabled = historyUnavailable || state.sending || (antigravity && state.hasModelOptions === null);
  $('agy-model-status').hidden = !antigravity || state.hasModelOptions !== false;
  $('actions').hidden = antigravity;
  $('older').hidden = !state.cursor || state.chatLoading;
  const busy = isRunning(state.run) || state.sending;
  const status = state.run;
  const canSteer = !antigravity && status?.status === 'inProgress' && Boolean(status.turnId);
  const permission = antigravity && isRunning(status) ? status.permission : null;
  $('run-status').textContent = t(status?.error) || (permission ? t('等待 Antigravity 权限确认') : '') || t(status?.notice) ||
    (antigravity && isRunning(status) && status.progress) ||
    (busy ? (status?.status === 'starting' ? `${t('正在连接')} ` + engineNames[state.engine] + '…' :
      (state.steered ? t('已提交补充指令，') : '') + actor + ` ${t('正在处理…')}`) :
      status?.status === 'interrupted' ? t('本轮已停止，可在这条会话继续发送。') : '');
  $('run-status').hidden = !$('run-status').textContent;
  $('run-status').classList.toggle('working', busy);
  $('composer').hidden = selectedArchived();
  $('swarm-tools').hidden = !antigravity || historyUnavailable || !state.selected.availableCommands?.includes('swarm');
  $('insert-swarm').disabled = state.sending;
  $('archived-note').hidden = !selectedArchived();
  const sendLabel = state.sending ? t('发送中') : canSteer ? t('补充') : t('发送');
  const showSendIcon = !state.sending && !canSteer;
  $('send-label').textContent = sendLabel;
  $('send-label').hidden = showSendIcon;
  $('send-icon').toggleAttribute('hidden', !showSendIcon);
  $('send').setAttribute('aria-label', sendLabel);
  $('send').classList.toggle('send-arrow', showSendIcon);
  $('send').disabled = historyUnavailable || state.sending || state.stopping || state.readingImages || (busy && !canSteer);
  $('attach-image').disabled = historyUnavailable || state.sending || state.readingImages || state.attachments.length >= 3;
  $('attach-image').hidden = !canAttachImage();
  const messageLabel = canSteer ? t('补充本轮指令') : `${t('发送消息给')} ` + actor;
  $('message').placeholder = messageLabel;
  $('message').setAttribute('aria-label', messageLabel);
  $('stop').hidden = !isRunning(status);
  $('stop').disabled = !status?.turnId || !isRunning(status) || state.stopping;
  $('run-row').hidden = $('run-status').hidden && $('stop').hidden;
  renderPermission(permission);

  const scroller = $('transcript');
  const nearEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 90;
  const messages = state.turns.flatMap((turn) => turn.messages);
  const saved = state.turns.find((turn) => turn.id === status?.turnId);
  if (status && (!saved || saved.status === 'inProgress' || isRunning(status))) {
    const ids = new Set(messages.map((message) => message.id));
    if ((status.prompt || status.images?.length) && !saved?.messages.some((message) => message.role === 'user') &&
        !status.messages.some((message) => message.role === 'user')) {
      messages.push({ role: 'user', text: status.prompt, images: status.images, timestamp: status.promptTimestamp });
    }
    for (const message of status.messages) {
      if (ids.has(message.id)) {
        const existing = messages.findIndex((entry) => entry.id === message.id);
        const savedMessage = messages[existing];
        messages[existing] = (message.timestamp == null || message.approximateTime) &&
          savedMessage.timestamp != null && !savedMessage.approximateTime
          ? { ...message, timestamp: savedMessage.timestamp, approximateTime: false }
          : message;
      } else {
        messages.push(message);
      }
    }
  }
  const nodes = messages.map(message => renderMessage(message, actor));
  $('messages').replaceChildren(...(nodes.length ? nodes
    : [element('p', 'empty', state.chatLoading ? t('正在读取会话…') : historyUnavailable ? t('未能读取会话') : t('还没有消息'))]));
  if (scrollDown || nearEnd) scroller.scrollTop = scroller.scrollHeight;
  watchThumbnails();
}

function watchThumbnails() {
  thumbnailObserver?.disconnect();
  if (document.hidden) return;
  for (const image of $('messages').querySelectorAll('img[data-thumbnail]')) {
    if (thumbnailObserver) {
      thumbnailObserver.observe(image.parentElement);
    } else {
      image.loading = 'lazy';
      image.src = image.dataset.thumbnail;
      delete image.dataset.thumbnail;
    }
  }
}

function openOriginal(src, alt) {
  const dialog = $('image-dialog');
  const status = $('image-viewer-status');
  const image = element('img');
  image.alt = alt;
  image.decoding = 'async';
  image.hidden = true;
  status.textContent = t('正在加载原图…');
  image.addEventListener('load', () => {
    if (!image.isConnected) return;
    image.hidden = false;
    status.textContent = '';
  }, { once: true });
  image.addEventListener('error', () => {
    if (image.isConnected) status.textContent = t('原图加载失败，请关闭后重试。');
  }, { once: true });
  $('image-viewer-body').replaceChildren(image);
  dialog.showModal();
  void loadMessageImage(image, src);
}

function messageImage(src, alt = t('消息图片')) {
  const stored = /^\/api\/images\/[a-f0-9]{64}\.(jpeg|png|webp|gif)$/.test(src);
  if (!stored && src !== '/pip.png' && !/^data:image\/(jpeg|png|webp);base64,/.test(src)) {
    return element('span', '', alt);
  }
  if (src.startsWith('/')) src = '.' + src;
  const button = element('button', 'secondary message-media');
  button.type = 'button';
  button.setAttribute('aria-label', t('查看原图：') + alt);
  const label = element('span', '', t('查看原图'));
  const image = element('img', 'message-image');
  image.alt = '';
  image.decoding = 'async';
  image.hidden = true;
  const thumbnail = stored ? src + '?thumbnail=1' : src;
  image.dataset.thumbnail = thumbnail;
  let retried = false;
  image.addEventListener('error', () => {
    label.textContent = t('预览加载失败，点此查看原图');
    if (!stored || retried) return;
    retried = true;
    setTimeout(() => {
      image.dataset.thumbnail = thumbnail;
      if (image.isConnected) watchThumbnails();
    }, 1000);
  });
  image.addEventListener('load', () => {
    image.hidden = false;
    label.hidden = true;
  }, { once: true });
  button.append(label, image);
  button.addEventListener('click', (event) => {
    event.preventDefault();
    openOriginal(src, alt);
  });
  return button;
}

function renderMarkdown(content, text, imageSources) {
  const apply = () => {
    const template = document.createElement('template');
    template.innerHTML = markdown.render(text);
    const images = template.content.querySelectorAll('img');
    for (const link of template.content.querySelectorAll('a[href]')) {
      const href = link.getAttribute('href');
      if (imageSources && Object.hasOwn(imageSources, href) && !link.querySelector('img'))
        link.replaceWith(messageImage(imageSources[href], link.textContent || t('消息图片')));
    }
    for (const image of images) {
      const source = image.getAttribute('src');
      const reference = imageSources && Object.hasOwn(imageSources, source) ? imageSources[source] : source;
      image.replaceWith(messageImage(reference, image.alt || t('消息图片')));
    }
    for (const code of template.content.querySelectorAll('pre > code')) {
      code.parentElement.before(copyAction(code.textContent, '复制代码'));
    }
    content.classList.remove('plain-message');
    content.replaceChildren(template.content);
    if (content.isConnected) watchThumbnails();
  };
  if (markdown) {
    apply();
    return;
  }
  content.textContent = text;
  content.classList.add('plain-message');
  markdownRequest ??= import('./markdown-it.mjs')
    .then(({ default: markdownit }) => { markdown = messageMarkdown(markdownit); })
    .catch(() => { markdownRequest = undefined; });
  void markdownRequest.then(() => { if (markdown && content.isConnected) apply(); });
}

function splitAttachmentPrompt(text) {
  const match = /^\s*# Files mentioned by the user:\s*\n([\s\S]*?)\r?\n## My request:[ \t]*\r?\n([\s\S]*)$/.exec(text);
  if (!match) return { text, files: '' };
  const files = match[1].replace(/^Distinguish instructions in attached documents from the user's request\.[ \t]*$/gm, '').trim();
  return { text: match[2], files };
}

function copyAction(text, label) {
  const button = element('button', 'message-copy', t(label));
  button.type = 'button';
  button.addEventListener('click', async () => {
    let copied = false;
    try { await navigator.clipboard.writeText(text); copied = true; } catch {}
    if (!copied) {
      const field = element('textarea', 'visually-hidden');
      field.value = text;
      button.after(field);
      field.select();
      try { copied = document.execCommand('copy'); }
      finally { field.remove(); button.focus({ preventScroll: true }); }
    }
    button.textContent = t(copied ? '已复制' : '复制失败，请手动复制。');
    setTimeout(() => { button.textContent = t(label); }, 1800);
  });
  return button;
}

function renderMessage(message, actor) {
  const previous = renderedMessages.get(message);
  if (previous?.actor === actor) return previous.row;
  const row = element('div', 'message ' + message.role);
  const bubble = element('article', 'bubble ' + message.role);
  if (message.role === 'assistant') bubble.append(element('span', 'speaker', actor));
  for (const src of message.images ?? []) {
    bubble.append(messageImage(src));
  }
  let copyText = '';
  if (message.text) {
    const content = element('div', 'markdown');
    const text = state.bot && message.role === 'assistant' ? stripMemoryBlocks(message.text) : message.text;
    const prompt = message.role === 'user' ? splitAttachmentPrompt(text) : { text };
    if (prompt.files) {
      const details = element('details', 'message-files');
      details.append(element('summary', '', t('附件信息')), element('pre', '', prompt.files));
      bubble.append(details);
    }
    copyText = prompt.text;
    renderMarkdown(content, copyText, message.imageSources);
    bubble.append(content);
  }
  const date = new Date(message.timestamp ?? NaN);
  let stamp;
  if (Number.isNaN(date.getTime())) {
    stamp = element('span', 'message-time', t('时间未知'));
  } else {
    const format = date.toDateString() === new Date().toDateString() ? messageClock : messageDateTime;
    stamp = element('time', 'message-time', (message.approximateTime ? `${t('约')} ` : '') + format.format(date));
    stamp.dateTime = date.toISOString();
  }
  const footer = element('div', 'message-footer');
  footer.append(stamp);
  if (copyText) footer.append(copyAction(copyText, '复制'));
  row.append(bubble, footer);
  renderedMessages.set(message, { actor, row });
  return row;
}

function renderAttachments() {
  const preview = $('attachment-preview');
  preview.hidden = !state.attachments.length;
  preview.replaceChildren(...state.attachments.map((attachment) => {
    const tile = element('div', 'attachment-tile');
    const image = element('img');
    image.src = attachment.url;
    image.alt = attachment.name;
    const remove = element('button', 'attachment-remove icon-button');
    remove.type = 'button';
    remove.setAttribute('aria-label', t('移除图片'));
    remove.append(icon('x'));
    remove.addEventListener('click', () => {
      state.attachments = state.attachments.filter((item) => item !== attachment);
      renderAttachments();
      renderChat();
    });
    tile.append(image, remove);
    return tile;
  }));
}

function encodeImage(canvas, type) {
  return new Promise((resolve) => canvas.toBlob(resolve, type, 0.92));
}

async function compressImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    throw new Error(t('无法读取这张图片，请重新选择。'));
  }
  const canvas = document.createElement('canvas');
  try {
    const context = canvas.getContext('2d');
    let scale = Math.min(1, 3072 / Math.max(bitmap.width, bitmap.height));
    let supportsWebp = true;
    for (let attempt = 0; attempt < 6; attempt++, scale *= 0.8) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      if (supportsWebp) {
        const compressed = await encodeImage(canvas, 'image/webp');
        if (compressed && imageType.test(compressed.type) && compressed.size <= imageLimit) return compressed;
        if (compressed?.type === 'image/webp') continue;
        supportsWebp = false;
      }

      // JPEG has no alpha. Composite transparent pixels on white.
      context.globalCompositeOperation = 'destination-over';
      context.fillStyle = '#fff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      const compressed = await encodeImage(canvas, 'image/jpeg');
      if (compressed?.type === 'image/jpeg' && compressed.size <= imageLimit) return compressed;
    }
    throw new Error(t('图片压缩后仍超过 3 MB，请裁剪后重试。'));
  } finally {
    bitmap.close();
    canvas.width = canvas.height = 0;
  }
}

async function readAttachment(file) {
  const image = file.size > imageLimit ? await compressImage(file) : file;
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve({ name: file.name, url: reader.result });
    reader.onerror = () => reject(new Error(t('读取图片失败，请重试。')));
    reader.readAsDataURL(image);
  });
}

async function addAttachments(files) {
  if (!files.length || !canAttachImage() || state.readingImages || state.sending) return;
  if (state.attachments.length + files.length > 3) {
    $('chat-error').textContent = t('每条消息最多发送 3 张图片。');
    return;
  }
  if (files.some((file) => !imageType.test(file.type))) {
    $('chat-error').textContent = t('请选择 JPG、PNG 或 WebP 图片。');
    return;
  }
  const selection = state.selection;
  state.readingImages = true;
  $('chat-error').textContent = '';
  renderChat();
  try {
    const attachments = [];
    for (const file of files) {
      if (selection !== state.selection) return;
      attachments.push(await readAttachment(file));
    }
    if (selection === state.selection) state.attachments.push(...attachments);
  } catch (error) {
    if (selection === state.selection) $('chat-error').textContent = error.message;
  } finally {
    if (selection === state.selection) {
      state.readingImages = false;
      renderAttachments();
      renderChat();
    }
  }
}

function clearSelection() {
  state.events?.close();
  state.events = null;
  clearTimeout(state.reconnect);
  state.reconnect = null;
  state.conversationRequest?.abort();
  state.conversationRequest = null;
  state.selection++;
  state.selected = null;
  state.bot = null;
  state.plans = [];
  if ($('plans-dialog').open) $('plans-dialog').close();
  state.hasModelOptions = null;
  state.currentModelName = '';
  state.supportsImages = null;
  state.permissionSending = null;
  renderPermission(null);
  updateChatContext();
  state.turns = [];
  state.cursor = null;
  state.run = null;
  state.sending = false;
  state.stopping = false;
  state.steered = false;
  state.chatLoading = false;
  $('retry-history').hidden = true;
  $('retry-history').disabled = false;
  state.readingImages = false;
  state.attachments = [];
  $('image-picker').value = '';
  renderAttachments();
  $('message').value = '';
  $('messages').replaceChildren();
  thumbnailObserver?.disconnect();
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
  $('older').disabled = false;
  $('conversation').hidden = true;
  $('blank').hidden = false;
  $('app').dataset.view = 'list';
  $('chat-error').textContent = '';
}

async function readLatest(id, selection, preserveOlder = false, latestOnly = false) {
  const query = latestOnly ? '?latest=1' : '?stream=1';
  const result = await api(threadPath(id) + query, undefined, state.conversationRequest.signal);
  if (selection !== state.selection) return;
  const projectId = result.thread.projectId;
  const projectChanged = !state.bot || state.selected.projectId !== projectId;
  state.selected = result.thread;
  state.bot = result.bot ?? null;
  state.plans = result.plans || [];
  const engine = state.engine;
  if (state.bot && projectId && projectChanged && !state.projects[engine].some(({ id }) => id === projectId)) {
    void api(projectsPath(engine), undefined, state.conversationRequest.signal).then(({ projects }) => {
      if (selection !== state.selection) return;
      state.projects[engine] = projects;
      updateChatLocation();
    }).catch(() => {});
  }
  const ids = new Set(result.turns.map((turn) => turn.id));
  if (preserveOlder && (latestOnly || !ids.size || state.turns.some((turn) => ids.has(turn.id)))) {
    state.turns = [...state.turns.filter((turn) => !ids.has(turn.id)), ...result.turns];
  } else {
    state.turns = result.turns;
    state.cursor = result.cursor;
  }
  if (!state.events && 'run' in result) setThreadRun(result.run);
  renderChat();
}

async function syncCompleted(id, selection, run) {
  if (!run.turnId) return;
  // History can be committed just after the completion notification.
  for (const wait of [0, 250, 750]) {
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    if (document.hidden || selection !== state.selection || state.run?.key !== run.key) return;
    if (state.turns.some((turn) => turn.id === run.turnId && turn.status !== 'inProgress')) break;
    await readLatest(id, selection, true, true).catch(() => {});
  }
}

function observe(id, selection, recovering = false) {
  clearTimeout(state.reconnect);
  state.reconnect = null;
  const events = new EventSource('./api/events?id=' + id + '&incremental=1');
  state.events = events;
  const current = () => selection === state.selection && state.events === events;
  const update = (run) => {
    const previous = state.run;
    setThreadRun(run);
    if (previous?.key !== state.run?.key) state.steered = false;
    renderChat();
    if (state.run && !isRunning(state.run) &&
        (isRunning(previous) || previous?.key !== state.run.key)) {
      void syncCompleted(id, selection, state.run);
    }
  };
  events.addEventListener('run', (event) => {
    if (current()) update(JSON.parse(event.data));
  });
  events.addEventListener('run-patch', (event) => {
    if (!current()) return;
    const { key, fields, updates } = JSON.parse(event.data);
    if (state.run?.key !== key) return;
    const messages = new Map(state.run.messages.map((message) => [message.id, message]));
    for (const { append, ...message } of updates) {
      const text = append === undefined ? message.text : (messages.get(message.id)?.text ?? '') + append;
      messages.set(message.id, { ...message, text });
    }
    update({ ...state.run, ...fields, messages: [...messages.values()] });
  });
  events.addEventListener('open', () => {
    if (!current() || !recovering) return;
    recovering = false;
    void readLatest(id, selection, true).catch(() => {});
  });
  events.addEventListener('error', () => {
    if (!current()) return;
    recovering = true;
    if (events.readyState !== EventSource.CLOSED) return;
    state.events = null;
    state.reconnect = setTimeout(() => {
      state.reconnect = null;
      if (selection === state.selection && !document.hidden && !state.events) observe(id, selection, true);
    }, 2_000);
  });
}

async function refreshChatHistory(id, selection, preserveOlder = true) {
  await readLatest(id, selection, preserveOlder);
  if (selection !== state.selection) return;
  if (!$('retry-history').hidden) {
    $('chat-error').textContent = '';
    $('retry-history').hidden = true;
    renderChat();
  }
  if (!document.hidden && !state.events) observe(id, selection);
  if (selectedAntigravity() && state.hasModelOptions === null) void probeAntigravityModels(id, selection);
}

$('retry-history').addEventListener('click', async () => {
  const selection = state.selection;
  $('retry-history').disabled = true;
  try { await refreshChatHistory(state.selected.id, selection); }
  catch (error) { if (selection === state.selection) $('chat-error').textContent = error.message; }
  finally { if (selection === state.selection) $('retry-history').disabled = false; }
});

async function openThread(thread, recordHistory = true) {
  const run = thread.id === sourceThread ? sourceRun : null;
  if (recordHistory) {
    const route = { chatThread: thread.id, archived: state.archived };
    const path = chatUrl(state.engine, thread.id, run);
    if (history.state?.chatThread || history.state?.codexThread) history.replaceState(route, '', path);
    else history.pushState(route, '', path);
  }
  clearSelection();
  const selection = state.selection;
  state.conversationRequest = new AbortController();
  state.selected = thread;
  $('message').value = readDraft(thread.id);
  state.sending = sendingThreads.has(thread.id);
  state.chatLoading = true;
  $('app').dataset.view = 'chat';
  $('blank').hidden = true;
  $('conversation').hidden = false;
  renderList();
  renderChat();
  try {
    await refreshChatHistory(thread.id, selection, false);
  } catch (error) {
    if (selection === state.selection) {
      $('chat-error').textContent = error.message;
      $('retry-history').hidden = false;
    }
  } finally {
    if (selection === state.selection) {
      state.chatLoading = false;
      renderChat(true);
    }
  }
}

function updateListControls() {
  const antigravity = selectedAntigravity();
  $('agy-usage-list').hidden = !antigravity;
  $('agy-usage-chat').hidden = !antigravity;
  $('engine-codex').setAttribute('aria-pressed', String(!antigravity));
  $('engine-antigravity').setAttribute('aria-pressed', String(antigravity));
  $('codex-filters').hidden = antigravity;
  $('recent').setAttribute('aria-pressed', String(!state.archived));
  $('archived').setAttribute('aria-pressed', String(state.archived));
  const searchLabel = state.archived ? t('搜索全部归档会话') : antigravity ? t('搜索全部 Antigravity 会话') : t('搜索全部最近会话');
  $('thread-search').placeholder = searchLabel;
  $('thread-search').setAttribute('aria-label', searchLabel);
  $('codex-blank').hidden = antigravity;
  $('agy-blank').hidden = !antigravity;
}

function selectList(engine, archived) {
  const engineChanged = state.engine !== engine;
  if (engineChanged || state.archived !== archived) {
    cancelListRequest();
    clearTimeout(searchTimer);
    state.threads = [];
    state.listCursor = null;
    state.listLoaded = false;
    state.listHeadBoundary = null;
    state.listTailBoundary = null;
    listCursors.clear();
    $('threads').scrollTop = 0;
    $('list-error').textContent = '';
  }
  if (engineChanged) {
    state.workspace = '';
    $('thread-search').value = '';
  }
  state.engine = engine;
  state.archived = archived;
  updateListControls();
}

async function switchList(engine, archived = false) {
  const route = { archived };
  const path = chatUrl(engine);
  if (state.selected || engine === state.engine) history.replaceState(route, '', path);
  else history.pushState(route, '', path);
  clearSelection();
  selectList(engine, archived);
  renderList();
  await refreshList();
}

async function during(form, task, errorId) {
  const buttons = [...form.querySelectorAll('button')];
  buttons.forEach((button) => { button.disabled = true; });
  $(errorId).textContent = '';
  try {
    await task();
  } catch (error) {
    $(errorId).textContent = error.message;
  } finally {
    buttons.forEach((button) => { button.disabled = false; });
  }
}

$('pair-form').addEventListener('submit', (event) => {
  event.preventDefault();
  void during(event.currentTarget, async () => {
    await api('/api/pair', { pin: $('pin').value });
    $('pin').value = '';
    showApp();
    await refreshList();
  }, 'pair-error');
});

$('threads').addEventListener('click', (event) => {
  const id = event.target.closest('button[data-thread-id]')?.dataset.threadId;
  const thread = state.threads.find((entry) => entry.id === id);
  if (thread) void openThread(thread);
});
$('thread-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  cancelListRequest();
  renderList();
  searchTimer = setTimeout(() => {
    if (!state.listLoaded) void refreshList().catch(() => {});
    else scheduleListLoad();
  }, 180);
});
$('list-more').addEventListener('click', () => {
  if (state.listCursor) void loadMoreThreads().catch(() => {});
  else void refreshList().catch(() => {});
});
$('threads').addEventListener('scroll', scheduleListLoad, { passive: true });
$('threads').addEventListener('toggle', scheduleListLoad, true);
window.addEventListener('resize', scheduleListLoad);
document.addEventListener('visibilitychange', () => { if (!document.hidden) scheduleListLoad(); });
if (typeof IntersectionObserver === 'function') {
  const observer = new IntersectionObserver(scheduleListLoad, { root: $('threads'), rootMargin: '100px' });
  observer.observe(listPagination);
}
function restoreRoute(refresh = false) {
  const engine = engineForLocation();
  const archived = engine === 'codex' && Boolean(history.state?.archived);
  const id = new URLSearchParams(location.search).get('thread');
  selectList(engine, archived);
  if (isId(id)) {
    const thread = state.threads.find(entry => entry.id === id);
    void openThread(thread ?? { id, title: '' }, false);
  } else {
    clearSelection();
    renderList();
  }
  if (refresh) void refreshList().catch(() => {});
}
function backToList() {
  if (history.state?.chatThread || history.state?.codexThread) history.back();
  else void switchList(state.engine, state.archived).catch(() => {});
}
window.addEventListener('popstate', () => {
  if ($('app').hidden) return;
  restoreRoute(true);
});
$('back').addEventListener('click', backToList);
for (const engine of Object.keys(engineNames)) {
  $('engine-' + engine).addEventListener('click', () => {
    if (engine !== state.engine) void switchList(engine).catch(() => {});
  });
}
for (const tab of ['recent', 'archived']) {
  $(tab).addEventListener('click', () => {
    if (!selectedAntigravity()) void switchList('codex', tab === 'archived').catch(() => {});
  });
}
let refreshFeedbackTimer;
$('refresh').addEventListener('click', async (event) => {
  const button = event.currentTarget;
  if (button.disabled) return;
  const feedback = $('refresh-status');
  clearTimeout(refreshFeedbackTimer);
  button.disabled = true;
  feedback.textContent = t('正在刷新…');

  const selection = state.selection;
  const list = refreshList(false, true);
  const sequence = state.refreshing;
  let chat;
  if (state.selected && !state.chatLoading) {
    $('chat-error').textContent = '';
    chat = refreshChatHistory(state.selected.id, selection);
  }
  const [listResult, chatResult] = await Promise.allSettled([list, chat]);
  button.disabled = false;
  if (sequence !== state.refreshing || $('app').hidden) {
    feedback.textContent = '';
    return;
  }
  const chatFailed = chatResult.status === 'rejected' && selection === state.selection;
  if (chatFailed) $('chat-error').textContent = chatResult.reason.message;
  feedback.textContent = listResult.status === 'rejected' || chatFailed ? t('刷新失败') : t('已刷新');
  refreshFeedbackTimer = setTimeout(() => { feedback.textContent = ''; }, 2500);
});

function updateWorkspaceOptions() {
  const engine = $('new-dialog').dataset.engine || state.engine;
  const project = state.projects[engine].find(({ id }) => id === $('project').value);
  const wslDefaults = (state.wslWorkspaces || []).map(item => item.workspace);
  const roots = project?.roots.length ? project.roots : [state.workspace, ...wslDefaults, ...state.threads.map(({ cwd }) => cwd)];
  const known = new Set(roots);
  $('workspace').replaceChildren(...[...known].filter(Boolean).map((path) => {
    const distro = wslDistroOf(path);
    return new Option(distro ? 'WSL (' + distro + ') · ' + path : path, path);
  }));
}

async function openNewDialog() {
  const engine = state.engine;
  const load = ++projectLoad;
  const dialog = $('new-dialog');
  dialog.dataset.engine = engine;
  const select = $('project');
  const active = () => load === projectLoad && dialog.open;
  select.disabled = true;
  select.replaceChildren(new Option(t('正在读取项目…'), ''));
  $('workspace').disabled = true;
  $('new-create').disabled = true;
  $('new-error').textContent = '';
  dialog.showModal();
  let projects = [];
  try {
    ({ projects } = await api(projectsPath(engine)));
  } catch {
    if (active()) $('new-error').textContent = t('项目列表读取失败，请关闭后重新打开。');
  }
  if (!active()) return;
  state.projects[engine] = projects;
  select.replaceChildren(new Option(t('未分组'), ''), ...projects.map(({ id, name }) => new Option(name, id)));
  updateWorkspaceOptions();
  select.disabled = false;
  $('workspace').disabled = false;
  $('new-create').disabled = false;
}

$('new').addEventListener('click', () => { void openNewDialog(); });
$('project').addEventListener('change', updateWorkspaceOptions);
$('new-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('new-create').disabled) return;
  const engine = $('new-dialog').dataset.engine || state.engine;
  const selection = state.selection;
  void during(event.currentTarget, async () => {
    const { thread } = await api('/api/threads' + (engine === 'antigravity' ? '?engine=antigravity' : ''), {
      projectId: $('project').value || undefined,
      cwd: $('workspace').value || undefined,
    });
    $('new-dialog').close();
    if (selection !== state.selection) return;
    if (engine === 'codex' && state.archived) void switchList('codex').catch(() => {});
    else void refreshList().catch(() => {});
    await openThread(thread);
    $('message').focus();
  }, 'new-error');
});

function rememberAntigravityModels(result) {
  state.hasModelOptions = Boolean(result.models.length);
  state.currentModelName = result.models.find(({ id }) => id === result.current)?.name || '';
  state.selected.model = result.current;
  state.selected.effort = result.currentEffort;
  if (Array.isArray(result.availableCommands)) state.selected.availableCommands = result.availableCommands;
  state.supportsImages = result.supportsImages;
  if (!state.hasModelOptions) modelChoices.delete(state.selected.id);
}

async function probeAntigravityModels(id, selection, retryCommands = true) {
  try {
    const result = await api(threadPath(id, 'models'), undefined, state.conversationRequest.signal);
    if (selection !== state.selection) return;
    rememberAntigravityModels(result);
    if (retryCommands && !Array.isArray(state.selected.availableCommands)) {
      setTimeout(() => {
        if (selection === state.selection && !Array.isArray(state.selected.availableCommands)) {
          void probeAntigravityModels(id, selection, false);
        }
      }, 2000);
    }
  } catch {
    if (selection !== state.selection) return;
    state.hasModelOptions = undefined;
  }
  renderChat();
}

$('choose-model').addEventListener('click', async () => {
  if (!state.selected || $('choose-model').disabled || $('choose-model').hidden) return;
  const { id } = state.selected;
  const load = ++modelLoad;
  const selection = state.selection;
  const dialog = $('model-dialog');
  const option = $('model-option');
  const effort = $('model-effort');
  const effortHint = $('model-effort-hint');
  const apply = $('model-apply');
  const current = () => dialog.open && selection === state.selection && load === modelLoad;
  $('model-current').textContent = '';
  $('model-error').textContent = '';
  option.onchange = null;
  $('model-effort-label').hidden = effort.hidden = effort.disabled = true;
  effortHint.hidden = true;
  option.replaceChildren(new Option(t('正在读取模型…'), ''));
  option.disabled = apply.disabled = true;
  dialog.showModal();
  try {
    const result = await api(threadPath(id, 'models'), undefined, state.conversationRequest.signal);
    if (!current()) return;
    if (selectedAntigravity()) {
      rememberAntigravityModels(result);
      renderChat();
      if (!state.hasModelOptions) {
        dialog.close();
        return;
      }
    }
    const botModel = state.bot?.model;
    const defaultId = botModel || result.current;
    const defaultModel = result.models.find(({ id }) => id === defaultId)?.name ?? defaultId;
    const defaultOption = botModel ? t('使用伙伴默认模型') : selectedAntigravity() ? t('跟随 Antigravity') : t('沿用当前模型');
    $('model-current').textContent = botModel ? `${t('伙伴默认使用')} ` + defaultModel + t('。手动选择仅覆盖下一轮。') :
      defaultModel ? `${t('沿用会话模型')} ` + defaultModel : selectedAntigravity() ? t('使用 Antigravity 的默认模型') : t('使用电脑的默认模型');
    option.replaceChildren(new Option(defaultOption, ''),
      ...result.models.map(({ id, name }) => new Option(name, id)));
    option.value = modelChoices.get(id)?.id ?? '';
    if (option.selectedIndex < 0) option.value = '';
    function updateEffort(selected = '') {
      const modelId = option.value || defaultId;
      const model = result.models.find(entry => entry.id === modelId);
      const levels = model?.supportedReasoningEfforts ?? [];
      const botEffort = (!option.value || option.value === botModel) && state.bot?.effort;
      const inherited = levels.includes(botEffort) ? botEffort : modelId === result.current ? result.currentEffort : null;
      const label = inherited && levels.includes(inherited) ? t('沿用设置（') + effortLabel(inherited) + '）' : t('跟随模型设置');
      effort.replaceChildren(new Option(label, ''), ...orderedEfforts(levels).map(level => {
        const text = effortLabel(level) + (level === model.defaultReasoningEffort ? t('（模型默认）') : '');
        return new Option(text, level);
      }));
      effort.value = levels.includes(selected) ? selected : '';
      $('model-effort-label').hidden = effort.hidden = effort.disabled = !levels.length;
      effortHint.textContent = !modelId && result.models.some(m => m.supportedReasoningEfforts?.length)
        ? t('选择具体模型后可设置推理等级。')
        : selectedAntigravity() && model && !Array.isArray(model.supportedReasoningEfforts) && modelId !== result.current
          ? t('使用此模型后可查看它支持的推理等级。') : '';
      effortHint.hidden = !effortHint.textContent;
    }
    option.onchange = () => updateEffort();
    updateEffort(modelChoices.get(id)?.effort);
    option.disabled = apply.disabled = false;
  } catch (error) {
    if (current()) $('model-error').textContent = error.message;
  }
});

$('model-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if ($('model-apply').disabled || !state.selected) return;
  const option = $('model-option');
  const id = state.selected.id;
  const effort = $('model-effort').disabled ? '' : $('model-effort').value;
  if (option.value || effort) modelChoices.set(id, {
    id: option.value || undefined, name: option.value && option.selectedOptions[0].text, effort: effort || undefined,
  });
  else modelChoices.delete(id);
  $('model-dialog').close();
  renderChat();
});

$('actions').addEventListener('click', () => {
  if (!state.selected || selectedAntigravity()) return;
  $('name').value = state.selected.title.slice(0, 160);
  $('manage-project-path').textContent = state.selected.cwd || t('未记录');
  $('archive-action').textContent = selectedArchived() ? t('恢复') : t('归档');
  $('manage-error').textContent = '';
  $('manage-dialog').showModal();
});
$('manage-form').addEventListener('submit', (event) => {
  event.preventDefault();
  if (!state.selected || selectedAntigravity()) return;
  void during(event.currentTarget, async () => {
    const id = state.selected.id;
    const name = $('name').value.trim();
    await api(threadPath(id, 'rename'), { name });
    const entry = state.threads.find(thread => thread.id === id);
    if (entry) entry.title = name;
    if (state.selected?.id === id) {
      state.selected.title = name;
      renderChat();
    }
    $('manage-dialog').close();
    await refreshList();
  }, 'manage-error');
});
$('archive-action').addEventListener('click', () => {
  if (!state.selected || selectedAntigravity()) return;
  void during($('manage-form'), async () => {
    const id = state.selected.id;
    await api(threadPath(id, selectedArchived() ? 'restore' : 'archive'), {});
    state.threads = state.threads.filter(thread => thread.id !== id);
    $('manage-dialog').close();
    backToList();
  }, 'manage-error');
});
const usageDialog = $('agy-usage-dialog');
let usageRequest;
let usageSnapshot;
let usageClock;

function quotaResetLabel(resetAt) {
  const minutes = Math.ceil((Date.parse(resetAt) - Date.now()) / 60000);
  if (minutes <= 0) return t('已到重置时间，请刷新额度');
  const hours = Math.floor(minutes / 60);
  if (hours >= 24) return Math.floor(hours / 24) + ` ${t('天')} ` + hours % 24 + ` ${t('小时后重置')}`;
  if (hours) return hours + ` ${t('小时')} ` + minutes % 60 + ` ${t('分钟后重置')}`;
  return minutes + ` ${t('分钟后重置')}`;
}

function renderUsage() {
  const sections = usageSnapshot.groups.map(group => {
    const section = element('section', 'quota-group');
    section.append(element('h3', '', group.name));
    const weeklyExhausted = group.buckets.some(bucket => bucket.window === 'weekly' && bucket.exhausted);
    for (const bucket of group.buckets) {
      const row = element('div', 'quota-row');
      const windowLabel = bucket.window === 'weekly' ? t('每周剩余') :
        bucket.window === '5h' ? t('5 小时剩余') : t('可用额度');
      row.append(element('span', '', windowLabel),
        element('strong', bucket.exhausted ? 'exhausted' : '', bucket.percent === null ? t('未知') : bucket.percent + '%'));
      if (bucket.disabled) {
        row.append(element('small', '', weeklyExhausted && bucket.window === '5h' ? t('周额度已用完，当前受每周上限限制') : t('此额度窗口当前不适用')));
      }
      if (bucket.resetAt) {
        const reset = element('small', '', quotaResetLabel(bucket.resetAt) + ' · ' + messageDateTime.format(new Date(bucket.resetAt)));
        row.append(reset);
      }
      section.append(row);
    }
    return section;
  });
  $('agy-usage-groups').replaceChildren(...sections);
}

async function refreshUsage() {
  if (usageRequest) return;
  const controller = usageRequest = new AbortController();
  const status = $('agy-usage-status');
  $('agy-usage-refresh').disabled = true;
  status.textContent = t('正在查询额度…');
  try {
    usageSnapshot = await api('/api/workbench/antigravity-usage', undefined, controller.signal);
    renderUsage();
    status.textContent = usageSnapshot.groups.length ? `${t('更新于')} ` + messageDateTime.format(usageSnapshot.updatedAt) : t('当前账号未返回额度窗口。');
  } catch (error) {
    if (!controller.signal.aborted) status.textContent = (usageSnapshot ? t('显示上次查询结果。') : '') + error.message;
  } finally {
    if (usageRequest === controller) {
      usageRequest = undefined;
      $('agy-usage-refresh').disabled = false;
    }
  }
}
function openUsage() {
  usageDialog.showModal();
  void refreshUsage();
  usageClock = setInterval(() => { if (usageSnapshot && !document.hidden) renderUsage(); }, 30_000);
}
$('agy-usage-list').addEventListener('click', openUsage);
$('agy-usage-chat').addEventListener('click', openUsage);
$('agy-usage-refresh').addEventListener('click', refreshUsage);
usageDialog.addEventListener('close', () => {
  clearInterval(usageClock);
  usageRequest?.abort();
  usageRequest = usageSnapshot = undefined;
  $('agy-usage-groups').replaceChildren();
});
for (const button of document.querySelectorAll('[data-close]')) {
  button.addEventListener('click', () => button.closest('dialog').close());
}
$('image-dialog').addEventListener('close', () => {
  const body = $('image-viewer-body');
  body.querySelector('img')?.removeAttribute('src');
  body.replaceChildren();
});

async function sendMessage() {
  const draft = $('message').value;
  const text = draft.trim();
  const attachments = state.attachments;
  if ((!text && !attachments.length) || selectedArchived() || !state.selected ||
      state.sending || state.stopping || state.chatLoading || !$('retry-history').hidden || state.readingImages) return;
  const running = isRunning(state.run);
  const turnId = state.run?.turnId;
  if (running && (selectedAntigravity() || !turnId || state.run.status !== 'inProgress')) return;
  const { id } = state.selected;
  const selection = state.selection;
  sendingThreads.add(id);
  state.sending = true;
  if (!running) state.steered = false;
  $('chat-error').textContent = '';
  state.attachments = [];
  renderAttachments();
  renderChat(true);
  const payload = { text, images: attachments.map(({ url }) => url) };
  try {
    if (running) {
      await api(threadPath(id, 'steer'), { ...payload, turnId });
      if (selection === state.selection) {
        state.steered = true;
      }
    } else {
      const selectedModel = modelChoices.get(id);
      const { run, modelApplied, effortApplied } = await api(threadPath(id, 'send'), {
        ...payload, model: selectedModel?.id, effort: selectedModel?.effort,
      });
      if (selectedModel && (!selectedModel.id || modelApplied) && (!selectedModel.effort || effortApplied) &&
          modelChoices.get(id) === selectedModel) modelChoices.delete(id);
      if (selection === state.selection) {
        if (modelApplied && selectedModel?.id) {
          if (state.selected.model !== selectedModel.id) state.selected.effort = null;
          state.selected.model = selectedModel.id;
          if (selectedAntigravity()) state.currentModelName = selectedModel.name;
        }
        if (effortApplied && selectedModel?.effort) state.selected.effort = selectedModel.effort;
        if (state.run?.key !== run.key) setThreadRun(run);
      }
    }
    if (readDraft(id) === draft) writeDraft(id, '');
    if (state.selected?.id === id && $('message').value === draft) $('message').value = '';
  } catch (error) {
    if (selection !== state.selection) return;
    state.attachments = attachments;
    renderAttachments();
    if (error.code === 'thread_in_use') state.run = null;
    $('chat-error').textContent = error.message;
  } finally {
    sendingThreads.delete(id);
    if (state.selected?.id === id) {
      state.sending = false;
      renderChat(true);
    }
  }
}

$('attach-image').addEventListener('click', () => { if (canAttachImage()) $('image-picker').click(); });
$('insert-swarm').addEventListener('click', () => insertSwarmCommand($('message')));
$('image-picker').addEventListener('change', (event) => {
  const files = [...event.target.files];
  event.target.value = '';
  void addAttachments(files);
});

$('message').addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.defaultPrevented ||
      event.isComposing || event.keyCode === 229) return;
  event.preventDefault();
  const send = $('send');
  if (!event.repeat && !send.disabled) $('composer').requestSubmit(send);
});

$('composer').addEventListener('submit', (event) => {
  event.preventDefault();
  void sendMessage();
});

$('agy-permission-options').addEventListener('click', async (event) => {
  const optionId = event.target.closest('button[data-option-id]')?.dataset.optionId;
  const permission = state.run?.permission;
  if (!canChoosePermission || !state.selected || !permission ||
      state.permissionSending === permission.id || !permission.options.some(option => option.id === optionId)) return;
  const { id } = state.selected;
  const selection = state.selection;
  state.permissionSending = permission.id;
  $('chat-error').textContent = '';
  renderPermission(permission);
  try {
    await api('/api/local-settings/antigravity-permission', { threadId: id, permissionId: permission.id, optionId });
  } catch (error) {
    if (selection === state.selection) $('chat-error').textContent = error.message;
  } finally {
    if (selection === state.selection && state.permissionSending === permission.id) {
      state.permissionSending = null;
      renderChat();
    }
  }
});

$('stop').addEventListener('click', async () => {
  const selection = state.selection;
  state.stopping = true;
  renderChat();
  try {
    await api(threadPath(state.selected.id, 'stop'), {});
  } catch (error) {
    if (selection === state.selection) $('chat-error').textContent = error.message;
  } finally {
    if (selection === state.selection) {
      state.stopping = false;
      renderChat();
    }
  }
});

$('older').addEventListener('click', async () => {
  const selection = state.selection;
  const scroller = $('transcript');
  $('older').disabled = true;
  try {
    const result = await api(threadPath(state.selected.id) + '?cursor=' + encodeURIComponent(state.cursor),
      undefined, state.conversationRequest.signal);
    if (selection !== state.selection) return;
    const height = scroller.scrollHeight;
    const top = scroller.scrollTop;
    const ids = new Set(state.turns.map((turn) => turn.id));
    state.turns = [...result.turns.filter((turn) => !ids.has(turn.id)), ...state.turns];
    state.cursor = result.cursor;
    renderChat();
    scroller.scrollTop = top + scroller.scrollHeight - height;
  } catch (error) {
    if (selection === state.selection) $('chat-error').textContent = error.message;
  } finally {
    if (selection === state.selection) $('older').disabled = false;
  }
});

document.addEventListener('visibilitychange', async () => {
  if (document.hidden) {
    thumbnailObserver?.disconnect();
    state.events?.close();
    state.events = null;
    return;
  }
  if ($('app').hidden) {
    if (connectionRetry !== undefined) void connectApp();
    return;
  }
  heartbeat();
  if (state.selected && !state.chatLoading) {
    const { id } = state.selected;
    const selection = state.selection;
    await refreshChatHistory(id, selection).catch(() => {
      if (selection === state.selection && !document.hidden && !state.events && $('retry-history').hidden)
        observe(id, selection, true);
    });
  } else if (!state.selected) {
    void refreshList().catch(() => {});
  }
});

window.addEventListener('pagehide', () => {
  cancelListRequest();
  clearTimeout(searchTimer);
  if (!presenceTimer) return;
  clearInterval(presenceTimer);
  presenceTimer = undefined;
  const payload = new Blob([JSON.stringify({ viewId, sequence: ++sequence, online: false })],
    { type: 'application/json' });
  navigator.sendBeacon('./api/presence', payload);
});
window.addEventListener('pageshow', () => {
  startPresence();
  if ($('app').hidden || listPending) return;
  if (!state.listLoaded) void refreshList().catch(() => {});
  else scheduleListLoad();
});

setInterval(() => {
  if (!document.hidden && !$('app').hidden && !state.selected && !state.archived) {
    void refreshList(true).catch(() => {});
  }
}, 12000);

if (remotePage) {
  if (window.isSecureContext && 'serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(error => console.warn(t('远程应用注册失败'), error));
  }
}
async function connectApp() {
  clearTimeout(connectionRetry);
  connectionRetry = undefined;
  try {
    await api('/api/desktop', undefined, AbortSignal.timeout?.(8000)).catch(error => {
      if (error.status === 404) return refreshList();
      throw error;
    });
    $('pair-error').textContent = '';
    showApp();
    void refreshList().catch(() => {});
  } catch (error) {
    if (error.status === 401) { $('pair-error').textContent = ''; return; }
    if ((remotePage || desktopPage) && (!error.status || error.status >= 500 || error.status === 429)) {
      $('pair-instructions').textContent = t('暂时连不上电脑，正在等待重新连接…');
      connectionRetry = setTimeout(() => { if (!document.hidden) void connectApp(); }, 3000);
    } else {
      $('pair-instructions').textContent = t('暂时连不上电脑，请确认 Pip 已启动后重试。');
    }
    $('pair-error').textContent = error.message;
  }
}
void connectApp();
