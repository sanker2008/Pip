(() => {
  const key = 'pip.appearance';
  const fontKey = 'pip.fontSize';
  const fontSizes = new Set(['small', 'medium', 'large', 'xlarge']);
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const themeColor = document.querySelector('meta[name="theme-color"]');
  let preference = readPreference();
  let fontSize = readFontSize();
  let picker;
  let fontPicker;

  function readPreference() {
    try {
      const value = localStorage.getItem(key);
      if (value === 'light' || value === 'dark') return value;
    } catch {}
    return 'system';
  }

  function readFontSize() {
    try {
      const value = localStorage.getItem(fontKey);
      if (fontSizes.has(value)) return value;
    } catch {}
    return 'medium';
  }

  function apply() {
    const dark = preference === 'dark' || (preference === 'system' && system.matches);
    document.documentElement.dataset.theme = dark ? 'dark' : 'light';
    if (themeColor) themeColor.content = dark ? '#15171d' : '#fcfcfb';
    if (picker) picker.value = preference;
  }

  function applyFontSize() {
    document.documentElement.dataset.fontSize = fontSize;
    if (fontPicker) fontPicker.value = fontSize;
  }

  // Object bounding box coordinates keep both silhouettes cropped on narrow screens.
  document.addEventListener('DOMContentLoaded', () => {
    const shapes = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    shapes.classList.add('glass-optics');
    shapes.setAttribute('aria-hidden', 'true');
    shapes.innerHTML = `<defs>
      <clipPath id="pip-green" clipPathUnits="objectBoundingBox">
        <path d="M.53 .25 L.76 .107 Q.86 .04 .94 .15 L1.1 .4 L1.03 .65 Q1 .72 .93 .75 L.68 .87 Q.57 .91 .51 .78 L.455 .53 Q.41 .33 .53 .25Z"/>
      </clipPath>
      <clipPath id="pip-blue" clipPathUnits="objectBoundingBox">
        <path d="M0 .52 Q.04 .52 .12 .57 L.29 .69 Q.44 .79 .32 1.1 H0Z"/>
      </clipPath>
    </defs>`;
    document.body.append(shapes);
  });
  apply();
  applyFontSize();
  system.addEventListener('change', apply);
  window.addEventListener('storage', event => {
    if (event.key === key || event.key === null) {
      preference = readPreference();
      apply();
    }
    if (event.key === fontKey || event.key === null) {
      fontSize = readFontSize();
      applyFontSize();
      window.dispatchEvent(new Event('resize'));
    }
  });
  document.addEventListener('DOMContentLoaded', () => {
    picker = document.getElementById('appearance');
    if (picker) {
      picker.value = preference;
      picker.addEventListener('change', () => {
        preference = picker.value;
        apply();
        try { localStorage.setItem(key, preference); } catch {}
      });
    }
    fontPicker = document.getElementById('font-size');
    if (fontPicker) {
      fontPicker.value = fontSize;
      fontPicker.addEventListener('change', () => {
        if (!fontSizes.has(fontPicker.value)) {
          fontPicker.value = fontSize;
          return;
        }
        fontSize = fontPicker.value;
        applyFontSize();
        try { localStorage.setItem(fontKey, fontSize); } catch {}
        window.dispatchEvent(new Event('resize'));
      });
    }
  });
})();

// One shared displacement map. Only the rim samples displaced backdrop pixels;
// labels and icons are painted afterwards, so small text stays sharp.
document.addEventListener('DOMContentLoaded', () => {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  const groups = '.workspace-pages, .settings-nav, .status-filters, .engine-switch';
  const selected = '[aria-current="page"], [aria-pressed="true"]';
  document.addEventListener('click', event => {
    const group = event.target.closest(groups);
    const previous = group?.querySelector(selected);
    if (!previous || reduced.matches || !previous.animate) return;
    const from = previous.getBoundingClientRect();
    // Filters may rebuild their buttons and hash navigation completes asynchronously.
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const next = group.querySelector(selected);
      if (!next || next === previous || reduced.matches) return;
      const to = next.getBoundingClientRect();
      if (!from.width || !to.width || Math.abs(from.top - to.top) > 90) return;
      const dx = from.left - to.left + (from.width - to.width) / 2;
      const dy = from.top - to.top;
      if (Math.abs(dx) + Math.abs(dy) < 1) return;
      next.animate([
        { transform: `translate(${dx}px, ${dy}px) scaleX(${from.width / to.width})` },
        { transform: `translate(${dx * .35}px, ${dy * .35}px) scale(1.12,.96)`, offset: .35 },
        { transform: 'none' },
      ], { pseudoElement: '::before', duration: 340, easing: 'cubic-bezier(.23,1.12,.4,1)' });
    }));
  }, true);

  if (!CSS.supports('backdrop-filter', 'url(#pip-rim)') || !window.SVGFEDisplacementMapElement) return;
  const map = document.createElement('canvas');
  map.width = 160;
  map.height = 80;
  const ctx = map.getContext('2d');
  if (!ctx) return;
  const pixels = ctx.createImageData(map.width, map.height);
  for (let y = 0; y < map.height; y++) {
    for (let x = 0; x < map.width; x++) {
      const u = (x + .5) / map.width - .5;
      const v = (y + .5) / map.height - .5;
      const i = (y * map.width + x) * 4;
      pixels.data[i] = 128 - 124 * (2 * u) ** 11;
      pixels.data[i + 1] = 128 - 124 * (2 * v) ** 11;
      pixels.data[i + 3] = 255;
    }
  }
  ctx.putImageData(pixels, 0, 0);
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('glass-optics');
  svg.innerHTML = `<defs><filter id="pip-rim" color-interpolation-filters="sRGB" x="0" y="0" width="100%" height="100%">
    <feImage href="${map.toDataURL()}" width="100%" height="100%" preserveAspectRatio="none" result="map"/>
    <feDisplacementMap in="SourceGraphic" in2="map" scale="20" xChannelSelector="R" yChannelSelector="G"/>
  </filter></defs>`;
  document.body.append(svg);
  document.documentElement.classList.add('glass-ready');
});
