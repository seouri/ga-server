// The benchmark's gate (scripts/perf-bench.ts): outputs compared without run-specific ids, times and ports; a call that makes
// more store requests than tests/perf-budget.json allows fails here, and one that makes fewer asks for the budget to be lowered.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { bench, compare, normalize, type Result } from '../scripts/perf-bench.ts';

test('normalize: store ids numbered by first appearance, this run\'s times <now>, the store port <store>, temp folder names; older dates kept', () => {
  const start = new Date().toISOString();
  const t = `{"a":"0d3f2c1e-1111-4222-8333-944455556666","b":"0d3f2c1e-1111-4222-8333-944455556666","c":"aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",` +
    `"at":"${start}","old":"2024-01-02T03:04:05Z","url":"http://127.0.0.1:50409/fhir/R4/Observation/x","source":"/tmp/ga-bench-DYgyuB/generated.json"}`;
  expect(normalize(t, start)).toBe('{"a":"<id1>","b":"<id1>","c":"<id2>","at":"<now>","old":"2024-01-02T03:04:05Z","url":"http://<store>/fhir/R4/Observation/x","source":"/tmp/ga-bench/generated.json"}');
});

const r = (name: string, requests: number, hash: string): Result => ({ name, ms: 1, requests, reqs: {}, hash, output: '' });
test('compare: refuses a changed output, more requests or a dropped call; fewer requests and a new call pass', () => {
  const base = [r('a', 5, 'h1'), r('b', 5, 'h2')];
  expect(compare(base, [r('a', 5, 'h1')]).ok).toBe(false);
  expect(compare(base, [r('a', 4, 'h1'), r('b', 5, 'h2'), r('c', 9, 'h3')]).ok).toBe(true);
  expect(compare(base, [r('a', 6, 'h1'), r('b', 5, 'h2')]).ok).toBe(false);
  const changed = compare(base, [r('a', 5, 'h1'), r('b', 5, 'hX')]);
  expect(changed.ok).toBe(false);
  expect(changed.table).toContain('CHANGED');
});

test('each read tool stays within its store-request budget (tests/perf-budget.json)', async () => {
  const budget: Record<string, number> = JSON.parse(readFileSync(new URL('./perf-budget.json', import.meta.url), 'utf8'));
  const got = Object.fromEntries((await bench({ runs: 1 })).map((x) => [x.name, x.requests]));
  const over = Object.keys(got).filter((k) => got[k] > (budget[k] ?? 0)).map((k) => `${k}: ${got[k]} requests, budget ${budget[k] ?? 'none'}`);
  const under = Object.keys(got).filter((k) => got[k] < budget[k]).map((k) => `${k}: ${got[k]} (budget ${budget[k]})`);
  expect(over, 'more store requests than the budget: make the call cheaper, or raise its budget in tests/perf-budget.json with the reason in the commit').toEqual([]);
  expect(under, 'fewer store requests than the budget: lower it in tests/perf-budget.json').toEqual([]);
}, 120_000);
