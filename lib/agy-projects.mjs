import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { HttpError } from './conversations.mjs';
import { writeState } from './service-control.mjs';
import { hostPathKey, parseWslPath, resolveInputDirectory } from './wsl.mjs';

const maximumRoots = 20;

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

async function normalizeRoots(roots, distros) {
  if (!Array.isArray(roots) || roots.length === 0 || roots.length > maximumRoots) {
    throw new HttpError(400, '请输入 1 到 ' + maximumRoots + ' 个现有项目目录。');
  }
  const unique = new Map();
  for (const root of roots) {
    if (typeof root !== 'string' || root.length > 4096 || !root.trim()) {
      throw new HttpError(400, '项目目录必须是运行 Pip 的电脑上的现有绝对路径。');
    }
    const directory = await resolveInputDirectory(root, distros);
    if (!directory) {
      if (!isAbsolute(root.trim()) && !/^[\w.-]{2,128}:\//.test(root.trim())) {
        throw new HttpError(400, '项目目录必须是运行 Pip 的电脑上的现有绝对路径。');
      }
      throw new HttpError(400, '项目目录在运行 Pip 的电脑上不存在或不可用。');
    }
    const key = hostPathKey(directory);
    if (!unique.has(key)) unique.set(key, directory);
  }
  const directories = [...unique.values()];
  const wslDistros = [...new Set(directories.map(dir => parseWslPath(dir)?.distro?.toLowerCase()).filter(Boolean))];
  if (wslDistros.length > 1) {
    throw new HttpError(400, '同一项目不能同时包含多个不同 WSL 发行版的目录。');
  }
  return directories;
}

export class AgyProjects {
  #file;
  #projects;
  #listDistros;

  constructor(file, { listDistros = async () => [] } = {}) {
    this.#file = file;
    this.#listDistros = listDistros;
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
    const distros = await this.#listDistros().catch(() => []);
    const directories = await normalizeRoots(roots, distros);
    const title = name.trim();
    const existing = this.#projects.find(project => project.name === title && project.roots.length === directories.length &&
      project.roots.every((directory, i) => hostPathKey(directory) === hostPathKey(directories[i])));
    if (existing) return structuredClone(existing);

    const project = { id: 'agy-' + randomUUID(), name: title, roots: directories, root: directories[0] };
    const projects = [...this.#projects, project];
    writeState(this.#file, { version: 1, projects });
    this.#projects = projects;
    return structuredClone(project);
  }
}
