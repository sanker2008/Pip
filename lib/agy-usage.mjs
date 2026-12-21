import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { agyExecutable } from './agy-acp.mjs';
import { HttpError } from './conversations.mjs';
import { execWsl, shellQuote } from './wsl.mjs';

const exec = promisify(execFile);
const unavailable = () => new HttpError(502, '未读到额度，请在电脑上用 agy usage --json 检查 Antigravity CLI。');

export function parseAgyUsage(output) {
  let report;
  try { report = JSON.parse(output); } catch { throw unavailable(); }
  const groups = report?.command?.data?.groups;
  if (report?.status !== 'SUCCESS' || report.command?.name !== 'usage' || !Array.isArray(groups)) throw unavailable();
  return groups.flatMap(group => {
    if (typeof group?.name !== 'string' || !Array.isArray(group.buckets)) return [];
    const buckets = group.buckets.filter(bucket => typeof bucket?.window === 'string' && bucket.window.trim()).map(bucket => {
      const fraction = bucket.remaining_fraction;
      const resetTime = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
      return {
        window: bucket.window.trim(),
        percent: Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? Math.round(fraction * 100) : null,
        exhausted: fraction === 0,
        disabled: bucket.disabled === true,
        resetAt: resetTime > 0 ? bucket.reset_time : null,
      };
    });
    return buckets.length ? [{ name: group.name, buckets }] : [];
  });
}

// Desktop and paired phones can request the same account snapshot concurrently.
export function createAgyUsageReader(workspace, { listDistros = async () => [] } = {}) {
  let last;
  let pending;
  async function read() {
    let stdout;
    let hostError;
    try {
      ({ stdout } = await exec(agyExecutable(), ['usage', '--json'], {
        cwd: workspace, windowsHide: true, timeout: 30_000, maxBuffer: 512 * 1024,
      }));
    } catch (error) {
      hostError = error;
    }
    if (stdout === undefined) {
      const distros = await listDistros().catch(() => []);
      for (const distro of distros) {
        try {
          ({ stdout } = await execWsl(distro, shellQuote(process.env.PIP_WSL_AGY_EXECUTABLE || 'agy') + ' usage --json', {
            timeout: 30_000, maxBuffer: 512 * 1024,
          }));
          break;
        } catch { /* Try next distro or surface host error. */ }
      }
    }
    if (stdout === undefined) {
      if (hostError?.code === 'ENOENT') throw new HttpError(503, '请在运行 Pip 的电脑上安装 Antigravity CLI。');
      if (hostError?.killed) throw new HttpError(504, '查询 Antigravity 额度超时，请稍后刷新。');
      throw unavailable();
    }
    last = { groups: parseAgyUsage(stdout), updatedAt: Date.now() };
    return last;
  }
  return () => {
    if (last && Date.now() - last.updatedAt < 15_000) return last;
    return pending ??= read().finally(() => { pending = undefined; });
  };
}
