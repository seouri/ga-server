// An operator file: a public JSON naming a relay page and SMART client IDs per vendor and environment, so a person can
// connect a hospital without registering their own app. Pinned in .ga/smart/operator.json with where it came from.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { GaError } from '../config.ts';
import { readApp, readJson, writeAtomic } from './store.ts';

export type Vendor = 'epic' | 'oracle';
export type Environment = 'sandbox' | 'production';
export type Registration = { vendor: Vendor; environment: Environment; clientId: string; dynamicRegistration?: boolean };
export type Operator = { name: string; relay: string; registrations: Registration[]; from?: string };

const VENDORS: string[] = ['epic', 'oracle'];
const ENVIRONMENTS: string[] = ['sandbox', 'production'];
const bad = (field: string): never => {
  throw new GaError(`operator file: invalid ${field}`);
};
const str = (v: unknown): v is string => typeof v === 'string' && v.trim() !== '';

function relayOk(s: string): boolean {
  try {
    const u = new URL(s);
    // The page loads relay.js and allow.json relative to its own address, so a folder URL needs its trailing slash.
    if (!u.pathname.endsWith('/') && !u.pathname.endsWith('.html')) return false;
    return u.protocol === 'https:' || (u.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname)); // loopback http: tests
  } catch {
    return false;
  }
}

export function parseOperator(json: unknown): Operator {
  const o = (json ?? {}) as Record<string, unknown>;
  if (!str(o.name)) bad('name');
  if (!str(o.relay) || !relayOk(o.relay)) bad('relay (needs https, and a folder URL ending in / or a page ending in .html)');
  if (!Array.isArray(o.registrations) || !o.registrations.length) bad('registrations');
  const seen = new Set<string>();
  const registrations = (o.registrations as Record<string, unknown>[]).map((r, i): Registration => {
    const at = `registrations[${i}]`;
    if (!VENDORS.includes(r?.vendor as string)) bad(`${at}.vendor`);
    if (!ENVIRONMENTS.includes(r.environment as string)) bad(`${at}.environment`);
    if (!str(r.clientId)) bad(`${at}.clientId`);
    if (r.dynamicRegistration !== undefined && typeof r.dynamicRegistration !== 'boolean') bad(`${at}.dynamicRegistration`);
    const k = `${r.vendor}/${r.environment}`;
    if (seen.has(k)) bad(`${at} (duplicate ${k})`);
    seen.add(k);
    return { vendor: r.vendor as Vendor, environment: r.environment as Environment, clientId: r.clientId as string,
      ...(r.dynamicRegistration !== undefined && { dynamicRegistration: r.dynamicRegistration as boolean }) };
  });
  return { name: o.name as string, relay: o.relay as string, registrations, ...(str(o.from) && { from: o.from }) };
}

export const loadDefaultOperator = (): Operator =>
  parseOperator(JSON.parse(readFileSync(new URL('../../config/operator.json', import.meta.url), 'utf8')));

export const pinnedOperator = (dir: string): Operator | undefined => {
  let j: unknown;
  try {
    j = readJson<unknown>(dir, 'operator.json', undefined);
  } catch {
    throw new GaError('pinned operator.json is unreadable: run ga operator use <path|url|default> to replace it');
  }
  if (j === undefined) return undefined;
  try {
    return parseOperator(j);
  } catch (e) {
    throw new GaError(`pinned operator.json: ${(e as Error).message}; run ga operator use <path|url|default> to replace it`); // names the field to fix
  }
};

// Pinned operator, else the person's own app.json for its vendor, else the shipped default.
export function chosenRegistration(dir: string, vendor: Vendor, env: Environment):
  | { kind: 'operator'; operator: Operator; registration: Registration }
  | { kind: 'own'; clientId: string; redirectUri?: string }
  | undefined {
  const operator = pinnedOperator(dir);
  if (!operator) {
    const app = readApp(dir);
    if (app.clientId && (app.vendor ?? 'epic') === vendor) return { kind: 'own', clientId: app.clientId, ...(app.redirectUri && { redirectUri: app.redirectUri }) };
  }
  const op = operator ?? loadDefaultOperator();
  const registration = op.registrations.find((r) => r.vendor === vendor && r.environment === env);
  return registration && { kind: 'operator', operator: op, registration };
}

// A path, an https URL, or `default` (the shipped file).
export async function readOperatorSource(from: string): Promise<Operator> {
  if (from === 'default') return loadDefaultOperator();
  let text: string;
  if (/^https:\/\//i.test(from)) {
    const r = await fetch(from, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
    if (!r?.ok) throw new GaError(`cannot read operator file at ${from}`);
    text = await r.text();
  } else if (/^[a-z]+:\/\//i.test(from)) {
    throw new GaError('operator file URL must be https');
  } else {
    try {
      text = readFileSync(from, 'utf8');
    } catch {
      throw new GaError(`cannot read operator file ${from}`);
    }
  }
  try {
    return parseOperator(JSON.parse(text));
  } catch (e) {
    throw e instanceof GaError ? e : new GaError('operator file is not valid JSON');
  }
}

export function pin(dir: string, op: Operator): void {
  writeAtomic(join(dir, 'operator.json'), JSON.stringify(op, null, 2));
}

export async function useOperator(dir: string, from: string): Promise<Operator> {
  const op = { ...(await readOperatorSource(from)), from };
  pin(dir, op);
  return op;
}

export function operatorChanges(a: Operator, b: Operator): string[] {
  const out: string[] = [];
  if (a.name !== b.name) out.push(`name: ${a.name} → ${b.name}`);
  if (a.relay !== b.relay) out.push(`relay: ${a.relay} → ${b.relay}`);
  const key = (r: Registration) => `${r.vendor}/${r.environment}`;
  const mine = new Map(a.registrations.map((r) => [key(r), r]));
  for (const r of b.registrations) {
    const old = mine.get(key(r));
    if (!old) out.push(`added ${key(r)}`);
    else {
      const show = (v: unknown) => (v === undefined ? '(unset)' : String(v));
      const diff = (['clientId', 'dynamicRegistration'] as const).filter((f) => (f === 'dynamicRegistration' ? !!old[f] !== !!r[f] : old[f] !== r[f])).map((f) => `${f} ${show(old[f])} → ${show(r[f])}`);
      if (diff.length) out.push(`changed ${key(r)}: ${diff.join(', ')}`);
    }
    mine.delete(key(r));
  }
  for (const k of mine.keys()) out.push(`removed ${k}`);
  return out;
}
