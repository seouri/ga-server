import { expect, test } from 'vitest';
import type { MedplumClient } from '@medplum/core';
import type { Resource } from '@medplum/fhirtypes';
import { noteText, notesSearch, searchedText, snippet } from '../src/notes.ts';
import { onStore } from './temp-store.ts';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const doc = (id: string, body: string, extra: object = {}) =>
  ({ resourceType: 'DocumentReference', id, status: 'current', date: '2025-02-01', type: { text: 'Progress note' }, author: [{ display: 'Dr. A' }], content: [{ attachment: { contentType: 'text/plain; charset=utf-8', data: b64(body) } }], ...extra }) as never;

test('noteText: inline text/plain only; archives, source files and RTF skipped', () => {
  expect(noteText(doc('a', 'hello'))).toBe('hello');
  expect(noteText(doc('b', 'x', { identifier: [{ system: 'urn:ga-server:id:file', value: 'h' }] }))).toBeUndefined();
  expect(noteText(doc('c', 'x', { content: [{ attachment: { contentType: 'text/rtf', data: b64('{\\rtf') } }] }))).toBeUndefined();
  expect(noteText(doc('e', 'ecg csv', { identifier: [{ system: 'urn:ga-server:id:apple-health', value: 'h' }] }))).toBeUndefined();
  // a hospital note also found in the phone's Health Records carries both identifiers: still a note
  expect(noteText(doc('f', 'visit note', { identifier: [{ system: 'urn:ga-server:id:smart:hospital-example', value: 'DocumentReference/1' }, { system: 'urn:ga-server:id:apple-health', value: 'h' }] }))).toBe('visit note');
  expect(noteText(doc('d', 'x', { content: [{ attachment: { contentType: 'text/plain', url: 'Binary/1' } }] }))).toBeUndefined();
});

test('snippet: around the first match, collapsed, ellipses', () => {
  const t = `${'a '.repeat(200)}Knee   PAIN here ${'b '.repeat(200)}`;
  const s = snippet(t, 'knee pain');
  expect(s.startsWith('…')).toBe(true);
  expect(s.endsWith('…')).toBe(true);
  expect(s).toContain('Knee PAIN here');
  expect(snippet('short note')).toBe('short note');
  expect(snippet('say knee\n  pain now', 'knee pain')).toBe('say knee pain now');
});

test('notesSearch: notes and messages merged newest first, case-insensitive, date params', async () => {
  const by: Record<string, Resource[]> = {
    DocumentReference: [doc('n1', 'Patient reports knee pain.'), doc('n2', 'Nothing relevant.')],
    Communication: [{ resourceType: 'Communication', id: 'm1', status: 'completed', sent: '2025-03-01T10:00:00Z', sender: { display: 'Nurse B' }, payload: [{ contentString: 'Your KNEE x-ray is normal' }] } as Resource],
  };
  const client = { search: async (t: string, q: URLSearchParams) => ({ resourceType: 'Bundle', entry: (by[t] ?? []).map((resource) => ({ resource })) }) } as unknown as MedplumClient;
  const r = await notesSearch(client, 'p', { text: 'Knee', since: '2025-01-01' });
  expect(r.rows).toEqual([
    { date: '2025-03-01', kind: 'message', author: 'Nurse B', snippet: 'Your KNEE x-ray is normal', type: 'Communication', id: 'm1' },
    { date: '2025-02-01', kind: 'Progress note', author: 'Dr. A', snippet: 'Patient reports knee pain.', type: 'DocumentReference', id: 'n1' },
  ]);
  expect((await notesSearch(client, 'p', { limit: 1 })).truncated).toBe(true);
  expect((await notesSearch(client, 'p', { text: 'reports  knee' })).rows.map((r) => r.id)).toEqual(['n1']); // whitespace-insensitive
});

// Fake server: stamp requests (_count=1) answer total + newest lastUpdated; full reads return everything.
function fake(by: Record<string, any[]>) {
  const calls: string[] = [];
  const client = { search: async (t: string, q: URLSearchParams) => {
    const stamp = q.get('_count') === '1';
    calls.push(`${t}${stamp ? ':stamp' : ':full'}`);
    const all = by[t] ?? [];
    const newest = [...all].sort((a, b) => b.meta.lastUpdated.localeCompare(a.meta.lastUpdated))[0];
    return { resourceType: 'Bundle', total: all.length, entry: (stamp ? (newest ? [newest] : []) : all).map((resource) => ({ resource })) };
  } } as unknown as MedplumClient;
  return { client, calls };
}
const lu = (r: any, lastUpdated = '2025-01-01T00:00:00Z') => ({ ...r, meta: { lastUpdated } });

test('notesSearch cache: unchanged stamp makes only the stamp requests; a change reloads', async () => {
  const by = { DocumentReference: [lu(doc('n1', 'colonoscopy done'))], Communication: [] as any[] };
  const { client, calls } = fake(by);
  const pid = 'cache1';
  expect((await notesSearch(client, pid, { text: 'colonoscopy' })).rows.map((r) => r.id)).toEqual(['n1']);
  calls.length = 0;
  expect((await notesSearch(client, pid, { text: 'colonoscopy' })).rows.map((r) => r.id)).toEqual(['n1']);
  expect(calls.sort()).toEqual(['Communication:stamp', 'DiagnosticReport:stamp', 'DocumentReference:stamp', 'Observation:stamp', 'Observation:stamp']);
  by.DocumentReference.push(lu(doc('n2', 'second colonoscopy note'), '2025-06-01T00:00:00Z')); // total and lastUpdated change
  calls.length = 0;
  expect((await notesSearch(client, pid, { text: 'colonoscopy' })).rows.map((r) => r.id).sort()).toEqual(['n1', 'n2']);
  expect(calls).toContain('DocumentReference:full');
  expect(calls).not.toContain('Communication:full');
  by.DocumentReference[0] = lu(doc('n1', 'edited text'), '2025-07-01T00:00:00Z'); // same total, newer lastUpdated
  expect((await notesSearch(client, pid, { text: 'edited' })).rows.map((r) => r.id)).toEqual(['n1']);
});

test('notesSearch cache: since/until inclusive on the row date; excluded docs never appear', async () => {
  const msg = (id: string, sent: string) => lu({ resourceType: 'Communication', id, status: 'completed', sent, payload: [{ contentString: 'visit' }] });
  const by = {
    DocumentReference: [
      lu(doc('a', 'visit', { date: '2025-01-01' })), lu(doc('b', 'visit', { date: '2025-01-31' })), lu(doc('c', 'visit', { date: '2025-02-01' })),
      lu(doc('nv', 'visit', { identifier: [{ system: 'urn:ga-server:id:file', value: 'h' }] })),
      lu(doc('ap', 'visit', { identifier: [{ system: 'urn:ga-server:id:apple-health', value: 'h' }] })),
      lu(doc('rtf', 'x', { content: [{ attachment: { contentType: 'text/rtf', data: b64('visit') } }] })),
    ],
    Communication: [msg('m1', '2025-01-31T23:59:00Z'), msg('m2', '2025-02-01T00:00:00Z')],
  };
  const { client } = fake(by);
  const ids = async (o: object) => (await notesSearch(client, 'cache2', { text: 'visit', ...o })).rows.map((r) => r.id).sort();
  expect(await ids({ since: '2025-01-01', until: '2025-01-31' })).toEqual(['a', 'b', 'm1']);
  expect(await ids({})).toEqual(['a', 'b', 'c', 'm1', 'm2']);
  await expect(ids({ since: 'nope' })).rejects.toThrow();
});

test('notesSearch reads report text: a conclusion, a text attachment, and a long text result; short values and link-only reports are not text', async () => {
  const by = {
    DocumentReference: [], Communication: [],
    DiagnosticReport: [
      lu({ resourceType: 'DiagnosticReport', id: 'r1', status: 'final', code: { text: 'CT chest' }, effectiveDateTime: '2025-04-01T10:00:00Z', conclusion: 'No nodule seen.', resultsInterpreter: [{ display: 'Dr. R' }],
        presentedForm: [{ contentType: 'text/plain; charset=utf-8', data: b64('FINDINGS: the lungs are clear.') }] }),
      lu({ resourceType: 'DiagnosticReport', id: 'r2', status: 'final', code: { text: 'XR hand' }, effectiveDateTime: '2025-04-02', presentedForm: [{ contentType: 'text/html', url: 'https://hospital.example/Binary/1' }] }),
    ],
    Observation: [
      lu({ resourceType: 'Observation', id: 'o1', status: 'final', code: { text: 'Final Diagnosis' }, basedOn: [{ display: 'SURGICAL PATHOLOGY' }], effectiveDateTime: '2025-05-01',
        valueString: `A. COLON POLYP: tubular adenoma, no high grade dysplasia. ${'Margins are clear of the lesion. '.repeat(3)}` }),
      lu({ resourceType: 'Observation', id: 'o2', status: 'final', code: { text: 'Nitrite' }, effectiveDateTime: '2025-05-01', valueString: 'Negative for adenoma' }),
    ],
  };
  const { client } = fake(by);
  const find = async (text: string) => (await notesSearch(client, 'reports', { text })).rows;
  expect(await find('lungs are clear')).toEqual([{ date: '2025-04-01', kind: 'report: CT chest', author: 'Dr. R', snippet: 'No nodule seen. FINDINGS: the lungs are clear.', type: 'DiagnosticReport', id: 'r1' }]);
  expect((await find('adenoma')).map((r) => [r.id, r.kind])).toEqual([['o1', 'report text: Final Diagnosis (SURGICAL PATHOLOGY)']]);
  expect((await notesSearch(client, 'reports', {})).rows.map((r) => r.id)).toEqual(['o1', 'r1']);
});

test('notesSearch reads an echo: the named conclusion and the findings filed under the report\'s order are one row, the report\'s', async () => {
  const order = { reference: 'ServiceRequest/s1', display: 'ECHO COMPLETE TTE' };
  const finding = (id: string, name: string, items: string[], basedOn = [order]) => lu({ resourceType: 'Observation', id, status: 'final', code: { text: name }, basedOn, effectiveDateTime: '2025-06-01',
    category: [{ coding: [{ code: 'study-finding' }] }], hasMember: items.map((display) => ({ display })) });
  const by = {
    DiagnosticReport: [lu({ resourceType: 'DiagnosticReport', id: 'e1', status: 'final', code: { text: 'Adult Echo TTE' }, basedOn: [order], effectiveDateTime: '2025-06-01', conclusionCode: [{ text: 'Aneurysm of ascending aorta' }] })],
    Observation: [finding('f1', 'Aortic Valve Finding', ['FINDINGS - TESTS - IMAGING - AORTIC VALVE - TRILEAFLET', 'FINDINGS - TESTS - IMAGING - AORTIC VALVE - NO STENOSIS']), finding('f2', 'Lone Finding', ['FINDINGS - PE - MURMUR ABSENT'], [])],
  };
  const { client } = fake(by);
  const rows = (await notesSearch(client, 'echo', { text: 'trileaflet' })).rows;
  expect(rows).toEqual([{ date: '2025-06-01', kind: 'report: Adult Echo TTE', author: undefined, snippet: 'Aneurysm of ascending aorta Aortic Valve Finding: aortic valve - trileaflet; aortic valve - no stenosis.', type: 'DiagnosticReport', id: 'e1' }]);
  expect((await notesSearch(client, 'echo', { text: 'murmur' })).rows.map((r) => [r.id, r.kind])).toEqual([['f2', 'report text: findings']]);
});

test('notesSearch: a note stored twice under two ids with the same day, kind and text is one row', async () => {
  const { client } = fake({ DocumentReference: [lu(doc('d1', 'Colonoscopy  to the cecum.')), lu(doc('d2', 'Colonoscopy to the cecum.')), lu(doc('d3', 'Colonoscopy to the cecum.', { date: '2020-01-01' }))], Communication: [] });
  expect((await notesSearch(client, 'twice', { text: 'cecum' })).rows.map((r) => r.id).sort()).toEqual(['d1', 'd3']);
});

test('notesSearch: a preliminary and a final report on one order are both searchable; the order\'s findings join the first', async () => {
  const order = { reference: 'ServiceRequest/s2', display: 'ECHO' };
  const rep = (id: string, conclusion: string) => lu({ resourceType: 'DiagnosticReport', id, status: id === 'p' ? 'preliminary' : 'final', code: { text: 'Echo' }, basedOn: [order], effectiveDateTime: '2025-06-01', conclusion });
  const { client } = fake({
    DiagnosticReport: [rep('p', 'Preliminary: mild aortic dilation.'), rep('f', 'Final: aortic root 4.1 cm.')],
    Observation: [lu({ resourceType: 'Observation', id: 'f1', status: 'final', code: { text: 'Aortic Valve Finding' }, basedOn: [order], effectiveDateTime: '2025-06-01',
      category: [{ coding: [{ code: 'study-finding' }] }], hasMember: [{ display: 'FINDINGS - AORTIC VALVE - TRILEAFLET' }] })],
  });
  expect((await notesSearch(client, 'prelim', { text: 'aortic' })).rows.map((r) => r.id).sort()).toEqual(['f', 'p']);
  expect((await notesSearch(client, 'prelim', { text: 'trileaflet' })).rows.map((r) => r.id)).toEqual(['p']);
});

test('notesSearch: since/until go to the server, so an old note is found behind more than the scan cap of newer ones', async () => {
  const newer = Array.from({ length: 5000 }, (_, i) => lu(doc(`n${i}`, 'recent note', { date: '2025-06-01' })));
  const old = lu(doc('old', 'colonoscopy in 2019', { date: '2019-03-01' }));
  const client = { search: async (t: string, q: URLSearchParams) => {
    if (t !== 'DocumentReference') return { resourceType: 'Bundle', total: 0, entry: [] };
    const range = q.getAll('date');
    const all = [...newer, old].filter((d) => range.every((r) => (r.startsWith('ge') ? d.date >= r.slice(2) : d.date < r.slice(2))));
    if (q.get('_count') === '1') return { resourceType: 'Bundle', total: all.length, entry: all.slice(0, 1).map((resource) => ({ resource })) };
    // One page per call: the first 5000 (the scan cap) and a next link, as a server pages a long list.
    return { resourceType: 'Bundle', entry: all.slice(0, 5000).map((resource) => ({ resource })), ...(all.length > 5000 && { link: [{ relation: 'next', url: 'http://x/next' }] }) };
  } } as unknown as MedplumClient;
  const r = await notesSearch(client, 'cap', { text: 'colonoscopy', since: '2019-01-01', until: '2019-12-31' });
  expect(r.rows.map((x) => x.id)).toEqual(['old']);
});

test('notesSearch: a note or message an agent typed from a PDF is flagged, as lab results are', async () => {
  const ai = { meta: { lastUpdated: '2025-01-01T00:00:00Z', tag: [{ system: 'urn:ga-server:tag', code: 'extracted-by-llm' }] } };
  const { client } = fake({
    DocumentReference: [{ ...(doc('a1', 'repeat labs in 6 weeks') as object), ...ai }, lu(doc('h1', 'repeat labs in 3 months'))],
    Communication: [{ resourceType: 'Communication', id: 'm1', status: 'completed', sent: '2025-03-01', payload: [{ contentString: 'repeat labs soon' }], ...ai }],
  });
  const rows = (await notesSearch(client, 'ai', { text: 'repeat labs' })).rows;
  expect(Object.fromEntries(rows.map((r) => [r.id, r.flags]))).toEqual({ a1: ['read from a document by AI'], m1: ['read from a document by AI'], h1: undefined });
});

test('notesSearch: a window still finds a note dated only by its visit and a message only by when it arrived, and a note late on the last day', async () => {
  // A server that filters as FHIR says: a date range leaves out records without that date; date:missing=true returns only those.
  const docs = [
    lu({ ...(doc('visit', 'knee pain at the visit') as object), date: undefined, context: { period: { start: '2024-05-01' } } }),
    lu(doc('dated', 'knee pain', { date: '2024-05-01' })),
    lu(doc('late', 'knee pain', { date: '2024-12-31T23:30:00-05:00' })),
    lu(doc('outside', 'knee pain', { date: '2023-05-01' })),
  ];
  const msgs = [lu({ resourceType: 'Communication', id: 'recv', status: 'completed', received: '2024-05-01', payload: [{ contentString: 'knee pain' }] })];
  const filter = (rs: any[], q: URLSearchParams, p: string) => {
    if (q.get(`${p}:missing`) === 'true') return rs.filter((r) => !r[p]);
    const range = q.getAll(p);
    return rs.filter((r) => range.every((x) => r[p] && (x.startsWith('ge') ? new Date(r[p]) >= new Date(x.slice(2)) : new Date(r[p]) < new Date(x.slice(2)))));
  };
  const client = { search: async (t: string, q: URLSearchParams) => {
    const all = t === 'DocumentReference' ? filter(docs, q, 'date') : t === 'Communication' ? filter(msgs, q, 'sent') : [];
    return { resourceType: 'Bundle', total: all.length, entry: (q.get('_count') === '1' ? all.slice(0, 1) : all).map((resource) => ({ resource })) };
  } } as unknown as MedplumClient;
  const r = await notesSearch(client, 'window', { text: 'knee', since: '2024-01-01', until: '2024-12-31' });
  expect(r.rows.map((x) => x.id).sort()).toEqual(['dated', 'late', 'recv', 'visit']);
});

test('searchedText on GA\'s store: a report reads with the findings of its order, as notes_search shows them', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const subject = { reference: `Patient/${pid}` }, basedOn = [{ reference: 'ServiceRequest/o9' }];
    const report = await client.createResource({ resourceType: 'DiagnosticReport', status: 'final', code: { text: 'Echo' }, subject, basedOn, conclusion: 'Normal study.' });
    await client.createResource({ resourceType: 'Observation', status: 'final', code: { text: 'Left ventricle' }, subject, basedOn, category: [{ coding: [{ code: 'study-finding' }] }], hasMember: [{ display: 'FINDINGS - Recheck echo in 1 year' }] });
    await client.createResource({ resourceType: 'Observation', status: 'final', code: { text: 'Other' }, subject, basedOn: [{ reference: 'ServiceRequest/o8' }], category: [{ coding: [{ code: 'study-finding' }] }], hasMember: [{ display: 'FINDINGS - Not this one' }] });
    expect(await searchedText(client, report)).toBe('Normal study.\nLeft ventricle: recheck echo in 1 year.');
  });
});

test('notesSearch: a report named only by a code is called a report, never by its code', async () => {
  const { client } = fake({ DiagnosticReport: [lu({ resourceType: 'DiagnosticReport', id: 'r1', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '18748-4' }] }, effectiveDateTime: '2025-01-01', conclusion: 'mild degenerative change' })] });
  const r = await notesSearch(client, 'code', { text: 'degenerative' });
  expect(r.rows[0].kind).toBe('report: report');
});
