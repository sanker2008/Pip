import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import MarkdownIt from 'markdown-it';
import { messageMarkdown } from '../web/message-markdown.mjs';

const parser = messageMarkdown(MarkdownIt);
const extensions = new Set('md txt pdf docx xlsx csv pptx json srt vtt png jpg jpeg gif webp svg mp3 wav m4a mp4 mov webm'.split(' '));

function destinations(markdown) {
  const links = new Set();
  for (const block of parser.parse(markdown, {})) {
    for (const token of block.children ?? []) {
      const value = token.type === 'image' ? token.attrGet('src') : token.type === 'link_open' ? token.attrGet('href') : null;
      if (value && links.size < 128) links.add(value);
    }
  }
  return links;
}

function contains(root, path) {
  const part = relative(root, path);
  return part && part !== '..' && !part.startsWith('..' + sep) && !isAbsolute(part);
}

const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

async function fileIdentity(path) {
  if (process.platform !== 'win32') return stat(path);
  // On Windows path stat can report dev=0 while fstat returns the volume number.
  const handle = await open(path, readFlags);
  try { return await handle.stat(); }
  finally { await handle.close(); }
}

// Paths come only from the recorded assistant result. The browser gets opaque ids.
export async function deliverables(markdown, cwd, roots) {
  if (!markdown || !cwd) return [];
  const allowed = (await Promise.all(roots.filter(Boolean).map(root => realpath(root).catch(() => null)))).filter(Boolean);
  const files = new Map();
  for (const href of destinations(markdown)) {
    try {
      let path = decodeURIComponent(href);
      if (path.startsWith('file:')) path = fileURLToPath(path);
      if (!isAbsolute(path) && /^[a-z][\w+.-]*:/i.test(path)) continue;
      if (process.platform === 'win32') path = path.replace(/^\/([a-z]:\/)/i, '$1');
      const full = await realpath(resolve(cwd, path));
      if (!allowed.some(root => contains(root, full)) || !extensions.has(extname(full).slice(1).toLowerCase())) continue;
      const info = await fileIdentity(full);
      if (!info.isFile()) continue;
      const id = createHash('sha256').update(JSON.stringify([full,info.dev,info.ino,info.size,info.mtimeMs])).digest('hex');
      files.set(id, { id, name: basename(full), size: info.size, full, info });
    } catch { /* A previous version or moved asset may no longer exist. */ }
  }
  return [...files.values()];
}

export async function openDeliverable(file) {
  const handle = await open(file.full, readFlags);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.dev !== file.info.dev || info.ino !== file.info.ino ||
        info.size !== file.size || info.mtimeMs !== file.info.mtimeMs) throw Error('File changed');
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}
