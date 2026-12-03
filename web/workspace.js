const pages = [
  ['team', './#team', 'robot', '工作台'],
  ['tasks', './#tasks', 'calendar', '工作安排'],
  ['runs', './#runs', 'terminal', '运行记录'],
  ['chat', './chat', 'conversation', '会话'],
  ['settings', './#settings', 'settings', '设置'],
];

export function icon(name) {
  return '<svg class="workspace-icon" aria-hidden="true"><use href="./icons.svg#' + name + '"/></svg>';
}

export function workspaceNav(active) {
  const rail = document.getElementById('workspace-nav');
  const links = pages.map(([id, href, glyph, title]) =>
    '<a data-page="' + id + '" href="' + href + '">' + icon(glyph) + '<span>' + title + '</span></a>');
  rail.innerHTML = '<a class="workspace-brand" href="./"><img src="./codex-link.png" width="44" height="44" alt="">' +
    '<span class="workspace-brand-copy"><span class="workspace-brand-name">Pip<small id="workbench-version" hidden></small></span>' +
    '<span class="workspace-brand-subtitle">AI 工作空间</span></span></a>' +
    '<p class="workspace-caption" aria-hidden="true">WORKSPACE</p>' +
    '<nav class="workspace-pages" aria-label="Pip 工作台">' + links.slice(0, 4).join('') +
    '<div class="workspace-utility">' + links[4] + '</div></nav>' +
    '<div class="workspace-companion"><img src="./avatars/monster-07.png" width="44" height="44" alt="" loading="lazy">' +
    '<p>管理伙伴与项目<br>查看任务进度</p></div>' +
    '<div class="workspace-connection"><i aria-hidden="true"></i><span id="workspace-device">本机服务</span></div>';
  setWorkspacePage(active);
}

export function setWorkspacePage(active) {
  document.querySelectorAll('#workspace-nav [data-page]').forEach(link => {
    if (link.dataset.page === active) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  });
}
