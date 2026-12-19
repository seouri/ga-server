// Medication currency rule (AGENTS.md "Hospital portals (SMART)"), also for problems and allergies.
import type { Endpoint, Resource } from '@medplum/fhirtypes';
import { DATED, LAST_SEEN, SRC_DATE, TAG } from './identity.ts';
import { ENABLED_TYPES, LAST_SUCCESS, SOURCE_ID } from './smart/sync.ts';

type Currency = 'current' | 'unconfirmed';
// newestImport: newest C-CDA or EHI import (every type). portal: per type, the newest sync of a portal with that type enabled.
// lastSuccess: per source key; types: its enabled types, when its Endpoint lists them.
export type Ctx = { lastSuccess: Map<string, number>; types: Map<string, Set<string>>; newestImport: number; portal: Map<string, number> };

const SMART_ID = 'urn:ga-server:id:smart:';
// Whole-record Epic imports. A portal sync raises the cutoff only for the types it syncs (Ctx.portal), never through its records.
export const EPIC_TAGS = new Set(['src-ccda', 'src-ehi', 'src-fhir-export']);
// A portal's medication list confirms (or not) medications of either type: C-CDA writes MedicationStatement, EHI and portals MedicationRequest.
const kind = (type: string) => (type === 'MedicationStatement' ? 'MedicationRequest' : type);

type R = Resource & { status?: string; clinicalStatus?: { coding?: { code?: string }[] }; verificationStatus?: { coding?: { code?: string }[] } };
const extDate = (r: Resource, url: string): number | undefined => {
  const v = (r as { extension?: { url: string; valueDateTime?: string }[] }).extension?.find((e) => e.url === url)?.valueDateTime;
  const t = v ? Date.parse(v) : NaN;
  return Number.isNaN(t) ? undefined : t;
};

// newestImport: when given (a share's whole-record value), it replaces the scan of `resources`, which may be a narrow slice.
export function currencyContext(resources: Resource[], endpoints: Endpoint[], newestImport = -Infinity): Ctx {
  const lastSuccess = new Map<string, number>();
  const types = new Map<string, Set<string>>();
  const portal = new Map<string, number>();
  const scan = newestImport === -Infinity;
  for (const e of endpoints) {
    const t = extDate(e, LAST_SUCCESS);
    if (t === undefined) continue;
    const key = e.identifier?.find((i) => i.system === SOURCE_ID)?.value;
    const enabled = e.extension?.find((x) => x.url === ENABLED_TYPES)?.valueString?.split(',').filter(Boolean);
    if (key) lastSuccess.set(key, t);
    if (key && enabled) types.set(key, new Set(enabled));
    for (const type of enabled ?? []) portal.set(kind(type), Math.max(portal.get(kind(type)) ?? -Infinity, t));
  }
  for (const r of scan ? resources : []) {
    if (!r.meta?.tag?.some((t) => t.system === TAG && t.code && EPIC_TAGS.has(t.code))) continue;
    newestImport = Math.max(newestImport, extDate(r, SRC_DATE) ?? -Infinity);
  }
  return { lastSuccess, types, newestImport, portal };
}

// A planned or proposed medication from a C-CDA Plan of Treatment (moodCode INT/PRP → intent plan/proposal): not something the
// patient takes yet. C-CDA only: a portal passes its own intent through, whose meaning is not verified.
const NOT_TAKEN = new Set(['plan', 'proposal']);
export const isPlanned = (r: Resource): boolean =>
  r.resourceType === 'MedicationRequest' && NOT_TAKEN.has(r.intent) && !!r.meta?.tag?.some((t) => t.system === TAG && t.code === 'src-ccda');
// Active medication, problem or allergy: the records the currency rule covers. A refuted or entered-in-error problem or allergy
// ("not allergic to penicillin") is never active, whatever its clinical status, from any source.
const NOT_SO = new Set(['refuted', 'entered-in-error']);
const ACTIVE = new Set(['active', 'recurrence', 'relapse']); // FHIR: recurrence and relapse are kinds of active
export function isActive(r: Resource): boolean {
  const a = r as R;
  if (isPlanned(r)) return false;
  if (a.verificationStatus?.coding?.some((c) => NOT_SO.has(c.code as string))) return false;
  return DATED.has(r.resourceType) && (a.status === 'active' || !!a.clinicalStatus?.coding?.some((c) => ACTIVE.has(c.code as string)));
}

// The <key>s of a record's urn:ga-server:id:smart:<key> identifiers.
export const smartKeys = (r: Resource): string[] =>
  ((r as { identifier?: { system?: string }[] }).identifier ?? []).filter((i) => i.system?.startsWith(SMART_ID)).map((i) => i.system!.slice(SMART_ID.length));

const day = (t: number) => new Date(t).toISOString().slice(0, 10);

// currency plus the reason in plain words.
export function explain(r: Resource, ctx: Ctx): { currency: Currency; reason: string } | undefined {
  if (!isActive(r)) return undefined;
  const seen = extDate(r, LAST_SEEN);
  if (seen !== undefined) {
    // At or after the newest last success of its linked sources (sync stamps records before it writes the Endpoint, so a sync
    // dying in between leaves last-seen newer): a source that synced after last-seen dropped it, whatever an older one says.
    // A linked key with no Endpoint (never synced, e.g. an Apple Health Records host), or whose portal no longer syncs this
    // exact record type, has no say: its sync fetches only the types enabled, so a MedicationStatement list says nothing about
    // MedicationRequests (unlike the source-date rule below, where one list covers both).
    const syncs = (k: string) => ctx.lastSuccess.has(k) && (ctx.types.get(k)?.has(r.resourceType) ?? true);
    const synced = smartKeys(r).flatMap((k) => (syncs(k) ? [[k, ctx.lastSuccess.get(k)!] as const] : []));
    const newest = synced.reduce<readonly [string, number] | undefined>((a, b) => (!a || b[1] > a[1] ? b : a), undefined);
    const k = newest && seen >= newest[1] ? newest[0] : undefined;
    if (k) return { currency: 'current', reason: `on the list at the latest ${k} portal sync` };
    return synced.length
      ? { currency: 'unconfirmed', reason: `the hospital portal stopped returning it (last returned ${day(seen)}); it may have been stopped` }
      : { currency: 'unconfirmed', reason: `GA no longer syncs this list from the hospital portal (last returned ${day(seen)}); it cannot be confirmed` };
  }
  const d = extDate(r, SRC_DATE);
  const cutoff = Math.max(ctx.newestImport, ctx.portal.get(kind(r.resourceType)) ?? -Infinity);
  // Calendar days: a list exported hours before the import on the same day is not older.
  return d !== undefined && Number.isFinite(cutoff) && day(d) < day(cutoff)
    ? { currency: 'unconfirmed', reason: `last listed ${day(d)}, before the newest hospital record (${day(cutoff)}); it may have been stopped` }
    : { currency: 'current', reason: 'no newer hospital record leaves it out' };
}

export const currency = (r: Resource, ctx: Ctx): Currency | undefined => explain(r, ctx)?.currency;
