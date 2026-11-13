// Failures from Touchstone FHIR4-0-1-Basic runs, one test per failure group (docs/superpowers/spikes/2026-11-12-touchstone-run-1.md).
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStore } from '../server.ts';

let dir: string, server: Server, base: string, token: string;
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'store-ts-'));
  server = await serveStore({ terminology: [], file: join(dir, 'store.db'), port: 0, tokenFile: join(dir, 'token') });
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fhir/R4/`;
  token = readFileSync(join(dir, 'token'), 'utf8').trim();
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});
const call = (path: string, init: RequestInit = {}) =>
  fetch(new URL(path, base), { ...init, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/fhir+json', ...init.headers } });

describe('Touchstone Basic', () => {
  it('JSON responses say charset=utf-8 (create, read, search, errors)', async () => {
    const created = await call('Patient', { method: 'POST', body: JSON.stringify({ resourceType: 'Patient' }) });
    const id = ((await created.json()) as { id: string }).id;
    for (const r of [created, await call(`Patient/${id}`), await call('Patient?_count=1'), await call('Patient/nope'), await call('metadata')])
      expect(r.headers.get('content-type')).toBe('application/fhir+json; charset=utf-8');
  });
});
