import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BotMemory, memoryInstructions, parseMemoryBlocks, stripMemoryBlocks } from '../lib/bot-memory.mjs';
import { HttpError, publicError } from '../lib/conversations.mjs';

const block = memories => '```pip_memory\n' + JSON.stringify({ memories }) + '\n```';
const proposal = (fields = {}) => ({ kind: 'knowledge', key: '缓存刷新', text: '发布后刷新静态资源缓存。',
  scope: 'project', evidence: '已刷新缓存', ...fields });
const turn = (fields = {}) => ({ botId: 'writer', engine: 'codex', threadId: 'thread-1', turnId: 'turn-1',
  projectId: 'project-1', cwd: 'D:\\work\\one', status: 'completed', prompt: '处理缓存问题', skills: ['cache-helper'],
  messages: [{ role: 'assistant', phase: 'final_answer', text: '已刷新缓存\n\n' + block([proposal()]) }], ...fields });

async function setup(t) {
  const dir = await mkdtemp(join(tmpdir(), 'pip-memory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = { now: Date.parse('2026-12-03T10:00:00Z') };
  const options = { file: join(dir, 'memory.json'), now: () => clock.now };
  return { memory: new BotMemory(options), options, clock, next: () => { clock.now += 1000; } };
}

test('protocol parser accepts only complete valid blocks and strips protocol without hiding ordinary code', () => {
  const value = proposal();
  assert.deepEqual(parseMemoryBlocks('完成\n' + block([value])), [{ ...value, supersedes: [] }]);
  assert.equal(stripMemoryBlocks('完成\n\n' + block([value])), '完成');
  assert.equal(stripMemoryBlocks('开头\n' + block([]) + '\n结尾'), '开头\n结尾');
  assert.deepEqual(parseMemoryBlocks('```pip_memory\n{"memories":['), []);
  assert.equal(stripMemoryBlocks('正在完成\n```pip_memory\n{"memories":['), '正在完成');
  const ordinary = '```js\nconst example = "pip_memory";\n```\n\n正文';
  assert.equal(stripMemoryBlocks(ordinary), ordinary);
  assert.equal(stripMemoryBlocks(ordinary + '\n  '), ordinary + '\n  ');
  const nested = '````markdown\n' + block([value]) + '\n````';
  assert.equal(stripMemoryBlocks(nested), nested);
  assert.deepEqual(parseMemoryBlocks(nested), []);
  assert.deepEqual(parseMemoryBlocks('```pip_memory\nnot JSON\n```'), []);
  assert.deepEqual(parseMemoryBlocks(block([proposal({ scope: 'global' })])), []);
  assert.deepEqual(parseMemoryBlocks(block([proposal({ evidence: '' })])), []);
  assert.match(memoryInstructions, /不代表.*验收/);
});

test('capture persists factual episodes and sourced memory once per Bot and terminal turn', async t => {
  const { memory, options } = await setup(t);
  assert.equal(memory.capture(turn({ status: 'inProgress' })).captured, false);
  const result = memory.capture(turn());
  assert.equal(result.captured, true);
  assert.equal(result.imported, 1);
  assert.equal(memory.capture(turn()).captured, false);
  assert.equal(memory.stats('writer').episodes, 1);
  const entry = memory.list('writer').entries[0];
  assert.equal(entry.trust, 'reported');
  assert.equal(entry.source.role, 'assistant');
  assert.equal(entry.source.evidence, '已刷新缓存');
  assert.equal(memory.list('writer').episodes[0].result, '已刷新缓存');
  assert.equal(new BotMemory(options).list('writer').entries[0].id, entry.id);
  assert.equal(memory.list('other').entries.length, 0);
  assert.equal(memory.capture(turn({ botId: 'other' })).imported, 1);
  assert.equal(memory.stats('other').episodes, 1);
  const external = memory.list('writer');
  external.entries[0].text = 'changed';
  assert.notEqual(memory.list('writer').entries[0].text, 'changed');
});

test('capture favors final answers, rejects unsupported evidence and never accepts self-verified trust', async t => {
  const { memory } = await setup(t);
  memory.capture(turn({ messages: [
    { role: 'assistant', phase: 'commentary', text: '正在检查\n' + block([proposal({ key: '错误的阶段' })]) },
    { role: 'assistant', phase: 'final_answer', text: '已刷新缓存\n' + block([
      proposal({ trust: 'verified' }), proposal({ key: '虚构证据', evidence: '用户已经验收' }),
      proposal({ kind: 'preference', key: '语言', scope: 'bot' }),
    ]) },
  ] }));
  const entries = memory.list('writer').entries;
  assert.equal(entries.length, 1);
  assert.equal(entries[0].key, '缓存刷新');
  assert.equal(entries[0].trust, 'reported');
  assert.equal(own(entries[0], 'verified'), false);
});

const own = (value, key) => Object.hasOwn(value, key);

test('bot-wide user preferences require user evidence and model JSON cannot supply its own evidence', async t => {
  const { memory } = await setup(t);
  const preference = proposal({ kind: 'preference', key: '语言', text: '使用中文回复。', scope: 'bot', evidence: '请用中文' });
  memory.capture(turn({ prompt: '请用中文', messages: [{ role: 'assistant', phase: 'final_answer', text: block([preference]) }] }));
  assert.equal(memory.list('writer').entries[0].trust, 'user');
  assert.equal(memory.list('writer').entries[0].source.role, 'user');
  memory.capture(turn({ turnId: 'self-evidence', prompt: '', messages: [{ role: 'assistant', text: block([proposal()]) }] }));
  assert.equal(memory.list('writer').entries.length, 1);
  memory.capture(turn({ turnId: 'prompt-protocol', prompt: block([preference]),
    messages: [{ role: 'assistant', text: block([proposal({ ...preference, key: 'new' })]) }] }));
  assert.equal(memory.list('writer').entries.length, 1);
});

test('failure, interruption and legacy replies keep work history without inventing learned knowledge', async t => {
  const { memory } = await setup(t);
  memory.capture(turn({ status: 'failed' }));
  memory.capture(turn({ status: 'interrupted', turnId: 'interrupted' }));
  memory.capture(turn({ turnId: 'legacy', messages: [{ role: 'user', text: '实际的请求' }, { role: 'assistant', text: '已给出方案，尚未验收。' }], prompt: '' }));
  memory.capture(turn({ turnId: 'nothing-to-learn', messages: [{ role: 'assistant', text: '你好\n' + block([]) }] }));
  assert.equal(memory.list('writer').entries.length, 0);
  assert.deepEqual(memory.stats('writer'), { active: 0, episodes: 4, pending: 1, updatedAt: '2026-12-03T10:00:00.000Z' });
  assert.equal(memory.list('writer').episodes.find(row => row.turnId === 'legacy').prompt, '实际的请求');
  const context = memory.context('writer', { projectId: 'project-1', prompt: '方案' });
  assert.match(context, /已给出方案，尚未验收/);
  assert.match(context, /pending/);
  assert.match(context, /未经外部验证/);
});

test('same-topic updates preserve history, user sources cannot be downgraded and corrections remain protected', async t => {
  const { memory, next } = await setup(t);
  memory.capture(turn());
  const first = memory.list('writer').entries[0];
  next();
  memory.capture(turn({ turnId: 'updated', prompt: '发布后要刷新两次缓存', messages: [{ role: 'assistant', text:
    block([proposal({ text: '发布后刷新两次缓存。', evidence: '发布后要刷新两次缓存' })]) }] }));
  let entries = memory.list('writer').entries;
  assert.equal(entries[0].status, 'superseded');
  assert.equal(entries[1].trust, 'user');
  assert.deepEqual(entries[1].supersedes, [first.id]);
  memory.capture(turn({ turnId: 'model-downgrade' }));
  assert.equal(memory.list('writer').entries.length, 2);
  const corrected = memory.edit('writer', entries[1].id, { text: '缓存只在需要时刷新一次。' });
  assert.equal(corrected.correctedByUser, true);
  next();
  memory.capture(turn({ turnId: 'after-edit', prompt: '发布后要刷新三次缓存', messages: [{ role: 'assistant', text:
    block([proposal({ text: '发布后刷新三次缓存。', evidence: '发布后要刷新三次缓存' })]) }] }));
  entries = memory.list('writer').entries;
  assert.equal(entries.length, 2);
  assert.equal(entries.find(row => row.status === 'active').text, '缓存只在需要时刷新一次。');
  assert.throws(() => memory.edit('other', corrected.id, { text: '别人的修改' }), { status: 404 });
});

test('deletions are tombstones and neither source replay nor a new automatic extraction resurrects them', async t => {
  const { memory, options } = await setup(t);
  memory.capture(turn());
  const id = memory.list('writer').entries[0].id;
  memory.remove('writer', id);
  assert.equal(memory.list('writer').entries.length, 0);
  assert.equal(memory.export('writer').entries[0].status, 'deleted');
  assert.equal(memory.capture(turn()).captured, false);
  assert.equal(memory.capture(turn({ turnId: 'later' })).imported, 0);
  assert.equal(new BotMemory(options).stats('writer').active, 0);
});

test('context isolates Bots and projects, shares one project across roots and strictly respects its character budget', async t => {
  const { memory } = await setup(t);
  memory.capture(turn());
  memory.capture(turn({ botId: 'other', turnId: 'other-bot', messages: [{ role: 'assistant', text: '另一个 Bot 的秘密\n' +
    block([proposal({ key: '秘密', text: '另一个 Bot 的秘密', evidence: '另一个 Bot 的秘密' })]) }] }));
  memory.capture(turn({ turnId: 'other-project', projectId: 'project-2', cwd: '/project/two', messages: [{ role: 'assistant', text: '其他项目细节\n' +
    block([proposal({ key: '隔离', text: '其他项目细节', evidence: '其他项目细节' })]) }] }));
  const context = memory.context('writer', { projectId: 'project-1', cwd: 'D:\\work\\another-root', prompt: '刷新缓存' });
  assert.match(context, /发布后刷新静态资源缓存/);
  assert.doesNotMatch(context, /其他项目细节|另一个 Bot 的秘密/);
  assert.match(context, /不代表当前可用或熟练/);
  assert.match(memory.context('writer', { cwd: 'd:/WORK/one/' }), /发布后刷新静态资源缓存/);
  assert.doesNotMatch(memory.context('writer', { projectId: 'different', cwd: 'D:\\work\\one' }), /发布后刷新静态资源缓存/);
  for (const size of [0, 20, 300, 600, 1000, 3000]) assert.ok(memory.context('writer', { projectId: 'project-1' }, size).length <= size);
  assert.match(memory.context('writer', { projectId: 'project-1', skills: ['current-skill'] }), /current-skill/);
});

test('export and import are versioned, idempotent, preserve tombstones and leave project memory unbound', async t => {
  const { memory } = await setup(t);
  memory.capture(turn());
  const bundle = memory.export('writer');
  assert.equal(bundle.format, 'pip-bot-memory');
  assert.equal(bundle.version, 1);
  assert.equal(own(bundle.entries[0], 'botId'), false);
  assert.deepEqual(memory.import('imported', bundle), { imported: 2, skipped: 0 });
  assert.deepEqual(memory.import('imported', bundle), { imported: 0, skipped: 2 });
  const entry = memory.list('imported').entries[0];
  assert.equal(entry.projectId, null);
  assert.equal(entry.cwd, '');
  assert.deepEqual(entry.originScope, { projectId: 'project-1', cwd: 'D:\\work\\one' });
  assert.doesNotMatch(memory.context('imported', { projectId: 'project-1', cwd: 'D:\\work\\one' }), /发布后刷新静态资源缓存/);
  memory.remove('writer', bundle.entries[0].id);
  const tombstones = memory.export('writer');
  assert.equal(memory.import('imported', tombstones).imported, 1);
  assert.equal(memory.list('imported').entries.length, 0);
  assert.equal(memory.import('imported', bundle).imported, 0);
});

test('re-import can map previously unbound project history without overwriting local user corrections', async t => {
  const { memory, next } = await setup(t);
  memory.capture(turn());
  const bundle = memory.export('writer');
  memory.import('copy', bundle);
  const id = bundle.entries[0].id;
  next();
  memory.edit('copy', id, { text: '这条记忆已经由用户修正。' });
  const mapping = { projectMap: { 'project-1': { projectId: 'new-project', cwd: '/new/root' } } };
  assert.deepEqual(memory.import('copy', bundle, mapping), { imported: 2, skipped: 0 });
  const entry = memory.list('copy').entries[0];
  assert.equal(entry.text, '这条记忆已经由用户修正。');
  assert.equal(entry.projectId, 'new-project');
  assert.equal(memory.list('copy').episodes[0].projectId, 'new-project');
  assert.match(memory.context('copy', { projectId: 'new-project' }), /这条记忆已经由用户修正/);
  assert.deepEqual(memory.import('copy', bundle, mapping), { imported: 0, skipped: 2 });
});

test('invalid bundles are rejected in full without changing memory or disk', async t => {
  const { memory, options } = await setup(t);
  memory.capture(turn());
  const before = await readFile(options.file, 'utf8');
  const bundle = memory.export('writer');
  const invalid = structuredClone(bundle);
  invalid.entries.push({ ...invalid.entries[0], id: 'bad-id', trust: 'verified' });
  assert.throws(() => memory.import('copy', invalid), { status: 400 });
  assert.equal(memory.stats('copy').episodes, 0);
  assert.equal(await readFile(options.file, 'utf8'), before);
  assert.throws(() => memory.import('copy', { ...bundle, version: 2 }), { status: 400 });
  assert.throws(() => memory.import('copy', bundle, { projectMap: { 'project-1': 'unsafe-target' } }), { status: 400 });
  assert.throws(() => memory.import('copy', { ...bundle, entries: [bundle.entries[0], bundle.entries[0]] }), { status: 400 });
});

test('list returns the latest 50 episodes but persisted history still prevents replaying earlier work', async t => {
  const { memory, next } = await setup(t);
  for (let i = 0; i < 55; i++) {
    memory.capture(turn({ turnId: 'turn-' + i, messages: [{ role: 'assistant', text: '无需长期记录\n' + block([]) }] }));
    next();
  }
  assert.equal(memory.list('writer').episodes.length, 50);
  assert.equal(memory.list('writer').episodes[0].turnId, 'turn-54');
  assert.equal(memory.stats('writer').episodes, 55);
  assert.equal(memory.capture(turn({ turnId: 'turn-0' })).captured, false);
});

test('late complete history upgrades a pending episode in place and remains idempotent', async t => {
  const { memory, next } = await setup(t);
  const early = memory.capture(turn({ messages: [] }));
  assert.equal(memory.stats('writer').pending, 1);
  next();
  const complete = memory.capture(turn());
  assert.equal(complete.imported, 1);
  assert.equal(complete.episode.id, early.episode.id);
  assert.equal(memory.stats('writer').episodes, 1);
  assert.equal(memory.stats('writer').pending, 0);
  assert.equal(memory.capture(turn()).captured, false);
  memory.remove('writer', memory.list('writer').entries[0].id);
  assert.equal(memory.capture(turn()).captured, false);
  assert.equal(memory.stats('writer').active, 0);
});

test('pending evidence can arrive later without repeated unchanged captures or partial text regressions', async t => {
  const { memory } = await setup(t);
  const preferred = proposal({ kind: 'preference', key: '语言', scope: 'bot', text: '使用中文。', evidence: '请用中文' });
  const partial = turn({ prompt: '', messages: [{ role: 'assistant', phase: 'final_answer', text: '很长的完整正文\n' + block([preferred]) }] });
  memory.capture(partial);
  assert.equal(memory.stats('writer').pending, 1);
  assert.equal(memory.capture(partial).captured, false);
  memory.capture(turn({ prompt: '', messages: [{ role: 'assistant', text: '短' }] }));
  assert.match(memory.list('writer').episodes[0].result, /很长的完整正文/);
  const complete = memory.capture({ ...partial, messages: [{ role: 'user', text: '请用中文' }, ...partial.messages] });
  assert.equal(complete.imported, 1);
  assert.equal(memory.list('writer').entries[0].trust, 'user');
  assert.equal(memory.stats('writer').episodes, 1);
});

test('source timestamps keep older backfill from overriding newer knowledge even when captured later', async t => {
  const { memory, next } = await setup(t);
  const newer = turn({ turnId: 'new', sourceAt: '2026-12-02T12:00:00.000Z', messages: [{ role: 'assistant', text: '新规则已确认\n' +
    block([proposal({ text: '使用新缓存流程。', evidence: '新规则已确认' })]) }] });
  memory.capture(newer);
  next();
  memory.capture(turn({ turnId: 'old', sourceAt: Date.parse('2026-12-01T12:00:00Z') / 1000 }));
  assert.equal(memory.list('writer').entries.filter(row => row.status === 'active').length, 1);
  assert.equal(memory.list('writer').entries[0].text, '使用新缓存流程。');
  assert.equal(memory.list('writer').episodes[0].turnId, 'new');
  assert.doesNotMatch(memory.context('writer', { projectId: 'project-1' }), /已刷新缓存/);
  memory.capture(turn({ turnId: 'timestamp-fallback', messages: [{ role: 'assistant', timestamp: '2026-12-02T13:00:00Z',
    text: '更新的规则\n' + block([proposal({ text: '使用最新缓存流程。', evidence: '更新的规则' })]) }] }));
  const active = memory.list('writer').entries.find(row => row.status === 'active');
  assert.equal(active.createdAt, '2026-12-02T13:00:00.000Z');
  assert.equal(active.text, '使用最新缓存流程。');
});

test('deleted, corrected and superseded sources stay in the UI history but are never reinjected verbatim', async t => {
  const { memory, next } = await setup(t);
  const seeded = (botId, word) => memory.capture(turn({ botId, messages: [{ role: 'assistant', text: word + '\n' +
    block([proposal({ text: word, evidence: word })]) }] }));
  seeded('deleted', '需要遗忘的旧内容');
  memory.remove('deleted', memory.list('deleted').entries[0].id);
  assert.match(memory.list('deleted').episodes[0].result, /需要遗忘的旧内容/);
  assert.doesNotMatch(memory.context('deleted', { projectId: 'project-1' }), /需要遗忘的旧内容/);
  seeded('edited', '手动纠正前的内容');
  memory.edit('edited', memory.list('edited').entries[0].id, { text: '手动纠正后的内容' });
  const edited = memory.context('edited', { projectId: 'project-1' });
  assert.match(edited, /手动纠正后的内容/);
  assert.doesNotMatch(edited, /手动纠正前的内容/);
  seeded('superseded', '已经过期的旧内容');
  next();
  memory.capture(turn({ botId: 'superseded', turnId: 'newer', messages: [{ role: 'assistant', text: '替代后的新内容\n' +
    block([proposal({ text: '替代后的新内容', evidence: '替代后的新内容' })]) }] }));
  const context = memory.context('superseded', { projectId: 'project-1' });
  assert.doesNotMatch(context, /已经过期的旧内容/);
  assert.match(context, /替代后的新内容/);
});

test('API validation returns HttpError and rejects malformed mappings and oversized bundles without truncation', async t => {
  const { memory, options } = await setup(t);
  memory.capture(turn());
  const bundle = memory.export('writer');
  for (const mapping of [null, [], 'bad']) {
    assert.throws(() => memory.import('copy', bundle, mapping), error => error instanceof HttpError && publicError(error).status === 400);
  }
  assert.throws(() => memory.remove('writer', 'missing'), error => error instanceof HttpError && publicError(error).status === 404);
  const before = await readFile(options.file, 'utf8');
  const large = structuredClone(bundle);
  large.episodes = Array.from({ length: 200 }, (_, i) => ({ ...bundle.episodes[0], id: 'large-' + i,
    threadId: 'large-' + i, result: '字'.repeat(24000) }));
  assert.throws(() => memory.import('copy', large), error => error instanceof HttpError && error.status === 413);
  assert.equal(await readFile(options.file, 'utf8'), before);
  const forged = structuredClone(bundle);
  forged.entries[0].verified = true;
  assert.throws(() => memory.import('copy', forged), { status: 400 });
});

test('deduplicated source episodes cannot restore deleted, corrected or superseded preferences', async t => {
  const { memory, next } = await setup(t);
  const preference = (botId, turnId, text = '始终使用旧配色') => turn({ botId, turnId, prompt: text,
    messages: [{ role: 'assistant', text: text + '\n' + block([proposal({ kind: 'preference', key: '配色偏好',
      scope: 'bot', text, evidence: text })]) }] });
  for (const botId of ['delete-duplicate', 'edit-duplicate', 'replace-duplicate']) {
    memory.capture(preference(botId, 'first'));
    next();
    memory.capture(preference(botId, 'duplicate'));
    assert.equal(memory.list(botId).entries.length, 1);
    assert.equal(memory.list(botId).episodes.find(row => row.turnId === 'duplicate').contextSuppressed, true);
  }
  memory.remove('delete-duplicate', memory.list('delete-duplicate').entries[0].id);
  memory.edit('edit-duplicate', memory.list('edit-duplicate').entries[0].id, { text: '使用新的手动配色' });
  next();
  memory.capture(preference('replace-duplicate', 'replacement', '用户明确选择新配色'));
  for (const botId of ['delete-duplicate', 'edit-duplicate', 'replace-duplicate']) {
    assert.doesNotMatch(memory.context(botId, { projectId: 'project-1' }), /始终使用旧配色/);
    assert.match(memory.list(botId).episodes.find(row => row.turnId === 'duplicate').result, /始终使用旧配色/);
  }
  assert.match(memory.context('edit-duplicate', { projectId: 'project-1' }), /使用新的手动配色/);
  assert.match(memory.context('replace-duplicate', { projectId: 'project-1' }), /用户明确选择新配色/);
});

test('imported tombstones retire same-topic copies with different IDs and suppress their old episodes', async t => {
  const { memory } = await setup(t);
  const preference = (botId, turnId) => turn({ botId, turnId, prompt: '已过时的全局偏好', messages: [{ role: 'assistant',
    text: '已过时的全局偏好\n' + block([proposal({ kind: 'preference', scope: 'bot', key: '全局偏好',
      text: '已过时的全局偏好', evidence: '已过时的全局偏好' })]) }] });
  memory.capture(preference('original', 'original-turn'));
  memory.capture(preference('target', 'independent-turn'));
  const originalId = memory.list('original').entries[0].id;
  assert.notEqual(memory.list('target').entries[0].id, originalId);
  memory.remove('original', originalId);
  memory.import('target', memory.export('original'));
  assert.equal(memory.stats('target').active, 0);
  assert.doesNotMatch(memory.context('target', { projectId: 'project-1' }), /已过时的全局偏好/);
  assert.ok(memory.export('target').entries.every(row => row.status === 'deleted'));
});

test('a previously unbound tombstone can be mapped later without affecting unrelated local projects', async t => {
  const { memory } = await setup(t);
  memory.capture(turn({ botId: 'source' }));
  memory.remove('source', memory.list('source').entries[0].id);
  const bundle = memory.export('source');
  memory.capture(turn({ botId: 'target', turnId: 'local-copy', projectId: 'local-project', cwd: '/local' }));
  memory.import('target', bundle);
  assert.equal(memory.stats('target').active, 1);
  assert.match(memory.context('target', { projectId: 'local-project' }), /发布后刷新静态资源缓存/);
  const report = memory.import('target', bundle, { projectMap: { 'project-1': { projectId: 'local-project', cwd: '/local' } } });
  assert.equal(report.imported, 2);
  assert.equal(memory.stats('target').active, 0);
  assert.doesNotMatch(memory.context('target', { projectId: 'local-project' }), /发布后刷新静态资源缓存/);
});

test('import rejects IDs that cannot be addressed by the memory edit and delete HTTP routes', async t => {
  const { memory } = await setup(t);
  memory.capture(turn());
  const bundle = memory.export('writer');
  for (const id of ['export', 'import', 'path/id', 'with space', '../escape', 'id?query', '记忆', 'x'.repeat(129)]) {
    const badEntry = structuredClone(bundle);
    badEntry.entries[0].id = id;
    assert.throws(() => memory.import('copy', badEntry), { status: 400 });
    const badReference = structuredClone(bundle);
    badReference.entries[0].supersedes = [id];
    assert.throws(() => memory.import('copy', badReference), { status: 400 });
    const badEpisode = structuredClone(bundle);
    badEpisode.episodes[0].id = id;
    assert.throws(() => memory.import('copy', badEpisode), { status: 400 });
  }
  assert.deepEqual(parseMemoryBlocks(block([proposal({ supersedes: ['invalid/id'] })])), []);
  assert.equal(memory.stats('copy').episodes, 0);
});
