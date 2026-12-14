// Find an organization's FHIR base by name, in the vendors' public lists (config/endpoints.json: Epic and Oracle Health; rebuild: node scripts/endpoints.ts).
// The search runs here: the name typed never leaves the computer.
import { readFileSync } from 'node:fs';
import { GaError } from '../config.ts';
import { sameBase } from './auth.ts';
import type { Client } from './auth.ts';
import { chosenRegistration, loadDefaultOperator, pinnedOperator } from './operator.ts';
import type { Environment, Vendor } from './operator.ts';
import { readApp } from './store.ts';

export type Org = { name: string; state: string; fhirBase: string; vendor: Vendor };
const SHOWN = 20;

export const loadOrgs = (): Org[] =>
  (JSON.parse(readFileSync(new URL('../../config/endpoints.json', import.meta.url), 'utf8')) as { organizations: Org[] }).organizations;

export const norm = (s: string): string =>
  s.normalize('NFKD').replace(/[̀-ͯ'’]/g, '').toLowerCase().replaceAll('&', ' and ').replace(/[^a-z0-9]+/g, ' ').trim();

// Organizations whose name holds every word of the query; an exact name first.
export function findOrgs(query: string, orgs: Org[] = loadOrgs()): Org[] {
  const q = norm(query);
  const words = q.split(' ');
  const hits = orgs.filter((o) => words.every((w) => norm(o.name).includes(w)));
  return [...hits.filter((o) => norm(o.name) === q), ...hits.filter((o) => norm(o.name) !== q)];
}

// An https address passes through; otherwise the FHIR base of the organization the name leads to: an exact name, else every
// organization holding the words, on one address. The list's name labels a new source only: a source already saved keeps its name.
export function resolveFhirBase(arg: string, saved: { fhirBase: string }[], orgs?: Org[]): { fhirBase: string; name?: string } {
  if (/^https?:\/\//i.test(arg)) return { fhirBase: arg };
  if (!norm(arg)) throw new GaError('give an organization name or FHIR address');
  const hits = findOrgs(arg, orgs);
  const exact = hits.filter((o) => norm(o.name) === norm(arg));
  for (const pick of [exact, hits]) {
    if (!pick.length || new Set(pick.map((o) => o.fhirBase)).size > 1) continue;
    const fhirBase = pick[0].fhirBase;
    const name = pick.length === 1 && !saved.some((s) => sameBase(s.fhirBase, fhirBase)) ? pick[0].name : undefined;
    return { fhirBase, ...(name && { name }) };
  }
  if (!hits.length) {
    throw new GaError(`no organization matches "${arg}": try another part of its name, or give its FHIR address`);
  }
  const list = hits.slice(0, SHOWN).map((o) => `  ${o.name}${o.state ? ` (${o.state})` : ''}: ${o.fhirBase}`);
  throw new GaError(
    `${hits.length} organizations match "${arg}"; give more of the name, or its address:\n${list.join('\n')}${hits.length > SHOWN ? `\n  ... and ${hits.length - SHOWN} more` : ''}`,
  );
}

const ORACLE_HOST = 'fhir-myrecord.cerner.com'; // every Oracle Health (Millennium) patient endpoint, tenant in the path
const ORACLE_SANDBOX = 'https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d';
export const oracleHosted = (fhirBase: string): boolean => new URL(fhirBase).hostname.toLowerCase() === ORACLE_HOST;

// The directory entry's vendor, else Oracle's shared host, else what the server's /metadata says it is (unknown: undefined).
export async function vendorOf(fhirBase: string, org?: Org): Promise<Vendor | undefined> {
  const listed = org ?? loadOrgs().find((o) => sameBase(o.fhirBase, fhirBase));
  if (listed) return listed.vendor;
  if (oracleHosted(fhirBase)) return 'oracle';
  try {
    const r = await fetch(`${fhirBase.replace(/\/+$/, '')}/metadata`, { headers: { accept: 'application/fhir+json' }, signal: AbortSignal.timeout(10_000) });
    const m = (await r.json()) as { software?: { name?: string }; publisher?: string };
    if (/epic/i.test(m.software?.name ?? '')) return 'epic';
    return /oracle health|cerner/i.test(m.publisher ?? '') ? 'oracle' : undefined; // Oracle's CapabilityStatement has no software element
  } catch {
    return undefined;
  }
}

export const environmentOf = (fhirBase: string): Environment =>
  new URL(fhirBase).hostname.toLowerCase() === 'fhir.epic.com' || sameBase(fhirBase, ORACLE_SANDBOX) ? 'sandbox' : 'production';

// The client to log in with when no --client-id is given: the person's own app, else the pinned (or shipped) operator's registration
// for this hospital's vendor and environment. relay: the operator's relay page, the redirect URI its login uses.
export async function clientFor(dir: string, fhirBase: string): Promise<{ client: Client; relay?: string; redirectUri?: string }> {
  const app = readApp(dir);
  const own = (): { client: Client; redirectUri?: string } => ({ client: { kind: 'own', clientId: app.clientId! }, ...(app.redirectUri && { redirectUri: app.redirectUri }) });
  const vendor = await vendorOf(fhirBase); // the directory answers for a listed hospital, without a request
  if (!vendor && !pinnedOperator(dir) && app.clientId) return own(); // a vendor GA cannot name: the person's own app, as before
  const env = environmentOf(fhirBase);
  const c = vendor && chosenRegistration(dir, vendor, env);
  if (c && c.kind === 'own') return own();
  if (c && !c.registration.clientId.startsWith('TODO')) {
    const { operator: op, registration: r } = c;
    return { client: { kind: 'operator', clientId: r.clientId, operator: op.name, dynamicRegistration: !!r.dynamicRegistration }, relay: op.relay };
  }
  const name = (pinnedOperator(dir) ?? loadDefaultOperator()).name;
  // --client-id would replace an Epic app in app.json (its sources refresh with it): another vendor's own app goes in an operator file.
  if (vendor && vendor !== 'epic') throw new GaError(`${name} has no registration for ${vendor} (${env}) yet: register your own app with ${vendor} and pin it as an operator file (docs/operators.md)`);
  throw new GaError(`${name} has no registration for ${vendor ?? 'this hospital'} (${env}): register your own app (docs/epic-setup.md) and run ga connect ${fhirBase} --client-id <id>`);
}
