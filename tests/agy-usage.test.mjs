import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAgyUsage } from '../lib/agy-usage.mjs';

test('account quota keeps a disabled five-hour window at 100% alongside an exhausted weekly window', () => {
  const output = JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: [
    { name: 'Claude and GPT models', buckets: [
      { window: 'weekly', remaining_fraction: 0, reset_time: '2026-12-07T07:36:11Z' },
      { window: '5h', disabled: true, remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' },
    ] },
    { name: 'Gemini Models', buckets: [{ window: '5h', remaining_fraction: 0.44887 }, { window: 'weekly' }] },
  ] } } });
  const [claude, gemini] = parseAgyUsage(output);
  assert.deepEqual(claude.buckets, [
    { window: 'weekly', percent: 0, exhausted: true, disabled: false, resetAt: '2026-12-07T07:36:11Z' },
    { window: '5h', percent: 100, exhausted: false, disabled: true, resetAt: null },
  ]);
  assert.deepEqual(gemini.buckets.map(bucket => bucket.percent), [45, null]);
  assert.throws(() => parseAgyUsage('{"status":"ERROR"}'), { status: 502 });
});
