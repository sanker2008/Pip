import { t } from './i18n.js';

const prefix = 'pip.computer.';
const valid = /^[a-f0-9]{32}$/;

export function computerDirectory(storage, path) {
  const id = /^\/link\/([a-f0-9]{32})\/$/.exec(path)?.[1];
  if (!id) return null;
  const key = prefix + id;
  return {
    id,
    remember() {
      if (storage.getItem(key) === null) storage.setItem(key, '');
    },
    rename(name) {
      const label = typeof name === 'string' ? name.trim().slice(0, 80) : '';
      const saved = storage.getItem(key);
      // A heartbeat in an older tab must not undo removal in another tab.
      if (label && saved !== null && saved !== label) storage.setItem(key, label);
    },
    forget(other) {
      if (valid.test(other)) storage.removeItem(prefix + other);
    },
    list() {
      const entries = [];
      for (let i = 0; i < storage.length; i++) {
        const item = storage.key(i);
        if (!item?.startsWith(prefix)) continue;
        const other = item.slice(prefix.length);
        if (!valid.test(other)) continue;
        entries.push({ id: other, name: storage.getItem(item)?.slice(0, 80) || 'Pip',
          current: other === id, href: '/link/' + other + '/' });
      }
      return entries.sort((a, b) => Number(b.current) - Number(a.current) || a.name.localeCompare(b.name));
    },
  };
}

async function activityLabel(entry) {
  try {
    const response = await fetch(entry.href + 'api/workbench/activity', {
      cache: 'no-store', signal: AbortSignal.timeout(5000),
    });
    if (response.status === 401) return t('需要重新配对');
    if (response.status === 404) return t('请更新电脑端 Pip');
    if (response.ok) {
      const { running, queued, waiting } = await response.json();
      const counts = [[waiting, t('等待授权')], [running, t('执行中')], [queued, t('排队中')]];
      if (counts.every(([n]) => Number.isSafeInteger(n) && n >= 0)) {
        return counts.filter(([n]) => n).map(([n, name]) => name + ' ' + n).join(' · ') || t('暂无进行中的任务');
      }
    }
  } catch { /* A slow or unavailable computer must not block the other rows. */ }
  return t('电脑暂不可用');
}

export async function checkActivity(rows) {
  const queue = rows.values();
  async function worker() {
    for (const [entry, status] of queue) {
      if (status.isConnected) status.textContent = await activityLabel(entry);
    }
  }
  await Promise.all([worker(), worker(), worker()]);
}

export function setupComputers() {
  let directory;
  try { directory = computerDirectory(localStorage, location.pathname); } catch { return; }
  if (!directory) return;
  const settings = document.getElementById('computer-list');
  const gate = document.getElementById('gate-computers');
  const check = document.getElementById('computer-activity');
  let rowsForCheck = [];
  check.onclick = async () => {
    if (check.disabled) return;
    check.disabled = true;
    const rows = rowsForCheck;
    for (const [, status] of rows) status.textContent = t('正在查询…');
    try {
      await checkActivity(rows);
      if (rows === rowsForCheck) check.textContent = t('刷新') + ' · ' + new Date().toTimeString().slice(0, 5);
    } finally {
      check.disabled = false;
    }
  };
  let previous = '';
  let lastName;

  function refresh(change) {
    let entries;
    try {
      change?.();
      entries = directory.list();
    } catch { return; }
    const fingerprint = JSON.stringify(entries);
    if (previous === fingerprint) return;
    previous = fingerprint;
    rowsForCheck = [];
    check.hidden = entries.length < 2;
    check.textContent = t('查看任务概览');
    for (const container of [settings, gate]) {
      const rows = entries.filter(entry => container === settings || !entry.current);
      container.parentElement.hidden = !rows.length;
      container.replaceChildren();
      for (const entry of rows) {
        const row = document.createElement('div');
        const label = document.createElement(entry.current ? 'span' : 'a');
        label.textContent = entry.name + ' · ' + entry.id.slice(-6);
        label.dir = 'auto';
        if (!entry.current) label.href = entry.href;
        row.append(label);
        if (entry.current) {
          const current = document.createElement('small');
          current.textContent = t('当前电脑');
          row.append(current);
        } else {
          const remove = document.createElement('button');
          remove.className = 'compact';
          remove.type = 'button';
          remove.textContent = t('从列表移除');
          remove.setAttribute('aria-label', remove.textContent + ' ' + label.textContent);
          remove.onclick = () => refresh(() => directory.forget(entry.id));
          row.append(remove);
        }
        container.append(row);
        if (container === settings) {
          const status = document.createElement('small');
          status.className = 'computer-activity';
          status.setAttribute('role', 'status');
          rowsForCheck.push([entry, status]);
          container.append(status);
        }
      }
    }
  }
  window.addEventListener('storage', event => {
    if (event.key === null || event.key.startsWith(prefix)) refresh();
  });
  window.addEventListener('pageshow', () => refresh());
  refresh();
  return {
    connected: () => {
      lastName = undefined;
      refresh(() => directory.remember());
    },
    rename: name => {
      if (name === lastName) return;
      lastName = name;
      refresh(() => directory.rename(name));
    },
    revoked: () => refresh(() => directory.forget(directory.id)),
  };
}
