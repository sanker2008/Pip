import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { runtimeDirectory } from '../lib/service-control.mjs';

const defaultDestination = process.env.PIP_RUNTIME_DIR || (process.platform === 'darwin'
  ? join(homedir(), 'Library', 'Application Support', 'Pip', 'runtime') : runtimeDirectory);
const absent = error => error.code === 'ENOENT';
const hash = data => createHash('sha256').update(data).digest('hex');
const asset = /^[a-f0-9]{64}\.(?:jpeg|png|webp|gif)$/;

async function info(file) {
  try { return await lstat(file); }
  catch (error) { if (!absent(error)) throw error; }
}

// The predecessor wrote complete files with atomic rename. Publish a private copy using an exclusive
// link, so a concurrent Pip write, a different installation, or a re-run cannot replace an identity.
async function install(target, content) {
  const compare = async () => {
    const existing = await info(target);
    if (!existing) return null;
    if (!existing.isFile()) return 'conflicts';
    if (existing.size !== content.length) return 'conflicts';
    return content.equals(await readFile(target)) ? 'unchanged' : 'conflicts';
  };
  const previous = await compare();
  if (previous) return previous;
  const temp = join(dirname(target), '.pip-import-' + randomUUID() + '.tmp');
  try {
    await writeFile(temp, content, { mode: 0o600, flag: 'wx' });
    await link(temp, target);
    return 'copied';
  } catch (error) {
    if (error.code === 'EEXIST') return (await compare()) ?? 'conflicts';
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

function parseObject(bytes, label) {
  let value;
  try { value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw Error(label + '不是有效的 JSON。'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error(label + '格式无效。');
  return value;
}

async function optionalObject(file) {
  if (!(await info(file))?.isFile()) return {};
  return parseObject(await readFile(file), basename(file));
}

export async function importLink({ from, to = defaultDestination, port = '8765' }) {
  if (!from || !/^\d+$/.test(String(port)) || Number(port) < 1024 || Number(port) > 65535) {
    throw Error('请指定旧安装目录和有效的本机服务端口。');
  }
  const source = await realpath(from);
  const nested = join(source, '.runtime');
  const runtime = (await info(nested))?.isDirectory() ? nested : source;
  const entries = await readdir(runtime, { withFileTypes: true });
  const destination = resolve(to);
  if (await realpath(destination).catch(error => { if (!absent(error)) throw error; }) === runtime) {
    throw Error('请选择与原安装不同的 Pip 数据目录。');
  }
  const report = { copied: 0, unchanged: 0, conflicts: 0, conflictKinds: [] };
  const inputs = [];
  const images = [];
  const deviceFile = new RegExp('^device-[a-f0-9]{16}-' + port + '\\.json$');
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const { name } = entry;
    if (name !== 'pairing-' + port + '.json' && name !== 'remote-' + port + '.json' && !deviceFile.test(name)) continue;
    const path = join(runtime, name);
    const bytes = await readFile(path);
    const state = parseObject(bytes, name);
    if (name.startsWith('pairing-') && (!/^\d{8}$/.test(state.pin) || !Array.isArray(state.sessions))) {
      throw Error('旧局域网配对记录无效。');
    }
    if (name.startsWith('device-') && (!Array.isArray(state.phones) ||
        (state.secret != null && !/^[a-f0-9]{64}$/.test(state.secret)) || (state.enabled && !state.secret))) {
      throw Error('旧远程设备记录无效。');
    }
    if (name.startsWith('remote-') && typeof state.configFile !== 'string') throw Error('旧 SSH 配置指针无效。');
    inputs.push({ name, bytes, kind: name.split('-')[0] });
  }
  const settings = await optionalObject(join(runtime, 'settings.json'));
  // Some distributed installations supplied the relay origin through distribution.json only.
  if (!settings.relayDisabled && !settings.relayOrigin) {
    const distribution = await optionalObject(join(dirname(runtime), 'distribution.json'));
    if (distribution.relayOrigin) settings.relayOrigin = distribution.relayOrigin;
  }
  if (Object.keys(settings).length) {
    inputs.push({ name: 'settings.json', kind: 'settings', bytes: Buffer.from(JSON.stringify(settings)) });
  }
  const sourceImages = join(runtime, 'images');
  if ((await info(sourceImages))?.isDirectory()) {
    for (const entry of await readdir(sourceImages, { withFileTypes: true })) {
      if (entry.isFile() && asset.test(entry.name)) images.push(entry.name);
    }
  }
  if (!inputs.length && !images.length) throw Error('所选目录内没有此端口可迁移的 Codex Link 数据。');

  await mkdir(destination, { recursive: true, mode: 0o700 });
  function record(status, kind) {
    report[status]++;
    if (status === 'conflicts' && !report.conflictKinds.includes(kind)) report.conflictKinds.push(kind);
  }
  for (const item of inputs) {
    record(await install(join(destination, item.name), item.bytes), item.kind);
  }
  if (images.length) {
    const directory = join(destination, 'images');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    if (!(await lstat(directory)).isDirectory()) throw Error('Pip 图片目录无效。');
    for (const name of images) {
      const bytes = await readFile(join(sourceImages, name));
      if (hash(bytes) !== name.split('.')[0]) throw Error('旧图片缓存校验失败。');
      record(await install(join(directory, name), bytes), 'images');
    }
  }
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: {
      from: { type: 'string' }, to: { type: 'string' }, port: { type: 'string' }, help: { type: 'boolean', short: 'h' },
    } });
    if (values.help) {
      console.log('node scripts/import-link.mjs --from <Codex Link 安装目录或 .runtime> [--to <Pip 数据目录>] [--port 8765]');
    } else {
      const report = await importLink(values);
      console.log('已复制 ' + report.copied + ' 项，相同 ' + report.unchanged + ' 项，目标冲突 ' + report.conflicts + ' 项。');
      if (report.conflicts) {
        console.error('Pip 保留了目标目录中已有的不同数据：' + report.conflictKinds.join('、') + '。请核对配对和连接设置。');
        process.exitCode = 2;
      }
    }
  } catch (error) {
    console.error('迁移未完成：' + error.message);
    process.exitCode = 1;
  }
}
