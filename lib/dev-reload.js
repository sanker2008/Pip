// Only injected into pages served from a development checkout.
(() => {
  let previous;
  let reloadPending = false;
  async function check() {
    try {
      const response = await fetch('/dev-revisions', { cache: 'no-store' });
      if (!response.ok) return;
      const current = await response.json();
      if (previous) {
        reloadPending ||= current.start !== previous.start;
        for (const [file, revision] of Object.entries(current.files)) {
          if (revision === previous.files[file]) continue;
          if (file.endsWith('.css')) {
            for (const link of document.querySelectorAll('link[rel="stylesheet"]')) {
              const url = new URL(link.href);
              if (url.pathname !== '/' + file) continue;
              url.searchParams.set('dev', revision);
              link.href = url.href;
            }
          } else {
            reloadPending = true;
          }
        }
      }
      previous = current;
      const editing = [...document.querySelectorAll('textarea, input, [contenteditable="true"]')]
        .some(field => field.getClientRects().length && (field.matches(':focus') ||
          (field.isContentEditable ? field.textContent : field.value !== field.defaultValue)));
      if (reloadPending && !editing && !document.querySelector('dialog[open]')) location.reload();
    } catch { /* The gateway can briefly disconnect during development. */ }
    finally { setTimeout(check, 1000); }
  }
  void check();
})();
