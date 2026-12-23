// A sync downloads a note or report body only when GA does not already hold it for that version of the record
// (synthetic mock portal, a throwaway store).
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DocumentReference, Resource } from '@medplum/fhirtypes';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { SRC_DATE, TAG } from '../src/identity.ts';
import { saveSecret, writeApp } from '../src/smart/store.ts';
import type { SourceRec } from '../src/smart/store.ts';
import { bodiesHeld, syncSource } from '../src/smart/sync.ts';
import { serveFixtures, startMock } from './smart/mock-server.ts';
import type { MockSmart } from './smart/mock-server.ts';
import { tempStore, type TempStore } from './temp-store.ts';

const P = 'synthetic-patient-1';
let m: MockSmart, s: TempStore;
const oldConfig = process.env.GA_CONFIG;
beforeAll(async () => { m = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } }); s = await tempStore(); });
afterAll(async () => { await m.close(); await s.close(); process.env.GA_CONFIG = oldConfig; });

// Without lastUpdated (Epic notes and reports) a sync dates its copy by the sync time, so it replaces the stored note: the bodies are
// downloaded again, and the stored note must never end up with a hospital link where its body was.
it.each([[false, 'mock'], [true, 'mock-no-lastupdated']])('a second sync keeps every note body stored; with lastUpdated it downloads none (no lastUpdated: %s)', async (noLastUpdated, key) => {
  const { requests } = serveFixtures(m, { noLastUpdated });
  const pid = (await s.client.createResource({ resourceType: 'Patient', name: [{ family: 'Synthetic' }] })).id!;
  writeFileSync(join(s.dir, 'config.json'), JSON.stringify({ store: 'sqlite', storeUrl: s.base, patientId: pid, terminologyLookup: false }));
  process.env.GA_CONFIG = join(s.dir, 'config.json');
  const dir = mkdtempSync(join(tmpdir(), 'ga-sync-bodies-'));
  writeApp(dir, { clientId: 'synthetic-client' });
  const src: SourceRec = { key, name: 'Mock', fhirBase: m.fhirBase, patient: P, enabledTypes: ['DocumentReference'] };
  saveSecret(dir, src.key, { access_token: m.grant(), expires_at: Date.now() + 3_600_000, patient: P });
  const docs = async () => (await s.client.searchResources('DocumentReference', { subject: `Patient/${pid}`, _count: '100' }, { cache: 'no-cache' }))
    .filter((d) => ['doc-html', 'doc-rtf', 'doc-pdf'].some((id) => d.identifier?.some((i) => i.value === `DocumentReference/${id}`))) as DocumentReference[];
  const bodies = ['/fhir/Binary/n1', '/fhir/Binary/n2', '/fhir/Binary/p1'];
  const fetched = () => requests.filter((r) => bodies.includes(r));

  expect((await syncSource(s.client, dir, src, pid, { now: new Date(Date.now() - 60_000) })).status).toBe('active');
  expect(fetched().sort()).toEqual(bodies);
  const first = await docs();
  expect(first).toHaveLength(3);
  for (const d of first) expect(d.content[0].attachment.data ?? d.content[0].attachment.url).toMatch(/^(?!http)/); // a body GA holds

  requests.length = 0;
  expect((await syncSource(s.client, dir, src, pid, { now: new Date() })).status).toBe('active');
  const second = await docs();
  for (const d of second) expect(d.content[0].attachment.data ?? d.content[0].attachment.url).toMatch(/^(?!http)/);
  if (noLastUpdated) return expect(fetched().sort()).toEqual(bodies);
  expect(fetched()).toEqual([]);
  expect(second.map((d) => [d.id, d.meta?.versionId, d.content[0].attachment]).sort()).toEqual(first.map((d) => [d.id, d.meta?.versionId, d.content[0].attachment]).sort());
});

const doc = (id: string, lastUpdated: string, url = 'Binary/x'): Resource =>
  ({ resourceType: 'DocumentReference', id, meta: { lastUpdated }, status: 'current', content: [{ attachment: { url } }] }) as Resource;
const stored = (id: string, date: string, attachment: object, tags = ['src-smart']): Resource => ({
  resourceType: 'DocumentReference', id: `ga-${id}`, status: 'current', content: [{ attachment }],
  identifier: [{ system: 'urn:ga-server:id:smart:mock', value: `DocumentReference/${id}` }],
  extension: [{ url: SRC_DATE, valueDateTime: date }], meta: { tag: tags.map((code) => ({ system: TAG, code })) },
}) as Resource;

it('bodiesHeld: only a hospital copy of the same version whose every attachment GA holds', async () => {
  const T = '2026-09-01T11:00:00Z', T2 = '2026-09-02T11:00:00Z';
  const held = [
    stored('same', T, { data: 'eA==' }),
    stored('same-bin', T, { url: 'Binary/abc' }),
    stored('older', T, { data: 'eA==' }),
    stored('url-only', T, { url: 'https://h.example/fhir/Binary/x' }),
    stored('apple', T, { data: 'eA==' }, ['src-apple-clinical']),
  ];
  const queries: URLSearchParams[] = [];
  const client = { searchResources: async (_t: string, q: URLSearchParams) => (queries.push(q), held) } as never;
  const incoming = [doc('same', T), doc('same-bin', '2026-09-01T11:00:00.000Z'), doc('older', T2), doc('url-only', T), doc('apple', T), doc('new', T)];
  const got = await bodiesHeld(client, { key: 'mock' } as SourceRec, 'p')(incoming);
  expect([...got].sort()).toEqual(['DocumentReference/same', 'DocumentReference/same-bin']);
  expect(queries[0].get('identifier')).toContain('urn:ga-server:id:smart:mock|DocumentReference/same');
  expect(queries[0].get('subject')).toBe('Patient/p');
});

it('bodiesHeld looks records up 50 at a time per type and counts the hits of every batch', async () => {
  const T = '2026-09-01T11:00:00Z';
  const incoming = [...Array.from({ length: 120 }, (_, i) => doc(`d${i}`, T)), { ...doc('r0', T), resourceType: 'DiagnosticReport' } as Resource];
  const queries: [string, string[]][] = [];
  const client = {
    searchResources: async (t: string, q: URLSearchParams) => {
      const ids = q.get('identifier')!.split(',').map((x) => x.split('|')[1]);
      queries.push([t, ids]);
      return ids.map((v) => ({ ...stored(v.split('/')[1], T, { data: 'eA==' }), resourceType: t, identifier: [{ system: 'urn:ga-server:id:smart:mock', value: v }] }));
    },
  } as never;
  const got = await bodiesHeld(client, { key: 'mock' } as SourceRec, 'p')(incoming);
  expect(queries.map(([t, ids]) => [t, ids.length])).toEqual([['DocumentReference', 50], ['DocumentReference', 50], ['DocumentReference', 20], ['DiagnosticReport', 1]]);
  expect(got.size).toBe(121);
});
