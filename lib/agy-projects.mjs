import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { HttpError } from './conversations.mjs';
import { writeState } from './service-control.mjs';

const maximumRoots = 20;
const pathKey = path => process.platform === 'win32' ? path.toLowerCase() : path;

function loadProjects(file) {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (data.version !== 1 || !Array.isArray(data.projects)) throw Error('Pip 的 Antigravity 项目记录格式无效。');
    return data.projects;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

async function normalizeRoots(roots) {
  if (!Array.isArray(roots) || roots.length === 0 || roots.length > maximumRoots) {
    throw new HttpError(400, '请输入 1 到 ' + maximumRoots + ' 个现有项目目录。');
  }
  const unique = new Map();
  for (const root of roots) {
    if (typeof root !== 'string' || root.length > 4096 || !isAbsolute(root.trim())) {
      throw new HttpError(400, '项目目录必须是运行 Pip 的电脑上的现有绝对路径。');
    }
    const directory = resolve(root.trim());
    if (!unique.has(pathKey(directory))) unique.set(pathKey(directory), directory);
  }
  await Promise.all([...unique.values()].map(async directory => {
    if (!(await stat(directory).catch(() => null))?.isDirectory()) {
      throw new HttpError(400, '项目目录在运行 Pip 的电脑上不存在或不可用。');
    }
  }));
  return [...unique.values()];
}

export class AgyProjects {
  #file;
  #projects;

  constructor(file) {
    this.#file = file;
    this.#projects = loadProjects(file);
  }

  list() {
    return structuredClone(this.#projects);
  }

  get(id) {
    const project = this.#projects.find(item => item.id === id);
    return project ? structuredClone(project) : null;
  }

  async create({ name, roots } = {}) {
    if (typeof name !== 'string' || !name.trim() || name.trim().length > 120) {
      throw new HttpError(400, '请输入不超过 120 个字符的项目名称。');
    }
    const directories = await normalizeRoots(roots);
    const title = name.trim();
    const existing = this.#projects.find(project => project.name === title && project.roots.length === directories.length &&
      project.roots.every((directory, i) => pathKey(directory) === pathKey(directories[i])));
    if (existing) return structuredClone(existing);

    const project = { id: 'agy-' + randomUUID(), name: title, roots: directories, root: directories[0] };
    const projects = [...this.#projects, project];
    writeState(this.#file, { version: 1, projects });
    this.#projects = projects;
    return structuredClone(project);
  }
}
