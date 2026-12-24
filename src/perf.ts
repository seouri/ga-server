// Per-call performance log: .ga/perf.jsonl, one line per tool call or texted reply. Never arguments, results or record content.
import { AsyncLocalStorage } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaultConfigPath } from './config.ts';
import { writeAtomic } from './smart/store.ts';

// reqs: per store request pattern, [count, total ms] within the call.
type Line = { t: string; tool: string; app: string; ms: number; ok: boolean; bytes?: number; requests?: number; reqs?: Record<string, [number, number]>; llmMs?: number; toolMs?: number };
const DAY = 86_400_000;
// names: false when the agent chose the parameter names (fhir_search), so they could be its argument text.
type Calls = { n: number; reqs: Record<string, [number, number]>; names: boolean };
const calls = new AsyncLocalStorage<Calls>();
const pruned = new Map<string, number>();
// Path words kept in a pattern; anything else (an id, or a word an agent put in a type or id) is {id}. Types: loaded by timed().
let types = new Set<string>();
export const perfTypes = (t: readonly string[]): void => { types = new Set(t); };
const ROOTS = new Set(['storage', 'auth', 'oauth2', 'healthz']), PARTS = new Set(['_history', '_search']);
const file = () => join(dirname(defaultConfigPath()), 'perf.jsonl');

// A request's shape: method, resource type and parameter names. Ids, values and other path parts (file names) never.
function pattern(input: string | URL | Request, names: boolean, method = input instanceof Request ? input.method : 'GET'): string {
  const u = new URL(input instanceof Request ? input.url : String(input));
  // From the first resource type on: what comes before it (a FHIR base path, a hospital's) is never logged.
  const all = u.pathname.split('/').filter(Boolean), at = all.findIndex((x) => types.has(x)), seg = at >= 0 ? all.slice(at) : all[0] === 'fhir' && all[1] === 'R4' ? all.slice(2) : all;
  const path = seg.map((x, i) => (i === 0 ? types.has(x) || ROOTS.has(x) : PARTS.has(x)) ? x : '{id}').join('/') || '/';
  // A name an agent made up could be its argument text: only FHIR-shaped names (code, _count, code:text, subject.name) are kept.
  const q = !names ? '' : [...new Set([...u.searchParams.keys()].map((k) => (k.length <= 64 && /^[a-z_][a-z0-9_-]*([:.][A-Za-z0-9_-]+)*$/.test(k) ? k : '{param}')))].sort().join(',');
  return `${method.toUpperCase()} ${path}${q ? `?${q}` : ''}`;
}

// Times the requests made inside a timed() call by pattern (per call, so concurrent calls never mix). label '': GA's store,
// also counted in `requests`; 'hospital ': a hospital portal (smart/fetch.ts).
const tracked = (label: string): typeof fetch => async (input, init) => {
  const s = calls.getStore();
  if (!s) return fetch(input, init);
  if (!label) s.n++;
  const t0 = performance.now();
  try { return await fetch(input, init); } finally {
    try { // a log problem never fails the request (time to response headers)
      const r = (s.reqs[label + pattern(input, s.names, init?.method)] ??= [0, 0]);
      r[0]++;
      r[1] += Math.round(performance.now() - t0);
    } catch {}
  }
};
export const countingFetch = tracked(''), hospitalFetch = tracked('hospital ');

// Fire and forget: a log problem never fails or slows a call. shortcut: a prune racing an append can drop that one line.
const writing = new Set<Promise<void>>();
export function record(l: Omit<Line, 't'>): void {
  if (process.env.VITEST && process.env.GA_PERF_TEST !== '1') return; // tests never write the real .ga
  const f = file();
  const w = (async () => {
    await mkdir(dirname(f), { recursive: true, mode: 0o700 });
    await appendFile(f, `${JSON.stringify({ t: new Date().toISOString(), ...l, app: l.app.slice(0, 40) })}\n`, { mode: 0o600 });
    if (Date.now() - (pruned.get(f) ?? 0) < DAY) return;
    pruned.set(f, Date.now());
    const keep = readFileSync(f, 'utf8').split('\n').filter((x) => (parse(x)?.t ?? '') >= new Date(Date.now() - 30 * DAY).toISOString());
    writeAtomic(f, keep.map((x) => `${x}\n`).join(''), 0o600);
  })().catch(() => {});
  writing.add(w);
  void w.finally(() => writing.delete(w));
}
// For a process or thread about to exit: the log lines still being written.
export const flushPerf = async (): Promise<void> => { await Promise.all([...writing]); };

export async function timed<R extends { isError?: boolean; content?: { type: string; text?: string }[] }>(tool: string, app: string, run: () => Promise<R>): Promise<R> {
  const s: Calls = { n: 0, reqs: {}, names: tool !== 'fhir_search' }, t0 = performance.now();
  let ok = false, bytes = 0;
  // Loaded here, not at import: CLI commands load perf.ts too, and the list loads the store package (about 80 ms).
  if (!types.size) types = new Set((await import('./store-types.ts').catch(() => ({ GA_STORE_TYPES: [] }))).GA_STORE_TYPES);
  try {
    const r = await calls.run(s, run);
    ok = !r.isError;
    bytes = (r.content ?? []).reduce((n, c) => n + (c.text?.length ?? 0), 0);
    return r;
  } finally {
    record({ tool, app, ms: Math.round(performance.now() - t0), bytes, requests: s.n, reqs: s.reqs, ok });
  }
}

// A torn or bad line is skipped, never fatal.
const parse = (x: string): Line | undefined => { try { return x ? JSON.parse(x) : undefined; } catch { return undefined; } };
const q = (a: number[], p: number) => [...a].sort((x, y) => x - y)[Math.max(0, Math.ceil(p * a.length) - 1)];
// Left-align the first `left` columns, right-align the rest.
function table(rows: string[][], left = 1): string[] {
  if (rows.length < 2) return [];
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return rows.map((r) => r.map((c, i) => (i < left ? c.padEnd(w[i]) : c.padStart(w[i]))).join('  ').trimEnd());
}
const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;

export function perfSummary(days = 7, path = file()): string {
  const since = Date.now() - days * DAY;
  const lines: Line[] = existsSync(path) ? readFileSync(path, 'utf8').split('\n').map(parse).filter((l): l is Line => !!l && Date.parse(l.t) >= since) : [];
  if (!lines.length) return `no calls logged in the last ${days} days`;
  const by = new Map<string, Line[]>();
  for (const l of lines) by.set(l.tool, [...(by.get(l.tool) ?? []), l]);
  const rows = [['tool', 'calls', 'median ms', 'p95 ms', 'avg requests', 'error %']];
  for (const [tool, ls] of [...by].filter(([t]) => t !== 'text reply').sort()) {
    const ms = ls.map((l) => l.ms);
    rows.push([tool, String(ls.length), String(q(ms, 0.5)), String(q(ms, 0.95)), avg(ls.map((l) => l.requests ?? 0)).toFixed(1), (100 * ls.filter((l) => !l.ok).length / ls.length).toFixed(0)]);
  }
  const out = table(rows);
  // Where the time goes: each tool's 3 request patterns with the most total time, tools by their top one (a day's sync would
  // otherwise fill the list); time of parallel requests overlaps.
  // Per call counts only lines with reqs: lines logged before request patterns have none.
  const reqs = new Map<string, { tool: string; p: string; n: number; ms: number }>();
  for (const l of lines) for (const [p, [n, ms]] of Object.entries(l.reqs ?? {})) {
    const r = reqs.get(`${l.tool} ${p}`) ?? reqs.set(`${l.tool} ${p}`, { tool: l.tool, p, n: 0, ms: 0 }).get(`${l.tool} ${p}`)!;
    r.n += n;
    r.ms += ms;
  }
  const perTool = new Map<string, { tool: string; p: string; n: number; ms: number }[]>();
  for (const r of reqs.values()) perTool.set(r.tool, [...(perTool.get(r.tool) ?? []), r]);
  const top = [...perTool.values()].map((rs) => rs.sort((a, b) => b.ms - a.ms).slice(0, 3)).sort((a, b) => b[0].ms - a[0].ms).flat();
  if (top.length) out.push('', 'slowest requests (total time, parallel requests overlap):',
    ...table([['tool', 'request', 'per call', 'avg ms', 'total ms'], ...top.map((r) => [r.tool, r.p, (r.n / by.get(r.tool)!.filter((l) => l.reqs).length).toFixed(1), String(Math.round(r.ms / r.n)), String(r.ms)])], 2));
  const t = by.get('text reply');
  if (t) out.push(...(out.length ? [''] : []), `text replies: ${t.length}, median total ${q(t.map((l) => l.ms), 0.5)} ms, llm ${q(t.map((l) => l.llmMs ?? 0), 0.5)} ms, tools ${q(t.map((l) => l.toolMs ?? 0), 0.5)} ms`);
  return out.join('\n');
}

// `ga perf --share`: the summary as a GitHub issue the person reviews and submits; nothing is sent from here.
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const NEW_ISSUE = 'https://github.com/seouri/ga-server/issues/new?title=Performance+report';
const version = (pkg: string) => { try { return JSON.parse(readFileSync(join(ROOT, pkg, 'package.json'), 'utf8')).version as string; } catch { return '?'; } };
export function perfReport(days = 7, path = file()): { body: string; url?: string } {
  const summary = perfSummary(days, path);
  let ga = version('.');
  if (existsSync(join(ROOT, '.git'))) try { ga += ` (${execFileSync('git', ['-C', ROOT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()})`; } catch {}
  const body = [`GA ${ga}, gannet ${version('node_modules/gannet')}, node ${process.version}, ${process.platform}-${process.arch}; last ${days} day${days === 1 ? '' : 's'}.`,
    '', '```text', summary, '```', '', 'Tool names, request shapes and timings only: no arguments, ids, values, file names or record content.'].join('\n');
  if (summary.startsWith('no calls logged')) return { body };
  const url = `${NEW_ISSUE}&body=${encodeURIComponent(body)}`;
  return { body, url: url.length <= 8000 ? url : NEW_ISSUE }; // GitHub refuses longer links: paste the body instead
}
