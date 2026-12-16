import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { readArchive, writeArchive } from '../src/backup/archive.ts';
import { decryptStream, encryptStream } from '../src/backup/format.ts';
import { recordIsEmpty } from '../src/backup/restore.ts';
import { createGateway } from '../src/gateway/server.ts';
import { ownerCookie } from '../src/gateway/passkey.ts';
import { writeJson } from '../src/gateway/store.ts';
import { tempStore, type TempStore } from './temp-store.ts';

const PUBLIC = 'https://ga.example.ts.net';
const PASS = 'correct horse battery';
const stores: TempStore[] = [];
let gwDir: string;
let server: http.Server;
let base: string;
let target: TempStore;
let targetPatient: string;
let restart: ReturnType<typeof vi.fn<() => void>>;
let cookie: string;

const mk = async () => { const s = await tempStore(); stores.push(s); return s; };
const patient = async (s: TempStore) => ((await s.client.createResource({ resourceType: 'Patient', identifier: [{ system: 'urn:ga-server:id:patient', value: 'self' }] })) as { id: string }).id;
async function backupOf(s: TempStore, pass = PASS): Promise<Buffer> {
  const enc = encryptStream(pass, '1.0.0');
  const chunks: Buffer[] = [];
  enc.on('data', (c) => chunks.push(c));
  const done = new Promise((r) => enc.on('end', r));
  await writeArchive(s.dir, enc);
  enc.end();
  await done;
  return Buffer.concat(chunks);
}

beforeEach(async () => {
  gwDir = mkdtempSync(join(tmpdir(), 'ga-gwb-'));
  target = await mk();
  targetPatient = await patient(target);
  restart = vi.fn<() => void>();
  server = createGateway({
    publicUrl: PUBLIC,
    dir: gwDir,
    tools: () => new McpServer({ name: 'fake', version: '0' }),
    share: { dir: join(gwDir, 'share'), load: async () => { throw new Error('unused'); }, log: async () => {}, fetchBinary: async () => { throw new Error('unused'); } },
    completeLogin: async () => ({}),
    verifyPasskey: async () => false,
    backup: { gaDir: target.dir, empty: () => recordIsEmpty(target.client, targetPatient), restart, gaVersion: '1.0.0' },
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; ok(); }));
  writeJson(gwDir, 'passkeys.json', [{ id: 'AAAA', publicKey: 'AAAA', counter: 0 }]);
  cookie = ownerCookie(gwDir).split(';')[0];
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
  rmSync(gwDir, { recursive: true, force: true });
  for (const s of stores.splice(0)) await s.close();
  delete process.env.GA_ONE_CONTAINER;
});

const form = (p1: string, p2: string, h: Record<string, string> = {}) =>
  fetch(`${base}/backup`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC, cookie, ...h }, body: new URLSearchParams({ p1, p2 }) });
const restore = (body: Buffer, pass = PASS, h: Record<string, string> = {}) =>
  fetch(`${base}/restore`, { method: 'POST', headers: { origin: PUBLIC, cookie, 'x-ga-passphrase': encodeURIComponent(pass), ...h }, body: new Uint8Array(body) });
const until = async (f: () => boolean) => { for (let i = 0; i < 40 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };

test('GET /backup: signed out gets sign-in, owner gets the page', async () => {
  const out = await fetch(`${base}/backup`);
  expect(await out.text()).toContain('Sign in with passkey');
  const page = await fetch(`${base}/backup`, { headers: { cookie } });
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('cannot be opened');
  const r = await fetch(`${base}/restore`, { headers: { cookie } });
  expect(r.headers.get('content-security-policy')).toContain("script-src 'nonce-");
});

// GA's pages send Referrer-Policy: no-referrer, so a browser's own POST from them carries Origin: null and Sec-Fetch-Site.
test('a POST from GA\'s own page as a browser sends it is accepted; from another site it is not', async () => {
  const own = { origin: 'null', 'sec-fetch-site': 'same-origin' };
  const mismatch = await form(PASS, 'something else entirely', own);
  expect(mismatch.status).toBe(200);
  expect(await mismatch.text()).toContain('do not match');
  expect((await restore(Buffer.from('x'), PASS, own)).status).not.toBe(403);
  for (const h of <Record<string, string>[]>[{ origin: 'null', 'sec-fetch-site': 'cross-site' }, { origin: 'null', 'sec-fetch-site': 'same-site' }, { origin: 'null' }]) {
    expect((await form(PASS, PASS, h)).status).toBe(403);
    expect((await restore(Buffer.from('x'), PASS, h)).status).toBe(403);
  }
});

test('POST /backup: owner, origin and passphrase checks', async () => {
  expect((await form(PASS, PASS, { cookie: '' })).status).toBe(403);
  expect((await form(PASS, PASS, { origin: 'https://evil.example' })).status).toBe(403);
  const mismatch = await form(PASS, 'something else entirely');
  expect(mismatch.status).toBe(200);
  const html = await mismatch.text();
  expect(html).toContain('do not match');
  expect(html).not.toContain(PASS);
  expect(await (await form('short', 'short')).text()).toContain('at least 12');
  expect(existsSync(join(target.dir, 'backup.json'))).toBe(false);
});

test('owner download decrypts to the store and records backup.json', async () => {
  writeFileSync(join(target.dir, 'notes.txt'), 'hello');
  const r = await form(PASS, PASS);
  expect(r.status).toBe(200);
  expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename="ga-backup-\d{4}-\d{2}-\d{2}\.gabackup"$/);
  expect(r.headers.get('cache-control')).toBe('no-store');
  const bytes = Buffer.from(await r.arrayBuffer());
  const into = mkdtempSync(join(tmpdir(), 'ga-gwb-out-'));
  try {
    await readArchive(Readable.from([bytes]).pipe(decryptStream(PASS)), into);
    expect(readFileSync(join(into, 'notes.txt'), 'utf8')).toBe('hello');
    expect(existsSync(join(into, 'store', 'ga.db'))).toBe(true);
  } finally { rmSync(into, { recursive: true, force: true }); }
  await until(() => existsSync(join(target.dir, 'backup.json')));
  const j = JSON.parse(readFileSync(join(target.dir, 'backup.json'), 'utf8'));
  expect(new Date(j.lastDownload).getTime()).toBeGreaterThan(Date.now() - 60_000);
});

test('a client that goes away records nothing and leaves no snapshot', async () => {
  mkdirSync(join(target.dir, 'store', 'binary'), { recursive: true });
  writeFileSync(join(target.dir, 'store', 'binary', 'big'), Buffer.alloc(40 * 1024 * 1024, 1));
  await new Promise<void>((ok) => {
    const body = new URLSearchParams({ p1: PASS, p2: PASS }).toString();
    const req = http.request(`${base}/backup`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', origin: PUBLIC, cookie, 'content-length': String(body.length) } }, (res) => {
      res.once('data', () => { req.destroy(); ok(); });
    });
    req.on('error', () => {});
    req.end(body);
  });
  const tmp = join(target.dir, 'tmp');
  await until(() => !existsSync(tmp) || !readdirSync(tmp).some((n) => n.startsWith('backup-')));
  expect(existsSync(tmp) ? readdirSync(tmp).filter((n) => n.startsWith('backup-')) : []).toEqual([]);
  expect(existsSync(join(target.dir, 'backup.json'))).toBe(false);
});

test('POST /restore: owner, origin, length and emptiness are checked before the body', async () => {
  expect((await restore(Buffer.from('x'), PASS, { cookie: '' })).status).toBe(403);
  expect((await restore(Buffer.from('x'), PASS, { origin: 'https://evil.example' })).status).toBe(403);
  const noLength = await new Promise<number>((ok) => {
    const req = http.request(`${base}/restore`, { method: 'POST', headers: { origin: PUBLIC, cookie, 'transfer-encoding': 'chunked' } }, (res) => { res.resume(); ok(res.statusCode!); });
    req.on('error', () => {});
    req.write('x');
  });
  expect(noLength).toBe(411);
  // Huge declared length, no body sent: refused for space without reading anything.
  const huge = await new Promise<{ status: number; text: string }>((ok) => {
    const req = http.request(`${base}/restore`, { method: 'POST', headers: { origin: PUBLIC, cookie, 'content-length': '9007199254740991', 'x-ga-passphrase': PASS } }, (res) => {
      let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => ok({ status: res.statusCode!, text: t }));
    });
    req.on('error', () => {});
    req.flushHeaders();
  });
  expect(huge.status).toBe(413);
  expect(huge.text).toContain('not enough free space');
  expect(restart).not.toHaveBeenCalled();
});

test('POST /restore into a record that holds data is 409 with the reason', async () => {
  await target.client.createResource({ resourceType: 'Observation', status: 'final', code: { text: 'x' }, subject: { reference: `Patient/${targetPatient}` } });
  const r = await restore(Buffer.from('x'));
  expect(r.status).toBe(409);
  expect((await r.json()).done).toContain('already holds records');
  expect(restart).not.toHaveBeenCalled();
});

test('a wrong passphrase is 400 and nothing restarts; a good restore stages and restarts after the response', async () => {
  const src = await mk();
  await patient(src);
  const file = await backupOf(src);
  const bad = await restore(file, 'not the passphrase');
  expect(bad.status).toBe(400);
  expect((await bad.json()).done).toBe('wrong passphrase, or the file is damaged');
  expect(restart).not.toHaveBeenCalled();
  expect(existsSync(join(target.dir, 'restore-stage.ready'))).toBe(false);

  const ok = await restore(file);
  expect(ok.status).toBe(200);
  expect((await ok.json()).done).toBe('Restore staged. Restart GA to finish: docker compose restart');
  expect(existsSync(join(target.dir, 'restore-stage.ready'))).toBe(true);
  await until(() => restart.mock.calls.length > 0);
  expect(restart).toHaveBeenCalledTimes(1);
});

test('one-container install says GA restarts now', async () => {
  process.env.GA_ONE_CONTAINER = '1';
  const src = await mk();
  await patient(src);
  const ok = await restore(await backupOf(src));
  expect((await ok.json()).done).toBe('Restored. GA restarts now; sign in again in a minute.');
});

test('without backup deps the four routes are 404', async () => {
  const bare = createGateway({ publicUrl: PUBLIC, dir: gwDir, tools: () => new McpServer({ name: 'f', version: '0' }), share: { dir: join(gwDir, 'share'), load: async () => { throw new Error('x'); }, log: async () => {}, fetchBinary: async () => { throw new Error('x'); } }, completeLogin: async () => ({}) });
  await new Promise<void>((ok) => bare.listen(0, '127.0.0.1', ok));
  const b = `http://127.0.0.1:${(bare.address() as AddressInfo).port}`;
  try {
    for (const p of ['/backup', '/backup/login', '/restore', '/restore/login']) {
      for (const method of ['GET', 'POST']) expect((await fetch(b + p, { method, headers: { cookie } })).status).toBe(404);
    }
  } finally { bare.closeAllConnections(); await new Promise((ok) => bare.close(ok)); }
});

test('a second restore while one is running is refused, and the first still stages', async () => {
  const src = await mk();
  await patient(src);
  const file = await backupOf(src);
  const half = file.length >> 1;
  // The first holds its body open after half the bytes.
  const first = http.request(`${base}/restore`, { method: 'POST', headers: { origin: PUBLIC, cookie, 'x-ga-passphrase': encodeURIComponent(PASS), 'content-length': String(file.length) } });
  const firstDone = new Promise<{ status: number; text: string }>((ok, no) => {
    first.on('response', (res) => { let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => ok({ status: res.statusCode!, text: t })); });
    first.on('error', no);
  });
  first.write(file.subarray(0, half));
  await new Promise((r) => setTimeout(r, 300));
  const second = await restore(file);
  expect(second.status).toBe(409);
  expect((await second.json()).done).toBe('a restore is already running');
  first.end(file.subarray(half));
  expect((await firstDone).status).toBe(200);
  expect(existsSync(join(target.dir, 'restore-stage.ready'))).toBe(true);
  // The flag is released: a later restore is not refused for running (it is refused for the staged... only by emptiness, still empty).
  expect((await restore(file)).status).toBe(200);
});

test('a backup.json that cannot be written does not crash the gateway', async () => {
  mkdirSync(join(target.dir, 'backup.json')); // rename onto a directory fails
  const r = await form(PASS, PASS);
  expect((await r.arrayBuffer()).byteLength).toBeGreaterThan(0);
  await new Promise((ok) => setTimeout(ok, 200));
  expect((await fetch(`${base}/backup`, { headers: { cookie } })).status).toBe(200);
});

test('writeArchive failing mid-stream truncates the download and records nothing', async () => {
  const bad = join(target.dir, 'unreadable.txt');
  writeFileSync(bad, 'x');
  chmodSync(bad, 0o000);
  try {
    const r = await form(PASS, PASS);
    await expect(r.arrayBuffer()).rejects.toThrow();
  } finally { chmodSync(bad, 0o600); }
  await new Promise((ok) => setTimeout(ok, 200));
  expect(existsSync(join(target.dir, 'backup.json'))).toBe(false);
  expect(existsSync(join(target.dir, 'tmp')) ? readdirSync(join(target.dir, 'tmp')).filter((n) => n.startsWith('backup-')) : []).toEqual([]);
});
