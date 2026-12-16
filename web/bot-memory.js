import { t } from './i18n.js';
const kindLabels = { knowledge: t('知识'), lesson: t('经验'), preference: t('偏好'), decision: t('决定') };
const trustLabels = { reported: t('模型总结 · 待验证'), user: t('用户明确要求'), manual: t('用户修正') };
const statusLabels = { completed: t('会话已结束'), failed: t('执行失败'), interrupted: t('已停止') };
const summaryLabels = { captured: t('已提炼经验'), empty: t('本轮无新增记忆'), pending: t('尚无有效总结'), skipped: t('未提炼') };
const number = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;

export function memoryImportMapping(bundle, target) {
  if (!target) return undefined;
  const projectMap = Object.create(null);
  const cwdMap = Object.create(null);
  for (const entry of [...(bundle.entries ?? []), ...(bundle.episodes ?? [])]) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (entry.scope === 'bot') continue;
    const source = entry.originScope || entry;
    const value = { projectId: target.projectId || null, cwd: target.cwd || '' };
    if (typeof source.projectId === 'string' && source.projectId) projectMap[source.projectId] = value;
    if (typeof source.cwd === 'string' && source.cwd) cwdMap[source.cwd] = value;
  }
  return { projectMap, cwdMap };
}

export function memoryView(data, { html, dateTime, chat }) {
  const entries = Array.isArray(data?.entries) ? data.entries : [];
  const episodes = Array.isArray(data?.episodes) ? data.episodes : [];
  const stats = data?.stats ?? {};
  const active = entries.filter(entry => entry.status === 'active').sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  const replaced = entries.filter(entry => entry.status === 'superseded').sort((left, right) => String(right.updatedAt).localeCompare(String(left.updatedAt)));
  const time = value => value && Number.isFinite(new Date(value).getTime()) ? html(dateTime(value)) : '—';
  const sourceLink = source => source?.threadId ? '<a href="' + html(chat(source.threadId)) + `">${t('查看原会话 ↗')}</a>` : '';
  const entryView = entry => '<article class="memory-entry" data-memory-id="' + html(entry.id) + '">' +
    '<div class="memory-meta"><span class="chip">' + html(kindLabels[entry.kind] || t('记忆')) + '</span>' +
    '<span>' + (entry.scope === 'bot' ? t('此 Bot') : entry.cwd || entry.projectId ? t('项目：') + html(entry.cwd || entry.projectId) : t('项目待绑定')) + '</span>' +
    '<span>' + html(entry.correctedByUser ? t('用户修正') : trustLabels[entry.trust] || t('待验证')) + '</span></div>' +
    (entry.key ? '<h4>' + html(entry.key) + '</h4>' : '') +
    '<p class="memory-text">' + html(entry.text) + '</p>' +
    (entry.source?.evidence ? `<details class="memory-evidence"><summary>${t('查看记录依据')}</summary><p class="memory-text">` + html(entry.source.evidence) + '</p></details>' : '') +
    '<div class="memory-entry-footer"><span>' + time(entry.updatedAt) + '</span>' + sourceLink(entry.source) +
    '<div class="actions">' + (entry.status === 'active' ? '<button type="button" class="compact" data-memory-action="edit" data-id="' + html(entry.id) + `">${t('修正')}</button>` : '') +
    '<button type="button" class="compact" data-memory-action="delete" data-id="' + html(entry.id) + `">${t('删除')}</button></div></div>` +
    '<div data-memory-editor></div></article>';
  return (data?.notice ? '<p class="memory-note" role="status">' + html(data.notice) + '</p>' : '') +
    `<div class="memory-stats" aria-label="${t('记忆概况')}">` +
    [[t('有效记忆'), stats.active], [t('记录工作'), stats.episodes], [t('尚无有效总结'), stats.pending]].map(([label, value]) =>
      '<div><strong>' + number(value) + '</strong><span>' + label + '</span></div>').join('') + '</div>' +
    (number(stats.pending) ? `<p class="memory-note">${t('部分工作已保留记录，尚未形成有效总结。记录次数不代表掌握了同样多的新知识。')}</p>` : '') +
    `<section class="memory-section"><h3>${t('已保存的记忆')}</h3><div class="memory-list">` +
    (active.map(entryView).join('') || `<p class="empty">${t('还没有可复用的记忆。完成工作后，有来源的经验和新知识会记录在这里。')}</p>`) + '</div></section>' +
    (replaced.length ? `<details class="memory-section memory-replaced"><summary>${t('已替代的记忆（')}` + replaced.length + '）</summary><div class="memory-list">' + replaced.map(entryView).join('') + '</div></details>' : '') +
    `<section class="memory-section"><h3>${t('最近工作')}</h3><div class="memory-list">` +
    (episodes.map(episode => '<article class="memory-episode"><div class="memory-meta"><span>' +
      html(statusLabels[episode.status] || t('工作记录')) + '</span>' +
      (summaryLabels[episode.summaryStatus] ? '<span>' + summaryLabels[episode.summaryStatus] + '</span>' : '') +
      '<span>' + time(episode.finishedAt || episode.createdAt) + '</span></div>' +
      '<p class="memory-text">' + html(episode.prompt || episode.summary || t('会话工作')) + '</p>' +
      ((episode.result || episode.summary) ? `<details><summary>${t('查看记录')}</summary><p class="memory-text">` + html(episode.result || episode.summary) + '</p></details>' : '') +
      sourceLink(episode.source || episode) + '</article>').join('') || `<p class="empty">${t('还没有记录工作。派工和后续对话都会积累在这里。')}</p>`) + '</div></section>';
}

export function createMemoryPanel({ api, html, dateTime, chat, toast, state, document: doc = document }) {
  const dialog = doc.createElement('dialog');
  dialog.className = 'memory-dialog';
  dialog.setAttribute('aria-labelledby', 'memory-dialog-title');
  dialog.innerHTML = '<header class="dialog-header"><h2 id="memory-dialog-title"></h2>' +
    `<button class="icon-button" type="button" data-memory-action="close" aria-label="${t('关闭记忆')}">×</button></header>` +
    `<div class="memory-body"><p class="sub">${t('自动积累每次工作的经验，下次工作会读取相关记忆。你可以查看来源，也可以修正或删除。')}</p>` +
    `<div class="memory-toolbar actions"><button type="button" data-memory-action="refresh">${t('刷新记忆')}</button>` +
    `<button type="button" data-memory-action="export">${t('导出记忆')}</button><button type="button" data-memory-action="import">${t('导入记忆')}</button>` +
    '<input type="file" data-memory-file accept=".json,application/json" hidden></div>' +
    `<p class="sub memory-portability">${t('导入和导出只包含记忆及工作记录。工具与账号需要在目标环境重新配置；导入时可以为项目记忆选择目标项目。')}</p>` +
    '<p class="error" role="alert" data-memory-error></p><p role="status" data-memory-status></p>' +
    '<div data-memory-import></div>' +
    '<div data-memory-content></div></div>';
  doc.body.append(dialog);
  const title = dialog.querySelector('h2');
  const content = dialog.querySelector('[data-memory-content]');
  const errorBox = dialog.querySelector('[data-memory-error]');
  const statusBox = dialog.querySelector('[data-memory-status]');
  const fileInput = dialog.querySelector('[data-memory-file]');
  const importBox = dialog.querySelector('[data-memory-import]');
  let bot;
  let data;
  let revision = 0;
  let controller;
  let busy = false;
  let importBundle;
  let importTargets = [];
  const path = (botId = bot.id) => 'api/workbench/bots/' + encodeURIComponent(botId) + '/memory';
  const current = token => token === revision && dialog.open;
  const errorMessage = error => error instanceof TypeError ? t('无法连接电脑，请检查网络后重试。') : error.message;
  const lock = value => {
    busy = value;
    dialog.querySelectorAll('button:not([data-memory-action="close"])').forEach(button => { button.disabled = value; });
  };
  const render = () => { content.innerHTML = memoryView(data, { html, dateTime, chat }); };
  async function request(operation, done, message) {
    if (busy) return;
    const token = revision;
    controller?.abort();
    const activeController = new AbortController();
    controller = activeController;
    errorBox.textContent = '';
    statusBox.textContent = message;
    lock(true);
    const timeout = setTimeout(() => activeController.abort(new Error(t('请求超时，操作结果尚未确认。请刷新记忆后核对。'))), 20000);
    try {
      const result = await operation(activeController.signal);
      if (!current(token)) return;
      await done(result, activeController.signal, token);
      if (current(token)) statusBox.textContent = '';
    } catch (error) {
      if (current(token)) {
        errorBox.textContent = errorMessage(error);
        statusBox.textContent = '';
      }
    } finally {
      clearTimeout(timeout);
      if (current(token)) lock(false);
      if (controller === activeController) controller = undefined;
    }
  }
  function reload() {
    const target = path();
    return request(signal => api(target, 'GET', undefined, signal), value => { data = value; render(); }, t('正在读取记忆…'));
  }
  function editor(id, removing) {
    const entry = data?.entries?.find(item => item.id === id);
    if (!entry) return;
    const article = [...content.querySelectorAll('[data-memory-id]')].find(node => node.dataset.memoryId === id);
    const box = article?.querySelector('[data-memory-editor]');
    if (!box) return;
    if (content.querySelector('form')) {
      statusBox.textContent = t('请先保存或取消正在修正的记忆。');
      return;
    }
    // The editor lives outside the workbench redraw and keeps unsaved text on polling.
    content.querySelectorAll('[data-memory-editor]').forEach(node => { if (node !== box) node.replaceChildren(); });
    box.innerHTML = removing ? `<div class="inline-confirm"><p>${t('删除后，这条记忆将不再用于后续工作。')}</p><div class="actions">` +
      `<button type="button" data-memory-action="cancel-edit">${t('取消')}</button><button type="button" class="danger" data-memory-action="confirm-delete" data-id="` + html(id) + `">${t('删除记忆')}</button></div></div>` :
      '<form class="form memory-edit" data-id="' + html(id) + `"><label class="field"><span>${t('修正这条记忆')}</span>` +
      '<textarea name="text" rows="5" maxlength="4000" required>' + html(entry.text) + '</textarea></label>' +
      `<p class="sub">${t('保存后标为用户修正，后续工作优先使用。')}</p><div class="actions"><button type="button" data-memory-action="cancel-edit">${t('取消')}</button>` +
      `<button class="primary" type="submit">${t('保存修正')}</button></div></form>`;
    box.querySelector('textarea, button')?.focus();
  }
  async function mutate(method, suffix, body, success) {
    const target = path();
    return request(signal => api(target + suffix, method, body, signal), async (result, signal, token) => {
      // Fetch against the original Bot even if another dialog is opened while this request runs.
      const refreshed = await api(target, 'GET', undefined, signal);
      if (!current(token)) return;
      data = refreshed;
      render();
      importBox.replaceChildren();
      importBundle = undefined;
      toast(typeof success === 'function' ? success(result) : success);
    }, t('正在保存记忆…'));
  }
  dialog.addEventListener('click', event => {
    const button = event.target.closest('button[data-memory-action]');
    if (!button) return;
    const action = button.dataset.memoryAction;
    if (action === 'close') return dialog.close();
    if (busy) return;
    if (action === 'refresh') {
      if (content.querySelector('form')) {
        statusBox.textContent = t('请先保存或取消正在修正的记忆。');
        return;
      }
      return void reload();
    }
    if (action === 'edit' || action === 'delete') return editor(button.dataset.id, action === 'delete');
    if (action === 'cancel-edit') {
      button.closest('[data-memory-editor]').replaceChildren();
      statusBox.textContent = '';
      return;
    }
    if (action === 'confirm-delete') return void mutate('DELETE', '/' + encodeURIComponent(button.dataset.id), {}, t('已删除这条记忆'));
    if (action === 'import') return fileInput.click();
    if (action === 'cancel-import') {
      importBundle = undefined;
      importBox.replaceChildren();
      return;
    }
    if (action === 'export') {
      const target = path();
      const filename = 'pip-memory-' + bot.id + '.json';
      void request(signal => api(target + '/export', 'GET', undefined, signal), bundle => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: 'application/json' }));
        const link = doc.createElement('a');
        link.href = url;
        link.download = filename;
        doc.body.append(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      }, t('正在准备导出…'));
    }
  });
  dialog.addEventListener('submit', event => {
    if (event.target.matches('.memory-import-form')) {
      event.preventDefault();
      if (busy || !importBundle) return;
      if (content.querySelector('form')) {
        statusBox.textContent = t('请先保存或取消正在修正的记忆。');
        return;
      }
      const selected = new FormData(event.target).get('target');
      const target = importTargets.find(item => item.id === selected);
      const mapping = memoryImportMapping(importBundle, target);
      void mutate('POST', '/import', { bundle: importBundle, ...(mapping ? { mapping } : {}) },
        result => `${t('已导入')} ` + number(result?.imported) + ` ${t('条，跳过')} ` + number(result?.skipped) + ` ${t('条重复或较旧记录')}`);
      return;
    }
    if (!event.target.matches('.memory-edit')) return;
    event.preventDefault();
    if (busy) return;
    const text = new FormData(event.target).get('text')?.trim();
    if (!text) {
      errorBox.textContent = t('请输入修正后的记忆。');
      return;
    }
    void mutate('PATCH', '/' + encodeURIComponent(event.target.dataset.id), { text }, t('已保存修正'));
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file || busy) return;
    const token = revision;
    errorBox.textContent = '';
    try {
      if (file.size > 4 * 1024 * 1024) throw new Error(t('记忆文件不能超过 4 MB。'));
      const bundle = JSON.parse(await file.text());
      if (!current(token)) return;
      if (bundle?.format !== 'pip-bot-memory' || bundle.version !== 1) throw new Error(t('请选择 Pip 导出的记忆 JSON 文件。'));
      if (!Array.isArray(bundle.entries) || !Array.isArray(bundle.episodes)) throw new Error(t('记忆文件缺少有效记录。'));
      importBundle = bundle;
      importTargets = (state?.data?.bindings || []).filter(item => item.botId === bot.id);
      importBox.innerHTML = `<form class="form memory-import-form"><p>${t('已选择：')}` + html(file.name) +
        `${t('，包含')} ` + bundle.entries.length + ` ${t('条记忆、')}` + bundle.episodes.length + ` ${t('条工作记录。')}</p>` +
        `<label class="field"><span>${t('项目记忆关联到')}</span><select name="target"><option value="">${t('保留为项目待绑定')}</option>` +
        importTargets.map(target => '<option value="' + html(target.id) + '">' + html(target.cwd || target.projectId || t('默认工作目录')) + '</option>').join('') +
        `</select><small>${t('选择目标后，文件中的所有项目记忆都关联到该项目。此 Bot 的通用记忆不受影响。未绑定的项目记忆不会用于工作，可之后带着目标项目重新导入。')}</small></label>` +
        `<div class="actions"><button type="button" data-memory-action="cancel-import">${t('取消')}</button><button type="submit" class="primary">${t('导入到此 Bot')}</button></div></form>`;
      importBox.querySelector('select')?.focus();
    } catch (error) {
      if (current(token)) errorBox.textContent = error instanceof SyntaxError ? t('文件不是有效的 JSON，请选择 Pip 导出的记忆文件。') : errorMessage(error);
    }
  });
  dialog.addEventListener('close', () => {
    if (dialog.open) return;
    revision++;
    controller?.abort();
    controller = undefined;
    busy = false;
    data = undefined;
    content.replaceChildren();
    importBox.replaceChildren();
    importBundle = undefined;
    errorBox.textContent = statusBox.textContent = '';
  });
  return {
    open(selected) {
      if (!selected) return;
      revision++;
      controller?.abort();
      lock(false);
      bot = selected;
      data = undefined;
      content.replaceChildren();
      importBox.replaceChildren();
      importBundle = undefined;
      errorBox.textContent = statusBox.textContent = '';
      title.textContent = selected.name + ` ${t('· 记忆与成长')}`;
      if (!dialog.open) dialog.showModal();
      void reload();
    },
  };
}
