// Merging two stored records into one (docs/superpowers/specs/2026-12-15-merge-duplicates-design.md): the kept record takes
// the other's identifiers and missing fields, every reference to the dropped one moves to it, a Provenance logs the dropped
// record's full JSON, and only then is it deleted. A run stopped before the delete leaves two copies; running it again completes.
import { getStatus, type MedplumClient, OperationOutcomeError } from '@medplum/core';
import type { CodeableConcept, Extension, Identifier, Provenance, Resource } from '@medplum/fhirtypes';
import { GaError } from './config.ts';
import { agentOrShielded, DUP_OF, keepEarlierTime, mergeCopies } from './engine.ts';
import { ARRIVED, LAST_SEEN, SINGULAR_ID, sorted, SRC_DATE, TAG } from './identity.ts';
import { withImportLock } from './lock.ts';
import { walkReferences } from './patient.ts';
import { GA_STORE_TYPES } from './store-serve.ts';

export type MergeValues = { from: string; why: 'newer source' | 'protected (written by you or the assistant)' };
export type MergeResult = { kept: string; dropped: string; repointed: string[] };
type Any = Record<string, any>; // shortcut: untyped field reads across resource types, tighten if a type needs more
type R = Resource & { identifier?: Identifier[]; extension?: Extension[] };

const MERGED_RECORD = 'urn:ga-server:ext:merged-record';
const KEPT_BEFORE = 'urn:ga-server:ext:merged-kept-before'; // the kept record as it was, when the merge changed it
const MERGE = 'urn:ga-server:merge';
// GA's own bookkeeping, the person, and records with a single identifier (they cannot hold both sources' ids).
const NEVER = new Set(['Basic', 'Provenance', 'AuditEvent', 'Endpoint', 'ConceptMap', 'Binary', 'Patient', ...SINGULAR_ID]);

const refOf = (r: Resource) => `${r.resourceType}/${r.id}`;
const ext = (r: R, url: string) => r.extension?.find((e) => e.url === url);
const when = (e?: Extension) => Date.parse(e?.valueDateTime ?? '');

async function read(client: MedplumClient, ref: string): Promise<R> {
  const m = /^([A-Z][A-Za-z]+)\/([A-Za-z0-9.-]{1,64})$/.exec(ref);
  if (!m || !GA_STORE_TYPES.includes(m[1])) throw new GaError(`not a record reference: ${ref}`);
  try {
    return (await client.readResource(m[1] as 'Observation', m[2], { cache: 'no-cache' })) as R;
  } catch (e) {
    if (e instanceof OperationOutcomeError && [404, 410].includes(getStatus(e.outcome))) throw new GaError(`no such record: ${ref}`);
    throw e;
  }
}

// Removes possible-duplicate pointers to `refs` (in place), and the possible-duplicate tag once none remain.
function unflag(r: R, refs: Set<string>): void {
  if (r.extension) r.extension = r.extension.filter((e) => e.url !== DUP_OF || !refs.has(e.valueReference?.reference ?? ''));
  if (r.extension?.some((e) => e.url === DUP_OF) || !r.meta?.tag) return;
  r.meta.tag = r.meta.tag.filter((t) => !(t.system === TAG && t.code === 'possible-duplicate'));
}

// After repointing to `keep`, a Reference (or possible-duplicate link) to it listed twice in one array is listed once.
function dedupe(obj: unknown, keep: string): void {
  if (obj === null || typeof obj !== 'object') return;
  const key = (x: any) => (x?.reference === keep ? 'r' : x?.valueReference?.reference === keep ? `e|${x.url}` : undefined);
  for (const [k, v] of Object.entries(obj)) {
    if (Array.isArray(v)) {
      const seen = new Set<string>();
      (obj as Record<string, unknown>)[k] = v.filter((x) => { const kx = key(x); return !kx || (!seen.has(kx) && !!seen.add(kx)); });
    }
    dedupe((obj as Record<string, unknown>)[k], keep);
  }
}
const patientOf = (r: Resource) => (r as Any).subject?.reference ?? (r as Any).patient?.reference;

export async function planMerge(client: MedplumClient, keep: string, drop: string): Promise<{ keep: Resource; drop: Resource; merged: Resource; values: MergeValues }> {
  const [k, d] = [await read(client, keep), await read(client, drop)];
  if (k.resourceType !== d.resourceType) throw new GaError(`two kinds of record cannot be merged: ${keep} and ${drop}`);
  if (k.id === d.id) throw new GaError(`the same record twice: ${keep}`);
  if (NEVER.has(k.resourceType)) throw new GaError(`${k.resourceType} records are never merged`);
  if (patientOf(k) !== patientOf(d)) throw new GaError(`records of different patients cannot be merged: ${keep} and ${drop}`);
  // The engine's merge of two copies: field by field, arrays unioned, the newer source winning a leaf; a protected record
  // (agent-written, person-edited, source-conflict) gives the values instead, as at import.
  const body = (agentOrShielded(k) ? mergeCopies(k, d, true) : agentOrShielded(d) ? mergeCopies(d, k, true) : mergeCopies(k, d)) as R;
  // Which copy gives the values, as mergeCopies decides it (the incoming copy wins unless both have source dates and it is not newer).
  const [sk, sd] = [Date.parse(ext(k, SRC_DATE)?.valueDateTime ?? ''), Date.parse(ext(d, SRC_DATE)?.valueDateTime ?? '')];
  const values: MergeValues = agentOrShielded(k) || agentOrShielded(d)
    ? { from: agentOrShielded(k) ? keep : drop, why: 'protected (written by you or the assistant)' }
    : { from: Number.isNaN(sk) || Number.isNaN(sd) || sd > sk ? drop : keep, why: 'newer source' };
  const ids = new Map([...(k.identifier ?? []), ...(d.identifier ?? [])].map((i) => [`${i.system}|${i.value}`, i]));
  // GA's bookkeeping over it: the latest last-seen, keep's arrival, possible-duplicate links unioned, tags unioned on keep's meta.
  const seen = [ext(k, LAST_SEEN), ext(d, LAST_SEEN)].filter((e) => e).sort((a, b) => when(b) - when(a))[0];
  const dups = new Map([...(k.extension ?? []), ...(d.extension ?? [])].filter((e) => e.url === DUP_OF).map((e) => [e.valueReference?.reference, e]));
  const tags = new Map([...(k.meta?.tag ?? []), ...(d.meta?.tag ?? [])].map((t) => [`${t.system}|${t.code}`, t]));
  const merged = structuredClone({
    ...body, id: k.id,
    identifier: [...ids.values()],
    extension: [...(body.extension ?? []).filter((e) => e.url !== LAST_SEEN), seen, ext(k, ARRIVED), ...dups.values()].filter((e): e is Extension => !!e),
    meta: { ...k.meta, tag: [...tags.values()] },
  }) as R;
  unflag(merged, new Set([keep, drop]));
  walkReferences(merged, (r) => (r === drop ? keep : undefined));
  dedupe(merged, keep);
  return { keep: k, drop: d, merged: keepEarlierTime(d, keepEarlierTime(k, merged)), values };
}

// Every other stored record referring to `drop`, rewritten to `keep` (a possible-duplicate link too, so a third record stays
// flagged against the kept copy). The access log (AuditEvent) stays as recorded.
// shortcut: reads every record of every type once per merge; index references if bulk merges of large records get slow.
async function repointed(client: MedplumClient, keep: string, drop: string): Promise<R[]> {
  const needle = JSON.stringify(drop);
  const out: R[] = [];
  for (const type of GA_STORE_TYPES) {
    if (type === 'Binary' || type === 'AuditEvent') continue; // bytes, no references; the access log is not rewritten
    for await (const page of client.searchResourcePages(type as 'Observation', { _count: '1000' }, { cache: 'no-cache' })) {
      for (const r of page as R[]) {
        const before = JSON.stringify(r);
        if (!before.includes(needle) || refOf(r) === keep || refOf(r) === drop) continue;
        const next = structuredClone(r);
        walkReferences(next, (x) => (x === drop ? keep : undefined));
        dedupe(next, keep);
        if (JSON.stringify(next) !== before) out.push(next);
      }
    }
  }
  return out;
}

const logged = (p: Provenance) => {
  const json = p.extension?.find((e) => e.url === MERGED_RECORD)?.valueString;
  if (!json || !p.activity?.coding?.some((c) => c.system === MERGE)) return undefined;
  const d = JSON.parse(json) as Resource & { code?: CodeableConcept };
  const name = d.code?.text ?? d.code?.coding?.find((c) => c.display)?.display;
  return { date: p.recorded, kept: p.target[0]?.reference ?? '', dropped: refOf(d), ...(name && { name }), by: p.agent[0]?.who?.display ?? '' };
};

// Nothing is deleted until the log, the kept record and every repointed record are written.
export async function mergeRecords(client: MedplumClient, keep: string, drop: string, by: string, opts: { lockDir?: string } = {}): Promise<MergeResult> {
  return withImportLock(async () => {
    const { keep: k, drop: d, merged } = await planMerge(client, keep, drop);
    const changed = JSON.stringify({ ...merged, meta: undefined }, sorted) !== JSON.stringify({ ...k, meta: undefined }, sorted);
    // The log comes first, holding keep as it was; a rerun after a stop finds it written and writes no second one.
    const prior = await client.searchResources('Provenance', { target: keep, _count: '1000' }, { cache: 'no-cache' });
    if (!prior.some((p) => logged(p)?.dropped === drop)) {
      await client.createResource<Provenance>({
        resourceType: 'Provenance', target: [{ reference: keep }], recorded: new Date().toISOString(),
        activity: { coding: [{ system: MERGE, code: 'merge' }] }, agent: [{ who: { display: by } }],
        extension: [
          { url: MERGED_RECORD, valueString: JSON.stringify(d) },
          ...(changed ? [{ url: KEPT_BEFORE, valueString: JSON.stringify(k) }] : []),
        ],
      });
    }
    await client.updateResource(merged);
    const others = await repointed(client, keep, drop);
    for (const r of others) await client.updateResource(r);
    await client.deleteResource(d.resourceType, d.id as string);
    return { kept: keep, dropped: drop, repointed: others.map(refOf) };
  }, { dir: opts.lockDir });
}

// Past merges, newest first.
export async function mergeLog(client: MedplumClient): Promise<{ date: string; kept: string; dropped: string; name?: string; by: string }[]> {
  const out = [];
  for await (const page of client.searchResourcePages('Provenance', { _count: '1000' }, { cache: 'no-cache' })) {
    for (const p of page) {
      const e = logged(p);
      if (e) out.push(e);
    }
  }
  return out.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)) as { date: string; kept: string; dropped: string; name?: string; by: string }[];
}

// What the person reads in a merge preview, for any record type: a field the type lacks is empty.
const a = (r: Resource) => r as Any;
export const date = (r: Resource): string => {
  const x = a(r);
  return String(x.effectiveDateTime ?? x.effectivePeriod?.start ?? x.onsetDateTime ?? x.recordedDate ?? x.authoredOn ?? x.occurrenceDateTime ?? x.date ?? x.period?.start ?? '').slice(0, 10);
};
export const name = (r: Resource): string => {
  const x = a(r);
  const cc = [x.code, x.medicationCodeableConcept, x.vaccineCode, x.type].flat().find(Boolean) as CodeableConcept | undefined;
  return cc?.text ?? cc?.coding?.find((c) => c.display)?.display ?? '';
};
export const value = (r: Resource): string => {
  const x = a(r);
  return x.valueQuantity ? [x.valueQuantity.value, x.valueQuantity.unit].filter((v) => v !== undefined).join(' ') : (x.valueString ?? x.valueCodeableConcept?.text ?? '');
};
export const source = (r: Resource) => (r.meta?.tag ?? []).filter((t) => t.code?.startsWith('src-')).map((t) => t.code).join(', ') || 'unknown source';
