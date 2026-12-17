import { spawnSync } from 'node:child_process';
import { type PathLike, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statfsSync, statSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { readArchive, writeArchive } from '../src/backup/archive.ts';
import { decryptStream, encryptStream } from '../src/backup/format.ts';
import { applyStagedRestore, recordIsEmpty, restoreCommand, roomFor, stageRestore } from '../src/backup/restore.ts';
import { tempStore, type TempStore } from './temp-store.ts';

const PASS = 'correct horse battery';
const open: TempStore[] = [];
afterEach(async () => { for (const s of open.splice(0)) await s.close(); });
const mk = async (dir?: string) => { const s = await tempStore(dir); open.push(s); return s; };
const self = async (s: TempStore) => ((await s.client.createResource({ resourceType: 'Patient', identifier: [{ system: 'urn:ga-server:id:patient', value: 'self' }] })) as { id: string }).id;
const obs = (s: TempStore, patient: string) => s.client.createResource({ resourceType: 'Observation', status: 'final', code: { text: 'x' }, subject: { reference: `Patient/${patient}` } });
const put = (dir: string, rel: string, body: string) => { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), body); };
const backup = async (dir: string) => {
  const enc = encryptStream(PASS, '1.0.0');
  const chunks: Buffer[] = [];
  enc.on('data', (c) => chunks.push(c));
  const done = new Promise((r) => enc.on('end', r));
  await writeArchive(dir, enc);
  enc.end();
  await done;
  return Buffer.concat(chunks);
};

describe('recordIsEmpty', () => {
  it('names what makes a GA not empty', async () => {
    const s = await mk();
    const p = await self(s);
    await s.client.createResource({ resourceType: 'AuditEvent', type: { code: 'x' }, recorded: '2026-01-01T00:00:00Z', agent: [{ requestor: true }], source: { observer: { display: 'ga' } } });
    expect(await recordIsEmpty(s.client, p)).toEqual({ empty: true });
    await obs(s, p);
    expect(await recordIsEmpty(s.client, p)).toEqual({ empty: false, reason: 'this GA already holds records (Observation): restore only into a new, empty GA' });
  });
  it('refuses a Basic and an Endpoint', async () => {
    const s = await mk();
    const p = await self(s);
    await s.client.createResource({ resourceType: 'Basic', code: { text: 'reminder' } });
    expect(await recordIsEmpty(s.client, p)).toMatchObject({ empty: false, reason: expect.stringContaining('(Basic)') });
    const t = await mk();
    const q = await self(t);
    await t.client.createResource({ resourceType: 'Endpoint', status: 'active', connectionType: { code: 'x' }, payloadType: [{ text: 'x' }], address: 'http://x' });
    expect(await recordIsEmpty(t.client, q)).toEqual({ empty: false, reason: 'this GA has a hospital connected: restore only into a new, empty GA' });
  });
});

describe('restore', () => {
  const setup = async () => {
    const a = await mk();
    const pa = await self(a);
    await obs(a, pa);
    put(a.dir, 'smart/s.json', 'A-smart');
    put(a.dir, 'config.json', JSON.stringify({ patientId: pa, store: 'sqlite', storeUrl: 'http://a/' }));
    const file = await backup(a.dir);
    const b = await mk();
    const pb = await self(b);
    put(b.dir, 'gateway/passkeys.json', 'B-keys');
    put(b.dir, 'config.json', JSON.stringify({ patientId: pb, store: 'sqlite', storeUrl: 'http://b/' }));
    const token = readFileSync(join(b.dir, 'store', 'token'), 'utf8');
    return { pa, file, b, token };
  };
  const check = async (dir: string, pa: string, token: string) => {
    expect(readFileSync(join(dir, 'smart/s.json'), 'utf8')).toBe('A-smart');
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'))).toEqual({ patientId: pa, store: 'sqlite', storeUrl: 'http://b/' });
    expect(readFileSync(join(dir, 'gateway/passkeys.json'), 'utf8')).toBe('B-keys');
    expect(readFileSync(join(dir, 'store/token'), 'utf8')).toBe(token);
    expect(existsSync(join(dir, 'restore-stage')) || existsSync(join(dir, 'restore-old'))).toBe(false);
    const again = await mk(dir);
    expect((await again.client.search('Observation', { _summary: 'count' })).total).toBe(1);
    expect(await again.client.readResource('Patient', pa)).toBeTruthy();
  };

  it('stages, applies and keeps the new GA\'s own files', async () => {
    const { pa, file, b, token } = await setup();
    expect(await stageRestore(b.dir, Readable.from([file]), PASS)).toEqual({ gaVersion: '1.0.0' });
    await b.stop(); open.pop();
    expect(applyStagedRestore(b.dir)).toBe('applied');
    expect(applyStagedRestore(b.dir)).toBe('none');
    await check(b.dir, pa, token);
  });

  it('finishes after a crash in the middle of applying', async () => {
    const { pa, file, b, token } = await setup();
    await stageRestore(b.dir, Readable.from([file]), PASS);
    await b.stop(); open.pop();
    let n = 0;
    const rename = (from: PathLike, to: PathLike) => { if (++n === 2) throw new Error('crash'); renameSync(from, to); };
    expect(() => applyStagedRestore(b.dir, { rename })).toThrow('crash');
    expect(statSync(join(b.dir, 'restore-old')).mode & 0o777).toBe(0o700); // the set-aside record stays private while it waits
    expect(applyStagedRestore(b.dir)).toBe('applied');
    await check(b.dir, pa, token);
  });

  it('a wrong passphrase leaves no stage and touches nothing', async () => {
    const { file, b } = await setup();
    await expect(stageRestore(b.dir, Readable.from([file]), 'not the passphrase')).rejects.toThrow();
    expect(existsSync(join(b.dir, 'restore-stage'))).toBe(false);
    expect(applyStagedRestore(b.dir)).toBe('none');
  });

  it('a cut file leaves no stage', async () => {
    const { file, b } = await setup();
    await expect(stageRestore(b.dir, Readable.from([file.subarray(0, file.length - 30)]), PASS)).rejects.toThrow();
    expect(existsSync(join(b.dir, 'restore-stage'))).toBe(false);
  });

  it('does not hang when the archive fails partway through a chunked stream', async () => {
    const { b } = await setup();
    const entry = (path: string, body: Buffer) => {
      const p = Buffer.from(path); const h = Buffer.alloc(4); h.writeUInt32BE(p.length);
      const n = Buffer.alloc(8); n.writeBigUInt64BE(BigInt(body.length));
      return Buffer.concat([h, p, n, body]);
    };
    const enc = encryptStream(PASS, '1.0.0');
    const parts: Buffer[] = [];
    enc.on('data', (c) => parts.push(c));
    enc.end(Buffer.concat([entry('../x', Buffer.alloc(20 * 1024 * 1024)), Buffer.alloc(4)]));
    await new Promise((r) => enc.on('end', r));
    const file = Buffer.concat(parts);
    const chunks = []; for (let i = 0; i < file.length; i += 65536) chunks.push(file.subarray(i, i + 65536));
    await expect(stageRestore(b.dir, Readable.from(chunks), PASS)).rejects.toThrow();
    expect(existsSync(join(b.dir, 'restore-stage'))).toBe(false);
  }, 15000);

  it('reports applied when a crash left only the set-aside copy', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ga-restore-'));
    put(dir, 'restore-old/config.json', '{}');
    expect(applyStagedRestore(dir)).toBe('applied');
    expect(existsSync(join(dir, 'restore-old'))).toBe(false);
    rmSync(dir, { recursive: true });
  });

  it('discards a stage without READY', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ga-restore-'));
    put(dir, 'config.json', '{"patientId":"b"}');
    put(dir, 'restore-stage/config.json', '{"patientId":"a"}');
    expect(applyStagedRestore(dir)).toBe('discarded');
    expect(existsSync(join(dir, 'restore-stage'))).toBe(false);
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).toBe('{"patientId":"b"}');
    rmSync(dir, { recursive: true });
  });
});

describe('backup while a restore is staged', () => {
  it('leaves the marker out and refuses it as an entry', async () => {
    const a = await mk();
    await self(a);
    put(a.dir, 'restore-stage.ready', '');
    put(a.dir, 'restore-stage.ready.tmp', '');
    put(a.dir, 'smart/s.json', 'x');
    const out = mkdtempSync(join(tmpdir(), 'ga-restore-'));
    const dec = decryptStream(PASS);
    dec.end(await backup(a.dir));
    await readArchive(dec, out);
    expect(existsSync(join(out, 'smart/s.json'))).toBe(true);
    expect(existsSync(join(out, 'restore-stage.ready'))).toBe(false);
    expect(existsSync(join(out, 'restore-stage.ready.tmp'))).toBe(false);
    rmSync(out, { recursive: true });
  });
});

describe('ga restore', () => {
  it('roomFor needs twice the size', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ga-restore-'));
    expect(roomFor(dir, 1)).toBe(true);
    expect(roomFor(dir, Number.MAX_SAFE_INTEGER)).toBe(false);
    rmSync(dir, { recursive: true });
  });

  it('refuses a file too big for the disk before reading it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ga-restore-'));
    writeFileSync(join(dir, 'config.json'), '{"patientId":"p"}');
    const file = join(dir, 'huge.ga');
    writeFileSync(file, '');
    // Sparse, as big as the free space (restore wants twice the backup free): a fixed 2^52 passes Linux's 16 TiB file limit (EFBIG).
    const { bavail, bsize } = statfsSync(dir);
    truncateSync(file, bavail * bsize);
    const r = spawnSync('node', ['src/cli.ts', 'restore', file], { env: { ...process.env, GA_CONFIG: join(dir, 'config.json') }, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain("not enough free space on GA's disk for this backup");
    rmSync(dir, { recursive: true });
  });

  it('refuses a non-empty GA and stages nothing', async () => {
    const s = await mk();
    const p = await self(s);
    await obs(s, p);
    const file = join(s.dir, 'x.ga');
    writeFileSync(file, 'not read');
    const out: string[] = [];
    await expect(restoreCommand(file, s.dir, { GA_BACKUP_PASSPHRASE: PASS }, async () => ({ client: s.client, patientId: p }), (m) => out.push(m))).rejects.toThrow('this GA already holds records (Observation)');
    expect(existsSync(join(s.dir, 'restore-stage'))).toBe(false);
  });

  it('refuses a Medplum install', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ga-restore-'));
    writeFileSync(join(dir, 'config.json'), '{"patientId":"p"}');
    const file = join(dir, 'a.ga');
    writeFileSync(file, 'x');
    const { GA_STORE: _, ...env } = process.env;
    const r = spawnSync('node', ['src/cli.ts', 'restore', file], { env: { ...env, GA_CONFIG: join(dir, 'config.json') }, encoding: 'utf8' });
    expect(r.status).not.toBe(0);
    expect(r.stderr + r.stdout).toContain("ga restore works only with GA's own store (SQLite): run ga migrate-store first");
    rmSync(dir, { recursive: true });
  });

  it('stages and says how to finish', async () => {
    const a = await mk();
    const pa = await self(a);
    const file = join(a.dir, 'a.ga');
    writeFileSync(file, await backup(a.dir));
    const b = await mk();
    const pb = await self(b);
    const out: string[] = [];
    await restoreCommand(file, b.dir, { GA_BACKUP_PASSPHRASE: PASS }, async () => ({ client: b.client, patientId: pb }), (m) => out.push(m));
    expect(out.join('\n')).toContain('Restore staged. Restart GA to finish: docker compose restart');
    expect(existsSync(join(b.dir, 'restore-stage.ready'))).toBe(true);
    expect(out.join('\n')).not.toContain(PASS);
    void pa;
  });
});
