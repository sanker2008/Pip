// Track ordinary Markdown fences as well, so examples inside code remain visible.
export function blocks(text) {
  if (typeof text !== 'string') return [];
  const result = [];
  let fence = null;
  const lines = [...text.matchAll(/[^\n]*(?:\n|$)/g)].filter(match => match[0]);
  for (const line of lines) {
    const content = line[0].replace(/\r?\n$/, '');
    const match = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    if (!match) continue;
    if (fence) {
      if (match[1][0] === fence.char && match[1].length >= fence.length && !match[2].trim()) {
        if (fence.memory) result.push({ start: fence.start, end: line.index + line[0].length,
          body: text.slice(fence.body, line.index), complete: true });
        fence = null;
      }
      continue;
    }
    if (match[1][0] === '`' && match[2].includes('`')) continue;
    fence = { char: match[1][0], length: match[1].length, start: line.index,
      body: line.index + line[0].length, memory: match[1][0] === '`' && match[2].trim() === 'pip_memory' };
  }
  if (fence?.memory) result.push({ start: fence.start, end: text.length, body: text.slice(fence.body), complete: false });
  return result;
}

export function stripMemoryBlocks(text) {
  if (typeof text !== 'string') return '';
  const hidden = blocks(text);
  if (!hidden.length) return text;
  let end = 0;
  let result = '';
  for (const block of hidden) {
    result += text.slice(end, block.start);
    end = block.end;
  }
  return (result + text.slice(end)).trimEnd();
}
