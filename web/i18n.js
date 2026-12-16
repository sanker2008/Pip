// Localize application copy at its source. Bot names, messages and files are user data.
const storageKey = 'pip.language';
const page = globalThis.document?.documentElement?.hasAttribute?.('data-pip-ui');
function readLanguage() {
  try {
    const saved = localStorage.getItem(storageKey);
    if (saved === 'en' || saved === 'zh-CN') return saved;
  } catch {}
  return globalThis.navigator?.userAgent?.includes('PipLocale/en') ? 'en' : 'zh-CN';
}

export const locale = page ? readLanguage() : 'zh-CN';
const english = locale === 'en' ? await fetch(new URL('./en.json', import.meta.url)).then(response => {
  if (!response.ok) throw new Error('Could not load the English interface.');
  return response.json();
}) : {};
export function t(source, ...values) {
  const pattern = Object.hasOwn(english, source) ? english[source] : source;
  return values.length ? pattern.replace(/\{(\d+)\}/g, (_, index) => values[index]) : pattern;
}

if (page) {
  document.documentElement.lang = locale;
  if (locale === 'en') {
    // Module initialization runs before the app renders API data or restores drafts.
    document.title = t(document.title);
    const nodes = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (nodes.nextNode()) {
      const node = nodes.currentNode;
      const key = node.data.trim();
      if (key && Object.hasOwn(english, key)) node.data = node.data.replace(key, () => english[key]);
    }
    for (const field of ['aria-label', 'placeholder', 'title', 'alt']) {
      for (const el of document.querySelectorAll('[' + field + ']')) el.setAttribute(field, t(el.getAttribute(field)));
    }
  }
  for (const select of document.querySelectorAll('[data-language-picker]')) {
    select.value = locale;
    select.addEventListener('change', () => {
      try { localStorage.setItem(storageKey, select.value); }
      catch { select.value = locale; return; }
      location.reload();
    });
  }
}
