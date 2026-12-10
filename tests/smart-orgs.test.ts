import { describe, expect, it } from 'vitest';
import { findOrgs, loadOrgs, resolveFhirBase } from '../src/smart/orgs.ts';

const ORGS = [
  { name: 'North Valley Health', state: 'OR', fhirBase: 'https://fhir.nv.example/api/FHIR/R4' },
  { name: 'North Valley Health - Clinics', state: 'OR', fhirBase: 'https://fhir.nv.example/api/FHIR/R4' },
  { name: "St. Agnès Children's Hospital", state: 'TX', fhirBase: 'https://fhir.sa.example/api/FHIR/R4' },
  { name: 'Lake & River Medical', state: 'MN', fhirBase: 'https://fhir.lr.example/api/FHIR/R4' },
  { name: 'River Medical Group', state: 'WI', fhirBase: 'https://fhir.rm.example/api/FHIR/R4' },
];

describe('findOrgs', () => {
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
    expect(resolveFhirBase('https://fhir.x.example/R4', ORGS)).toEqual({ fhirBase: 'https://fhir.x.example/R4' });
  });
  it('one match gives its address and name', () => {
    expect(resolveFhirBase('agnes', ORGS)).toEqual({ fhirBase: 'https://fhir.sa.example/api/FHIR/R4', name: "St. Agnès Children's Hospital" });
  });
  it('several matches on one address give that address', () => {
    expect(resolveFhirBase('north valley', ORGS)).toEqual({ fhirBase: 'https://fhir.nv.example/api/FHIR/R4' });
  });
  it('several addresses: lists them and asks for a narrower name or the address', () => {
    expect(() => resolveFhirBase('river', ORGS)).toThrow(/2 Epic organizations match "river".*Lake & River Medical \(MN\): https:\/\/fhir\.lr\.example.*River Medical Group \(WI\)/s);
  });
  it('an empty or punctuation-only name is refused, not matched to every organization', () => {
    expect(() => resolveFhirBase('  ', ORGS)).toThrow(/organization name or FHIR address/);
    expect(() => resolveFhirBase('--', ORGS)).toThrow(/organization name or FHIR address/);
  });
  it('no match says where the address can be found', () => {
    expect(() => resolveFhirBase('nowhere', ORGS)).toThrow(/no Epic organization matches "nowhere".*open\.epic\.com/s);
  });
});

it('the shipped list has Epic organizations with R4 https addresses', () => {
  const orgs = loadOrgs();
  expect(orgs.length).toBeGreaterThan(1000);
  expect(orgs.every((o) => o.name && /^https:\/\/.+\/R4\/?$/i.test(o.fhirBase))).toBe(true);
});
