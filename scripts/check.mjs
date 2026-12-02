// Check the shipped Node and browser entry points, including platform-specific launchers.
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

function sources(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    if (['obj', 'bin', 'node_modules'].includes(entry.name)) return [];
    if (entry.isDirectory()) return sources(path);
    return /\.m?js$/.test(entry.name) ? [path] : [];
  });
}
const files = ['server.mjs', ...['lib', 'web', 'relay', 'scripts', 'desktop', 'integrations', 'tests'].flatMap(sources)];
for (const path of files) {
  const result = spawnSync(process.execPath, ['--check', path], { stdio: 'inherit' });
  if (result.status !== 0) process.exit(result.status ?? 1);
}
console.log('Checked ' + files.length + ' source files.');
