import { avatarPresets, avatarBackgrounds, avatarBackgroundStyle, avatarBackgroundPresets, avatarBackground, applyAvatarBackgrounds, setAvatarBackground } from './avatar-presets.js';

export function createForms(ctx) {
  const {state, html, api, wb, idPath, chat, byId, botName, projectLabel, scheduleLabel,
    dateTime, statuses, action, toast, refresh, loadCatalog, engineOf, engineLabel, botAvatar} = ctx;
  const dialog = document.getElementById('dialog');
  const body = document.getElementById('dialog-body');
  const inspector = document.getElementById('inspector-body');
  const errorBox = () => body.querySelector('form > [role=alert]');
  const errorMessage = error => error instanceof TypeError ? '无法连接电脑，请检查网络后重试。' : error.message;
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
      box.textContent = '正在读取产出文件…';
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
    if (listing.loading) box.textContent = '正在读取产出文件…';
    else if (listing.error) box.innerHTML = '<p class="sub">暂时无法读取产出文件。</p>' + action('重新读取','files-retry',id,'text-button');
    else if (!listing.files?.length) box.innerHTML = '<h3>交付文件</h3><p class="sub">这次运行没有可下载的文件。</p>';
    else {
      box.hidden = false;
      box.innerHTML = '<h3>交付文件</h3><div class="sheet">' + listing.files.map(file => {
        const size = file.size >= 1048576 ? (file.size / 1048576).toFixed(1) + ' MB' :
          file.size >= 1024 ? Math.round(file.size / 1024) + ' KB' : file.size + ' B';
        const href = './' + idPath('runs',id) + '/files/' + encodeURIComponent(file.id);
        return '<a class="row" download="' + html(file.name) + '" href="' + html(href) + '"><span class="row-main"><strong>' +
          html(file.name) + '</strong><span>' + html(size) + '</span></span><span>下载 ↓</span></a>';
      }).join('') + '</div>';
    }
  }
  const option = (value,label) => '<option value="' + html(value) + '">' + html(label) + '</option>';
  const field = (label,control,help='') => '<label class="field"><span>' + html(label) + '</span>' +
    control + (help ? '<small>' + html(help) + '</small>' : '') + '</label>';
  const input = (name,value,attrs='') => '<input name="' + name + '" value="' + html(value) + '" ' + attrs + '>';
  const text = (name,value,attrs='') => '<textarea name="' + name + '" ' + attrs + '>' + html(value) + '</textarea>';
  const buttons = (submit,extra='') => '<div class="foot">' + extra +
    '<button type="button" data-action="close">取消</button><button class="primary" type="submit">' + html(submit) + '</button></div>';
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
  function avatarFields(bot) {
    const background = avatarBackground(bot?.avatarBackground);
    const gradients = avatarBackgrounds.map(({id, name}) =>
      '<button type="button" class="avatar-color-preset" data-avatar-color="' + id + '" aria-pressed="false" title="' +
      html(name + ' · 渐变') + '"><i aria-hidden="true"></i><span>' + html(name) + '</span></button>').join('');
    const colors = avatarBackgroundPresets.map(({name, color}) =>
      '<button type="button" class="avatar-color-preset" data-avatar-color="' + color + '" aria-pressed="false" title="' +
      html(name + ' · ' + color.toUpperCase()) + '"><i aria-hidden="true"></i><span>' + html(name) + '</span></button>').join('');
    const presets = avatarPresets.map(({name, path}) =>
      '<button type="button" class="avatar-preset" aria-pressed="false"><img src="./' + path +
      '" alt="" width="48" height="48" loading="lazy"><span>' + html(name) + '</span></button>').join('');
    return '<fieldset class="bot-avatar-fields"><legend>头像</legend><div class="bot-avatar-picker">' + botAvatar(bot) +
      '<div><div class="actions"><button type="button" class="compact" data-avatar-choose>' +
      (bot?.avatarUrl ? '更换图片' : '选择图片') + '</button><button type="button" class="compact" data-avatar-remove' +
      (bot?.avatarUrl ? '' : ' hidden') + '>移除头像</button></div>' +
      '<input type="file" name="avatarFile" accept="image/jpeg,image/png,image/webp" hidden>' +
      '<small>JPG、PNG 或 WebP，最大 3 MB</small>' +
      (!bot ? '<small>未设置头像时，保存后会自动分配一个预设头像。</small>' : '') + '</div></div>' +
      '<details><summary>角色预设头像</summary><div class="avatar-presets">' + presets +
      '</div></details><div class="avatar-background-picker" role="group" aria-labelledby="avatar-background-label" aria-describedby="avatar-background-help">' +
      '<strong id="avatar-background-label">头像背景色</strong><small id="avatar-background-help">选择渐变或常见平台配色，也可以按喜好自由搭配。</small>' +
      '<div class="avatar-color-presets">' + gradients + colors + '</div><div class="avatar-color-custom">' +
      '<button type="button" class="compact" data-avatar-color="" aria-pressed="false">默认背景</button>' +
      '<label class="avatar-color-picker"><input type="color" name="avatarColorPicker" value="' + (background.startsWith('#') ? background : '#07c160') + '"><span>自定义</span></label>' +
      '<label class="avatar-color-hex"><span class="visually-hidden">背景色 HEX 色值</span>' +
      input('avatarBackgroundHex',background.startsWith('#') ? background : '','pattern="#[0-9A-Fa-f]{6}" maxlength="7" placeholder="#RRGGBB" autocomplete="off" spellcheck="false" title="输入 # 加六位十六进制色值，清空恢复默认背景"') + '</label></div>' +
      input('avatarBackground',background,'type="hidden"') +
      '<small data-avatar-color-status role="status"></small><small>图片自带背景时，所选颜色会显示在头像外圈。</small></div>' +
      '<p class="error" data-avatar-error role="alert"></p></fieldset>';
  }
  function prepareAvatar(node, onChange, initialBackground) {
    const fields = node.querySelector('.bot-avatar-fields');
    const preview = fields.querySelector('img');
    const choose = fields.querySelector('[data-avatar-choose]');
    const remove = fields.querySelector('[data-avatar-remove]');
    const error = fields.querySelector('[data-avatar-error]');
    const picker = node.elements.avatarFile;
    const submit = node.querySelector('button[type="submit"]');
    const backgroundInput = node.elements.avatarBackground;
    const colorInput = node.elements.avatarBackgroundHex;
    const colorPicker = node.elements.avatarColorPicker;
    const colorButtons = fields.querySelectorAll('[data-avatar-color]');
    for (const button of colorButtons) {
      if (button.dataset.avatarColor) button.querySelector('i').style.background = avatarBackgroundStyle(button.dataset.avatarColor);
    }
    const updateBackground = value => {
      const color = avatarBackground(value);
      const gradient = avatarBackgrounds.find(preset => preset.id === color);
      backgroundInput.value = color;
      colorInput.value = color.startsWith('#') ? color : '';
      colorPicker.value = color.startsWith('#') ? color : gradient?.colors[0] || '#07c160';
      setAvatarBackground(preview.parentElement, color);
      for (const button of colorButtons) button.setAttribute('aria-pressed', String(button.dataset.avatarColor === color));
      const preset = avatarBackgroundPresets.find(preset => preset.color === color);
      fields.querySelector('[data-avatar-color-status]').textContent = color ?
        (gradient ? gradient.name + ' · 渐变' : (preset?.name || '自定义颜色') + ' · ' + color.toUpperCase()) : '使用默认背景';
    };
    fields.querySelector('.avatar-background-picker').addEventListener('click', event => {
      const button = event.target.closest('[data-avatar-color]');
      if (button && !fields.disabled) updateBackground(button.dataset.avatarColor);
    });
    colorPicker.addEventListener('input', () => updateBackground(colorPicker.value));
    colorInput.addEventListener('input', () => {
      if (!colorInput.value || avatarBackground(colorInput.value)) updateBackground(colorInput.value);
    });
    updateBackground(initialBackground);
    const change = (value, selected = null) => {
      for (const button of fields.querySelectorAll('.avatar-preset')) {
        button.setAttribute('aria-pressed', String(button === selected));
      }
      preview.removeAttribute('data-loaded');
      if (value) preview.src = value;
      else if (preview.dataset.fallback) preview.src = preview.dataset.fallback;
      else preview.removeAttribute('src');
      choose.textContent = value ? '更换图片' : '选择图片';
      remove.hidden = !value;
      onChange(value);
    };
    choose.addEventListener('click',() => picker.click());
    fields.querySelector('.avatar-presets').addEventListener('click', async event => {
      const button = event.target.closest('.avatar-preset');
      if (!button || fields.disabled) return;
      error.textContent = '';
      fields.disabled = submit.disabled = true;
      try {
        const image = button.querySelector('img');
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        canvas.getContext('2d').drawImage(image, 0, 0);
        change(canvas.toDataURL('image/png'), button);
      } catch {
        error.textContent = '预设头像读取失败，请重新选择。';
      } finally {
        fields.disabled = submit.disabled = false;
        button.focus({preventScroll: true});
      }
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
        error.textContent = '请选择不超过 3 MB 的 JPG、PNG 或 WebP 图片。';
        return;
      }
      fields.disabled = submit.disabled = true;
      choose.textContent = '正在读取…';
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
        error.textContent = '无法读取图片，请选择其他图片。';
      } finally {
        fields.disabled = submit.disabled = false;
        choose.textContent = remove.hidden ? '选择图片' : '更换图片';
      }
    });
    return fields;
  }
  function openBot(bot=null, template={}) {
    const draft = bot || template;
    const initialEngine = engineOf(draft);
    const selected = new Set(draft.skills || []);
    let avatar;
    const node = form(bot ? '编辑伙伴' : '添加伙伴',
      field('名称',input('name',draft.name,'required maxlength="100" autofocus placeholder="例如，编剧"')) +
      avatarFields(bot) +
      field('执行引擎','<select name="engine"' + (bot ? ' disabled' : '') + '>' +
        option('codex','Codex') + option('antigravity','Antigravity') + '</select>') +
      field('工作说明',text('instructions',draft.instructions,'rows="4" required maxlength="24000" placeholder="这位伙伴负责什么？交付什么结果？"')) +
      '<p class="sub" data-agy-settings hidden>模型在会话内选择，技能沿用本机 Antigravity 配置。请先在运行 Pip 的电脑上安装并登录 Antigravity CLI。</p>' +
      '<div class="form" data-codex-settings>' +
      field('模型',input('model',draft.model,'list="model-options" maxlength="200" placeholder="使用默认模型"') +
        '<datalist id="model-options"></datalist>') +
      '<fieldset class="bot-skills"><legend>技能</legend>' +
        field('搜索技能',input('skill-filter','','type="search" autocomplete="off"')) +
        '<p class="sub" data-skill-count role="status"></p><div class="skill-options" data-skill-options></div>' +
        '<small data-catalog-note></small><details><summary>手动添加技能</summary>' +
        '<div class="actions">' + field('技能名称',input('skill-name','','maxlength="200"')) +
        '<button type="button" data-skill-add>添加</button></div></details></fieldset></div>',
      buttons('保存伙伴',bot ? action('删除伙伴','bot-delete',bot.id,'danger') : ''),
      async values => {
        const engine = node.elements.engine.value;
        const codex = engine === 'codex';
        avatarEditor.disabled = true;
        try {
          const saved = await api(bot ? idPath('bots',bot.id) : wb + '/bots',bot ? 'PATCH':'POST',
            {name:values.get('name').trim(),instructions:values.get('instructions').trim(),engine,
              model:codex ? values.get('model').trim() : '',skills:codex ? [...selected] : [],avatar,
              avatarBackground:values.get('avatarBackground') || null});
          return () => { location.hash = 'bot/' + encodeURIComponent(saved.id); toast('伙伴已保存'); };
        } finally {
          avatarEditor.disabled = false;
        }
      });
    const initialBackground = bot ? bot.avatarBackground || '' : avatarBackgrounds[Math.floor(Math.random() * avatarBackgrounds.length)].id;
    const avatarEditor = prepareAvatar(node,value => { avatar = value; }, initialBackground);
    node.elements.engine.value = initialEngine;
    const filter = node.elements['skill-filter'];
    const manual = node.elements['skill-name'];
    const list = node.querySelector('[data-skill-options]');
    const count = node.querySelector('[data-skill-count]');
    const extra = new Set(selected);
    const updateCount = () => { count.textContent = '已选 ' + selected.size + ' 项'; };
    function renderSkills() {
      const query = filter.value.trim().toLowerCase();
      const names = new Set([...extra, ...state.engines.codex.catalog.skills.map(skill => skill.name)]);
      const matches = [...names].filter(name => name.toLowerCase().includes(query));
      list.innerHTML = matches.map(name => '<label class="check-field"><input type="checkbox" value="' +
        html(name) + '"' + (selected.has(name) ? ' checked' : '') + '><span>' + html(name) + '</span></label>').join('') ||
        '<p class="sub">' + (query ? '没有匹配的技能。' : '暂无可选技能。') + '</p>';
      updateCount();
    }
    filter.addEventListener('input',renderSkills);
    list.addEventListener('change',event => {
      const checkbox = event.target;
      if (checkbox.checked) selected.add(checkbox.value);
      else selected.delete(checkbox.value);
      updateCount();
    });
    function addSkill() {
      const name = manual.value.trim();
      if (!name) return;
      extra.add(name);
      selected.add(name);
      manual.value = '';
      filter.value = '';
      renderSkills();
      manual.focus();
    }
    node.querySelector('[data-skill-add]').addEventListener('click',addSkill);
    node.addEventListener('keydown',event => {
      if (event.key !== 'Enter' || event.isComposing) return;
      if (event.target === filter || event.target === manual) event.preventDefault();
      if (event.target === manual) addSkill();
    });
    function showCodexCatalog() {
      const {catalog,catalogError} = state.engines.codex;
      node.querySelector('#model-options').innerHTML = catalog.models.map(m => option(m.id,m.name || m.id)).join('');
      renderSkills();
      node.querySelector('[data-catalog-note]').textContent = catalogError ? '暂时无法读取本机技能，可以手动添加。' : '';
    }
    function setupEngine() {
      const codex = node.elements.engine.value === 'codex';
      node.querySelector('[data-codex-settings]').hidden = !codex;
      node.querySelector('[data-agy-settings]').hidden = codex;
      if (!codex) return;
      showCodexCatalog();
      void loadCatalog('codex').then(() => {
        if (node.isConnected && node.elements.engine.value === 'codex') showCodexCatalog();
      });
    }
    node.elements.engine.addEventListener('change',setupEngine);
    setupEngine();
  }
  function projectFields() {
    return '<details class="project-editor"><summary>添加项目</summary><div class="form">' +
      field('新项目名称',input('projectName','','maxlength="120"')) +
      field('项目目录',text('projectRoots','','rows="2" maxlength="16000"'), '每行填写运行 Pip 的电脑上的一个现有绝对路径。') +
      '<div><button type="button" data-project-create>创建并选择项目</button></div><p class="error" role="alert" data-project-error></p></div></details>' +
      '<div class="field-pair">' + field('项目','<select name="projectId"></select>') +
      field('工作目录','<select name="cwd"></select>') + '</div><small data-project-note></small>';
  }
  function prepareProjects(node) {
    const projectSelect = node.elements.projectId;
    const cwdSelect = node.elements.cwd;
    let engine;
    let choiceRevision = 0;
    function populateRoots(prefer = '') {
      const context = state.engines[engine];
      const project = context.projects.find(p => p.id === projectSelect.value);
      const roots = project?.roots || [];
      if (roots.length) {
        cwdSelect.innerHTML = roots.map(root => option(root,root)).join('');
      } else {
        cwdSelect.innerHTML = option('', context.catalog.workspace || '默认工作目录');
        if (prefer && (projectSelect.value || prefer !== context.catalog.workspace)) cwdSelect.add(new Option(prefer,prefer));
      }
      if (prefer && [...cwdSelect.options].some(o => o.value === prefer)) cwdSelect.value = prefer;
    }
    function choose({projectId, cwd} = {}) {
      const context = state.engines[engine];
      const choices = new Map(context.projects.map(p => [p.id,p]));
      projectSelect.innerHTML = option('','未分组') + [...choices.values()].map(p => option(p.id,p.name)).join('');
      if (projectId && !choices.has(projectId)) {
        projectSelect.add(new Option(projectLabel({projectId,cwd,engine}),projectId));
      }
      projectSelect.value = projectId || '';
      populateRoots(cwd);
      node.querySelector('[data-project-note]').textContent = context.projectsError ? '暂时无法读取项目列表，可使用默认工作目录。' : '';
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
        error.textContent = '请填写项目名称和至少一个现有目录。';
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
    const node = form('绑定项目',projectFields(),buttons('绑定项目'),async values => {
      await api(wb + '/bindings','POST',{botId,...scope(values)});
      return () => { location.hash = 'bot/' + encodeURIComponent(botId); toast('项目已绑定'); };
    });
    prepareProjects(node)(engineOf(byId('bots',botId)));
  }
  function openSidecar(bot) {
    if (!bot || engineOf(bot) !== 'antigravity') return;
    const endpoint = 'api/local-settings/antigravity-sidecar';
    let online = false;
    let attempted = false;
    const instructions = bot.instructions?.trim() ? 'Pip 伙伴：' + bot.name + '\n\n' + bot.instructions.trim() + '\n\n' : '';
    const node = form('在 Antigravity 桌面新建会话',
      '<p class="sub">首条消息将发到 Sidecar 绑定的 Antigravity 项目。请在 Antigravity 桌面查看和续聊。</p>' +
      field('首条消息',text('prompt','','rows="5" maxlength="8000" required autofocus')) +
      '<p class="sub" data-sidecar-status role="status"></p>' +
      '<div class="actions"><button type="button" data-sidecar-check>检查连接</button>' +
      (instructions ? '<button type="button" data-sidecar-instructions>插入伙伴工作说明</button>' : '') + '</div>',
      buttons('提交到 Antigravity'),async values => {
        if (!online || attempted) throw new Error('请先检查 Antigravity Sidecar 连接。');
        const prompt = values.get('prompt').trim();
        if (!prompt) throw new Error('请输入首条消息。');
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
            throw new Error('暂时无法确认消息是否送达。请在 Antigravity 桌面检查。');
          }
          throw error;
        }
        return () => toast('已提交，请在 Antigravity 桌面查看');
      });
    const submit = node.querySelector('[type="submit"]');
    const status = node.querySelector('[data-sidecar-status]');
    const checkButton = node.querySelector('[data-sidecar-check]');
    const insertButton = node.querySelector('[data-sidecar-instructions]');
    insertButton?.addEventListener('click',() => {
      const prompt = node.elements.prompt;
      if (instructions.length + prompt.value.length > prompt.maxLength) {
        errorBox().textContent = '首条消息最多 8000 个字符，请先缩短内容。';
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
      status.textContent = '正在检查 Sidecar 连接…';
      try {
        ({online} = await api(endpoint));
        status.textContent = online ? 'Sidecar 已连接。请确认 Antigravity 中绑定了目标项目。' :
          'Sidecar 离线。请在 Antigravity 中启用 Pip Desktop 插件并绑定项目。';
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
  function soleBinding(botId) {
    const bindings = state.data.bindings.filter(binding => binding.botId === botId);
    return bindings.length === 1 ? bindings[0] : undefined;
  }
  function openTask(task=null,botId='',binding) {
    if (!task && !state.data.bots.length) return openBot();
    const initialBot = byId('bots',task?.botId || botId) ?? state.data.bots[0];
    const engine = engineOf(initialBot);
    const selectBot = field('执行伙伴','<select name="botId" required ' + (task?'disabled':'') + '>' +
      state.data.bots.map(b => option(b.id,b.name + ' · ' + engineLabel(b))).join('') + '</select>');
    const when = task?.schedule || {kind:'now'};
    const node = form(task ? '编辑工作安排':'安排工作',selectBot +
      field('工作名称',input('title',task?.title,'required autofocus maxlength="200" placeholder="例如，第 6 集分场稿"')) +
      field('任务要求',text('prompt',task?.prompt,'required rows="4" maxlength="32000" placeholder="交代要完成的工作和交付方式…"'),
        '需要下载的产出，请让伙伴在回复中附上文件链接。') +
      (task ? definition([['项目', projectLabel(task)],['工作目录',task.cwd || '默认工作目录']]) : projectFields()) +
      field('执行时间','<select name="kind">' + option('now','立即执行') + option('once','指定时间') + option('daily','每天') + '</select>') +
      '<div data-once>' + field('开始时间',input('at',when.kind === 'once' ? localInput(when.at) : '','type="datetime-local"'),
        '按当前设备的本地时间填写。') + '</div>' +
      '<div data-daily>' + field('每日开始时间',input('time',when.time || '09:00','type="time"'),
        '按运行 Pip 的电脑时区执行' + (state.data.timeZone ? '（' + state.data.timeZone + '）' : '') + '。') + '</div>',
      buttons(task ? '保存修改':'安排工作'),async values => {
        const kind = values.get('kind');
        const schedule = kind === 'once' ? {kind,at:new Date(values.get('at')).toISOString()} :
          kind === 'daily' ? {kind,time:values.get('time')} : {kind};
        const patch = {title:values.get('title').trim(),prompt:values.get('prompt').trim()};
        if (!task || JSON.stringify(schedule) !== JSON.stringify(task.schedule)) patch.schedule = schedule;
        const payload = task ? patch : {...patch, botId:values.get('botId'),...scope(values)};
        const saved = await api(task ? idPath('tasks',task.id) : wb + '/tasks',task ? 'PATCH':'POST',payload);
        return () => {
          if (saved?.runId) location.hash = 'runs/' + encodeURIComponent(saved.runId);
          else if (saved?.id) location.hash = 'tasks/' + encodeURIComponent(saved.id);
          toast(saved?.runId ? '已提交执行' : task ? '工作安排已保存' : '工作已安排');
        };
      });
    node.elements.kind.value = when.kind;
    node.elements.botId.value = initialBot?.id || '';
    if (!task) {
      const bot = node.elements.botId;
      const choose = prepareProjects(node);
      choose(engine,binding || soleBinding(bot.value));
      bot.addEventListener('change',() => choose(engineOf(byId('bots',bot.value)),soleBinding(bot.value)));
    }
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
    return '<a class="button ' + css + '" href="#runs/' + encodeURIComponent(active.id) + '">查看当前运行</a>';
  }
  function taskDetail(task) {
    const {id} = task;
    const history = state.data.runs.filter(r => r.taskId === id).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
    const enabled = task.enabled;
    const scheduleControls = task.schedule.kind === 'daily' || (task.schedule.kind === 'once' && new Date(task.schedule.at) > Date.now());
    const info = [['执行伙伴',botName(task.botId)],['项目',projectLabel(task)],['计划',scheduleLabel(task)]];
    if (task.nextAt) info.push(['下次执行',dateTime(task.nextAt)]);
    const controls = taskRunControl(task,'立即运行','primary') + action('编辑','task-edit',id) +
      (scheduleControls ? action(enabled ? '暂停计划':'启用计划','task-toggle',id) : '') + action('删除','task-delete',id,'danger');
    const list = history.map(r => '<a class="row" href="#runs/' + encodeURIComponent(r.id) +
      '"><span>' + html(dateTime(r.createdAt)) + '</span><span class="chip ' + html(r.status) + '">' +
      html(statuses[r.status] || r.status) + '</span></a>').join('');
    const markup = '<div class="detail-stack"><div class="actions">' + controls + '</div>' + definition(info) +
      '<section><h3>任务要求</h3><pre class="result">' + html(task.prompt) + '</pre></section>' +
      '<section><h3>运行记录</h3><div class="sheet">' + (list || '<p class="empty">这项工作尚未运行。</p>') + '</div></section></div>';
    return {title:task.title,markup};
  }
  function runDetail(run) {
    const {id} = run;
    const task = byId('tasks',run.taskId);
    const info = [['执行伙伴',botName(run.botId)],['项目',projectLabel(run)],['创建时间',dateTime(run.createdAt)]];
    if (run.finishedAt) info.push(['完成时间',dateTime(run.finishedAt)]);
    const links = (run.threadId ? '<a class="button primary" href="' + html(chat(run.threadId,id)) + '">打开原会话</a>' : '') +
      (task ? '<a class="button" href="#tasks/' + encodeURIComponent(task.id) + '">查看工作安排</a>' : '') +
      (live(run) ? action('停止执行','run-stop',id,'danger') : task ? taskRunControl(task,'再次运行') : '');
    const hasFiles = Boolean(run.result && !live(run));
    const markup = '<div class="detail-stack"><div class="actions">' + links + '</div>' +
      (run.waitingForPermission ? '<p class="sub" role="status">Antigravity 正在等待授权。请在电脑上的 Pip 打开原会话处理。</p>' : '') + definition(info) +
      (hasFiles ? '<section data-run-files></section>' : '') +
      (run.result ? '<section><h3>执行结果</h3><pre class="result">' + html(run.result) + '</pre></section>' : '') +
      (run.error ? '<p class="error">' + html(run.error) + '</p>' : '') + '</div>';
    return {title:run.title,summary:run.waitingForPermission ? '等待授权' : statuses[run.status] || run.status,markup,hasFiles};
  }
  function attachRunFiles(id) {
    if (fileRun !== id) {
      fileRun = id;
      fileListings.clear();
    }
    if (id) filePanel(id);
  }
  function confirm(title, description, label, fn) {
    open(title,'<form class="form"><p>' + html(description) + '</p><p class="error" role="alert"></p><div class="foot">' +
      '<button type="button" data-action="close" autofocus>取消</button><button type="submit" class="danger">' + html(label) + '</button></div></form>');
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
    const task = byId('tasks',id);
    if (name === 'task-edit' && task) return openTask(task);
    if (name === 'bot-delete') return confirm('删除伙伴','确定删除“' + botName(id) + '”及其工作安排吗？','删除伙伴',async () => {
      await api(idPath('bots',id),'DELETE'); location.hash = 'team'; toast('伙伴已删除');
    });
    if (name === 'task-delete' && task) return confirm('删除工作安排','删除“' + task.title + '”后将停止后续排期。','删除安排',
      async () => { await api(idPath('tasks',id),'DELETE'); if (location.hash === '#tasks/' + encodeURIComponent(id)) location.hash = 'tasks'; toast('工作安排已删除'); });
    if (name === 'run-stop') return confirm('停止执行','确定停止这次执行吗？','停止执行',
      async () => { await api(idPath('runs',id) + '/stop','POST',{}); toast('已请求停止'); });
    if (!task || saving) return;
    saving = true;
    button.disabled = true;
    const origin = location.hash;
    try {
      if (name === 'task-run') {
        const r = await api(idPath('tasks',id) + '/run','POST',{});
        await refresh();
        if (location.hash === origin) location.hash = 'runs/' + encodeURIComponent(r.id);
        toast('已请求运行');
      } else if (name === 'task-toggle') {
        await api(idPath('tasks',id),'PATCH',{enabled:!task.enabled});
        await refresh();
        toast(task.enabled ? '工作安排已暂停' : '工作安排已启用');
      }
    } catch (err) {
      toast(errorMessage(err));
    } finally { saving = false; button.disabled = false; }
  }
  return { openBot, openTask, openBinding, openSidecar, taskDetail, runDetail, attachRunFiles, clearDetail:() => attachRunFiles(null), handle };
}
