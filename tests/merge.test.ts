import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { MedplumClient } from '@medplum/core';
import type { Basic, DiagnosticReport, Observation, Provenance, Resource } from '@medplum/fhirtypes';
import { GaError } from '../src/config.ts';
import { DUP_OF, importResources } from '../src/engine.ts';
import { mergeLog, mergeRecords, planMerge } from '../src/merge.ts';
import { onStore } from './temp-store.ts';

// Synthetic: one cholesterol result from two hospital feeds, collection time vs result time.
const EHI = { system: 'urn:ga-server:id:ehi:h1', value: 'ORDER_RESULTS|1' };
const PORTAL = { system: 'urn:ga-server:id:smart:h1', value: 'Observation/x' };
const tag = (...codes: string[]) => codes.map((code) => ({ system: 'urn:ga-server:tag', code }));
const lab = (pid: string, at: string, ids: { system: string; value: string }[], src: string, date: string): Observation => ({
  resourceType: 'Observation', status: 'final', subject: { reference: `Patient/${pid}` }, identifier: ids,
  category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
  code: { text: 'Cholesterol', coding: [{ system: 'http://loinc.org', code: '2093-3' }] }, effectiveDateTime: at,
  valueQuantity: { value: 199, unit: 'mg/dL' },
  meta: { tag: tag('writer-importer', src) },
  extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: date }],
});
const ref = (r: Resource) => `${r.resourceType}/${r.id}`;
const lockDir = () => mkdtempSync(join(tmpdir(), 'ga-merge-lock-'));
const read = (client: MedplumClient, r: string) => client.readReference({ reference: r }, { cache: 'no-cache' }) as Promise<Resource>;

// keep: the EHI copy (result time); drop: the newer portal copy (collection time); flagged as possible duplicates of each other.
async function pair(client: MedplumClient) {
  const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
  let keep = await client.createResource(lab(pid, '2026-11-03T17:05:03Z', [EHI], 'src-ehi', '2026-11-04T00:00:00Z'));
  let drop = await client.createResource(lab(pid, '2026-11-03T13:58:00Z', [PORTAL], 'src-smart', '2026-11-05T00:00:00Z'));
  const flag = (r: Observation, other: Observation) => client.updateResource<Observation>({
    ...r, meta: { ...r.meta, tag: [...(r.meta?.tag ?? []), ...tag('possible-duplicate')] },
    extension: [...(r.extension ?? []), { url: DUP_OF, valueReference: { reference: ref(other) } }],
  });
  [keep, drop] = [await flag(keep, drop), await flag(drop, keep)];
  return { pid, keep, drop };
}

test('merges two lab copies into one: both identifiers, the earlier time, no flag, the drop deleted', async () => {
  await onStore(async ({ client }) => {
    const { keep, drop } = await pair(client);
    const r = await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
    expect(r).toMatchObject({ kept: ref(keep), dropped: ref(drop) });
    const k = (await read(client, ref(keep))) as Observation;
    expect(k.identifier?.map((i) => i.system).sort()).toEqual([EHI.system, PORTAL.system].sort());
    expect(k.effectiveDateTime).toBe('2026-11-03T13:58:00Z');
    expect(k.meta?.tag?.map((t) => t.code)).not.toContain('possible-duplicate');
    expect(k.meta?.tag?.map((t) => t.code)).toEqual(expect.arrayContaining(['src-ehi', 'src-smart']));
    expect(k.extension?.filter((e) => e.url === DUP_OF)).toEqual([]);
    expect(k.extension?.find((e) => e.url === 'urn:ga-server:ext:source-date')?.valueDateTime).toBe('2026-11-05T00:00:00Z');
    await expect(read(client, ref(drop))).rejects.toThrow();
  });
});

test('repoints references held in fields and in extensions', async () => {
  await onStore(async ({ client }) => {
    const { pid, keep, drop } = await pair(client);
    const report = await client.createResource<DiagnosticReport>({
      resourceType: 'DiagnosticReport', status: 'final', code: { text: 'Lipid panel' }, subject: { reference: `Patient/${pid}` }, result: [{ reference: ref(drop) }],
    });
    const basic = await client.createResource<Basic>({
      resourceType: 'Basic', code: { coding: [{ system: 'urn:ga-server:reminder', code: 'followup' }] },
      extension: [{ url: 'urn:ga-server:ext:document-ref', valueReference: { reference: ref(drop) } }],
    });
    const r = await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
    expect(r.repointed.sort()).toEqual([ref(report), ref(basic)].sort());
    expect(((await read(client, ref(report))) as DiagnosticReport).result).toEqual([{ reference: ref(keep) }]);
    expect(((await read(client, ref(basic))) as Basic).extension?.[0].valueReference).toEqual({ reference: ref(keep) });
  });
});

test('writes a Provenance holding the deleted record, listed by mergeLog', async () => {
  await onStore(async ({ client }) => {
    const { keep, drop } = await pair(client);
    const before = await read(client, ref(drop));
    const keptBefore = await read(client, ref(keep));
    await mergeRecords(client, ref(keep), ref(drop), 'Claude', { lockDir: lockDir() });
    const [p, ...more] = await client.searchResources('Provenance', { target: ref(keep) }, { cache: 'no-cache' });
    expect(more).toEqual([]);
    expect(JSON.parse((p as Provenance).extension?.find((e) => e.url === 'urn:ga-server:ext:merged-record')?.valueString as string)).toEqual(before);
    expect(JSON.parse((p as Provenance).extension?.find((e) => e.url === 'urn:ga-server:ext:merged-kept-before')?.valueString as string)).toEqual(keptBefore);
    expect(p.target).toEqual([{ reference: ref(keep) }]);
    const log = await mergeLog(client);
    expect(log).toEqual([{ date: p.recorded, kept: ref(keep), dropped: ref(drop), name: 'Cholesterol', by: 'Claude' }]);
  });
});

test('refuses a missing record, the same record twice, two types, and a Provenance', async () => {
  await onStore(async ({ client }) => {
    const { pid, keep, drop } = await pair(client);
    const prov = await client.createResource<Provenance>({ resourceType: 'Provenance', target: [{ reference: ref(keep) }], recorded: '2026-11-05T00:00:00Z', agent: [{ who: { display: 'x' } }] });
    const prov2 = await client.createResource<Provenance>({ resourceType: 'Provenance', target: [{ reference: ref(drop) }], recorded: '2026-11-05T00:00:00Z', agent: [{ who: { display: 'x' } }] });
    const all = [ref(keep), ref(drop), `Patient/${pid}`, ref(prov), ref(prov2)];
    const versions = async () => Promise.all(all.map(async (r) => (await read(client, r)).meta?.versionId));
    const v0 = await versions();
    for (const [k, d] of [[ref(keep), 'Observation/nope'], [ref(keep), ref(keep)], [ref(keep), `Patient/${pid}`], [ref(prov), ref(prov2)], ['nonsense', ref(drop)]]) {
      await expect(planMerge(client, k, d), `${k} ${d}`).rejects.toBeInstanceOf(GaError);
      await expect(mergeRecords(client, k, d, 'ga-server-cli', { lockDir: lockDir() }), `${k} ${d}`).rejects.toBeInstanceOf(GaError);
    }
    expect(await versions()).toEqual(v0);
  });
});

test('re-importing the dropped copy links to the kept record instead of creating it again', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    // keep: the portal copy; drop: the EHI copy, re-imported from its export afterwards.
    const keep = await client.createResource(lab(pid, '2026-11-03T13:58:00Z', [PORTAL], 'src-smart', '2026-11-05T00:00:00Z'));
    const drop = await client.createResource(lab(pid, '2026-11-03T17:05:03Z', [EHI], 'src-ehi', '2026-11-04T00:00:00Z'));
    await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
    const { id: _id, meta: _meta, ...body } = drop;
    const report = await importResources(client, [body as Resource], { kind: 'ehi', file: 'ehi', date: '2026-11-04T00:00:00Z', writer: 'importer' }, pid, 'h');
    expect(report.created).toBe(0);
    const obs = await client.searchResources('Observation', { code: 'http://loinc.org|2093-3', subject: `Patient/${pid}` }, { cache: 'no-cache' });
    expect(obs.map((o) => o.id)).toEqual([keep.id]);
  });
});

test('a run stopped before the delete completes on the next run', async () => {
  await onStore(async ({ client }) => {
    const { keep, drop } = await pair(client);
    const dir = lockDir();
    vi.spyOn(client, 'deleteResource').mockRejectedValueOnce(new Error('stopped'));
    await expect(mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: dir })).rejects.toThrow('stopped');
    expect((await read(client, ref(drop))).id).toBe(drop.id); // still there: readers see two copies, as before
    await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: dir });
    await expect(read(client, ref(drop))).rejects.toThrow();
    const k = (await read(client, ref(keep))) as Observation;
    expect(k.identifier?.map((i) => `${i.system}|${i.value}`).sort()).toEqual([`${EHI.system}|${EHI.value}`, `${PORTAL.system}|${PORTAL.value}`].sort());
    expect(await mergeLog(client)).toHaveLength(1);
  });
});

test('arrays of both copies are kept (notes)', async () => {
  await onStore(async ({ client }) => {
    const { keep, drop } = await pair(client);
    await client.updateResource({ ...keep, note: [{ text: 'note one' }] } as Observation);
    await client.updateResource({ ...drop, note: [{ text: 'note two' }] } as Observation);
    await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
    expect(((await read(client, ref(keep))) as Observation).note).toEqual([{ text: 'note one' }, { text: 'note two' }]);
  });
});

test('a protected record gives the values, whichever side it is on', async () => {
  for (const side of ['keep', 'drop'] as const) {
    await onStore(async ({ client }) => {
      const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
      // The agent's copy (a PDF value of 200) is the older one; the portal copy says 199.
      const agent = { ...lab(pid, '2026-11-03T13:58:00Z', [{ system: 'urn:ga-server:id:pdf', value: 'p1' }], 'src-pdf', '2026-11-01T00:00:00Z'), valueQuantity: { value: 200, unit: 'mg/dL' } };
      agent.meta = { tag: tag('writer-agent', 'src-pdf') };
      const a = await client.createResource<Observation>(agent);
      const h = await client.createResource(lab(pid, '2026-11-03T17:05:03Z', [PORTAL], 'src-smart', '2026-11-05T00:00:00Z'));
      const [keep, drop] = side === 'keep' ? [a, h] : [h, a];
      await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
      const k = (await read(client, ref(keep))) as Observation;
      expect(k.valueQuantity?.value, side).toBe(200);
      expect(k.identifier?.length, side).toBe(2);
    });
  }
});

test('a report listing both copies lists the kept one once; so does a Provenance target', async () => {
  await onStore(async ({ client }) => {
    const { pid, keep, drop } = await pair(client);
    const report = await client.createResource<DiagnosticReport>({
      resourceType: 'DiagnosticReport', status: 'final', code: { text: 'Lipid panel' }, subject: { reference: `Patient/${pid}` }, result: [{ reference: ref(keep) }, { reference: ref(drop) }],
    });
    const prov = await client.createResource<Provenance>({ resourceType: 'Provenance', target: [{ reference: ref(drop) }, { reference: ref(keep) }], recorded: '2026-11-05T00:00:00Z', agent: [{ who: { display: 'x' } }] });
    await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
    expect(((await read(client, ref(report))) as DiagnosticReport).result).toEqual([{ reference: ref(keep) }]);
    expect(((await read(client, ref(prov))) as Provenance).target).toEqual([{ reference: ref(keep) }]);
  });
});

test('a third record flagged against the dropped copy stays flagged, linked to the kept one both ways', async () => {
  await onStore(async ({ client }) => {
    const { pid, keep, drop } = await pair(client);
    const links = (r: Resource) => ((r as Observation).extension ?? []).filter((e) => e.url === DUP_OF).map((e) => e.valueReference?.reference);
    const x0 = await client.createResource(lab(pid, '2026-11-03T13:58:00Z', [{ system: 'urn:ga-server:id:ccda', value: 'c1' }], 'src-ccda', '2026-11-06T00:00:00Z'));
    const x = await client.updateResource<Observation>({ ...x0, meta: { ...x0.meta, tag: [...(x0.meta?.tag ?? []), ...tag('possible-duplicate')] }, extension: [...(x0.extension ?? []), { url: DUP_OF, valueReference: { reference: ref(drop) } }] });
    const d = (await read(client, ref(drop))) as Observation;
    await client.updateResource<Observation>({ ...d, extension: [...(d.extension ?? []), { url: DUP_OF, valueReference: { reference: ref(x) } }] });
    await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
    const [k, X] = [await read(client, ref(keep)), await read(client, ref(x))];
    expect(links(X)).toEqual([ref(keep)]);
    expect(X.meta?.tag?.map((t) => t.code)).toContain('possible-duplicate');
    expect(links(k)).toEqual([ref(x)]);
    expect(k.meta?.tag?.map((t) => t.code)).toContain('possible-duplicate');
  });
});

test('the log is written before the kept record changes; a rerun logs the kept record as it was', async () => {
  await onStore(async ({ client }) => {
    const { keep, drop } = await pair(client);
    const dir = lockDir();
    const keptBefore = await read(client, ref(keep));
    const spy = vi.spyOn(client, 'updateResource').mockRejectedValueOnce(new Error('stopped'));
    await expect(mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: dir })).rejects.toThrow('stopped');
    spy.mockRestore();
    expect((await read(client, ref(keep))).meta?.versionId).toBe(keptBefore.meta?.versionId);
    expect(await mergeLog(client)).toHaveLength(1); // the log came first
    // A stop at the log itself: nothing changed, and the rerun logs keep as it was, not as merged.
    const other = await pair(client);
    const otherBefore = await read(client, ref(other.keep));
    vi.spyOn(client, 'createResource').mockRejectedValueOnce(new Error('stopped'));
    await expect(mergeRecords(client, ref(other.keep), ref(other.drop), 'ga-server-cli', { lockDir: dir })).rejects.toThrow('stopped');
    expect((await read(client, ref(other.keep))).meta?.versionId).toBe(otherBefore.meta?.versionId);
    await mergeRecords(client, ref(other.keep), ref(other.drop), 'ga-server-cli', { lockDir: dir });
    await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: dir });
    const logs = await client.searchResources('Provenance', {}, { cache: 'no-cache' });
    expect(logs).toHaveLength(2);
    for (const [k, before] of [[keep, keptBefore], [other.keep, otherBefore]] as const) {
      const p = logs.find((l) => l.target[0].reference === ref(k)) as Provenance;
      expect(JSON.parse(p.extension?.find((e) => e.url === 'urn:ga-server:ext:merged-kept-before')?.valueString as string)).toEqual(before);
    }
  });
});

test('refuses two records of different patients', async () => {
  await onStore(async ({ client }) => {
    const { keep } = await pair(client);
    const other = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const theirs = await client.createResource(lab(other, '2026-11-03T13:58:00Z', [PORTAL], 'src-smart', '2026-11-05T00:00:00Z'));
    await expect(planMerge(client, ref(keep), ref(theirs))).rejects.toThrow(/different patients/);
    const med = (sys: string) => client.createResource({ resourceType: 'Medication', identifier: [{ system: sys, value: 'm' }], code: { text: 'Aspirin' } } as Resource);
    await expect(planMerge(client, ref(await med(EHI.system)), ref(await med(PORTAL.system)))).resolves.toBeTruthy();
  });
});

test('the access log is left as recorded', async () => {
  await onStore(async ({ client }) => {
    const { keep, drop } = await pair(client);
    const audit = await client.createResource<Resource>({
      resourceType: 'AuditEvent', type: { code: 'rest' }, recorded: '2026-11-05T00:00:00Z', agent: [{ requestor: false }], source: { observer: { display: 'ga' } },
      entity: [{ what: { reference: ref(drop) } }],
    } as Resource);
    const r = await mergeRecords(client, ref(keep), ref(drop), 'ga-server-cli', { lockDir: lockDir() });
    expect(r.repointed).not.toContain(ref(audit));
    expect(((await read(client, ref(audit))) as unknown as { entity: { what: { reference: string } }[] }).entity[0].what.reference).toBe(ref(drop));
  });
});

test('the plan says which record gives the values and why', async () => {
  await onStore(async ({ client }) => {
    const { keep, drop } = await pair(client); // drop has the newer source date
    expect((await planMerge(client, ref(keep), ref(drop))).values).toEqual({ from: ref(drop), why: 'newer source' });
    const k = (await read(client, ref(keep))) as Observation;
    await client.updateResource<Observation>({ ...k, meta: { ...k.meta, tag: [...(k.meta?.tag ?? []), ...tag('writer-agent')] } });
    expect((await planMerge(client, ref(keep), ref(drop))).values).toEqual({ from: ref(keep), why: 'protected (written by you or the assistant)' });
  });
});
