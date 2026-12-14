const primaryPages = [
  ['team', './#team', 'robot', '工作台'],
  ['runs', './#runs', 'terminal', '运行记录'],
];
const utilityPages = [
  ['chat', './chat', 'conversation', '底层会话'],
  ['settings', './#settings', 'settings', '设置'],
];

export function icon(name) {
  return '<svg class="workspace-icon" aria-hidden="true"><use href="./icons.svg#' + name + '"/></svg>';
}

export function insertSwarmCommand(input) {
  input.focus();
  const draft = input.value;
  if (/^\s*\/swarm\s/.test(draft)) return;
  const bareCommand = draft.trimStart() === '/swarm';
  const prefix = bareCommand ? ' ' : '/swarm ';
  if (input.maxLength >= 0 && draft.length + prefix.length > input.maxLength) {
    input.setCustomValidity('请缩短消息，为 /swarm 留出空间。');
    input.reportValidity();
    input.setCustomValidity('');
    return;
  }
  const position = bareCommand ? draft.length : 0;
  input.setRangeText(prefix, position, position, 'end');
  input.setSelectionRange(input.value.length, input.value.length);
  input.dispatchEvent(new Event('input', {bubbles:true}));
}

export function workspaceNav(active) {
  const rail = document.getElementById('workspace-nav');
  const link = ([id, href, glyph, title], cls = '') =>
    '<a aria-label="' + title + '" data-page="' + id + '"' + (cls ? ' class="' + cls + '"' : '') + ' href="' + href + '">' +
    icon(glyph) + '<span>' + title + '</span></a>';
  rail.innerHTML = '<a class="workspace-brand" href="./"><img class="pg-brand-logo" src="./pip.png" width="44" height="44" alt="">' +
    '<span class="workspace-brand-copy"><span class="workspace-brand-name">Pip<small id="workbench-version" hidden></small></span>' +
    '<span class="workspace-brand-subtitle">Bot 工作空间</span></span></a>' +
    '<p class="workspace-caption" aria-hidden="true">WORKSPACE</p>' +
    '<nav class="workspace-pages" aria-label="Pip 工作台">' +
    primaryPages.map(item => link(item)).join('') +
    '<div class="workspace-utility">' +
    utilityPages.map(item => link(item, item[0] === 'chat' ? 'workspace-utility-link' : '')).join('') +
    '</div></nav>' +
    '<div class="workspace-connection"><i aria-hidden="true"></i><span id="workspace-device">本机服务</span></div>';
  setWorkspacePage(active);
}

export function setWorkspacePage(active) {
  document.querySelectorAll('#workspace-nav [data-page]').forEach(link => {
    if (link.dataset.page === (active === 'room' ? 'team' : active)) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}
