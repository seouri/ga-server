// Find an Epic organization's FHIR base by name, in Epic's public list (config/epic-endpoints.json; rebuild: node scripts/epic-endpoints.ts).
// The search runs here: the name typed never leaves the computer.
import { readFileSync } from 'node:fs';
import { GaError } from '../config.ts';
import { sameBase } from './auth.ts';

export type Org = { name: string; state: string; fhirBase: string };
const SHOWN = 20;

export const loadOrgs = (): Org[] =>
  (JSON.parse(readFileSync(new URL('../../config/epic-endpoints.json', import.meta.url), 'utf8')) as { organizations: Org[] }).organizations;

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
// organization holding the words, on one address. Epic's name labels a new source only: a source already saved keeps its name.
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
    throw new GaError(`no Epic organization matches "${arg}": try another part of its name, or give its FHIR address (open.epic.com/MyApps/Endpoints, R4)`);
  }
  const list = hits.slice(0, SHOWN).map((o) => `  ${o.name}${o.state ? ` (${o.state})` : ''}: ${o.fhirBase}`);
  throw new GaError(
    `${hits.length} Epic organizations match "${arg}"; give more of the name, or its address:\n${list.join('\n')}${hits.length > SHOWN ? `\n  ... and ${hits.length - SHOWN} more` : ''}`,
  );
}
