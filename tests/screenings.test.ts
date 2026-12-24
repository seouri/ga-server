import { expect, test } from 'vitest';
import type { Observation, Procedure, Resource } from '@medplum/fhirtypes';
import { CONCEPT_SRC } from '../src/concept-apply.ts';
import { evaluateScreenings, loadRules, type ScreenInput } from '../src/screenings.ts';

// Synthetic records only.
const rules = loadRules();
const AS_OF = '2026-11-07';
const base: ScreenInput = { birthDate: '1970-01-01', sex: 'male', records: [] };
const item = (records: Resource[], id: string, input: Partial<ScreenInput> = {}) =>
  evaluateScreenings(rules, { ...base, ...input, records }, AS_OF).find((x) => x.topic === id)!;
const proc = (date: string, code: Procedure['code'], extra: Partial<Procedure> = {}): Procedure =>
  ({ resourceType: 'Procedure', id: 'p1', status: 'completed', subject: {}, code, performedDateTime: date, ...extra });
const CPT = 'http://www.ama-assn.org/go/cpt';

test('a colonoscopy in any form counts', () => {
  expect(item([proc('2020-03-01', { text: 'Colonoscopy' })], 'colorectal')).toMatchObject({ status: 'done', dueDate: '2030-03-01', last: { date: '2020-03-01', by: 'colonoscopy', id: 'Procedure/p1' } });
  expect(item([proc('2020-03-01', { coding: [{ system: CPT, code: '45378' }] })], 'colorectal')).toMatchObject({ status: 'done', dueDate: '2030-03-01' });
  const fit: Observation = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '29771-3' }] }, effectiveDateTime: '2026-01-10' };
  // The brief expected 'done', but 2027-01-10 is 64 days after asOf: its own 90-day rule makes it 'due soon'.
  expect(item([fit], 'colorectal')).toMatchObject({ status: 'due soon', dueDate: '2027-01-10', last: { by: 'stool test (FIT or gFOBT)' } });
});

test('the record that covers longest drives the due date', () => {
  const fit: Observation = { resourceType: 'Observation', status: 'final', code: { text: 'Occult blood, stool (FIT)' }, effectiveDateTime: '2026-01-10' };
  expect(item([proc('2020-03-01', { text: 'Colonoscopy' }), fit], 'colorectal')).toMatchObject({ dueDate: '2030-03-01', last: { by: 'colonoscopy' } });
  // "Virtual colonoscopy" names CT colonography: the shorter interval wins for that one record.
  expect(item([proc('2024-03-01', { text: 'CT virtual colonoscopy' })], 'colorectal')).toMatchObject({ dueDate: '2029-03-01', last: { by: 'CT colonography' } });
});

test('due soon within 90 days, overdue past the date', () => {
  expect(item([proc('2016-12-01', { text: 'Colonoscopy' })], 'colorectal')).toMatchObject({ status: 'due soon', dueDate: '2026-12-01' });
  expect(item([proc('2016-01-01', { text: 'Colonoscopy' })], 'colorectal')).toMatchObject({ status: 'overdue', dueDate: '2026-01-01' });
});

test('never done and eligible is due', () => {
  const r = item([], 'colorectal');
  expect(r.status).toBe('due');
  expect(r.dueDate).toBeUndefined();
  expect(r.last).toBeUndefined();
});

test('a suggested code is not evidence', () => {
  const p = proc('2020-03-01', { text: 'Lower GI endoscopy', coding: [{ system: CPT, code: '45378', display: 'Colonoscopy', extension: [{ url: CONCEPT_SRC, valueString: 'suggested' }] }] },
    { meta: { tag: [{ system: 'urn:ga-server:tag', code: 'concept-suggested' }] } });
  expect(item([p], 'colorectal').status).toBe('due');
  // The same GA coding on an untagged record is a confirmed mapping.
  expect(item([{ ...p, meta: {} }], 'colorectal').status).toBe('done');
});

test('records that are not evidence are skipped', () => {
  const p = proc('2020-03-01', { text: 'Colonoscopy' });
  expect(item([{ ...p, status: 'not-done' }], 'colorectal').status).toBe('due');
  expect(item([{ ...p, performedDateTime: '2027-01-01' }], 'colorectal').status).toBe('due');
  expect(item([{ ...p, performedDateTime: undefined }], 'colorectal').status).toBe('due');
  expect(item([{ ...p, performedDateTime: '1960-01-01' }], 'colorectal').status).toBe('due'); // before birth
  expect(item([{ ...p, performedDateTime: undefined, performedPeriod: { start: '2020-03-01' } }], 'colorectal').status).toBe('done');
});

test('Apple Health readings never satisfy blood pressure', () => {
  const tag = (code: string) => ({ meta: { tag: [{ system: 'urn:ga-server:tag', code }] } });
  const bp: Observation = { resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] }, effectiveDateTime: '2026-10-01', ...tag('src-ehi') };
  expect(item([bp], 'blood-pressure-40').status).toBe('done');
  // A PDF of home readings (or any non-hospital source) is not a clinic measurement.
  expect(item([{ ...bp, ...tag('src-pdf') }], 'blood-pressure-40').status).toBe('due');
  expect(item([{ ...bp, meta: undefined }], 'blood-pressure-40').status).toBe('due');
  expect(item([{ ...bp, meta: { tag: [{ system: 'urn:ga-server:tag', code: 'src-apple-health' }] } }], 'blood-pressure-40').status).toBe('due');
  // Apple's copy of a hospital record is the hospital's measurement.
  expect(item([{ ...bp, ...tag('src-apple-clinical') }], 'blood-pressure-40').status).toBe('done');
});

test('out of age range is not for you', () => {
  expect(item([], 'colorectal', { birthDate: '2000-01-01' }).status).toBe('not for you');
  expect(item([], 'cervical', { sex: 'male' }).status).toBe('not for you');
});

test('sex unknown is discuss', () => {
  // Born 1961: 65 on asOf, inside every sex-specific topic's age range (AAA starts at 65).
  for (const id of ['cervical', 'breast', 'prostate', 'aaa']) expect(item([], id, { birthDate: '1961-01-01', sex: undefined }).status).toBe('discuss');
});

test('risk-based topics are discuss with the quoted words', () => {
  const lung = item([], 'lung');
  expect(lung.status).toBe('discuss');
  expect(lung.reason).toContain(rules.topics.find((t) => t.id === 'lung')!.riskBased);
  // A screening already on record that is still current is reported as done.
  expect(item([proc('2026-06-01', { coding: [{ system: CPT, code: '71271' }] })], 'lung')).toMatchObject({ status: 'done', dueDate: '2027-06-01' });
  expect(item([proc('2020-06-01', { coding: [{ system: CPT, code: '71271' }] })], 'lung').status).toBe('discuss');
  // a lapsed screening still says when the next one was due, for when it applies (no due date: GA can't tell it applies)
  const lapsed = item([proc('2024-07-26', { coding: [{ system: CPT, code: '71271' }] })], 'lung');
  expect(lapsed.reason).toMatch(/Last low-dose CT of the chest on 2024-07-26\. If it applies, the next was due 2025-07-26\.$/);
  expect(lapsed.dueDate).toBeUndefined();
  expect(lung.reason).not.toContain('If it applies');
});

test('grade C reads worth discussing', () => {
  const r = item([], 'prostate', { birthDate: '1966-01-01' });
  expect(r.status).toBe('discuss');
  expect(r.reason).toContain('worth discussing with your doctor');
});

test('every topic cites its source', () => {
  for (const t of rules.topics) {
    // a monitoring rule cites its society's guideline by DOI, and says so in its citation
    if (t.kind) expect(t.citation).toContain(t.source);
    expect(t.source).toMatch(t.kind ? /^https:\/\/doi\.org\// : /^https:\/\/www\.uspreventiveservicestaskforce\.org\//);
    expect(t.published).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(t.why).not.toBe('');
    if (!t.kind) expect(t.cost).not.toBe('');
  }
  expect(item([], 'hiv').citation).toContain(rules.topics.find((t) => t.id === 'hiv')!.source);
});

const obs = (text: string, date = '2026-06-01'): Observation => ({ resourceType: 'Observation', status: 'final', code: { text }, effectiveDateTime: date });
const female = { birthDate: '1966-01-01', sex: 'female' as const };

test('uncoded names match only the intended test', () => {
  expect(item([obs('Occult Blood, Urine')], 'colorectal').status).toBe('due');
  expect(item([obs('Respirator fit test, N95')], 'colorectal').status).toBe('due');
  expect(item([proc('2026-06-01', { text: 'Reduction mammoplasty' })], 'breast', female).status).toBe('due');
  expect(item([proc('2026-06-01', { text: 'Diagnostic mammogram, left' })], 'breast', female).status).toBe('due');
  expect(item([proc('2026-06-01', { text: 'Excision of papilloma, skin' })], 'cervical', female).status).toBe('due');
  expect(item([obs('Anal Pap smear')], 'cervical', female).status).toBe('due');
  expect(item([proc('2026-06-01', { text: 'Low dose CT abdomen pelvis renal stone' })], 'lung').status).toBe('discuss');

  expect(item([proc('2020-03-01', { text: 'Colonoscopy' })], 'colorectal').status).toBe('done');
  expect(item([obs('FIT', '2026-01-10')], 'colorectal').dueDate).toBe('2027-01-10');
  expect(item([proc('2026-06-01', { text: 'Screening mammogram' })], 'breast', female).status).toBe('done');
  expect(item([obs('Pap smear')], 'cervical', female).status).toBe('done');
  expect(item([proc('2026-06-01', { text: 'Low-dose CT chest lung screening' })], 'lung').status).toBe('done');
  expect(item([obs('HIV-1/2 Ag/Ab, 4th gen')], 'hiv').status).toBe('done');
});

test('an HPV test alone counts only from age 30', () => {
  const young = { birthDate: '2000-01-01', sex: 'female' as const }; // 26 on asOf
  expect(item([obs('HPV, high risk')], 'cervical', young).status).toBe('due');
  expect(item([obs('HPV, high risk')], 'cervical', female)).toMatchObject({ status: 'done', dueDate: '2031-06-01' });
});

test('a hysterectomy or bilateral mastectomy makes the screening a discussion', () => {
  const cerv = item([proc('2015-05-01', { text: 'Total abdominal hysterectomy' }), obs('Pap smear')], 'cervical', female);
  expect(cerv).toMatchObject({ status: 'discuss', reason: expect.stringContaining('hysterectomy on 2015-05-01') });
  expect(item([proc('2015-05-01', { text: 'Supracervical hysterectomy' })], 'cervical', female).status).toBe('due');
  expect(item([proc('2018-02-01', { coding: [{ system: 'http://snomed.info/sct', code: '27865001' }] })], 'breast', female).status).toBe('discuss');
  expect(item([proc('2018-02-01', { text: 'Mastectomy, left' })], 'breast', female).status).toBe('due');
});

test('stopped procedures and absent results are not evidence', () => {
  expect(item([proc('2020-03-01', { text: 'Colonoscopy' }, { status: 'stopped' })], 'colorectal').status).toBe('due');
  expect(item([{ ...obs('FIT'), dataAbsentReason: { text: 'Specimen not received' } }], 'colorectal').status).toBe('due');
});

test('history counts without a date', () => {
  const undated = (extra: Record<string, unknown>, text = 'Total hysterectomy'): Resource => ({ resourceType: 'Procedure', status: 'completed', subject: {}, code: { text }, ...extra } as Procedure);
  for (const r of [
    undated({}),
    undated({ performedString: 'years ago' }),
    { resourceType: 'Condition', subject: {}, code: { text: 'History of hysterectomy' } } as Resource,
    { resourceType: 'Condition', subject: {}, code: { text: 'History of hysterectomy' }, onsetString: 'in her 40s' } as Resource,
    { resourceType: 'Condition', subject: {}, code: { text: 'History of hysterectomy' }, onsetAge: { value: 45, unit: 'a' } } as Resource,
    undated({ performedDateTime: '1900-01-01' }), // placeholder date before birth: counts, never shown
  ]) expect(item([r], 'cervical', female)).toMatchObject({ status: 'discuss', reason: expect.stringMatching(/^Your record shows hysterectomy;/) });
  expect(item([undated({}, 'Double mastectomy')], 'breast', female).status).toBe('discuss');
  expect(item([undated({ status: 'entered-in-error' })], 'cervical', female).status).toBe('due');
  expect(item([{ resourceType: 'Condition', subject: {}, code: { text: 'History of hysterectomy' }, verificationStatus: { coding: [{ code: 'refuted' }] } } as Resource], 'cervical', female).status).toBe('due');
});

test('HIV, lung, AAA and FIT names need the test itself', () => {
  for (const t of ['HIV counseling', 'HIV screening declined', 'HIV risk assessment']) expect(item([obs(t)], 'hiv').status).toBe('due');
  for (const t of ['HIV 1/2 Ab, with reflex to RNA', 'HIV-1/2 Ag/Ab screen with reflex to HIV-1 RNA']) expect(item([obs(t)], 'hiv').status).toBe('done');
  const older = { birthDate: '1960-01-01' };
  for (const t of ['Lung cancer screening shared decision making visit', 'Counseling for lung cancer screening']) expect(item([proc('2026-06-01', { text: t })], 'lung').last).toBeUndefined();
  expect(item([proc('2026-06-01', { text: 'CT CHEST LUNG SCREENING WO CONTRAST' })], 'lung').status).toBe('done');
  for (const t of ['Echo aortic root ultrasound', 'Ultrasound aortic valve']) expect(item([proc('2026-06-01', { text: t })], 'aaa', older).last).toBeUndefined();
  expect(item([proc('2026-06-01', { text: 'US aorta AAA screening' })], 'aaa', older).status).toBe('done');
  expect(item([obs('Fit for duty')], 'colorectal').status).toBe('due');
  expect(item([proc('2026-06-01', { text: 'Colonoscopy referral' })], 'colorectal').status).toBe('due');
});

test('common screening names in other spellings count', () => {
  for (const t of ['Mammography, bilateral', 'MAM SCREEN BILAT', 'Breast tomosynthesis screening']) expect(item([proc('2026-06-01', { text: t })], 'breast', female).status).toBe('done');
  expect(item([obs('Liquid-based gynecologic cytology')], 'cervical', female).status).toBe('done');
});

test('orders, refusals and conversations are never evidence', () => {
  for (const t of ['HIV test refused', 'HIV screen not performed', 'HIV screening ordered', 'HIV screening discussed']) expect(item([obs(t)], 'hiv').status).toBe('due');
  const never = { 'Colonoscopy scheduled': 'colorectal', 'FIT kit offered': 'colorectal', 'Colonoscopy deferred': 'colorectal', 'Sigmoidoscopy not done': 'colorectal',
    'Colonoscopy cancelled': 'colorectal', 'Colon cancer screening education: colonoscopy': 'colorectal', 'Reminder: colonoscopy due': 'colorectal', 'Colonoscopy overdue': 'colorectal' };
  for (const [t, id] of Object.entries(never)) expect(item([proc('2026-06-01', { text: t })], id).status, t).toBe('due');
  expect(item([proc('2026-06-01', { text: 'Mammogram ordered' })], 'breast', female).status).toBe('due');
  expect(item([obs('Pap smear declined')], 'cervical', female).status).toBe('due');
  expect(item([obs('Pap smear counseling')], 'cervical', female).status).toBe('due');
  expect(item([proc('2026-06-01', { text: 'Low dose CT chest: risk assessment' })], 'lung').last).toBeUndefined();
  expect(item([proc('2015-05-01', { text: 'Hysterectomy discussed' })], 'cervical', female).status).toBe('due');
  // "high risk" is part of the HPV test's own name.
  expect(item([obs('HPV, high risk')], 'cervical', female).status).toBe('done');
});

test('history reason prefers a dated match', () => {
  const p = (extra: Partial<Procedure>): Procedure => ({ resourceType: 'Procedure', status: 'completed', subject: {}, code: { text: 'Hysterectomy' }, ...extra });
  expect(item([p({}), p({ performedDateTime: '2015-05-01' })], 'cervical', female).reason).toContain('hysterectomy on 2015-05-01');
});

test('blood pressure: every 3 years under 40, every year from 40', () => {
  const bp = (date: string): Observation => ({ resourceType: 'Observation', status: 'final', code: { coding: [{ system: 'http://loinc.org', code: '85354-9' }] }, effectiveDateTime: date, meta: { tag: [{ system: 'urn:ga-server:tag', code: 'src-ccda' }] } });
  const at = (age: number, id: string, d: string) => item([bp(d)], id, { birthDate: `${2026 - age}-01-01` }).status;
  expect(at(30, 'blood-pressure', '2024-11-01')).toBe('done');
  expect(at(30, 'blood-pressure-40', '2024-11-01')).toBe('not for you');
  expect(at(45, 'blood-pressure-40', '2024-11-01')).toBe('overdue');
  expect(at(45, 'blood-pressure-40', '2026-06-01')).toBe('done');
  expect(at(45, 'blood-pressure', '2026-06-01')).toBe('not for you');
});

// Monitoring rules (src/schedules/monitoring.json): they apply while a matching record is on the current lists.
const statin = { resourceType: 'MedicationRequest', id: 'm1', status: 'active', medicationCodeableConcept: { text: 'atorvastatin 40 mg tablet' }, authoredOn: '2026-11-03' } as Resource;
const liver = { resourceType: 'Condition', id: 'c1', code: { text: 'Fatty liver' }, recordedDate: '2026-11-03' } as Resource;
const lab = (text: string, date: string): Observation => ({ resourceType: 'Observation', id: `${text}-${date}`, status: 'final', code: { text }, effectiveDateTime: date });
const mon = (records: Resource[], current: Resource[], id: string, asOf: string) =>
  evaluateScreenings(rules, { ...base, records, current }, asOf).find((x) => x.topic === id)!;

test('on a statin: a lipid panel within 12 weeks of the start, then yearly', () => {
  expect(mon([lab('LIPID PROFILE', '2026-12-14')], [statin], 'statin-lipids', '2026-12-20')).toMatchObject({ status: 'done', dueDate: '2027-12-14', last: { date: '2026-12-14', by: 'lipid panel' } });
  expect(mon([lab('LDL Cholesterol', '2026-01-10')], [statin], 'statin-lipids', '2026-12-20')).toMatchObject({ status: 'due soon', dueDate: '2027-01-26' });
  expect(mon([], [statin], 'statin-lipids', '2027-02-01')).toMatchObject({ status: 'overdue', dueDate: '2027-01-26' });
  expect(mon([lab('LIPID PROFILE', '2026-12-14')], [], 'statin-lipids', '2026-12-20').status).toBe('not for you');
  expect(mon([lab('LIPID PROFILE', '2026-12-14')], [{ ...liver }], 'statin-lipids', '2026-12-20').status).toBe('not for you');
});

test('with prediabetes: an A1c or a fasting glucose at least yearly', () => {
  const pre = { resourceType: 'Condition', id: 'c2', code: { coding: [{ system: 'http://hl7.org/fhir/sid/icd-10-cm', code: 'R73.03' }] }, recordedDate: '2025-03-01' } as Resource;
  const byName = (text: string) => ({ ...pre, code: { text } }) as Resource;
  expect(mon([lab('Hemoglobin A1c', '2026-05-02')], [pre], 'prediabetes-glucose', '2026-12-20')).toMatchObject({ kind: 'monitoring', status: 'done', dueDate: '2027-05-02', last: { by: 'A1c' } });
  expect(mon([lab('Glucose, fasting', '2026-04-10')], [byName('Prediabetes')], 'prediabetes-glucose', '2026-12-20')).toMatchObject({ status: 'done', dueDate: '2027-04-10', last: { by: 'fasting glucose' } });
  expect(mon([lab('Hemoglobin A1c', '2025-06-01')], [byName('Impaired fasting glucose')], 'prediabetes-glucose', '2026-12-20').status).toBe('overdue');
  // neither a glucose not marked fasting nor a urine glucose is the check; no prediabetes on the current list: not for you
  expect(mon([lab('Glucose', '2026-11-01'), lab('Glucose, urine, fasting', '2026-11-01')], [byName('Pre-diabetes')], 'prediabetes-glucose', '2026-12-20').status).toBe('due');
  expect(mon([lab('Hemoglobin A1c', '2026-05-02')], [statin], 'prediabetes-glucose', '2026-12-20').status).toBe('not for you');
});

test('the prediabetes check counts the same tests as the diabetes screening, yearly', () => {
  const of = (id: string) => rules.topics.find((t) => t.id === id)!.doneBy.map(({ years: _, ...m }) => m);
  expect(of('prediabetes-glucose')).toEqual(of('diabetes'));
});

test('with fatty liver: FIB-4 labs count only when AST, ALT and platelets share a day', () => {
  const day = (d: string) => [lab('AST', d), lab('ALT (SGPT)', d), lab('Platelet count', d)];
  // the day's proof names one of its records, so the person can open it
  expect(mon(day('2026-11-03'), [liver], 'fatty-liver-fib4', '2026-12-20')).toMatchObject({ status: 'done', dueDate: '2028-11-03', last: { date: '2026-11-03', id: 'Observation/AST-2026-11-03' } });
  expect(mon([...day('2026-11-03'), ...day('2024-01-05')], [liver], 'fatty-liver-fib4', '2026-12-20').dueDate).toBe('2028-11-03');
  expect(mon([lab('AST', '2026-11-03'), lab('ALT', '2026-11-03'), lab('Platelet count', '2026-11-04')], [liver], 'fatty-liver-fib4', '2026-12-20').status).toBe('due');
  expect(mon([lab('AST', '2026-11-03'), lab('ALT', '2026-11-03'), lab('Mean platelet volume', '2026-11-03')], [liver], 'fatty-liver-fib4', '2026-12-20').status).toBe('due');
  expect(mon(day('2026-11-03'), [statin], 'fatty-liver-fib4', '2026-12-20').status).toBe('not for you');
});

test('questionnaire and history screenings: one dated result is done, the guideline sets no interval', () => {
  const q = (text: string, date = '2026-11-03', code?: string): Observation => ({ resourceType: 'Observation', id: text, status: 'final', code: { text, ...(code && { coding: [{ system: 'http://loinc.org', code }] }) }, effectiveDateTime: date });
  expect(item([q('Total score [AUDIT-C]', '2026-11-03', '75626-2')], 'alcohol')).toMatchObject({ status: 'done', reason: expect.stringContaining('the guideline sets no screening interval') });
  expect(item([q('AUDIT-C Score')], 'alcohol').status).toBe('done');
  expect(item([q('Hearing audit')], 'alcohol').status).toBe('due');
  expect(item([q('PHQ-9 Total Score')], 'depression').status).toBe('done');
  expect(item([{ ...q('Last PHQ-2'), effectiveDateTime: undefined }], 'depression').status).toBe('due'); // undated
  expect(item([q('GAD-7 total score')], 'anxiety').status).toBe('done');
  expect(item([], 'anxiety', { birthDate: '1950-01-01' }).status).toBe('not for you'); // 65 and over
  expect(item([q('Tobacco smoking status', '2020-01-01', '72166-2')], 'tobacco').status).toBe('done');
  expect(item([], 'osteoporosis', { birthDate: '1955-01-01', sex: 'female' }).status).toBe('due');
  expect(item([proc('2025-02-01', { text: 'DXA BONE DENSITY AXIAL SKELETON' })], 'osteoporosis', { birthDate: '1955-01-01', sex: 'female' }).status).toBe('done');
  expect(item([], 'osteoporosis', { birthDate: '1955-01-01' }).status).toBe('not for you'); // male
});

test('a lipid panel drawn the day the statin starts is the baseline, not the 12-week check', () => {
  expect(mon([lab('LIPID PROFILE', '2026-11-03')], [statin], 'statin-lipids', '2026-12-01')).toMatchObject({ status: 'due soon', dueDate: '2027-01-26' });
});

test('a renewed order does not restart the 12-week clock: the earliest statin record on file is the start', () => {
  const renewed = { ...statin, id: 'm2', authoredOn: '2027-06-01' } as Resource, old = { ...statin, status: 'completed' } as Resource;
  expect(evaluateScreenings(rules, { ...base, records: [lab('LIPID PROFILE', '2027-03-01')], current: [renewed], listed: [old, renewed] }, '2027-06-10')
    .find((x) => x.topic === 'statin-lipids')).toMatchObject({ status: 'done', dueDate: '2028-03-01' });
});

test('a questionnaire answer naming a test is not that test', () => {
  const survey: Observation = { resourceType: 'Observation', status: 'final', category: [{ coding: [{ code: 'survey' }] }], code: { text: 'Have you ever had a colonoscopy?' }, effectiveDateTime: '2026-11-03' };
  expect(item([survey], 'colorectal').status).toBe('due');
  expect(item([{ ...survey, category: [{ coding: [{ code: 'social-history' }] }], code: { text: 'Mammogram screening history' } }], 'breast', { sex: 'female' }).status).toBe('due');
});

test('evidence an agent read from a document says so', () => {
  const ai = { meta: { tag: [{ system: 'urn:ga-server:tag', code: 'extracted-by-llm' }] } };
  expect(item([proc('2020-03-01', { text: 'Colonoscopy' }, ai)], 'colorectal').last).toMatchObject({ flags: ['read from a document by AI'] });
  expect(item([proc('2020-03-01', { text: 'Colonoscopy' })], 'colorectal').last?.flags).toBeUndefined();
  // a method of several tests on one day (FIB-4 labs) carries the flag of the record shown
  const day = (d: string) => [lab('AST', d), lab('ALT', d), lab('Platelet count', d)].map((o) => ({ ...o, ...ai }));
  expect(mon(day('2026-11-03'), [liver], 'fatty-liver-fib4', '2026-12-20').last).toMatchObject({ flags: ['read from a document by AI'] });
  // a day with one AI-read part says so, whichever part came first
  const mixed = [lab('AST', '2026-11-03'), lab('ALT', '2026-11-03'), { ...lab('Platelet count', '2026-11-03'), ...ai }];
  expect(mon(mixed, [liver], 'fatty-liver-fib4', '2026-12-20').last).toMatchObject({ id: 'Observation/AST-2026-11-03', flags: ['read from a document by AI'] });
});
