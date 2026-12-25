import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as nextEvent } from 'node:timers/promises';
import { test } from 'node:test';
import sharp from 'sharp';
import { AgyConversations } from '../lib/agy-conversations.mjs';
import { AgyProjects } from '../lib/agy-projects.mjs';
import { Conversations } from '../lib/conversations.mjs';
import { deliverables } from '../lib/deliverables.mjs';
import { ImageStore } from '../lib/images.mjs';
import {
  cleanWslEnv,
  fromLinuxPath,
  hostPathKey,
  listWslWorkspaces,
  normalizeHostPath,
  parseWslPath,
  resolveMarkdownPath,
  toLinuxPath,
} from '../lib/wsl.mjs';

test('workspace discovery probes only selected distros, including an empty selection', async () => {
  const probes = [];
  const resolveWorkspace = async distro => {
    probes.push(distro);
    return { distro };
  };
  await listWslWorkspaces({ distros: [], resolveWorkspace });
  assert.deepEqual(probes, []);
  const results = await listWslWorkspaces({ distros: ['Ubuntu'], resolveWorkspace });
  assert.deepEqual(probes, ['Ubuntu']);
  assert.deepEqual(results, [{ distro: 'Ubuntu' }]);
});

test('WSL path helpers parse, convert, normalize, and preserve Linux subpath case', () => {
  assert.deepEqual(parseWslPath('\\\\wsl.localhost\\Ubuntu-22.04\\home\\san\\proj\\', 'win32'), {
    distro: 'Ubuntu-22.04',
    linuxPath: '/home/san/proj',
    shareRoot: '\\\\wsl.localhost\\Ubuntu-22.04',
  });
  assert.deepEqual(parseWslPath('//wsl$/Ubuntu-22.04/', 'win32'), {
    distro: 'Ubuntu-22.04',
    linuxPath: '/',
    shareRoot: '\\\\wsl.localhost\\Ubuntu-22.04',
  });
  assert.equal(parseWslPath('\\\\wsl.localhost\\--bad\\home', 'win32'), null);
  assert.equal(parseWslPath('\\\\wsl.localhost\\bad distro\\home', 'win32'), null);
  assert.equal(parseWslPath('\\\\wsl.localhost\\Ubuntu-22.04\\home', 'linux'), null);

  assert.equal(fromLinuxPath('/home/san/app', 'Ubuntu-22.04', 'win32'), '\\\\wsl.localhost\\Ubuntu-22.04\\home\\san\\app');
  assert.equal(fromLinuxPath('/mnt/d/dev/Pip', 'Ubuntu-22.04', 'win32'), 'D:\\dev\\Pip');
  assert.equal(toLinuxPath('\\\\wsl$\\Ubuntu-22.04\\var\\www\\html', 'Ubuntu-22.04', 'win32'), '/var/www/html');
  assert.equal(toLinuxPath('D:\\dev\\Pip', 'Ubuntu-22.04', 'win32'), '/mnt/d/dev/Pip');

  assert.equal(
    normalizeHostPath('Ubuntu-22.04:/var/www/App/', 'win32'),
    '\\\\wsl.localhost\\Ubuntu-22.04\\var\\www\\App',
  );
  assert.equal(
    hostPathKey('\\\\wsl$\\UBUNTU-22.04\\var\\www\\App', 'win32'),
    '\\\\wsl.localhost\\ubuntu-22.04\\var\\www\\App',
  );
  assert.notEqual(
    hostPathKey('\\\\wsl.localhost\\Ubuntu-22.04\\var\\www\\App', 'win32'),
    hostPathKey('\\\\wsl.localhost\\Ubuntu-22.04\\var\\www\\app', 'win32'),
  );
});

test('resolveMarkdownPath maps file:// URLs, /mnt paths, and WSL Linux paths on Windows', () => {
  const wslCwd = '\\\\wsl.localhost\\Ubuntu-22.04\\home\\san\\proj';
  assert.equal(
    resolveMarkdownPath('file:///home/san/proj/out.png', wslCwd, 'win32'),
    '\\\\wsl.localhost\\Ubuntu-22.04\\home\\san\\proj\\out.png',
  );
  assert.equal(
    resolveMarkdownPath('file://wsl.localhost/Ubuntu-22.04/home/san/proj/out.png', wslCwd, 'win32'),
    '\\\\wsl.localhost\\Ubuntu-22.04\\home\\san\\proj\\out.png',
  );
  assert.equal(
    resolveMarkdownPath('/var/log/build.png', wslCwd, 'win32'),
    '\\\\wsl.localhost\\Ubuntu-22.04\\var\\log\\build.png',
  );
  assert.equal(
    resolveMarkdownPath('assets/pic.png', wslCwd, 'win32'),
    '\\\\wsl.localhost\\Ubuntu-22.04\\home\\san\\proj\\assets\\pic.png',
  );
  assert.equal(
    resolveMarkdownPath('/mnt/d/dev/Pip/out.png', wslCwd, 'win32'),
    'D:/dev/Pip/out.png',
  );
  assert.equal(resolveMarkdownPath('https://example.com/a.png', wslCwd, 'win32'), undefined);
});

test('cleanWslEnv strips Windows HOME, WSLENV, and desktop registration variables', () => {
  const cleaned = cleanWslEnv({
    SystemRoot: 'C:\\Windows',
    PATH: 'C:\\Windows\\System32',
    HOME: 'C:\\Users\\Admin',
    home: 'C:\\Users\\Admin',
    WSLENV: 'FOO/u',
    CODEX_WINDOWS_REGISTERED_CORE: '1',
    CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY: 'pkg',
  });
  assert.equal(cleaned.SystemRoot, 'C:\\Windows');
  assert.equal(cleaned.PATH, 'C:\\Windows\\System32');
  assert.equal('HOME' in cleaned, false);
  assert.equal('home' in cleaned, false);
  assert.equal('WSLENV' in cleaned, false);
  assert.equal('CODEX_WINDOWS_REGISTERED_CORE' in cleaned, false);
  assert.equal('CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY' in cleaned, false);
});

class MockCodex extends EventEmitter {
  calls = [];
  threads = [];
  projects = [];
  skills = [];
  models = [{ model: 'gpt-5', displayName: 'GPT-5', isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: 'high' }] }];
  online = true;

  async call(method, params) {
    this.calls.push({ method, params });
    if (!this.online) throw new Error('offline');
    if (method === 'thread/list') {
      const start = Number(params.cursor ?? 0);
      const data = this.threads.slice(start, start + params.limit);
      const end = start + data.length;
      return { data, nextCursor: end < this.threads.length ? String(end) : null };
    }
    if (method === 'thread/read') {
      const thread = this.threads.find(item => item.id === params.threadId);
      if (!thread) throw Object.assign(new Error('unknown thread'), { method });
      return { thread };
    }
    if (method === 'thread/start') {
      const thread = {
        id: '11111111-1111-4111-8111-' + String(this.threads.length + 1).padStart(12, '0'),
        cwd: params.cwd,
        projectId: params.projectId ?? null,
        updatedAt: 5000,
        status: { type: 'idle' },
        model: params.model ?? 'gpt-5',
      };
      this.threads.unshift(thread);
      return { thread };
    }
    if (method === 'thread/resume') {
      const thread = this.threads.find(item => item.id === params.threadId);
      return { thread };
    }
    if (method === 'thread/turns/list') return { data: [] };
    if (method === 'project/list') return { data: this.projects, nextCursor: null };
    if (method === 'project/read') {
      const project = this.projects.find(item => item.id === params.projectId);
      if (!project) throw Object.assign(new Error('unknown project'), { method });
      return { project };
    }
    if (method === 'project/create') {
      const project = { id: 'proj-' + (this.projects.length + 1), name: params.name, roots: params.roots };
      this.projects.push(project);
      return { project };
    }
    if (method === 'model/list') return { data: this.models, nextCursor: null };
    if (method === 'skills/list') return { data: [{ cwd: params.cwds[0], skills: this.skills }] };
    if (method === 'config/read') return { config: { model: 'gpt-5' } };
    if (method === 'turn/start') return { turn: { id: 'turn-1' } };
    if (method === 'turn/interrupt') return {};
    if (method === 'thread/unsubscribe') return {};
    throw new Error('Unhandled method: ' + method);
  }
}

test('Conversations multiplexes Windows host and WSL Codex runtimes with horizon pagination and isolated disconnects', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-wsl-codex-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const host = new MockCodex();
  host.threads = [
    { id: '00000000-0000-4000-8000-000000000001', cwd: dir, updatedAt: 100, status: { type: 'idle' } },
    { id: '00000000-0000-4000-8000-000000000002', cwd: dir, updatedAt: 60, status: { type: 'idle' } },
    { id: '00000000-0000-4000-8000-000000000003', cwd: dir, updatedAt: 20, status: { type: 'idle' } },
  ];
  host.skills = [{ name: 'win-skill', enabled: true, path: join(dir, 'SKILL.md'), description: 'Windows skill' }];

  const wsl = new MockCodex();
  wsl.threads = [
    { id: '00000000-0000-4000-8000-000000000011', cwd: '/home/san/app', updatedAt: 80, status: { type: 'idle' } },
    { id: '00000000-0000-4000-8000-000000000012', cwd: '/home/san/app', updatedAt: 40, status: { type: 'idle' } },
  ];
  wsl.skills = [{ name: 'wsl-skill', enabled: true, path: '/home/san/.codex/skills/wsl-skill/SKILL.md', description: 'WSL skill' }];
  wsl.models = [
    ...host.models,
    { model: 'wsl-only-model', displayName: 'WSL Only', isDefault: false, supportedReasoningEfforts: [] },
  ];

  const wslDefault = join(dir, 'wsl-home');
  await mkdir(wslDefault);
  const conv = new Conversations(host, dir, new ImageStore(join(dir, 'cache')), {
    listDistros: async () => ['Ubuntu-22.04'],
    listWorkspaces: async () => [{ distro: 'Ubuntu-22.04', linuxHome: '/home/san', workspace: wslDefault }],
    createWslClient: () => wsl,
  });

  // Merged horizon pagination across host + wsl
  const page1 = await conv.listPage(false, { limit: 2 });
  assert.deepEqual(page1.threads.map(x => x.updatedAt), [100, 80]);
  assert.equal(page1.wslWorkspaces[0].distro, 'Ubuntu-22.04');
  assert.ok(page1.cursor?.startsWith('wsl-v1:'));

  const page2 = await conv.listPage(false, { limit: 2, cursor: page1.cursor });
  assert.deepEqual(page2.threads.map(x => x.updatedAt), [60, 40]);

  const page3 = await conv.listPage(false, { limit: 2, cursor: page2.cursor });
  assert.deepEqual(page3.threads.map(x => x.updatedAt), [20]);
  assert.equal(page3.cursor, null);

  // Catalog merges models and skills across host + WSL
  const catalog = await conv.catalog();
  assert.deepEqual(catalog.skills.map(s => s.name).sort(), ['win-skill', 'wsl-skill']);
  assert.equal(catalog.models.some(m => m.id === 'wsl-only-model'), true);

  // Creating & sending on a WSL-owned thread routes to WSL client and isolates disconnects
  const wslThreadId = '00000000-0000-4000-8000-000000000011';
  const hostThreadId = '00000000-0000-4000-8000-000000000001';
  await conv.send(hostThreadId, 'run on windows');
  await conv.send(wslThreadId, 'run in wsl', [], undefined, { skills: ['wsl-skill'] });
  const wslTurnStart = wsl.calls.findLast(c => c.method === 'turn/start');
  assert.equal(wslTurnStart.params.threadId, wslThreadId);
  assert.deepEqual(wslTurnStart.params.input[1], {
    type: 'skill', name: 'wsl-skill', path: '/home/san/.codex/skills/wsl-skill/SKILL.md',
  });

  // Disconnecting WSL fails only the WSL run, keeping the Windows run active
  wsl.emit('disconnect');
  assert.equal(conv.run(wslThreadId).status, 'failed');
  assert.equal(conv.run(hostThreadId).status, 'inProgress');

  // If host is offline, WSL threads still list cleanly
  host.online = false;
  const fallbackList = await conv.list(false, 10);
  assert.equal(fallbackList.threads.some(x => x.id === wslThreadId), true);
  conv.close();
});

test('AgyConversations discovers and routes WSL ACP sessions separately from host sessions', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-wsl-agy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const wslHome = join(dir, 'wsl-home');
  await mkdir(wslHome);

  class FakeAgy extends EventEmitter {
    calls = [];
    sessions = [];
    pending;
    async connect() {
      return {
        loadSession: true,
        promptCapabilities: { image: true },
        sessionCapabilities: { resume: {}, list: {}, additionalDirectories: {} },
      };
    }
    async call(method, params) {
      this.calls.push({ method, params });
      if (method === 'session/list') return { sessions: this.sessions };
      if (method === 'session/new') return { sessionId: randomUUID() };
      if (method === 'session/resume' || method === 'session/load') return {};
      if (method === 'session/prompt') {
        this.pending = Promise.withResolvers();
        return this.pending.promise;
      }
      throw new Error('Unhandled: ' + method);
    }
    notify(method, params) { this.calls.push({ method, params }); }
    close() {}
  }

  const hostClient = new FakeAgy();
  const wslClient = new FakeAgy();
  const wslSid = 'bbbbbbbb-bbbb-4bbb-8bbb-000000000001';
  wslClient.sessions = [{ sessionId: wslSid, cwd: '/home/san/app', title: 'WSL Task', updatedAt: 200 }];

  const projects = new AgyProjects(join(dir, 'agy-projects.json'));
  const agy = new AgyConversations({
    workspace: dir,
    file: join(dir, 'agy-threads.json'),
    rootsForProject: id => projects.get(id),
    listProjects: () => projects.list(),
    client: hostClient,
    listDistros: async () => ['Ubuntu-22.04'],
    listWorkspaces: async () => [{ distro: 'Ubuntu-22.04', linuxHome: '/home/san', workspace: wslHome }],
    createWslClient: () => wslClient,
    readWslModelVariants: async () => [],
  });

  const listed = await agy.list();
  assert.equal(listed.threads.length, 1);
  assert.equal(listed.threads[0].id, 'agy-' + wslSid);
  assert.equal(listed.wslWorkspaces[0].distro, 'Ubuntu-22.04');

  // Host session creation goes to hostClient; WSL default workspace goes to wslClient
  const hostThread = await agy.create(dir);
  const wslThread = await agy.create(wslHome);
  assert.equal(hostClient.calls.some(c => c.method === 'session/new'), true);
  assert.equal(wslClient.calls.some(c => c.method === 'session/new'), true);

  await agy.send(hostThread.id, 'hi windows');
  await agy.send(wslThread.id, 'hi wsl');
  assert.equal(hostClient.calls.filter(c => c.method === 'session/prompt').length, 1);
  assert.equal(wslClient.calls.filter(c => c.method === 'session/prompt').length, 1);

  // WSL disconnect does not cancel host active turn
  wslClient.emit('disconnect');
  assert.equal(agy.run(wslThread.id).status, 'interrupted');
  assert.equal(agy.run(hostThread.id).status, 'inProgress');
  hostClient.pending.resolve({ stopReason: 'end_turn' });
  await nextEvent();
  assert.equal(agy.run(hostThread.id).status, 'completed');
  agy.close();
});

test('deliverables and ImageStore resolve relative, file://, and root-contained assets consistently', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'pip-wsl-files-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cwd = join(dir, 'project');
  await mkdir(cwd);
  const mdFile = join(cwd, 'report.md');
  const pngFile = join(cwd, 'preview.png');
  await writeFile(mdFile, '# Report');
  await sharp({ create: { width: 2, height: 2, channels: 3, background: 'blue' } }).png().toFile(pngFile);

  const files = await deliverables('[report](report.md)', cwd, [cwd]);
  assert.deepEqual(files.map(f => f.name), ['report.md']);

  const store = new ImageStore(join(dir, 'images'));
  const ref = store.referenceLocal('preview.png', [cwd], cwd);
  assert.match(ref, /^\/api\/images\/[a-f0-9]{64}\.png$/);
});
