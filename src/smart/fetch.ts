// Fetch every patient-scoped resource a SMART FHIR R4 server offers, and map it for GA's import engine (no writes).
import { createHash } from 'node:crypto';
import type { Attachment, Bundle, CapabilityStatement, DiagnosticReport, DocumentReference, Identifier, Resource } from '@medplum/fhirtypes';
import { GaError } from '../config.ts';
import { rtfToText } from '../ehi/rtf.ts';
import { COMPARTMENT } from '../engine.ts';
import { SINGULAR_ID } from '../identity.ts';
import { walkReferences } from '../patient.ts';
import { hospitalFetch } from '../perf.ts';
import type { SourceRec } from './store.ts';

const CATEGORIES: Record<string, string[]> = {
  Observation: ['laboratory', 'vital-signs', 'social-history', 'survey', 'exam', 'imaging', 'procedure', 'activity', 'therapy'],
  Condition: ['problem-list-item', 'encounter-diagnosis', 'health-concern'],
  CarePlan: ['38717003', '734163000'], // Epic requires one: longitudinal, encounter (the only ones a patient app may read)
};

// A PDF or image a DocumentReference or DiagnosticReport holds; uploadBinaries (sync.ts) stores it. Never inlined: Medplum's max JSON size is 1 MB.
export type PendingBinary = { ref: string; contentType: string; data: Buffer };

// The attachments that may carry a document body: DocumentReference content, DiagnosticReport presentedForm.
export const attachmentsOf = (r: Resource): Attachment[] =>
  r.resourceType === 'DocumentReference' ? ((r as DocumentReference).content ?? []).map((c) => c.attachment)
  : r.resourceType === 'DiagnosticReport' ? ((r as DiagnosticReport).presentedForm ?? [])
  : [];

type R = Resource & { identifier?: Identifier[] | Identifier };
const keyOf = (r: Resource): string => `${r.resourceType}/${r.id}`;
// Upper-case host, default port etc. normalised, so the outside-base check compares like with like.
const normBase = (u: string): string => new URL(u).href.replace(/\/+$/, '');

// Node's SyntaxError quotes the input: never let a note body reach an error message.
async function parse<T>(body: Response | string, what: string): Promise<T> {
  try {
    return JSON.parse(typeof body === 'string' ? body : await body.text()) as T;
  } catch {
    throw new GaError(`${what}: invalid JSON`);
  }
}

// Per record, the syncs in a row its body download failed for now (n) and when the first of them was (since, ISO time).
export type Deferral = { n: number; since: string };
type FhirBinary = { resourceType?: string; data?: string; contentType?: string };

export async function fetchAll(
  fhirBase: string,
  token: string | (() => Promise<string>), // a getter: asked before each request, so a long sync outlives one access token
  patient: string,
  types?: string[],
  // pageSize: _count on each list search (next links are followed as the server gives them).
  // held: of the records with a body to download, the Type/id keys whose body GA already holds for this version (sync.ts bodiesHeld).
  { deferrals = {}, now = new Date(), pageSize, held }: { deferrals?: Record<string, Deferral | number>; now?: Date; pageSize?: number; held?: (rs: Resource[]) => Promise<Set<string>> } = {},
): Promise<{ resources: Resource[]; byType: Record<string, number>; skipped: Record<string, string>; deferred: string[]; deferrals: Record<string, Deferral> }> {
  const base = normBase(fhirBase);
  const skipped: Record<string, string> = {};
  const failures: Record<string, number> = {};
  const fail = async (what: string, r: Response) => {
    await r.body?.cancel();
    failures[what] = (failures[what] ?? 0) + 1;
    skipped[what] = `${failures[what]} failed, last HTTP ${r.status}`;
  };
  const got = new Map<string, Resource>(); // by Type/id: category searches overlap
  const add = (r: Resource) => r.id && !got.has(keyOf(r)) && got.set(keyOf(r), r);

  // The token goes only to URLs under the FHIR base (or the base itself with a query: HAPI pages as <base>?_getpages=).
  const inside = (u: string): boolean => u.startsWith(`${base}/`) || u.startsWith(`${base}?`);
  // 401 and 5xx abort the fetch; other 4xx are the caller's to skip (a search passes 5xx back too: skip5xx).
  const get = async (url: string, what: string, accept = 'application/fhir+json', skip5xx = false): Promise<Response> => {
    const u = new URL(url, `${base}/`).href;
    if (!inside(u)) throw new GaError(`${what}: URL outside the FHIR base`);
    const bearer = typeof token === 'string' ? token : await token();
    const r = await hospitalFetch(u, { headers: { authorization: `Bearer ${bearer}`, accept }, signal: AbortSignal.timeout(60_000) });
    if (r.status === 401 || (r.status >= 500 && !skip5xx)) {
      await r.body?.cancel(); // release the socket
      throw new GaError(`${what}: HTTP ${r.status}`);
    }
    return r;
  };
  const search = async (first: string, what: string): Promise<Resource[] | string> => {
    const out: Resource[] = [];
    const seen = new Set<string>();
    for (let url: string | undefined = first; url && !seen.has(url); ) {
      seen.add(url);
      if (!inside(new URL(url, `${base}/`).href)) throw new GaError(`${what}: next link outside the FHIR base`);
      // A server error on any page skips this whole list, earlier pages dropped (Oracle's sandbox times out on some); sync.ts fails
      // the sync when a list the currency rule reads is skipped that way. The next sync retries.
      const r = await get(url, what, undefined, true);
      if (!r.ok) {
        await r.body?.cancel();
        if (r.status >= 500) return `HTTP ${r.status}`;
        // Only a refused first page means the type isn't offered; a later page or a rate limit would cut the list short.
        if (r.status === 429 || seen.size > 1) throw new GaError(`${what}: HTTP ${r.status}`);
        return `HTTP ${r.status}`;
      }
      const b = await parse<Bundle>(r, what);
      for (const e of b.entry ?? []) if (e.resource && e.search?.mode !== 'outcome' && e.resource.resourceType !== 'OperationOutcome') out.push(e.resource);
      url = b.link?.find((l) => l.relation === 'next')?.url;
    }
    return out;
  };

  const meta = await get(`${base}/metadata`, 'metadata');
  if (!meta.ok) throw new GaError(`metadata: HTTP ${meta.status}`);
  const cap = await parse<CapabilityStatement>(meta, 'metadata');
  const offered = (cap.rest ?? [])
    .flatMap((x) => x.resource ?? [])
    .filter((x) => Object.hasOwn(COMPARTMENT, x.type) && x.interaction?.some((i) => i.code === 'search-type'))
    .filter((x) => !x.searchParam || x.searchParam.some((p) => p.name === 'patient')) // Epic: Media, Specimen search by _id only
    .map((x) => x.type)
    .filter((t) => !types || types.includes(t));

  const pr = await get(`${base}/Patient/${encodeURIComponent(patient)}`, 'Patient');
  if (!pr.ok) throw new GaError(`Patient: HTTP ${pr.status}`);
  add(await parse<Resource>(pr, 'Patient'));

  for (const type of new Set(offered)) {
    const q = `${base}/${type}?patient=${encodeURIComponent(patient)}${pageSize ? `&_count=${pageSize}` : ''}`;
    for (const cat of CATEGORIES[type] ?? [undefined]) {
      const what = cat ? `${type}:${cat}` : type;
      const res = await search(cat ? `${q}&category=${cat}` : q, what);
      if (typeof res === 'string') skipped[what] = res;
      else res.forEach(add);
    }
  }

  // Medications referenced by id: read them so their RxNorm coding comes along (the engine links Medication as shared).
  for (const r of [...got.values()]) {
    const ref = (r as { medicationReference?: { reference?: string } }).medicationReference?.reference;
    const m = ref && /^Medication\/[^/]+$/.exec(ref.startsWith(`${base}/`) ? ref.slice(base.length + 1) : ref)?.[0];
    if (!m || got.has(m)) continue;
    const res = await get(`${base}/${m}`, 'Medication');
    if (res.ok) add(await parse<Resource>(res, 'Medication'));
    else await fail('Medication', res);
  }

  // Note and report bodies: Binary/<id> attachments are fetched into attachment.data (base64); mapForGa decides what they become.
  // A permanent refusal (403, 404...) leaves the attachment url-only. A failure for now (5xx, 408, 429, timeout, network, bad
  // JSON, an empty body or not a Binary) defers the whole record: left out of this sync, so the stored copy keeps its body and the
  // next sync retries. After DEAD such failures in a row the Binary endpoint counts as down: the remaining bodies wait too,
  // unrequested, their deferral entries unchanged (a new one counts 0 tries). Records already deferred go first, fewest tries
  // first, then the rest; newest lastUpdated first within each, so every waiting record gets its turn and new or changed records
  // use a rate-limited quota before unchanged ones (which skip anyway).
  // deferrals (the caller keeps it): per record whose own download failed for now, how many syncs in a row and since when; one
  // that failed in MAX_DEFER syncs over at least a day comes url-only instead, so a body that always fails never hides a record
  // for good. A bare number (older format) counts from now. A refused token (401) aborts.
  const DEAD = 3, MAX_DEFER = 3, DAY = 86_400_000;
  let streak = 0, lastReason = '', urlOnly = 0;
  const deferredKeys: string[] = [];
  const nextDeferrals: Record<string, Deferral> = {};
  const prevOf = (k: string): Deferral | undefined => {
    const d = deferrals[k];
    return typeof d === 'number' ? { n: d, since: now.toISOString() } : d;
  };
  const fetchable = (a: Attachment) =>
    !!a.url && !a.data && /(^|\/)Binary\/[^/]+$/.test(a.url) && URL.canParse(a.url, `${base}/`) && new URL(a.url, `${base}/`).href.startsWith(`${base}/Binary/`);
  const when = (r: Resource) => Date.parse(r.meta?.lastUpdated ?? '') || -Infinity;
  const tries = (k: string) => prevOf(k)?.n ?? Infinity; // Infinity - Infinity is NaN: falls through to lastUpdated
  // Bodies GA already holds are not downloaded again: those records import as unchanged and keep the stored body. A failed lookup
  // downloads them all, as before.
  const withBody = [...got.values()].filter((r) => attachmentsOf(r).some(fetchable));
  const have = held && withBody.length ? await held(withBody).catch(() => new Set<string>()) : new Set<string>();
  for (const [k, r] of [...got].sort(([ka, a], [kb, b]) => tries(ka) - tries(kb) || when(b) - when(a))) {
    const atts = have.has(k) ? [] : attachmentsOf(r).filter(fetchable);
    let defer = atts.length > 0 && streak >= DEAD;
    let tried = false; // this record's own download failed for now (not just the DEAD stop)
    for (const a of atts) {
      if (defer) break;
      let type: string, buf: Buffer, fhir: FhirBinary | undefined;
      try {
        const res = await get(a.url as string, 'Binary', a.contentType ?? '*/*');
        // A timeout or rate limit is for now: defer like a 5xx, so a throttled sync never replaces a stored body.
        if (res.status === 408 || res.status === 429) {
          await res.body?.cancel();
          throw new GaError(`Binary: HTTP ${res.status}`);
        }
        if (!res.ok) {
          streak = 0; // the server answered
          await fail('Binary', res);
          continue;
        }
        type = res.headers.get('content-type') ?? '';
        buf = Buffer.from(await res.arrayBuffer());
        // Some servers answer with a FHIR Binary resource whatever the Accept header says. JSON without a resourceType, or
        // unparseable JSON not labelled fhir+json, is the document itself: stored as bytes.
        fhir = undefined;
        if (/json/.test(type)) {
          let j: unknown;
          try {
            j = JSON.parse(buf.toString('utf8'));
          } catch {
            if (/application\/(fhir\+json|json\+fhir)/i.test(type)) throw new GaError('Binary: invalid JSON');
          }
          if (j && typeof j === 'object' && 'resourceType' in j) fhir = j as FhirBinary;
        }
        if (fhir && fhir.resourceType !== 'Binary') throw new GaError('Binary: not a Binary');
        if (fhir ? !fhir.data : !buf.length) throw new GaError('Binary: empty');
      } catch (e) {
        // A refused token (401) or a failed refresh (invalid_grant...) is not this body's problem.
        if (e instanceof GaError && (e.message === 'Binary: HTTP 401' || !e.message.startsWith('Binary'))) throw e;
        streak++;
        lastReason = e instanceof GaError ? e.message.replace(/^Binary: /, '') : (e as Error).name === 'TimeoutError' ? 'timeout' : 'download error';
        defer = tried = true;
        break;
      }
      streak = 0;
      if (fhir) {
        a.data = fhir.data;
        a.contentType ??= fhir.contentType;
      } else {
        a.data = buf.toString('base64');
        a.contentType ??= type || undefined;
      }
    }
    if (!defer) continue;
    const prev = prevOf(k);
    if (tried && prev && prev.n >= MAX_DEFER && now.getTime() - Date.parse(prev.since) >= DAY) {
      urlOnly++; // its failed attachments stay url-only, like a permanent refusal
      continue;
    }
    got.delete(k);
    deferredKeys.push(k);
    if (tried) nextDeferrals[k] = { n: (prev?.n ?? 0) + 1, since: prev?.since ?? now.toISOString() };
    else nextDeferrals[k] = prev ?? { n: 0, since: now.toISOString() }; // never requested this sync: its count waits
  }
  skipped.Binary = [
    deferredKeys.length && `${deferredKeys.length} deferred to the next sync, last ${lastReason}`,
    urlOnly && `${urlOnly} url-only after ${MAX_DEFER} deferrals`,
    skipped.Binary,
  ].filter(Boolean).join('; ');
  if (!skipped.Binary) delete skipped.Binary;

  const resources = [...got.values()];
  const byType: Record<string, number> = {};
  for (const r of resources) byType[r.resourceType] = (byType[r.resourceType] ?? 0) + 1;
  return { resources, byType, skipped, deferred: deferredKeys, deferrals: nextDeferrals };
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
const entity = (m: string, e: string): string => {
  if (e[0] !== '#') return ENTITIES[e.toLowerCase()] ?? m;
  const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
  return n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
};

// Plain text of an HTML note: scripts, styles and head dropped, block ends become line breaks, entities decoded.
// shortcut: only the common named entities are decoded; upgrade if notes show others.
function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?(br|p|div|li|tr|h[1-6]|table|ul|ol)\b[^>]*>/gi, '\n')
    .replace(/<\/?(td|th)\b[^>]*>/gi, ' ')
    .replace(/<[^>]*>/g, '')
    .replace(/&(#[0-9]+|#x[0-9a-f]+|[a-z]+);/gi, entity)
    .replace(/[^\S\n]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// References outside the batch become display-only (or go), so nothing dangles. Empty arrays and objects left behind go too.
function fixRefs(v: unknown, keep: (ref: string) => string | undefined): unknown {
  if (Array.isArray(v)) {
    const out = v.map((x) => fixRefs(x, keep)).filter((x) => x !== undefined);
    return out.length || !v.length ? out : undefined;
  }
  if (v === null || typeof v !== 'object') return v;
  const o = v as Record<string, unknown>;
  if (typeof o.reference === 'string') {
    const ref = keep(o.reference);
    if (ref) return { ...o, reference: ref };
    return typeof o.display === 'string' ? { display: o.display } : undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) {
    const y = fixRefs(x, keep);
    if (y !== undefined) out[k] = y;
  }
  return Object.keys(out).length || !Object.keys(o).length ? out : undefined;
}

// Resources from fetchAll, ready for importResources (kind 'smart'). Ids stay the server ids so batch references
// resolve; meta keeps only lastUpdated (the per-resource source date). PDFs and images come back as `binaries`.
// deferred: Type/id keys fetchAll left out of this sync (body download failed for now). A record whose reference to one becomes
// display-only is dated 1 ms before its lastUpdated: unchanged, it still skips (the stored resolved link stays); new or changed,
// the next sync that has the target updates it with the link. Smart records carry last-seen, so currency is unaffected.
export function mapForGa(rs: Resource[], src: SourceRec, deferred: ReadonlySet<string> = new Set()): { resources: Resource[]; binaries: PendingBinary[] } {
  const base = normBase(src.fhirBase);
  const system = `urn:ga-server:id:smart:${src.key}`;
  const inBatch = new Set(rs.map(keyOf));
  let waits = false; // the record being mapped referenced a deferred one
  const keep = (ref: string): string | undefined => {
    if (ref.startsWith('#')) return ref;
    if (/^https?:/i.test(ref)) {
      try {
        ref = new URL(ref).href;
      } catch {
        return undefined; // malformed absolute reference: unresolvable, so display-only or dropped
      }
    }
    const local = (ref.startsWith(`${base}/`) ? ref.slice(base.length + 1) : ref).replace(/\/_history\/.*$/, '');
    if (inBatch.has(local)) return local;
    if (deferred.has(local)) waits = true;
    return undefined;
  };
  const binaries: PendingBinary[] = [];

  const note = (a: Attachment, ref: string): Attachment => {
    if (!a.data) return a.url && !/^[a-z][a-z0-9+.-]*:/i.test(a.url) ? { ...a, url: `${base}/${a.url}` } : a; // never a bare Binary/<server id>
    const type = (a.contentType ?? '').split(';')[0].trim().toLowerCase();
    const buf = Buffer.from(a.data, 'base64');
    const text =
      type === 'text/html' ? htmlToText(buf.toString('utf8'))
      : type === 'text/rtf' || type === 'application/rtf' ? rtfToText(buf.toString('latin1'))
      : type === 'text/plain' ? buf.toString('utf8') // shortcut: assumes UTF-8; upgrade if a server sends another charset
      : undefined;
    const { data: _d, url: _u, ...rest } = a;
    // hash (base64 SHA-1, as FHIR defines it) and size of the stored bytes: uploadBinaries reuses an existing Binary when the hash matches.
    const sum = (b: Buffer) => ({ size: b.length, hash: createHash('sha1').update(b).digest('base64') });
    if (text === undefined) {
      binaries.push({ ref, contentType: a.contentType ?? 'application/octet-stream', data: buf });
      return { ...rest, url: ref, ...sum(buf) };
    }
    const out = Buffer.from(text, 'utf8');
    return { ...rest, contentType: 'text/plain; charset=utf-8', data: out.toString('base64'), ...sum(out), title: `${a.title ?? 'Document'} (original: ${type})` };
  };

  const resources = rs.map((orig) => {
    waits = false;
    const r = fixRefs(structuredClone(orig), keep) as R;
    const ours = { system, value: keyOf(orig) };
    if (SINGULAR_ID.has(r.resourceType)) r.identifier = ours;
    else r.identifier = [ours, ...[r.identifier ?? []].flat().filter((i) => i.system !== system)];
    const lastUpdated = orig.meta?.lastUpdated;
    const t = lastUpdated ? Date.parse(lastUpdated) : NaN;
    if (lastUpdated) r.meta = { lastUpdated: waits && !Number.isNaN(t) ? new Date(t - 1).toISOString() : lastUpdated };
    else delete r.meta;
    if (r.resourceType === 'DocumentReference') {
      const d = r as DocumentReference;
      d.content = d.content.map((c, i) => ({ ...c, attachment: note(c.attachment, `urn:ga-server:pending-binary:${keyOf(orig)}/${i}`) }));
    }
    if (r.resourceType === 'DiagnosticReport') {
      // A report's html or rtf text becomes plain text like a note; an inline PDF or image becomes a pending Binary (1 MB limit).
      const d = r as DiagnosticReport;
      const plain = (a: Attachment): boolean => /^text\/plain$/i.test((a.contentType ?? '').split(';')[0].trim());
      // A url-only one (its body not downloaded) goes through note() too, which makes a relative url absolute.
      if (d.presentedForm) d.presentedForm = d.presentedForm.map((a, i) => ((a.data && !plain(a)) || (!a.data && a.url) ? note(a, `urn:ga-server:pending-binary:${keyOf(orig)}/presentedForm/${i}`) : a));
    }
    return r as Resource;
  });
  return { resources: breakCycles(resources), binaries };
}

// Parent types: their references down to children (Encounter.diagnosis.condition, reasonReference) are the ones given up
// when a cycle forms, so child -> parent references (Condition.encounter, Observation.encounter) survive.
const PARENT = new Set(['Encounter', 'EpisodeOfCare']);

// The engine refuses a batch with a reference cycle (topoSort), so break each one: references are already Type/id here.
// Pass 1 keeps child -> parent edges, dropping DFS back-edges among them; pass 2 adds parent -> child edges one by one,
// each only if it closes no cycle. A broken reference becomes display-only (or goes) as for one outside the batch.
function breakCycles(rs: Resource[]): Resource[] {
  const byKey = new Map(rs.map((r) => [keyOf(r), r]));
  const out = new Map<string, Set<string>>(rs.map((r) => [keyOf(r), new Set<string>()])); // kept edges
  const broken = new Map<string, Set<string>>();
  const later: [string, string][] = [];
  const brk = (from: string, to: string) => broken.set(from, (broken.get(from) ?? new Set()).add(to));
  const edges = (r: Resource): string[] => {
    const to = new Set<string>();
    walkReferences(r, (ref) => void (byKey.has(ref) && ref !== keyOf(r) && to.add(ref)));
    return [...to];
  };
  const pending = new Map<string, string[]>();
  for (const r of rs) {
    const e = edges(r);
    if (PARENT.has(r.resourceType)) e.forEach((to) => later.push([keyOf(r), to]));
    else pending.set(keyOf(r), e);
  }
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (k: string) => {
    state.set(k, 'visiting');
    for (const to of pending.get(k) ?? []) {
      if (state.get(to) === 'visiting') brk(k, to);
      else {
        out.get(k)?.add(to);
        if (!state.has(to)) visit(to);
      }
    }
    state.set(k, 'done');
  };
  for (const k of pending.keys()) if (!state.has(k)) visit(k);
  const reaches = (from: string, target: string): boolean => {
    const seen = new Set([from]);
    const stack = [from];
    while (stack.length) {
      const k = stack.pop() as string;
      if (k === target) return true;
      for (const n of out.get(k) ?? []) if (!seen.has(n)) seen.add(n) && stack.push(n);
    }
    return false;
  };
  for (const [from, to] of later) {
    if (reaches(to, from)) brk(from, to);
    else out.get(from)?.add(to);
  }
  return rs.map((r) => {
    const b = broken.get(keyOf(r));
    return b ? (fixRefs(r, (ref) => (b.has(ref) ? undefined : ref)) as Resource) : r;
  });
}
