export function createForms(ctx) {
  const {state, html, api, wb, idPath, chat, byId, botName, projectLabel, scheduleLabel,
    dateTime, statuses, action, toast, refresh, loadCatalog} = ctx;
  const dialog = document.getElementById('dialog');
  const body = document.getElementById('dialog-body');
  const errorBox = () => body.querySelector('form > [role=alert]');
  const errorMessage = error => error instanceof TypeError ? '无法连接电脑，请检查网络后重试。' : error.message;
  const live = run => run?.status === 'queued' || run?.status === 'running';
  let activeDetail;
  let detailSignature;
  let revision = 0;
  let saving = false;
  const fileListings = new Map();
  function filePanel(id) {
    const box = body.querySelector('[data-run-files]');
    if (!box || !dialog.open || activeDetail?.type !== 'run' || activeDetail.id !== id) return;
    const listing = fileListings.get(id);
    if (!listing) {
      const pending = {loading:true};
      fileListings.set(id,pending);
      void api(idPath('runs',id) + '/files').then(({files}) => {
        if (fileListings.get(id) === pending) fileListings.set(id,{files});
      }).catch(error => {
        if (fileListings.get(id) === pending) fileListings.set(id,{error:errorMessage(error)});
      }).finally(() => filePanel(id));
      return;
    }
    if (box.dataset.loaded === id && listing.files) return;
    if (listing.files) box.dataset.loaded = id;
    if (listing.loading) box.textContent = '正在读取产出文件…';
    else if (listing.error) box.innerHTML = '<p class="sub">暂时无法读取产出文件。</p>' + action('重新读取','files-retry',id,'text-button');
    else if (!listing.files?.length) box.hidden = true;
    else {
      box.hidden = false;
      box.innerHTML = '<h3>产出文件</h3><div class="sheet">' + listing.files.map(file => {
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
    activeDetail = null;
    revision++;
    document.getElementById('dialog-title').textContent = title;
    body.innerHTML = markup;
    if (!wasOpen) dialog.showModal();
    else body.querySelector('[autofocus], input, select, button')?.focus();
  }
  dialog.addEventListener('close',() => { ++revision; activeDetail = null; fileListings.clear(); body.replaceChildren(); });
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
  function primeCatalog(node, update) {
    update();
    void loadCatalog('',true).then(() => {
      if (node.isConnected) update();
    });
  }
  function openBot(bot=null, template={}) {
    const draft = bot || template;
    const node = form(bot ? '编辑 Bot' : '新建 Bot',
      field('名称',input('name',draft.name,'required maxlength="100" autofocus placeholder="例如，编剧"')) +
      field('工作说明',text('instructions',draft.instructions,'rows="4" required maxlength="24000" placeholder="这个 Bot 负责什么？交付什么结果？"')) +
      field('模型',input('model',draft.model,'list="model-options" maxlength="200" placeholder="使用默认模型"') +
        '<datalist id="model-options"></datalist>') +
      field('技能',text('skills',(draft.skills || []).join('\n'),'rows="2" placeholder="每行一个技能名称"')) +
      field('添加已安装技能','<select name="skill-choice"><option value="">选择技能…</option></select><small data-catalog-note></small>'),
      buttons('保存 Bot',bot ? action('删除 Bot','bot-delete',bot.id,'danger') : ''),
      async values => {
        const skills = [...new Set(values.get('skills').split(/[\n,，]+/).map(s => s.trim()).filter(Boolean))];
        const saved = await api(bot ? idPath('bots',bot.id) : wb + '/bots',bot ? 'PATCH':'POST',
          {name:values.get('name').trim(),instructions:values.get('instructions').trim(),model:values.get('model').trim(),skills});
        return () => { location.hash = 'bot/' + encodeURIComponent(saved.id); toast('Bot 已保存'); };
      });
    const select = node.elements['skill-choice'];
    select.addEventListener('change',() => {
      const area = node.elements.skills;
      const names = area.value.split(/[\n,，]+/).map(s => s.trim()).filter(Boolean);
      if (select.value && !names.includes(select.value)) area.value = [...names,select.value].join('\n');
      select.value = '';
    });
    primeCatalog(node,() => {
      node.querySelector('#model-options').innerHTML = state.catalog.models.map(m => option(m.id,m.name || m.id)).join('');
      select.innerHTML = option('','选择技能…') + state.catalog.skills.map(s => option(s.name,s.name)).join('');
      node.querySelector('[data-catalog-note]').textContent = state.catalogError ? '本机目录暂不可用，可直接输入模型和技能名称。' : '';
    });
  }
  function projectFields() {
    return '<details class="project-editor"><summary>添加项目</summary><div class="form">' +
      field('新项目名称',input('projectName','','maxlength="120"')) +
      field('项目目录',text('projectRoots','','rows="2" maxlength="16000"'), '每行填写运行 Pip 的电脑上的一个现有绝对路径。') +
      '<div><button type="button" data-project-create>创建并选择项目</button></div><p class="error" role="alert" data-project-error></p></div></details>' +
      '<div class="field-pair">' + field('项目','<select name="projectId"></select>') +
      field('工作目录','<select name="cwd"></select>') + '</div><small data-project-note></small>';
  }
  function prepareProjects(node, initial={}) {
    const projectSelect = node.elements.projectId;
    const cwdSelect = node.elements.cwd;
    const createdProjects = new Map();
    function populateRoots(prefer) {
      const project = state.projects.find(p => p.id === projectSelect.value) || createdProjects.get(projectSelect.value);
      const roots = project?.roots || [];
      if (project?.id && roots.length) {
        cwdSelect.innerHTML = roots.map(root => option(root,root)).join('');
      } else {
        cwdSelect.innerHTML = option('', state.catalog.workspace || '默认工作目录');
        if (initial.cwd) cwdSelect.add(new Option(initial.cwd,initial.cwd));
      }
      if (prefer && [...cwdSelect.options].some(o => o.value === prefer)) cwdSelect.value = prefer;
    }
    primeCatalog(node,() => {
      const previous = projectSelect.value || initial.projectId || '';
      const directory = cwdSelect.value || initial.cwd || '';
      const choices = new Map(state.projects.map(p => [p.id,p]));
      createdProjects.forEach((p,id) => choices.set(id,p));
      projectSelect.innerHTML = option('','未分组') + [...choices.values()].map(p => option(p.id,p.name)).join('');
      if (initial.projectId && !state.projects.some(p => p.id === initial.projectId)) {
        projectSelect.add(new Option(initial.projectId,initial.projectId));
      }
      projectSelect.value = previous;
      populateRoots(directory);
      node.querySelector('[data-project-note]').textContent = state.projectsError ? '暂时无法读取项目列表，可使用默认工作目录。' : '';
    });
    projectSelect.addEventListener('change',() => populateRoots(''));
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
      try {
        const {project} = await api('api/projects','POST',{name,roots,idempotencyKey:draftKey});
        if (!node.isConnected || !dialog.open) return;
        createdProjects.set(project.id,project);
        state.projects = [...state.projects.filter(p => p.id !== project.id),project];
        if (![...projectSelect.options].some(o => o.value === project.id)) projectSelect.add(new Option(project.name,project.id));
        projectSelect.value = project.id;
        populateRoots(project.roots[0]);
        lastInput = null;
        node.elements.projectName.value = node.elements.projectRoots.value = '';
        editor.open = false;
        projectSelect.focus();
      } catch (e) { error.textContent = errorMessage(e); }
      finally { pending = create.disabled = false; submit.disabled = editor.open; }
    });
  }
  const scope = values => ({
    ...(values.get('projectId') ? {projectId:values.get('projectId')} : {}),
    ...(values.get('cwd') ? {cwd:values.get('cwd')} : {}),
  });
  function openBinding(botId) {
    const node = form('绑定项目会话',projectFields(),buttons('打开会话'),async values => {
      const binding = await api(wb + '/bindings','POST',{botId,...scope(values)});
      return () => { location.href = chat(binding.threadId); };
    });
    prepareProjects(node);
  }
  function localInput(iso) {
    const d = new Date(iso);
    const pad = value => String(value).padStart(2,'0');
    return d.getFullYear() + '-' + pad(d.getMonth()+1) + '-' + pad(d.getDate()) + 'T' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }
  function openTask(task=null,botId='') {
    if (!task && !state.data.bots.length) return openBot();
    const selectBot = field('执行 Bot','<select name="botId" required ' + (task?'disabled':'') + '>' +
      state.data.bots.map(b => option(b.id,b.name)).join('') + '</select>');
    const when = task?.schedule || {kind:'now'};
    const node = form(task ? '编辑工作安排':'安排工作',selectBot +
      field('工作名称',input('title',task?.title,'required autofocus maxlength="200" placeholder="例如，第 6 集分场稿"')) +
      field('任务要求',text('prompt',task?.prompt,'required rows="4" maxlength="32000" placeholder="交代要完成的工作和交付方式…"')) +
      (task ? definition([['项目', projectLabel(task)],['工作目录',task.cwd || '默认工作目录']]) : projectFields()) +
      field('执行时间','<select name="kind">' + option('now','立即执行') + option('once','指定时间') + option('daily','每天') + '</select>') +
      '<div data-once>' + field('开始时间',input('at',when.kind === 'once' ? localInput(when.at) : '','type="datetime-local"'),
        '按当前设备的本地时间填写。') + '</div>' +
      '<div data-daily>' + field('每日开始时间',input('time',when.time || '09:00','type="time"'),
        '按运行 Pip 的电脑时区执行' + (state.catalog.timeZone ? '（' + state.catalog.timeZone + '）' : '') + '。') + '</div>',
      buttons(task ? '保存修改':'安排工作'),async values => {
        const kind = values.get('kind');
        const schedule = kind === 'once' ? {kind,at:new Date(values.get('at')).toISOString()} :
          kind === 'daily' ? {kind,time:values.get('time')} : {kind};
        const patch = {title:values.get('title').trim(),prompt:values.get('prompt').trim()};
        if (!task || JSON.stringify(schedule) !== JSON.stringify(task.schedule)) patch.schedule = schedule;
        const payload = task ? patch : {...patch, botId:values.get('botId'),...scope(values)};
        await api(task ? idPath('tasks',task.id) : wb + '/tasks',task ? 'PATCH':'POST',payload);
        return () => { toast(task ? '工作安排已保存' : '工作已安排'); };
      });
    node.elements.kind.value = when.kind;
    node.elements.botId.value = task?.botId || botId || state.data.bots[0].id;
    if (!task) prepareProjects(node);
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
  function details(type,id,title,markup,signature) {
    const isSame = dialog.open && activeDetail?.type === type && activeDetail?.id === id;
    if (isSame && detailSignature === signature) return;
    const current = isSame ? document.activeElement?.dataset.action : null;
    if (isSame) {
      document.getElementById('dialog-title').textContent = title;
      body.innerHTML = markup;
      if (current) body.querySelector('[data-action="' + CSS.escape(current) + '"]')?.focus({preventScroll:true});
    } else open(title,markup);
    activeDetail = {type,id};
    detailSignature = signature;
  }
  function showTask(id) {
    const task = byId('tasks',id);
    if (!task) return dialog.close();
    const history = state.data.runs.filter(r => r.taskId === id).sort((a,b) => b.createdAt.localeCompare(a.createdAt));
    const enabled = task.enabled;
    const scheduleControls = task.schedule.kind === 'daily' || (task.schedule.kind === 'once' && new Date(task.schedule.at) > Date.now());
    const info = [['执行 Bot',botName(task.botId)],['项目',projectLabel(task)],['计划',scheduleLabel(task)]];
    if (task.nextAt) info.push(['下次执行',dateTime(task.nextAt)]);
    const controls = action('立即运行','task-run',id,'primary') + action('编辑','task-edit',id) +
      (scheduleControls ? action(enabled ? '暂停计划':'启用计划','task-toggle',id) : '') + action('删除','task-delete',id,'danger');
    const list = history.map(r => '<button type="button" class="row" data-action="run" data-id="' + html(r.id) +
      '"><span>' + html(dateTime(r.createdAt)) + '</span><span class="chip ' + html(r.status) + '">' +
      html(statuses[r.status] || r.status) + '</span></button>').join('');
    const markup = '<div class="form">' + definition(info) + '<pre class="result">' + html(task.prompt) +
      '</pre><div class="actions">' + controls + '</div>' + (list ? '<div><h3>运行记录</h3><div class="sheet">' + list + '</div></div>' : '') +
      '<p class="error" role="alert"></p></div>';
    details('task',id,task.title,markup,markup);
  }
  function showRun(id) {
    const run = byId('runs',id);
    if (!run) return dialog.close();
    const info = [['执行 Bot',botName(run.botId)],['状态',statuses[run.status] || run.status],['创建时间',dateTime(run.createdAt)]];
    if (run.finishedAt) info.push(['完成时间',dateTime(run.finishedAt)]);
    const links = (run.threadId ? '<a class="button" href="' + chat(run.threadId) + '">打开完整会话 ↗</a>' : '') +
      (live(run) ? action('停止执行','run-stop',id,'danger') : byId('tasks',run.taskId) ? action('再次运行','task-run',run.taskId) : '');
    const markup = '<div class="form">' + definition(info) +
      (run.result ? '<div><h3>执行结果</h3><pre class="result">' + html(run.result) + '</pre></div>' : '') +
      (run.result && !live(run) ? '<div data-run-files></div>' : '') +
      (run.error ? '<p class="error">' + html(run.error) + '</p>' : '') +
      '<div class="actions">' + links + '</div><p class="error" role="alert"></p></div>';
    details('run',id,run.title,markup,markup);
    filePanel(id);
  }
  function refreshDetail() {
    if (!activeDetail || !dialog.open || saving) return;
    if (activeDetail.type === 'task') showTask(activeDetail.id);
    else showRun(activeDetail.id);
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
    if (name === 'bot-delete') return confirm('删除 Bot','确定删除“' + botName(id) + '”及其工作安排吗？','删除 Bot',async () => {
      await api(idPath('bots',id),'DELETE'); location.hash = 'team'; toast('Bot 已删除');
    });
    if (name === 'task-delete' && task) return confirm('删除工作安排','删除“' + task.title + '”后将停止后续排期。','删除安排',
      async () => { await api(idPath('tasks',id),'DELETE'); toast('工作安排已删除'); });
    if (name === 'run-stop') return confirm('停止执行','确定停止这次执行吗？','停止执行',
      async () => { await api(idPath('runs',id) + '/stop','POST',{}); toast('已请求停止'); });
    if (!task || saving) return;
    saving = true;
    button.disabled = true;
    try {
      if (name === 'task-run') {
        const r = await api(idPath('tasks',id) + '/run','POST',{});
        await refresh();
        showRun(r.id);
      } else if (name === 'task-toggle') {
        await api(idPath('tasks',id),'PATCH',{enabled:!task.enabled});
        await refresh();
        showTask(id);
      }
    } catch (err) {
      const feedback = body.querySelector('[role=alert]');
      if (feedback) feedback.textContent = errorMessage(err);
      else toast(errorMessage(err));
    } finally { saving = false; button.disabled = false; }
  }
  return { openBot, openTask, openBinding, showRun, showTask, refreshDetail, handle };
}
