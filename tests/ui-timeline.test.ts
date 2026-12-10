import type { Resource } from '@medplum/fhirtypes';
import { expect, test } from 'vitest';
import { growthZ } from '../src/growth.ts';
import { cardiacStudy } from '../src/identity.ts';
import { buildTimeline, drugKey, encounterKind, flagsOf } from '../src/ui/timeline.ts';
import { makeDetails } from '../src/ui/detail.ts';

const cat = (...codes: string[]) => codes.map((code) => ({ coding: [{ code }] }));
const enc = (id: string, cls: string, types: string[], start: string, end = start): Resource => ({ resourceType: 'Encounter', id, status: 'finished', class: { display: cls }, type: types.map((t) => ({ coding: [{ display: t }] })), period: { start, end } });

test('cardiacStudy: Epic echo and ECG section categories, not labs or imaging in general', () => {
  expect(cardiacStudy({ category: [{ coding: [{ code: 'laboratory' }] }, { coding: [{ code: 'Echo', display: 'Echocardiography' }], text: 'Echocardiography' }] })).toBe('echo');
  expect(cardiacStudy({ category: [{ coding: [{ code: 'laboratory' }] }, { coding: [{ code: 'ECG' }] }] })).toBe('ecg');
  expect(cardiacStudy({ category: [{ text: 'EKG' }] })).toBe('ecg');
  expect(cardiacStudy({ category: [{ coding: [{ code: 'laboratory' }] }, { coding: [{ code: 'Lab' }] }] })).toBeUndefined();
  expect(cardiacStudy({ category: [{ coding: [{ code: 'imaging' }] }] })).toBeUndefined();
  expect(cardiacStudy({})).toBeUndefined();
});

test('encounterKind: standard classes, Epic classes, and a stay of a day or more', () => {
  const k = (cls: string, types: string[], hours = 0) => encounterKind(enc('e', cls, types, '2020-01-01T10:00:00Z', new Date(Date.parse('2020-01-01T10:00:00Z') + hours * 3.6e6).toISOString()) as never);
  expect(k('Appointment', ['Office Visit'], 0.5)).toBe('visit');
  expect(k('HOV', ['Outpatient', 'Hospital Encounter', 'CT FACE'], 1)).toBe('hospital');
  expect(k('Support OP Encounter', ['Refill'])).toBe('contact');
  expect(k('Support OP Encounter', ['Telephone'])).toBe('contact');
  expect(k('Discharge', ['Day Surgery', 'Hospital Encounter'], 4)).toBe('procedure');
  expect(k('Surgery Log', ['Surgery'])).toBe('procedure');
  expect(k('Discharge', ['Hospital Encounter'], 60)).toBe('inpatient');
  expect(k('IMP', [])).toBe('inpatient');
  expect(k('EMER', [])).toBe('emergency');
  expect(k('Emergency', ['Hospital Encounter'], 5)).toBe('emergency');
});

test('drugKey: one course per drug whatever the strength', () => {
  expect(drugKey('sertraline 100 mg tablet')).toBe(drugKey('Sertraline 50 MG tablet'));
  expect(drugKey('aspirin-acetaminophen-caffeine 250-250-65 mg per tablet')).toBe('aspirin-acetaminophen-caffeine');
  expect(drugKey('tirzepatide (weight loss) 2.5 mg/0.5 mL pen')).toBe('tirzepatide');
  // a digit inside the name is part of it: B12 is not B6, D2 is not D3
  expect(drugKey('Vitamin B12 1000 mcg tablet')).toBe('vitamin b12');
  expect(drugKey('vitamin B6 50 mg tablet')).toBe('vitamin b6');
  expect(drugKey('Vitamin D2 1.25 mg capsule')).toBe('vitamin d2');
  expect(drugKey('vitamin D3 50 mcg (2000 unit) tablet')).toBe('vitamin d3');
  expect(drugKey('Omega-3 fatty acids 1000 mg capsule')).toBe('omega-3 fatty acids');
  expect(drugKey('CoQ10 100 mg capsule')).toBe('coq10');
  expect(drugKey('fentanyl (PF)')).toBe('fentanyl');
  expect(drugKey('acetaminophen tablet')).toBe('acetaminophen');
});

test('buildTimeline: pairs doubled records, keeps echo measurements out of labs, counts what it leaves out', () => {
  const lab = (id: string, name: string, value: number, t: string, extra: object = {}): Resource => ({ resourceType: 'Observation', id, status: 'final', category: cat('laboratory', 'Lab'), code: { text: name }, valueQuantity: { value, unit: 'mg/dL' }, effectiveDateTime: t, ...extra }) as Resource;
  const all: Resource[] = [
    enc('d1', 'Discharge', ['Outpatient', 'Hospital Encounter'], '2022-08-16T13:13:00Z', '2022-08-16T17:36:00Z'),
    enc('d2', 'Surgery Log', ['Surgery'], '2022-08-16'),
    enc('v1', 'Appointment', ['Office Visit', 'PATIENT ENCOUNTER PROCEDURE'], '2023-01-05T15:00:00Z', '2023-01-05T15:30:00Z'),
    enc('r1', 'Support OP Encounter', ['Refill'], '2023-02-01'),
    { resourceType: 'Procedure', id: 'p1', status: 'completed', category: { coding: [{ code: '103693007' }] }, code: { text: 'Endoscopy, Colon (ENDOSCOPY, COLON)' }, performedDateTime: '2022-08-16T14:39:28Z' },
    { resourceType: 'Procedure', id: 'p2', status: 'completed', category: { coding: [{ code: '387713003' }] }, code: { text: 'COLONOSCOPY' }, performedDateTime: '2022-08-16T14:50:00Z' },
    { resourceType: 'Procedure', id: 'p3', status: 'completed', category: { coding: [{ code: '103693007' }] }, code: { text: 'ECHO COMPLETE TTE' }, performedDateTime: '2021-11-01T13:00:00Z' },
    { resourceType: 'DiagnosticReport', id: 'dr1', status: 'final', category: [{ coding: [{ code: 'Echo' }] }, { coding: [{ code: 'LP29708-2', display: 'Cardiology' }] }], code: { text: 'Adult Echo TTE' }, basedOn: [{ display: 'ECHO COMPLETE TTE' }], effectiveDateTime: '2021-11-01T13:48:12Z', result: [{ reference: 'Observation/o1' }] },
    { resourceType: 'DiagnosticReport', id: 'dr2', status: 'final', category: [{ coding: [{ code: 'Lab' }] }], code: { text: 'Lipid panel' }, effectiveDateTime: '2021-04-09T20:29:00Z' },
    { resourceType: 'Observation', id: 'o1', status: 'final', category: cat('laboratory', 'Echo'), code: { text: 'LEFT VENTRICULAR MASS' }, valueQuantity: { value: 180, unit: 'g' }, effectiveDateTime: '2021-11-01T13:48:12Z' },
    lab('l1', 'CALCULATED LDL', 137, '2014-04-30T20:29:00Z', { referenceRange: [{ low: { value: 50 }, high: { value: 129 } }] }),
    lab('l2', 'CALCULATED LDL', 56, '2025-09-29T17:54:00Z'),
    { resourceType: 'Condition', id: 'c1', category: cat('problem-list-item'), code: { text: 'Essential hypertension' }, onsetDateTime: '2019-11-25', subject: {} },
    { resourceType: 'Condition', id: 'c2', category: cat('encounter-diagnosis'), code: { text: 'Snoring' }, encounter: { reference: 'Encounter/v1' }, subject: {} },
    { resourceType: 'MedicationRequest', id: 'm1', status: 'stopped', intent: 'order', category: cat('community'), medicationReference: { display: 'sertraline 50 mg tablet' }, authoredOn: '2016-03-15', subject: {} },
    { resourceType: 'MedicationRequest', id: 'm2', status: 'active', intent: 'order', category: cat('community'), medicationReference: { display: 'sertraline 100 mg tablet' }, authoredOn: '2025-12-30', subject: {} },
    { resourceType: 'MedicationRequest', id: 'm3', status: 'completed', intent: 'order', category: cat('inpatient'), medicationReference: { display: 'fentanyl (PF)' }, authoredOn: '2022-08-16T14:00:00Z', subject: {} },
    { resourceType: 'DocumentReference', id: 'n1', status: 'current', category: cat('clinical-note'), type: { text: 'Progress Notes' }, date: '2023-01-05T16:00:00Z', content: [] },
    { resourceType: 'DocumentReference', id: 'n2', status: 'current', category: cat('summary-document'), type: { text: 'Encounter Summary' }, date: '2023-01-05T16:00:00Z', content: [] },
    { resourceType: 'Observation', id: 'a1', status: 'final', meta: { tag: [{ system: 'urn:ga-server:tag', code: 'src-apple-health' }] }, code: { text: 'Body weight' }, valueQuantity: { value: 86, unit: 'kg' }, effectiveDateTime: '2025-10-12T07:00:00-04:00' },
    { resourceType: 'Observation', id: 'x1', status: 'unknown', category: cat('smartdata', 'exam'), code: { text: 'OPHTH SLE OD CORNEA NORMAL' } },
  ] as Resource[];
  const t = buildTimeline(all, '2026-11-23');
  expect(t.encounters.map((e) => e.kind)).toEqual(['procedure', 'visit', 'contact']); // the surgery log is the day procedure's second record
  expect(t.encounters[0].end).toBe('2022-08-16T17:36:00Z');
  expect(t.procedures.map((p) => p.label)).toEqual(['Colonoscopy']); // the order-based record is folded; the echo is a study
  expect(t.procedures[0].also).toEqual(['Endoscopy, Colon (ENDOSCOPY, COLON)']);
  expect(t.procedures[0].rows).toContainEqual(['Drugs given that day', 'fentanyl (PF)']);
  expect(t.studies).toHaveLength(1);
  expect(t.studies[0]).toMatchObject({ kind: 'echo', label: 'Adult Echo TTE', rows: [['Left Ventricular Mass', '180 g']] });
  expect(t.labs).toHaveLength(1); // the echo measurement, filed "laboratory" by Epic, is not a lab series
  expect(t.labs[0].points.map((p) => [p[1], p[4]])).toEqual([[137, 'high'], [56, '']]);
  expect(t.problems.map((p) => p.label)).toEqual(['Essential hypertension']);
  expect(t.diagnoses).toEqual([{ label: 'Snoring', dates: ['2023-01-05'] }]);
  expect(t.medications).toHaveLength(1);
  expect(t.medications[0]).toMatchObject({ label: 'sertraline', current: true, t: '2016-03-15', end: '2026-11-23' });
  expect(t.medications[0].orders).toHaveLength(2);
  expect(t.notes.map((n) => n.label)).toEqual(['Progress Notes']);
  expect(t.wearables.map((w) => [w.key, w.points.length])).toEqual([['weight', 1]]);
  expect(t.left).toMatchObject({ 'encounter summary documents': 1, 'hospital observations without a date (exam findings)': 1, 'second encounter records of a day procedure (the surgery log)': 1 });
  expect(t.min).toBe('2014-04-30');
});

test('buildTimeline: BMI lane: the clinic\'s recorded BMI, else computed from that day\'s weight and height; a child\'s BMI z-score; none from a weight set aside', () => {
  const vital = (id: string, code: string, text: string, value: number, unit: string, when: string): Resource =>
    ({ resourceType: 'Observation', id, status: 'final', category: cat('vital-signs'), code: { coding: [{ system: 'http://loinc.org', code }], text }, valueQuantity: { value, unit, code: unit }, effectiveDateTime: when }) as Resource;
  const recs = [
    vital('w1', '29463-7', 'Body weight', 20, 'kg', '2023-01-01T10:00:00Z'), vital('h1', '8302-2', 'Body height', 110, 'cm', '2023-01-01T10:00:00Z'),
    vital('w2', '29463-7', 'Body weight', 44, '[lb_av]', '2023-06-01T10:00:00Z'), vital('h2', '8302-2', 'Body height', 44, '[in_i]', '2023-06-01T10:00:00Z'),
    vital('b2', '39156-5', 'Body mass index (BMI) [Ratio]', 15.9, 'kg/m2', '2023-06-01T10:00:00Z'), // recorded: GA computes none that day
    vital('w3', '29463-7', 'Body weight', 200, 'kg', '2023-08-01T10:00:00Z'), vital('h3', '8302-2', 'Body height', 112, 'cm', '2023-08-01T10:00:00Z'), // a typo
  ];
  const t = buildTimeline(recs, '2026-11-23', { gender: 'male', birthDate: '2018-01-01' });
  const w = (k: string) => t.wearables.find((x) => x.key === k);
  expect(w('bmi')?.clinic.map((p) => [p[0], p[1], p[3]])).toEqual([['2023-01-01T10:00:00Z', 16.5, 'w1'], ['2023-06-01T10:00:00Z', 15.9, 'b2']]);
  expect(w('bmi')?.computed).toMatch(/computed by GA from the clinic weight and height/);
  expect(w('bmiZ')?.clinic.map((p) => [p[1], p[3]])).toEqual([
    [Math.round(growthZ('bmi', 'male', '2018-01-01', '2023-01-01', 20 / 1.1 ** 2)!.z * 100) / 100, 'w1'],
    [Math.round(growthZ('bmi', 'male', '2018-01-01', '2023-06-01', 15.9)!.z * 100) / 100, 'b2'],
  ]);
  expect(w('bmiZ')?.computed).toMatch(/CDC extended BMI-for-age/);
  // an adult: BMI from the nearest height within a year; no z-score
  const grown = buildTimeline([recs[0], vital('h9', '8302-2', 'Body height', 170, 'cm', '2022-06-01T10:00:00Z')], '2026-11-23', { gender: 'male', birthDate: '1970-01-01' });
  expect(grown.wearables.find((x) => x.key === 'bmi')?.clinic.map((p) => p[1])).toEqual([6.9]);
  expect(grown.wearables.some((x) => x.key === 'bmiZ')).toBe(false);
});

test('buildTimeline: a child\'s growth measures get lanes; systolic and diastolic filed apart are one reading', () => {
  const vital = (id: string, code: string, text: string, value: number, unit: string, when: string): Resource =>
    ({ resourceType: 'Observation', id, status: 'final', category: cat('vital-signs'), code: { coding: [{ system: 'http://loinc.org', code }], text }, valueQuantity: { value, unit, code: unit }, effectiveDateTime: when }) as Resource;
  const t = buildTimeline([
    vital('h1', '8302-2', 'Body height', 97.2, 'cm', '2024-09-10T16:11:00Z'),
    vital('h2', '8302-2', 'Body height', 40, '[in_i]', '2025-03-10T16:11:00Z'),
    vital('c1', '8287-5', 'Head Occipital-frontal circumference by Tape measure', 47, 'cm', '2023-01-05T15:00:00Z'),
    vital('c2', '8289-1', 'Head Occipital-frontal circumference Percentile', 60, '%', '2023-01-05T15:00:00Z'),
    vital('b1', '59576-9', 'Body mass index (BMI) [Percentile] Per age and sex', 42, '%', '2024-09-10T16:11:00Z'),
    vital('s1', '8480-6', 'Systolic blood pressure', 98, 'mm[Hg]', '2024-09-10T16:11:00Z'),
    vital('d1', '8462-4', 'Diastolic blood pressure', 61, 'mm[Hg]', '2024-09-10T16:11:00Z'),
    vital('s2', '8480-6', 'Systolic blood pressure', 101, 'mm[Hg]', '2025-06-01T10:00:00Z'), // no diastolic at that instant
    { resourceType: 'Observation', id: 'p1', status: 'final', category: cat('vital-signs'), code: { text: 'Blood pressure' }, effectiveDateTime: '2024-09-10T16:11:00Z',
      component: [{ code: { coding: [{ system: 'http://loinc.org', code: '8480-6' }] }, valueQuantity: { value: 98 } }, { code: { coding: [{ system: 'http://loinc.org', code: '8462-4' }] }, valueQuantity: { value: 61 } }] } as Resource,
  ], '2026-11-23');
  const lane = (k: string) => t.wearables.find((w) => w.key === k)?.clinic.map((p) => [p[1], p[2]]);
  expect(lane('height')).toEqual([[97.2, undefined], [101.6, undefined]]); // inches converted
  expect(lane('head')).toEqual([[47, undefined]]); // the percentile is not a circumference
  expect(lane('bmiPct')).toEqual([[42, undefined]]);
  expect(lane('bp')).toEqual([[98, 61]]); // the pair repeats the record that has both parts: once
  expect(t.left).toMatchObject({ 'clinic blood pressures with only one of systolic and diastolic': 1 });
  // z-scores only when the person's sex and birth date are given: one per weight and height that has a reference at that age
  expect(t.wearables.some((w) => w.key === 'heightZ')).toBe(false);
  const child = buildTimeline([vital('h1', '8302-2', 'Body height', 97.2, 'cm', '2024-09-10T16:11:00Z'), vital('w1', '29463-7', 'Body weight', 16.5, 'kg', '2024-09-10T16:11:00Z')], '2026-11-23', { gender: 'male', birthDate: '2020-05-10' });
  const z = (k: string) => child.wearables.find((w) => w.key === k);
  expect(z('heightZ')?.computed).toMatch(/computed by GA/);
  expect(z('heightZ')?.clinic.map((p) => p[3])).toEqual(['h1']); // a click opens the reading it was computed from
  expect(z('weightZ')?.clinic[0][1]).toBeGreaterThan(-1);
  expect(z('weightZ')?.clinic[0][1]).toBeLessThan(1);
  // a weight ten times too large: its z-score is set aside (a question mark on the page), the weight itself stays in its lane
  const typo = buildTimeline([vital('w1', '29463-7', 'Body weight', 5.2, 'kg', '2020-08-01T16:00:00Z'), vital('w2', '29463-7', 'Body weight', 52, 'kg', '2020-08-05T16:00:00Z')], '2026-11-23', { gender: 'male', birthDate: '2020-05-10' });
  const wz = typo.wearables.find((w) => w.key === 'weightZ');
  expect(wz?.clinic.map((p) => p[3])).toEqual(['w1']);
  expect(wz?.doubted).toMatchObject([{ id: 'w2', why: expect.stringMatching(/outside WHO's limits for a plausible weight/) }]);
  expect(typo.wearables.find((w) => w.key === 'weight')?.clinic).toHaveLength(2);
});

test('flagsOf: one set of review flags for the lanes and the detail, a possible duplicate among them', () => {
  const tag = (...codes: string[]) => ({ meta: { tag: codes.map((code) => ({ system: 'urn:ga-server:tag', code })) } });
  const t = buildTimeline([{ resourceType: 'DiagnosticReport', id: 'r1', status: 'final', category: [{ coding: [{ code: 'RAD' }], text: 'imaging' }], code: { text: 'XR chest' }, effectiveDateTime: '2024-01-01', ...tag('possible-duplicate', 'person-edited') } as Resource], '2026-11-23');
  expect(t.studies[0].flags).toEqual(['possible-duplicate', 'edited by a person']);
  expect(flagsOf({ resourceType: 'Observation', ...tag('extracted-by-llm') } as Resource)).toEqual(['read from a document by AI']);
});

const vitalOf = (id: string, code: string, text: string, value: number, unit: string, when: string): Resource =>
  ({ resourceType: 'Observation', id, status: 'final', category: cat('vital-signs'), code: { coding: [{ system: 'http://loinc.org', code }], text }, valueQuantity: { value, unit, code: unit }, effectiveDateTime: when }) as Resource;

test('buildTimeline: clinic weights in g, oz and lb and heights in m are converted; a z-score is computed from the exact value, not the shown one', () => {
  const t = buildTimeline([
    vitalOf('g1', '29463-7', 'Body weight', 3250, 'g', '2020-01-01T10:00:00Z'),
    vitalOf('o1', '29463-7', 'Body weight', 120, '[oz_av]', '2020-01-20T10:00:00Z'),
    vitalOf('l1', '29463-7', 'Body weight', 44, '[lb_av]', '2024-01-01T10:00:00Z'),
    vitalOf('m1', '8302-2', 'Body height', 1.0123, 'm', '2024-01-01T10:00:00Z'),
  ], '2026-11-23', { gender: 'female', birthDate: '2020-01-01' });
  const lane = (k: string) => t.wearables.find((w) => w.key === k)?.clinic.map((p) => [p[1], p[3]]);
  expect(lane('weight')).toEqual([[3.25, 'g1'], [3.4, 'o1'], [20, 'l1']]);
  expect(lane('height')).toEqual([[101.2, 'm1']]);
  const z = (k: string) => t.wearables.find((w) => w.key === k)?.clinic.map((p) => p[1]);
  const exact = (m: 'weight' | 'height', d: string, v: number) => Math.round(growthZ(m, 'female', '2020-01-01', d, v)!.z * 100) / 100;
  expect(z('weightZ')).toEqual([exact('weight', '2020-01-01', 3.25), exact('weight', '2020-01-20', 120 * 0.028349523125), exact('weight', '2024-01-01', 44 * 0.45359237)]);
  expect(z('weightZ')?.[2]).not.toBe(exact('weight', '2024-01-01', 20)); // 19.96 kg, not the 20.0 shown
  expect(z('heightZ')).toEqual([exact('height', '2024-01-01', 101.23)]);
  expect(t.left['clinic weights in a unit the page does not convert']).toBeUndefined();
});

test('buildTimeline: a z-score lane whose readings are all set aside still shows, with its question marks', () => {
  const t = buildTimeline([vitalOf('w1', '29463-7', 'Body weight', 0.3, 'kg', '2020-01-01T10:00:00Z'), vitalOf('w2', '29463-7', 'Body weight', 0.5, 'kg', '2020-02-10T10:00:00Z')],
    '2026-11-23', { gender: 'female', birthDate: '2020-01-01' });
  const wz = t.wearables.find((w) => w.key === 'weightZ');
  expect(wz?.clinic).toEqual([]);
  expect(wz?.doubted?.map((d) => d.id)).toEqual(['w1', 'w2']);
});

test('buildTimeline: a medication or problem the portal stopped returning is not drawn as running to today (the currency rule of current_medications)', () => {
  const seen = (when: string) => ({ identifier: [{ system: 'urn:ga-server:id:smart:portal', value: 'X/1' }], extension: [{ url: 'urn:ga-server:ext:last-seen', valueDateTime: when }] });
  const endpoint = { resourceType: 'Endpoint', status: 'active', identifier: [{ system: 'urn:ga-server:id:smart-source', value: 'portal' }],
    extension: [{ url: 'urn:ga-server:ext:smart-last-success', valueDateTime: '2026-11-20T08:00:00Z' }, { url: 'urn:ga-server:ext:smart-enabled-types', valueString: 'MedicationRequest,Condition' }] } as never;
  const all = [
    { resourceType: 'MedicationRequest', id: 'm1', status: 'active', intent: 'order', category: cat('community'), medicationReference: { display: 'lisinopril 10 mg tablet' }, authoredOn: '2024-01-10', subject: {}, ...seen('2025-06-01T08:00:00Z') },
    { resourceType: 'MedicationRequest', id: 'm2', status: 'active', intent: 'order', category: cat('community'), medicationReference: { display: 'metformin 500 mg tablet' }, authoredOn: '2024-01-10', subject: {}, ...seen('2026-11-20T08:00:00Z') },
    { resourceType: 'Condition', id: 'c1', category: cat('problem-list-item'), clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Back pain' }, onsetDateTime: '2023-01-01', subject: {}, ...seen('2025-06-01T08:00:00Z') },
    { resourceType: 'Condition', id: 'c2', category: cat('problem-list-item'), clinicalStatus: { coding: [{ code: 'active' }] }, code: { text: 'Asthma' }, onsetDateTime: '2023-01-01', subject: {}, ...seen('2026-11-20T08:00:00Z') },
  ] as Resource[];
  const t = buildTimeline(all, '2026-11-23', {}, { endpoints: [endpoint] });
  const med = (k: string) => t.medications.find((m) => m.label === k)!;
  expect(med('metformin')).toMatchObject({ current: true, end: '2026-11-23' });
  expect(med('lisinopril')).toMatchObject({ current: false, end: '2025-06-01', unconfirmed: expect.stringMatching(/stopped returning it \(last returned 2025-06-01\); it may have been stopped/) });
  const problem = (l: string) => t.problems.find((p) => p.label === l)!;
  expect(problem('Asthma').end).toBeUndefined();
  expect(problem('Back pain')).toMatchObject({ end: '2025-06-01', sub: expect.stringMatching(/^unconfirmed: the hospital portal stopped returning it/) });
  // a record that also has a source date (written first) ends at its last-seen date, the one the reason names
  const both = { ...all[0], extension: [{ url: 'urn:ga-server:ext:source-date', valueDateTime: '2024-01-10T00:00:00Z' }, ...(all[0] as { extension: object[] }).extension] } as Resource;
  expect(buildTimeline([both], '2026-11-23', {}, { endpoints: [endpoint] }).medications[0]).toMatchObject({ end: '2025-06-01', unconfirmed: expect.stringMatching(/last returned 2025-06-01/) });
  // a portal record whose portal has no Endpoint is unconfirmed, as the rule says
  expect(buildTimeline(all, '2026-11-23').medications.some((m) => m.current)).toBe(false);
});

test('buildTimeline: a problem no longer active ends at its own dates, not today; a refuted or mistaken one is not drawn; a bare status code is still named', () => {
  const pl = (id: string, status: string, extra: object = {}) => ({ resourceType: 'Condition', id, category: cat('problem-list-item'), clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: status }] },
    code: { text: id }, onsetDateTime: '2015-01-01', subject: {}, ...extra }) as Resource;
  const refuted = { verificationStatus: { coding: [{ code: 'refuted' }] } }, mistaken = { verificationStatus: { coding: [{ code: 'entered-in-error' }] } };
  const seenToday = { identifier: [{ system: 'urn:ga-server:id:smart:portal', value: 'X/1' }], extension: [{ url: 'urn:ga-server:ext:last-seen', valueDateTime: '2026-11-20T08:00:00Z' }] };
  const t = buildTimeline([
    pl('Pneumonia', 'resolved', { recordedDate: '2015-02-01', ...seenToday }), // a portal lists resolved problems too: last-seen is the sync, not an end
    pl('Eczema', 'inactive'), pl('Leukemia', 'remission', { recordedDate: '2016-03-01' }), pl('Asthma', 'active'),
    pl('Gout', 'active', refuted), pl('Wrong patient', 'active', mistaken),
  ], '2026-11-23');
  const p = Object.fromEntries(t.problems.map((x) => [x.label, x]));
  expect(Object.keys(p).sort()).toEqual(['Asthma', 'Eczema', 'Leukemia', 'Pneumonia']);
  expect([p.Pneumonia.end, p.Eczema.end, p.Leukemia.end, p.Asthma.end]).toEqual(['2015-02-01', '2015-01-01', '2016-03-01', undefined]);
  expect([p.Pneumonia.kind, p.Asthma.kind]).toEqual(['resolved', 'active']);
  expect(t.left).toMatchObject({ 'problems and visit diagnoses marked refuted or entered in error': 2 });
});

test('buildTimeline: the visit-diagnosis row holds diagnoses coded at visits only, not health concerns or refuted or mistaken codes', () => {
  const c = (id: string, category: string, extra: object = {}) => ({ resourceType: 'Condition', id, category: cat(category), code: { text: 'Obesity' }, recordedDate: `2024-0${id}-01`, subject: {}, ...extra }) as Resource;
  const all = [c('1', 'encounter-diagnosis'), c('2', 'health-concern'), c('3', 'encounter-diagnosis', { verificationStatus: { coding: [{ code: 'refuted' }] } }), c('4', 'encounter-diagnosis', { verificationStatus: { coding: [{ code: 'entered-in-error' }] } })];
  expect(buildTimeline(all, '2026-11-23').diagnoses).toEqual([{ label: 'Obesity', dates: ['2024-01-01'] }]);
  expect(makeDetails(all)({ dx: 'Obesity' })!.facts).toContainEqual(['Coded', '1 time']);
  expect(JSON.stringify(makeDetails(all)({ list: 'index' }))).toMatch('"Health concerns"');
});

const portal = { resourceType: 'Endpoint', status: 'active', identifier: [{ system: 'urn:ga-server:id:smart-source', value: 'portal' }],
  extension: [{ url: 'urn:ga-server:ext:smart-last-success', valueDateTime: '2026-11-20T08:00:00Z' }, { url: 'urn:ga-server:ext:smart-enabled-types', valueString: 'MedicationRequest' }] } as never;
const seenNow = { identifier: [{ system: 'urn:ga-server:id:smart:portal', value: 'X/1' }], extension: [{ url: 'urn:ga-server:ext:last-seen', valueDateTime: '2026-11-20T08:00:00Z' }] };

test('buildTimeline: only a C-CDA plan of treatment is left out as planned; a portal order with intent plan is a course, as current_medications lists it', () => {
  const t = buildTimeline([
    { resourceType: 'MedicationRequest', id: 'm1', status: 'active', intent: 'plan', medicationReference: { display: 'metformin 500 mg tablet' }, authoredOn: '2024-01-10', subject: {}, ...seenNow },
    { resourceType: 'MedicationRequest', id: 'm2', status: 'active', intent: 'plan', meta: { tag: [{ system: 'urn:ga-server:tag', code: 'src-ccda' }] }, medicationReference: { display: 'statin 10 mg tablet' }, authoredOn: '2024-01-10', subject: {} },
  ] as Resource[], '2026-11-23', {}, { endpoints: [portal] });
  expect(t.medications.map((m) => [m.label, m.current])).toEqual([['metformin', true]]);
});

test('buildTimeline: a current clinic-setting order (outpatient, confirmed by the portal) is a course; one given and done is listed with its day', () => {
  const mr = (id: string, name: string, status: string, extra: object = {}) => ({ resourceType: 'MedicationRequest', id, status, intent: 'order', category: cat('outpatient'), medicationReference: { display: name }, authoredOn: '2026-03-02T10:00:00Z', subject: {}, ...extra }) as Resource;
  const all = [mr('m1', 'adalimumab 40 mg/0.4 mL pen', 'active', seenNow), mr('m2', 'midazolam (PF) 1 mg/mL', 'completed'),
    { resourceType: 'Procedure', id: 'p1', status: 'completed', code: { text: 'Colonoscopy' }, performedDateTime: '2026-03-02T11:00:00Z' } as Resource];
  const t = buildTimeline(all, '2026-11-23', {}, { endpoints: [portal] });
  expect(t.medications.map((m) => [m.label, m.current])).toEqual([['adalimumab', true]]);
  expect(t.procedureDrugs).toEqual([{ t: '2026-03-02', names: ['midazolam (PF) 1 mg/mL'] }]);
  const given = makeDetails(all, { endpoints: [portal] })({ ref: 'Procedure/p1' })!.sections.find((s) => s.title === 'Drugs given that day');
  expect(JSON.stringify(given)).toMatch('midazolam');
  expect(JSON.stringify(given)).not.toMatch('adalimumab');
});

test('buildTimeline: a clinic weight named "Body Weight" without a code is a weight, as "Body height" is a height', () => {
  const t = buildTimeline([{ resourceType: 'Observation', id: 'w1', status: 'final', category: cat('vital-signs'), code: { text: 'Body Weight' }, valueQuantity: { value: 70, unit: 'kg' }, effectiveDateTime: '2024-01-01' } as Resource], '2026-11-23');
  expect(t.wearables.find((w) => w.key === 'weight')?.clinic.map((p) => p[1])).toEqual([70]);
});

test('buildTimeline: a report result given as a range (C-CDA IVL value) is shown as one, not left out', () => {
  const all = [
    { resourceType: 'DiagnosticReport', id: 'u1', status: 'final', code: { text: 'Urinalysis' }, effectiveDateTime: '2024-03-01', result: [{ reference: 'Observation/r1' }] },
    { resourceType: 'Observation', id: 'r1', status: 'final', code: { text: 'RBC, urine' }, valueRange: { low: { value: 1, unit: '/HPF' }, high: { value: 2, unit: '/HPF' } }, effectiveDateTime: '2024-03-01' },
  ] as Resource[];
  expect(buildTimeline(all, '2026-11-23').studies[0].rows).toEqual([['RBC, urine', '1–2 /HPF']]);
});

test('buildTimeline: a problem that relapsed is still drawn as ongoing', () => {
  const c = { resourceType: 'Condition', id: 'c1', category: cat('problem-list-item'), clinicalStatus: { coding: [{ code: 'relapse' }] }, code: { text: 'Lymphoma' }, onsetDateTime: '2020-01-01', subject: {} } as Resource;
  expect(buildTimeline([c], '2026-11-23').problems[0].end).toBeUndefined();
});
