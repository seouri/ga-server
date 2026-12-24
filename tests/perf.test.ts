import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { MedplumClient } from '@medplum/core';
import { buildMcpServer } from '../src/mcp.ts';
import { countingFetch, flushPerf, perfReport, perfSummary, record, timed } from '../src/perf.ts';

let dir: string, f: string;
const old = process.env.GA_CONFIG;
beforeEach(() => { process.env.GA_PERF_TEST = '1'; dir = mkdtempSync(join(tmpdir(), 'perf-')); f = join(dir, 'perf.jsonl'); process.env.GA_CONFIG = join(dir, 'config.json'); });
afterEach(() => { delete process.env.GA_PERF_TEST; process.env.GA_CONFIG = old; vi.unstubAllGlobals(); });
const settle = () => new Promise((r) => setTimeout(r, 100));
const lines = () => readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function call(args: Record<string, unknown>) {
  const client = { search: async () => ({ resourceType: 'Bundle', entry: [] }), searchResources: async () => [] } as unknown as MedplumClient;
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([buildMcpServer({ client, cfg: {} as never, patientId: 'p' }).connect(a), c.connect(b)]);
  return c.callTool({ name: 'fhir_search', arguments: args });
}

test('a tool call logs one line without arguments; file is 0600', async () => {
  await call({ resourceType: 'Observation', code: 'DISTINCTIVE-ARG-9' });
  await settle();
  const [l] = lines();
  expect(lines()).toHaveLength(1);
  expect(l).toMatchObject({ tool: 'fhir_search', app: 't', ok: true, requests: 0 });
  expect(l.ms).toBeGreaterThanOrEqual(0);
  expect(l.bytes).toBeGreaterThan(0);
  expect(readFileSync(f, 'utf8')).not.toContain('DISTINCTIVE-ARG-9');
  expect(statSync(f).mode & 0o777).toBe(0o600);
});

test('concurrent calls keep separate request counts', async () => {
  vi.stubGlobal('fetch', async () => new Response('{}'));
  const run = (n: number) => timed('x', 'a', async () => {
    for (let i = 0; i < n; i++) { await countingFetch('http://x'); await new Promise((r) => setTimeout(r, 1)); }
    return { content: [] };
  });
  await Promise.all([run(2), run(5)]);
  await settle();
  expect(lines().map((l) => l.requests).sort()).toEqual([2, 5]);
});

test('retention drops a 31-day-old line', async () => {
  const old = JSON.stringify({ t: new Date(Date.now() - 31 * 86_400_000).toISOString(), tool: 'old', app: 'a', ms: 1, ok: true });
  writeFileSync(f, `${old}\n`);
  record({ tool: 'new', app: 'a', ms: 1, ok: true });
  await settle();
  expect(lines().map((l) => l.tool)).toEqual(['new']);
});

test('ga perf math: median, p95, requests, errors, text replies', () => {
  const t = new Date().toISOString();
  const rows = [10, 20, 30, 40, 100].map((ms, i) => ({ t, tool: 'lab_results', app: 'a', ms, requests: i, ok: i !== 4 }));
  rows.push({ t: '2020-01-01T00:00:00Z', tool: 'lab_results', app: 'a', ms: 9999, requests: 0, ok: true });
  rows.push({ t, tool: 'text reply', app: 'iMessage', ms: 500, llmMs: 400, toolMs: 80, ok: true } as never);
  writeFileSync(f, [...rows.map((r) => JSON.stringify(r)), '{"t": torn'].join('\n')); // a torn last line is skipped
  const out = perfSummary(7, f);
  expect(out).toMatch(/lab_results\s+5\s+30\s+100\s+2\.0\s+20/);
  expect(out).toContain('text replies: 1, median total 500 ms, llm 400 ms, tools 80 ms');
});

test('an unwritable log dir does not fail the call', async () => {
  writeFileSync(join(dir, 'blocker'), '');
  process.env.GA_CONFIG = join(dir, 'blocker', 'config.json'); // parent is a file
  const r = (await call({ resourceType: 'Observation' })) as { isError?: boolean };
  await settle();
  expect(r.isError).toBeFalsy();
});

test('under vitest without the opt-in nothing is written', async () => {
  delete process.env.GA_PERF_TEST;
  record({ tool: 'x', app: 'a', ms: 1, ok: true });
  await settle();
  expect(() => readFileSync(f)).toThrow();
});

test('each call logs its store requests by pattern: type and parameter names, never ids or values', async () => {
  vi.stubGlobal('fetch', async () => new Response('{}'));
  const base = 'http://127.0.0.1:8120/fhir/R4/';
  await timed('health_summary', 'a', async () => {
    await countingFetch(`${base}Observation?code=SECRET-VAL&_count=5&patient=Patient/abc&DISTINCTIVE-ARG-9=x&code:text=y`);
    await countingFetch(`${base}Observation?patient=Patient/abc&code=OTHER`);
    await countingFetch(new URL(`${base}Patient/SECRET-ID`));
    await countingFetch(base, { method: 'post', body: '{}' });
    await countingFetch('http://127.0.0.1:8120/storage/SECRET-ID/Report-2024.pdf');
    return { content: [] };
  });
  await settle();
  const [l] = lines();
  expect(Object.fromEntries(Object.entries(l.reqs).map(([k, v]) => [k, (v as number[])[0]]))).toEqual({
    'GET Observation?_count,code,code:text,patient,{param}': 1, 'GET Observation?code,patient': 1, 'GET Patient/{id}': 1, 'POST /': 1, 'GET storage/{id}/{id}': 1,
  });
  expect(readFileSync(f, 'utf8')).not.toMatch(/SECRET|abc|OTHER|Report|DISTINCTIVE/);
});

test('ga perf lists the store requests that took the most time', () => {
  const t = new Date().toISOString();
  const rows = [
    { t, tool: 'health_summary', app: 'a', ms: 300, requests: 4, ok: true, reqs: { 'GET Observation?code': [3, 240], 'GET Patient/{id}': [1, 5] } },
    { t, tool: 'health_summary', app: 'a', ms: 200, requests: 4, ok: true, reqs: { 'GET Observation?code': [3, 150], 'GET Patient/{id}': [1, 5] } },
    { t, tool: 'whats_new', app: 'a', ms: 90, requests: 1, ok: true, reqs: { 'GET Basic?code': [1, 80] } },
    { t, tool: 'health_summary', app: 'a', ms: 100, requests: 9, ok: true }, // logged before request patterns: not counted per call
  ];
  writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n'));
  const out = perfSummary(7, f).split('\n');
  const i = out.findIndex((x) => x.startsWith('slowest requests'));
  expect(i).toBeGreaterThan(0);
  expect(out[i + 2]).toMatch(/^health_summary\s+GET Observation\?code\s+3\.0\s+65\s+390$/);
  expect(out[i + 3]).toMatch(/^health_summary\s+GET Patient\/\{id\}\s+1\.0\s+5\s+10$/);
  expect(out[i + 4]).toMatch(/^whats_new\s+GET Basic\?code\s+1\.0\s+80\s+80$/);
});

test('a request the log cannot read still returns its response', async () => {
  vi.stubGlobal('fetch', async () => new Response('ok'));
  const r = await timed('x', 'a', async () => ({ content: [{ type: 'text', text: await (await countingFetch('not a url')).text() }] }));
  expect(r.content[0].text).toBe('ok');
});

test('fhir_search logs the resource type only: its parameter names come from the agent', async () => {
  vi.stubGlobal('fetch', async () => new Response('{}'));
  const search = async (t: string, q: URLSearchParams) => { await countingFetch(`http://127.0.0.1:8120/fhir/R4/${t}?${q}`); return { resourceType: 'Bundle', entry: [] }; };
  const client = { search, searchResources: async () => [] } as unknown as MedplumClient;
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([buildMcpServer({ client, cfg: {} as never, patientId: 'p' }).connect(a), c.connect(b)]);
  await c.callTool({ name: 'fhir_search', arguments: { resourceType: 'MedicationStatement', params: { metformin: '' } } });
  await settle();
  expect(Object.keys(lines()[0].reqs)).toEqual(['GET MedicationStatement']);
  expect(readFileSync(f, 'utf8')).not.toContain('metformin');
});

test('a path word that is not a stored resource type or a known path part is not logged', async () => {
  vi.stubGlobal('fetch', async () => new Response('{}'));
  const base = 'http://127.0.0.1:8120/fhir/R4/';
  await timed('x', 'a', async () => {
    for (const p of ['Metformin', 'HivPositive/abc', 'DocumentReference/_metformin', 'Observation/_search', 'Observation/abc/_history/2', 'auth/login'])
      await countingFetch(base + p.replace(/^auth/, '../../auth'));
    return { content: [] };
  });
  await settle();
  expect(Object.keys(lines()[0].reqs).sort()).toEqual(['GET Observation/_search', 'GET Observation/{id}/_history/{id}', 'GET auth/{id}', 'GET {id}', 'GET {id}/{id}', 'GET DocumentReference/{id}'].sort());
  expect(readFileSync(f, 'utf8')).not.toMatch(/etformin|Hiv/);
});

test('a hospital request is logged as such from its resource type on, not counted as a store request; host and base path never', async () => {
  vi.stubGlobal('fetch', async () => new Response('{}'));
  const { hospitalFetch } = await import('../src/perf.ts');
  await timed('sync', 'a', async () => {
    await hospitalFetch('https://fhir.SECRET-HOST.org/api/FHIR/R4/Observation?patient=SECRET-P&category=laboratory&_count=100');
    await hospitalFetch('https://fhir.SECRET-HOST.org/api/FHIR/R4/Binary/SECRET-B');
    return { content: [] };
  });
  await flushPerf();
  const [l] = lines();
  expect(l.requests).toBe(0);
  expect(Object.keys(l.reqs).sort()).toEqual(['hospital GET Binary/{id}', 'hospital GET Observation?_count,category,patient']);
  expect(readFileSync(f, 'utf8')).not.toMatch(/SECRET|api|FHIR/);
});

test('an import logs one line named by its kind, failed when it throws; flushPerf waits for the write', async () => {
  const { importAny } = await import('../src/import.ts');
  await expect(importAny({} as MedplumClient, { patientId: 'p' } as never, join(dir, 'SECRET-NAME.json'))).rejects.toThrow(/fhir-base/);
  await flushPerf();
  expect(lines()).toEqual([expect.objectContaining({ tool: 'import fhir-export', ok: false })]);
  expect(readFileSync(f, 'utf8')).not.toContain('SECRET');
});

test('ga perf ranks request patterns within each tool, so a long sync does not crowd out the tools', () => {
  const t = new Date().toISOString();
  const reqs = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`hospital GET T${i}?patient`, [10, 10_000]]));
  const rows = [{ t, tool: 'sync', app: 'ga', ms: 60_000, requests: 0, ok: true, reqs }, { t, tool: 'health_summary', app: 'a', ms: 200, requests: 1, ok: true, reqs: { 'GET Observation?code': [1, 50] } }];
  writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n'));
  const out = perfSummary(7, f);
  expect(out).toMatch(/health_summary\s+GET Observation\?code/);
  expect(out.match(/^sync +hospital/gm)).toHaveLength(3);
});

test('perfTypes sets the resource types without loading the store package (an import worker gets them from the gateway)', async () => {
  vi.stubGlobal('fetch', async () => new Response('{}'));
  const { perfTypes } = await import('../src/perf.ts');
  perfTypes(['Zzz']);
  await timed('x', 'a', async () => { await countingFetch('http://127.0.0.1:8120/fhir/R4/Zzz/1'); return { content: [] }; });
  await flushPerf();
  expect(Object.keys(lines()[0].reqs)).toEqual(['GET Zzz/{id}']);
  perfTypes([]); // the next timed() loads the real list again
});

test('perfReport: the summary, GA and environment versions, and a link that opens it as a GitHub issue; never the app name', () => {
  const now = new Date().toISOString();
  writeFileSync(f, `${JSON.stringify({ t: now, tool: 'lab_results', app: 'SECRET-APP-NAME', ms: 120, ok: true, requests: 2, reqs: { 'GET Observation?code,patient': [2, 90] } })}\n`);
  const r = perfReport(7, f);
  expect(r.body).toContain(perfSummary(7, f));
  expect(r.body).toMatch(/node v\d+/);
  expect(r.body).toContain('gannet ');
  expect(r.body).not.toContain('SECRET-APP-NAME');
  const u = new URL(r.url!);
  expect(u.origin + u.pathname).toBe('https://github.com/seouri/ga-server/issues/new');
  expect(u.searchParams.get('body')).toBe(r.body);
  expect(u.searchParams.get('title')).toBe('Performance report');
});

test('perfReport: a report too long for a link gives the plain new-issue link; an empty log gives none', () => {
  const now = new Date().toISOString();
  writeFileSync(f, Array.from({ length: 400 }, (_, i) => JSON.stringify({ t: now, tool: `import tool${i}`, app: 'ga', ms: i, ok: true, requests: 1, reqs: { [`GET Observation?p${i}`]: [1, i] } })).join('\n'));
  const r = perfReport(7, f);
  expect(r.url).toBe('https://github.com/seouri/ga-server/issues/new?title=Performance+report');
  writeFileSync(f, '');
  expect(perfReport(7, f).url).toBeUndefined();
});

test('ga perf takes --days and --share in either order and refuses anything else', () => {
  writeFileSync(f, `${JSON.stringify({ t: new Date().toISOString(), tool: 'vitals', app: 'ga', ms: 5, ok: true, requests: 1 })}\n`);
  const run = (...a: string[]) => spawnSync('node', ['src/cli.ts', 'perf', ...a], { env: { ...process.env, GA_CONFIG: join(dir, 'config.json') }, encoding: 'utf8' });
  for (const a of [['--share', '--days', '1'], ['--days', '1', '--share']]) {
    const r = run(...a);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('last 1 day.');
    expect(r.stdout).toContain('https://github.com/seouri/ga-server/issues/new?title=Performance+report&body=');
  }
  expect(run('--days', '2').stdout).toMatch(/^tool +calls/);
  for (const a of [['--days', '0'], ['--days'], ['--share', 'x'], ['--days 5'], ['--days', '5 --share'], ['--days', '1', '--days', '30'], ['--share', '--share']]) expect(run(...a).status).not.toBe(0);
});
