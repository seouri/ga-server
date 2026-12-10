import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { MedplumClient } from '@medplum/core';
import { takeConfirmPage } from '../src/confirm.ts';
import { registerMaintenanceTools } from '../src/tools/maintenance.ts';

const NOTE = 'Plan: repeat colonoscopy\nin 3 years, per Dr. X.';
const setup = async (remote = true) => {
  const created: any[] = [];
  const doc = (subject: string) => ({ resourceType: 'DocumentReference', id: 'd1', subject: { reference: subject }, content: [{ attachment: { contentType: 'text/plain', data: Buffer.from(NOTE).toString('base64') } }] });
  const client = {
    readResource: async (type: string, id: string) => {
      if (type === 'Patient') return { resourceType: 'Patient', birthDate: '1970-01-01', gender: 'female' };
      if (id === 'd1') return doc('Patient/p');
      if (id === 'ai1') return { ...doc('Patient/p'), id: 'ai1', meta: { tag: [{ system: 'urn:ga-server:tag', code: 'extracted-by-llm' }] } };
      if (type === 'Communication' && id === 'm1') return { resourceType: 'Communication', id: 'm1', status: 'completed', subject: { reference: 'Patient/p' }, payload: [{ contentString: 'Started the new medicine. We will repeat your lab panel in 6 weeks.' }] };
      if (type === 'DiagnosticReport' && id === 'r1') return { resourceType: 'DiagnosticReport', id: 'r1', status: 'final', code: { text: 'x' }, subject: { reference: 'Patient/p' }, conclusion: 'Stable nodule. Recommend follow-up CT chest in 12 months.' };
      if (type === 'DiagnosticReport' && id === 'r2') return { resourceType: 'DiagnosticReport', id: 'r2', status: 'final', code: { text: 'x' }, subject: { reference: 'Patient/p' }, basedOn: [{ reference: 'ServiceRequest/o9' }], presentedForm: [{ contentType: 'text/plain', data: Buffer.from('Impression: mild change. Repeat ultrasound in 6 months.').toString('base64') }] };
      if (type === 'Observation' && id === 'path1') return { resourceType: 'Observation', id: 'path1', status: 'final', code: { text: 'Final diagnosis' }, subject: { reference: 'Patient/p' }, valueString: 'Tubular adenoma. Surveillance colonoscopy in 3 years is recommended.' };
      if (type === 'Observation' && id === 'v1') return { resourceType: 'Observation', id: 'v1', status: 'final', code: { text: 'Weight' }, subject: { reference: 'Patient/p' }, valueQuantity: { value: 70 } };
      if (id === 'other') return doc('Patient/q');
      throw new Error('not found');
    },
    searchResourcePages: async function* () { yield []; },
    searchResources: async (type: string, q: Record<string, string>) => (type === 'Observation' && q['based-on'] === 'ServiceRequest/o9' && q.category === 'study-finding'
      ? [{ resourceType: 'Observation', id: 'f1', status: 'final', code: { text: 'Left ventricle' }, hasMember: [{ display: 'FINDINGS - Mild hypertrophy, recheck echo in 1 year' }] }] : []),
    createResource: async (r: any) => { created.push(r); return { ...r, id: `id${created.length}` }; },
  } as unknown as MedplumClient;
  const server = new McpServer({ name: 't', version: '0' });
  registerMaintenanceTools(server, { client, cfg: {} as never, patientId: 'p', ...(remote && { remote: { publicUrl: 'https://x.example', clientName: 'chat app', log: async () => {} } }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = (await c.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: r.isError, msg: r.content[0].text, json: r.isError ? undefined : JSON.parse(r.content[0].text) };
  };
  return { created, call };
};

describe('postpone', () => {
  it('writes a Basic and Provenance for a listed topic', async () => {
    const { created, call } = await setup();
    const r = await call('postpone', { topic: 'COLORECTAL', until: '2027-03-01', reason: 'after the trip' });
    expect(r.json).toEqual({ topic: 'colorectal', recorded: 'postpone', until: '2027-03-01' });
    expect(created[0]).toMatchObject({
      resourceType: 'Basic', subject: { reference: 'Patient/p' }, code: { coding: [{ system: 'urn:ga-server:reminder', code: 'postpone' }] },
      extension: [{ url: 'urn:ga-server:ext:topic', valueString: 'colorectal' }, { url: 'urn:ga-server:ext:until', valueDate: '2027-03-01' }],
    });
    expect(created[0].created).toMatch(/^\d{4}-/);
    expect(created[1]).toMatchObject({ resourceType: 'Provenance', target: [{ reference: 'Basic/id1' }], agent: [{ who: { display: 'chat app' } }] });
  });
  it('refuses dismiss for a high-importance item; not-now is coded', async () => {
    const { created, call } = await setup();
    const r = await call('postpone', { topic: 'colorectal', dismiss: true });
    expect(r.error).toBe(true);
    expect(r.msg).toContain('not now');
    expect(created).toEqual([]);
    await call('postpone', { topic: 'colorectal' });
    expect(created.filter((x) => x.resourceType === 'Basic').map((x) => x.code.coding[0].code)).toEqual(['not-now']);
  });
  it('refuses an unknown topic and until with dismiss, writing nothing', async () => {
    const { created, call } = await setup();
    expect((await call('postpone', { topic: 'nonsense' })).error).toBe(true);
    expect((await call('postpone', { topic: 'colorectal', until: '2027-03-01', dismiss: true })).error).toBe(true);
    expect(created).toEqual([]);
  });
});

describe('record_followup', () => {
  const args = { topic: 'Colonoscopy', due: '2029-05-01', quote: 'REPEAT colonoscopy in 3  years', documentRef: 'DocumentReference/d1' };
  it('stdio: previews first, writes only with the confirm code', async () => {
    const { created, call } = await setup(false);
    const p = await call('record_followup', args);
    expect(p.json.confirm).toBeTruthy();
    expect(created).toEqual([]);
    expect((await call('record_followup', { ...args, due: '2030-01-01', confirm: p.json.confirm })).error).toBe(true); // changed arguments
    const p2 = await call('record_followup', args);
    expect((await call('record_followup', { ...args, confirm: p2.json.confirm })).json.recorded).toBe('followup');
    expect(created[0]).toMatchObject({
      resourceType: 'Basic', code: { coding: [{ system: 'urn:ga-server:reminder', code: 'followup' }] },
      extension: [{ url: 'urn:ga-server:ext:topic', valueString: 'Colonoscopy' }, { url: 'urn:ga-server:ext:due', valueDate: '2029-05-01' }, { url: 'urn:ga-server:ext:quote', valueString: args.quote }],
    });
    expect(created[1]).toMatchObject({ resourceType: 'Provenance', entity: [{ what: { reference: 'DocumentReference/d1' } }] });
    expect((await call('record_followup', { ...args, confirm: p2.json.confirm })).error).toBe(true); // used
  });
  it('no due: previews as now, records today with due-stated false', async () => {
    const { created, call } = await setup(false);
    const { due: _d, ...nd } = args;
    const today = new Date().toLocaleDateString('en-CA');
    const p = await call('record_followup', nd);
    expect(p.json.due).toBe('now (no date given)');
    expect((await call('record_followup', { ...nd, confirm: p.json.confirm })).json.due).toBe(today);
    expect(created[0].extension).toEqual(expect.arrayContaining([{ url: 'urn:ga-server:ext:due', valueDate: today }, { url: 'urn:ga-server:ext:due-stated', valueBoolean: false }]));
  });
  it('remote: the preview links to the confirm page; the agent cannot confirm, the page writes', async () => {
    const { created, call } = await setup();
    const p = await call('record_followup', args);
    expect(p.json.confirm).toBeUndefined();
    const code = p.json.confirmUrl.split('/').pop();
    await call('record_followup', { ...args, confirm: code });
    expect(created).toEqual([]);
    expect((await takeConfirmPage(code)!.run()).done).toContain('recorded');
    expect(created.map((x) => x.resourceType)).toEqual(['Basic', 'Provenance']);
    expect(created[1].agent[0].who.display).toBe('chat app');
  });
  it('accepts a MyChart message as the source, checking the quote against its text', async () => {
    const { created, call } = await setup(false);
    const m = { ...args, topic: 'Repeat lab panel', quote: 'repeat your lab panel in 6 weeks', documentRef: 'Communication/m1' };
    const p = await call('record_followup', m);
    expect(p.json.confirm).toBeTruthy();
    expect((await call('record_followup', { ...m, quote: 'in 3 months' })).error).toBe(true);
    await call('record_followup', { ...m, confirm: p.json.confirm });
    expect(created[1]).toMatchObject({ resourceType: 'Provenance', entity: [{ what: { reference: 'Communication/m1' } }] });
  });
  it('a note an agent typed from a PDF is accepted, and the preview and the result say so', async () => {
    const ai = { ...args, documentRef: 'DocumentReference/ai1' };
    const { created, call } = await setup(false);
    const p = await call('record_followup', ai);
    expect(p.json.from).toMatch(/agent read/);
    expect((await call('record_followup', { ...ai, confirm: p.json.confirm })).json.from).toMatch(/agent read/);
    expect(created[0].extension).toContainEqual({ url: 'urn:ga-server:ext:extracted-by-llm', valueBoolean: true });
    expect((await call('record_followup', args)).json.from).toBeUndefined();
    const remote = await setup(true);
    expect((await remote.call('record_followup', ai)).json.from).toMatch(/agent read/);
  });
  it('checks the quote against the text notes_search reads: report attachment and findings, a text result', async () => {
    const { created, call } = await setup();
    const ok = async (documentRef: string, quote: string) => !(await call('record_followup', { ...args, documentRef, quote })).error;
    expect(await ok('DiagnosticReport/r2', 'Repeat ultrasound in 6 months')).toBe(true);
    expect(await ok('DiagnosticReport/r2', 'recheck echo in 1 year')).toBe(true);
    expect(await ok('Observation/path1', 'Surveillance colonoscopy in 3 years')).toBe(true);
    expect(await ok('Observation/path1', 'in 5 years')).toBe(false);
    expect(await ok('Observation/v1', '70')).toBe(false); // no text to quote
    expect(created).toEqual([]);
  });
  it('an impossible date fails validation cleanly', async () => {
    const { created, call } = await setup();
    expect((await call('record_followup', { ...args, due: '2027-13-01' })).error).toBe(true);
    expect(created).toEqual([]);
  });
  it('refuses a quote not in the document, another patient\'s or a missing document', async () => {
    const { created, call } = await setup();
    expect((await call('record_followup', { ...args, quote: 'in 5 years' })).error).toBe(true);
    expect((await call('record_followup', { ...args, documentRef: 'DocumentReference/other' })).error).toBe(true);
    const rep = { ...args, topic: 'Chest CT', quote: 'follow-up CT chest in 12 months', documentRef: 'DiagnosticReport/r1' };
    expect((await call('record_followup', rep)).error).toBeFalsy();
    expect((await call('record_followup', { ...rep, quote: 'repeat colonoscopy' })).error).toBe(true);
    expect((await call('record_followup', { ...args, documentRef: 'DocumentReference/none' })).error).toBe(true);
    expect(created).toEqual([]);
  });
});

describe('postpone done', () => {
  it('needs a method from the rule, then records', async () => {
    const { created, call } = await setup();
    const miss = await call('postpone', { topic: 'colorectal', done: { date: '2024' } });
    expect(miss.error).toBe(true);
    expect(miss.msg).toContain('method must be one of: colonoscopy, stool test (FIT or gFOBT)');
    expect(created).toEqual([]);
    const r = await call('postpone', { topic: 'colorectal', done: { date: '2024-05', method: 'Colonoscopy', where: 'City GI' }, reason: 'told me' });
    expect(r.json).toEqual({ topic: 'colorectal', recorded: 'done', date: '2024-05' });
    expect(created[0]).toMatchObject({ code: { coding: [{ code: 'done' }] }, extension: [
      { url: 'urn:ga-server:ext:topic', valueString: 'colorectal' }, { url: 'urn:ga-server:ext:done-date', valueString: '2024-05' },
      { url: 'urn:ga-server:ext:method', valueString: 'colonoscopy' }, { url: 'urn:ga-server:ext:where', valueString: 'City GI' }] });
    expect(created[1].reason[0].text).toBe('done "colorectal" 2024-05 colonoscopy at City GI: told me');
  });
  it('refuses a screening done with no method', async () => {
    const { call } = await setup();
    expect((await call('postpone', { topic: 'colorectal', done: { date: '2024' } })).error).toBe(true);
  });
  it('refuses until, dismiss, a future date and a bad date', async () => {
    const { created, call } = await setup();
    const done = { date: '2024', method: 'colonoscopy' };
    expect((await call('postpone', { topic: 'colorectal', done, until: '2027-03-01' })).error).toBe(true);
    expect((await call('postpone', { topic: 'colorectal', done, dismiss: true })).error).toBe(true);
    expect((await call('postpone', { topic: 'colorectal', done: { ...done, date: '2999-01' } })).error).toBe(true);
    expect((await call('postpone', { topic: 'colorectal', done: { ...done, date: '2024-13' } })).error).toBe(true);
    expect(created).toEqual([]);
  });
});
