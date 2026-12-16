import { mkdirSync, mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough, Readable, Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readArchive, writeArchive } from '../src/backup/archive.ts';
import { BackupError } from '../src/backup/format.ts';
import { tempStore, type TempStore } from './temp-store.ts';

const collect = async (gaDir: string) => {
  const out = new PassThrough();
  const chunks: Buffer[] = [];
  out.on('data', (c) => chunks.push(c));
  await writeArchive(gaDir, out);
  out.end();
  return Buffer.concat(chunks);
};
const entry = (path: string, body = 'x') => {
  const p = Buffer.from(path);
  const h = Buffer.alloc(4); h.writeUInt32BE(p.length);
  const s = Buffer.alloc(8); s.writeBigUInt64BE(BigInt(body.length));
  return Buffer.concat([h, p, s, Buffer.from(body)]);
};
const tmp = () => mkdtempSync(join(tmpdir(), 'ga-archive-'));
const binaryRows = (dir: string) => {
  const db = new DatabaseSync(join(dir, 'store', 'ga.db'), { readOnly: true });
  try { return (db.prepare("select id from binaries").all() as { id: string }[]).map((r) => r.id); } catch { return []; } finally { db.close(); }
};
const files = (d: string): string[] => readdirSync(d, { withFileTypes: true, recursive: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name).slice(d.length + 1));

describe('backup archive', () => {
  let s: TempStore;
  beforeAll(async () => {
    s = await tempStore();
    await s.client.createResource({ resourceType: 'Patient', name: [{ family: 'Test' }] });
    await s.client.createBinary({ data: 'hello', contentType: 'text/plain' });
    for (const [p, c] of [['config.json', '{}'], ['smart/x.json', '{}'], ['gateway/passkeys.json', 'secret'], ['notify/a', 'a'], ['tmp/junk', 'j']]) {
      mkdirSync(join(s.dir, p, '..'), { recursive: true });
      writeFileSync(join(s.dir, p), c);
    }
  });
  afterAll(() => s.close());

  it('round trips the record and leaves out the excluded files', async () => {
    const into = tmp();
    await readArchive(Readable.from([await collect(s.dir)]), into);
    const got = files(into);
    expect(got).toContain('config.json');
    expect(got).toContain('smart/x.json');
    expect(got.some((f) => f.startsWith('store/binary/'))).toBe(true);
    for (const bad of ['gateway', 'notify', 'tmp', 'store/token']) expect(got.some((f) => f === bad || f.startsWith(bad + '/'))).toBe(false);
    const db = new DatabaseSync(join(into, 'store', 'ga.db'), { readOnly: true });
    expect(db.prepare("select count(*) n from resources where type='Patient'").get()).toEqual({ n: 1 });
    db.close();
    rmSync(into, { recursive: true });
  });

  it('leaves no snapshot behind, also when out fails midway', async () => {
    let n = 0;
    const failing = new Writable({ write(c, _e, cb) { n += c.length; cb(n > 1024 ? new Error('boom') : null); } });
    await expect(writeArchive(s.dir, failing)).rejects.toThrow();
    expect(readdirSync(join(s.dir, 'tmp')).filter((f) => f.startsWith('backup-'))).toEqual([]);
  });

  it('every Binary row in the archived database has its file, with a Binary written meanwhile', async () => {
    const run = collect(s.dir);
    await s.client.createBinary({ data: 'during', contentType: 'text/plain' });
    const into = tmp();
    await readArchive(Readable.from([await run]), into);
    const rows = binaryRows(into);
    expect(rows.length).toBeGreaterThan(0);
    const got = files(into).join('\n');
    for (const id of rows) expect(got).toContain(id);
    rmSync(into, { recursive: true });
  });

  it.each(['../evil', '/etc/x', 'gateway/passkeys.json', 'a/../b', 'a//b', 'a\\b', 'store/token'])('refuses %s', async (p) => {
    const into = tmp();
    await expect(readArchive(Readable.from([Buffer.concat([entry(p), Buffer.alloc(4)])]), into)).rejects.toEqual(new BackupError('the file is damaged'));
    expect(existsSync(join(into, 'evil'))).toBe(false);
  });

  it('refuses a stream cut before the end', async () => {
    await expect(readArchive(Readable.from([entry('a')]), tmp())).rejects.toEqual(new BackupError('the file is incomplete'));
  });
});
