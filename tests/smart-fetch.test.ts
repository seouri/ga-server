import { createHash } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DiagnosticReport, DocumentReference, Encounter, MedicationRequest, Observation, Patient, Resource } from '@medplum/fhirtypes';
import { fetchAll, mapForGa } from '../src/smart/fetch.ts';
import { sourceKey } from '../src/smart/auth.ts';
import { GaError } from '../src/config.ts';
import { walkReferences } from '../src/patient.ts';
import { serveFixtures, startMock } from './smart/mock-server.ts';
import type { MockSmart } from './smart/mock-server.ts';

const P = 'synthetic-patient-1';
let m: MockSmart;
let requests: string[];
let token: string;

beforeAll(async () => {
  m = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
  ({ requests } = serveFixtures(m));
  token = m.grant();
});
afterAll(() => m.close());

const keys = (rs: Resource[]) => rs.map((r) => `${r.resourceType}/${r.id}`).sort();
const find = <T extends Resource>(rs: Resource[], key: string) => rs.find((r) => `${r.resourceType}/${r.id}` === key) as T;
const text = (d: DocumentReference) => Buffer.from(d.content[0].attachment.data ?? '', 'base64').toString('utf8');

// Reports whose presentedForm points at Binary ids; the broken ones answer with bad().
const reportsMock = async (ids: [string, string, string?][], bad: (res: ServerResponse) => void, opts: Parameters<typeof fetchAll>[4] = {}) => {
  const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
  const { requests: reqs } = serveFixtures(m2);
  m2.route('/fhir/metadata', (_q, res) =>
    void res.end(JSON.stringify({ resourceType: 'CapabilityStatement', rest: [{ resource: [{ type: 'DiagnosticReport', interaction: [{ code: 'search-type' }], searchParam: [{ name: 'patient' }] }] }] })),
  );
  const dr = (id: string, bin: string, lastUpdated?: string) => ({ resourceType: 'DiagnosticReport', id, ...(lastUpdated && { meta: { lastUpdated } }), status: 'final', code: { text: 'X-ray' }, subject: { reference: `Patient/${P}` }, presentedForm: [{ contentType: 'text/html', url: `Binary/${bin}` }] });
  m2.route('/fhir/DiagnosticReport', (_q, res) => void res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: ids.map(([id, bin, lu]) => ({ resource: dr(id, bin, lu) })) })));
  const broken: string[] = [];
  m2.route('/fhir/Binary/broken', (_q, res, url) => { broken.push(url.pathname); bad(res); });
  for (const i of [1, 2, 3, 4]) m2.route(`/fhir/Binary/broken${i}`, (_q, res, url) => { broken.push(url.pathname); bad(res); });
  try {
    return { got: await fetchAll(m2.fhirBase, m2.grant(), P, ['DiagnosticReport'], opts), broken, reqs };
  } finally {
    await m2.close();
  }
};

describe('fetchAll', () => {
  it('fetches every patient-scoped type, all pages, de-duplicated, with referenced Medications and Binaries', async () => {
    const { resources, byType, skipped } = await fetchAll(m.fhirBase, token, P);
    expect(keys(resources)).toEqual(
      [
        'Condition/cond-dx', 'Condition/cond-pl',
        'DocumentReference/doc-ccd', 'DocumentReference/doc-html', 'DocumentReference/doc-pdf', 'DocumentReference/doc-rtf',
        'Encounter/enc1', 'Medication/med1', 'MedicationRequest/mr1',
        'Observation/both1', 'Observation/lab1', 'Observation/lab2', 'Observation/lab3', 'Observation/vs1',
        `Patient/${P}`,
      ].sort(),
    );
    expect(requests).toContain(`/fhir/Observation?patient=${P}&category=laboratory&_page=2`);
    expect(byType).toEqual({ Condition: 2, DocumentReference: 4, Encounter: 1, Medication: 1, MedicationRequest: 1, Observation: 5, Patient: 1 });
    expect(skipped).toEqual({ 'Observation:exam': 'HTTP 400', 'Condition:health-concern': 'HTTP 400' });
    expect(requests.some((r) => r.startsWith('/fhir/Practitioner') || r.startsWith('/fhir/Immunization') || r.startsWith('/fhir/Specimen'))).toBe(false);
    expect(requests).toContain(`/fhir/CarePlan?patient=${P}&category=38717003`); // Epic: CarePlan search needs a category
    const html = find<DocumentReference>(resources, 'DocumentReference/doc-html');
    expect(text(html)).toContain('Synthetic follow-up note &amp; plan.');
  });

  it('intersects with the enabled types and always includes the Patient', async () => {
    const { resources } = await fetchAll(m.fhirBase.replace('http://127.0.0.1', 'HTTP://127.0.0.1'), token, P, ['Condition']);
    expect(keys(resources)).toEqual(['Condition/cond-dx', 'Condition/cond-pl', `Patient/${P}`]);
  });

  it('fails on a bad token', async () => {
    await expect(fetchAll(m.fhirBase, 'at-bogus', P)).rejects.toThrow('HTTP 401');
  });

  it('reports a non-JSON body without echoing it', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    serveFixtures(m2);
    m2.route('/fhir/Encounter', (_q, res) => {
      res.writeHead(200, { 'content-type': 'application/fhir+json' });
      res.end('<html>synthetic secret note text</html>');
    });
    const err = await fetchAll(m2.fhirBase, m2.grant(), P, ['Encounter']).catch((e: Error) => e);
    await m2.close();
    expect((err as Error).message).toBe('Encounter: invalid JSON');
  });

  it('never sends the token to a next link on another origin', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    serveFixtures(m2);
    m2.route('/fhir/Encounter', (_q, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', link: [{ relation: 'next', url: 'https://elsewhere.example/fhir/Encounter?page=2' }], entry: [] }));
    });
    await expect(fetchAll(m2.fhirBase, m2.grant(), P, ['Encounter'])).rejects.toThrow('next link');
    await m2.close();
  });

  it('a server error on a list\'s first page skips that list; the other lists still arrive (Oracle\'s sandbox answers 504 for some)', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    serveFixtures(m2);
    m2.route('/fhir/Encounter', (_q, res) => void res.writeHead(504).end());
    try {
      const got = await fetchAll(m2.fhirBase, m2.grant(), P, ['Encounter', 'Observation']);
      expect(got.skipped.Encounter).toBe('HTTP 504');
      expect(got.resources.some((r) => r.resourceType === 'Observation')).toBe(true);
    } finally {
      await m2.close();
    }
  });

  it('a server error on a later page skips the whole list, dropping its earlier pages (never a list cut short)', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    serveFixtures(m2);
    m2.route('/fhir/Encounter', (_q, res, url) => {
      if (url.searchParams.get('p') === '2') return void res.writeHead(504).end();
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', link: [{ relation: 'next', url: `${m2.fhirBase}/Encounter?p=2` }],
        entry: [{ resource: { resourceType: 'Encounter', id: 'e-page1', status: 'finished', class: { code: 'AMB' }, subject: { reference: `Patient/${P}` } } }] }));
    });
    try {
      const got = await fetchAll(m2.fhirBase, m2.grant(), P, ['Encounter', 'Observation']);
      expect(got.skipped.Encounter).toBe('HTTP 504');
      expect(got.resources.some((r) => r.resourceType === 'Encounter')).toBe(false);
      expect(got.resources.some((r) => r.resourceType === 'Observation')).toBe(true);
    } finally {
      await m2.close();
    }
  });

  // Oracle pages 10 records by default; a first sync of thousands of notes took over 40 minutes in its sandbox.
  it('pageSize asks every list search for that many per page', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    const { requests } = serveFixtures(m2);
    try {
      await fetchAll(m2.fhirBase, m2.grant(), P, ['Encounter', 'Observation'], { pageSize: 100 });
      const searches = requests.filter((u) => /\/fhir\/(Encounter|Observation)\?/.test(u));
      expect(searches.length).toBeGreaterThan(1);
      for (const u of searches) expect(new URL(u, m2.fhirBase).searchParams.get('_count')).toBe('100');
    } finally {
      await m2.close();
    }
  });

  it('asks for the token before each request, so a sync longer than one token (Oracle: 570 s) keeps going', async () => {
    let calls = 0;
    const got = await fetchAll(m.fhirBase, async () => (calls++, m.grant()), P, ['Encounter', 'Observation']);
    expect(got.resources.length).toBeGreaterThan(1);
    expect(calls).toBeGreaterThan(2); // metadata, Patient and each search
  });

  // Token refreshes now happen mid-fetch: a refused refresh (the person revoked access) is not a body download hiccup.
  it('a token refresh refused while bodies download fails the fetch instead of deferring the record', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    serveFixtures(m2);
    m2.route('/fhir/metadata', (_q, res) =>
      void res.end(JSON.stringify({ resourceType: 'CapabilityStatement', rest: [{ resource: [{ type: 'DiagnosticReport', interaction: [{ code: 'search-type' }], searchParam: [{ name: 'patient' }] }] }] })),
    );
    m2.route('/fhir/DiagnosticReport', (_q, res) => void res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: [{ resource: { resourceType: 'DiagnosticReport', id: 'dr1', status: 'final', code: { text: 'X-ray' }, subject: { reference: `Patient/${P}` }, presentedForm: [{ contentType: 'text/html', url: 'Binary/n1' }] } }] })));
    let calls = 0; // metadata, Patient, the search, then the Binary
    const token = async () => { if (++calls > 3) throw new GaError('invalid_grant'); return m2.grant(); };
    try {
      await expect(fetchAll(m2.fhirBase, token, P, ['DiagnosticReport'])).rejects.toThrow('invalid_grant');
    } finally {
      await m2.close();
    }
  });

  it('a failed later page or a 429 fails the fetch instead of dropping the type', async () => {
    for (const [status, page] of [[404, 2], [429, 2], [429, 1]] as const) {
      const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
      serveFixtures(m2);
      m2.route('/fhir/Encounter', (_q, res, url) => {
        if (page === 1 || url.searchParams.get('p') === '2') return void res.writeHead(status).end();
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', link: [{ relation: 'next', url: `${m2.fhirBase}/Encounter?p=2` }], entry: [] }));
      });
      const err = await fetchAll(m2.fhirBase, m2.grant(), P, ['Encounter']).catch((e: Error) => e);
      await m2.close();
      expect((err as Error).message, `${status} on page ${page}`).toBe(`Encounter: HTTP ${status}`);
    }
  });

  it('follows a HAPI-style next link on the base itself (<base>?_getpages=...)', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    serveFixtures(m2);
    const bundle = (link: object[], id: string) =>
      JSON.stringify({ resourceType: 'Bundle', type: 'searchset', link, entry: [{ resource: { resourceType: 'Encounter', id, status: 'finished' } }] });
    m2.route('/fhir/Encounter', (_q, res) => void res.end(bundle([{ relation: 'next', url: `${m2.fhirBase}?_getpages=p2&_getpagesoffset=1` }], 'enc-p1')));
    m2.route('/fhir', (q, res) => void (m2.authorized(q) ? res.end(bundle([], 'enc-p2')) : res.writeHead(401).end()));
    const got = await fetchAll(m2.fhirBase, m2.grant(), P, ['Encounter']);
    await m2.close();
    expect(got.byType.Encounter).toBe(2);
  });

  it('downloads a DiagnosticReport presentedForm Binary like a note body', async () => {
    const m2 = await startMock({ clientId: 'synthetic-client', jwks: { keys: [] } });
    serveFixtures(m2);
    m2.route('/fhir/metadata', (_q, res) =>
      void res.end(JSON.stringify({ resourceType: 'CapabilityStatement', rest: [{ resource: [{ type: 'DiagnosticReport', interaction: [{ code: 'search-type' }], searchParam: [{ name: 'patient' }] }] }] })),
    );
    const dr = { resourceType: 'DiagnosticReport', id: 'dr1', status: 'final', code: { text: 'X-ray' }, subject: { reference: `Patient/${P}` }, presentedForm: [{ contentType: 'text/html', url: `${m2.fhirBase}/Binary/n1` }] };
    m2.route('/fhir/DiagnosticReport', (_q, res) => void res.end(JSON.stringify({ resourceType: 'Bundle', type: 'searchset', entry: [{ resource: dr }] })));
    const got = await fetchAll(m2.fhirBase, m2.grant(), P, ['DiagnosticReport']);
    await m2.close();
    const a = find<DiagnosticReport>(got.resources, 'DiagnosticReport/dr1').presentedForm?.[0];
    expect(Buffer.from(a?.data ?? '', 'base64').toString('utf8')).toContain('Synthetic follow-up note');
    const out = mapForGa(got.resources, { key: sourceKey(m2.fhirBase), name: 'x', fhirBase: m2.fhirBase }).resources;
    expect(find<DiagnosticReport>(out, 'DiagnosticReport/dr1').presentedForm?.[0].contentType).toBe('text/plain; charset=utf-8');
  });

  // A body that fails for now (5xx, bad JSON) defers its record: left out of this sync (the stored copy stays), retried next time.
  // A 404 is permanent: the record comes url-only, as before. The rest of the sync goes on either way.
  it('a transient Binary failure defers its record; a 404 keeps it url-only', async () => {
    const e500 = (res: ServerResponse) => void res.writeHead(500).end();
    const badJson = (res: ServerResponse) => { res.writeHead(200, { 'content-type': 'application/fhir+json' }); res.end('{not json'); };
    const e429 = (res: ServerResponse) => void res.writeHead(429).end('slow down');
    const e408 = (res: ServerResponse) => void res.writeHead(408).end();
    for (const bad of [e500, badJson, e429, e408]) {
      const { got } = await reportsMock([['dr1', 'broken'], ['dr2', 'n1']], bad);
      expect(got.skipped.Binary).toMatch(/^1 deferred/);
      expect(keys(got.resources)).not.toContain('DiagnosticReport/dr1');
      expect(find<DiagnosticReport>(got.resources, 'DiagnosticReport/dr2').presentedForm?.[0].data).toBeTruthy();
    }
    const { got } = await reportsMock([['dr1', 'broken'], ['dr2', 'n1']], (res) => void res.writeHead(404).end());
    expect(got.skipped.Binary).toBe('1 failed, last HTTP 404');
    expect(find<DiagnosticReport>(got.resources, 'DiagnosticReport/dr1').presentedForm?.[0].data).toBeUndefined();
  });

  it('an empty body, a Binary without data or a JSON that is not a Binary defers its record', async () => {
    const answers = [
      (res: ServerResponse) => void res.writeHead(200, { 'content-type': 'application/pdf' }).end(),
      (res: ServerResponse) => void res.writeHead(200, { 'content-type': 'application/fhir+json' }).end(JSON.stringify({ resourceType: 'Binary', contentType: 'application/pdf' })),
      (res: ServerResponse) => void res.writeHead(200, { 'content-type': 'application/fhir+json' }).end(JSON.stringify({ resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'exception' }] })),
    ];
    for (const bad of answers) {
      const { got } = await reportsMock([['dr1', 'broken'], ['dr2', 'n1']], bad);
      expect(got.deferred).toEqual(['DiagnosticReport/dr1']);
      expect(keys(got.resources)).toContain('DiagnosticReport/dr2');
    }
  });

  it('downloads the newest bodies first (records without lastUpdated last)', async () => {
    const ids: [string, string, string?][] = [['dr-old', 'broken1', '2025-01-01T00:00:00Z'], ['dr-none', 'broken2'], ['dr-new', 'broken3', '2026-06-01T00:00:00Z']];
    const { broken } = await reportsMock(ids, (res) => void res.writeHead(404).end());
    expect(broken).toEqual(['/fhir/Binary/broken3', '/fhir/Binary/broken1', '/fhir/Binary/broken2']);
  });

  it('a record deferred in 3 syncs over at least a day comes url-only on the next failure; a success clears its count', async () => {
    const e500 = (res: ServerResponse) => void res.writeHead(500).end();
    const now = new Date('2026-06-02T12:00:00Z');
    const since = '2026-06-01T11:00:00.000Z'; // 25 h before now
    const third = await reportsMock([['dr1', 'broken'], ['dr2', 'n1']], e500, { now, deferrals: { 'DiagnosticReport/dr1': { n: 2, since }, 'DiagnosticReport/dr2': { n: 2, since } } });
    expect(third.got.deferred).toEqual(['DiagnosticReport/dr1']);
    expect(third.got.deferrals).toEqual({ 'DiagnosticReport/dr1': { n: 3, since } }); // dr2's body arrived: its count is gone
    const fourth = await reportsMock([['dr1', 'broken'], ['dr2', 'n1']], e500, { now, deferrals: third.got.deferrals });
    expect(fourth.got.deferred).toEqual([]);
    expect(fourth.got.deferrals).toEqual({});
    expect(find<DiagnosticReport>(fourth.got.resources, 'DiagnosticReport/dr1').presentedForm?.[0].data).toBeUndefined();
    expect(fourth.got.skipped.Binary).toMatch(/1 url-only after 3 deferrals/);
  });

  it('the cap needs a day: 5 deferrals within an hour still defer; an old-format count starts its day now', async () => {
    const e500 = (res: ServerResponse) => void res.writeHead(500).end();
    const now = new Date('2026-06-02T12:00:00Z');
    const since = '2026-06-02T11:00:00.000Z';
    const { got } = await reportsMock([['dr1', 'broken']], e500, { now, deferrals: { 'DiagnosticReport/dr1': { n: 5, since } } });
    expect(got.deferred).toEqual(['DiagnosticReport/dr1']);
    expect(got.deferrals).toEqual({ 'DiagnosticReport/dr1': { n: 6, since } });
    const old = await reportsMock([['dr1', 'broken']], e500, { now, deferrals: { 'DiagnosticReport/dr1': 3 } });
    expect(old.got.deferred).toEqual(['DiagnosticReport/dr1']);
    expect(old.got.deferrals).toEqual({ 'DiagnosticReport/dr1': { n: 4, since: now.toISOString() } });
  });

  it('retries records already deferred before newer ones', async () => {
    const ids: [string, string, string?][] = [['dr-new', 'broken1', '2026-06-01T00:00:00Z'], ['dr-old', 'broken2', '2025-01-01T00:00:00Z']];
    const { broken } = await reportsMock(ids, (res) => void res.writeHead(404).end(), { deferrals: { 'DiagnosticReport/dr-old': { n: 1, since: '2026-06-01T00:00:00.000Z' } } });
    expect(broken).toEqual(['/fhir/Binary/broken2', '/fhir/Binary/broken1']);
  });

  it('a body GA holds is not downloaded (the record arrives url-only); a failed lookup downloads them all', async () => {
    const ids: [string, string, string?][] = [['dr1', 'n1', '2026-06-01T00:00:00Z']];
    const skip = await reportsMock(ids, () => {}, { held: async () => new Set(['DiagnosticReport/dr1']) });
    expect(skip.reqs.filter((r) => r.startsWith('/fhir/Binary/n1'))).toEqual([]);
    expect((find<DiagnosticReport>(skip.got.resources, 'DiagnosticReport/dr1').presentedForm ?? [])[0].data).toBeUndefined();
    const down = await reportsMock(ids, () => {}, { held: async () => { throw new Error('store down'); } });
    expect(down.reqs.filter((r) => r.startsWith('/fhir/Binary/n1'))).toHaveLength(1);
  });

  it('a record behind the 3-failure stop is deferred without a request, its entry unchanged, never url-only', async () => {
    const now = new Date('2026-06-02T12:00:00Z');
    const old = { n: 3, since: '2026-05-01T00:00:00.000Z' };
    const d = { n: 1, since: '2026-06-02T00:00:00.000Z' };
    const ids: [string, string, string?][] = [['dr1', 'broken1', '2026-06-01T00:00:00Z'], ['dr2', 'broken2', '2026-06-01T00:00:00Z'], ['dr3', 'broken3', '2026-06-01T00:00:00Z'], ['dr-x', 'n1', '2025-01-01T00:00:00Z']];
    const deferrals = { 'DiagnosticReport/dr1': d, 'DiagnosticReport/dr2': d, 'DiagnosticReport/dr3': d, 'DiagnosticReport/dr-x': old };
    const { got, reqs } = await reportsMock(ids, (res) => void res.writeHead(503).end(), { now, deferrals });
    expect(reqs.filter((r) => r.startsWith('/fhir/Binary/n1'))).toEqual([]);
    expect(got.deferred).toContain('DiagnosticReport/dr-x');
    expect(got.deferrals['DiagnosticReport/dr-x']).toEqual(old);
    expect(got.skipped.Binary).not.toMatch(/url-only/);
  });

  it('a Binary endpoint down for good: every record still arrives (url-only) after enough syncs, none starved by the stop', async () => {
    const ids: [string, string, string?][] = ['broken', 'broken1', 'broken2', 'broken3', 'broken4'].map((b, i) => [`dr${i + 1}`, b, `2026-06-0${5 - i}T00:00:00Z`]);
    let deferrals: NonNullable<Parameters<typeof fetchAll>[4]>['deferrals'] = {};
    const arrived = new Set<string>();
    for (let s = 0; s < 12; s++) {
      const now = new Date(Date.parse('2026-06-10T00:00:00Z') + s * 12 * 3_600_000);
      const { got } = await reportsMock(ids, (res) => void res.writeHead(503).end(), { now, deferrals });
      for (const k of keys(got.resources)) if (k.startsWith('DiagnosticReport')) arrived.add(k);
      deferrals = got.deferrals;
    }
    expect([...arrived].sort()).toEqual(['DiagnosticReport/dr1', 'DiagnosticReport/dr2', 'DiagnosticReport/dr3', 'DiagnosticReport/dr4', 'DiagnosticReport/dr5']);
  });

  it('a JSON attachment that is not a FHIR resource is stored as bytes; unparseable fhir+json still defers', async () => {
    const asJson = (body: string, type = 'application/json') => (res: ServerResponse) => void res.writeHead(200, { 'content-type': type }).end(body);
    for (const body of ['{"note":"synthetic"}', 'not json at all']) {
      const { got } = await reportsMock([['dr1', 'broken']], asJson(body));
      expect(got.deferred).toEqual([]);
      expect(Buffer.from(find<DiagnosticReport>(got.resources, 'DiagnosticReport/dr1').presentedForm?.[0].data ?? '', 'base64').toString('utf8')).toBe(body);
    }
    const { got } = await reportsMock([['dr1', 'broken']], asJson('not json at all', 'application/fhir+json; charset=utf-8'));
    expect(got.deferred).toEqual(['DiagnosticReport/dr1']);
  });

  it('after 3 transient failures in a row, the rest of the bodies wait for the next sync', async () => {
    const ids: [string, string][] = [['dr1', 'broken1'], ['dr2', 'broken2'], ['dr3', 'broken3'], ['dr4', 'broken4'], ['dr5', 'n1']];
    const { got, broken, reqs } = await reportsMock(ids, (res) => void res.writeHead(503).end());
    expect(broken).toHaveLength(3);
    expect(reqs.filter((r) => r.startsWith('/fhir/Binary/n1'))).toEqual([]);
    expect(keys(got.resources).filter((k) => k.startsWith('DiagnosticReport'))).toEqual([]);
    expect(got.skipped.Binary).toMatch(/^5 deferred/);
  });
});

describe('mapForGa with deferred records', () => {
  it('dates a record 1 ms earlier only when it referenced a deferred record', () => {
    const base = 'https://fhir.example.org/api/FHIR/R4/';
    const proc = (id: string, report: string) => ({ resourceType: 'Procedure', id, meta: { lastUpdated: '2026-03-01T10:00:00.000Z' }, status: 'completed', code: { text: 'Biopsy' }, subject: { reference: 'Patient/p' }, report: [{ reference: report, display: 'Pathology' }] }) as Resource;
    const out = mapForGa([proc('pr1', 'DiagnosticReport/dr-deferred'), proc('pr2', 'DiagnosticReport/dr-gone'), { resourceType: 'Patient', id: 'p', meta: { lastUpdated: '2026-03-01T10:00:00.000Z' } } as Resource], { key: sourceKey(base), name: 'x', fhirBase: base }, new Set(['DiagnosticReport/dr-deferred'])).resources;
    expect(find(out, 'Procedure/pr1').meta?.lastUpdated).toBe('2026-03-01T09:59:59.999Z');
    expect(find(out, 'Procedure/pr2').meta?.lastUpdated).toBe('2026-03-01T10:00:00.000Z');
    expect(find(out, 'Patient/p').meta?.lastUpdated).toBe('2026-03-01T10:00:00.000Z');
  });

  it('fetchAll returns the deferred keys', async () => {
    const { got } = await reportsMock([['dr1', 'broken'], ['dr2', 'n1']], (res) => void res.writeHead(500).end());
    expect(got.deferred).toEqual(['DiagnosticReport/dr1']);
  });
});

describe('mapForGa report text', () => {
  it('makes a url-only report attachment absolute (a body that failed to download)', () => {
    const base = 'https://fhir.example.org/api/FHIR/R4/';
    const dr = { resourceType: 'DiagnosticReport', id: 'r0', status: 'final', code: { text: 'X-ray' }, presentedForm: [{ contentType: 'application/pdf', url: 'Binary/e1' }] } as DiagnosticReport;
    const out = mapForGa([dr], { key: sourceKey(base), name: 'x', fhirBase: base }).resources[0] as DiagnosticReport;
    expect(out.presentedForm?.[0].url).toBe('https://fhir.example.org/api/FHIR/R4/Binary/e1');
  });

  it('converts report html to text', () => {
    const base = 'https://fhir.example.org/api/FHIR/R4/';
    const dr = { resourceType: 'DiagnosticReport', id: 'r1', status: 'final', code: { text: 'X-ray' }, presentedForm: [{ contentType: 'text/html', data: Buffer.from('<p>Impression: normal</p>').toString('base64') }] } as DiagnosticReport;
    const out = mapForGa([dr], { key: sourceKey(base), name: 'x', fhirBase: base }).resources[0] as DiagnosticReport;
    expect(out.presentedForm?.[0].contentType).toBe('text/plain; charset=utf-8');
    expect(Buffer.from(out.presentedForm?.[0].data ?? '', 'base64').toString('utf8')).toBe('Impression: normal');
  });

  it('moves an inline report PDF to a pending binary', () => {
    const base = 'https://fhir.example.org/api/FHIR/R4/';
    const pdf = Buffer.from('%PDF-1.4 synthetic report');
    const dr = { resourceType: 'DiagnosticReport', id: 'r2', status: 'final', code: { text: 'CT' }, presentedForm: [{ contentType: 'application/pdf', title: 'CT report', data: pdf.toString('base64') }] } as DiagnosticReport;
    const { resources, binaries } = mapForGa([dr], { key: sourceKey(base), name: 'x', fhirBase: base });
    const a = (resources[0] as DiagnosticReport).presentedForm?.[0];
    expect(a?.data).toBeUndefined();
    expect(a?.title).toBe('CT report');
    expect(binaries).toHaveLength(1);
    expect(binaries[0].ref).toBe(a?.url);
    expect(binaries[0].contentType).toBe('application/pdf');
    expect(binaries[0].data.equals(pdf)).toBe(true);
    expect(a?.hash).toBe(createHash('sha1').update(pdf).digest('base64'));
  });
});

describe('mapForGa', () => {
  it('maps for the engine', async () => {
    const { resources: fetched } = await fetchAll(m.fhirBase, token, P);
    const src = { key: sourceKey(m.fhirBase), name: 'Synthetic Hospital', fhirBase: m.fhirBase, patient: P };
    const { resources, binaries } = mapForGa(fetched, src);
    const sys = `urn:ga-server:id:smart:${src.key}`;

    // Identifiers: SMART first, Epic OID kept.
    const cond = find<Resource & { identifier: { system: string; value: string }[] }>(resources, 'Condition/cond-pl');
    expect(cond.identifier).toEqual([
      { system: sys, value: 'Condition/cond-pl' },
      { system: 'urn:oid:1.2.840.114350.1.13.0.1.7.2.768076', value: 'SYN-PL-1' },
    ]);
    for (const r of resources) expect((r as { identifier: { system: string }[] }).identifier[0].system).toBe(sys);

    // meta: only lastUpdated.
    expect(find<Patient>(resources, `Patient/${P}`).meta).toEqual({ lastUpdated: '2026-10-01T12:00:00Z' });
    expect(find(resources, 'Medication/med1').meta).toBeUndefined();

    // References outside the batch: display-only, or dropped without a display; in-batch ones unchanged.
    const mr = find<MedicationRequest>(resources, 'MedicationRequest/mr1');
    expect(mr.requester).toEqual({ display: 'Synthetic Clinician, MD' });
    expect(mr.medicationReference).toEqual({ reference: 'Medication/med1', display: 'amlodipine 5 mg tablet' });
    const enc = find<Encounter>(resources, 'Encounter/enc1');
    expect(enc.serviceProvider).toBeUndefined();
    expect(enc.participant?.[0].individual).toEqual({ display: 'Synthetic Clinician, MD' });
    expect(find<Patient>(resources, `Patient/${P}`).managingOrganization).toBeUndefined();
    expect(find<Observation>(resources, 'Observation/lab1').encounter).toEqual({ reference: 'Encounter/enc1' });
    expect(find<Observation>(resources, 'Observation/lab1').performer).toEqual([{ display: 'Synthetic Lab' }]);
    expect(JSON.stringify(resources)).not.toMatch(/"reference":"(Practitioner|Organization)\//);

    // Cycles: Condition.encounter (child -> parent) stays; Encounter.diagnosis back to it becomes display-only.
    expect(find<Resource & { encounter: unknown }>(resources, 'Condition/cond-dx').encounter).toEqual({ reference: 'Encounter/enc1' });
    expect(enc.diagnosis).toEqual([{ condition: { display: 'Synthetic visit diagnosis' }, rank: 1 }]);
    expect(enc.reasonReference).toEqual([{ reference: 'Condition/cond-pl', display: 'Synthetic problem' }]); // no cycle: kept
    // No cycle left (the engine's topoSort walk).
    const byKey = new Map(resources.map((r) => [`${r.resourceType}/${r.id}`, r]));
    const state = new Map<Resource, string>();
    const visit = (r: Resource) => {
      if (state.get(r) === 'done') return;
      expect(state.get(r)).not.toBe('visiting');
      state.set(r, 'visiting');
      walkReferences(r, (ref) => {
        const dep = byKey.get(ref);
        if (dep && dep !== r) visit(dep);
        return undefined;
      });
      state.set(r, 'done');
    };
    resources.forEach(visit);

    // Notes: inline plain text, original type on the title.
    const html = find<DocumentReference>(resources, 'DocumentReference/doc-html').content[0].attachment;
    expect(html.contentType).toBe('text/plain; charset=utf-8');
    expect(html.title).toBe('Progress Note (original: text/html)');
    expect(html.url).toBeUndefined();
    expect(html.size).toBe(Buffer.from(html.data ?? '', 'base64').length);
    expect(html.hash).toBe(createHash('sha1').update(Buffer.from(html.data ?? '', 'base64')).digest('base64'));
    const htmlText = Buffer.from(html.data ?? '', 'base64').toString('utf8');
    expect(htmlText).toContain('Synthetic follow-up note & plan.');
    expect(htmlText).toContain('Patient tolerates the synthetic regimen <well>.');
    expect(htmlText).not.toMatch(/not text|color:red|<p>/);
    const rtf = find<DocumentReference>(resources, 'DocumentReference/doc-rtf').content[0].attachment;
    expect(rtf.title).toBe('RTF Note (original: text/rtf)');
    expect(Buffer.from(rtf.data ?? '', 'base64').toString('utf8')).toContain('Synthetic RTF progress note.');

    // PDF: never inline; a pending Binary upload whose ref is the attachment url.
    const pdf = find<DocumentReference>(resources, 'DocumentReference/doc-pdf').content[0].attachment;
    expect(pdf.data).toBeUndefined();
    expect(binaries.map((b) => b.contentType).sort()).toEqual(['application/pdf', 'application/xml']);
    const b = binaries.find((x) => x.ref === pdf.url)!;
    expect(b.contentType).toBe('application/pdf');
    expect(b.data.subarray(0, 8).toString()).toBe('%PDF-1.4');
    expect(pdf.title).toBe('Scanned Letter');
    expect(pdf.hash).toBe(createHash('sha1').update(b.data).digest('base64'));
    expect(pdf.size).toBe(b.data.length);

    // Input untouched.
    expect(find<DocumentReference>(fetched, 'DocumentReference/doc-pdf').content[0].attachment.data).toBeDefined();
  });

  it('treats a malformed absolute reference as unresolvable instead of throwing', () => {
    const src = { key: 'k', name: 'Synthetic Hospital', fhirBase: m.fhirBase };
    const obs = {
      resourceType: 'Observation', id: 'bad1', status: 'final', code: { text: 'Synthetic' },
      performer: [{ reference: 'http://', display: 'Synthetic Lab' }, { reference: 'https://[bad/Practitioner/1' }],
    } as Observation;
    const { resources } = mapForGa([obs], src);
    expect((resources[0] as Observation).performer).toEqual([{ display: 'Synthetic Lab' }]);
  });
});
