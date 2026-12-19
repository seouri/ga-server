import { expect, test } from 'vitest';
import type { AllergyIntolerance, Endpoint, MedicationStatement, Observation, Resource } from '@medplum/fhirtypes';
import { currency, currencyContext, explain } from '../src/current.ts';

const T1 = '2026-11-01T00:00:00Z';
const T0 = '2026-10-01T00:00:00Z';
const ep = (key: string, last: string, types = 'MedicationRequest,MedicationStatement,Condition'): Endpoint => ({
  resourceType: 'Endpoint',
  status: 'active',
  connectionType: { code: 'hl7-fhir-rest' },
  payloadType: [{ text: 'x' }],
  address: 'https://x.example/fhir',
  identifier: [{ system: 'urn:ga-server:id:smart-source', value: key }],
  extension: [{ url: 'urn:ga-server:ext:smart-last-success', valueDateTime: last }, { url: 'urn:ga-server:ext:smart-enabled-types', valueString: types }],
});
const med = (o: { seen?: string; date?: string; keys?: string[]; status?: 'active' | 'stopped'; tag?: string }): MedicationStatement => ({
  resourceType: 'MedicationStatement',
  status: o.status ?? 'active',
  medicationCodeableConcept: { text: 'm' },
  subject: { reference: 'Patient/p' },
  identifier: (o.keys ?? []).map((k) => ({ system: `urn:ga-server:id:smart:${k}`, value: 'MedicationRequest/1' })),
  ...(o.tag && { meta: { tag: [{ system: 'urn:ga-server:tag', code: o.tag }] } }),
  extension: [
    ...(o.seen ? [{ url: 'urn:ga-server:ext:last-seen', valueDateTime: o.seen }] : []),
    ...(o.date ? [{ url: 'urn:ga-server:ext:source-date', valueDateTime: o.date }] : []),
  ],
});
const ctx = currencyContext([], [ep('a', T1), ep('b', T0)]);

test('last-seen equal to endpoint last success is current', () => {
  expect(currency(med({ seen: T1, keys: ['a'] }), ctx)).toBe('current');
});
// Sync stamps records before it writes the Endpoint: a sync dying in between leaves last-seen after last-success.
test('last-seen after endpoint last success is current; a source with no last success confirms nothing', () => {
  expect(currency(med({ seen: '2026-11-02T00:00:00Z', keys: ['a'] }), ctx)).toBe('current');
  expect(currency(med({ seen: T1, keys: ['never'] }), ctx)).toBe('unconfirmed');
});
test('older last-seen is unconfirmed', () => {
  expect(currency(med({ seen: T0, keys: ['a'] }), ctx)).toBe('unconfirmed');
});
// Several linked sources: last-seen must be at or after the newest one's last success.
test('several sources: the newest sync decides', () => {
  expect(currency(med({ seen: T1, keys: ['a', 'b'] }), ctx)).toBe('current');
  // b listed it at T0 and broke; a synced at T1 without it: equality with the stale b must not confirm it.
  expect(currency(med({ seen: T0, keys: ['a', 'b'] }), ctx)).toBe('unconfirmed');
});
// Source a dropped it (a synced after last-seen); a stale linked source b (older last success) must not confirm it.
test('a stale linked source does not confirm a record its active source dropped', () => {
  expect(currency(med({ seen: '2026-10-15T00:00:00Z', keys: ['a', 'b'] }), ctx)).toBe('unconfirmed');
  expect(currency(med({ seen: '2026-11-02T00:00:00Z', keys: ['a', 'b'] }), ctx)).toBe('current');
  // A linked key that never synced (no Endpoint) has no say; with no synced key at all nothing confirms it.
  expect(currency(med({ seen: '2026-11-02T00:00:00Z', keys: ['a', 'never'] }), ctx)).toBe('current');
  expect(currency(med({ seen: '2026-10-15T00:00:00Z', keys: ['a', 'never'] }), ctx)).toBe('unconfirmed');
});
test('no last-seen: source-date vs newest import', () => {
  expect(currency(med({ date: T1 }), ctx)).toBe('current');
  expect(currency(med({ date: T0 }), ctx)).toBe('unconfirmed');
});
test('same calendar day is not older; the day before is', () => {
  const c = currencyContext([med({ date: '2026-11-04T18:00:00Z', tag: 'src-ehi' })], []);
  expect(currency(med({ date: '2026-11-04T03:00:00Z' }), c)).toBe('current');
  expect(currency(med({ date: '2026-11-03T23:59:00Z' }), c)).toBe('unconfirmed');
});
test('newest import also counts tagged resources', () => {
  const c = currencyContext([med({ date: '2026-12-01T00:00:00Z', tag: 'src-ehi' })], [ep('a', T1)]);
  expect(currency(med({ date: T1 }), c)).toBe('unconfirmed');
});
test('a portal sync raises the cutoff only for the types it syncs; its medication list covers MedicationStatement too', () => {
  const labsOnly = currencyContext([], [ep('a', T1, 'Observation')]);
  const allergy = { resourceType: 'AllergyIntolerance', clinicalStatus: { coding: [{ code: 'active' }] }, patient: { reference: 'Patient/p' }, extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: T0 }] } as AllergyIntolerance;
  expect(currency(allergy, labsOnly)).toBe('current');
  expect(currency(med({ date: T0 }), labsOnly)).toBe('current');
  expect(currency(med({ date: T0 }), currencyContext([], [ep('a', T1, 'MedicationRequest')]))).toBe('unconfirmed');
  expect(currency(allergy, currencyContext([], [ep('a', T1, 'MedicationRequest')]))).toBe('current');
  // A portal record's own date is no whole-record import.
  expect(currency(med({ date: T0 }), currencyContext([med({ date: T1, tag: 'src-smart' })], []))).toBe('current');
});
test('inactive and uncovered types are undefined', () => {
  expect(currency(med({ status: 'stopped', seen: T1, keys: ['a'] }), ctx)).toBeUndefined();
  const o: Observation = { resourceType: 'Observation', status: 'final', code: { text: 'x' } };
  expect(currency(o, ctx)).toBeUndefined();
});

test('a C-CDA planned MedicationRequest is not active; a portal one with the same intent still is', () => {
  const req = (code: string) => ({ resourceType: 'MedicationRequest', status: 'active', intent: 'plan', subject: { reference: 'Patient/p' }, medicationCodeableConcept: { text: 'm' },
    meta: { tag: [{ system: 'urn:ga-server:tag', code }] } }) as Resource;
  expect(currency(req('src-ccda'), ctx)).toBeUndefined();
  expect(currency(req('src-smart'), ctx)).toBe('current');
});
// A linked portal that no longer syncs medications (labs only now) has no say over one that still lists the medication.
test('a linked source without this record type enabled does not make it unconfirmed', () => {
  const c = currencyContext([], [ep('a', '2026-11-03T00:00:00Z', 'Observation'), ep('b', T1)]);
  expect(currency(med({ seen: T1, keys: ['a', 'b'] }), c)).toBe('current');
  expect(currency(med({ seen: T0, keys: ['a', 'b'] }), c)).toBe('unconfirmed'); // b synced after it and dropped it
});

// GA's advice when a portal refuses MedicationRequest is to sync without it: its MedicationRequests can no longer be confirmed,
// and the reason must say GA stopped asking, not that the portal stopped returning them.
test('a portal that no longer syncs a record\'s exact type (MedicationStatement does not stand in for MedicationRequest) has no say', () => {
  const c = currencyContext([], [ep('a', T1, 'MedicationStatement,Condition')]);
  const r = { ...med({ seen: T0, keys: ['a'] }), resourceType: 'MedicationRequest', intent: 'order' } as unknown as Resource;
  expect(explain(r, c)).toEqual({ currency: 'unconfirmed', reason: 'GA no longer syncs this list from the hospital portal (last returned 2026-10-01); it cannot be confirmed' });
});

test('isActive: a problem that recurred or relapsed is active (FHIR: kinds of active)', async () => {
  const { isActive } = await import('../src/current.ts');
  const c = (code: string) => ({ resourceType: 'Condition', clinicalStatus: { coding: [{ code }] }, subject: {} }) as Resource;
  expect(['active', 'recurrence', 'relapse', 'resolved', 'inactive', 'remission'].map((s) => isActive(c(s)))).toEqual([true, true, true, false, false, false]);
});
