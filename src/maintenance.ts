// Health maintenance list: guideline screenings, monitoring for current conditions and medicines, vaccines, Epic's plan and the person's reminders merged into Items; healthMaintenance loads them.
import type { MedplumClient } from '@medplum/core';
import type { Basic, Endpoint, Extension, Observation, Patient, Resource, ResourceType } from '@medplum/fhirtypes';
import { eachObservation, eachPage, searchAll } from './labs.ts';
import { GaError } from './config.ts';
import { loadRules, screenings, SOON_DAYS, TOLD } from './screenings.ts';
import { aiFlags, NEWEST_IMPORT, SRC_DATE } from './identity.ts';
import type { GuidelineItem, Rules, Status } from './screenings.ts';
import { addDays, addMonths, type Evidence, immunityOf, loadSchedule, vaccineGaps } from './vaccines.ts';
import { currencyContext, explain } from './current.ts';
import { medCode, medMap } from './lists.ts';
import { forPatient, SOURCE_ID } from './smart/sync.ts';

export const REMINDER = 'urn:ga-server:reminder'; // Basic.code system; codes not-now, postpone, dismiss, done, followup
export const X = { topic: 'urn:ga-server:ext:topic', until: 'urn:ga-server:ext:until', due: 'urn:ga-server:ext:due', quote: 'urn:ga-server:ext:quote', ai: 'urn:ga-server:ext:extracted-by-llm', doneDate: 'urn:ga-server:ext:done-date', method: 'urn:ga-server:ext:method', where: 'urn:ga-server:ext:where' };
export const fullDay = (d: string) => `${d}${'-01-01'.slice(d.length - 4)}`; // 'YYYY' and 'YYYY-MM' count from their first day

export type Plan = { topic?: string; due?: string; status?: string; asOf: string; from: 'epic' | 'agent'; source?: string; id?: string; quote?: string; last?: string; flags?: string[] };
type Importance = 'high' | 'medium' | 'low';
export type Item = {
  topic: string; name: string; kind: 'screening' | 'monitoring' | 'vaccine' | 'follow-up'; status: Status; importance: Importance; dueDate?: string;
  guideline?: { dueDate?: string; grade?: string; citation: string; reason: string }; doctorsPlan?: Plan;
  evidence: { date: string; by: string; source?: string; id?: string; flags?: string[] }[]; why?: string; cost?: string; nextMention?: string | null;
};

// Epic topic names (upper-case substrings) per CDC vaccine id; Haemophilus influenzae is not flu.
const VACCINE_EPIC: Record<string, string[]> = {
  zoster: ['ZOSTER'], 'covid-19': ['COVID'], influenza: ['FLU', 'INFLUENZA VACCINE'], 'td-tdap': ['TDAP', 'TD VACCINE'], pneumococcal: ['PNEUMOCOCCAL'],
  'hepatitis-a': ['HEPATITIS A VACCINE'], 'hepatitis-b': ['HEPATITIS B VACCINE'], hpv: ['HPV'], mmr: ['MMR'], varicella: ['VARICELLA'],
  meningococcal: ['MENINGOCOCCAL'], polio: ['POLIO'], rsv: ['RSV'],
};
// Whole-word match of an upper-case fragment in a topic name, punctuation as spaces; a plural last word counts.
const words = (s: string) => ` ${s.toUpperCase().replace(/[^A-Z0-9]+/g, ' ').trim()} `;
const hasWord = (name: string, frag: string) => { const n = words(name), f = words(frag); return n.includes(f) || n.includes(`${f.trimEnd()}S `); };
// Epic marks some topics "* NAME", quotes a word, or appends a note to clinicians (': UPDATE W "EDIT MODIFIERS"', an Epic workflow step).
const cleanName = (t: string) => t.replace(/^\*\s*/, '').replace(/"/g, '').replace(/\s*:\s*UPDATE W\b.*$/i, '').trim();

const val = (e?: Extension) => (e?.valueDate ?? e?.valueDateTime ?? e?.valueString ?? '').slice(0, 10);
const text = (e?: Extension) => e?.valueString;

export function vaccineItems(v: Awaited<ReturnType<typeof vaccineGaps>>): Item[] {
  const map = { complete: 'done', immune: 'done', due: 'due', overdue: 'overdue', 'not-recommended': 'not for you', 'not-evaluated': 'discuss' } as const;
  const names = new Map(loadSchedule().vaccines.map((x) => [x.id, `${x.name} vaccine`]));
  return v.results.map((r): Item => {
    const status = map[r.status];
    const importance = status === 'overdue' && r.records.length ? 'high' : status === 'overdue' || status === 'due' ? 'medium' : 'low';
    return {
      topic: r.vaccine, name: names.get(r.vaccine) ?? r.vaccine, kind: 'vaccine', status, importance, why: r.reason,
      guideline: { citation: `CDC adult immunization schedule, ${v.edition}`, reason: r.reason },
      evidence: r.records.map((x) => ({ date: x.date, by: r.vaccine, source: x.source, ...(x.flags && { flags: x.flags }) })),
    };
  });
}

export function epicPlans(hm: Observation[], birthDate?: string): Plan[] {
  const P = 'Health maintenance: ';
  return hm.flatMap((o) => {
    const t = o.code?.text;
    if (!t?.startsWith(P)) return [];
    const next = o.component?.find((c) => c.code?.text === 'Next due date')?.valueDateTime?.slice(0, 10);
    const asOf = val(o.extension?.find((e) => e.url === SRC_DATE));
    const last = o.component?.find((c) => c.code?.text === 'Last completed date')?.valueDateTime?.slice(0, 10);
    // a date on or before birth is a placeholder (Epic uses the birth date); so is a "Not Due" date on or before the export
    const due = next && !(birthDate && next <= birthDate) && !(/^not due$/i.test(o.valueString ?? '') && next <= asOf) ? next : undefined;
    return [{ topic: cleanName(t.slice(P.length)), asOf, from: 'epic', ...(due && { due }), ...(last && { last }), ...(o.valueString && { status: o.valueString }), ...(o.id && { id: `Observation/${o.id}` }) } as Plan];
  });
}

const ORDER: Status[] = ['overdue', 'due', 'due soon', 'discuss', 'postponed', 'done', 'not for you'];
const RANK: Importance[] = ['high', 'medium', 'low'];
export const DAYS: Record<Importance, number> = { high: 14, medium: 60, low: 365 };

// The newest not-now / postpone / dismiss reminder per topic (lower-case) wins.
export function newestReminders(reminders: Basic[]): Map<string, Basic> {
  const newest = new Map<string, Basic>();
  for (const b of reminders) {
    const code = b.code?.coding?.[0]?.code;
    const topic = cleanName(text(b.extension?.find((e) => e.url === X.topic)) ?? '').toLowerCase();
    if (!topic || (code !== 'not-now' && code !== 'postpone' && code !== 'dismiss')) continue;
    const when = (x: Basic) => `${x.created ?? ''}|${x.meta?.lastUpdated ?? ''}`; // created is a date: the save time breaks same-day ties
    if (!newest.has(topic) || when(b) > when(newest.get(topic)!)) newest.set(topic, b);
  }
  return newest;
}

// A finished report or procedure: it can complete a follow-up an agent recorded (an order's report is not finished).
export type Performed = { name: string; date: string; id: string; flags?: string[] };
export function performedOf(r: Resource): Performed | undefined {
  if (r.resourceType !== 'Procedure' && r.resourceType !== 'DiagnosticReport') return undefined;
  const p = r.resourceType === 'Procedure';
  const done = p ? r.status === 'completed' : ['final', 'amended', 'corrected', 'appended'].includes(r.status);
  const date = p ? r.performedDateTime ?? r.performedPeriod?.start : r.effectiveDateTime ?? r.effectivePeriod?.start;
  const name = r.code?.text ?? r.code?.coding?.[0]?.display;
  return done && date && name && r.id ? { name, date: date.slice(0, 10), id: `${r.resourceType}/${r.id}`, ...aiFlags(r) } : undefined;
}

export function combine(guideline: GuidelineItem[], vaccines: Item[], plans: Plan[], reminders: Basic[], rules: Rules, asOf: string, performed: Performed[] = []): Item[] {
  const day = asOf.slice(0, 10);
  const items: Item[] = [
    ...guideline.map((g): Item => ({
      topic: g.topic, name: g.name, kind: g.kind ?? 'screening', status: g.status, ...(g.dueDate && { dueDate: g.dueDate }),
      importance: g.kind ? 'medium' : g.grade === 'C' ? 'low' : 'high', why: g.why, ...(g.cost && { cost: g.cost }),
      guideline: { ...(g.dueDate && { dueDate: g.dueDate }), grade: g.grade, citation: g.citation, reason: g.reason },
      evidence: g.last ? [g.last] : [],
    })),
    ...vaccines,
  ];
  // A plan never revives a "not for you" item: it becomes a follow-up of its own.
  const byTopic = (name: string) => items.find((i) => i.kind !== 'follow-up' && i.status !== 'not for you' && (i.topic.toLowerCase() === name.toLowerCase()
    || (!hasWord(name, 'HAEMOPHILUS') && (VACCINE_EPIC[i.topic] ?? rules.topics.find((t) => t.id === i.topic)?.epic)?.some((e) => hasWord(name, e)))));

  const agent = reminders.filter((b) => b.code?.coding?.[0]?.code === 'followup').flatMap((b): Plan[] => {
    const topic = text(b.extension?.find((e) => e.url === X.topic));
    if (!topic) return [];
    const due = val(b.extension?.find((e) => e.url === X.due));
    const quote = text(b.extension?.find((e) => e.url === X.quote));
    const ai = b.extension?.some((e) => e.url === X.ai && e.valueBoolean);
    return [{ topic: cleanName(topic), asOf: (b.created ?? '').slice(0, 10), from: 'agent', ...(due && { due }), ...(quote && { quote }), ...(ai && { flags: ['read from a document by AI'] }) }];
  });
  // Several plans for one topic: the earliest is kept; an Epic "Overdue" without a date counts as earliest, so a dated plan never hides it.
  // An undated "Due" ranks as today, after an undated Overdue and before any later date.
  const when = (x: Plan) => x.due ?? (x.status?.toLowerCase() === 'overdue' ? '0000-00-00' : /^due/i.test(x.status ?? '') ? day : undefined);
  // A follow-up an agent recorded is one-off ("repeat the lipid profile in 6 weeks"): a finished record of exactly that name, dated from
  // the day it was recorded to asOf, completes it, and another plan for the topic (Epic's yearly one) drives the item instead.
  // Exact, not contained: a knee MRI must not complete a brain "MRI" follow-up.
  const doneBy = new Map<Plan, Performed>();
  for (const plan of agent) {
    const r = performed.filter((x) => x.date >= plan.asOf && x.date <= day && words(x.name) === words(plan.topic ?? '')).sort((a, b) => a.date.localeCompare(b.date)).pop();
    if (r) doneBy.set(plan, r);
  }
  const rank = (x: Plan) => doneBy.has(x) ? undefined : when(x);
  for (const plan of [...plans, ...agent]) {
    const topic = plan.topic ?? '';
    let item = byTopic(topic) ?? items.find((i) => i.kind === 'follow-up' && i.topic.toLowerCase() === topic.toLowerCase());
    if (!item) {
      item = { topic, name: topic, kind: 'follow-up', status: 'done', importance: 'medium', evidence: [] };
      items.push(item);
    }
    if (plan.last && !item.evidence.some((e) => e.date === plan.last)) item.evidence.push({ date: plan.last, by: "completed (doctor's plan)", ...(plan.id && { id: plan.id }) });
    const r = item.kind === 'follow-up' ? doneBy.get(plan) : undefined;
    if (r && !item.evidence.some((e) => e.id === r.id)) item.evidence.push({ date: r.date, by: r.name, id: r.id, ...(r.flags && { flags: r.flags }) });
    // Joined to a screening or monitoring item: that rule reads the records itself, and its evidence dated from the day the
    // follow-up was recorded to asOf completes the follow-up. Not a vaccine: a dose on file is not the next dose a clinician planned.
    const e = !r && plan.from === 'agent' && (item.kind === 'screening' || item.kind === 'monitoring') ? item.evidence.find((x) => x.date >= plan.asOf && x.date <= day) : undefined;
    if (e) doneBy.set(plan, { name: e.by, date: e.date, id: e.id ?? '', ...(e.flags && { flags: e.flags }) });
    else if (!r) doneBy.delete(plan);
    if (!item.doctorsPlan || (rank(plan) && (!rank(item.doctorsPlan) || rank(plan)! < rank(item.doctorsPlan)!))) item.doctorsPlan = plan;
  }

  // A done reminder clears a plan written on or before the day the person told GA; the plan stays visible but no longer drives status or dueDate.
  const doneAt = (i: Item) => reminders.filter((b) => b.code?.coding?.[0]?.code === 'done' && cleanName(text(b.extension?.find((e) => e.url === X.topic)) ?? '').toLowerCase() === i.topic.toLowerCase())
    .map((b) => (b.created ?? '').slice(0, 10)).sort().pop();
  const out = items.flatMap((i) => {
    const cleared = !!i.doctorsPlan && (doneBy.has(i.doctorsPlan) || i.doctorsPlan.asOf <= (doneAt(i) ?? ''));
    if (cleared && i.kind === 'follow-up') i.nextMention = null;
    const p = cleared ? undefined : i.doctorsPlan;
    // Epic's "Aged Out" says not for you: it changes nothing on a joined item and a follow-up of its own is dropped.
    if (!p || p.status?.toLowerCase() === 'aged out') return i.status === 'not for you' || (i.kind === 'follow-up' && !cleared) ? [] : [i];
    const dueDate = [i.guideline?.dueDate, p.due].filter(Boolean).sort()[0];
    if (dueDate) i.dueDate = dueDate;
    // By date, or overdue when Epic says so without a date; the dateless guideline status below keeps its meaning.
    const ds: Status | undefined = !p.due && p.status?.toLowerCase() === 'overdue' ? 'overdue' : !p.due && /^due/i.test(p.status ?? '') ? 'due'
      : dueDate ? (dueDate < day ? 'overdue' : dueDate <= addDays(day, SOON_DAYS) ? 'due soon' : 'done') : undefined;
    const base = i.status;
    if (base === 'due' || base === 'overdue') i.status = ds === 'overdue' ? 'overdue' : base;
    else if (base === 'discuss') i.status = ds === 'overdue' || ds === 'due soon' ? ds : 'discuss'; // an Epic "Due" does not settle an eligibility question
    // An undated Epic Overdue/Due only says Epic has no completion on file; a dated record GA holds that keeps the guideline current wins.
    else if (!p.due && i.evidence.length && (base === 'done' || base === 'due soon')) i.status = base;
    else i.status = ds ?? base;
    if (i.kind === 'follow-up') i.importance = i.status === 'overdue' ? 'high' : 'medium';
    return [i];
  });

  const newest = newestReminders(reminders);
  for (const i of out) {
    const b = newest.get(i.topic.toLowerCase());
    const code = b?.code?.coding?.[0]?.code;
    if (!b) continue;
    const until = val(b.extension?.find((e) => e.url === X.until));
    if (code === 'postpone' && until > day) [i.status, i.nextMention] = ['postponed', until];
    else if (code === 'not-now') i.nextMention = addDays((b.created ?? '').slice(0, 10), DAYS[i.importance]);
    else if (code === 'dismiss' && i.importance === 'low') i.nextMention = null;
  }

  return out.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || RANK.indexOf(a.importance) - RANK.indexOf(b.importance)
    || (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'));
}

// Observation categories that can be screening evidence: labs, vitals, questionnaires (PHQ, AUDIT-C), smoking status, imaging (DXA).
const EVIDENCE_CATEGORIES = new Set(['laboratory', 'vital-signs', 'survey', 'social-history', 'imaging']);
const NOTE = "Guideline items cite their source. The doctor's plan is shown as of its date. Not medical advice: input for a conversation with your clinician.";

// lists: the problem and medication records (with their Medications) and the patient's Endpoints a caller already read (listsByKind),
// so they are not read twice; if that read failed, they are read here as without it.
export async function healthMaintenance(client: MedplumClient, patientId: string, asOf = new Date().toLocaleDateString('en-CA'), months?: number, patient?: Promise<Patient>,
  lists?: { records: Promise<Resource[]>; endpoints: Promise<Endpoint[]> }) {
  lists?.records.catch(() => undefined); // a failure there is the caller's to report: never unhandled when this stops first
  const p = await (patient ?? client.readResource('Patient', patientId)) as Patient;
  if (!p.birthDate) throw new GaError('Patient has no birthDate in GA');
  const sex = p.gender === 'male' || p.gender === 'female' ? p.gender : undefined;
  const ref = `Patient/${patientId}`;
  const rules = loadRules();
  const screen = screenings(rules, { birthDate: p.birthDate, sex }, asOf);
  // Records are folded as their pages arrive and dropped. Their place in [procedures, reports, evidence, conditions, told] (type,
  // then page order) breaks ties, as when they were one array.
  const seq = [0, 0, 0, 0, 0];
  const performed: Performed[] = [];
  const fold = (type: number) => (page: Resource[]) => {
    for (const r of page) { screen.add(r, type * 2 ** 32 + seq[type]++); const d = type < 2 && performedOf(r); if (d) performed.push(d); }
  };
  const each = (type: ResourceType, n: number) => eachPage(client, type, { subject: ref }, fold(n));
  // Active problem-list problems and medications (with their Medications), for the monitoring rules; the currency rule picks the current ones.
  const listed: Resource[] = [];
  const keep = (page: Resource[]) => listed.push(...page.filter((r) => r.resourceType === 'Medication'
    || (r.resourceType === 'Condition' ? r.category?.some((c) => c.coding?.some((x) => x.code === 'problem-list-item')) : true)));
  const meds = (type: 'MedicationStatement' | 'MedicationRequest') => eachPage(client, type, { subject: ref, _include: `${type}:medication`, _count: '500' }, keep); // includes count toward a page's 1000
  const ownLists = () => Promise.all([eachPage(client, 'Condition', { subject: ref }, (p) => { fold(3)(p); keep(p); }), meds('MedicationStatement'), meds('MedicationRequest')]);
  // shortcut: the newest Epic import as stored on the Patient (no scan of the record for installs that predate it); the list tools seed it.
  const newest = Date.parse(p.extension?.find((e) => e.url === NEWEST_IMPORT)?.valueDateTime ?? '');
  // In the store's _lastUpdated order, as eachPage reads them: by the stored text (no date last), ties in store order (a stable sort).
  const updated = (r: Resource) => r.meta?.lastUpdated ?? '\uffff';
  const byUpdate = <R extends Resource>(rs: R[]): R[] => [...rs].sort((a, b) => (updated(a) < updated(b) ? -1 : updated(a) > updated(b) ? 1 : 0));
  const ownEndpoints = () => searchAll(client, 'Endpoint', { identifier: `${SOURCE_ID}|` });
  const ctxP = (lists ? lists.endpoints.then(byUpdate, ownEndpoints) : ownEndpoints())
    .then((eps) => currencyContext([], (eps as Endpoint[]).filter(forPatient(patientId)), Number.isNaN(newest) ? -Infinity : newest));
  const immunity: Evidence[] = [];
  const schedule = loadSchedule();
  // One read of the non-Apple Observations (Apple readings are numerous and never evidence) serves screening evidence and vaccine immunity.
  const hmP = searchAll(client, 'Observation', { subject: ref, 'code:text': 'Health maintenance' }) as Promise<Observation[]>;
  const observations = hmP.then((hm) => {
    const planIds = new Set(hm.map((o) => o.id));
    const evidence = fold(2);
    const page = (os: Observation[]) => {
      evidence(os.filter((o) => !planIds.has(o.id) && (!o.category?.length || o.category.some((c) => c.coding?.some((k) => EVIDENCE_CATEGORIES.has(k.code ?? ''))))));
      for (const o of os) { const e = immunityOf(o, schedule); if (e) immunity.push(e); }
    };
    return eachObservation(client, patientId, page);
  });
  const [hm, basics, ctx] = await Promise.all([
    hmP, searchAll(client, 'Basic', { subject: ref, code: `${REMINDER}|` }) as Promise<Basic[]>, ctxP,
    each('Procedure', 0), each('DiagnosticReport', 1), observations,
    lists ? lists.records.then((rs) => {
      const of = (type: string) => byUpdate(rs.filter((r) => r.resourceType === type));
      const conditions = of('Condition');
      fold(3)(conditions);
      keep([...conditions, ...of('MedicationStatement'), ...of('MedicationRequest'), ...rs.filter((r) => r.resourceType === 'Medication')]);
    }, ownLists) : ownLists(),
  ]);
  const drugs = medMap(listed);
  const named = listed.filter((r) => r.resourceType !== 'Medication')
    .map((r) => (r.resourceType === 'Condition' ? r : { ...r, medicationCodeableConcept: medCode(r, drugs).cc } as Resource));
  screen.current(named.filter((r) => explain(r, ctx)?.currency === 'current'), named);
  const vaccines = await vaccineGaps(client, patientId, asOf, immunity, p);
  // "I already did this" (done) for a screening becomes a record the rule's own text match and interval read.
  fold(4)(basics.flatMap((b): Resource[] => {
    const get = (url: string) => b.extension?.find((e) => e.url === url)?.valueString;
    const method = get(X.method), date = get(X.doneDate);
    const t = rules.topics.find((x) => x.id === get(X.topic)?.toLowerCase());
    if (b.code?.coding?.[0]?.code !== 'done' || !method || !date || !t) return [];
    const type = t.doneBy.find((d) => d.name === method)?.types[0] ?? 'Procedure';
    return [{ resourceType: type, id: b.id, status: type === 'Procedure' ? 'completed' : 'final', code: { text: method }, meta: { source: TOLD },
      ...(type === 'Procedure' ? { performedDateTime: fullDay(date) } : { effectiveDateTime: fullDay(date) }) } as unknown as Resource];
  }));
  const guideline = screen.result();
  for (const g of guideline) if (g.last?.source === TOLD && g.last.id) g.last.id = g.last.id.replace(/^\w+\//, 'Basic/'); // the synthetic record is the Basic
  const items = combine(guideline, vaccineItems(vaccines), epicPlans(hm, p.birthDate), basics, rules, asOf, performed);
  return { asOf, edition: rules.edition, items, upcoming: upcoming(items, asOf, months), byTheWay: byTheWay(items, asOf), note: NOTE };
}

// Worth raising now: overdue, due soon, or due with high or medium importance, and not held back by a postponement (nextMention null: never).
export const raiseNow = (i: Item, asOf: string): boolean =>
  (i.status === 'overdue' || i.status === 'due soon' || (i.status === 'due' && i.importance !== 'low')) && i.nextMention !== null && (!i.nextMention || i.nextMention <= asOf);

const monthYear = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleString('en-US', { month: 'long', year: 'numeric', timeZone: 'UTC' });

// The one line an agent adds after answering (spec Part 3): the most important item to raise (items come sorted), plus a count of the rest.
export function byTheWay(items: Item[], asOf: string): { line: string; topic: string } | undefined {
  const [top, ...rest] = items.filter((i) => raiseNow(i, asOf));
  if (!top) return undefined;
  const when = top.status === 'overdue' ? `overdue${top.dueDate ? ` since ${monthYear(top.dueDate)}` : ''}` : top.status === 'due soon' && top.dueDate ? `due in ${monthYear(top.dueDate)}` : 'due';
  const more = rest.length ? `, plus ${rest.length} other item${rest.length > 1 ? 's' : ''}` : '';
  return { line: `By the way, ${top.name} is ${when}${more}. Want to review it now?`, topic: top.topic };
}

// Items with a due date after asOf and within `months`, soonest first.
export const upcoming = (items: Item[], asOf: string, months = 6) =>
  items.filter((i) => i.dueDate && i.dueDate > asOf && i.dueDate <= addMonths(asOf, months) && i.status !== 'postponed' && i.status !== 'not for you')
    .sort((a, b) => a.dueDate!.localeCompare(b.dueDate!))
    .map(({ topic, name, dueDate, status, importance }) => ({ topic, name, dueDate, status, importance }));
