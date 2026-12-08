const endpoint = 'api/local-settings';

export function createSettings({ $, api, html, dateTime, refreshName, refreshWorkbench }) {
  const isDesktop = navigator.userAgent.includes('PipDesktop/1.0');
  const isWindowsDesktop = isDesktop && navigator.userAgent.includes('Windows');
  const tabs = [...document.querySelectorAll('#settings-nav a')];
  for (const tab of tabs) tab.hidden = !isDesktop && tab.dataset.settings !== 'general';
  $('settings-nav').hidden = !isDesktop;

  let page;
  let scope;
  let savingStartup;
  let timer;
  let devices;
  let command = false;
  let revision = 0;
  let editing;
  let confirmingRevoke;
  let confirmingDisable;
  let syncState;
  let syncBusy = false;
  let revealedKey = '';
  let confirmingSyncDisable = false;

  function feedback(id, message = '', error = false) {
    $(id).textContent = message;
    $(id).classList.toggle('error', error);
  }

  async function setQrImage(img, src) {
    if (!src) {
      delete img.dataset.qrSource;
      img.removeAttribute('src');
      return;
    }
    if (img.dataset.qrSource === src) return;
    img.dataset.qrSource = src;
    try {
      const probe = new Image();
      probe.src = src;
      await probe.decode();
      if (img.dataset.qrSource !== src) return;
      const canvas = document.createElement('canvas');
      canvas.width = probe.naturalWidth;
      canvas.height = probe.naturalHeight;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(probe, 0, 0);
      const frame = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const px = frame.data;
      for (let i = 0; i < px.length; i += 4) {
        if (px[i] > 200 && px[i + 1] > 200 && px[i + 2] > 200) {
          px[i + 3] = 0;
        } else {
          px[i] = 255;
          px[i + 1] = 255;
          px[i + 2] = 255;
          px[i + 3] = 255;
        }
      }
      ctx.putImageData(frame, 0, 0);
      if (img.dataset.qrSource === src) img.src = canvas.toDataURL('image/png');
    } catch {
      if (img.dataset.qrSource === src) img.src = src;
    }
  }

  function request(path = '', data, signal = scope?.signal) {
    return api(endpoint + path, data === undefined ? 'GET' : 'POST', data, signal);
  }

  async function loadStartup(signal) {
    $('startup-settings').hidden = false;
    $('startup-option').hidden = true;
    $('startup-retry').hidden = true;
    feedback('startup-feedback', '正在读取登录启动设置…');
    try {
      await savingStartup?.catch(() => {});
      if (signal.aborted) return;
      const { enabled } = await request('/startup', undefined, signal);
      $('startup-settings').hidden = enabled === null;
      $('startup-enabled').checked = enabled === true;
      $('startup-enabled').disabled = false;
      $('startup-option').hidden = false;
      feedback('startup-feedback');
    } catch (error) {
      if (signal.aborted) return;
      feedback('startup-feedback', error.message, true);
      $('startup-retry').hidden = false;
    }
  }

  $('startup-retry').querySelector('button').onclick = () => void loadStartup(scope.signal);
  $('startup-enabled').onchange = async event => {
    const signal = scope.signal;
    const checkbox = event.target;
    const desired = checkbox.checked;
    checkbox.disabled = true;
    feedback('startup-feedback', '正在保存…');
    // Finish saving even if the user leaves General while the request is in flight.
    savingStartup = request('/startup', { enabled: desired }, null);
    try {
      const { enabled } = await savingStartup;
      if (signal.aborted) return;
      checkbox.checked = enabled;
      feedback('startup-feedback', enabled ? '已开启登录启动。' : '已关闭登录启动。');
    } catch (error) {
      if (signal.aborted) return;
      checkbox.checked = !desired;
      feedback('startup-feedback', error.message, true);
    } finally {
      savingStartup = undefined;
      if (!signal.aborted) checkbox.disabled = false;
    }
  };

  async function copy(text, field) {
    if (navigator.clipboard) {
      try { await navigator.clipboard.writeText(text); return; }
      catch { /* HTTP access over the LAN may lack clipboard permissions. */ }
    }
    const input = field || document.createElement('textarea');
    if (!field) {
      input.value = text;
      input.readOnly = true;
      input.className = 'visually-hidden';
      $('settings-' + page).append(input);
    }
    input.select();
    try {
      if (!document.execCommand('copy')) throw new Error('复制失败，请手动复制。');
    } finally { if (!field) input.remove(); }
  }

  function renderLanStatus(online, message) {
    const status = $('lan-online');
    const text = message ?? (online ? online + ' 个连接在线' : '暂无设备在线');
    status.toggleAttribute('data-online', online > 0);
    if (status.textContent !== text) status.textContent = text;
  }

  async function pollLanStatus(signal) {
    try {
      if (!document.hidden) {
        const deadline = AbortSignal.any?.([signal, AbortSignal.timeout(4000)]) ?? signal;
        const { online } = await request('/presence', undefined, deadline);
        if (!signal.aborted) renderLanStatus(online);
      }
    } catch {
      if (!signal.aborted) renderLanStatus(0, '暂时无法读取在线状态');
    } finally {
      if (!signal.aborted) timer = setTimeout(() => void pollLanStatus(signal), 2500);
    }
  }

  let tailRevision = 0;
  let tailTimer;
  async function loadTail(signal, action = '') {
    const revision = ++tailRevision;
    const toggle = $('tail-toggle');
    clearTimeout(tailTimer);
    toggle.setAttribute('aria-disabled', 'true');
    try {
      const state = await request('/tailscale' + action, action ? {} : undefined, signal);
      if (signal.aborted || revision !== tailRevision) return;
      toggle.setAttribute('aria-pressed', String(state.enabled));
      $('tail-pairing').hidden = !state.url;
      $('tail-url').value = state.url;
      $('tail-pin').value = $('lan-pin').value;
      void setQrImage($('tail-qr'), state.image || '');
      feedback('tail-status', state.message || (state.enabled ? '已开启，手机扫码后输入配对码。' : '已关闭'));
      if (state.enabled) tailTimer = setTimeout(() => {
        if (!signal.aborted) void loadTail(signal);
      }, 15000);
    } catch (error) {
      if (!signal.aborted) feedback('tail-status', error.message, true);
    } finally {
      if (revision === tailRevision) toggle.removeAttribute('aria-disabled');
    }
  }
  $('tail-toggle').onclick = () => {
    const toggle = $('tail-toggle');
    if (!toggle.hasAttribute('aria-disabled')) {
      void loadTail(scope.signal, toggle.getAttribute('aria-pressed') === 'true' ? '/disable' : '/enable');
    }
  };

  async function loadConnection(signal) {
    $('connection-loading').hidden = false;
    $('connection-content').hidden = true;
    $('connection-retry').hidden = true;
    feedback('connection-status', '正在读取本机配置…');
    try {
      const { network, pin, url, image, relay, codexExe, computerName, reconnect } = await request('', undefined, signal);
      if (signal.aborted) return;
      const lan = new URL(url).hostname !== '127.0.0.1';
      const canEnableLan = network.some(entry => entry.address !== '127.0.0.1');
      $('lan-help').textContent = lan ? '手机与电脑连接同一网络后，扫码并输入配对码。' :
        canEnableLan ? '开启后，同一网络里的手机可以扫码配对。' :
          '连接 Wi-Fi 或网线后，重新打开此页即可开启局域网配对。';
      $('lan-setup').hidden = lan || !canEnableLan;
      $('lan-pairing').hidden = !lan;
      renderLanStatus(0, lan ? '正在读取在线状态…' : '');
      void setQrImage($('lan-qr'), lan ? image : '');
      $('lan-url').value = url;
      $('lan-pin').value = pin;
      void loadTail(signal);
      $('connection-name').value = computerName;
      $('connection-relay').value = relay;
      $('connection-codex').value = codexExe;
      $('connection-apply').hidden = !reconnect;
      const source = new URL(location.href);
      const applied = source.searchParams.get('connection') === 'applied';
      if (applied) {
        source.searchParams.delete('connection');
        history.replaceState(null, '', source);
      }
      feedback('connection-feedback', reconnect ? '有已保存的连接配置待应用。' : applied ? '连接配置已应用。' : '');
      feedback('lan-feedback');
      if (!$('lan-enable').hasAttribute('aria-disabled')) feedback('lan-setup-status');
      $('connection-loading').hidden = true;
      $('connection-content').hidden = false;
      if (lan) void pollLanStatus(signal);
    } catch (error) {
      if (signal.aborted) return;
      feedback('connection-status', error.message, true);
      $('connection-retry').hidden = false;
    }
  }

  $('connection-retry').onclick = () => void loadConnection(scope.signal);
  const connectionActions = {
    'lan-enable': ['lan-setup-status', '正在开启局域网配对…'],
    'connection-apply': ['connection-feedback', '正在应用连接…'],
  };
  const actionIds = Object.keys(connectionActions);
  $('connection-choose-codex').onclick = event => {
    if ($('connection-fields').disabled || actionIds.some(id => $(id).hasAttribute('aria-disabled'))) event.preventDefault();
  };
  window.addEventListener('pip:codex-selected', event => {
    if (page !== 'connection' || typeof event.detail !== 'string') return;
    $('connection-codex').value = event.detail;
    $('connection-codex').focus();
  });
  for (const [id, [status, message]] of Object.entries(connectionActions)) {
    $(id).onclick = event => {
      if (actionIds.some(key => $(key).hasAttribute('aria-disabled'))) {
        event.preventDefault();
        return;
      }
      $(id).setAttribute('aria-disabled', 'true');
      feedback(status, message);
    };
  }
  window.addEventListener('pip:connection-error', event => {
    const id = $('lan-enable').hasAttribute('aria-disabled') ? 'lan-enable' : 'connection-apply';
    $(id).removeAttribute('aria-disabled');
    feedback(connectionActions[id][0], event.detail || '无法应用连接，请重试。', true);
  });
  for (const name of ['url', 'pin']) {
    $('lan-copy-' + name).onclick = async () => {
      const field = $('lan-' + name);
      try { await copy(field.value, field); feedback('lan-feedback', name === 'url' ? '已复制地址。' : '已复制配对码。'); }
      catch (error) { feedback('lan-feedback', error.message, true); }
    };
  }
  $('lan-refresh-pin').onclick = async () => {
    const signal = scope.signal;
    const button = $('lan-refresh-pin');
    button.disabled = true;
    try {
      const { pin } = await request('/refresh-pin', {}, signal);
      $('lan-pin').value = pin;
      $('tail-pin').value = pin;
      feedback('lan-feedback', '已刷新。新设备请使用此配对码。');
    } catch (error) { if (!signal.aborted) feedback('lan-feedback', error.message, true); }
    finally { button.disabled = false; }
  };
  function connectionBusy(busy) {
    for (const id of ['connection-fields', 'connection-save', 'connection-test-relay']) $(id).disabled = busy;
  }
  $('connection-form').onsubmit = async event => {
    event.preventDefault();
    const signal = scope.signal;
    connectionBusy(true);
    try {
      const { reconnect, codexChanged } = await request('', {
        computerName: $('connection-name').value,
        relay: $('connection-relay').value, codexExe: $('connection-codex').value,
      }, signal);
      $('connection-apply').hidden = !reconnect;
      feedback('connection-feedback', '配置已保存。' + (reconnect ? '应用连接时，已连接的设备可能短暂断开。' : '') +
        (codexChanged ? 'Codex 路径将在下次启动 Pip 后台时生效。' : ''));
      void refreshName();
    } catch (error) { if (!signal.aborted) feedback('connection-feedback', error.message, true); }
    finally { connectionBusy(false); }
  };
  $('connection-test-relay').onclick = async () => {
    const signal = scope.signal;
    connectionBusy(true);
    feedback('connection-feedback', '正在测试中继…');
    try {
      await request('/test-relay', { relay: $('connection-relay').value }, signal);
      feedback('connection-feedback', '已连接到 Pip 中继。');
    } catch (error) { if (!signal.aborted) feedback('connection-feedback', error.message, true); }
    finally { connectionBusy(false); }
  };
  function renderDevices() {
    const { configured, enabled, online, image, code, phones } = devices;
    $('devices-controls').hidden = false;
    $('devices-toggle').hidden = !configured || confirmingDisable;
    $('devices-toggle').textContent = enabled ? '关闭远程访问' : '开启远程访问';
    $('devices-toggle').disabled = command;
    $('devices-confirm-disable').hidden = !confirmingDisable;
    $('devices-disable').disabled = command;
    $('devices-connection').hidden = configured;
    $('devices-invite').hidden = !configured || !online || Boolean(image || code);
    $('devices-invite').disabled = command;
    $('devices-pairing').hidden = !image;
    void setQrImage($('devices-qr'), image || '');
    $('devices-approval').hidden = !code;
    $('devices-approve').disabled = command;
    $('devices-code').textContent = code || '';
    $('devices-list-section').hidden = !configured;
    $('devices-empty').hidden = phones.length > 0;
    $('devices-count').textContent = phones.length ? String(phones.length) : '';
    feedback('devices-status', !configured ? '配置 HTTPS 中继后即可从外网连接。' :
      enabled ? online ? '中继已连接。' : '正在连接中继…' : '远程访问已关闭。');
  }

  function renderPhones(focus) {
    $('devices-list').innerHTML = devices.phones.map(phone => {
      const id = html(phone.id);
      const name = html(phone.name || '手机 ' + phone.id.slice(-6));
      let details = '<div class="actions"><button type="button" data-device-action="edit" data-id="' + id + '">修改备注</button>' +
        '<button type="button" data-device-action="revoke" data-id="' + id + '">撤销授权</button></div>';
      if (editing === phone.id) details = '<form data-phone="' + id + '" class="device-form"><input aria-label="设备备注" name="name" maxlength="64" value="' + html(phone.name) + '">' +
        '<div class="actions"><button type="button" data-device-action="cancel" data-id="' + id + '">取消</button><button class="primary" type="submit">保存备注</button></div></form>';
      if (confirmingRevoke === phone.id) details = '<div class="inline-confirm"><p>撤销后，这台设备需要重新配对。</p><div class="actions">' +
        '<button type="button" data-device-action="cancel" data-id="' + id + '">取消</button>' +
        '<button type="button" class="danger" data-device-action="confirm" data-id="' + id + '">撤销授权</button></div></div>';
      return '<li><div class="device-meta"><strong>' + name + '</strong><small>' + (phone.lastSeenAt ? '最近连接 ' +
        html(dateTime(phone.lastSeenAt)) : '授权于 ' + html(dateTime(phone.added))) + '</small></div>' + details + '</li>';
    }).join('');
    if (focus) $('devices-list').querySelector(focus)?.focus();
  }

  function replaceDevices(next) {
    const updated = JSON.stringify(devices?.phones) !== JSON.stringify(next.phones);
    devices = next;
    renderDevices();
    if (updated && !editing && !confirmingRevoke) renderPhones();
  }

  async function pollDevices(signal) {
    clearTimeout(timer);
    const version = revision;
    try {
      if (!command && !document.hidden) {
        const data = await request('/devices', undefined, signal);
        if (!command && version === revision) replaceDevices(data);
      }
    } catch (error) {
      if (!signal.aborted && !command && version === revision) feedback('devices-status', error.message, true);
    } finally {
      if (!signal.aborted) timer = setTimeout(() => void pollDevices(signal), 2500);
    }
  }

  async function updateDevices(action, data = {}, result = '') {
    if (command || !devices) return false;
    const signal = scope.signal;
    revision++;
    command = true;
    renderDevices();
    feedback('devices-feedback', '正在处理…');
    try {
      const next = await request('/devices/' + action, data, signal);
      command = false;
      if (action === 'disable') confirmingDisable = false;
      if (action.startsWith('rename/')) editing = undefined;
      if (action.startsWith('revoke/')) confirmingRevoke = undefined;
      replaceDevices(next);
      feedback('devices-feedback', result);
      return true;
    } catch (error) {
      if (!signal.aborted) feedback('devices-feedback', error.message, true);
      return false;
    } finally {
      if (!signal.aborted) { command = false; renderDevices(); }
    }
  }

  $('devices-toggle').onclick = () => {
    if (!devices.enabled) { void updateDevices('enable'); return; }
    confirmingDisable = true;
    renderDevices();
    $('devices-cancel-disable').focus();
  };
  $('devices-cancel-disable').onclick = () => { confirmingDisable = false; renderDevices(); $('devices-toggle').focus(); };
  $('devices-disable').onclick = () => void updateDevices('disable', {}, '已关闭远程访问。');
  $('devices-invite').onclick = () => void updateDevices('invite');
  $('devices-approve').onclick = () => void updateDevices('approve/' + devices.code, {}, '设备已获授权。');
  $('devices-copy').onclick = async () => {
    try { await copy(devices.url); feedback('devices-feedback', '已复制邀请链接。'); }
    catch (error) { feedback('devices-feedback', error.message, true); }
  };
  $('devices-list').onclick = async event => {
    const button = event.target.closest('[data-device-action]');
    if (!button || command) return;
    const { deviceAction, id } = button.dataset;
    if (deviceAction === 'confirm') {
      button.disabled = true;
      const removed = await updateDevices('revoke/' + id, {}, '已撤销设备授权。');
      if (removed) $('devices-list-heading').focus();
      else button.disabled = false;
      return;
    }
    editing = deviceAction === 'edit' ? id : undefined;
    confirmingRevoke = deviceAction === 'revoke' ? id : undefined;
    renderPhones(editing ? '[name="name"]' : confirmingRevoke ? '[data-device-action="cancel"]' :
      '[data-device-action="edit"][data-id="' + CSS.escape(id) + '"]');
  };
  $('devices-list').onsubmit = async event => {
    event.preventDefault();
    if (command || !event.submitter || !event.target.dataset.phone) return;
    const { phone } = event.target.dataset;
    event.submitter.disabled = true;
    const saved = await updateDevices('rename/' + phone, { name: new FormData(event.target).get('name') }, '设备备注已保存。');
    if (saved) renderPhones('[data-device-action="edit"][data-id="' + CSS.escape(phone) + '"]');
    else event.submitter.disabled = false;
  };

  function clearSyncKey() {
    revealedKey = '';
    $('sync-key-value').textContent = '';
    $('sync-key-box').hidden = true;
  }

  function renderSync() {
    const s = syncState;
    if (!s) {
      for (const id of ['sync-no-relay', 'sync-setup', 'sync-active', 'sync-key-box', 'sync-confirm-disable']) $(id).hidden = true;
      return;
    }
    const configured = s.relayConfigured;
    const enabled = configured && s.enabled;
    $('sync-no-relay').hidden = configured;
    $('sync-setup').hidden = !configured || enabled;
    $('sync-active').hidden = !enabled;
    $('sync-confirm-disable').hidden = !enabled || !confirmingSyncDisable;
    $('sync-disable-ask').hidden = !enabled || confirmingSyncDisable;
    $('sync-key-box').hidden = !enabled || !revealedKey;
    $('sync-key-value').textContent = revealedKey || '';
    $('sync-reveal-key').textContent = revealedKey ? '隐藏同步密钥' : '显示同步密钥';
    for (const id of ['sync-create', 'sync-join-submit', 'sync-join-key', 'sync-now', 'sync-reveal-key', 'sync-copy-key', 'sync-disable-ask', 'sync-disable-confirm']) {
      $(id).disabled = syncBusy;
    }
    if (!configured) {
      feedback('sync-status', '尚未配置自建中继。');
    } else if (!enabled) {
      feedback('sync-status', '未开启同步。');
    } else if (s.syncing || syncBusy) {
      feedback('sync-status', '正在与中继同步…');
    } else if (s.lastError) {
      feedback('sync-status', '最近同步失败：' + s.lastError, true);
    } else {
      feedback('sync-status', '已开启，仅同步 Bot 身份、勾选技能和通用记忆。');
    }
    if (enabled) {
      const summary = s.lastSummary ? s.lastSummary.bots + ' 个伙伴 · ' + s.lastSummary.memories + ' 条通用记忆' : '等待首次同步';
      $('sync-meta').innerHTML =
        '<dt>中继地址</dt><dd>' + html(s.relayOrigin) + '</dd>' +
        '<dt>同步组标识</dt><dd><code>' + html(s.vaultId || '—') + '</code></dd>' +
        '<dt>云端版本</dt><dd>' + html(s.lastVersion ? 'v' + s.lastVersion : '尚未上传') + '</dd>' +
        '<dt>最近同步</dt><dd>' + html(s.lastSyncedAt ? dateTime(s.lastSyncedAt) : '—') + '</dd>' +
        '<dt>同步内容</dt><dd>' + html(summary) + '</dd>';
    } else {
      $('sync-meta').replaceChildren();
    }
  }

  async function loadSync(signal) {
    syncState = undefined;
    confirmingSyncDisable = false;
    clearSyncKey();
    feedback('sync-feedback');
    feedback('sync-status', '正在读取同步状态…');
    renderSync();
    try {
      const next = await request('/bot-sync', undefined, signal);
      if (signal.aborted) return;
      syncState = next;
      renderSync();
    } catch (error) {
      if (!signal.aborted) feedback('sync-status', error.message, true);
    }
  }

  async function runSyncAction(path, data, message) {
    if (syncBusy) return null;
    const signal = scope.signal;
    syncBusy = true;
    feedback('sync-feedback');
    renderSync();
    try {
      const next = await request(path, data, signal);
      if (signal.aborted) return null;
      syncState = next;
      if (next.key) revealedKey = next.key;
      confirmingSyncDisable = false;
      renderSync();
      feedback('sync-feedback', message);
      void refreshWorkbench?.();
      return next;
    } catch (error) {
      if (!signal.aborted) feedback('sync-feedback', error.message, true);
      return null;
    } finally {
      syncBusy = false;
      if (!signal.aborted) renderSync();
    }
  }

  $('sync-create').onclick = () => void runSyncAction('/bot-sync/create', {}, '已创建同步组并完成首次上传。请复制并保存同步密钥。');
  $('sync-join-form').onsubmit = async event => {
    event.preventDefault();
    const key = $('sync-join-key').value.trim();
    if (!key) return;
    const joined = await runSyncAction('/bot-sync/join', { key }, '已加入同步组并完成合并同步。');
    if (joined) $('sync-join-key').value = '';
  };
  $('sync-now').onclick = () => void runSyncAction('/bot-sync/now', {}, '同步完成。');
  $('sync-reveal-key').onclick = async () => {
    if (revealedKey) { clearSyncKey(); renderSync(); return; }
    const signal = scope.signal;
    syncBusy = true;
    renderSync();
    try {
      const { key } = await request('/bot-sync/key', undefined, signal);
      if (signal.aborted) return;
      revealedKey = key;
      renderSync();
    } catch (error) {
      if (!signal.aborted) feedback('sync-feedback', error.message, true);
    } finally {
      syncBusy = false;
      if (!signal.aborted) renderSync();
    }
  };
  $('sync-copy-key').onclick = async () => {
    const signal = scope.signal;
    try {
      let key = revealedKey;
      if (!key) {
        ({ key } = await request('/bot-sync/key', undefined, signal));
        if (signal.aborted) return;
      }
      await copy(key);
      feedback('sync-feedback', '已复制同步密钥。');
    } catch (error) {
      if (!signal.aborted) feedback('sync-feedback', error.message, true);
    }
  };
  $('sync-disable-ask').onclick = () => { confirmingSyncDisable = true; renderSync(); $('sync-disable-cancel').focus(); };
  $('sync-disable-cancel').onclick = () => { confirmingSyncDisable = false; renderSync(); $('sync-disable-ask').focus(); };
  $('sync-disable-confirm').onclick = async () => {
    clearSyncKey();
    await runSyncAction('/bot-sync/disable', {}, '已停用 Bot 同步。');
  };

  return function show(section) {
    const next = section == null ? undefined : isDesktop && ['connection', 'devices', 'sync'].includes(section) ? section : 'general';
    if (next === page) return;
    if (page === 'sync') clearSyncKey();
    scope?.abort();
    clearTimeout(timer);
    scope = new AbortController();
    page = next;
    for (const tab of tabs) {
      const active = tab.dataset.settings === page;
      if (active) tab.setAttribute('aria-current', 'page');
      else tab.removeAttribute('aria-current');
      $('settings-' + tab.dataset.settings).hidden = !active;
    }
    if (page === 'general' && isWindowsDesktop) void loadStartup(scope.signal);
    if (page === 'connection') void loadConnection(scope.signal);
    if (page === 'sync') void loadSync(scope.signal);
    if (page === 'devices') {
      devices = editing = confirmingRevoke = undefined;
      command = confirmingDisable = false;
      for (const id of ['devices-controls', 'devices-pairing', 'devices-approval', 'devices-confirm-disable', 'devices-list-section']) $(id).hidden = true;
      void setQrImage($('devices-qr'), '');
      $('devices-code').textContent = '';
      $('devices-list').replaceChildren();
      feedback('devices-feedback');
      feedback('devices-status', '正在读取设备状态…');
      void pollDevices(scope.signal);
    }
  };
}
