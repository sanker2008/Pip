// Let the browser handle API calls, pairing and conversation data normally.
self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.mode !== 'navigate' || request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin + url.pathname !== self.registration.scope) return;
  event.respondWith(fetch(request).catch(() => new Response(
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="color-scheme" content="light dark">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1"><title>Pip</title>' +
    '<script>try{const t=localStorage.getItem("pip.appearance");if(t==="light"||t==="dark")document.documentElement.style.colorScheme=t}catch{}</script>' +
    '<style>body{margin:0;min-height:100dvh;display:grid;place-items:center;font:16px/1.6 system-ui;' +
    'background:linear-gradient(130deg,light-dark(#fcfcfb,#173052),light-dark(#eaf6f1,#162038))}' +
    'main{margin:20px;padding:28px;border-radius:26px;background:#ffffff24;box-shadow:inset 0 1px #ffffff80,0 12px 40px #142d5224}' +
    'h1{margin:0}a{display:inline-block;padding:9px 20px;background:#1258cb;border-radius:30px;color:white;text-decoration:none}</style>' +
    '<main><h1>Pip</h1><p>无法连接远程服务。请检查网络后重试。</p><a href="./">重新连接</a></main>' +
    '<script>try{if(localStorage.getItem("pip.language")==="en"){document.documentElement.lang="en";document.querySelector("p").textContent="Cannot reach the remote service. Check your connection and try again.";document.querySelector("a").textContent="Reconnect"}}catch{}</script></html>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } },
  )));
});
