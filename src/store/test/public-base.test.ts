import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStore } from '../server.ts';

let dir: string, server: Server | undefined, local: string, token: string;
async function start(publicBase?: string): Promise<void> {
  dir = mkdtempSync(join(tmpdir(), 'store-pub-'));
  const tokenFile = join(dir, 'token');
  server = await serveStore({ terminology: [], file: join(dir, 'store.db'), port: 0, tokenFile, publicBase });
  local = `http://127.0.0.1:${(server.address() as AddressInfo).port}/fhir/R4/`;
  token = readFileSync(tokenFile, 'utf8').trim();
}
const call = (path: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  headers.set('authorization', `Bearer ${token}`);
  return fetch(new URL(path, local), { ...init, headers });
};
afterEach(async () => {
  if (server) { server.closeAllConnections(); await new Promise((r) => server!.close(r)); server = undefined; }
  rmSync(dir, { recursive: true, force: true });
});

describe('publicBase', () => {
  it('publicBase replaces the Host-derived base in links, fullUrl and Location', async () => {
    await start('https://example.test/');
    let loc = '';
    for (let i = 0; i < 3; i++) {
      const r = await call('Patient', { method: 'POST', headers: { 'content-type': 'application/fhir+json' }, body: JSON.stringify({ resourceType: 'Patient' }) });
      expect(r.status).toBe(201);
      loc = r.headers.get('location')!;
    }
    expect(loc.startsWith('https://example.test/fhir/R4/Patient/')).toBe(true);
    const b = await (await call('Patient?_count=1')).json();
    const next: string = b.link.find((l: { relation: string }) => l.relation === 'next').url;
    expect(next.startsWith('https://example.test/fhir/R4/Patient?')).toBe(true);
    expect(b.entry[0].fullUrl.startsWith('https://example.test/fhir/R4/Patient/')).toBe(true);
    const u = new URL(next);
    const r2 = await call(`${u.pathname.replace(/^\/fhir\/R4\//, '')}${u.search}`);
    expect(r2.status).toBe(200);
    expect((await r2.json()).entry).toHaveLength(1);
  });

  it('serveStore refuses a publicBase that is not an absolute http(s) URL ending in /', async () => {
    dir = mkdtempSync(join(tmpdir(), 'store-pub-'));
    for (const bad of ['example.test', 'https://example.test', 'ftp://example.test/']) {
      await expect(serveStore({ terminology: [], file: join(dir, 'store.db'), port: 0, tokenFile: join(dir, 'token'), publicBase: bad }))
        .rejects.toThrow('publicBase must be an absolute http(s) URL ending in /');
    }
  });
});

describe('JSON only', () => {
  const refused = async (r: Response, status: number) => {
    expect(r.status).toBe(status);
    const o = await r.json();
    expect(o.resourceType).toBe('OperationOutcome');
    expect(o.issue[0].code).toBe('not-supported');
    expect(JSON.stringify(o)).toContain('XML is not supported; use JSON');
  };
  it('XML is refused loudly, JSON clients unchanged', async () => {
    await start();
    await refused(await call('Patient', { headers: { accept: 'application/fhir+xml' } }), 406);
    await refused(await call('Patient?_format=xml'), 406);
    await refused(await call('Patient?_format=application/fhir+xml'), 406);
    await refused(await call(`Patient?_format=${encodeURIComponent('application/fhir+xml;fhirVersion=4.0')}`), 406);
    await refused(await call(`Patient?_format=${encodeURIComponent('text/xml; charset=utf-8')}`), 406);
    await refused(await call('Patient', { method: 'POST', headers: { 'content-type': 'application/fhir+xml' }, body: '<Patient xmlns="http://hl7.org/fhir"/>' }), 415);
    for (const accept of ['*/*', 'application/fhir+json; fhirVersion=4.0', 'application/fhir+xml, application/fhir+json;q=0.9', undefined]) {
      const r = await call('Patient', { headers: accept ? { accept } : {} });
      expect(r.status, String(accept)).toBe(200);
      expect((await r.json()).resourceType).toBe('Bundle');
    }
    expect((await call('Patient?_format=json')).status).toBe(200);
    expect((await call('Patient?_format=json', { headers: { accept: 'application/fhir+xml' } })).status).toBe(200); // _format overrides Accept
  });

  it('Binary keeps any content type, XML included', async () => {
    await start();
    const r = await call('Binary', { method: 'POST', headers: { 'content-type': 'application/xml' }, body: '<doc/>' });
    expect(r.status).toBe(201);
    const id = (await r.json()).id;
    const g = await call(`Binary/${id}`, { headers: { accept: 'application/xml' } });
    expect(g.status).toBe(200);
    expect(await g.text()).toBe('<doc/>');
  });
});
