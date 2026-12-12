// ga connect by organization name: the login, GA's store and the name lookup are stand-ins, so nothing leaves the machine.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { writeApp } from '../src/smart/store.ts';

const BASE = 'https://fhir.example.org/api/FHIR/R4';
const startLogin = vi.fn(async (..._a: unknown[]) => ({ url: 'https://portal.example/auth', state: 's' }));
const connect = vi.fn(async (_dir: string, fhirBase: string, _id: unknown, _b: unknown, o: { name?: string }) => ({ key: 'fhir-example-org', name: o.name ?? 'fhir-example-org', fhirBase }));
vi.mock('../src/smart/auth.ts', async (orig) => ({ ...(await orig<object>()), connect, startLogin, waitForLogin: async () => ({ key: 'k', name: 'n', fhirBase: BASE, warning: 'dynamic registration failed' }) }));
vi.mock('../src/smart/orgs.ts', async (orig) => ({ ...(await orig<object>()), resolveFhirBase: () => ({ fhirBase: BASE, name: 'Example Health (from Epic)' }) }));
vi.mock('../src/smart/sync.ts', async (orig) => ({ ...(await orig<object>()), syncSource: async () => ({ source: 'fhir-example-org', status: 'ok' }) }));
let envPublicUrl: string | undefined;
vi.mock('../src/config.ts', async (orig) => ({ ...(await orig<object>()), envValue: (n: string) => (n === 'GA_PUBLIC_URL' ? envPublicUrl : undefined), loadConfig: () => ({ patientId: 'p1' }), getClient: async () => ({}) }));
const { smartCommand } = await import('../src/smart/cli.ts');

let dir: string;
const old = process.env.GA_CONFIG;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ga-smart-connect-'));
  process.env.GA_CONFIG = join(dir, 'config.json');
  connect.mockClear();
  startLogin.mockClear();
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ software: { name: 'Epic' } })));
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  if (old === undefined) delete process.env.GA_CONFIG;
  else process.env.GA_CONFIG = old;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.GA_PUBLIC_URL;
  envPublicUrl = undefined;
  rmSync(dir, { recursive: true, force: true });
});

it("--name beats Epic's name; without it, Epic's name labels the source", async () => {
  await smartCommand(['connect', 'example health', '--client-id', 'cid', '--name', 'Mine']);
  expect(connect.mock.calls[0][1]).toBe(BASE);
  expect(connect.mock.calls[0][4]).toEqual({ name: 'Mine' });
  await smartCommand(['connect', 'example health', '--client-id', 'cid']);
  expect(connect.mock.calls[1][4]).toEqual({ name: 'Example Health (from Epic)' });
});

const pinOp = (registrations: object[]) => {
  mkdirSync(join(dir, 'smart'), { recursive: true });
  writeFileSync(join(dir, 'smart', 'operator.json'), JSON.stringify({ name: 'Test Operator', relay: 'https://relay.example/relay/', registrations }));
};
const REG = { vendor: 'epic', environment: 'production', clientId: 'op-client', dynamicRegistration: true };

it('own app.json and no pinned operator: kind own, exactly as today', async () => {
  writeApp(join(dir, 'smart'), { clientId: 'mine' });
  await smartCommand(['connect', 'example health']);
  expect(connect.mock.calls[0][2]).toEqual({ kind: 'own', clientId: 'mine' });
  expect(connect.mock.calls[0][4]).not.toHaveProperty('relay');
});
it('a pinned operator connects through its relay, with the operator client', async () => {
  pinOp([REG]);
  await smartCommand(['connect', 'example health']);
  expect(connect.mock.calls[0][2]).toEqual({ kind: 'operator', clientId: 'op-client', operator: 'Test Operator', dynamicRegistration: true });
  expect(connect.mock.calls[0][4]).toMatchObject({ relay: 'https://relay.example/relay/' });
});
it('with GA_PUBLIC_URL the login finishes at the gateway through the relay', async () => {
  pinOp([REG]);
  process.env.GA_PUBLIC_URL = 'https://ga.example/';
  await smartCommand(['connect', 'example health']);
  expect(connect).not.toHaveBeenCalled();
  expect(startLogin.mock.calls[0][3]).toBe('https://relay.example/relay/');
  expect(startLogin.mock.calls[0][5]).toBe('https://ga.example/callback');
});
it('GA_PUBLIC_URL only in the install .env still finishes the login at the gateway', async () => {
  pinOp([REG]);
  envPublicUrl = 'https://cloud.example';
  await smartCommand(['connect', 'example health']);
  expect(connect).not.toHaveBeenCalled();
  expect(startLogin.mock.calls[0][5]).toBe('https://cloud.example/callback');
});
it('--client-id keeps the own path even with an operator pinned', async () => {
  pinOp([REG]);
  await smartCommand(['connect', 'example health', '--client-id', 'cid']);
  expect(connect.mock.calls[0][2]).toEqual({ kind: 'own', clientId: 'cid' });
});
it('an operator without the vendor and environment says so', async () => {
  pinOp([{ ...REG, environment: 'sandbox' }]);
  await expect(smartCommand(['connect', 'example health'])).rejects.toThrow(
    'Test Operator has no registration for epic (production): register your own app (docs/epic-setup.md) and run ga connect https://fhir.example.org/api/FHIR/R4 --client-id <id>',
  );
});
it('a TODO client id counts as no registration', async () => {
  pinOp([{ ...REG, clientId: 'TODO-owner' }]);
  await expect(smartCommand(['connect', 'example health'])).rejects.toThrow('has no registration for epic (production)');
});
it('prints the warning before the first sync, which is the retry it announces', async () => {
  pinOp([REG]);
  connect.mockResolvedValueOnce({ key: 'k', name: 'n', fhirBase: BASE, warning: 'registration did not complete' } as never);
  await smartCommand(['connect', 'example health']);
  const out = (console.log as unknown as { mock: { calls: string[][] } }).mock.calls.map((c) => c[0]);
  const w = out.indexOf('registration did not complete');
  const synced = out.findIndex((l) => typeof l === 'string' && l.startsWith('fhir-example-org'));
  expect(w).toBeGreaterThan(-1);
  expect(synced).toBeGreaterThan(-1);
  expect(w).toBeLessThan(synced);
});
