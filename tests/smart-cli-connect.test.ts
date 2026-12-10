// ga connect by organization name: the login, GA's store and the name lookup are stand-ins, so nothing leaves the machine.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const BASE = 'https://fhir.example.org/api/FHIR/R4';
const connect = vi.fn(async (_dir: string, fhirBase: string, _id: string, _b: unknown, o: { name?: string }) => ({ key: 'fhir-example-org', name: o.name ?? 'fhir-example-org', fhirBase }));
vi.mock('../src/smart/auth.ts', async (orig) => ({ ...(await orig<object>()), connect }));
vi.mock('../src/smart/orgs.ts', async (orig) => ({ ...(await orig<object>()), resolveFhirBase: () => ({ fhirBase: BASE, name: 'Example Health (from Epic)' }) }));
vi.mock('../src/smart/sync.ts', async (orig) => ({ ...(await orig<object>()), syncSource: async () => ({ source: 'fhir-example-org', status: 'ok' }) }));
vi.mock('../src/config.ts', async (orig) => ({ ...(await orig<object>()), loadConfig: () => ({ patientId: 'p1' }), getClient: async () => ({}) }));
const { smartCommand } = await import('../src/smart/cli.ts');

let dir: string;
const old = process.env.GA_CONFIG;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ga-smart-connect-'));
  process.env.GA_CONFIG = join(dir, 'config.json');
  connect.mockClear();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  if (old === undefined) delete process.env.GA_CONFIG;
  else process.env.GA_CONFIG = old;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

it("--name beats Epic's name; without it, Epic's name labels the source", async () => {
  await smartCommand(['connect', 'example health', '--client-id', 'cid', '--name', 'Mine']);
  expect(connect.mock.calls[0][1]).toBe(BASE);
  expect(connect.mock.calls[0][4]).toEqual({ name: 'Mine' });
  await smartCommand(['connect', 'example health', '--client-id', 'cid']);
  expect(connect.mock.calls[1][4]).toEqual({ name: 'Example Health (from Epic)' });
});
