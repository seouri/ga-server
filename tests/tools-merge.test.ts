import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MedplumClient } from '@medplum/core';
import type { Observation } from '@medplum/fhirtypes';
import { takeConfirmPage } from '../src/confirm.ts';
import { ALLOWED } from '../src/notify/reply.ts';
import { registerMergeTools } from '../src/tools/merge.ts';
import { onStore } from './temp-store.ts';

// Synthetic: one cholesterol result from two hospital feeds.
const tag = (c: string) => ({ system: 'urn:ga-server:tag', code: c });
const lab = (pid: string, at: string, sys: string, src: string): Observation => ({
  resourceType: 'Observation', status: 'final', subject: { reference: `Patient/${pid}` }, identifier: [{ system: sys, value: 'x' }],
  category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/observation-category', code: 'laboratory' }] }],
  code: { text: 'Cholesterol', coding: [{ system: 'http://loinc.org', code: '2093-3' }] }, effectiveDateTime: at,
  valueQuantity: { value: 199, unit: 'mg/dL' }, meta: { tag: [tag('writer-importer'), tag(src)] },
});
const setup = async (client: MedplumClient, pid: string, remote: boolean) => {
  const server = new McpServer({ name: 't', version: '0' });
  registerMergeTools(server, { client, cfg: {} as never, patientId: pid, lockDir: mkdtempSync(join(tmpdir(), 'ga-merge-tool-')), ...(remote && { remote: { publicUrl: 'https://x.example', clientName: 'chat app', log: async () => {} } }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  return async (args: Record<string, unknown>) => {
    const r = (await c.callTool({ name: 'merge_records', arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError, msg: r.content[0].text, json: r.isError ? undefined : JSON.parse(r.content[0].text) };
  };
};
const exists = (client: MedplumClient, ref: string) => client.readReference({ reference: ref }, { cache: 'no-cache' }).then(() => true, () => false);

test('stdio: preview, then confirm merges; changed arguments are refused', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const k = await client.createResource(lab(pid, '2026-11-03T17:05:03Z', 'urn:ga-server:id:ehi:h1', 'src-ehi'));
    const d = await client.createResource(lab(pid, '2026-11-03T13:58:00Z', 'urn:ga-server:id:smart:h1', 'src-smart'));
    const call = await setup(client, pid, false);
    const args = { keep: `Observation/${k.id}`, drop: `Observation/${d.id}` };
    const p = await call(args);
    expect(p.json.keep).toMatchObject({ ref: args.keep, name: 'Cholesterol' });
    expect(p.json.result.value).toBe('199 mg/dL');
    expect(p.json.values).toEqual({ from: args.drop, why: 'newer source' });
    expect(await exists(client, args.drop)).toBe(true);
    const swapped = await call({ keep: args.drop, drop: args.keep, confirm: p.json.confirm });
    expect(swapped.msg).toMatch(/changed/);
    expect(await exists(client, args.drop)).toBe(true);
    const done = await call({ ...args, confirm: (await call(args)).json.confirm });
    expect(done.json).toMatchObject({ merged: args.drop, into: args.keep });
    expect(await exists(client, args.drop)).toBe(false);
  });
});

test('remote: preview returns a confirmUrl and its page merges', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const k = await client.createResource(lab(pid, '2026-11-03T17:05:03Z', 'urn:ga-server:id:ehi:h1', 'src-ehi'));
    const d = await client.createResource(lab(pid, '2026-11-03T13:58:00Z', 'urn:ga-server:id:smart:h1', 'src-smart'));
    const call = await setup(client, pid, true);
    const p = await call({ keep: `Observation/${k.id}`, drop: `Observation/${d.id}` });
    expect(p.json.confirm).toBeUndefined();
    const page = takeConfirmPage(p.json.confirmUrl.split('/confirm/')[1]);
    expect(page?.title).toBe('Merge two copies of one record');
    expect(await page?.run()).toEqual({ done: `Merged Observation/${d.id} into Observation/${k.id}.` });
    expect(await exists(client, `Observation/${d.id}`)).toBe(false);
  });
});

test('a missing record is an error result, nothing written', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const k = await client.createResource(lab(pid, '2026-11-03T17:05:03Z', 'urn:ga-server:id:ehi:h1', 'src-ehi'));
    const r = await (await setup(client, pid, false))({ keep: `Observation/${k.id}`, drop: 'Observation/nope' });
    expect(r.error).toBe(true);
    expect(await exists(client, `Observation/${k.id}`)).toBe(true);
  });
});

test('texts cannot call merge_records', () => {
  expect(ALLOWED).not.toContain('merge_records');
});

test('a Condition preview shows its name and date', async () => {
  await onStore(async ({ client }) => {
    const pid = (await client.createResource({ resourceType: 'Patient' })).id as string;
    const cond = (sys: string, src: string) => client.createResource({
      resourceType: 'Condition', subject: { reference: `Patient/${pid}` }, identifier: [{ system: sys, value: 'c' }], code: { text: 'Hypertension' },
      onsetDateTime: '2020-05-06', clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
      meta: { tag: [tag('writer-importer'), tag(src)] },
    });
    const k = await cond('urn:ga-server:id:ehi:h1', 'src-ehi');
    const d = await cond('urn:ga-server:id:smart:h1', 'src-smart');
    const p = await (await setup(client, pid, false))({ keep: `Condition/${k.id}`, drop: `Condition/${d.id}` });
    expect(p.json.keep).toMatchObject({ name: 'Hypertension', date: '2020-05-06' });
    expect(p.json.drop).toMatchObject({ name: 'Hypertension', date: '2020-05-06' });
  });
});
