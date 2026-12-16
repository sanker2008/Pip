import { readFile } from 'node:fs/promises';
import { avatarPaths } from '../web/avatar-catalog.js';

export async function readPreset(path) {
  if (!avatarPaths.includes(path)) return null;
  const bytes = await readFile(new URL('../web/' + path, import.meta.url));
  return 'data:image/png;base64,' + bytes.toString('base64');
}
