import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import type { MedplumClient } from '@medplum/core';
import type { Observation, Resource } from '@medplum/fhirtypes';
import { GaError } from '../src/config.ts';
import { DUP_OF } from '../src/engine.ts';
import { mergeCommand } from '../src/merge-cli.ts';
import { onStore } from './temp-store.ts';

// Synthetic: one cholesterol result per record, flagged as possible duplicates of each other.
const tag = (...codes: string[]) => codes.map((code) => ({ system: 'urn:ga-server:tag', code }));
const ref = (r: Resource) => `${r.resourceType}/${r.id}`;
const lockDir = () => mkdtempSync(join(tmpdir(), 'ga-merge-cli-lock-'));
const lab = (pid: string, at: string, sys: string, src: string, arrived?: string): Observation => ({
  resourceType: 'Observation', status: 'final', subject: { reference: `Patient/${pid}` },
  identifier: [{ system: sys, value: `v-${src}-${at}` }],
  category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
  code: { text: 'Cholesterol', coding: [{ system: 'http://loinc.org', code: '2093-3' }] }, effectiveDateTime: at,
  valueQuantity: { value: 199, unit: 'mg/dL' }, meta: { tag: tag('writer-importer', src) },
  extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: '2026-11-05T00:00:00Z' }, ...(arrived ? [{ url: 'urn:ga-server:ext:arrived', valueInstant: arrived }] : [])],
});
async function flagged(client: MedplumClient, pid: string, a: Observation, b: Observation) {
  const [x, y] = [await client.createResource(a), await client.createResource(b)];
  const flag = (r: Observation, o: Observation) => client.updateResource<Observation>({
    ...r, meta: { ...r.meta, tag: [...(r.meta?.tag ?? []), ...tag('possible-duplicate')] },
    extension: [...(r.extension ?? []), { url: DUP_OF, valueReference: { reference: ref(o) } }],
  });
  return [await flag(x, y), await flag(y, x)] as const;
}
const run = async (client: MedplumClient, argv: string[], dir = lockDir()) => {
  const lines: string[] = [];
  await mergeCommand(client, argv, (l) => lines.push(l), { lockDir: dir });
  return lines;
};
const EHI = 'urn:ga-server:id:ehi:h1';
const SMART = 'urn:ga-server:id:smart:h1';

test('duplicates merge lists safe pairs without --yes and merges them with it', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const [a, b] = await flagged(client, pid, lab(pid, '2026-11-03T17:05:03Z', EHI, 'src-ehi', '2026-11-04T00:00:00Z'), lab(pid, '2026-11-03T13:58:00Z', SMART, 'src-smart', '2026-11-05T00:00:00Z'));
    const [c, d] = await flagged(client, pid, lab(pid, '2026-10-03T10:00:00Z', SMART, 'src-smart'), lab(pid, '2026-10-03T11:00:00Z', SMART, 'src-smart'));
    const lines = await run(client, ['duplicates', 'merge']);
    expect(lines).toEqual([`2026-11-03  Cholesterol  199 mg/dL  keep ${ref(a)}  drop ${ref(b)}`, '1 pairs to merge; run with --yes to merge them', '1 flagged pairs need a manual merge (ga merge)']);
    expect(await client.searchResources('Observation', {}, { cache: 'no-cache' })).toHaveLength(4);
    expect(await run(client, ['duplicates', 'merge', '--yes'])).toEqual(['merged 1 pairs']);
    const left = (await client.searchResources('Observation', {}, { cache: 'no-cache' })).map(ref).sort();
    expect(left).toEqual([ref(a), ref(c), ref(d)].sort());
    for (const r of [c, d]) expect((await client.readResource('Observation', r.id as string, { cache: 'no-cache' })).meta?.tag?.map((t) => t.code)).toContain('possible-duplicate');
    expect(await run(client, ['duplicates', 'merge'])).toEqual(['no pairs to merge', '1 flagged pairs need a manual merge (ga merge)']);
  });
});

test('keeps the earlier-arrived record', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const [a, b] = await flagged(client, pid, lab(pid, '2026-11-03T17:05:03Z', EHI, 'src-ehi', '2026-11-06T00:00:00Z'), lab(pid, '2026-11-03T13:58:00Z', SMART, 'src-smart', '2026-11-05T00:00:00Z'));
    expect((await run(client, ['duplicates', 'merge']))[0]).toContain(`keep ${ref(b)}  drop ${ref(a)}`);
  });
});

test('merge A B previews, then merges with --yes; --log lists it', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const [a, b] = await flagged(client, pid, lab(pid, '2026-11-03T17:05:03Z', EHI, 'src-ehi'), lab(pid, '2026-11-03T13:58:00Z', SMART, 'src-smart'));
    expect(await run(client, ['merge', ref(a), ref(b)])).toEqual([
      `keep ${ref(a)}: 2026-11-03 Cholesterol 199 mg/dL (src-ehi)`, `drop ${ref(b)}: 2026-11-03 Cholesterol 199 mg/dL (src-smart)`,
      'result: 2026-11-03 199 mg/dL', `values from ${ref(a)}: newer source`, 'run with --yes to merge',
    ]);
    expect(await run(client, ['merge', ref(a), ref(b), '--yes'])).toEqual([`merged ${ref(b)} into ${ref(a)}`]);
    const [line, ...more] = await run(client, ['merge', '--log']);
    expect(more).toEqual([]);
    expect(line).toMatch(new RegExp(`^\\d{4}-\\d{2}-\\d{2}T\\S+  Cholesterol  kept ${ref(a)}  dropped ${ref(b)}  by ga-server-cli$`));
  });
});

test('refuses unknown arguments with the usage line', async () => {
  await onStore(async ({ client }) => {
    for (const argv of [['merge'], ['merge', 'Observation/1'], ['duplicates'], ['duplicates', 'merge', '--now'], ['merge', '--log', '--yes']]) {
      await expect(run(client, argv)).rejects.toThrow(GaError);
    }
    await expect(run(client, ['merge'])).rejects.toThrow(/^usage: ga duplicates merge/);
  });
});

test('a record without an arrival time is the one kept, whichever order they were stored in', async () => {
  for (const withFirst of [true, false]) {
    await onStore(async ({ client }) => {
      const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
      const bare = lab(pid, '2026-11-03T17:05:03Z', EHI, 'src-ehi');
      const dated = lab(pid, '2026-11-03T13:58:00Z', SMART, 'src-smart', '2026-11-05T00:00:00Z');
      const [x, y] = await flagged(client, pid, withFirst ? bare : dated, withFirst ? dated : bare);
      const [b, d] = withFirst ? [x, y] : [y, x];
      expect((await run(client, ['duplicates', 'merge']))[0]).toContain(`keep ${ref(b)}  drop ${ref(d)}`);
    });
  }
});

test('a record with two matching partners is not merged', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const [a, b, c] = [await client.createResource(lab(pid, '2026-11-03T17:05:03Z', EHI, 'src-ehi')), await client.createResource(lab(pid, '2026-11-03T13:58:00Z', SMART, 'src-smart')), await client.createResource(lab(pid, '2026-11-03T14:00:00Z', 'urn:ga-server:id:smart:h2', 'src-smart'))];
    const link = (r: Observation, others: Observation[]) => client.updateResource<Observation>({
      ...r, meta: { ...r.meta, tag: [...(r.meta?.tag ?? []), ...tag('possible-duplicate')] },
      extension: [...(r.extension ?? []), ...others.map((o) => ({ url: DUP_OF, valueReference: { reference: ref(o) } }))],
    });
    await link(a, [b, c]);
    await link(b, [a]);
    await link(c, [a]);
    expect(await run(client, ['duplicates', 'merge'])).toEqual(['no pairs to merge', '2 flagged pairs need a manual merge (ga merge)']);
    expect(await run(client, ['duplicates', 'merge', '--yes'])).toEqual(['merged 0 pairs']);
    expect(await client.searchResources('Observation', {}, { cache: 'no-cache' })).toHaveLength(3);
  });
});

test('a bulk run stopped before a delete says how to finish, and the next run finishes it', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const [a, b] = await flagged(client, pid, lab(pid, '2026-11-03T17:05:03Z', EHI, 'src-ehi', '2026-11-04T00:00:00Z'), lab(pid, '2026-11-03T13:58:00Z', SMART, 'src-smart', '2026-11-05T00:00:00Z'));
    const dir = lockDir();
    vi.spyOn(client, 'deleteResource').mockRejectedValueOnce(new Error('stopped'));
    const lines: string[] = [];
    await expect(mergeCommand(client, ['duplicates', 'merge', '--yes'], (l) => lines.push(l), { lockDir: dir })).rejects.toThrow('stopped');
    expect(lines).toEqual([`merged 0 of 1; finish with: ga merge ${ref(a)} ${ref(b)} --yes`]);
    expect(await client.searchResources('Observation', {}, { cache: 'no-cache' })).toHaveLength(2);
    expect(await run(client, ['duplicates', 'merge'], dir)).toEqual([`2026-11-03  Cholesterol  199 mg/dL  keep ${ref(a)}  drop ${ref(b)}`, '1 pairs to merge; run with --yes to merge them']);
    expect(await run(client, ['duplicates', 'merge', '--yes'], dir)).toEqual(['merged 1 pairs']);
    expect((await client.searchResources('Observation', {}, { cache: 'no-cache' })).map(ref)).toEqual([ref(a)]);
  });
});

test('a bulk run reads the store once for all pairs, and repoints every pair\'s references', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const [a, b] = await flagged(client, pid, lab(pid, '2026-11-03T17:05:03Z', EHI, 'src-ehi', '2026-11-04T00:00:00Z'), lab(pid, '2026-11-03T13:58:00Z', SMART, 'src-smart', '2026-11-05T00:00:00Z'));
    const [c, d] = await flagged(client, pid, lab(pid, '2026-10-03T17:00:00Z', EHI, 'src-ehi', '2026-11-04T00:00:00Z'), lab(pid, '2026-10-03T12:00:00Z', SMART, 'src-smart', '2026-11-05T00:00:00Z'));
    const report = await client.createResource({ resourceType: 'DiagnosticReport', status: 'final', code: { text: 'Lipid panel' }, subject: { reference: `Patient/${pid}` }, result: [{ reference: ref(b) }, { reference: ref(d) }] });
    const scans = vi.spyOn(client, 'searchResourcePages');
    expect(await run(client, ['duplicates', 'merge', '--yes'])).toEqual(['merged 2 pairs']);
    expect(scans.mock.calls.filter(([type]) => type === 'DiagnosticReport')).toHaveLength(1);
    const after = await client.readResource('DiagnosticReport', report.id as string, { cache: 'no-cache' });
    expect(after.result?.map((r) => r.reference)).toEqual([ref(a), ref(c)]);
  });
});
