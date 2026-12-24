import { expect, test } from 'vitest';
import type { MedplumClient } from '@medplum/core';
import type { Observation } from '@medplum/fhirtypes';
import { growthZ } from '../src/growth.ts';
import { healthSummary } from '../src/health.ts';
import { newestFirst, vitalRow, vitals } from '../src/vitals.ts';

const apple = { tag: [{ system: 'urn:ga-server:tag', code: 'src-apple-health' }] };
const o = (text: string, extra: Partial<Observation> = {}): Observation => ({ resourceType: 'Observation', id: text, status: 'final', code: { text }, effectiveDateTime: '2025-01-01', ...extra });

test('vitalRow: home vs clinic, summary kind, components as value', () => {
  const bp = o('Blood pressure panel', {
    meta: apple, device: { display: 'Cuff' },
    component: [{ code: { text: 'Systolic' }, valueQuantity: { value: 120, unit: 'mm[Hg]' } }, { code: { text: 'Diastolic' }, valueQuantity: { value: 80, unit: 'mm[Hg]' } }],
  });
  expect(vitalRow(bp)).toEqual({ date: '2025-01-01', name: 'Blood pressure panel', value: 'Systolic: 120 mm[Hg]; Diastolic: 80 mm[Hg]', kind: 'reading', setting: 'home', source: 'Apple Health (Cuff)', id: 'Blood pressure panel' });
  expect(vitalRow(o('Weight', { meta: { source: '/a/b/visit.pdf' }, valueQuantity: { value: 70, unit: 'kg' } }))).toMatchObject({ value: '70 kg', setting: 'unknown', source: 'visit.pdf', kind: 'reading' });
  expect(vitalRow(o('Weight', { meta: { source: '/a/ehi', tag: [{ system: 'urn:ga-server:tag', code: 'src-ehi' }] }, valueQuantity: { value: 70, unit: 'kg' } })).setting).toBe('clinic');
  for (const [text, kind] of [['Heart rate, daily mean (Apple Health)', 'daily mean'], ['Steps, daily total (Apple Health)', 'daily total'], ['Activity rings, daily (Apple Health)', 'daily'], ['Sleep, nightly (Apple Health)', 'nightly']])
    expect(vitalRow(o(text, { meta: apple })).kind).toBe(kind);
});

test('vitals: readings query vital signs and activity readings; daily keeps only Apple summaries and says how to narrow', async () => {
  const seen: URLSearchParams[] = [];
  const entries = [o('Steps, daily total (Apple Health)', { meta: apple }), o('Six-minute walk distance (estimated)', { meta: apple }), o('Sleep, nightly (Apple Health)', { meta: apple })];
  const client = { search: async (_t: string, q: URLSearchParams) => (seen.push(q), { resourceType: 'Bundle', entry: entries.map((resource) => ({ resource })) }) } as unknown as MedplumClient;
  await vitals(client, 'p', { name: 'weight', since: '2024-01-01' });
  expect(seen[0].get('_filter')).toBe('category eq vital-signs or category eq activity or _tag eq urn:ga-server:tag|extracted-by-llm');
  expect(seen[0].get('_tag')).toBeNull();
  expect(seen[0].getAll('date')).toEqual(['ge2024-01-01']);
  const d = await vitals(client, 'p', { daily: true, limit: 1 });
  expect(seen[2].getAll('category')).toEqual(['activity']); // 'weight' searched twice: by text and by its concept codes
  expect(seen[2].get('_tag')).toBe('urn:ga-server:tag|src-apple-health');
  expect(d).toMatchObject({ rows: [{ kind: 'nightly' }], truncated: true, hint: expect.any(String) });
  expect((await vitals(client, 'p', { daily: true })).rows.map((r) => r.kind)).toEqual(['nightly', 'daily total']); // one date: by name
  await expect(vitals(client, 'p', { until: '2024-13-01' })).rejects.toThrow(/until must be/);
  // No summary for the name (e.g. weight): the readings come back, labelled.
  const weight = [o('Body weight', { meta: apple })];
  const c2 = { search: async (_t: string, q: URLSearchParams) => ({ resourceType: 'Bundle', entry: (q.get('category') !== 'activity' ? weight : []).map((resource) => ({ resource })) }) } as unknown as MedplumClient;
  expect((await vitals(c2, 'p', { name: 'weight', limit: 1 })).hint).toBeUndefined();
  const many = { search: async () => ({ resourceType: 'Bundle', entry: [weight[0], weight[0]].map((resource) => ({ resource })) }) } as unknown as MedplumClient;
  expect((await vitals(many, 'p', { name: 'weight', limit: 1 })).hint).toBe('more results: narrow the dates or the name');
  expect((await vitals(many, 'p', { name: 'heart rate', limit: 1 })).hint).toMatch(/use daily: true/);
  expect(await vitals(c2, 'p', { name: 'weight', daily: true })).toMatchObject({ rows: [{ name: 'Body weight', kind: 'reading' }], hint: 'no daily summaries for this; these are readings' });
});

test('vitals: a vital concept name ("weight") also finds its member codes; one row per record, newest first', async () => {
  const seen: URLSearchParams[] = [];
  const coded = o('Wt', { id: 'c', effectiveDateTime: '2025-02-01', code: { text: 'Wt', coding: [{ system: 'http://loinc.org', code: '29463-7' }] } });
  const both = o('Body weight', { effectiveDateTime: '2024-01-01', code: { text: 'Body weight', coding: [{ system: 'http://loinc.org', code: '29463-7' }] } });
  const client = { search: async (_t: string, q: URLSearchParams) => (seen.push(q), { resourceType: 'Bundle', entry: (q.has('code') ? [coded, both] : [both]).map((resource) => ({ resource })) }) } as unknown as MedplumClient;
  expect((await vitals(client, 'p', { name: 'weight' })).rows.map((r) => r.id)).toEqual(['c', 'Body weight']);
  expect(seen.map((q) => q.get('code') ?? `text:${q.get('code:text')}`).sort()).toEqual(['http://loinc.org|29463-7', 'text:weight']);
  seen.length = 0;
  await vitals(client, 'p', { name: 'weight', daily: true });
  expect(seen[0].get('code')).toBeNull(); // daily summaries carry no vital concept code
});

test('vitals readings: Apple activity readings and uncategorised PDF vitals, never summaries or labs', async () => {
  const cat = (code: string) => ({ category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code }] }] });
  const entries = [
    o('Walking steadiness', { meta: apple, ...cat('activity') }),
    o('Steps, daily total (Apple Health)', { meta: apple, ...cat('activity') }),
    o('Weight', { valueQuantity: { value: 70, unit: 'kg' } }), // an older PDF extraction, no category
    o('Glucose', { valueQuantity: { value: 90, unit: 'mg/dL' } }),
    o('LDL', cat('laboratory')),
    o('Body weight', cat('vital-signs')),
  ];
  const client = { search: async () => ({ resourceType: 'Bundle', entry: entries.map((resource) => ({ resource })) }) } as unknown as MedplumClient;
  expect((await vitals(client, 'p', {})).rows.map((r) => r.name).sort()).toEqual(['Body weight', 'Walking steadiness', 'Weight']);
});

test('pairBloodPressure joins systolic and diastolic taken at the same moment from the same source', async () => {
  const { pairBloodPressure } = await import('../src/vitals.ts');
  const r = (id: string, code: string, v: number, t: string, src = '/x/ehi') => ({ resourceType: 'Observation', status: 'final', id, code: { text: 'BLOOD PRESSURE', coding: [{ system: 'http://loinc.org', code }] }, valueQuantity: { value: v, unit: 'mm[Hg]' }, effectiveDateTime: t, meta: { source: src } }) as never;
  const out = pairBloodPressure([r('s1', '8480-6', 122, '2026-11-03T13:01:00Z'), r('d1', '8462-4', 80, '2026-11-03T13:01:00Z'), r('s2', '8480-6', 108, '2026-11-03T15:02:00Z'), r('d2', '8462-4', 76, '2026-11-03T15:02:00Z'), r('d3', '8462-4', 70, '2026-11-03T16:00:00Z')]);
  expect(out.map((o: { id?: string; component?: { valueQuantity?: { value?: number } }[] }) => [o.id, o.component?.map((c) => c.valueQuantity?.value)])).toEqual([['s1', [122, 80]], ['s2', [108, 76]], ['d3', undefined]]);
});

test('pairBloodPressure never pairs a reading with itself', async () => {
  const { pairBloodPressure } = await import('../src/vitals.ts');
  const one = { resourceType: 'Observation', status: 'final', id: 'x', code: { text: 'Systolic/diastolic BP - diastolic', coding: [{ code: '8462-4' }] }, valueQuantity: { value: 80 }, effectiveDateTime: '2026-11-03T13:01:00Z' } as never;
  expect(pairBloodPressure([one])).toEqual([one]);
});

const ref = (code: string) => ({ coding: [{ system: 'http://loinc.org', code }] });
const bpPanel = (id: string, s: number, d: number, extra: Partial<Observation> = {}): Observation => o('Blood pressure panel', { id, meta: apple, device: { display: 'Cuff' }, effectiveDateTime: '2026-11-04T08:00:00Z',
  component: [{ code: { text: 'Systolic' }, valueQuantity: { value: s, unit: 'mm[Hg]' } }, { code: { text: 'Diastolic' }, valueQuantity: { value: d, unit: 'mm[Hg]' } }], ...extra });
const pdf = { source: '/x/Health_log.pdf', tag: [{ system: 'urn:ga-server:tag', code: 'src-pdf' }, { system: 'urn:ga-server:tag', code: 'extracted-by-llm' }] };
const pdfBp = (s: number, d: number): Observation[] => [
  o('Systolic', { id: 'ps', meta: pdf, code: { text: 'Systolic', ...ref('8480-6') }, effectiveDateTime: '2026-11-04', valueQuantity: { value: s, unit: 'mmHg' } }),
  o('Diastolic', { id: 'pd', meta: pdf, code: { text: 'Diastolic', ...ref('8462-4') }, effectiveDateTime: '2026-11-04', valueQuantity: { value: d, unit: 'mmHg' } }),
];
const run = (obs: Observation[]) => vitals({ search: async () => ({ resourceType: 'Bundle', entry: obs.map((resource) => ({ resource })) }) } as unknown as MedplumClient, 'p', { name: 'blood pressure' });

test('vitals: the same reading from a document and Apple Health is one row (known setting, both sources and ids)', async () => {
  const { rows } = await run([bpPanel('a', 112, 72), ...pdfBp(112, 72)]);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ setting: 'home', source: 'Apple Health (Cuff); Health_log.pdf', id: 'a', ids: ['a', 'ps'], flags: ['read from a document by AI'] });
});
test('vitals: different numbers, same source or two known settings stay separate rows', async () => {
  expect((await run([bpPanel('a', 99, 70), ...pdfBp(99, 69)])).rows).toHaveLength(2);
  expect((await run([bpPanel('a', 120, 80), bpPanel('b', 120, 80)])).rows).toHaveLength(2);
  const clinic = o('Blood pressure', { id: 'c', meta: { source: '/e', tag: [{ system: 'urn:ga-server:tag', code: 'src-ehi' }] }, effectiveDateTime: '2026-11-04',
    component: [{ code: { text: 'Systolic' }, valueQuantity: { value: 120 } }, { code: { text: 'Diastolic' }, valueQuantity: { value: 80 } }] });
  expect((await run([bpPanel('a', 120, 80), clinic])).rows).toHaveLength(2);
});
test('vitals: a single-value reading (weight) from a document and Apple Health is one row', async () => {
  const w = (id: string, meta: Observation['meta'], date: string, unit: string): Observation => o('Weight', { id, meta, effectiveDateTime: date, code: { text: 'Weight', ...ref('29463-7') }, valueQuantity: { value: 70, unit } });
  const client = { search: async () => ({ resourceType: 'Bundle', entry: [w('a', apple, '2026-11-04T07:00:00Z', 'kg'), w('p', pdf, '2026-11-04', 'kilogram')].map((resource) => ({ resource })) }) } as unknown as MedplumClient;
  expect((await vitals(client, 'p', { name: 'weight' })).rows).toMatchObject([{ setting: 'home', ids: ['a', 'p'] }]);
});

test('pairBloodPressure: a blood pressure percentile is not a pressure, alone or beside a real reading', async () => {
  const { pairBloodPressure } = await import('../src/vitals.ts');
  const at = '2024-05-01T10:00:00Z';
  const o = (id: string, text: string, value: number, unit: string, code?: string) => ({ resourceType: 'Observation', id, status: 'final', code: { text, ...(code && { coding: [{ system: 'http://loinc.org', code }] }) }, effectiveDateTime: at, valueQuantity: { value, unit } }) as Observation;
  const pct = [o('p1', 'Systolic BP percentile', 90, '%'), o('p2', 'Diastolic BP percentile', 50, '%')];
  expect(pairBloodPressure(pct).map((x) => x.id)).toEqual(['p1', 'p2']);
  const real = [o('s', 'Systolic blood pressure', 120, 'mm[Hg]', '8480-6'), o('d', 'Diastolic blood pressure', 80, 'mm[Hg]', '8462-4')];
  const out = pairBloodPressure([...real, ...pct]);
  expect(out.filter((x) => x.component).map((x) => x.component!.map((c) => c.valueQuantity?.value))).toEqual([[120, 80]]);
  expect(out.filter((x) => !x.component).map((x) => x.id)).toEqual(['p1', 'p2']);
});

// A store that answers by code (the concept's member codes) and drops Apple Health records when the query says _tag:not.
const store = (obs: Observation[], birthDate = '1970-01-01') => ({
  readResource: async () => ({ resourceType: 'Patient', id: 'p', gender: 'female', birthDate }),
  searchOne: async () => undefined,
  search: async (_t: string, q: URLSearchParams) => {
    const codes = q.get('code')?.split(',').map((c) => c.split('|')[1]);
    const notApple = q.getAll('_tag:not').length > 0;
    const when = (x: Observation) => (x.effectiveDateTime ?? x.effectivePeriod?.start ?? '').slice(0, 10);
    const inRange = (x: Observation) => q.getAll('date').every((d) => (d.startsWith('ge') ? when(x) >= d.slice(2) : when(x) < d.slice(2)));
    const hit = (x: Observation) => (codes ? x.code?.coding?.some((c) => codes.includes(c.code!)) : false) && !(notApple && x.meta?.tag?.some((t) => t.code === 'src-apple-health')) && inRange(x);
    return { resourceType: 'Bundle', entry: obs.filter(hit).map((resource) => ({ resource })) };
  },
}) as unknown as MedplumClient;
const vs = (id: string, code: string, value: number, unit: string, date: string, meta?: Observation['meta']): Observation =>
  o(id, { id, meta, category: [{ coding: [{ code: 'vital-signs' }] }], code: { text: id, coding: [{ system: 'http://loinc.org', code }] }, valueQuantity: { value, unit, code: unit }, effectiveDateTime: date });

test('vitals bmi: a BMI computed by GA from a clinic weight and height, on a day the clinic recorded none, citing both records', async () => {
  const { rows } = await vitals(store([
    vs('w1', '29463-7', 154, '[lb_av]', '2026-03-01'), vs('h1', '8302-2', 65, '[in_i]', '2025-10-01'),
    vs('w2', '29463-7', 70, 'kg', '2026-05-01'), vs('b2', '39156-5', 25.1, 'kg/m2', '2026-05-01'), // recorded that day
    vs('w3', '29463-7', 69, 'kg', '2026-06-01', apple), // a home weight: not used
  ]), 'p', { name: 'bmi' });
  expect(rows.map((r) => [r.date, r.value, r.kind])).toEqual([['2026-05-01', '25.1 kg/m2', 'reading'], ['2026-03-01', '25.6 kg/m2', 'computed']]);
  expect(rows[1]).toMatchObject({ name: 'BMI (computed by GA)', setting: 'clinic', source: 'computed by GA from the weight of 2026-03-01 and the height of 2025-10-01', ids: ['w1', 'h1'] });
  expect(rows[1].forAge).toBeUndefined();
});

test("vitals bmi: a child's BMI, recorded or computed, carries its BMI-for-age z-score and percentile", async () => {
  const { rows } = await vitals(store([vs('w1', '29463-7', 20, 'kg', '2023-01-01'), vs('h1', '8302-2', 110, 'cm', '2023-01-01'), vs('b2', '39156-5', 15.9, 'kg/m2', '2023-06-01')], '2018-01-01'), 'p', { name: 'bmi' });
  expect(rows.map((r) => r.forAge?.reference)).toEqual(['CDC extended BMI-for-age (2022)', 'CDC extended BMI-for-age (2022)']);
  const g = growthZ('bmi', 'female', '2018-01-01', '2023-01-01', 20 / 1.1 ** 2)!;
  expect(rows[1].forAge).toMatchObject({ z: Math.round(g.z * 100) / 100, percentile: Math.round(g.percentile! * 100) / 100 });
});

test("health_summary: the newest clinic BMI is GA's computed one when the clinic recorded none since", async () => {
  const client = store([vs('w1', '29463-7', 70, 'kg', '2026-03-01'), vs('h1', '8302-2', 170, 'cm', '2026-03-01'), vs('b0', '39156-5', 23.9, 'kg/m2', '2025-01-01')]);
  const { vitals: v } = await healthSummary(client, 'p', Promise.resolve([]));
  expect(Array.isArray(v) && v.filter((r) => /bmi/i.test(r.name ?? '')).map((r) => [r.date, r.value])).toEqual([['2026-03-01', '24.2 kg/m2']]);
});

test('vitals bmi: a weight found by its name ("Dosing weight", "Ideal body weight") is not a body weight: no BMI from it', async () => {
  const dosing = o('Dosing weight', { id: 'd1', category: [{ coding: [{ code: 'vital-signs' }] }], valueQuantity: { value: 90, unit: 'kg', code: 'kg' }, effectiveDateTime: '2026-03-01' });
  const base = store([vs('h1', '8302-2', 170, 'cm', '2026-03-01')]);
  const client = { ...base, search: async (t: string, q: URLSearchParams) => (q.get('code:text') === 'weight' ? { resourceType: 'Bundle', entry: [{ resource: dosing }] } : base.search(t as never, q)) } as unknown as MedplumClient;
  expect((await vitals(client, 'p', { name: 'bmi' })).rows).toEqual([]);
});

test('vitals bmi: a percentile in the far tail is shown as 99.99 (or 0.01), never as the impossible 100 or 0', async () => {
  const { rows } = await vitals(store([vs('b1', '39156-5', 45, 'kg/m2', '2023-01-01'), vs('b2', '39156-5', 9, 'kg/m2', '2023-02-01')], '2018-01-01'), 'p', { name: 'bmi' });
  expect(rows.map((r) => r.forAge?.percentile)).toEqual([0.01, 99.99]);
});

test('vitals bmi: only a recorded BMI (kg/m2) on a clinic day stops GA computing one; a BMI percentile or a home BMI does not', async () => {
  const { rows } = await vitals(store([
    vs('w1', '29463-7', 20, 'kg', '2023-05-01'), vs('h1', '8302-2', 110, 'cm', '2023-05-01'),
    vs('p1', '39156-5', 60, '%', '2023-05-01'), vs('a1', '39156-5', 16, 'kg/m2', '2023-05-01', apple),
  ], '2018-01-01'), 'p', { name: 'bmi' });
  expect(rows.filter((r) => r.kind === 'computed').map((r) => r.date)).toEqual(['2023-05-01']);
});

test('vitals bmi: a height outside since/until still pairs with an adult weight inside; kg/m² and a period date are read', async () => {
  const period = o('w2', { id: 'w2', category: [{ coding: [{ code: 'vital-signs' }] }], code: { coding: [{ system: 'http://loinc.org', code: '29463-7', display: 'Body weight' }] }, valueQuantity: { value: 70, unit: 'kg', code: 'kg' }, effectiveDateTime: undefined, effectivePeriod: { start: '2026-04-01' } });
  const adult = await vitals(store([vs('h1', '8302-2', 170, 'cm', '2025-12-01'), period]), 'p', { name: 'bmi', since: '2026-01-01' });
  expect(adult.rows.map((r) => [r.date, r.kind, r.ids])).toEqual([['2026-04-01', 'computed', ['w2', 'h1']]]);
  const child = await vitals(store([{ ...vs('b1', '39156-5', 15.9, 'kg/m²', '2023-02-01'), valueQuantity: { value: 15.9, unit: 'kg/m²' } }], '2018-01-01'), 'p', { name: 'bmi' });
  expect(child.rows[0].forAge?.reference).toBe('CDC extended BMI-for-age (2022)');
});

test('health_summary reads the Patient once and shares it with every section', async () => {
  const base = store([vs('w1', '29463-7', 70, 'kg', '2026-03-01'), vs('h1', '8302-2', 170, 'cm', '2026-03-01')]);
  let reads = 0;
  const client = { ...base, readResource: async (t: string, id: string) => { if (t === 'Patient') reads++; return base.readResource(t as 'Patient', id); } } as unknown as MedplumClient;
  const s = await healthSummary(client, 'p', Promise.resolve([]));
  expect(s.patient).toMatchObject({ sex: 'female' });
  expect(Array.isArray(s.vitals) && s.vitals.some((r) => r.value === '24.2 kg/m2')).toBe(true);
  expect(reads).toBe(1);
});

test('newestFirst: rows of one date come in name order, whatever order the store returned them in', () => {
  const rows = [{ id: '2', date: '2026-03-01', name: 'Steps' }, { id: '1', date: '2026-03-01', name: 'Heart rate' }, { id: '3', date: '2026-03-02', name: 'Sleep' }];
  expect(newestFirst(rows).map((r) => r.name)).toEqual(['Sleep', 'Heart rate', 'Steps']);
  expect(newestFirst([...rows].reverse()).map((r) => r.name)).toEqual(['Sleep', 'Heart rate', 'Steps']);
});
