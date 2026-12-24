// GA's read tools on a synthetic record: time, store requests and an output fingerprint per tool call (used by /ga-perf and
// the request-count budget in tests/perf-bench.test.ts). Never reads the person's record: a throwaway store, the repo's
// synthetic fixtures and generated labs and vitals, and nothing leaves this machine (any request off 127.0.0.1 is refused).
//   node scripts/perf-bench.ts [--scale N] [--runs K] [--out file.json] [--compare base.json]
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MedplumClient } from '@medplum/core';
import { tempStore } from '../tests/temp-store.ts';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
export type Case = { name: string; tool: string; args: Record<string, unknown> };
export type Result = { name: string; ms: number; requests: number; reqs: Record<string, number>; hash: string; output: string };

// Fixed arguments, so two runs (before and after a change) ask the same questions.
export const CASES: Case[] = [
  ['health_summary', {}], ['lab_results', { name: 'ldl' }], ['lab_results', { summary: true }], ['lab_results', { name: ['a1c', 'glucose'], since: '2020-01-01' }],
  ['current_medications', {}], ['current_problems', {}], ['allergies', {}], ['vitals', { name: 'weight' }], ['vitals', { name: 'bmi' }],
  ['vitals', { daily: true }], ['notes_search', { text: 'note' }], ['fhir_search', { resourceType: 'Observation', params: { code: 'http://loinc.org|2345-7' } }],
  ['whats_new', {}], ['health_maintenance', { asOf: '2026-07-01' }], ['vaccine_gaps', { asOf: '2026-07-01' }], ['concepts_to_review', {}],
].map(([tool, args]) => ({ tool: tool as string, args: args as Record<string, unknown>, name: `${tool} ${JSON.stringify(args)}` }));

// Deterministic generated labs (quarterly panels) and vitals (monthly) over `years`, as a hospital FHIR export.
const LABS: [string, string, string, number, number][] = [
  ['13457-7', 'LDL cholesterol', 'mg/dL', 90, 40], ['2085-9', 'HDL cholesterol', 'mg/dL', 50, 15], ['2571-8', 'Triglycerides', 'mg/dL', 120, 60],
  ['2093-3', 'Cholesterol', 'mg/dL', 180, 40], ['4548-4', 'Hemoglobin A1c', '%', 5.6, 0.8], ['2345-7', 'Glucose', 'mg/dL', 95, 20],
  ['1742-6', 'ALT', 'U/L', 25, 15], ['1920-8', 'AST', 'U/L', 24, 10], ['777-3', 'Platelets', '10*3/uL', 250, 60], ['2160-0', 'Creatinine', 'mg/dL', 0.9, 0.2],
  ['3016-3', 'TSH', 'm[IU]/L', 2, 1],
];
function generated(years: number): object {
  let seed = 42;
  const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31);
  const obs: object[] = [];
  const cat = (code: string) => [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code }] }];
  const q = (v: number, unit: string) => ({ value: Math.round(v * 10) / 10, unit, system: 'http://unitsofmeasure.org', code: unit });
  const meta = { lastUpdated: '2026-07-01T00:00:00Z' };
  for (let m = 0; m < years * 12; m++) {
    const d = new Date(Date.UTC(2026, 5 - m, 15, 14)).toISOString();
    obs.push({ resourceType: 'Observation', id: `w${m}`, meta, status: 'final', category: cat('vital-signs'), subject: { reference: 'Patient/p1' }, effectiveDateTime: d,
      code: { coding: [{ system: 'http://loinc.org', code: '29463-7', display: 'Body weight' }] }, valueQuantity: q(70 + 8 * rnd(), 'kg') });
    obs.push({ resourceType: 'Observation', id: `h${m}`, meta, status: 'final', category: cat('vital-signs'), subject: { reference: 'Patient/p1' }, effectiveDateTime: d,
      code: { coding: [{ system: 'http://loinc.org', code: '8302-2', display: 'Body height' }] }, valueQuantity: q(170, 'cm') });
    obs.push({ resourceType: 'Observation', id: `bp${m}`, meta, status: 'final', category: cat('vital-signs'), subject: { reference: 'Patient/p1' }, effectiveDateTime: d,
      code: { coding: [{ system: 'http://loinc.org', code: '85354-9', display: 'Blood pressure' }] },
      component: [['8480-6', 115 + 20 * rnd()], ['8462-4', 70 + 15 * rnd()]].map(([c, v]) => ({ code: { coding: [{ system: 'http://loinc.org', code: c }] }, valueQuantity: q(v as number, 'mm[Hg]') })) });
    if (m % 3) continue;
    for (const [code, name, unit, mean, sd] of LABS) {
      obs.push({ resourceType: 'Observation', id: `l${code}-${m}`, meta, status: 'final', category: cat('laboratory'), subject: { reference: 'Patient/p1' }, effectiveDateTime: d,
        code: { coding: [{ system: 'http://loinc.org', code, display: name }], text: name }, valueQuantity: q(mean + sd * (rnd() * 2 - 1), unit),
        referenceRange: [{ low: q(mean - sd, unit), high: q(mean + sd, unit) }] });
    }
  }
  return { fhir: { Patient: [{ resourceType: 'Patient', id: 'p1', meta, name: [{ family: 'Synthetic' }], birthDate: '1975-03-01', gender: 'female' }], Observation: obs }, attachments: [] };
}

export async function bench(o: { scale?: number; runs?: number } = {}): Promise<Result[]> {
  const scale = o.scale ?? 1, runs = o.runs ?? 5;
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const host = new URL(input instanceof Request ? input.url : String(input)).hostname;
    return host === '127.0.0.1' || host === 'localhost' ? real(input, init) : Promise.resolve(new Response('refused by perf-bench', { status: 503 }));
  };
  const s = await tempStore();
  const oldConfig = process.env.GA_CONFIG, oldPerf = process.env.GA_PERF_TEST;
  try {
    process.env.GA_CONFIG = join(s.dir, 'config.json');
    process.env.GA_PERF_TEST = '1';
    const patientId = (await s.client.createResource({ resourceType: 'Patient', name: [{ family: 'Synthetic' }], birthDate: '1975-03-01', gender: 'female' })).id!;
    const cfg = { store: 'sqlite', storeUrl: s.base, patientId, terminologyLookup: false } as const;
    writeFileSync(process.env.GA_CONFIG, JSON.stringify(cfg));
    const { importAny } = await import('../src/import.ts');
    const fx = (p: string) => join(ROOT, 'tests/fixtures', p);
    const gen = join(s.dir, 'generated.json'); // removed with the store
    writeFileSync(gen, JSON.stringify(generated(Math.max(1, Math.round(10 * scale)))));
    for (const [path, opts] of [[fx('ccda-synthetic.xml'), {}], [fx('ehi'), { tz: 'America/New_York' }], [fx('apple'), {}],
      [fx('fhir-export/mini.json'), { fhirBase: 'https://bench.example/fhir' }], [gen, { fhirBase: 'https://bench.example/fhir' }]] as const) {
      await importAny(s.client, cfg as never, path, opts);
    }
    const { buildMcpServer } = await import('../src/mcp.ts');
    const { countingFetch, flushPerf } = await import('../src/perf.ts');
    const { bearer } = await import('../src/config.ts');
    const client = new MedplumClient({ baseUrl: s.base, fetch: bearer(s.token, countingFetch) }); // as getClient: requests counted
    const [a, b] = InMemoryTransport.createLinkedPair();
    const c = new Client({ name: 'perf-bench', version: '0' });
    await Promise.all([buildMcpServer({ client, cfg: cfg as never, patientId }).connect(a), c.connect(b)]);
    const log = join(s.dir, 'perf.jsonl'), start = new Date().toISOString();
    const out: Result[] = [];
    for (const k of CASES) {
      const tries: { ms: number; requests: number; reqs: Record<string, [number, number]> }[] = [];
      let text = '';
      for (let i = 0; i < runs; i++) {
        const r = (await c.callTool({ name: k.tool, arguments: k.args })) as { content: { text?: string }[] };
        text = r.content.map((x) => x.text ?? '').join('\n');
        await flushPerf();
        tries.push(JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1)!));
      }
      const mid = [...tries].sort((x, y) => x.ms - y.ms)[Math.floor(runs / 2)];
      const output = normalize(text, start);
      out.push({ name: k.name, ms: mid.ms, requests: mid.requests, reqs: Object.fromEntries(Object.entries(mid.reqs).map(([p, [n]]) => [p, n])), hash: createHash('sha256').update(output).digest('hex').slice(0, 16), output });
    }
    await c.close();
    return out;
  } finally {
    globalThis.fetch = real;
    process.env.GA_CONFIG = oldConfig;
    if (oldPerf === undefined) delete process.env.GA_PERF_TEST; else process.env.GA_PERF_TEST = oldPerf;
    await s.close();
  }
}

// Store ids, the store's port and this run's own times differ between runs: placeholders, so equal outputs hash equal.
export function normalize(text: string, start: string): string {
  const ids = new Map<string, string>();
  return text
    .replace(/127\.0\.0\.1:\d+/g, '<store>')
    .replace(/(ga-bench|ga-test-store)-[A-Za-z0-9]+/g, '$1')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => ids.get(id) ?? ids.set(id, `<id${ids.size + 1}>`).get(id)!)
    .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)/g, (t) => (Date.parse(t) >= Date.parse(start) - 3_600_000 ? '<now>' : t));
}

// Before/after: refuses (exit 1) when any output changed or any call makes more store requests.
export function compare(base: Result[], now: Result[]): { ok: boolean; table: string } {
  const rows = [['call', 'ms before', 'ms after', 'requests before', 'requests after', 'output']];
  let ok = base.every((b) => now.some((n) => n.name === b.name)); // a call dropped from the run is refused too
  for (const n of now) {
    const b = base.find((x) => x.name === n.name);
    const same = !b || b.hash === n.hash;
    if (!same || (b && n.requests > b.requests)) ok = false;
    rows.push([n.name, String(b?.ms ?? '-'), String(n.ms), String(b?.requests ?? '-'), String(n.requests), b ? (same ? 'same' : 'CHANGED') : 'new']);
  }
  for (const b of base) if (!now.some((n) => n.name === b.name)) rows.push([b.name, String(b.ms), '-', String(b.requests), '-', 'MISSING']);
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  return { ok, table: rows.map((r) => r.map((c, i) => (i ? c.padStart(w[i]) : c.padEnd(w[i]))).join('  ')).join('\n') };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
  const results = await bench({ scale: Number(arg('--scale') ?? 1), runs: Number(arg('--runs') ?? 5) });
  if (arg('--out')) writeFileSync(arg('--out')!, JSON.stringify(results, null, 1));
  const base = arg('--compare');
  const { ok, table } = compare(base ? JSON.parse(readFileSync(base, 'utf8')) : [], results);
  console.log(table);
  if (!ok) { console.error('\nrefused: an output changed or a call makes more store requests (see above)'); process.exit(1); }
  process.exit(0);
}
