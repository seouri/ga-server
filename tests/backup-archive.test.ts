import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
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

  it('skips lost+found (an unreadable ext4 directory) and the disk probe file', async () => {
    const d = s.dir;
    writeFileSync(join(d, '.writable'), '');
    mkdirSync(join(d, 'lost+found'));
    chmodSync(join(d, 'lost+found'), 0o000);
    try {
      const into = tmp();
      await readArchive(Readable.from([await collect(d)]), into);
      expect(files(into).filter((f) => f.startsWith('lost+found') || f === '.writable')).toEqual([]);
      expect(files(into)).toContain('config.json');
    } finally { chmodSync(join(d, 'lost+found'), 0o700); rmSync(join(d, 'lost+found'), { recursive: true }); }
  });

  it('restores every file and folder private to its owner, as the store and GA write them', async () => {
    const into = join(tmp(), 'ga');
    await readArchive(Readable.from([await collect(s.dir)]), into);
    const mode = (p: string) => statSync(join(into, p)).mode & 0o777;
    for (const f of ['store/ga.db', 'smart/x.json', 'config.json']) expect(mode(f)).toBe(0o600);
    for (const d of ['store', 'smart', 'store/binary']) expect(mode(d)).toBe(0o700);
  });

  it('snapshots into a private file, also in a tmp folder others can read', async () => {
    rmSync(join(s.dir, 'tmp'), { recursive: true, force: true });
    mkdirSync(join(s.dir, 'tmp'), { mode: 0o755 });
    const modes: number[] = [];
    const out = new Writable({ write(_c, _e, cb) {
      if (!modes.length) for (const f of readdirSync(join(s.dir, 'tmp'))) modes.push(statSync(join(s.dir, 'tmp', f)).mode & 0o777);
      cb();
    } });
    await writeArchive(s.dir, out);
    expect(modes).toEqual([0o600]);
  });

  it('leaves out lock files: a restored GA must not inherit a running import or sync', async () => {
    writeFileSync(join(s.dir, 'import.lock'), '{}');
    writeFileSync(join(s.dir, 'smart', 'src.sync.lock'), '{}');
    try {
      const into = tmp();
      await readArchive(Readable.from([await collect(s.dir)]), into);
      expect(files(into).filter((f) => f.endsWith('.lock'))).toEqual([]);
    } finally { rmSync(join(s.dir, 'import.lock')); rmSync(join(s.dir, 'smart', 'src.sync.lock')); }
  });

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

  it('skips .tmp files', async () => {
    writeFileSync(join(s.dir, 'store', 'binary', '.half.tmp'), 'partial');
    writeFileSync(join(s.dir, 'smart', 'x.json.1.ab.tmp'), 'partial');
    const into = tmp();
    await readArchive(Readable.from([await collect(s.dir)]), into);
    expect(files(into).filter((f) => f.endsWith('.tmp'))).toEqual([]);
    expect(files(into)).toContain('smart/x.json');
  });

  it('skips a file deleted after the listing', async () => {
    const t = await tempStore();
    try {
      for (const d of ['one', 'two', 'three']) await t.client.createBinary({ data: d, contentType: 'text/plain' });
      let dropped = false;
      const out = new Writable({ write(c, _e, cb) {
        if (!dropped && c.includes('store/binary/')) { // first binary entry: the rest are already listed
          dropped = true;
          const all = readdirSync(join(t.dir, 'store', 'binary'), { recursive: true, withFileTypes: true }).filter((e) => e.isFile());
          for (const e of all.slice(1)) rmSync(join(e.parentPath, e.name));
        }
        cb();
      } });
      await writeArchive(t.dir, out);
      expect(dropped).toBe(true);
    } finally { await t.close(); }
  });

  it('leaves no listeners behind after many backpressure waits', async () => {
    const slow = new Writable({ highWaterMark: 1, write(_c, _e, cb) { setImmediate(cb); } });
    await writeArchive(s.dir, slow.on('error', () => {}).setMaxListeners(5)).catch(() => {});
    expect(slow.listenerCount('error')).toBeLessThanOrEqual(2);
    expect(slow.listenerCount('drain')).toBe(0);
  });

  it('refuses a path over 4096 bytes', async () => {
    await expect(readArchive(Readable.from([entry('a'.repeat(4097))]), tmp())).rejects.toEqual(new BackupError('the file is damaged'));
  });
});
