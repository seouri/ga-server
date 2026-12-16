import { createInterface } from 'node:readline';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream';
import type { MedplumClient } from '@medplum/core';
import { GA_STORE_TYPES } from '../store-types.ts';
import { GaError } from '../config.ts';
import { BackupError, decryptStream } from './format.ts';
import { readArchive } from './archive.ts';

// GaConfig keys that describe this install's store or server; the others (patientId, terminologyLookup) come from the backup.
export const INSTALL_KEYS = ['store', 'storeUrl', 'baseUrl', 'clientId', 'clientSecret', 'projectId', 'adminPassword'];
// GA's own bookkeeping, written by a fresh signed-in GA.
const BOOKKEEPING = ['Patient', 'AuditEvent', 'ConceptMap', 'Endpoint'];
const ONLY_EMPTY = 'restore only into a new, empty GA';

export async function recordIsEmpty(client: MedplumClient, patientId: string): Promise<{ empty: true } | { empty: false; reason: string }> {
  const total = async (type: string) => (await client.search(type as never, { _summary: 'count' }, { cache: 'no-cache' })).total ?? 0;
  if (await total('Endpoint')) return { empty: false, reason: `this GA has a hospital connected: ${ONLY_EMPTY}` };
  for (const type of GA_STORE_TYPES) {
    if (!BOOKKEEPING.includes(type) && type !== 'Binary' && /* not searchable; stored files show up through their DocumentReference, which is counted */ await total(type)) return { empty: false, reason: `this GA already holds records (${type}): ${ONLY_EMPTY}` };
  }
  const patients = await client.search('Patient', { _count: '2' }, { cache: 'no-cache' });
  if (patients.entry?.length !== 1 || patients.entry[0].resource?.id !== patientId) return { empty: false, reason: `this GA already holds records (Patient): ${ONLY_EMPTY}` };
  return { empty: true };
}

export const roomFor = (gaDir: string, bytes: number): boolean => {
  const s = statfsSync(gaDir);
  return s.bavail * s.bsize >= 2 * bytes;
};

const stageDir = (gaDir: string) => join(gaDir, 'restore-stage');
// Outside the stage: an archive entry cannot name it, so a stage cut mid-stream never looks complete.
const readyFile = (gaDir: string) => join(gaDir, 'restore-stage.ready');

export async function stageRestore(gaDir: string, input: Readable, passphrase: string): Promise<{ gaVersion: string }> {
  const stage = stageDir(gaDir);
  rmSync(readyFile(gaDir), { force: true });
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  try {
    const dec = decryptStream(passphrase);
    let gaVersion = '';
    dec.once('header', (h: { gaVersion: string }) => { gaVersion = h.gaVersion; });
    const done = new Promise<void>((res, rej) => pipeline(input, dec, (e) => (e ? rej(e) : res())));
    done.catch(() => {}); // surfaced below, once
    try { await readArchive(dec, stage); } catch (e) {
      // readArchive leaves its iterator open: without this the pipeline backs up and done never settles.
      dec.destroy(); input.destroy();
      throw await done.then(() => e, (d) => d === e || d?.code === 'ERR_STREAM_PREMATURE_CLOSE' ? e : d);
    }
    // The cipher releases each chunk before a later one may fail: READY only after the whole stream verified.
    dec.resume();
    await done;
    writeFileSync(`${readyFile(gaDir)}.tmp`, '');
    renameSync(`${readyFile(gaDir)}.tmp`, readyFile(gaDir));
    return { gaVersion };
  } catch (e) {
    rmSync(stage, { recursive: true, force: true });
    rmSync(readyFile(gaDir), { force: true });
    throw e;
  }
}

// Called by the store process before it opens ga.db. Every step is a rename or repeatable, so a crash is finished by the next call.
export function applyStagedRestore(gaDir: string, deps: { rename: typeof renameSync } = { rename: renameSync }): 'none' | 'applied' | 'discarded' {
  const stage = stageDir(gaDir);
  const old = join(gaDir, 'restore-old');
  const ready = readyFile(gaDir);
  // The set-aside copy goes last: with no READY, one still there means the apply had finished and was only cleaning up.
  const finished = existsSync(old);
  if (!existsSync(stage) || !existsSync(ready)) {
    if (!existsSync(stage) && !finished) { rmSync(ready, { force: true }); return 'none'; }
    rmSync(ready, { force: true });
    rmSync(stage, { recursive: true, force: true });
    rmSync(old, { recursive: true, force: true });
    return finished ? 'applied' : 'discarded';
  }
  const move = (from: string, to: string) => { mkdirSync(dirname(to), { recursive: true }); deps.rename(from, to); };
  for (const f of ['store/ga.db-wal', 'store/ga.db-shm']) if (existsSync(join(gaDir, f))) move(join(gaDir, f), join(old, f));
  const units = readdirSync(stage).filter((n) => !n.startsWith('restore-stage.ready')).flatMap((n) =>
    n === 'store' ? ['store/ga.db', 'store/binary'].filter((u) => existsSync(join(stage, u))) : [n]);
  for (const u of units) {
    if (!existsSync(join(stage, u))) continue; // moved in before a crash
    if (existsSync(join(gaDir, u)) && !existsSync(join(old, u))) move(join(gaDir, u), join(old, u));
    move(join(stage, u), join(gaDir, u));
  }
  const cur = join(gaDir, 'config.json');
  if (existsSync(join(old, 'config.json')) && existsSync(cur)) {
    const mine = JSON.parse(readFileSync(join(old, 'config.json'), 'utf8'));
    const merged = JSON.parse(readFileSync(cur, 'utf8'));
    for (const k of INSTALL_KEYS) if (k in mine) merged[k] = mine[k];
    writeFileSync(`${cur}.tmp`, JSON.stringify(merged, null, 2), { mode: 0o600 });
    renameSync(`${cur}.tmp`, cur);
  }
  rmSync(ready);
  rmSync(stage, { recursive: true, force: true });
  rmSync(old, { recursive: true, force: true });
  return 'applied';
}

async function prompt(): Promise<string> {
  process.stderr.write('Backup passphrase: ');
  const muted = new Writable({ write: (_c, _e, cb) => cb() });
  const rl = createInterface({ input: process.stdin, output: muted, terminal: true });
  try { return await new Promise<string>((res) => rl.question('', res)); } finally { rl.close(); process.stderr.write('\n'); }
}

export async function restoreCommand(
  file: string, gaDir: string, env: Record<string, string | undefined>,
  connect: () => Promise<{ client: MedplumClient; patientId: string }>, log: (m: string) => void,
): Promise<void> {
  const { createReadStream } = await import('node:fs');
  if (!roomFor(gaDir, statSync(file).size)) throw new GaError("not enough free space on GA's disk for this backup");
  const { client, patientId } = await connect();
  const r = await recordIsEmpty(client, patientId);
  if (!r.empty) throw new GaError(r.reason);
  const passphrase = env.GA_BACKUP_PASSPHRASE || (process.stdin.isTTY ? await prompt() : '');
  if (!passphrase) throw new GaError('set GA_BACKUP_PASSPHRASE or run in a terminal');
  await stageRestore(gaDir, createReadStream(file), passphrase);
  log(env.GA_ONE_CONTAINER === '1' ? 'Restore staged. Restart this service to finish.' : 'Restore staged. Restart GA to finish: docker compose restart');
  log('Share links and hospital sign-ins made for the old address may need renewing (ga shares, ga status).');
}
