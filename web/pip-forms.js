import { t } from './i18n.js';
import { avatarPresets, avatarBackgrounds, avatarBackgroundStyle, avatarBackgroundPresets, avatarBackground, applyAvatarBackgrounds, setAvatarBackground } from './avatar-presets.js';
import { effortLabel, orderedEfforts } from './reasoning-effort.js';

export function createForms(ctx) {
  const {state, html, api, wb, idPath, chat, byId, botName, projectLabel, scheduleLabel,
    dateTime, statuses, action, toast, refresh, loadCatalog, engineOf, engineLabel, botAvatar} = ctx;
  const dialog = document.getElementById('dialog');
  const body = document.getElementById('dialog-body');
  const inspector = document.getElementById('inspector-body');
  const errorBox = () => body.querySelector('form > [role=alert]');
  const errorMessage = error => error instanceof TypeError ? t('无法连接电脑，请检查网络后重试。') : error.message;
  const live = run => run?.status === 'queued' || run?.status === 'running';
  let fileRun;
  let revision = 0;
  let saving = false;
  const fileListings = new Map();
  function filePanel(id) {
    const box = inspector.querySelector('[data-run-files]');
    if (!box || fileRun !== id) return;
    const listing = fileListings.get(id);
    if (!listing) {
      const pending = {loading:true};
      fileListings.set(id,pending);
      delete box.dataset.loaded;
      box.hidden = false;
      box.textContent = t('正在读取产出文件…');
      void api(idPath('runs',id) + '/files').then(({files}) => {
        if (fileListings.get(id) === pending) fileListings.set(id,{files});
      }).catch(error => {
        if (fileListings.get(id) === pending) fileListings.set(id,{error:errorMessage(error)});
      }).finally(() => {
        if (fileListings.get(id) !== pending && fileListings.has(id)) filePanel(id);
      });
      return;
    }
    if (box.dataset.loaded === id && listing.files) return;
    if (listing.files) box.dataset.loaded = id;
    if (listing.loading) box.textContent = t('正在读取产出文件…');
    else if (listing.error) box.innerHTML = `<p class="sub">${t('暂时无法读取产出文件。')}</p>` + action(t('重新读取'),'files-retry',id,'text-button');
    else if (!listing.files?.length) box.innerHTML = `<h3>${t('交付文件')}</h3><p class="sub">${t('这次运行没有可下载的文件。')}</p>`;
    else {
      box.hidden = false;
      box.innerHTML = `<h3>${t('交付文件')}</h3><div class="sheet">` + listing.files.map(file => {
        const size = file.size >= 1048576 ? (file.size / 1048576).toFixed(1) + ' MB' :
          file.size >= 1024 ? Math.round(file.size / 1024) + ' KB' : file.size + ' B';
        const href = './' + idPath('runs',id) + '/files/' + encodeURIComponent(file.id);
        return '<a class="row" download="' + html(file.name) + '" href="' + html(href) + '"><span class="row-main"><strong>' +
          html(file.name) + '</strong><span>' + html(size) + `</span></span><span>${t('下载 ↓')}</span></a>`;
      }).join('') + '</div>';
    }
  }
  const option = (value,label) => '<option value="' + html(value) + '">' + html(label) + '</option>';
  const field = (label,control,help='') => '<label class="field"><span>' + html(label) + '</span>' +
    control + (help ? '<small>' + html(help) + '</small>' : '') + '</label>';
  const input = (name,value,attrs='') => '<input name="' + name + '" value="' + html(value) + '" ' + attrs + '>';
  const text = (name,value,attrs='') => '<textarea name="' + name + '" ' + attrs + '>' + html(value) + '</textarea>';
  const buttons = (submit,extra='') => '<div class="foot">' + extra +
    `<button type="button" data-action="close">${t('取消')}</button><button class="primary" type="submit">` + html(submit) + '</button></div>';
  const definition = fields => '<dl>' + fields.map(([label,value]) =>
    '<dt>' + html(label) + '</dt><dd>' + html(value) + '</dd>').join('') + '</dl>';
  function open(title,markup) {
    const wasOpen = dialog.open;
    revision++;
    document.getElementById('dialog-title').textContent = title;
    body.innerHTML = markup;
    applyAvatarBackgrounds(body);
    if (!wasOpen) dialog.showModal();
    else body.querySelector('[autofocus], input, select, button')?.focus();
  }
  dialog.addEventListener('close',() => { if (!dialog.open) { ++revision; body.replaceChildren(); } });
  function form(title, fields, footer, submit) {
    open(title,'<form class="form">' + fields + '<p class="error" role="alert"></p>' + footer + '</form>');
    const node = body.querySelector('form');
    node.addEventListener('submit',async event => {
      event.preventDefault();
      if (saving) return;
      const token = revision;
      saving = true;
      errorBox().textContent = '';
      const button = event.submitter;
      if (button) button.disabled = true;
      try {
        const done = await submit(new FormData(node));
        if (revision === token && dialog.open) dialog.close();
        await refresh();
        if (typeof done === 'function') done();
      } catch (err) {
        if (token === revision && errorBox()) errorBox().textContent = errorMessage(err);
        else toast(errorMessage(err));
      } finally {
        saving = false;
        if (button) button.disabled = false;
      }
    });
    return node;
  }
  const presetButton = ({ name, path }, index, wizard, selectedPath = '') => wizard
    ? '<button type="button" class="avatar-preset" data-preset-index="' + index + '" aria-pressed="' + (selectedPath === path) +
      '" aria-label="' + html(name) + '" title="' + html(name) + '"><img src="./' + path + '" alt="" width="44" height="44" loading="lazy" decoding="async"></button>'
    : '<button type="button" class="avatar-preset" data-preset-index="' + index + '" aria-pressed="' + (selectedPath === path) +
      '"><img src="./' + path + '" alt="" width="48" height="48" loading="lazy" decoding="async"><span>' + html(name) + '</span></button>';
  function avatarFields(bot, { wizard = false, draftName = '' } = {}) {
    const background = avatarBackground(bot?.avatarBackground);
    if (wizard) {
      const swatches = [
        `<button type="button" class="bot-bg-swatch bot-bg-default" data-avatar-color="" aria-pressed="false" aria-label="${t('默认背景')}" title="${t('默认背景')}"></button>`,
        ...avatarBackgrounds.map(({ id, name }) =>
          '<button type="button" class="bot-bg-swatch" data-avatar-color="' + id + '" aria-pressed="false" aria-label="' + html(name) + '" title="' + html(name) + '"></button>'),
        ...avatarBackgroundPresets.map(({ name, color }) =>
          '<button type="button" class="bot-bg-swatch" data-avatar-color="' + color + '" aria-pressed="false" aria-label="' + html(name) + '" title="' + html(name) + '"></button>'),
      ].join('');
      const monsterIcons = avatarPresets.slice(0, 18).map((preset, index) => presetButton(preset, index, true)).join('');
      return '<fieldset class="bot-avatar-fields bot-avatar-fields-wizard">' +
        '<input class="bot-wizard-name" name="name" value="' + html(draftName) + `" maxlength="100" autofocus placeholder="${t('伙伴名称')}" aria-label="${t('伙伴名称')}">` +
        '<div class="bot-identity-row">' +
          '<div class="bot-avatar-slot">' +
            `<button type="button" class="bot-avatar-preview-btn" data-avatar-choose aria-label="${t('上传自定义头像')}" title="${t('点击上传自定义头像')}">` + botAvatar(bot) + '</button>' +
            `<button type="button" class="bot-avatar-clear" data-avatar-remove aria-label="${t('移除头像')}" title="${t('移除头像')}" hidden>×</button>` +
            '<input type="file" name="avatarFile" accept="image/jpeg,image/png,image/webp" hidden>' +
          '</div>' +
          `<div class="avatar-presets bot-monster-scroll" role="group" aria-label="${t('选择小怪兽')}">` + monsterIcons + '</div>' +
          `<div class="avatar-background-picker bot-bg-scroll" role="group" aria-label="${t('背景颜色')}">` + swatches +
            input('avatarBackground', background, 'type="hidden"') +
          '</div>' +
          `<label class="bot-custom-color" data-custom-color aria-label="${t('自定义颜色')}" title="${t('自定义颜色')}">` +
            '<input type="color" name="avatarColorPicker" value="' + (background.startsWith('#') ? background : '#4e6341') + '">' +
          '</label>' +
        '</div>' +
        '<p class="error" data-avatar-error role="alert"></p></fieldset>';
    }
    const gradients = avatarBackgrounds.map(({id, name}) =>
      '<button type="button" class="avatar-color-preset" data-avatar-color="' + id + '" aria-pressed="false" title="' +
      html(name + ` ${t('· 渐变')}`) + '"><i aria-hidden="true"></i><span>' + html(name) + '</span></button>').join('');
    const colors = avatarBackgroundPresets.map(({name, color}) =>
      '<button type="button" class="avatar-color-preset" data-avatar-color="' + color + '" aria-pressed="false" title="' +
      html(name + ' · ' + color.toUpperCase()) + '"><i aria-hidden="true"></i><span>' + html(name) + '</span></button>').join('');
    return `<fieldset class="bot-avatar-fields"><legend>${t('头像')}</legend><div class="bot-avatar-picker">` + botAvatar(bot) +
      '<div><div class="actions"><button type="button" class="compact" data-avatar-choose>' +
      (bot?.avatarUrl ? t('更换图片') : t('选择图片')) + '</button><button type="button" class="compact" data-avatar-remove' +
      (bot?.avatarUrl ? '' : ' hidden') + `>${t('移除头像')}</button></div>` +
      '<input type="file" name="avatarFile" accept="image/jpeg,image/png,image/webp" hidden>' +
      `<small>${t('JPG、PNG 或 WebP，最大 3 MB')}</small></div></div>` +
      `<details class="avatar-presets-details"><summary>${t('角色预设头像')}</summary><div class="avatar-presets"></div></details>` +
      '<div class="avatar-background-picker" role="group" aria-labelledby="avatar-background-label" aria-describedby="avatar-background-help">' +
      `<strong id="avatar-background-label">${t('头像背景色')}</strong><small id="avatar-background-help">${t('选择渐变或常见平台配色，也可以按喜好自由搭配。')}</small>` +
      '<div class="avatar-color-presets">' + gradients + colors + '</div><div class="avatar-color-custom">' +
      `<button type="button" class="compact" data-avatar-color="" aria-pressed="false">${t('默认背景')}</button>` +
      '<label class="avatar-color-picker"><input type="color" name="avatarColorPicker" value="' + (background.startsWith('#') ? background : '#07c160') + `"><span>${t('自定义')}</span></label>` +
      `<label class="avatar-color-hex"><span class="visually-hidden">${t('背景色 HEX 色值')}</span>` +
      input('avatarBackgroundHex',background.startsWith('#') ? background : '',`pattern="#[0-9A-Fa-f]{6}" maxlength="7" placeholder="#RRGGBB" autocomplete="off" spellcheck="false" title="${t('输入 # 加六位十六进制色值，清空恢复默认背景')}"`) + '</label></div>' +
      input('avatarBackground',background,'type="hidden"') +
      `<small data-avatar-color-status role="status"></small><small>${t('图片自带背景时，所选颜色会显示在头像外圈。')}</small></div>` +
      '<p class="error" data-avatar-error role="alert"></p></fieldset>';
  }
  function prepareAvatar(node, onChange, initialBackground, preset, onPresetPick, wizard = false) {
    const fields = node.querySelector('.bot-avatar-fields');
    const preview = fields.querySelector('.bot-avatar img');
    const choose = fields.querySelector('[data-avatar-choose]');
    const remove = fields.querySelector('[data-avatar-remove]');
    const error = fields.querySelector('[data-avatar-error]');
    const picker = node.elements.avatarFile;
    const submits = [...node.querySelectorAll('button[type="submit"]')];
    const backgroundInput = node.elements.avatarBackground;
    const colorInput = node.elements.avatarBackgroundHex;
    const colorPicker = node.elements.avatarColorPicker;
    const customSwatch = fields.querySelector('[data-custom-color]');
    const statusEl = fields.querySelector('[data-avatar-color-status]');
    const colorButtons = [...fields.querySelectorAll('[data-avatar-color]')];
    for (const button of colorButtons) {
      if (button.dataset.avatarColor) {
        (button.querySelector('i') || button).style.background = avatarBackgroundStyle(button.dataset.avatarColor);
      }
    }
    const updateBackground = value => {
      const color = avatarBackground(value);
      const gradient = avatarBackgrounds.find(item => item.id === color);
      backgroundInput.value = color;
      if (colorInput) colorInput.value = color.startsWith('#') ? color : '';
      colorPicker.value = color.startsWith('#') ? color : gradient?.colors[0] || '#07c160';
      setAvatarBackground(preview.parentElement, color);
      let matchedPreset = false;
      for (const button of colorButtons) {
        const hit = button.dataset.avatarColor === color;
        button.setAttribute('aria-pressed', String(hit));
        if (hit) matchedPreset = true;
      }
      if (customSwatch) {
        if (color.startsWith('#') && !matchedPreset) {
          customSwatch.style.background = color;
          customSwatch.dataset.active = 'true';
        } else {
          customSwatch.style.removeProperty('background');
          customSwatch.dataset.active = 'false';
        }
      }
      if (statusEl) {
        const presetColor = avatarBackgroundPresets.find(item => item.color === color);
        statusEl.textContent = color ?
          (gradient ? gradient.name + ` ${t('· 渐变')}` : (presetColor?.name || t('自定义颜色')) + ' · ' + color.toUpperCase()) : t('使用默认背景');
      }
    };
    fields.querySelector('.avatar-background-picker').addEventListener('click', event => {
      const button = event.target.closest('[data-avatar-color]');
      if (button && !fields.disabled) updateBackground(button.dataset.avatarColor);
    });
    colorPicker.addEventListener('input', () => {
      updateBackground(colorPicker.value);
      if (customSwatch) {
        customSwatch.style.background = colorPicker.value;
        customSwatch.dataset.active = 'true';
      }
    });
    colorInput?.addEventListener('input', () => {
      if (!colorInput.value || avatarBackground(colorInput.value)) updateBackground(colorInput.value);
    });
    updateBackground(initialBackground);
    const presetsBox = fields.querySelector('.avatar-presets');
    let selectedPresetPath = '';
    let renderedPresets = wizard ? Math.min(18, avatarPresets.length) : 0;
    const ensurePresets = target => {
      const end = Math.min(target, avatarPresets.length);
      if (end <= renderedPresets) return;
      const chunk = avatarPresets.slice(renderedPresets, end)
        .map((item, offset) => presetButton(item, renderedPresets + offset, wizard, selectedPresetPath))
        .join('');
      presetsBox.insertAdjacentHTML('beforeend', chunk);
      renderedPresets = end;
    };
    const change = (value, selected = null) => {
      selectedPresetPath = selected ? value : '';
      for (const button of presetsBox.querySelectorAll('.avatar-preset')) {
        button.setAttribute('aria-pressed', String(button === selected));
      }
      preview.removeAttribute('data-loaded');
      if (value) preview.src = selected ? './' + value : value;
      else if (preview.dataset.fallback) preview.src = preview.dataset.fallback;
      else preview.removeAttribute('src');
      if (wizard) choose.title = value ? t('更换自定义头像') : t('点击上传自定义头像');
      else choose.textContent = value ? t('更换图片') : t('选择图片');
      remove.hidden = !value;
      onChange(value);
    };
    choose.addEventListener('click',() => picker.click());
    if (preset) {
      const presetIndex = avatarPresets.indexOf(preset);
      ensurePresets(presetIndex >= 0 ? presetIndex + 1 : avatarPresets.length);
      const button = presetsBox.querySelector('[data-preset-index="' + presetIndex + '"]');
      change(preset.path, button);
    }
    if (wizard && renderedPresets < avatarPresets.length) {
      const raf = globalThis.requestAnimationFrame || (fn => setTimeout(fn, 16));
      const appendBatch = () => {
        if (!fields.isConnected || renderedPresets >= avatarPresets.length) return;
        ensurePresets(renderedPresets + 24);
        if (renderedPresets < avatarPresets.length) raf(appendBatch);
      };
      raf(() => raf(appendBatch));
      presetsBox.addEventListener('scroll', () => ensurePresets(avatarPresets.length), { once: true, passive: true });
    } else if (!wizard) {
      fields.querySelector('.avatar-presets-details')?.addEventListener('toggle', event => {
        if (event.currentTarget.open) ensurePresets(avatarPresets.length);
      });
    }
    presetsBox.addEventListener('click', event => {
      const button = event.target.closest('.avatar-preset');
      if (!button || fields.disabled) return;
      error.textContent = '';
      const picked = avatarPresets[Number(button.dataset.presetIndex)];
      if (!picked) return;
      change(picked.path, button);
      onPresetPick?.(picked);
    });
    remove.addEventListener('click',() => {
      error.textContent = '';
      change(null);
      choose.focus();
    });
    picker.addEventListener('change',async () => {
      const file = picker.files[0];
      picker.value = '';
      if (!file || fields.disabled) return;
      error.textContent = '';
      if (!/^image\/(jpeg|png|webp)$/.test(file.type) || !file.size || file.size > 3 * 1024 * 1024) {
        error.textContent = t('请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。');
        return;
      }
      fields.disabled = true;
      for (const btn of submits) btn.disabled = true;
      if (!wizard) choose.textContent = t('正在读取…');
      try {
        const src = await new Promise((resolve,reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(file);
        });
        const image = new Image();
        image.src = src;
        await image.decode();
        change(src);
      } catch {
        error.textContent = t('无法读取图片，请选择其他图片。');
      } finally {
        fields.disabled = false;
        for (const btn of submits) btn.disabled = false;
        if (!wizard) choose.textContent = remove.hidden ? t('选择图片') : t('更换图片');
      }
    });
    return fields;
  }
  const rolePresets = [
    { id: 'writer', label: t('编剧'), instructions: t('根据项目中的人物设定和已有剧情撰写剧本，保持角色和情节连贯，按集整理分场稿。'), skills: [] },
    { id: 'artist', label: t('美术'), instructions: t('根据定稿剧本和角色参考图制作场景与角色资产，保持风格一致，并按集整理产出。'), skills: ['newapi-imagegen'] },
    { id: 'general', label: t('通用助手'), instructions: t('根据安排完成工作，并汇报进展和结果。'), skills: [] },
  ];
  function openBot(bot=null, template={}, recruited=null) {
    const draft = bot || template;
    const wizard = !bot;
    const initialEngine = engineOf(draft);
    const busyBot = Boolean(bot && state.data.runs.some(r => r.botId === bot.id && live(r)));
    const codexDraft = bot && initialEngine === 'antigravity' && bot.codexConfig ? bot.codexConfig : draft;
    const selected = new Set(codexDraft.skills || []);
    let selectedEffort = codexDraft.effort || '';
    let avatar;
    const effortField = `<label class="field bot-effort-field" for="bot-default-effort" hidden><span>${t('推理等级')}</span>` +
      '<select name="effort" id="bot-default-effort"></select></label>';
    const skillsAndModel = `<p class="sub" data-agy-settings hidden>${t('模型在会话内选择，技能沿用本机 Antigravity 配置。请先在运行 Pip 的电脑上安装并登录 Antigravity CLI。')}</p>` +
      '<div class="form" data-codex-settings>' +
      field(t('模型'),input('model',codexDraft.model,`list="model-options" maxlength="200" placeholder="${t('使用默认模型')}"`) +
        '<datalist id="model-options"></datalist>') + effortField +
      `<fieldset class="bot-skills"><legend>${t('技能')}</legend>` +
        field(t('搜索技能'),input('skill-filter','','type="search" autocomplete="off"')) +
        '<p class="sub" data-skill-count role="status"></p><div class="skill-options" data-skill-options></div>' +
        `<small data-catalog-note></small><details><summary>${t('手动添加技能')}</summary>` +
        '<div class="actions">' + field(t('技能名称'),input('skill-name','','maxlength="200"')) +
        `<button type="button" data-skill-add>${t('添加')}</button></div></details></fieldset></div>`;
    const fieldsMarkup = wizard
      ? '<span class="bot-wizard-bg-mark" aria-hidden="true">Add</span>' +
        `<nav class="bot-stepper" aria-label="${t('添加伙伴步骤')}">` +
          [['0', '1', t('形象')], ['1', '2', t('职责')], ['2', '3', t('能力')]].map(([idx, num, label]) =>
            '<button type="button" class="bot-step" data-step="' + idx + '" aria-current="false"><b>' + num + '</b><span>' + label + '</span></button>'
          ).join('<span class="bot-step-arrow" aria-hidden="true">→</span>') +
        '<img class="bot-step-companion" alt="" hidden></nav>' +
        '<section class="bot-step-pane" data-step-pane="0">' + avatarFields(null, { wizard: true, draftName: draft.name }) + '</section>' +
        '<section class="bot-step-pane" data-step-pane="1" hidden>' +
          `<div class="bot-role-presets" role="group" aria-label="${t('快速角色模板')}">` +
          rolePresets.map(item => '<button type="button" class="compact" data-role-preset="' + item.id + '" aria-pressed="false">' + html(item.label) + '</button>').join('') +
          '</div>' +
          `<textarea class="bot-wizard-textarea" name="instructions" rows="6" maxlength="24000" placeholder="${t('这位伙伴负责什么？交付什么结果？')}" aria-label="${t('工作说明')}">` +
          html(draft.instructions) + '</textarea>' +
        '</section>' +
        '<section class="bot-step-pane" data-step-pane="2" hidden>' +
          '<div class="bot-engine-row">' +
            `<div class="bot-engine-seg" role="group" aria-label="${t('执行引擎')}">` +
              '<label class="bot-engine-opt"><input type="radio" name="engine" value="codex"><span>Codex</span></label>' +
              '<label class="bot-engine-opt"><input type="radio" name="engine" value="antigravity"><span>Antigravity</span></label>' +
            '</div>' +
            '<input class="bot-model-input" data-codex-model name="model" value="' + html(draft.model) + `" list="model-options" maxlength="200" placeholder="${t('默认模型')}" aria-label="${t('模型')}">` +
            '<datalist id="model-options"></datalist>' +
          '</div>' + effortField +
          `<div class="bot-agy-note" data-agy-settings hidden>${t('使用本机 Antigravity 配置')}</div>` +
          '<div class="bot-skills-studio" data-codex-settings>' +
            '<div class="bot-skill-bar">' +
              `<input class="bot-skill-search" name="skill-filter" type="text" autocomplete="off" maxlength="200" placeholder="${t('搜索或回车添加技能')}" aria-label="${t('搜索或添加技能')}">` +
              '<span class="bot-skill-badge" data-skill-count hidden></span>' +
              `<button type="button" class="bot-skill-add-btn" data-skill-add aria-label="${t('添加技能')}" title="${t('添加技能')}" hidden>＋</button>` +
            '</div>' +
            `<div class="bot-skill-wall" data-skill-options role="group" aria-label="${t('技能')}"></div>` +
            '<small class="bot-catalog-note" data-catalog-note></small>' +
          '</div>' +
        '</section>'
      : field(t('名称'),input('name',draft.name,`required maxlength="100" autofocus placeholder="${t('例如，编剧')}"`)) +
        avatarFields(bot) +
        field(t('执行引擎'),'<select name="engine"' + (busyBot ? ' disabled' : '') + '>' +
          option('codex','Codex') + option('antigravity','Antigravity') + '</select>',
          busyBot
            ? t('当前有进行中的任务，停止或完成后可切换执行引擎。')
            : t('切换引擎后保留伙伴记忆、对话与工作目录；Codex 的模型和技能设置会在切回时恢复。')) +
        field(t('工作说明'),text('instructions',draft.instructions,`rows="4" required maxlength="24000" placeholder="${t('这位伙伴负责什么？交付什么结果？')}"`)) +
        skillsAndModel;
    const footerMarkup = wizard
      ? '<div class="foot-wizard">' +
          `<button type="button" class="foot-back" data-wizard-prev hidden>${t('上一步')}</button>` +
          `<button type="button" data-action="close" data-wizard-cancel>${t('取消')}</button>` +
          '<button type="submit" data-wizard-quick hidden>' + (recruited ? t('直接入职') : t('直接创建')) + '</button>' +
          `<button type="button" class="primary" data-wizard-next>${t('下一步')}</button>` +
          '<button type="submit" class="primary" data-wizard-submit hidden>' + (recruited ? t('入职并安排工位') : t('安排工位')) + '</button>' +
        '</div>'
      : buttons(t('保存伙伴'), action(t('删除伙伴'),'bot-delete',bot.id,'danger'));
    let goTo;
    const node = form(bot ? t('编辑伙伴') : recruited ? t('招募小怪兽') : t('添加伙伴'),
      fieldsMarkup,
      footerMarkup,
      async values => {
        const name = values.get('name').trim();
        const instructions = values.get('instructions').trim();
        if (wizard) {
          if (!name) {
            goTo?.(0);
            node.elements.name.focus();
            throw new Error(t('请填写伙伴名称。'));
          }
          if (!instructions) {
            goTo?.(1);
            node.elements.instructions.focus();
            throw new Error(t('请填写工作说明。'));
          }
        }
        const engine = node.elements.engine.value;
        const codex = engine === 'codex';
        avatarEditor.disabled = true;
        try {
          const saved = await api(bot ? idPath('bots',bot.id) : wb + '/bots',bot ? 'PATCH':'POST',
            {name,instructions,engine,
              model:codex ? values.get('model').trim() : '', effort:codex ? selectedEffort : '',
              skills:codex ? [...selected] : [],avatar,
              avatarBackground:values.get('avatarBackground') || null});
          if (wizard) return () => { ctx.showStation(saved.id); toast(saved.name + ` ${t('已入职')}`); };
          return () => { location.hash = 'bot/' + encodeURIComponent(saved.id); toast(t('伙伴已保存')); };
        } finally {
          avatarEditor.disabled = false;
        }
      });
    if (wizard) node.noValidate = true;
    const nameInput = node.elements.name;
    const instructionsInput = node.elements.instructions;
    let autoName = recruited ? recruited.name : '';
    const initialBackground = bot ? bot.avatarBackground || '' : avatarBackgrounds[Math.floor(Math.random() * avatarBackgrounds.length)].id;
    const avatarEditor = prepareAvatar(node, value => { avatar = value; }, initialBackground, recruited, picked => {
      if (wizard && (!nameInput.value.trim() || nameInput.value.trim() === autoName)) {
        nameInput.value = picked.name;
        autoName = picked.name;
      }
    }, wizard);
    node.elements.engine.value = initialEngine;
    const filter = node.elements['skill-filter'];
    const manual = node.elements['skill-name'];
    const list = node.querySelector('[data-skill-options]');
    const count = node.querySelector('[data-skill-count]');
    const addBtn = node.querySelector('[data-skill-add]');
    const extra = new Set(selected);
    const updateCount = () => {
      if (wizard) {
        count.textContent = String(selected.size);
        count.hidden = selected.size === 0;
      } else {
        count.textContent = `${t('已选')} ` + selected.size + ` ${t('项')}`;
      }
    };
    function renderSkills() {
      const raw = filter.value.trim();
      const query = raw.toLowerCase();
      const catalog = state.engines.codex;
      const installed = catalog.catalogLoaded && !catalog.catalogError
        ? new Set(catalog.catalog.skills.map(skill => skill.name)) : null;
      const names = new Set([...extra, ...catalog.catalog.skills.map(skill => skill.name)]);
      const matches = [...names].filter(name => name.toLowerCase().includes(query));
      if (wizard) {
        matches.sort((a, b) => Number(selected.has(b)) - Number(selected.has(a)));
        list.innerHTML = matches.map(name => '<button type="button" class="bot-skill-chip" data-skill-chip="' +
          html(name) + '" aria-pressed="' + selected.has(name) + '">' + html(name) + '</button>').join('');
        addBtn.hidden = !raw || [...names].some(name => name.toLowerCase() === query);
      } else {
        list.innerHTML = matches.map(name => '<label class="check-field"><input type="checkbox" value="' +
          html(name) + '"' + (selected.has(name) ? ' checked' : '') + '><span>' + html(name) + '</span>' +
          (installed && !installed.has(name) ? `<small class="skill-missing">${t('本机未安装')}</small>` : '') + '</label>').join('') ||
          '<p class="sub">' + (query ? t('没有匹配的技能。') : t('暂无可选技能。')) + '</p>';
      }
      updateCount();
    }
    filter.addEventListener('input',renderSkills);
    if (wizard) {
      list.addEventListener('click', event => {
        const chip = event.target.closest('[data-skill-chip]');
        if (!chip) return;
        const name = chip.dataset.skillChip;
        if (selected.has(name)) selected.delete(name);
        else selected.add(name);
        renderSkills();
      });
    } else {
      list.addEventListener('change',event => {
        const checkbox = event.target;
        if (checkbox.checked) selected.add(checkbox.value);
        else selected.delete(checkbox.value);
        updateCount();
      });
    }
    function addSkill() {
      const name = (wizard ? filter.value : manual.value).trim();
      if (!name) return;
      extra.add(name);
      selected.add(name);
      if (manual) manual.value = '';
      filter.value = '';
      renderSkills();
      (wizard ? filter : manual).focus();
    }
    addBtn.addEventListener('click',addSkill);
    filter.addEventListener('keydown', event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      if (wizard) addSkill();
    });
    node.addEventListener('submit', event => {
      if (document.activeElement === filter || (manual && document.activeElement === manual)) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
    }, true);
    node.addEventListener('keydown',event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      if (event.target === manual) {
        event.preventDefault();
        addSkill();
      }
      if (wizard && event.target === nameInput) {
        event.preventDefault();
        node.querySelector('[data-wizard-next]')?.click();
      }
    });
    function renderEffort() {
      const modelId = node.elements.model.value.trim();
      const {models} = state.engines.codex.catalog;
      const model = models.find(item => modelId ? item.id === modelId : item.isDefault);
      const levels = model?.supportedReasoningEfforts || [];
      const select = node.elements.effort;
      const visible = node.elements.engine.value === 'codex' && levels.length > 0;
      select.closest('label').hidden = !visible;
      select.disabled = !visible;
      // Preserve a saved preference when the catalog is temporarily unavailable on this computer.
      if (model && !levels.includes(selectedEffort)) selectedEffort = '';
      if (!visible) return;
      select.innerHTML = option('', t('跟随模型')) + orderedEfforts(levels).map(level => option(level, effortLabel(level))).join('');
      select.value = selectedEffort;
    }
    node.elements.model.addEventListener('input', () => {
      selectedEffort = '';
      renderEffort();
    });
    node.elements.effort.addEventListener('change', () => { selectedEffort = node.elements.effort.value; });
    let step = wizard ? (recruited ? 1 : 0) : 0;
    let catalogRendered = false;
    function showCodexCatalog() {
      catalogRendered = true;
      const {catalog,catalogError} = state.engines.codex;
      node.querySelector('#model-options').innerHTML = catalog.models.map(m => option(m.id,m.name || m.id)).join('');
      renderEffort();
      renderSkills();
      node.querySelector('[data-catalog-note]').textContent = catalogError ? t('暂时无法读取本机技能，可以手动添加。') : '';
    }
    function setupEngine() {
      const codex = node.elements.engine.value === 'codex';
      const modelBox = node.querySelector('[data-codex-model]');
      if (modelBox) modelBox.hidden = !codex;
      node.querySelector('[data-codex-settings]').hidden = !codex;
      node.querySelector('[data-agy-settings]').hidden = codex;
      if (!codex) { renderEffort(); return; }
      if (wizard && step !== 2) {
        const raf = globalThis.requestAnimationFrame || (fn => setTimeout(fn, 16));
        raf(() => setTimeout(() => {
          if (node.isConnected && !catalogRendered && node.elements.engine.value === 'codex') showCodexCatalog();
        }, 0));
      } else {
        showCodexCatalog();
      }
      void loadCatalog('codex').then(() => {
        if (node.isConnected && node.elements.engine.value === 'codex' && (step === 2 || catalogRendered || !wizard)) {
          showCodexCatalog();
        }
      });
    }
    for (const control of node.querySelectorAll('[name="engine"]')) {
      control.addEventListener('change', setupEngine);
    }
    setupEngine();
    if (wizard) {
      const panes = [...node.querySelectorAll('[data-step-pane]')];
      const stepButtons = [...node.querySelectorAll('[data-step]')];
      const prevBtn = node.querySelector('[data-wizard-prev]');
      const cancelBtn = node.querySelector('[data-wizard-cancel]');
      const quickBtn = node.querySelector('[data-wizard-quick]');
      const nextBtn = node.querySelector('[data-wizard-next]');
      const submitBtn = node.querySelector('[data-wizard-submit]');
      const validateStep = index => {
        if (index === 0 && !nameInput.value.trim()) {
          errorBox().textContent = t('请填写伙伴名称。');
          nameInput.focus();
          return false;
        }
        if (index === 1 && !instructionsInput.value.trim()) {
          errorBox().textContent = t('请填写工作说明。');
          instructionsInput.focus();
          return false;
        }
        return true;
      };
      goTo = (target, focusField = true) => {
        step = Math.max(0, Math.min(2, target));
        if (step === 2 && !catalogRendered && node.elements.engine.value === 'codex') showCodexCatalog();
        const companion = node.querySelector('.bot-step-companion');
        companion.hidden = step === 0 || !avatar;
        if (!companion.hidden) companion.src = node.querySelector('.bot-avatar-fields img').src;
        errorBox().textContent = '';
        for (const pane of panes) pane.hidden = Number(pane.dataset.stepPane) !== step;
        for (const btn of stepButtons) {
          const idx = Number(btn.dataset.step);
          btn.setAttribute('aria-current', idx === step ? 'step' : 'false');
          btn.dataset.done = idx < step ? 'true' : 'false';
        }
        prevBtn.hidden = step === 0;
        cancelBtn.hidden = step !== 0;
        quickBtn.hidden = step !== 1;
        nextBtn.hidden = step === 2;
        submitBtn.hidden = step !== 2;
        if (focusField) {
          if (step === 0) nameInput.focus();
          else if (step === 1) instructionsInput.focus();
          else node.querySelector('input[name="engine"]:checked')?.focus();
        }
      };
      prevBtn.addEventListener('click', () => goTo(step - 1));
      nextBtn.addEventListener('click', () => { if (validateStep(step)) goTo(step + 1); });
      for (const btn of stepButtons) {
        btn.addEventListener('click', () => {
          const target = Number(btn.dataset.step);
          if (target <= step) return goTo(target);
          for (let i = step; i < target; i++) {
            if (!validateStep(i)) return goTo(i);
          }
          goTo(target);
        });
      }
      const roleButtons = [...node.querySelectorAll('[data-role-preset]')];
      for (const btn of roleButtons) {
        btn.addEventListener('click', () => {
          const preset = rolePresets.find(item => item.id === btn.dataset.rolePreset);
          if (!preset) return;
          instructionsInput.value = preset.instructions;
          for (const skill of preset.skills) {
            extra.add(skill);
            selected.add(skill);
          }
          if (catalogRendered) renderSkills();
          for (const other of roleButtons) other.setAttribute('aria-pressed', String(other === btn));
          errorBox().textContent = '';
        });
      }
      goTo(step, Boolean(recruited));
    }
  }
  function projectFields() {
    return `<details class="project-editor"><summary>${t('添加项目')}</summary><div class="form">` +
      field(t('新项目名称'),input('projectName','','maxlength="120"')) +
      field(t('项目目录'),text('projectRoots','','rows="2" maxlength="16000"'), t('每行填写本机或 WSL 目录绝对路径，例如 D:\\project、\\\\wsl.localhost\\Ubuntu-22.04\\home\\... 或 Ubuntu-22.04:/home/...')) +
      '<div class="actions" data-wsl-presets hidden></div>' +
      `<div><button type="button" data-project-create>${t('创建并选择项目')}</button></div><p class="error" role="alert" data-project-error></p></div></details>` +
      '<div class="field-pair">' + field(t('项目'),'<select name="projectId"></select>') +
      field(t('工作目录'),'<select name="cwd"></select>') + '</div><small data-project-note></small>';
  }
  function prepareProjects(node) {
    const projectSelect = node.elements.projectId;
    const cwdSelect = node.elements.cwd;
    const wslPresets = node.querySelector('[data-wsl-presets]');
    let engine;
    let choiceRevision = 0;
    function renderWslPresets() {
      const wslWorkspaces = state.engines[engine]?.catalog?.wslWorkspaces || [];
      wslPresets.hidden = !wslWorkspaces.length;
      wslPresets.innerHTML = wslWorkspaces.map(({ distro, workspace }) =>
        '<button type="button" class="compact" data-wsl-workspace="' + html(workspace) + '">' +
        html(t('填入 WSL 路径（{0}）', distro)) + '</button>'
      ).join('');
    }
    wslPresets.addEventListener('click', event => {
      const button = event.target.closest('[data-wsl-workspace]');
      if (!button) return;
      const prefix = button.dataset.wslWorkspace.replace(/[\\/]+$/, '') + '\\';
      const fieldEl = node.elements.projectRoots;
      const current = fieldEl.value.trim();
      fieldEl.value = current ? current + '\n' + prefix : prefix;
      fieldEl.focus();
      fieldEl.setSelectionRange(fieldEl.value.length, fieldEl.value.length);
    });
    function populateRoots(prefer = '') {
      const context = state.engines[engine];
      const project = context.projects.find(p => p.id === projectSelect.value);
      const roots = project?.roots || [];
      if (roots.length) {
        cwdSelect.innerHTML = roots.map(root => option(root,root)).join('');
      } else {
        const wslOptions = (context.catalog.wslWorkspaces || []).map(({ distro, workspace }) =>
          option(workspace, 'WSL (' + distro + ') · ' + workspace)
        ).join('');
        cwdSelect.innerHTML = option('', context.catalog.workspace || t('默认工作目录')) + wslOptions;
        if (prefer && (projectSelect.value || (prefer !== context.catalog.workspace &&
            !(context.catalog.wslWorkspaces || []).some(w => w.workspace === prefer)))) {
          cwdSelect.add(new Option(prefer,prefer));
        }
      }
      if (prefer && [...cwdSelect.options].some(o => o.value === prefer)) cwdSelect.value = prefer;
    }
    function choose({projectId, cwd} = {}) {
      const context = state.engines[engine];
      const choices = new Map(context.projects.map(p => [p.id,p]));
      projectSelect.innerHTML = option('',t('未分组')) + [...choices.values()].map(p => option(p.id,p.name)).join('');
      if (projectId && !choices.has(projectId)) {
        projectSelect.add(new Option(projectLabel({projectId,cwd,engine}),projectId));
      }
      projectSelect.value = projectId || '';
      renderWslPresets();
      populateRoots(cwd);
      node.querySelector('[data-project-note]').textContent = context.projectsError ? t('暂时无法读取项目列表，可使用默认工作目录。') : '';
    }
    projectSelect.addEventListener('change',() => populateRoots());
    const editor = node.querySelector('.project-editor');
    const create = node.querySelector('[data-project-create]');
    const submit = node.querySelector('[type="submit"]');
    let pending = false;
    let draftKey;
    let lastInput;
    editor.addEventListener('toggle', () => {
      submit.disabled = editor.open || pending;
      if (editor.open) node.elements.projectName.focus();
    });
    node.elements.projectName.addEventListener('keydown',event => {
      if (event.key === 'Enter') { event.preventDefault(); create.click(); }
    });
    create.addEventListener('click', async () => {
      if (pending) return;
      const projectEngine = engine;
      const botSelect = node.elements.botId;
      const query = projectEngine === 'antigravity' ? '?engine=antigravity' : '';
      const error = node.querySelector('[data-project-error]');
      const name = node.elements.projectName.value.trim();
      const roots = [...new Set(node.elements.projectRoots.value.split(/\r?\n/).map(path => path.trim()).filter(Boolean))];
      if (!name || !roots.length) {
        error.textContent = t('请填写项目名称和至少一个现有目录。');
        (name ? node.elements.projectRoots : node.elements.projectName).focus();
        return;
      }
      // Reuse the key after a lost response; a changed draft is a different request.
      const input = JSON.stringify([name,roots]);
      if (input !== lastInput) {
        const bytes = crypto.getRandomValues(new Uint8Array(16));
        bytes[6] = (bytes[6] & 15) | 64;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = Array.from(bytes,b => b.toString(16).padStart(2,'0')).join('');
        draftKey = [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join('-');
        lastInput = input;
      }
      error.textContent = '';
      pending = create.disabled = true;
      if (botSelect) botSelect.disabled = true;
      try {
        const {project} = await api('api/projects' + query,'POST',{name,roots,idempotencyKey:draftKey});
        if (!node.isConnected || !dialog.open) return;
        const context = state.engines[projectEngine];
        context.projects = [...context.projects.filter(p => p.id !== project.id),project];
        if (![...projectSelect.options].some(o => o.value === project.id)) projectSelect.add(new Option(project.name,project.id));
        projectSelect.value = project.id;
        populateRoots(project.roots[0]);
        lastInput = null;
        node.elements.projectName.value = node.elements.projectRoots.value = '';
        editor.open = false;
        projectSelect.focus();
      } catch (e) { error.textContent = errorMessage(e); }
      finally {
        pending = create.disabled = false;
        if (botSelect) botSelect.disabled = false;
        submit.disabled = editor.open;
      }
    });
    return (selectedEngine, initial) => {
      if (engine !== selectedEngine) lastInput = null;
      engine = selectedEngine;
      const token = ++choiceRevision;
      choose(initial);
      void loadCatalog(engine,true).then(() => {
        if (node.isConnected && token === choiceRevision) choose({projectId:projectSelect.value,cwd:cwdSelect.value});
      });
    };
  }
  const scope = values => ({
    ...(values.get('projectId') ? {projectId:values.get('projectId')} : {}),
    ...(values.get('cwd') ? {cwd:values.get('cwd')} : {}),
  });
  function openBinding(botId) {
    const node = form(t('绑定项目'),projectFields(),buttons(t('绑定项目')),async values => {
      await api(wb + '/bindings','POST',{botId,...scope(values)});
      return () => { location.hash = 'bot/' + encodeURIComponent(botId); toast(t('项目已绑定')); };
    });
    prepareProjects(node)(engineOf(byId('bots',botId)));
  }
  function openSidecar(bot) {
    if (!bot || engineOf(bot) !== 'antigravity') return;
    const endpoint = 'api/local-settings/antigravity-sidecar';
    let online = false;
    let attempted = false;
    const instructions = bot.instructions?.trim() ? t('Pip 伙伴：') + bot.name + '\n\n' + bot.instructions.trim() + '\n\n' : '';
    const node = form(t('在 Antigravity 桌面新建会话'),
      `<p class="sub">${t('首条消息将发到 Sidecar 绑定的 Antigravity 项目。请在 Antigravity 桌面查看和续聊。')}</p>` +
      field(t('首条消息'),text('prompt','','rows="5" maxlength="8000" required autofocus')) +
      '<p class="sub" data-sidecar-status role="status"></p>' +
      `<div class="actions"><button type="button" data-sidecar-check>${t('检查连接')}</button>` +
      (instructions ? `<button type="button" data-sidecar-instructions>${t('插入伙伴工作说明')}</button>` : '') + '</div>',
      buttons(t('提交到 Antigravity')),async values => {
        if (!online || attempted) throw new Error(t('请先检查 Antigravity Sidecar 连接。'));
        const prompt = values.get('prompt').trim();
        if (!prompt) throw new Error(t('请输入首条消息。'));
        attempted = true;
        try {
          await api(endpoint + '/conversation','POST',{prompt});
        } catch (error) {
          if (error.code !== 'agy_sidecar_unconfirmed' && !(error instanceof TypeError)) attempted = false;
          if (attempted) {
            node.elements.prompt.readOnly = true;
            checkButton.hidden = true;
            if (insertButton) insertButton.hidden = true;
            submit.hidden = true;
            throw new Error(t('暂时无法确认消息是否送达。请在 Antigravity 桌面检查。'));
          }
          throw error;
        }
        return () => toast(t('已提交，请在 Antigravity 桌面查看'));
      });
    const submit = node.querySelector('[type="submit"]');
    const status = node.querySelector('[data-sidecar-status]');
    const checkButton = node.querySelector('[data-sidecar-check]');
    const insertButton = node.querySelector('[data-sidecar-instructions]');
    insertButton?.addEventListener('click',() => {
      const prompt = node.elements.prompt;
      if (instructions.length + prompt.value.length > prompt.maxLength) {
        errorBox().textContent = t('首条消息最多 8000 个字符，请先缩短内容。');
        return;
      }
      prompt.value = instructions + prompt.value;
      prompt.focus();
      prompt.setSelectionRange(prompt.value.length,prompt.value.length);
      insertButton.disabled = true;
      errorBox().textContent = '';
    });
    async function check() {
      checkButton.disabled = submit.disabled = true;
      status.textContent = t('正在检查 Sidecar 连接…');
      try {
        ({online} = await api(endpoint));
        status.textContent = online ? t('Sidecar 已连接。请确认 Antigravity 中绑定了目标项目。') :
          t('Sidecar 离线。请在 Antigravity 中启用 Pip Desktop 插件并绑定项目。');
      } catch (error) {
        online = false;
        status.textContent = errorMessage(error);
      } finally {
        checkButton.disabled = false;
        submit.disabled = !online;
      }
    }
    checkButton.addEventListener('click',() => { if (!saving) void check(); });
    void check();
  }
  function localInput(iso) {
    const d = new Date(iso);
    const pad = value => String(value).padStart(2,'0');
    return d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function openTask(task) {
    const selectBot = definition([[t('执行伙伴'),botName(task.botId)]]);
    const when = task.schedule;
    const node = form(t('编辑计划'),selectBot +
      field(t('工作名称'),input('title',task?.title,`required autofocus maxlength="200" placeholder="${t('例如，第 6 集分场稿')}"`)) +
      field(t('任务要求'),text('prompt',task?.prompt,`required rows="4" maxlength="32000" placeholder="${t('交代要完成的工作和交付方式…')}"`),
        t('需要下载的产出，请让伙伴在回复中附上文件链接。')) +
      definition([[t('项目'), projectLabel(task)],[t('工作目录'),task.cwd || t('默认工作目录')]]) +
      field(t('执行时间'),'<select name="kind">' + option('now',t('立即执行')) + option('once',t('指定时间')) + option('daily',t('每天')) + '</select>') +
      '<div data-once>' + field(t('开始时间'),input('at',when.kind === 'once' ? localInput(when.at) : '','type="datetime-local"'),
        t('按当前设备的本地时间填写。')) + '</div>' +
      '<div data-daily>' + field(t('每日开始时间'),input('time',when.time || '09:00','type="time"'),
        t('按运行 Pip 的电脑时区执行') + (state.data.timeZone ? '（' + state.data.timeZone + '）' : '') + '。') + '</div>',
      buttons(t('保存修改')),async values => {
        const kind = values.get('kind');
        const schedule = kind === 'once' ? {kind,at:new Date(values.get('at')).toISOString()} :
          kind === 'daily' ? {kind,time:values.get('time')} : {kind};
        const patch = {title:values.get('title').trim(),prompt:values.get('prompt').trim()};
        if (JSON.stringify(schedule) !== JSON.stringify(task.schedule)) patch.schedule = schedule;
        const saved = await api(idPath('tasks',task.id),'PATCH',patch);
        return () => {
          if (saved?.runId) location.hash = 'runs/' + encodeURIComponent(saved.runId);
          toast(saved?.runId ? t('已提交执行') : t('计划已保存'));
        };
      });
    node.elements.kind.value = when.kind;
    const update = () => {
      for (const [kind,name] of [['once','at'],['daily','time']]) {
        const selected = node.elements.kind.value === kind;
        node.querySelector('[data-' + kind + ']').hidden = !selected;
        node.elements[name].required = selected;
      }
    };
    update();
    node.elements.kind.addEventListener('change',update);
  }
  function taskRunControl(task, label, css = '') {
    const runs = state.data.runs.filter(run => run.taskId === task.id);
    const active = runs.find(run => run.status === 'running') || runs.find(run => run.status === 'queued');
    if (!active) return action(label,'task-run',task.id,css);
    return '<a class="button ' + css + '" href="#runs/' + encodeURIComponent(active.id) + `">${t('查看当前运行')}</a>`;
  }
  function taskDetail(task) {
    const {id} = task;
    const history = state.data.runs.filter(r => r.taskId === id).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
    const enabled = task.enabled;
    const scheduleControls = task.schedule.kind === 'daily' || (task.schedule.kind === 'once' && new Date(task.schedule.at) > Date.now());
    const info = [[t('执行伙伴'),botName(task.botId)],[t('项目'),projectLabel(task)],[t('计划'),scheduleLabel(task)]];
    if (task.nextAt) info.push([t('下次执行'),dateTime(task.nextAt)]);
    const controls = taskRunControl(task,t('立即运行'),'primary') + action(t('编辑'),'task-edit',id) +
      (scheduleControls ? action(enabled ? t('暂停计划'):t('启用计划'),'task-toggle',id) : '') + action(t('删除'),'task-delete',id,'danger');
    const list = history.map(r => '<a class="row" href="#runs/' + encodeURIComponent(r.id) +
      '"><span>' + html(dateTime(r.createdAt)) + '</span><span class="chip ' + html(r.status) + '">' +
      html(statuses[r.status] || r.status) + '</span></a>').join('');
    const markup = '<div class="detail-stack"><div class="actions">' + controls + '</div>' + definition(info) +
      `<section><h3>${t('任务要求')}</h3><pre class="result">` + html(task.prompt) + '</pre></section>' +
      `<section><h3>${t('运行记录')}</h3><div class="sheet">` + (list || `<p class="empty">${t('这项工作尚未运行。')}</p>`) + '</div></section></div>';
    return {title:task.title,markup};
  }
  const otherEngineOf = item => engineOf(item) === 'antigravity' ? 'codex' : 'antigravity';
  const otherEngineLabel = item => otherEngineOf(item) === 'antigravity' ? 'Antigravity' : 'Codex';
  function runDetail(run) {
    const {id} = run;
    const task = byId('tasks',run.taskId);
    const bot = byId('bots',run.botId);
    const botBusy = Boolean(bot && state.data.runs.some(r => r.botId === bot.id && live(r)));
    const canHandover = (run.status === 'failed' || run.status === 'interrupted') && Boolean(bot) && !botBusy &&
      !state.data.runs.some(r => r.handoverFrom === id);
    const info = [[t('执行伙伴'),botName(run.botId)],[t('项目'),projectLabel(run)],[t('创建时间'),dateTime(run.createdAt)]];
    if (run.finishedAt) info.push([t('完成时间'),dateTime(run.finishedAt)]);
    const links = (run.roomId ? '<a class="button primary" href="#room/' + encodeURIComponent(run.roomId) + `">${t('回到对话')}</a>` : '') +
      (run.threadId ? '<a class="button primary" href="' + html(chat(run.threadId,id)) + `">${t('打开原会话')}</a>` : '') +
      (task ? '<a class="button" href="#bot/' + encodeURIComponent(task.botId) + '/' + encodeURIComponent(task.id) + `">${t('查看计划')}</a>` : '') +
      (live(run) ? action(t('停止执行'),'run-stop',id,'danger') : task ? taskRunControl(task,t('再次运行')) : '') +
      (canHandover ? action(t('换用 {0} 接管', otherEngineLabel(run.engine ? run : bot)),'run-handover',id) : '');
    const hasFiles = Boolean(run.result && !live(run));
    const markup = '<div class="detail-stack"><div class="actions">' + links + '</div>' +
      (run.waitingForPermission ? `<p class="sub" role="status">${t('Antigravity 正在等待授权。请在电脑上的 Pip 打开原会话处理。')}</p>` : '') +
      (run.result ? `<section><h3>${t('执行结果')}</h3><pre class="result">` + html(run.result) + '</pre></section>' : '') +
      (run.error ? '<p class="error">' + html(t(run.error)) + '</p>' : '') +
      (hasFiles ? '<section data-run-files></section>' : '') + definition(info) + '</div>';
    return {
      title:run.title, summary:run.waitingForPermission ? t('等待授权') : statuses[run.status] || run.status,
      kind:run.waitingForPermission ? 'waiting' : run.status, markup, hasFiles
    };
  }
  function attachRunFiles(id) {
    if (fileRun !== id) {
      fileRun = id;
      fileListings.clear();
    }
    if (id) filePanel(id);
  }
  function confirm(title, description, label, fn, { danger = true } = {}) {
    open(title,'<form class="form"><p>' + html(description) + '</p><p class="error" role="alert"></p><div class="foot">' +
      `<button type="button" data-action="close" autofocus>${t('取消')}</button><button type="submit" class="` +
      (danger ? 'danger' : 'primary') + '">' + html(label) + '</button></div></form>');
    const node = body.querySelector('form');
    node.onsubmit = async event => {
      event.preventDefault();
      const button = event.submitter;
      if (saving) return;
      saving = true;
      button.disabled = true;
      const token = revision;
      try {
        await fn();
        if (token === revision && dialog.open) dialog.close();
        await refresh();
      } catch (error) {
        if (token === revision && errorBox()) errorBox().textContent = errorMessage(error);
      } finally { saving = false; button.disabled = false; }
    };
  }
  async function handle(name,id,button) {
    if (name === 'files-retry') {
      fileListings.delete(id);
      filePanel(id);
      return;
    }
    if (name === 'resume-binding') {
      const binding = byId('bindings',id);
      if (!binding) return;
      button.disabled = true;
      try {
        const {threadId} = await api(wb + '/bindings','POST',{botId:binding.botId,projectId:binding.projectId,cwd:binding.cwd});
        location.href = chat(threadId);
      } catch (e) { toast(errorMessage(e)); button.disabled = false; }
      return;
    }
    if (name === 'bot-switch-engine') {
      const bot = byId('bots',id);
      if (!bot) return;
      const nextEngine = otherEngineOf(bot);
      const nextName = nextEngine === 'antigravity' ? 'Antigravity' : 'Codex';
      return confirm(
        t('切换执行引擎'),
        t('将“{0}”切换至 {1} 接管后续对话与排期任务？已有记忆、工作说明和项目目录会保留。', bot.name, nextName),
        t('切换至 {0}', nextName),
        async () => {
          await api(idPath('bots',id),'PATCH',{engine:nextEngine});
          void loadCatalog(nextEngine);
          toast(t('已切换至 {0}', nextName));
        },
        { danger: false },
      );
    }
    if (name === 'run-handover') {
      const run = byId('runs',id);
      if (!run || saving) return;
      const bot = byId('bots',run.botId);
      if (!bot) return;
      const nextEngine = otherEngineOf(run.engine ? run : bot);
      const nextName = nextEngine === 'antigravity' ? 'Antigravity' : 'Codex';
      saving = true;
      button.disabled = true;
      const origin = location.hash;
      try {
        const nextRun = await api(idPath('runs',id) + '/handover','POST',{engine:nextEngine});
        void loadCatalog(nextEngine);
        await refresh();
        if (origin.startsWith('#runs/') && nextRun?.id) location.hash = 'runs/' + encodeURIComponent(nextRun.id);
        toast(t('已切换至 {0} 接管执行', nextName));
      } catch (err) {
        toast(errorMessage(err));
      } finally { saving = false; button.disabled = false; }
      return;
    }
    const task = byId('tasks',id);
    if (name === 'task-edit' && task) return openTask(task);
    if (name === 'bot-delete') return confirm(t('删除伙伴'),t('确定删除“') + botName(id) + t('”及其工作安排吗？'),t('删除伙伴'),async () => {
      await api(idPath('bots',id),'DELETE'); location.hash = 'team'; toast(t('伙伴已删除'));
    });
    if (name === 'task-delete' && task) return confirm(t('删除工作安排'),t('删除“') + task.title + t('”后将停止后续排期。'),t('删除安排'),
      async () => { await api(idPath('tasks',id),'DELETE'); toast(t('工作安排已删除')); });
    if (name === 'run-stop') return confirm(t('停止执行'),t('确定停止这次执行吗？'),t('停止执行'),
      async () => { await api(idPath('runs',id) + '/stop','POST',{}); toast(t('已请求停止')); });
    if (!task || saving) return;
    saving = true;
    button.disabled = true;
    const origin = location.hash;
    try {
      if (name === 'task-run') {
        const r = await api(idPath('tasks',id) + '/run','POST',{});
        await refresh();
        if (location.hash === origin) location.hash = 'runs/' + encodeURIComponent(r.id);
        toast(t('已请求运行'));
      } else if (name === 'task-toggle') {
        await api(idPath('tasks',id),'PATCH',{enabled:!task.enabled});
        await refresh();
        toast(task.enabled ? t('工作安排已暂停') : t('工作安排已启用'));
      }
    } catch (err) {
      toast(errorMessage(err));
    } finally { saving = false; button.disabled = false; }
  }
  return { confirm, openBot, openBinding, openSidecar, taskDetail, runDetail, attachRunFiles, clearDetail:() => attachRunFiles(null), handle };
}
