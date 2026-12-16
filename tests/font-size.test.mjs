import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';

function createThemeEnvironment(initialStorage = {}) {
  const storageData = new Map(Object.entries(initialStorage));
  const localStorage = {
    getItem: key => (storageData.has(key) ? storageData.get(key) : null),
    setItem: (key, value) => storageData.set(key, String(value)),
    removeItem: key => storageData.delete(key),
    clear: () => storageData.clear(),
  };

  const docListeners = new Map();
  const winListeners = new Map();
  const elements = new Map();

  function makeSelect(id, options) {
    const listeners = new Map();
    const el = {
      id,
      value: options[0] ?? '',
      options,
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type) {
        for (const fn of listeners.get(type) ?? []) fn({ target: el });
      },
    };
    elements.set(id, el);
    return el;
  }

  const appearance = makeSelect('appearance', ['system', 'light', 'dark']);
  const fontSize = makeSelect('font-size', ['small', 'medium', 'large', 'xlarge']);

  const documentElement = {
    dataset: {},
    classList: { add() {} },
  };
  const themeColor = { content: '' };

  const document = {
    documentElement,
    body: { append() {} },
    querySelector: selector => (selector === 'meta[name="theme-color"]' ? themeColor : null),
    getElementById: id => elements.get(id) ?? null,
    createElementNS: () => ({
      classList: { add() {} },
      setAttribute() {},
      innerHTML: '',
    }),
    createElement: () => ({
      width: 0,
      height: 0,
      getContext: () => null,
    }),
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
  };

  const windowObj = {
    localStorage,
    document,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    dispatchEvent(event) {
      for (const fn of winListeners.get(event.type) ?? []) fn(event);
      return true;
    },
    Event: class Event {
      constructor(type) {
        this.type = type;
      }
    },
  };

  return {
    windowObj,
    document,
    localStorage,
    appearance,
    fontSize,
    storageData,
    ready() {
      for (const fn of docListeners.get('DOMContentLoaded') ?? []) fn();
    },
    emitStorage(key) {
      windowObj.dispatchEvent({ type: 'storage', key });
    },
  };
}

async function runThemeScript(env) {
  const code = await readFile(new URL('../web/theme.js', import.meta.url), 'utf8');
  const context = vm.createContext({
    window: env.windowObj,
    document: env.document,
    localStorage: env.localStorage,
    matchMedia: env.windowObj.matchMedia,
    Event: env.windowObj.Event,
    CSS: { supports: () => false },
    requestAnimationFrame: cb => cb(),
  });
  vm.runInContext(code, context);
}

test('theme.js applies default, persisted, changed and cross-tab synced font sizes', async () => {
  const defaultEnv = createThemeEnvironment();
  await runThemeScript(defaultEnv);
  assert.equal(defaultEnv.document.documentElement.dataset.fontSize, 'medium');
  defaultEnv.ready();
  assert.equal(defaultEnv.fontSize.value, 'medium');

  let resizes = 0;
  defaultEnv.windowObj.addEventListener('resize', () => { resizes++; });
  defaultEnv.fontSize.value = 'large';
  defaultEnv.fontSize.dispatch('change');
  assert.equal(defaultEnv.document.documentElement.dataset.fontSize, 'large');
  assert.equal(defaultEnv.storageData.get('pip.fontSize'), 'large');
  assert.equal(resizes, 1);

  // Invalid selection does not overwrite the active value.
  defaultEnv.fontSize.value = 'huge';
  defaultEnv.fontSize.dispatch('change');
  assert.equal(defaultEnv.fontSize.value, 'large');
  assert.equal(defaultEnv.document.documentElement.dataset.fontSize, 'large');

  // Cross-tab storage update and storage.clear() reset.
  defaultEnv.storageData.set('pip.fontSize', 'xlarge');
  defaultEnv.emitStorage('pip.fontSize');
  assert.equal(defaultEnv.document.documentElement.dataset.fontSize, 'xlarge');
  assert.equal(defaultEnv.fontSize.value, 'xlarge');

  defaultEnv.storageData.clear();
  defaultEnv.emitStorage(null);
  assert.equal(defaultEnv.document.documentElement.dataset.fontSize, 'medium');
  assert.equal(defaultEnv.fontSize.value, 'medium');

  // Invalid persisted value falls back to medium.
  const invalidEnv = createThemeEnvironment({ 'pip.fontSize': 'invalid' });
  await runThemeScript(invalidEnv);
  assert.equal(invalidEnv.document.documentElement.dataset.fontSize, 'medium');

  // Valid persisted value applies synchronously before DOMContentLoaded.
  const smallEnv = createThemeEnvironment({ 'pip.fontSize': 'small' });
  await runThemeScript(smallEnv);
  assert.equal(smallEnv.document.documentElement.dataset.fontSize, 'small');
  smallEnv.ready();
  assert.equal(smallEnv.fontSize.value, 'small');
});

test('pip.html, en.json and theme-tokens.css expose and style all font size options', async () => {
  const [pipHtml, enJsonRaw, tokensCss] = await Promise.all([
    readFile(new URL('../web/pip.html', import.meta.url), 'utf8'),
    readFile(new URL('../web/en.json', import.meta.url), 'utf8'),
    readFile(new URL('../web/theme-tokens.css', import.meta.url), 'utf8'),
  ]);

  const selectMatch = /<select id="font-size">([\s\S]*?)<\/select>/.exec(pipHtml);
  assert.ok(selectMatch, 'pip.html must contain #font-size select');
  for (const [value, label] of [['small', '小'], ['medium', '标准'], ['large', '大'], ['xlarge', '特大']]) {
    assert.match(selectMatch[1], new RegExp(`<option value="${value}">${label}</option>`));
  }

  const en = JSON.parse(enJsonRaw);
  for (const key of ['字号', '小', '标准', '大', '特大']) {
    assert.equal(typeof en[key], 'string');
    assert.ok(en[key].length > 0);
  }

  assert.match(tokensCss, /--font-scale:\s*1;/);
  assert.match(tokensCss, /:root\[data-font-size="small"\]\s*\{\s*--font-scale:\s*\.92;\s*\}/);
  assert.match(tokensCss, /:root\[data-font-size="large"\]\s*\{\s*--font-scale:\s*1\.1;\s*\}/);
  assert.match(tokensCss, /:root\[data-font-size="xlarge"\]\s*\{\s*--font-scale:\s*1\.2;\s*\}/);
});
