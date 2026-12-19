import { expect, test, vi } from 'vitest';
import type { MedicationStatement, Observation, Patient, Resource } from '@medplum/fhirtypes';
import { MedplumClient } from '@medplum/core';
import { badRequest, OperationOutcomeError, serverError, validationError } from '@medplum/core';
import { decide, fillFrom, importResources, sameLabResult, sameValue } from '../src/engine.ts';
import { APPLE, ARRIVED, stableIdentifier, stamp, type SourceInfo } from '../src/identity.ts';
import { onStore } from './temp-store.ts';

const src = (date: string, writer: SourceInfo['writer'] = 'importer'): SourceInfo => ({ kind: 'ccda', file: 'a.xml', date, writer });
const ID = { system: 'urn:ga-server:id:ccda', value: 'm1' };
const ms = (status: MedicationStatement['status']): MedicationStatement => ({
  resourceType: 'MedicationStatement',
  status,
  medicationCodeableConcept: { text: 'metformin' },
  subject: { reference: 'Patient/p' },
});
const existing = (r: Resource, s: SourceInfo): Resource => ({ ...stamp(r, s, ID), id: 'srv-1', meta: { ...stamp(r, s, ID).meta, versionId: '1' } });

test('create when none', () => {
  expect(decide(undefined, stamp(ms('active'), src('2024-01-01'), ID))).toBe('create');
});

test('older source does not overwrite', () => {
  const ex = existing(ms('stopped'), src('2024-06-01'));
  expect(decide(ex, stamp(ms('active'), src('2024-03-01'), ID))).toBe('skip');
  expect(decide(ex, stamp(ms('active'), src('2024-06-01'), ID))).toBe('skip');
});

test('equal content skips', () => {
  // existing carries an extra identifier from an earlier merge, in a different order
  const ex = existing({ ...ms('active'), identifier: [{ system: 'urn:ga-server:id:pdf', value: 'h' }] } as Resource, src('2024-01-01'));
  expect(decide(ex, stamp(ms('active'), src('2024-06-01T10:00:00Z'), ID))).toBe('update'); // newer source re-confirms a medication
  const obs = { resourceType: 'Observation', status: 'final', code: { text: 'x' } } as Resource;
  expect(decide(existing(obs, src('2024-01-01')), stamp(obs, src('2024-06-01'), ID))).toBe('skip'); // other types: no churn
});

test('a newer copy that differs only in when it was issued, or in its stored attachment URL form, skips', () => {
  const obs = { resourceType: 'Observation', status: 'final', code: { text: 'x' }, issued: '2024-01-01T00:00:00Z' } as Resource;
  // Epic stamps some Observations' issued with the time of each request.
  expect(decide(existing(obs, src('2024-01-01')), stamp({ ...obs, issued: '2024-06-01T00:00:00Z' } as Resource, src('2024-06-01'), ID))).toBe('skip');
  const doc = (url: string) => ({ resourceType: 'DocumentReference', status: 'current', content: [{ attachment: { url, hash: 'h' } }] }) as Resource;
  const ex = existing(doc('https://store.example/storage/b1/file.pdf?Signature=s'), src('2024-01-01'));
  expect(decide(ex, stamp(doc('Binary/b1'), src('2024-06-01'), ID))).toBe('skip'); // Medplum presigns on read
  expect(decide(ex, stamp(doc('Binary/b2'), src('2024-06-01'), ID))).toBe('update');
});

test('newer different content updates', () => {
  const ex = existing(ms('active'), src('2024-01-01'));
  expect(decide(ex, stamp(ms('stopped'), src('2024-06-01'), ID))).toBe('update');
});

test('agent-written conflicts', () => {
  const ex = existing(ms('active'), src('2024-01-01', 'agent'));
  expect(decide(ex, stamp(ms('stopped'), src('2024-06-01'), ID))).toBe('conflict');
});

test('agent-written equal content skips', () => {
  const ex = existing(ms('active'), src('2024-01-01', 'agent'));
  expect(decide(ex, stamp(ms('active'), src('2024-06-01'), ID))).toBe('skip');
  expect(decide(ex, stamp(ms('stopped'), src('2023-06-01'), ID))).toBe('skip');
});

test('re-stamped Composition with singular identifier skips', () => {
  const comp = { resourceType: 'Composition', status: 'final', title: 't', identifier: { value: 'doc' } } as Resource;
  expect(decide(existing(comp, src('2024-01-01')), stamp(comp, src('2024-01-01'), ID))).toBe('skip');
  expect(decide(existing(comp, src('2024-01-01')), stamp({ ...comp, title: 'u' } as Resource, src('2024-02-01'), ID))).toBe('update');
});

test('protection tags stick; meta.author no longer marks a person edit (GA writes are told apart by writer tags)', () => {
  const by = (author?: string, tag?: string): Resource => {
    const ex = existing(ms('active'), src('2024-01-01'));
    return { ...ex, meta: { ...ex.meta, ...(author && { author: { reference: author } }), tag: [...(ex.meta?.tag ?? []), ...(tag ? [{ system: 'urn:ga-server:tag', code: tag }] : [])] } };
  };
  const newer = stamp(ms('stopped'), src('2024-06-01'), ID);
  expect(decide(by(undefined, 'source-conflict'), newer)).toBe('conflict');
  expect(decide(by(undefined, 'person-edited'), newer)).toBe('conflict'); // tagged in the Medplum era: still protected
  expect(decide(by('Practitioner/person'), newer)).toBe('update');
  expect(decide(by(), newer)).toBe('update');
});

test('on the store: an agent-written record then a differing import is a source-conflict and the record is kept', async () => {
  await onStore(async ({ client }) => {
    const p = await client.createResource({ resourceType: 'Patient' });
    const med = (status: MedicationStatement['status']) => ({ ...ms(status), id: 'm1', identifier: [{ system: 'urn:test:src', value: 'm1' }], subject: { reference: `Patient/${p.id}` } }) as Resource;
    // The agent's write and the import share the source identifier, so the import finds the agent's record.
    expect(await importResources(client, [med('active')], src('2024-01-01', 'agent'), p.id as string, 'h')).toMatchObject({ created: 1 });
    for (let i = 0; i < 2; i++) expect(await importResources(client, [med('stopped')], src('2024-06-01'), p.id as string, 'h')).toMatchObject({ conflicts: 1, updated: 0 });
    const all = await client.searchResources('MedicationStatement', {});
    expect(all).toHaveLength(1);
    const [kept] = all;
    expect(kept.status).toBe('active');
    expect(kept.meta?.tag?.filter((t) => t.code === 'source-conflict')).toHaveLength(1);
    expect(kept.meta?.tag).toContainEqual({ system: 'urn:ga-server:tag', code: 'writer-agent' });
  });
});

test("a record pointing at another patient than the import's is invalid and never written", async () => {
  await onStore(async ({ client }) => {
    const p = await client.createResource({ resourceType: 'Patient' });
    const obs = (id: string, subject?: string) => ({ resourceType: 'Observation', id, identifier: [{ system: 'urn:test:src', value: id }], status: 'final',
      code: { text: 'synthetic' }, effectiveDateTime: '2024-01-01', ...(subject && { subject: { reference: subject } }) }) as Resource;
    const r = await importResources(client, [obs('o1', 'Patient/x'), obs('o2', `Patient/${p.id}`)], src('2024-01-01'), p.id as string, 'h');
    expect(r).toMatchObject({ invalid: 1, created: 1 });
    expect((await client.searchResources('Observation', {})).map((o) => o.subject?.reference)).toEqual([`Patient/${p.id}`]);
  });
});

// Fake client: one failure injected at search or create.
const fake = (where: 'search' | 'create', err: Error) =>
  ({
    searchResourcePages: async function* () {},
    readResource: async () => ({ resourceType: 'Patient', id: 'p', identifier: [] }),
    updateResource: async (r: Resource) => r,
    searchOne: async () => {
      if (where === 'search') throw err;
      return undefined;
    },
    searchResources: async () => [],
    createResource: async (r: Resource) => {
      if (where === 'create') throw err;
      return { ...r, id: 'new' };
    },
  }) as unknown as MedplumClient;
const one = [{ ...ms('active'), id: 'm1' } as Resource];

test('a 400 validation failure on write is counted invalid, not thrown', async () => {
  const err = new OperationOutcomeError(validationError('missing', ['MedicationStatement.status']));
  expect(await importResources(fake('create', err), one, src('2024-01-01'), 'p', 'h')).toMatchObject({ invalid: 1, created: 0 });
});

test('non-validation errors abort the import', async () => {
  for (const [where, err] of [
    ['create', new OperationOutcomeError(serverError(new Error('boom')))],
    ['create', new OperationOutcomeError(badRequest('generic bad request', 'MedicationStatement.status'))],
    ['search', new OperationOutcomeError(validationError('bad search param', ['identifier']))],
    ['create', new Error('network')],
  ] as const) {
    await expect(importResources(fake(where, err), one, src('2024-01-01'), 'p', 'h')).rejects.toThrow();
  }
});

const ehi: SourceInfo = { kind: 'ehi', file: '/x/ehi', date: '2026-11-04', writer: 'importer' };
const EHI_ID = { system: 'urn:ga-server:id:ehi:synthetic-org', value: 'PAT_ENC|123' };
const EPIC_CSN = { system: 'urn:oid:1.2.840.114350.1.13.99.2.7.3.698084.8', value: '123' };

test('stableIdentifier for ehi uses identifier[0]', () => {
  const enc = { resourceType: 'Encounter', status: 'finished', class: { code: 'AMB' }, identifier: [EHI_ID, EPIC_CSN] } as Resource;
  expect(stableIdentifier(enc, ehi, 'h', 'p')).toEqual(EHI_ID);
  // singular identifier types (QuestionnaireResponse) carry it as an object
  const qr = { resourceType: 'QuestionnaireResponse', status: 'completed', identifier: EHI_ID } as Resource;
  expect(stableIdentifier(qr, ehi, 'h', 'p')).toEqual(EHI_ID);
});

test('stableIdentifier for ehi without a GA identifier throws', () => {
  const enc = (identifier?: unknown) => ({ resourceType: 'Encounter', status: 'finished', class: { code: 'AMB' }, identifier }) as Resource;
  expect(() => stableIdentifier(enc(), ehi, 'h', 'p')).toThrow(/EHI identifier/);
  expect(() => stableIdentifier(enc([EPIC_CSN, EHI_ID]), ehi, 'h', 'p')).toThrow(/EHI identifier/);
  expect(() => stableIdentifier(enc([{ system: EHI_ID.system }]), ehi, 'h', 'p')).toThrow(/EHI identifier/);
});

test('sameValue compares quantities, strings, first codings and booleans (R19)', () => {
  const o = (v: Partial<Observation>): Observation => ({ resourceType: 'Observation', status: 'final', code: { text: 'x' }, ...v });
  const cc = (system: string, code: string, text?: string) => ({ valueCodeableConcept: { coding: [{ system, code }], ...(text && { text }) } });
  expect(sameValue(o(cc('http://snomed.info/sct', '266919005', 'Never')), o(cc('http://snomed.info/sct', '266919005')))).toBe(true);
  expect(sameValue(o(cc('http://snomed.info/sct', '266919005')), o(cc('http://snomed.info/sct', '8517006')))).toBe(false);
  expect(sameValue(o(cc('http://snomed.info/sct', '1')), o(cc('http://loinc.org', '1')))).toBe(false);
  expect(sameValue(o({ valueCodeableConcept: { text: 'Never' } }), o({ valueCodeableConcept: { text: 'Never' } }))).toBe(false); // no coding: not compared
  expect(sameValue(o({ valueBoolean: false }), o({ valueBoolean: false }))).toBe(true);
  expect(sameValue(o({ valueBoolean: true }), o({ valueBoolean: false }))).toBe(false);
  expect(sameValue(o({ valueString: 'a' }), o({ valueString: 'a' }))).toBe(true);
  expect(sameValue(o({ valueQuantity: { value: 1, unit: 'kg' } }), o({ valueQuantity: { value: 1, unit: 'g' } }))).toBe(false);
  expect(sameValue(o({}), o({}))).toBe(false);
  // Component-only readings (BP) compare their components' numbers.
  const bp = (sys: number, dia: number) => o({ component: [sys, dia].map((v) => ({ code: { text: 'x' }, valueQuantity: { value: v, unit: 'mm[Hg]' } })) });
  expect(sameValue(bp(128, 82), bp(128, 82))).toBe(true);
  expect(sameValue(bp(128, 82), bp(128, 80))).toBe(false);
  // Components with coded or string values are not compared (their numbers would all be null): never equal.
  const comp = (v: object) => o({ component: [{ code: { text: 'c' }, ...v }] });
  expect(sameValue(comp({ valueCodeableConcept: { coding: [{ system: 's', code: 'pos' }] } }), comp({ valueCodeableConcept: { coding: [{ system: 's', code: 'neg' }] } }))).toBe(false);
  expect(sameValue(comp({ valueString: 'A' }), comp({ valueString: 'B' }))).toBe(false);
});

// C1/I1: an EHI update never replaces a more specific existing value with a less specific one.
const EHI: SourceInfo = { kind: 'ehi', file: 'x', date: '2026-01-17', writer: 'importer' };
const SNO = { system: 'http://snomed.info/sct', code: '1' };
test('EHI fill keeps codings, references, periods, known status, UCUM and unmatched results', () => {
  const ex = {
    resourceType: 'Observation', status: 'final', code: { coding: [SNO] }, subject: { reference: 'Patient/p' },
    interpretation: [{ coding: [{ system: 'v3', code: 'H' }], text: 'High' }],
    effectivePeriod: { start: '2024-01-05T09:00:00Z', end: '2024-01-05T10:00:00Z' },
    valueQuantity: { value: 5, unit: 'mg/dL', system: 'http://unitsofmeasure.org', code: 'mg/dL' },
    referenceRange: [{ low: { value: 1, unit: 'mg/dL', system: 'http://unitsofmeasure.org', code: 'mg/dL' } }],
  } as unknown as Resource;
  const inc = {
    resourceType: 'Observation', status: 'unknown', code: { text: 'Thing' }, subject: { reference: 'Patient/p' },
    interpretation: [{ text: 'H' }], effectiveDateTime: '2024-01-05', valueQuantity: { value: 5, unit: 'mg/dL' },
    referenceRange: [{ low: { value: 1, unit: 'mg/dL' } }],
  } as unknown as Resource;
  const f = fillFrom(ex, inc, EHI) as unknown as Record<string, unknown>;
  expect(f).toEqual({ ...ex, code: { coding: [SNO], text: 'Thing' } });
  // Idempotent: the stored result filled again is equal (decide compares bodies once source dates are out of the way).
  expect(decide(f as unknown as Resource, fillFrom(f as unknown as Resource, inc, EHI))).toBe('skip');
  // C-CDA unchanged: the incoming body as is.
  expect(fillFrom(ex, inc, src('2026-01-01'))).toBe(inc);
});

test('EHI fill: participant display over reference, unknown status, same-day period; a more specific incoming value wins', () => {
  const p = { individual: { reference: 'Practitioner/1', display: 'DR X' }, type: [{ coding: [{ code: 'ATND' }] }] };
  const ex = { resourceType: 'Encounter', status: 'finished', class: { code: 'AMB' }, participant: [p], period: { start: '2024-01-05T09:00:00-05:00', end: '2024-01-05T10:00:00-05:00' } } as unknown as Resource;
  const inc = { resourceType: 'Encounter', status: 'unknown', participant: [{ individual: { display: 'X, DR' } }], period: { start: '2024-01-05' } } as unknown as Resource;
  expect(fillFrom(ex, inc, EHI)).toEqual(ex);
  const newer = { resourceType: 'Encounter', status: 'cancelled', period: { start: '2024-01-06' }, participant: [{ individual: { reference: 'Practitioner/2' } }] } as unknown as Resource;
  expect(fillFrom(ex, newer, EHI)).toMatchObject({ status: 'cancelled', period: { start: '2024-01-06' }, participant: [{ individual: { reference: 'Practitioner/2' } }] });
  // Another day replaces the period; a text-only concept over a text-only one is just newer.
  const o = { resourceType: 'Observation', effectivePeriod: { start: '2024-01-05' }, code: { text: 'a' } } as unknown as Resource;
  expect(fillFrom(o, { resourceType: 'Observation', effectiveDateTime: '2024-01-07', code: { text: 'b' } } as unknown as Resource, EHI)).toEqual({ resourceType: 'Observation', effectiveDateTime: '2024-01-07', code: { text: 'b' } });
  // A report keeps the results the export didn't match, existing first.
  const dr = (refs: string[]) => ({ resourceType: 'DiagnosticReport', result: refs.map((reference) => ({ reference })) }) as unknown as Resource;
  expect(fillFrom(dr(['Observation/a', 'Observation/b']), dr(['Observation/c', 'Observation/a']), EHI)).toEqual(dr(['Observation/a', 'Observation/b', 'Observation/c']));
});

test('arrival is not content', () => {
  const ex = existing(ms('active'), src('2024-01-01'));
  const withArrival = { ...ex, extension: [...((ex as MedicationStatement).extension ?? []), { url: ARRIVED, valueInstant: '2024-01-02T00:00:00.000Z' }] } as Resource;
  expect(decide(withArrival, stamp(ms('active'), src('2024-01-01'), ID))).toBe('skip');
});

test('each created record is stamped with its own arrival time', async () => {
  vi.useFakeTimers({ now: Date.parse('2026-01-01T00:00:00Z') });
  try {
    const created: Resource[] = [];
    const client = {
      ...fake('search', new Error('unused')),
      searchOne: async () => undefined,
      createResource: async (r: Resource) => (created.push(r), vi.advanceTimersByTime(60_000), { ...r, id: `n${created.length}` }),
    } as unknown as MedplumClient;
    await importResources(client, [{ ...ms('active'), id: 'a' }, { ...ms('stopped'), id: 'b' }] as Resource[], src('2024-01-01'), 'p', 'h');
    const at = created.map((r) => (r as MedicationStatement).extension?.find((e) => e.url === ARRIVED)?.valueInstant);
    expect(at).toEqual(['2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z']);
  } finally {
    vi.useRealTimers();
  }
});

test('an agent-written portal medication still gets its last-seen advanced (body kept; source-conflict only when the source differs)', async () => {
  const SMART = { system: 'urn:ga-server:id:smart:h', value: 'MedicationRequest/1' };
  const EHI_ROW = { system: 'urn:ga-server:id:ehi:o', value: 'ORDER_MED|1' };
  const mr = (status: string, extra: object = {}) => ({
    resourceType: 'MedicationRequest', id: '1', status, intent: 'order', subject: { reference: 'Patient/p' }, medicationCodeableConcept: { text: 'm' }, identifier: [SMART], ...extra,
  }) as Resource;
  const smart = (date: string, fill = false): SourceInfo =>
    ({ kind: 'smart', file: 'https://h/fhir', date, writer: 'importer', seenAt: '2026-11-02T00:00:00Z', fillOnly: () => fill });
  const edited = (ids: object[] = [SMART]) => ({
    ...mr('active'), id: 'srv-1', identifier: ids,
    meta: { tag: [{ system: 'urn:ga-server:tag', code: 'writer-agent' }] },
    extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: '2026-11-01T00:00:00Z' }, { url: 'urn:ga-server:ext:last-seen', valueDateTime: '2026-11-01T00:00:00Z' }],
    note: [{ text: 'person note' }],
  }) as Resource;
  for (const [what, ex, incoming, source, counted, tag] of [
    ['unchanged', edited(), mr('active', { note: [{ text: 'person note' }] }), smart('2026-11-01T00:00:00Z'), { skipped: 1 }, undefined],
    ['changed: conflict', edited(), mr('stopped'), smart('2026-11-02T00:00:00Z'), { conflicts: 1 }, 'source-conflict'],
    ['fill-only', edited([SMART, EHI_ROW]), mr('active', { note: [{ text: 'person note' }] }), smart('2026-11-02T00:00:00Z', true), { skipped: 1 }, undefined],
  ] as const) {
    const writes: Resource[] = [];
    const client = {
      searchResourcePages: async function* () {},
      readResource: async () => ({ resourceType: 'Patient', id: 'p', identifier: [] }),
      searchOne: async () => ex,
      searchResources: async () => [],
      updateResource: async (r: Resource) => (writes.push(r), r),
    } as unknown as MedplumClient;
    expect(await importResources(client, [incoming], source, 'p', ''), what).toMatchObject({ ...counted, seen: 1 });
    expect(writes, what).toHaveLength(1);
    const w = writes[0] as MedicationStatement;
    expect(w.status, what).toBe('active');
    expect(w.note, what).toEqual([{ text: 'person note' }]);
    expect(w.extension?.find((e) => e.url === 'urn:ga-server:ext:last-seen')?.valueDateTime, what).toBe('2026-11-02T00:00:00Z');
    expect(w.meta?.tag?.filter((t) => ['person-edited', 'source-conflict'].includes(t.code ?? '')), what).toEqual(tag ? [{ system: 'urn:ga-server:tag', code: tag }] : []);
  }
});

test('same-day checks compare instants: one draw written in two offsets merges; the next local day does not pair', async () => {
  const lab = (id: string | undefined, at: string, value = 180) => ({
    resourceType: 'Observation', id, status: 'final', subject: { reference: 'Patient/p' },
    code: { coding: [{ system: 'http://loinc.org', code: '2093-3' }] }, effectiveDateTime: at, valueQuantity: { value, unit: 'mg/dL' },
    meta: { tag: [{ system: 'urn:ga-server:tag', code: 'writer-importer' }] },
  }) as Resource;
  const run = async (stored: Resource, incoming = lab('o1', '2024-03-01T19:30:00-05:00')) => {
    const queries: string[] = [];
    const client = {
      searchResourcePages: async function* () {},
      readResource: async () => ({ resourceType: 'Patient', id: 'p', identifier: [] }),
      searchOne: async () => undefined,
      searchResources: async (type: string, q: URLSearchParams) => (type === 'Observation' ? (queries.push(String(q)), [stored]) : []),
      updateResource: async (r: Resource) => r,
      createResource: async (r: Resource) => ({ ...r, id: 'new' }),
    } as unknown as MedplumClient;
    const report = await importResources(client, [incoming], src('2024-04-01'), 'p', 'h');
    return { report, queries };
  };
  const same = await run(lab('srv-1', '2024-03-02T00:30:00Z'));
  expect(same.report).toMatchObject({ merged: 1, created: 0, possibleDuplicates: 0 });
  expect(same.queries[0]).toContain('date=ge2024-02-29&date=lt2024-03-03&_count=1000');
  expect((await run(lab('srv-2', '2024-03-02T00:30:00Z', 190))).report).toMatchObject({ possibleDuplicates: 1 }); // same day, other value
  expect((await run(lab('srv-3', '2024-03-02T15:00:00Z'))).report).toMatchObject({ created: 1, possibleDuplicates: 0 }); // next local day
  // A date-only value is a day, not midnight UTC: a possible duplicate, never an exact merge.
  expect((await run(lab('srv-4', '2024-03-01T00:00:00Z'), lab('o2', '2024-03-01'))).report).toMatchObject({ merged: 0, possibleDuplicates: 1 });
});

// Two hospital feeds of one lab result: one gives the collection time, the other the result time, hours later.
const PORTAL = { system: 'urn:ga-server:id:smart:h1', value: 'Observation/x' };
const EHI_LAB = { system: 'urn:ga-server:id:ehi:h1', value: 'ORDER_RESULTS|1' };
const CCDA_LAB = (value: string) => ({ system: 'urn:ga-server:id:ccda', value });
const labObs = (id: string | undefined, at: string, value: number | string, ids: { system: string; value: string }[], tags: string[] = ['writer-importer'], date = '2026-11-04T00:00:00Z') => ({
  resourceType: 'Observation', id, status: 'final', subject: { reference: 'Patient/p' }, identifier: ids,
  category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
  code: { coding: [{ system: 'http://loinc.org', code: '2093-3' }] }, effectiveDateTime: at,
  ...(typeof value === 'number' ? { valueQuantity: { value, unit: 'mg/dL' } } : { valueString: value }),
  meta: { tag: tags.map((code) => ({ system: 'urn:ga-server:tag', code })) },
  extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: date }],
}) as Resource;
const portal = (date = '2026-11-05T00:00:00Z'): SourceInfo => ({ kind: 'smart', file: 'https://h1.example/fhir', date, writer: 'importer' });
const runLab = async (stored: Resource[], incoming: Resource, source: SourceInfo, byStable?: Resource) => {
  const writes: Resource[] = [];
  const client = {
    searchResourcePages: async function* () {},
    readResource: async () => ({ resourceType: 'Patient', id: 'p', identifier: [] }),
    searchOne: async () => byStable,
    searchResources: async (type: string) => (type === 'Observation' ? stored : []),
    updateResource: async (r: Resource) => (writes.push(r), r),
    createResource: async (r: Resource) => (writes.push(r), { ...r, id: 'new' }),
  } as unknown as MedplumClient;
  return { report: await importResources(client, [incoming], source, 'p', 'h'), writes };
};

test('a lab from another hospital feed with the same number on the same day links, keeping the earlier time', async () => {
  // Portal newer (update), older (link only), and a fill-only portal copy onto the EHI record.
  for (const [date, fillOnly] of [['2026-11-05T00:00:00Z', false], ['2026-11-03T00:00:00Z', false], ['2026-11-05T00:00:00Z', true]] as const) {
    const source = { ...portal(date), ...(fillOnly && { fillOnly: () => true }) };
    const { report, writes } = await runLab([labObs('srv-1', '2026-11-03T17:05:03Z', 268, [EHI_LAB])], labObs(undefined, '2026-11-03T13:58:00Z', 268, [PORTAL], []), source);
    expect(report, date).toMatchObject({ merged: 1, created: 0, possibleDuplicates: 0 });
    const w = writes.at(-1) as Observation;
    expect(w.id, date).toBe('srv-1');
    expect(w.effectiveDateTime, date).toBe('2026-11-03T13:58:00Z');
    expect(w.identifier?.map((i) => i.system).sort(), date).toEqual([EHI_LAB.system, PORTAL.system].sort());
  }
});

test('same feed, a text result, an agent copy or an Apple reading still flag', async () => {
  const ccda = src('2026-11-05');
  // An Apple reading is never a day-level duplicate of a hospital record: created beside it, as before, never merged.
  expect((await runLab([labObs('srv-1', '2026-11-03T17:05:03Z', 268, [{ system: APPLE, value: 'a1' }])], labObs(undefined, '2026-11-03T13:58:00Z', 268, [PORTAL], []), portal())).report)
    .toMatchObject({ created: 1, merged: 0 });
  for (const [what, stored, incoming, source] of [
    ['same feed', labObs('srv-1', '2026-11-03T17:05:03Z', 268, [CCDA_LAB('a')]), labObs(undefined, '2026-11-03T13:58:00Z', 268, []), ccda],
    ['text', labObs('srv-1', '2026-11-03T17:05:03Z', 'Negative', [EHI_LAB]), labObs(undefined, '2026-11-03T13:58:00Z', 'Negative', [PORTAL], []), portal()],
    ['agent', labObs('srv-1', '2026-11-03T17:05:03Z', 268, [{ system: 'urn:ga-server:id:pdf', value: 'p1' }], ['writer-agent']), labObs(undefined, '2026-11-03T13:58:00Z', 268, [PORTAL], []), portal()],
  ] as const) {
    expect((await runLab([stored], incoming, source)).report, what).toMatchObject({ possibleDuplicates: 1, merged: 0 });
  }
});

test('two candidates still flag', async () => {
  const stored = [labObs('srv-1', '2026-11-03T17:05:03Z', 268, [EHI_LAB]), labObs('srv-2', '2026-11-03T18:00:00Z', 268, [CCDA_LAB('a')])];
  expect((await runLab(stored, labObs(undefined, '2026-11-03T13:58:00Z', 268, [PORTAL], []), portal())).report).toMatchObject({ possibleDuplicates: 1, merged: 0 });
});

test('a later sync keeps the earlier time', async () => {
  const merged = labObs('srv-1', '2026-11-03T13:58:00Z', 268, [EHI_LAB, PORTAL], ['writer-importer'], '2026-11-04T00:00:00Z');
  const ehi: SourceInfo = { kind: 'ehi', file: 'ehi', date: '2026-11-10T00:00:00Z', writer: 'importer' };
  const { report, writes } = await runLab([merged], labObs(undefined, '2026-11-03T17:05:03Z', 268, [EHI_LAB], []), ehi, merged);
  expect(report).toMatchObject({ skipped: 1, updated: 0 });
  expect(writes.filter((w) => w.resourceType === 'Observation' && (w as Observation).effectiveDateTime !== '2026-11-03T13:58:00Z')).toEqual([]);
});

test('sameLabResult', () => {
  const a = labObs('srv-1', '2026-11-03T17:05:03Z', 268, [EHI_LAB]);
  const b = labObs(undefined, '2026-11-03T13:58:00Z', 268, [PORTAL]);
  expect(sameLabResult(a, b)).toBe(true);
  expect(sameLabResult(a, { ...b, valueQuantity: { value: 268, unit: 'mmol/L' } } as Resource)).toBe(false);
  expect(sameLabResult(a, { ...b, effectiveDateTime: '2026-11-04T13:58:00Z' } as Resource)).toBe(false);
  expect(sameLabResult(a, { ...b, category: [{ coding: [{ code: 'vital-signs' }] }] } as Resource)).toBe(false);
});

test('only a C-CDA import also looks for a patientless record by its stable identifier', async () => {
  for (const [source, expected] of [[src('2024-01-01'), true], [{ ...src('2024-01-01'), kind: 'pdf' } as SourceInfo, false]] as const) {
    const params: Record<string, string>[] = [];
    const client = {
      ...fake('search', new Error('unused')),
      searchOne: async (_t: string, p: Record<string, string>) => (params.push(p), undefined),
    } as unknown as MedplumClient;
    await importResources(client, one, source, 'p', 'h');
    expect(params.some((p) => 'subject:missing' in p), source.kind).toBe(expected);
  }
});

test('an id-less PractitionerRole whose practitioner is refused keys the same on every import: no duplicate', async () => {
  await onStore(async ({ client }) => {
    const p = await client.createResource({ resourceType: 'Patient' });
    const batch = () => [
      { resourceType: 'Practitioner', id: crypto.randomUUID(), notAField: true, name: [{ family: 'Refused' }] },
      { resourceType: 'Practitioner', id: crypto.randomUUID(), name: [{ family: 'Kept' }] },
    ].flatMap((doc) => [doc, { resourceType: 'PractitionerRole', id: crypto.randomUUID(), practitioner: { reference: `Practitioner/${doc.id}` } }]) as Resource[];
    const first = await importResources(client, batch(), src('2024-01-01'), p.id as string, 'h');
    expect(first.invalid).toBeGreaterThan(0);
    await importResources(client, batch(), src('2024-01-01'), p.id as string, 'h');
    await importResources(client, batch(), src('2024-01-01'), p.id as string, 'h');
    // One role per practitioner, however many imports (converter ids change every time).
    expect(await client.searchResources('PractitionerRole', {})).toHaveLength(first.invalid === 1 ? 2 : 1);
  });
});

test('mergeCopies: nested fields merge, arrays union, the newer wins a leaf, a placeholder never wins, extensions union by url', async () => {
  const { mergeCopies } = await import('../src/engine.ts');
  const ext = (date: string, more: object[] = []) => [{ url: 'urn:ga-server:ext:source-date', valueDateTime: date }, ...more];
  const older = { resourceType: 'Encounter', status: 'finished', class: { code: 'AMB' }, period: { start: '2020-01-02', end: '2020-01-05' },
    type: [{ text: 'a' }], extension: ext('2020-01-10', [{ url: 'urn:x:one', valueString: '1' }]) } as unknown as Resource;
  const newer = { resourceType: 'Encounter', status: 'unknown', class: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] },
    period: { start: '2020-01-03' }, type: [{ text: 'b' }], extension: ext('2020-02-01', [{ url: 'urn:x:two', valueString: '2' }]) } as unknown as Resource;
  for (const [a, b] of [[older, newer], [newer, older]]) {
    const m = mergeCopies(a as never, b as never) as unknown as Record<string, unknown>;
    expect(m.status).toBe('finished');
    expect(m.class).toEqual({ code: 'AMB' });
    expect(m.period).toEqual({ start: '2020-01-03', end: '2020-01-05' });
    expect((m.type as unknown[]).length).toBe(2);
    expect((m.extension as { url: string; valueDateTime?: string }[]).map((e) => e.url).sort()).toEqual(['urn:ga-server:ext:source-date', 'urn:x:one', 'urn:x:two']);
    expect((m.extension as { url: string; valueDateTime?: string }[]).find((e) => e.url === 'urn:ga-server:ext:source-date')?.valueDateTime).toBe('2020-02-01');
  }
});

test('a hospital or PDF result that takes over an Apple copy is no longer tagged Apple: lab readers see it', async () => {
  const { eachObservation } = await import('../src/labs.ts');
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const obs = (id: string) => ({ resourceType: 'Observation', id, status: 'final', subject: { reference: `Patient/${pid}` }, effectiveDateTime: '2024-03-01T08:00:00Z',
      category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }], code: { coding: [{ system: 'http://loinc.org', code: '2345-7' }] },
      valueQuantity: { value: 95, unit: 'mg/dL', system: 'http://unitsofmeasure.org', code: 'mg/dL' } }) as Resource;
    await importResources(client, [{ ...obs('a1'), identifier: [{ system: 'urn:ga-server:id:apple-health', value: 'r1' }] } as Resource], { kind: 'apple-health', file: 'export.xml', date: '2024-03-02T00:00:00Z', writer: 'importer' }, pid, 'h1');
    await importResources(client, [obs('e1')], { kind: 'pdf', file: '/x/lab.pdf', date: '2024-03-05T00:00:00Z', writer: 'importer' }, pid, 'h2');
    const [o, ...more] = await client.searchResources('Observation', { subject: `Patient/${pid}` });
    expect(more).toHaveLength(0);
    expect(o.meta?.tag?.map((t) => t.code)).not.toContain('src-apple-health');
    let n = 0;
    await eachObservation(client, pid, (os) => { n += os.length; });
    expect(n).toBe(1);
  });
});

test("a portal update of an EHI record takes the portal's tag only: the newest Epic import stays the EHI one", async () => {
  const { currencyContext } = await import('../src/current.ts');
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const EP = { system: 'urn:oid:1.2.840.114350.1.13.999.2.7.2.798268', value: 'E1' };
    const med = { resourceType: 'MedicationRequest', id: 'a', status: 'active', intent: 'order', subject: { reference: `Patient/${pid}` }, medicationCodeableConcept: { text: 'amlodipine' } };
    await importResources(client, [{ ...med, identifier: [{ system: 'urn:ga-server:id:ehi:org-999', value: 'ORDER_MED|1' }, EP] } as Resource],
      { kind: 'ehi', file: '/x/ehi', org: 'org-999', date: '2024-01-01T00:00:00Z', writer: 'importer' } as SourceInfo, pid, 'h1');
    const at = '2026-11-01T00:00:00Z';
    await importResources(client, [{ ...med, id: 'p1', identifier: [{ system: 'urn:ga-server:id:smart:fhir.example', value: 'MedicationRequest/p1' }, EP], meta: { lastUpdated: '2026-10-01T00:00:00Z' }, dosageInstruction: [{ text: 'daily' }] } as Resource],
      { kind: 'smart', file: 'https://fhir.example/api', date: at, writer: 'importer', dateOf: (r: Resource) => r.meta?.lastUpdated, seenAt: at } as SourceInfo, pid, 'h2');
    const all = await client.searchResources('MedicationRequest', { subject: `Patient/${pid}` });
    expect(all).toHaveLength(1);
    expect(all[0].meta?.tag?.map((t) => t.code)).not.toContain('src-ehi');
    expect(currencyContext(all, []).newestImport).toBeLessThan(Date.parse('2026-10-01'));
  });
});

test("a file import updating a portal record keeps the portal's last-seen: the medication stays current", async () => {
  const { LAST_SEEN } = await import('../src/identity.ts');
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const med = { resourceType: 'MedicationRequest', id: 'p1', status: 'active', intent: 'order', subject: { reference: `Patient/${pid}` }, medicationCodeableConcept: { text: 'amlodipine' },
      identifier: [{ system: 'urn:ga-server:id:smart:fhir.example', value: 'MedicationRequest/p1' }] };
    const at = '2026-11-01T00:00:00Z';
    await importResources(client, [{ ...med, meta: { lastUpdated: '2026-10-01T00:00:00Z' } } as Resource],
      { kind: 'smart', file: 'https://fhir.example/api', date: at, writer: 'importer', dateOf: (r: Resource) => r.meta?.lastUpdated, seenAt: at } as SourceInfo, pid, 'h1');
    await importResources(client, [{ ...med, meta: { lastUpdated: '2026-10-15T00:00:00Z' }, dosageInstruction: [{ text: 'daily' }] } as Resource],
      { kind: 'fhir-export', file: '/x/export.json', date: '2026-10-20T00:00:00Z', writer: 'importer', dateOf: (r: Resource) => r.meta?.lastUpdated } as SourceInfo, pid, 'h2');
    const [m, ...more] = await client.searchResources('MedicationRequest', { subject: `Patient/${pid}` });
    expect(more).toHaveLength(0);
    expect((m as { dosageInstruction?: unknown[] }).dosageInstruction).toHaveLength(1); // the export's update was written
    expect(m.extension?.filter((e) => e.url === LAST_SEEN)).toEqual([{ url: LAST_SEEN, valueDateTime: at }]);
  });
});

test('last-seen only moves forward: a sync that started earlier but writes later never sets it back', async () => {
  const { LAST_SEEN } = await import('../src/identity.ts');
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const med = { resourceType: 'MedicationRequest', id: 'p1', status: 'active', intent: 'order', subject: { reference: `Patient/${pid}` }, medicationCodeableConcept: { text: 'amlodipine' },
      identifier: [{ system: 'urn:ga-server:id:smart:fhir.example', value: 'MedicationRequest/p1' }] };
    const sync = (seenAt: string): SourceInfo => ({ kind: 'smart', file: 'https://fhir.example/api', date: seenAt, writer: 'importer', dateOf: (r: Resource) => r.meta?.lastUpdated, seenAt } as SourceInfo);
    const lastSeen = async () => (await client.searchResources('MedicationRequest', { subject: `Patient/${pid}` }))[0].extension?.filter((e) => e.url === LAST_SEEN);
    const [early, late] = ['2026-11-01T00:00:00.000Z', '2026-11-01T00:05:00.000Z'];
    await importResources(client, [{ ...med, meta: { lastUpdated: '2026-10-01T00:00:00Z' } } as Resource], sync(late), pid, 'h1');
    await importResources(client, [{ ...med, meta: { lastUpdated: '2026-10-01T00:00:00Z' } } as Resource], sync(early), pid, 'h2'); // unchanged: keep
    expect(await lastSeen()).toEqual([{ url: LAST_SEEN, valueDateTime: late }]);
    await importResources(client, [{ ...med, meta: { lastUpdated: '2026-10-15T00:00:00Z' }, dosageInstruction: [{ text: 'daily' }] } as Resource], sync(early), pid, 'h3'); // changed: update
    expect(await lastSeen()).toEqual([{ url: LAST_SEEN, valueDateTime: late }]);
    // A stamp from a clock that ran fast (later than now) is not trusted: the next sync replaces it.
    const ahead = new Date(Date.now() + 365 * 86400_000).toISOString();
    await importResources(client, [{ ...med, meta: { lastUpdated: '2026-10-15T00:00:00Z' }, dosageInstruction: [{ text: 'daily' }] } as Resource], sync(ahead), pid, 'h4');
    await importResources(client, [{ ...med, meta: { lastUpdated: '2026-10-15T00:00:00Z' }, dosageInstruction: [{ text: 'daily' }] } as Resource], sync(late), pid, 'h5');
    expect(await lastSeen()).toEqual([{ url: LAST_SEEN, valueDateTime: late }]);
  });
});

test('a portal update follows the portal: an extension it no longer sends goes, its data-absent value is written', async () => {
  const ex = { resourceType: 'Encounter', id: 'srv-1', status: 'finished', class: { code: 'AMB' }, subject: { reference: 'Patient/p' },
    identifier: [{ system: 'urn:ga-server:id:smart:h', value: 'Encounter/1' }],
    extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: '2026-10-01T00:00:00Z' }, { url: 'urn:x:portal', valueString: 'old' }] } as Resource;
  const writes: Resource[] = [];
  const client = {
    searchResourcePages: async function* () {},
    readResource: async () => ({ resourceType: 'Patient', id: 'p', identifier: [] }),
    searchOne: async () => ex,
    searchResources: async () => [],
    updateResource: async (r: Resource) => (writes.push(r), r),
  } as unknown as MedplumClient;
  const incoming = { resourceType: 'Encounter', id: '1', status: 'finished', subject: { reference: 'Patient/p' }, identifier: [{ system: 'urn:ga-server:id:smart:h', value: 'Encounter/1' }],
    class: { extension: [{ url: 'http://hl7.org/fhir/StructureDefinition/data-absent-reason', valueCode: 'unknown' }] } } as Resource;
  await importResources(client, [incoming], { kind: 'smart', file: 'https://h/fhir', date: '2026-11-02T00:00:00Z', writer: 'importer' }, 'p', '');
  const w = writes.at(-1) as Resource & { class?: object; extension?: { url: string }[] };
  expect(w.extension?.map((e) => e.url)).not.toContain('urn:x:portal');
  expect(w.class).toEqual((incoming as Resource & { class?: object }).class);
});

test('an EHI or portal fill: an incoming field set to undefined is written as given (only C-CDA merges skip it)', () => {
  const ex = { resourceType: 'Observation', status: 'final', referenceRange: [{ text: '1-2' }] } as Resource;
  for (const kind of ['ehi', 'smart'] as const) {
    const out = fillFrom(ex, { resourceType: 'Observation', status: 'final', referenceRange: undefined } as Resource, { kind } as SourceInfo);
    expect(JSON.parse(JSON.stringify(out)).referenceRange).toBeUndefined();
  }
});

test('mergeCopies: a CodeableConcept is one value (the newer wins whole); a less precise date never replaces a more precise one it contains', async () => {
  const { mergeCopies } = await import('../src/engine.ts');
  const sd = (d: string) => [{ url: 'urn:ga-server:ext:source-date', valueDateTime: d }];
  const a = { resourceType: 'Encounter', serviceType: { coding: [{ system: 's', code: 'CARD' }], text: 'Cardiology' },
    hospitalization: { dischargeDisposition: { coding: [{ system: 'd', code: 'home' }] } }, period: { start: '2022-01-01T09:00:00Z', end: '2022-01-01T10:00:00Z' }, extension: sd('2020-01-01') };
  const b = { resourceType: 'Encounter', serviceType: { coding: [{ system: 's', code: 'NEURO' }], text: 'Neurology' },
    hospitalization: { dischargeDisposition: { coding: [{ system: 'd', code: 'snf' }] } }, period: { start: '2022-01-01', end: '2022-01' }, extension: sd('2020-02-01') };
  for (const [x, y] of [[a, b], [b, a]]) {
    const m = mergeCopies(x as never, y as never) as unknown as Record<string, unknown>;
    expect(m.serviceType).toEqual(b.serviceType);
    expect(m.hospitalization).toEqual(b.hospitalization);
    expect(m.period).toEqual(a.period);
  }
  // A different day is not contained: the newer wins as before.
  expect((mergeCopies(a as never, { ...b, period: { start: '2022-01-02' } } as never) as unknown as { period: object }).period).toEqual({ start: '2022-01-02', end: '2022-01-01T10:00:00Z' });
});

test('a source name that differs only in format is no conflict; a different spelling is', async () => {
  await onStore(async ({ client }) => {
    const p = await client.createResource({ resourceType: 'Patient', name: [{ use: 'usual', family: 'Synthetic', given: ['Testa'] }, { use: 'nickname', family: 'Synthetic', given: ['Tess'] }] });
    const sp = (name: Patient['name']): Resource => ({ resourceType: 'Patient', id: 'src-demo', name });
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await importResources(client, [sp([{ use: 'official', text: 'Testa Synthetic', family: 'SYNTHETIC', given: ['Testa'] }])], src('2024-01-01'), p.id as string, 'h');
      expect(err).not.toHaveBeenCalledWith('patient demographic conflict: name');
      // A former name (marked old, or its period ended) and an empty entry are not compared.
      await importResources(client, [sp([{ use: 'official', family: 'Synthetic', given: ['Testa'] }, { use: 'old', family: 'Formerly', given: ['Testa'] }, { family: 'Before', given: ['Testa'], period: { end: '2001-01-01' } }, {}])], src('2024-01-01'), p.id as string, 'h');
      expect(err).not.toHaveBeenCalledWith('patient demographic conflict: name');
      await importResources(client, [sp([{ use: 'official', family: 'Synthetic', given: ['Tessa'] }])], src('2024-01-01'), p.id as string, 'h');
      expect(err).toHaveBeenCalledWith('patient demographic conflict: name');
    } finally {
      err.mockRestore();
    }
  });
});
