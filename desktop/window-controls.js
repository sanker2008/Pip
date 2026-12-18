(() => {
  if (document.querySelector('.pip-window-tools')) return;
  const tools = document.createElement('div');
  tools.className = 'pip-window-tools';
  const english = document.documentElement.lang.startsWith('en');
  for (const [name, icon, zh, en] of [
    ['minimize', '−', '最小化', 'Minimize'],
    ['maximize', '□', '最大化或还原', 'Maximize or restore'],
    ['close', '×', '关闭', 'Close']
  ]) {
    const link = document.createElement('a');
    link.href = '/_pip/window/' + name;
    link.textContent = icon;
    link.title = english ? en : zh;
    link.setAttribute('aria-label', link.title);
    tools.append(link);
  }

  const stylesheet = new CSSStyleSheet();
  stylesheet.replaceSync(`.pip-window-tools {position:fixed;top:0;right:4px;z-index:20;display:flex;align-items:center;color:var(--ink,CanvasText)}
    .pip-window-tools a {display:grid;place-items:center;width:26px;height:20px;color:inherit;text-decoration:none;font:15px/1 system-ui;border-radius:6px}
    .pip-window-tools a:hover {background:rgba(128,128,128,.18)}
    .pip-window-tools a:last-child:hover {background:#c42b36;color:white}
    body:has(.pip-window-tools) :is(#workspace-nav,.room-head,.chat-head) {app-region:drag}
    #workspace-nav :is(a,button,input,select),.room-head :is(a,button,input),.chat-head :is(a,button,input),.pip-window-tools {app-region:no-drag}
    @media(min-width:1000px) {
      body:has(#shell.workspace-frame:not([hidden]) #workspace-nav) .pip-window-tools {position:absolute;top:44px;right:calc((100% - min(92vw,1320px))/2 + 14px)}
      body:has(.pip-window-tools) #shell.workspace-frame #team-actions {right:calc((100% - var(--bar))/2 + 100px)}
      body:has(.pip-window-tools) #shell.workspace-frame .workspace-rail {padding-right:100px}
    }`);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, stylesheet];
  document.body.append(tools);
})();
