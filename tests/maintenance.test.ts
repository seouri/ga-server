import { expect, test } from 'vitest';
import type { Basic, Endpoint, Observation, Resource } from '@medplum/fhirtypes';
import type { MedplumClient } from '@medplum/core';
import { byTheWay, healthMaintenance, combine, epicPlans, performedOf, REMINDER, upcoming, vaccineItems } from '../src/maintenance.ts';
import type { Item } from '../src/maintenance.ts';
import { loadRules } from '../src/screenings.ts';
import type { GuidelineItem, Rules, Status } from '../src/screenings.ts';

const rules = { edition: 't', topics: [
  { id: 'colorectal', epic: ['COLORECTAL', 'CRCS'] }, { id: 'prostate', epic: ['PSA', 'PROSTATE'] },
] } as unknown as Rules;
const g = (topic: string, grade: string, status: Status, dueDate?: string): GuidelineItem =>
  ({ topic, name: topic, grade, status, ...(dueDate && { dueDate }), reason: 'r', why: 'w', cost: 'c', citation: 'USPSTF' });
const hm = (topic: string, next: string | undefined, valueString: string, last?: string, src = '2026-10-15'): Observation => ({
  resourceType: 'Observation', status: 'final', id: 'o1', code: { text: `Health maintenance: ${topic}` }, valueString,
  extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: src }],
  ...((next || last) && { component: [...(next ? [{ code: { text: 'Next due date' }, valueDateTime: next }] : []), ...(last ? [{ code: { text: 'Last completed date' }, valueDateTime: last }] : [])] }),
});
const rem = (code: string, topic: string, created: string, ext: Basic['extension'] = []): Basic => ({
  resourceType: 'Basic', created, code: { coding: [{ system: REMINDER, code }] },
  extension: [{ url: 'urn:ga-server:ext:topic', valueString: topic }, ...ext],
});
const run = (gl: GuidelineItem[], plans = epicPlans([]), reminders: Basic[] = [], asOf = '2026-11-03', vax: Item[] = []) =>
  combine(gl, vax, plans, reminders, rules, asOf);

test("doctor's plan and guideline both shown, earlier date drives", () => {
  const [i] = run([g('colorectal', 'A', 'done', '2034-01-01')], epicPlans([hm('COLORECTAL SCREENING', '2027-05-01', 'Not Due')]));
  expect(i).toMatchObject({ dueDate: '2027-05-01', guideline: { dueDate: '2034-01-01' }, doctorsPlan: { due: '2027-05-01', asOf: '2026-10-15' } });
});

test('an Epic topic with no rule is its own follow-up', () => {
  const out = run([], epicPlans([hm('* LIPID PANEL - YEARLY', '2027-10-15', 'Not Due')]));
  expect(out).toHaveLength(1);
  expect(out[0].name).toBe('LIPID PANEL - YEARLY');
  expect(out[0]).toMatchObject({ kind: 'follow-up', importance: 'medium', status: 'done' });
});

test('Epic Not Due with next due on or before the export is a placeholder; last completed is evidence', () => {
  const [i] = run([], epicPlans([hm('PSA SCREENING DECISION', '2026-11-04', 'Not Due', '2026-11-03', '2026-11-04')]), [], '2026-11-07');
  expect(i.doctorsPlan?.due).toBeUndefined();
  expect(i.status).toBe('done');
  expect(i.dueDate).toBeUndefined();
  expect(i.evidence).toEqual([{ date: '2026-11-03', by: "completed (doctor's plan)", id: 'Observation/o1' }]);
});

test('Epic Not Due with a future next due keeps its date; Overdue/Due are unaffected', () => {
  const [a] = run([], epicPlans([hm('X', '2026-11-20', 'Not Due', '2026-11-03', '2026-11-04')]), [], '2026-11-07');
  expect(a).toMatchObject({ dueDate: '2026-11-20', status: 'due soon' });
  const [b] = run([], epicPlans([hm('Y', '2026-11-04', 'Overdue', undefined, '2026-11-04')]), [], '2026-11-07');
  expect(b).toMatchObject({ dueDate: '2026-11-04', status: 'overdue' });
  const [c] = run([], epicPlans([hm('Z', '2026-11-04', 'Due', undefined, '2026-11-04')]), [], '2026-11-07');
  expect(c).toMatchObject({ dueDate: '2026-11-04', status: 'overdue' });
});

test('Epic date before birth is not a date', () => {
  const [i] = run([], epicPlans([hm('CRCS', '1976-05-21', 'Overdue')], '1980-01-01'));
  expect(i.doctorsPlan?.due).toBeUndefined();
  expect(i).toMatchObject({ status: 'overdue', importance: 'high' });
});

test('postpone hides until its date, then not', () => {
  const r = [rem('postpone', 'colorectal', '2026-11-01', [{ url: 'urn:ga-server:ext:until', valueDate: '2026-12-01' }])];
  const gl = [g('colorectal', 'A', 'due')];
  expect(run(gl, [], r)[0]).toMatchObject({ status: 'postponed', nextMention: '2026-12-01' });
  expect(run(gl, [], r, '2026-12-02')[0]).toMatchObject({ status: 'due' });
});

test('not now by importance', () => {
  const r = (t: string) => [rem('not-now', t, '2026-11-01')];
  expect(run([g('colorectal', 'A', 'due')], [], r('colorectal'))[0].nextMention).toBe('2026-11-15');
  expect(run([], epicPlans([hm('X', '2027-10-15', 'Not Due')]), r('X'))[0].nextMention).toBe('2026-12-31');
  expect(run([g('prostate', 'C', 'discuss')], [], r('prostate'))[0].nextMention).toBe('2027-11-01');
});

test('dismiss only for low items', () => {
  const gl = [g('prostate', 'C', 'discuss'), g('colorectal', 'A', 'due')];
  const out = run(gl, [], [rem('dismiss', 'prostate', '2026-11-01'), rem('dismiss', 'colorectal', '2026-11-01')]);
  expect(out.find((i) => i.topic === 'prostate')!.nextMention).toBeNull();
  expect(out.find((i) => i.topic === 'colorectal')!.nextMention).toBeUndefined();
});

test('agent follow-up joins an engine topic and not-for-you drops without a plan', () => {
  const q = [rem('followup', 'colorectal', '2026-10-01', [{ url: 'urn:ga-server:ext:due', valueDate: '2026-12-01' }, { url: 'urn:ga-server:ext:quote', valueString: 'repeat in 6 weeks' }])];
  const out = run([g('colorectal', 'A', 'done', '2034-01-01'), g('prostate', 'C', 'not for you')], [], q);
  expect(out).toHaveLength(1);
  expect(out[0]).toMatchObject({ dueDate: '2026-12-01', status: 'due soon', doctorsPlan: { from: 'agent', quote: 'repeat in 6 weeks', asOf: '2026-10-01' } });
});

test('a follow-up quoted from a document an agent read keeps that flag on the plan', () => {
  const q = [rem('followup', 'Chest CT', '2026-10-01', [{ url: 'urn:ga-server:ext:due', valueDate: '2027-10-01' }, { url: 'urn:ga-server:ext:extracted-by-llm', valueBoolean: true }])];
  expect(run([], [], q)[0].doctorsPlan).toMatchObject({ from: 'agent', flags: ['read from a document by AI'] });
  expect(run([], [], [rem('followup', 'Chest CT', '2026-10-01', [{ url: 'urn:ga-server:ext:due', valueDate: '2027-10-01' }])])[0].doctorsPlan?.flags).toBeUndefined();
});

test('a follow-up with no stated due date is due on the day recorded, overdue the next day, until done', () => {
  const q = [rem('followup', 'Repeat BP check', '2026-11-03', [{ url: 'urn:ga-server:ext:due', valueDate: '2026-11-03' }, { url: 'urn:ga-server:ext:due-stated', valueBoolean: false }])];
  expect(run([], [], q, '2026-11-03')[0]).toMatchObject({ kind: 'follow-up', dueDate: '2026-11-03', status: 'due soon' });
  expect(run([], [], q, '2026-11-04')[0]).toMatchObject({ status: 'overdue', importance: 'high' });
  expect(run([], [], [...q, rem('done', 'Repeat BP check', '2026-11-05')], '2026-11-06')[0]?.status).not.toBe('overdue');
});

test('vaccine statuses map', () => {
  const rec = [{ date: '2020-01-01', source: 's' }];
  const v = { edition: '2025', results: [
    { vaccine: 'a', status: 'complete', records: rec, reason: 'ra' }, { vaccine: 'b', status: 'immune', records: [], reason: '' },
    { vaccine: 'c', status: 'due', records: [], reason: '' }, { vaccine: 'd', status: 'overdue', records: rec, reason: '' },
    { vaccine: 'e', status: 'overdue', records: [], reason: '' }, { vaccine: 'f', status: 'not-recommended', records: [], reason: '' },
    { vaccine: 'g', status: 'not-evaluated', records: [], reason: 'shared decision' },
  ] };
  const items = vaccineItems(v as unknown as Parameters<typeof vaccineItems>[0]);
  expect(items.map((i) => [i.status, i.importance])).toEqual([
    ['done', 'low'], ['done', 'low'], ['due', 'medium'], ['overdue', 'high'], ['overdue', 'medium'], ['not for you', 'low'], ['discuss', 'low'],
  ]);
  expect(items[6].why).toBe('shared decision');
  expect(items[0].guideline?.citation).toContain('2025');
  expect(run([], [], [], '2026-11-03', items).map((i) => i.topic)).toEqual(['d', 'e', 'c', 'g', 'a', 'b']);
});

const vax = (vaccine: string, status: string, records: { date: string; source: string }[] = []) => ({ vaccine, status, records, reason: 'r' });
const vitems = (...v: ReturnType<typeof vax>[]) => vaccineItems({ edition: '2025', results: v } as unknown as Parameters<typeof vaccineItems>[0]);

test('Epic vaccine topics join the vaccine items; Haemophilus is not flu and Aged Out is dropped', () => {
  const v = vitems(vax('zoster', 'due'), vax('covid-19', 'complete'), vax('influenza', 'due'), vax('td-tdap', 'complete'), vax('pneumococcal', 'complete'), vax('hepatitis-a', 'complete'));
  const plans = epicPlans([hm('ZOSTER VACCINE', '2026-12-01', 'Due Soon'), hm('COVID-19 Vaccine', '2027-10-15', 'Not Due'), hm('FLU "SEASONAL"', '2026-12-30', 'Due Soon'),
    hm('DTAP/TDAP/TD VACCINE', '2030-01-01', 'Not Due'), hm('PNEUMOCOCCAL VACCINE(S) 50+', '2031-01-01', 'Not Due'), hm('HEPATITIS A VACCINE', undefined, 'Completed'),
    hm('HAEMOPHILUS INFLUENZA VACCINE', undefined, 'Aged Out')]);
  const out = run([], plans, [], '2026-11-03', v);
  expect(out).toHaveLength(6);
  expect(out.every((i) => i.kind === 'vaccine' && i.doctorsPlan)).toBe(true);
  expect(out.find((i) => i.topic === 'influenza')!.doctorsPlan?.due).toBe('2026-12-30');
  expect(out.find((i) => i.topic === 'td-tdap')).toMatchObject({ status: 'done', dueDate: '2030-01-01' });
  expect(out.find((i) => i.topic === 'covid-19')!.doctorsPlan?.due).toBe('2027-10-15');
});

test('Epic Overdue without a date: a dated record GA holds keeps the guideline status; without one, overdue', () => {
  const last = { date: '2024-01-01', by: 'colonoscopy' };
  const [held] = run([{ ...g('colorectal', 'A', 'done', '2034-01-01'), last }], epicPlans([hm('COLORECTAL SCREENING: FIT TESTING', undefined, 'Overdue')]));
  expect(held).toMatchObject({ status: 'done', dueDate: '2034-01-01', doctorsPlan: { status: 'Overdue' } });
  const [none] = run([g('colorectal', 'A', 'done', '2034-01-01')], epicPlans([hm('COLORECTAL SCREENING: FIT TESTING', undefined, 'Overdue')]));
  expect(none.status).toBe('overdue');
  const [dated] = run([{ ...g('colorectal', 'A', 'done', '2034-01-01'), last }], epicPlans([hm('CRCS', '2026-01-01', 'Overdue')]));
  expect(dated.status).toBe('overdue'); // an Epic plan with its own date still wins
});

test('a dateless guideline status keeps its meaning against a plan date', () => {
  const plan = epicPlans([hm('COLORECTAL SCREENING: FIT TESTING', '2027-10-15', 'Not Due'), hm('PSA', '2027-10-15', 'Not Due'), hm('* LIPID PROFILE', '2027-10-15', 'Not Due')]);
  const out = run([g('colorectal', 'A', 'due'), g('prostate', 'C', 'discuss'), g('lipid', 'B', 'not for you')], plan);
  expect(out.find((i) => i.topic === 'colorectal')).toMatchObject({ status: 'due', dueDate: '2027-10-15' });
  expect(out.find((i) => i.topic === 'prostate')).toMatchObject({ status: 'discuss' });
  expect(out.find((i) => i.topic === 'lipid' || i.name === 'LIPID PROFILE')).toMatchObject({ status: 'done' });
  const od = run([g('prostate', 'C', 'discuss'), g('colorectal', 'A', 'overdue')], epicPlans([hm('PSA', undefined, 'Overdue'), hm('CRCS', '2027-10-15', 'Not Due')]));
  expect(od.map((i) => i.status)).toEqual(['overdue', 'overdue']);
  const soon = run([g('prostate', 'C', 'discuss')], epicPlans([hm('PSA', '2026-12-01', 'Due Soon')]));
  expect(soon[0].status).toBe('due soon');
});

test('Aged Out: follow-up dropped, joined item unchanged; reminders match the cleaned name', () => {
  const aged = epicPlans([hm('HAEMOPHILUS INFLUENZA VACCINE', undefined, 'Aged Out'), hm('CRCS', undefined, 'Aged Out')]);
  const out = run([g('colorectal', 'A', 'due')], aged);
  expect(out).toHaveLength(1);
  expect(out[0].status).toBe('due');
  const f = run([], epicPlans([hm('* LIPID PROFILE', '2027-10-15', 'Not Due')]), [rem('not-now', 'LIPID PROFILE', '2026-11-01')]);
  expect(f[0]).toMatchObject({ name: 'LIPID PROFILE', nextMention: '2026-12-31' });
});

// Epic topic names against the shipped rules: care and diagnostic checks never join a screening.
test('care-check names stay their own follow-ups; screening names join', () => {
  const real = loadRules();
  const gl = [g('diabetes', 'B', 'done'), g('prostate', 'C', 'done'), g('hiv', 'A', 'done'), g('breast', 'B', 'done')];
  const plans = epicPlans(['* LIPID PANEL - YEARLY', 'HEMOGLOBIN A1C', 'DIABETES FOOT EXAM', 'PSA MONITORING', 'HIV VIRAL LOAD', 'BREAST BIOPSY FOLLOW-UP'].map((t) => hm(t, '2028-01-01', 'Not Due')));
  const out = combine(gl, [], plans, [], real, '2026-11-03');
  expect(out.filter((i) => i.kind === 'screening').every((i) => !i.doctorsPlan)).toBe(true);
  expect(out.filter((i) => i.kind === 'follow-up')).toHaveLength(6);
  const joined = combine([g('diabetes', 'B', 'done')], [], epicPlans([hm('GLUCOSE OR A1C SCREENING', '2028-01-01', 'Not Due')]), [], real, '2026-11-03');
  expect(joined).toHaveLength(1);
  expect(joined[0].doctorsPlan).toMatchObject({ topic: 'GLUCOSE OR A1C SCREENING', due: '2028-01-01' });
});

test('an undated Epic Overdue is never hidden by a dated plan', () => {
  const plans = epicPlans([hm('COLORECTAL CANCER SCREENING', undefined, 'Overdue'), hm('CRCS FOLLOW-UP', '2028-01-01', 'Not Due')]);
  const [i] = run([g('colorectal', 'A', 'done')], plans);
  expect(i.status).toBe('overdue');
  expect(i.doctorsPlan?.topic).toBe('COLORECTAL CANCER SCREENING');
  const [j] = run([g('colorectal', 'A', 'done')], [...plans].reverse());
  expect(j.status).toBe('overdue');
});

test('a dateless Epic "Due" or "Due Soon" makes a done item due', () => {
  for (const s of ['Due', 'Due Soon']) expect(run([g('colorectal', 'A', 'done')], epicPlans([hm('COLORECTAL', undefined, s)]))[0].status).toBe('due');
  expect(run([g('colorectal', 'A', 'done')], epicPlans([hm('COLORECTAL', undefined, 'Not Due')]))[0].status).toBe('done');
});

test('Epic topics match whole words; a plan never revives a not-for-you item', () => {
  const real = loadRules();
  const cervical = g('cervical', 'A', 'not for you');
  const out = combine([cervical], [], epicPlans([hm('CPAP COMPLIANCE CHECK', '2027-01-01', 'Not Due')]), [], real, '2026-11-03');
  expect(out.map((i) => [i.topic, i.kind])).toEqual([['CPAP COMPLIANCE CHECK', 'follow-up']]);
  const matching = combine([cervical], [], epicPlans([hm('PAP SMEAR', '2027-01-01', 'Not Due')]), [], real, '2026-11-03');
  expect(matching.map((i) => [i.topic, i.kind])).toEqual([['PAP SMEAR', 'follow-up']]);
  const flu = combine([], vitems(vax('influenza', 'due')), epicPlans([hm('FLU VACCINE, SEASONAL', '2027-01-01', 'Not Due'), hm('INFLUENZA TYPE B TITER', undefined, 'Due')]), [], real, '2026-11-03');
  expect(flu.find((i) => i.topic === 'influenza')?.doctorsPlan?.topic).toBe('FLU VACCINE, SEASONAL');
});

test('an undated Due plan is not hidden by a later dated Not Due', () => {
  const plans = epicPlans([hm('CRCS FOLLOW-UP', '2028-01-01', 'Not Due'), hm('COLORECTAL CANCER SCREENING', undefined, 'Due')]);
  expect(run([g('colorectal', 'A', 'done')], plans)[0].status).toBe('due');
  expect(run([g('colorectal', 'A', 'done')], [...plans].reverse())[0].status).toBe('due');
});

test('byTheWay names the most important item to raise, counts the rest, and respects not-now', () => {
  const items = run([g('colorectal', 'A', 'overdue', '2026-03-01'), g('prostate', 'C', 'discuss')], epicPlans([hm('LIPID PANEL - YEARLY', '2026-12-01', 'Not Due')]));
  expect(byTheWay(items, '2026-11-03')).toEqual({ line: 'By the way, colorectal is overdue since March 2026, plus 1 other item. Want to review it now?', topic: 'colorectal' });
  const quiet = run([g('colorectal', 'A', 'overdue', '2026-03-01')], epicPlans([]), [rem('not-now', 'colorectal', '2026-11-01')]);
  expect(byTheWay(quiet, '2026-11-03')).toBeUndefined();
  expect(byTheWay(run([g('prostate', 'C', 'discuss')]), '2026-11-03')).toBeUndefined(); // low and discuss are never raised
});

test('upcoming lists items due within the window, soonest first', () => {
  const items = run([g('colorectal', 'A', 'done', '2027-02-01')], epicPlans([hm('LIPID PANEL - YEARLY', '2026-12-01', 'Not Due'), hm('EYE EXAM', '2028-01-01', 'Not Due')]));
  expect(upcoming(items, '2026-11-03').map((i) => [i.name, i.dueDate])).toEqual([['LIPID PANEL - YEARLY', '2026-12-01'], ['colorectal', '2027-02-01']]);
  expect(upcoming(items, '2026-11-03', 1).map((i) => i.name)).toEqual(['LIPID PANEL - YEARLY']);
});

test("Epic's note to clinicians is dropped from topic names", () => {
  expect(epicPlans([hm('PSA SCREEN DECISION: UPDATE W "EDIT MODIFIERS"', '2027-01-01', 'Not Due')])[0].topic).toBe('PSA SCREEN DECISION');
});

test('no Observation read of a health maintenance check includes Apple Health data', async () => {
  const qs: Record<string, string>[] = [];
  const client = {
    readResource: async () => ({ resourceType: 'Patient', birthDate: '1970-01-01', gender: 'female' }),
    searchResourcePages: async function* (type: string, q: Record<string, string>) { if (type === 'Observation') qs.push(q); yield []; },
  } as unknown as MedplumClient;
  await healthMaintenance(client, 'p', '2026-11-07');
  expect(qs.filter((q) => q['code:text'] !== 'Health maintenance').every((q) => q['_tag:not'] === 'urn:ga-server:tag|src-apple-health')).toBe(true);
  expect(qs.length).toBeGreaterThanOrEqual(2);
});

test('an Epic due date on the birth date is a placeholder, not a date', () => {
  expect(epicPlans([hm('CRCS', '1976-05-21', 'Overdue')], '1976-05-21')[0].due).toBeUndefined();
});

test('two reminders on the same day: the later save wins', () => {
  const nn = { ...rem('not-now', 'colorectal', '2026-11-01'), meta: { lastUpdated: '2026-11-01T09:00:00Z' } };
  const pp = { ...rem('postpone', 'colorectal', '2026-11-01', [{ url: 'urn:ga-server:ext:until', valueDate: '2027-06-01' }]), meta: { lastUpdated: '2026-11-01T15:00:00Z' } };
  for (const order of [[nn, pp], [pp, nn]]) expect(run([g('colorectal', 'A', 'overdue', '2026-03-01')], epicPlans([]), order)[0].status).toBe('postponed');
});

const doneBasic = (topic: string, date: string, method?: string): Basic => ({
  ...rem('done', topic, '2026-11-03', [{ url: 'urn:ga-server:ext:done-date', valueString: date }, ...(method ? [{ url: 'urn:ga-server:ext:method', valueString: method }] : [])]), id: 'b1',
});
const withBasics = (basics: Basic[], birthDate = '1971-01-01', gender = 'female', asOf = '2026-11-03') => healthMaintenance({
  readResource: async () => ({ resourceType: 'Patient', birthDate, gender }),
  // a current statin, fatty liver and prediabetes, so the monitoring rules apply too
  searchResourcePages: async function* (type: string) { yield type === 'Basic' ? basics : type === 'MedicationRequest' ? [onStatin] : type === 'Condition' ? [fattyLiver, { ...fattyLiver, id: 'c3', code: { text: 'Prediabetes' } }] : []; },
} as unknown as MedplumClient, 'p', asOf);
const onStatin = { resourceType: 'MedicationRequest', id: 'm1', status: 'active', medicationCodeableConcept: { text: 'atorvastatin 40 mg tablet' }, authoredOn: '2020-01-01' };
const fattyLiver = { resourceType: 'Condition', id: 'c1', clinicalStatus: { coding: [{ code: 'active' }] }, category: [{ coding: [{ code: 'problem-list-item' }] }], code: { text: 'Fatty liver' } };

test('combine: a done reminder counts as evidence', async () => {
  const c = (await withBasics([doneBasic('colorectal', '2024-05', 'colonoscopy')])).items.find((i) => i.topic === 'colorectal');
  expect(c).toMatchObject({ status: 'done', dueDate: '2034-05-01', evidence: [{ date: '2024-05-01', by: 'colonoscopy', source: 'you told GA' }] });
  expect((await withBasics([doneBasic('colorectal', '2024', 'colonoscopy')])).items.find((i) => i.topic === 'colorectal')?.evidence[0].date).toBe('2024-01-01');
});

test('every screening method a done reminder can name is read back by its rule', async () => {
  for (const t of loadRules().topics) for (const d of t.doneBy) {
    const birth = `${2026 - Math.max(t.ages[0], d.minAge ?? 0) - 1}-01-01`;
    const i = (await withBasics([doneBasic(t.id, '2026-09', d.name)], birth, t.sex ?? 'female')).items.find((x) => x.topic === t.id);
    expect(i?.evidence[0]?.by, `${t.id}: ${d.name}`).toBe(d.name);
  }
});

test('a done reminder clears a joined plan written on or before it was told; a newer plan still applies', async () => {
  const plans = epicPlans([hm('LIPID PANEL - YEARLY', '2026-10-01', 'Overdue')]);
  expect(run([], plans, [doneBasic('LIPID PANEL - YEARLY', '2026-09')])[0]).toMatchObject({ status: 'done', nextMention: null });
  const told = (created: string) => ({ ...doneBasic('colorectal', '2024', 'colonoscopy'), created });
  const bad = [hm('CRCS SCREENING', '2025-01-01', 'Overdue'), hm('COLORECTAL CANCER SCREENING', undefined, 'Overdue')]; // asOf 2026-10-15
  for (const p of bad) {
    const [i] = run([g('colorectal', 'A', 'done', '2034-01-01')], epicPlans([p]), [told('2026-11-07')], '2026-11-07');
    expect(i).toMatchObject({ status: 'done', dueDate: '2034-01-01' });
    expect(run([g('colorectal', 'A', 'done', '2034-01-01')], epicPlans([p]), [told('2026-10-01')], '2026-11-07')[0].status).toBe('overdue');
  }
  const real = (await withBasics([{ ...doneBasic('colorectal', '2024', 'colonoscopy'), created: '2026-11-07' }], '1971-01-01', 'female', '2026-11-07')).items.find((x) => x.topic === 'colorectal');
  expect(real?.evidence[0].id).toBe('Basic/b1');
});

// Fake store that honours the Observation filters healthMaintenance and vaccineGaps use.
const obsStore = (): { client: MedplumClient; qs: Record<string, string>[] } => {
  const apple = { meta: { tag: [{ system: 'urn:ga-server:tag', code: 'src-apple-health' }] } };
  const cat = (c: string) => ({ category: [{ coding: [{ code: c }] }] });
  const all = [
    { resourceType: 'Observation', id: 'l1', status: 'final', ...cat('laboratory'), code: { text: 'Hemoglobin A1c' }, effectiveDateTime: '2025-05-01', valueQuantity: { value: 5.4 } },
    { resourceType: 'Observation', id: 'v1', status: 'final', ...cat('vital-signs'), code: { text: 'Weight' }, effectiveDateTime: '2025-05-01' },
    { resourceType: 'Observation', id: 'x1', status: 'final', ...cat('exam'), code: { text: 'Spirometry' }, effectiveDateTime: '2025-05-01' },
    { resourceType: 'Observation', id: 'u1', status: 'final', code: { text: 'Hepatitis B surface antibody' }, valueString: 'Immune', effectiveDateTime: '2024-01-01' },
    { resourceType: 'Observation', id: 'a1', status: 'final', ...apple, ...cat('vital-signs'), code: { text: 'Heart rate' } },
    { resourceType: 'Observation', id: 'h1', status: 'final', code: { text: 'Health maintenance: LIPID PANEL - YEARLY' }, valueString: 'Overdue',
      extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: '2026-01-01' }], component: [{ code: { text: 'Next due date' }, valueDateTime: '2026-02-01' }] },
  ] as unknown as Observation[];
  const qs: Record<string, string>[] = [];
  const client = {
    readResource: async () => ({ resourceType: 'Patient', birthDate: '1970-01-01', gender: 'female' }),
    searchResourcePages: async function* (type: string, q: Record<string, string>) {
      if (type !== 'Observation') { yield []; return; }
      qs.push(q);
      const has = (o: Observation, c: string) => o.category?.some((x) => x.coding?.some((k) => c.split(',').includes(k.code ?? '')));
      yield all.filter((o) => (!q['_tag:not'] || !o.meta?.tag?.some((t) => t.code === 'src-apple-health'))
        && (!q['code:text'] || o.code?.text?.startsWith(q['code:text']))
        && (!q.category || has(o, q.category)) && (q['category:missing'] !== 'true' || !o.category?.length));
    },
  } as unknown as MedplumClient;
  return { client, qs };
};

test('healthMaintenance: one non-Apple Observation load', async () => {
  const { client, qs } = obsStore();
  await healthMaintenance(client, 'p', '2026-11-07');
  expect(qs.length).toBeLessThanOrEqual(2); // the plan read and one load; was 4
});

test('a follow-up an agent recorded is done once GA holds a finished report or procedure of that name dated on or after it', async () => {
  const fu = rem('followup', 'LIPID PROFILE', '2026-11-07', [{ url: 'urn:ga-server:ext:due', valueDate: '2026-12-15' }]);
  const report = (status: string, date: string) => ({ resourceType: 'DiagnosticReport', id: `r-${status}-${date}`, status, code: { text: 'LIPID PROFILE' }, effectiveDateTime: `${date}T21:36:00Z` });
  const load = (reports: object[]) => healthMaintenance({
    readResource: async () => ({ resourceType: 'Patient', birthDate: '1976-01-01', gender: 'male' }),
    searchResourcePages: async function* (type: string) { yield type === 'Basic' ? [fu] : type === 'DiagnosticReport' ? reports : []; },
  } as unknown as MedplumClient, 'p', '2026-12-20').then((r) => r.items.find((i) => i.name === 'LIPID PROFILE'));
  expect(await load([report('final', '2026-12-14')])).toMatchObject({ status: 'done', nextMention: null, evidence: [{ date: '2026-12-14', by: 'LIPID PROFILE', id: 'DiagnosticReport/r-final-2026-12-14' }] });
  // an order (status unknown) or a report from before the plan was written does not count
  expect(await load([report('unknown', '2026-12-14'), report('final', '2026-11-03')])).toMatchObject({ status: 'overdue' });
});

test("once a recorded follow-up is done, Epic's plan for the same topic drives the item again", () => {
  const fu = rem('followup', 'LIPID PROFILE', '2026-11-07', [{ url: 'urn:ga-server:ext:due', valueDate: '2026-12-15' }]);
  const plans = epicPlans([hm('* LIPID PROFILE', '2027-11-03', 'Not Due', '2026-11-03', '2026-11-04')]);
  const [i] = combine([], [], plans, [fu], rules, '2027-11-10', [{ name: 'LIPID PROFILE', date: '2026-12-14', id: 'DiagnosticReport/r' }]);
  expect(i).toMatchObject({ status: 'overdue', dueDate: '2027-11-03', doctorsPlan: { from: 'epic' } });
  expect(i.nextMention).toBeUndefined();
});

test('a recorded follow-up: a finished procedure completes it; a later record does not count as of an earlier day; a report of a broader name does not', () => {
  const fu = (topic: string) => rem('followup', topic, '2026-11-07', [{ url: 'urn:ga-server:ext:due', valueDate: '2026-12-15' }]);
  const at = (topic: string, records: object[], asOf = '2026-12-20') => combine([], [], [], [fu(topic)], rules, asOf, records.map((r) => performedOf(r as never)!).filter(Boolean))[0];
  const proc = { resourceType: 'Procedure', id: 'p1', status: 'completed', code: { text: 'Colonoscopy' }, performedDateTime: '2026-12-01' };
  expect(at('COLONOSCOPY', [proc])).toMatchObject({ status: 'done', evidence: [{ id: 'Procedure/p1' }] });
  expect(at('COLONOSCOPY', [{ ...proc, status: 'not-done' }])?.status).toBe('overdue');
  expect(at('COLONOSCOPY', [proc], '2026-11-30')?.status).not.toBe('done'); // the procedure is after that day
  expect(at('MRI', [{ ...proc, code: { text: 'MRI KNEE' } }])?.status).toBe('overdue');
  const ai = { ...proc, meta: { tag: [{ system: 'urn:ga-server:tag', code: 'extracted-by-llm' }] } };
  expect(at('COLONOSCOPY', [ai])?.evidence[0]).toMatchObject({ id: 'Procedure/p1', flags: ['read from a document by AI'] });
});

test('monitoring: a current statin brings the lipid item, done by a lipid panel; a stopped one does not', async () => {
  const fu = rem('followup', 'LIPID PROFILE', '2026-11-07', [{ url: 'urn:ga-server:ext:due', valueDate: '2026-12-15' }]);
  const lipid = { resourceType: 'DiagnosticReport', id: 'r1', status: 'final', code: { text: 'LIPID PROFILE' }, effectiveDateTime: '2026-12-14T21:36:00Z' };
  const load = (med: object) => healthMaintenance({
    readResource: async () => ({ resourceType: 'Patient', birthDate: '1976-01-01', gender: 'male' }),
    searchResourcePages: async function* (type: string) {
      yield type === 'Basic' ? [fu] : type === 'DiagnosticReport' ? [lipid] : type === 'MedicationRequest' ? [med] : type === 'Condition' ? [fattyLiver] : [];
    },
  } as unknown as MedplumClient, 'p', '2026-12-20').then((r) => r.items);
  const items = await load({ ...onStatin, authoredOn: '2026-11-03' });
  // the recorded follow-up joins the statin item, and the panel after it completes it
  expect(items.filter((i) => /lipid/i.test(i.name))).toHaveLength(1);
  expect(items.find((i) => i.topic === 'statin-lipids')).toMatchObject({ kind: 'monitoring', importance: 'medium', status: 'done', dueDate: '2027-12-14',
    evidence: [{ date: '2026-12-14', by: 'lipid panel', id: 'DiagnosticReport/r1' }], guideline: { citation: expect.stringContaining('10.1161/CIR.0000000000001423') } });
  expect(items.find((i) => i.topic === 'fatty-liver-fib4')).toMatchObject({ kind: 'monitoring', status: 'due' });
  const stopped = await load({ ...onStatin, status: 'stopped' });
  expect(stopped.find((i) => i.topic === 'statin-lipids')).toBeUndefined();
});

test('questionnaire and social-history results count as screening evidence', async () => {
  const audit = { resourceType: 'Observation', id: 'a1', status: 'final', category: [{ coding: [{ code: 'survey' }] }, { coding: [{ code: 'social-history' }] }], code: { text: 'AUDIT-C Score' }, effectiveDateTime: '2026-11-03' };
  const r = await healthMaintenance({
    readResource: async () => ({ resourceType: 'Patient', birthDate: '1976-01-01', gender: 'male' }),
    searchResourcePages: async function* (type: string, q: Record<string, string>) { yield type === 'Observation' && !q['code:text'] ? [audit] : []; },
  } as unknown as MedplumClient, 'p', '2026-12-20');
  expect(r.items.find((i) => i.topic === 'alcohol')).toMatchObject({ status: 'done', evidence: [{ date: '2026-11-03', by: 'alcohol questionnaire (AUDIT-C or AUDIT)' }] });
});

test('medications are read in pages small enough to hold their included Medications', async () => {
  const r = await healthMaintenance({
    readResource: async () => ({ resourceType: 'Patient', birthDate: '1976-01-01', gender: 'male' }),
    // as Medplum and GA's store do: a page of more than 1000 entries, includes counted, is refused
    searchResourcePages: async function* (type: string, q: Record<string, string>) {
      if (q._include && Number(q._count) > 500) throw new Error('page too large');
      yield type === 'MedicationRequest' ? [onStatin] : [];
    },
  } as unknown as MedplumClient, 'p', '2026-12-20');
  expect(r.items.find((i) => i.topic === 'statin-lipids')).toBeDefined();
});

test("a recorded follow-up joined to a vaccine stays the doctor's plan: a dose on file is not that follow-up done", () => {
  const fu = rem('followup', 'ZOSTER', '2026-11-03', [{ url: 'urn:ga-server:ext:due', valueDate: '2027-01-03' }]);
  const zoster: Item = { topic: 'zoster', name: 'Zoster vaccine', kind: 'vaccine', status: 'due', importance: 'medium', dueDate: '2027-03-03', evidence: [{ date: '2026-11-03', by: 'zoster' }] };
  const [i] = combine([], [zoster], [], [fu], rules, '2026-11-10');
  expect(i).toMatchObject({ dueDate: '2027-01-03', doctorsPlan: { from: 'agent' } });
});

test('given the records the list read already holds (health_summary, whats_new), it reads none of them again and answers the same', async () => {
  // Two current statins: atorvastatin stored first but updated later, so the store's _lastUpdated order puts rosuvastatin first,
  // and the reason names the first current match.
  const rosu = { ...onStatin, id: 'm2', medicationCodeableConcept: { text: 'rosuvastatin 10 mg tablet' }, authoredOn: '2026-11-03', meta: { lastUpdated: '2026-01-01T00:00:00Z' } };
  const ator = { ...onStatin, id: 'm1', authoredOn: '2026-11-03', meta: { lastUpdated: '2026-06-01T00:00:00Z' } };
  const liver = { ...fattyLiver, meta: { lastUpdated: '2026-03-01T00:00:00Z' } };
  const read: string[] = [];
  const client = (own: boolean) => ({
    readResource: async () => ({ resourceType: 'Patient', birthDate: '1976-01-01', gender: 'male' }),
    searchResourcePages: async function* (type: string) {
      read.push(type);
      yield !own ? [] : type === 'MedicationRequest' ? [rosu, ator] : type === 'Condition' ? [liver] : []; // the store's _lastUpdated order
    },
  }) as unknown as MedplumClient;
  const alone = await healthMaintenance(client(true), 'p', '2026-12-20');
  read.length = 0;
  const shared = await healthMaintenance(client(false), 'p', '2026-12-20', undefined, undefined, { records: Promise.resolve([ator, liver, rosu] as unknown as Resource[]), endpoints: Promise.resolve([]) });
  expect(read.filter((t) => ['Condition', 'MedicationStatement', 'MedicationRequest', 'Endpoint'].includes(t))).toEqual([]);
  expect(shared.items.find((i) => i.topic === 'statin-lipids')?.guideline?.reason).toMatch(/^On rosuvastatin /);
  expect(shared).toEqual(alone);
});


test('a failed list read is not left unhandled when health maintenance stops before using it', async () => {
  const client = { readResource: async () => ({ resourceType: 'Patient' }), searchResourcePages: async function* () { yield []; } } as unknown as MedplumClient;
  await expect(healthMaintenance(client, 'p', '2026-12-20', undefined, undefined, { records: Promise.reject(new Error('lists failed')), endpoints: Promise.resolve([]) }))
    .rejects.toThrow(/birthDate/);
});

const sharedClient = (rs: Record<string, object[]>) => ({
  readResource: async () => ({ resourceType: 'Patient', birthDate: '1976-01-01', gender: 'male' }),
  searchResourcePages: async function* (type: string) { yield rs[type] ?? []; },
}) as unknown as MedplumClient;

test('a failed list read: health maintenance reads the problems, medications and Endpoints itself, as without sharing', async () => {
  const client = sharedClient({ MedicationRequest: [{ ...onStatin, authoredOn: '2026-11-03' }], Condition: [fattyLiver] });
  const alone = await healthMaintenance(client, 'p', '2026-12-20');
  const failed = Promise.reject(new Error('lists failed'));
  expect(await healthMaintenance(client, 'p', '2026-12-20', undefined, undefined, { records: failed, endpoints: failed })).toEqual(alone);
});

test('shared Endpoints in the store\'s _lastUpdated order: of two for one source, the later saved decides', async () => {
  const ep = (lastUpdated: string, lastSuccess: string) => ({ resourceType: 'Endpoint', meta: { lastUpdated }, identifier: [{ system: 'urn:ga-server:id:smart-source', value: 'k' }],
    extension: [{ url: 'urn:ga-server:ext:smart-patient', valueReference: { reference: 'Patient/p' } }, { url: 'urn:ga-server:ext:smart-last-success', valueDateTime: lastSuccess }] });
  // Saved last: its last sync returned the statin (current). Saved first, a stale copy whose later sync did not.
  const newer = ep('2026-06-01T00:00:00Z', '2026-11-10T00:00:00Z'), stale = ep('2026-01-01T00:00:00Z', '2026-12-01T00:00:00Z');
  const statin = { ...onStatin, authoredOn: '2026-11-03', identifier: [{ system: 'urn:ga-server:id:smart:k', value: 'MedicationRequest/1' }],
    extension: [{ url: 'urn:ga-server:ext:last-seen', valueDateTime: '2026-11-10T00:00:00Z' }] };
  const client = sharedClient({ MedicationRequest: [statin], Endpoint: [stale, newer] });
  const alone = await healthMaintenance(client, 'p', '2026-12-20');
  expect(alone.items.some((i) => i.topic === 'statin-lipids')).toBe(true);
  const shared = await healthMaintenance(sharedClient({}), 'p', '2026-12-20', undefined, undefined,
    { records: Promise.resolve([statin] as unknown as Resource[]), endpoints: Promise.resolve([newer, stale] as unknown as Endpoint[]) });
  expect(shared).toEqual(alone);
});

test('a shared record with no lastUpdated sorts last, as the store sorts it', async () => {
  const undated = { ...onStatin, id: 'm2', medicationCodeableConcept: { text: 'rosuvastatin 10 mg tablet' }, authoredOn: '2026-11-03' };
  const dated = { ...onStatin, id: 'm1', authoredOn: '2026-11-03', meta: { lastUpdated: '2026-06-01T00:00:00Z' } };
  const r = await healthMaintenance(sharedClient({}), 'p', '2026-12-20', undefined, undefined, { records: Promise.resolve([undated, dated] as unknown as Resource[]), endpoints: Promise.resolve([]) });
  expect(r.items.find((i) => i.topic === 'statin-lipids')?.guideline?.reason).toMatch(/^On atorvastatin /);
});

test('with prediabetes: a recorded A1c follow-up joins the diabetes check, and its date drives it', async () => {
  const fu = rem('followup', 'HEMOGLOBIN A1C', '2026-11-03', [{ url: 'urn:ga-server:ext:due', valueDate: '2027-02-01' }]);
  const items = (await withBasics([fu], '1971-01-01', 'female', '2026-11-03')).items;
  expect(items.filter((i) => /a1c/i.test(i.name))).toHaveLength(1);
  expect(items.find((i) => i.topic === 'prediabetes-glucose')).toMatchObject({ kind: 'monitoring', dueDate: '2027-02-01' });
  // a lab named the other way round joins too
  const reversed = (await withBasics([rem('followup', 'GLUCOSE, FASTING', '2026-11-03', [{ url: 'urn:ga-server:ext:due', valueDate: '2027-03-01' }])], '1971-01-01', 'female', '2026-11-03')).items;
  expect(reversed.find((i) => i.topic === 'prediabetes-glucose')?.dueDate).toBe('2027-03-01');
});

test('a vaccine record an agent read from a document keeps its flag as evidence', () => {
  const [i] = vaccineItems({ edition: '2025', results: [{ vaccine: 'influenza', status: 'complete', records: [{ date: '2026-10-01', source: 'a.pdf', flags: ['read from a document by AI'] }], reason: '' }] } as unknown as Parameters<typeof vaccineItems>[0]);
  expect(i.evidence[0]).toEqual({ date: '2026-10-01', by: 'influenza', source: 'a.pdf', flags: ['read from a document by AI'] });
});
