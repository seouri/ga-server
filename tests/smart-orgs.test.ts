import { describe, expect, it, vi } from 'vitest';
import { findOrgs, loadOrgs, norm, resolveFhirBase, oracleHosted } from '../src/smart/orgs.ts';
import type { Org } from '../src/smart/orgs.ts';

const ORGS: Org[] = [
  { name: 'North Valley Health', state: 'OR', vendor: 'epic', fhirBase: 'https://fhir.nv.example/api/FHIR/R4' },
  { name: 'North Valley Health - Clinics', state: 'OR', vendor: 'epic', fhirBase: 'https://fhir.nv.example/api/FHIR/R4' },
  { name: "St. Agnès Children's Hospital", state: 'TX', vendor: 'epic', fhirBase: 'https://fhir.sa.example/api/FHIR/R4' },
  { name: 'Lake & River Medical', state: 'MN', vendor: 'epic', fhirBase: 'https://fhir.lr.example/api/FHIR/R4' },
  { name: 'River Medical Group', state: 'WI', vendor: 'epic', fhirBase: 'https://fhir.rm.example/api/FHIR/R4' },
];

describe('findOrgs', () => {
  it('finds an Oracle Health organization by name, with its vendor', () => {
    const both: Org[] = [...ORGS, { name: 'Prairie Regional Medical Center', state: 'KS', vendor: 'oracle', fhirBase: 'https://fhir-myrecord.cerner.com/r4/t-prairie' }];
    expect(findOrgs('prairie regional', both)).toEqual([both.at(-1)]);
  });
  it('matches every word, ignoring case, accents, apostrophes and punctuation', () => {
    expect(findOrgs('st agnes childrens', ORGS).map((o) => o.state)).toEqual(['TX']);
    expect(findOrgs('LAKE AND RIVER', ORGS).map((o) => o.state)).toEqual(['MN']);
    expect(findOrgs('valley clinics', ORGS).map((o) => o.name)).toEqual(['North Valley Health - Clinics']);
    expect(findOrgs('nothing here', ORGS)).toEqual([]);
  });
  it('puts the exact name first', () => {
    expect(findOrgs('river medical group', ORGS)[0].state).toBe('WI');
    expect(findOrgs('river medical', ORGS).map((o) => o.state)).toEqual(['MN', 'WI']);
  });
});

describe('resolveFhirBase', () => {
  it('passes an address through', () => {
    expect(resolveFhirBase('https://fhir.x.example/R4', [], ORGS)).toEqual({ fhirBase: 'https://fhir.x.example/R4' });
  });
  it('one match gives its address and name', () => {
    expect(resolveFhirBase('agnes', [], ORGS)).toEqual({ fhirBase: 'https://fhir.sa.example/api/FHIR/R4', name: "St. Agnès Children's Hospital" });
  });
  it('several matches on one address give that address', () => {
    expect(resolveFhirBase('north valley', [], ORGS)).toEqual({ fhirBase: 'https://fhir.nv.example/api/FHIR/R4' });
  });
  it('an exact name wins over longer names holding it', () => {
    const orgs: Org[] = [...ORGS, { name: 'North Valley Health', state: 'OR', vendor: 'epic', fhirBase: 'https://fhir.nv.example/api/FHIR/R4' }];
    orgs[1] = { ...orgs[1], fhirBase: 'https://fhir.nvc.example/api/FHIR/R4' };
    expect(resolveFhirBase('north valley health', [], orgs).fhirBase).toBe('https://fhir.nv.example/api/FHIR/R4');
  });
  it("a source already saved keeps its name: Epic's name labels a new source only", () => {
    expect(resolveFhirBase('agnes', [{ fhirBase: 'https://FHIR.sa.example/api/FHIR/R4/' }], ORGS)).toEqual({ fhirBase: 'https://fhir.sa.example/api/FHIR/R4' });
    // another hospital on the same host is another source: this one is still new
    expect(resolveFhirBase('agnes', [{ fhirBase: 'https://fhir.sa.example/other/api/FHIR/R4' }], ORGS).name).toBe("St. Agnès Children's Hospital");
  });
  it('several addresses: lists them and asks for a narrower name or the address', () => {
    expect(() => resolveFhirBase('river', [], ORGS)).toThrow(/2 organizations match "river".*Lake & River Medical \(MN\): https:\/\/fhir\.lr\.example.*River Medical Group \(WI\)/s);
  });
  it('an empty or punctuation-only name is refused, not matched to every organization', () => {
    expect(() => resolveFhirBase('  ', [], ORGS)).toThrow(/organization name or FHIR address/);
    expect(() => resolveFhirBase('--', [], ORGS)).toThrow(/organization name or FHIR address/);
  });
  it('no match says where the address can be found', () => {
    expect(() => resolveFhirBase('nowhere', [], ORGS)).toThrow(/no organization matches "nowhere": try another part of its name, or give its FHIR address/);
  });
});

it('the shipped list has Epic and Oracle Health organizations with R4 https addresses', () => {
  const orgs = loadOrgs();
  expect(orgs.filter((o) => o.vendor === 'epic').length).toBeGreaterThan(500);
  expect(orgs.filter((o) => o.vendor === 'oracle').length).toBeGreaterThan(500);
  expect(orgs.filter((o) => o.vendor === 'epic').every((o) => o.name && /^https:\/\/.+\/R4$/i.test(o.fhirBase))).toBe(true);
  expect(orgs.filter((o) => o.vendor === 'oracle').every((o) => o.name && /^https:\/\/fhir-myrecord\.cerner\.com\/r4\/[^/]+$/.test(o.fhirBase))).toBe(true);
  // one spelling per address: an address Epic lists in two letter cases is one portal, so it is written one way
  const spellings = new Map<string, Set<string>>();
  for (const o of orgs) spellings.set(o.fhirBase.toLowerCase(), (spellings.get(o.fhirBase.toLowerCase()) ?? new Set()).add(o.fhirBase));
  expect([...spellings.values()].filter((s) => s.size > 1)).toEqual([]);
  // every organization can be connected by typing its name, except names (as the search reads them) given to several portals:
  // an organization on both Epic and Oracle Health, or on several Oracle tenants
  const same = (a: string, b: string) => norm(a) === norm(b);
  const shared = new Set(orgs.filter((o) => orgs.some((x) => same(x.name, o.name) && x.fhirBase !== o.fhirBase)).map((o) => o.name));
  expect(shared.size).toBeLessThan(150);
  expect(orgs.filter((o) => !shared.has(o.name) && resolveFhirBase(o.name, [], orgs).fhirBase !== o.fhirBase)).toEqual([]);
});

describe('vendorOf, environmentOf', () => {
  it('takes the vendor from the directory entry, else from /metadata software.name', async () => {
    const { vendorOf, environmentOf } = await import('../src/smart/orgs.ts');
    expect(await vendorOf('https://x.example/R4', { name: 'X', state: '', vendor: 'epic', fhirBase: 'https://x.example/R4' })).toBe('epic');
    const f = vi.fn(async (u: string) => new Response(JSON.stringify({ software: { name: u.includes('epic') ? 'Epic' : 'Other' } })));
    vi.stubGlobal('fetch', f);
    expect(await vendorOf('https://epicish.example/R4')).toBe('epic');
    expect(f.mock.calls[0][0]).toBe('https://epicish.example/R4/metadata');
    expect(await vendorOf('https://o.example/R4')).toBeUndefined();
    vi.stubGlobal('fetch', async () => { throw new Error('down'); });
    expect(await vendorOf('https://o.example/R4')).toBeUndefined();
    vi.unstubAllGlobals();
    expect(environmentOf('https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4')).toBe('sandbox');
    expect(environmentOf('https://h.example.org/api/FHIR/R4')).toBe('production');
  });
  it('recognizes Oracle Health by its shared host without a request, else by /metadata publisher; its sandbox tenant is sandbox', async () => {
    const { vendorOf, environmentOf } = await import('../src/smart/orgs.ts');
    vi.stubGlobal('fetch', async () => { throw new Error('no network'); });
    expect(await vendorOf('https://fhir-myrecord.cerner.com/r4/abc/')).toBe('oracle');
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ resourceType: 'CapabilityStatement', publisher: 'Oracle Health' })));
    expect(await vendorOf('https://other.example/r4/t')).toBe('oracle');
    vi.unstubAllGlobals();
    const SANDBOX = 'https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d';
    expect(environmentOf(SANDBOX)).toBe('sandbox');
    expect(environmentOf(`${SANDBOX}/`)).toBe('sandbox');
    expect(environmentOf('https://fhir-myrecord.cerner.com/r4/abc')).toBe('production');
  });
  it('every shipped directory entry names its vendor', () => {
    expect(loadOrgs().every((o) => o.vendor === 'epic' || o.vendor === 'oracle')).toBe(true);
  });
});

describe('clientFor', () => {
  it('own registration and no pinned operator: a directory-listed Epic hospital needs no network request', async () => {
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const { writeApp } = await import('../src/smart/store.ts');
    const { clientFor } = await import('../src/smart/orgs.ts');
    const dir = mkdtempSync(join(tmpdir(), 'ga-clientfor-'));
    const f = vi.fn(async (_u: string) => new Response('{}'));
    vi.stubGlobal('fetch', f);
    try {
      writeApp(dir, { clientId: 'mine' });
      const listed = loadOrgs().find((o) => o.vendor === 'epic')!.fhirBase;
      expect((await clientFor(dir, listed)).client).toEqual({ kind: 'own', clientId: 'mine' });
      expect((await clientFor(dir, 'https://unlisted.example/R4')).client).toEqual({ kind: 'own', clientId: 'mine' }); // vendor unknown: own as before
      expect(f.mock.calls.map((c) => String(c[0]))).toEqual(['https://unlisted.example/R4/metadata']);
      // an Epic app.json never stands in for Oracle: the shipped operator's Oracle registration does
      expect(await clientFor(dir, 'https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d')).toEqual({
        client: { kind: 'operator', clientId: '1d773079-e620-4250-adba-93df4ba99bbb', operator: 'GA', dynamicRegistration: false },
        relay: 'https://seouri.github.io/ga-server/relay/',
      });
      writeApp(dir, { clientId: 'mine-oracle', vendor: 'oracle' });
      expect((await clientFor(dir, 'https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d')).client).toEqual({ kind: 'own', clientId: 'mine-oracle' });
    } finally {
      vi.unstubAllGlobals();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

it('oracleHosted: every Oracle Health patient endpoint shares one host (sync asks it for 100 records a page)', () => {
  expect(oracleHosted('https://fhir-myrecord.cerner.com/r4/ec2458f2-1e24-41c8-b71b-0e701af7583d')).toBe(true);
  expect(oracleHosted('https://FHIR-MYRECORD.cerner.com/r4/x/')).toBe(true);
  expect(oracleHosted('https://fhir.epic.com/interconnect-fhir-oauth/api/FHIR/R4')).toBe(false);
});
