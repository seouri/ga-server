import { randomBytes } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, lstat, readdir, rm } from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Readable, Writable } from 'node:stream';
import { once } from 'node:events';
import { BackupError } from './format.ts';

// Relative to .ga. notify is one computer's iMessage bridge; backup.json is this GA's last-download date.
export const EXCLUDED = ['gateway', 'tmp', 'notify', 'restore-stage', 'restore-old', 'store/token', 'store/ga.db', 'store/ga.db-wal', 'store/ga.db-shm', 'backup.json'];

const isExcluded = (rel: string) => EXCLUDED.some((e) => rel === e || rel.startsWith(e + '/'));
const damaged = () => new BackupError('the file is damaged');
const incomplete = () => new BackupError('the file is incomplete');

// Every file under dir (not symlinks), sorted, as paths relative to base with forward slashes.
async function walk(base: string, rel: string, skip: (r: string) => boolean): Promise<string[]> {
  const found: string[] = [];
  let names: string[];
  try { names = (await readdir(join(base, rel))).sort(); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return found; throw e; }
  for (const n of names) {
    const r = rel ? `${rel}/${n}` : n;
    if (skip(r)) continue;
    const st = await lstat(join(base, r));
    if (st.isDirectory()) found.push(...(await walk(base, r, skip)));
    else if (st.isFile()) found.push(r);
  }
  return found;
}

async function write(out: Writable, b: Buffer) {
  if (out.errored || out.destroyed) throw new Error('out failed');
  if (!out.write(b)) await Promise.race([once(out, 'drain'), once(out, 'error').then(() => { throw new Error('out failed'); })]);
}

async function writeEntry(out: Writable, rel: string, path: string) {
  const size = (await lstat(path)).size;
  const p = Buffer.from(rel, 'utf8');
  const head = Buffer.alloc(4 + p.length + 8);
  head.writeUInt32BE(p.length);
  p.copy(head, 4);
  head.writeBigUInt64BE(BigInt(size), 4 + p.length);
  await write(out, head);
  let sent = 0;
  for await (const chunk of createReadStream(path) as AsyncIterable<Buffer>) {
    sent += chunk.length;
    if (sent > size) break;
    await write(out, chunk);
  }
  if (sent !== size) throw new BackupError(`${rel} changed while it was being copied`);
}

export async function writeArchive(gaDir: string, out: Writable): Promise<void> {
  const snapshot = join(gaDir, 'tmp', `backup-${randomBytes(8).toString('hex')}.db`);
  // A failing out would otherwise be an unhandled 'error' between writes.
  out.on('error', () => {});
  try {
    await mkdir(join(gaDir, 'tmp'), { recursive: true });
    // As scripts/backup.sh: a second connection to the live WAL database; VACUUM INTO is one read transaction.
    const db = new DatabaseSync(join(gaDir, 'store', 'ga.db'));
    try {
      db.exec('pragma busy_timeout=5000');
      db.prepare('VACUUM INTO ?').run(snapshot);
    } finally { db.close(); }
    await writeEntry(out, 'store/ga.db', snapshot);
    // After the snapshot: a binary file is in place before its row is written, so every row in the copy has its file.
    const binary = await walk(gaDir, 'store/binary', () => false);
    for (const r of binary) await writeEntry(out, r, join(gaDir, r));
    for (const r of await walk(gaDir, '', (x) => isExcluded(x) || x === 'store/binary')) await writeEntry(out, r, join(gaDir, r));
    await write(out, Buffer.alloc(4));
  } finally {
    await rm(snapshot, { force: true });
  }
}

async function* reader(input: Readable) {
  for await (const c of input) yield Buffer.from(c);
}

export async function readArchive(input: Readable, into: string): Promise<{ files: number }> {
  const it = reader(input);
  let buf = Buffer.alloc(0);
  const take = async (n: number): Promise<Buffer> => {
    while (buf.length < n) {
      const { value, done } = await it.next();
      if (done) throw incomplete();
      buf = Buffer.concat([buf, value]);
    }
    const r = buf.subarray(0, n);
    buf = buf.subarray(n);
    return r;
  };
  const root = resolve(into);
  let files = 0;
  for (;;) {
    const len = (await take(4)).readUInt32BE();
    if (len === 0) return { files };
    const rel = (await take(len)).toString('utf8');
    const parts = rel.split('/');
    if (rel.startsWith('/') || rel.includes('\\') || rel.includes('\0') || parts.some((p) => p === '' || p === '..' || p === '.') || (rel !== 'store/ga.db' && isExcluded(rel))) throw damaged(); // the snapshot is the one excluded path an archive carries
    let left = (await take(8)).readBigUInt64BE();
    const dest = resolve(root, rel);
    if (!dest.startsWith(root + sep)) throw damaged();
    await mkdir(dirname(dest), { recursive: true });
    const file = createWriteStream(dest);
    try {
      while (left > 0n) {
        const chunk = await take(Number(left < 65536n ? left : 65536n)); // chunks stay small: no whole file in memory
        left -= BigInt(chunk.length);
        await write(file, Buffer.from(chunk));
      }
      file.end();
      await once(file, 'close');
    } catch (e) { file.destroy(); throw e; }
    files++;
  }
}
