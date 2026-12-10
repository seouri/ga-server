// setup.sh's store choice (scripts/store-profile.sh): a new install is on GA's own store, GA_STORE=medplum picks Medplum only
// for a new install, and an existing install never moves (re-running setup on a switched install must not point it at Medplum).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'store-profile.sh');
const profile = (config: string | undefined, gaStore: string, env?: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-profile-'));
  try {
    if (config !== undefined) { mkdirSync(join(dir, '.ga')); writeFileSync(join(dir, '.ga', 'config.json'), config); }
    if (env !== undefined) writeFileSync(join(dir, '.env'), env);
    const r = spawnSync('sh', ['-c', `. "${SCRIPT}"; echo "$profile"`], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH, GA_STORE: gaStore } });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim();
  } finally { rmSync(dir, { recursive: true, force: true }); }
};
const MEDPLUM = '{"baseUrl":"http://localhost:8103/","patientId":"p"}', SWITCHED = '{\n  "patientId": "p",\n  "store": "sqlite"\n}';

test.each([
  ['a new install', undefined, '', 'sqlite'],
  ['a new install with GA_STORE=medplum', undefined, 'medplum', 'medplum'],
  ['a Medplum install', MEDPLUM, '', 'medplum'],
  ['a Medplum install with GA_STORE=sqlite', MEDPLUM, 'sqlite', 'medplum'],
  ['a switched install', SWITCHED, '', 'sqlite'],
  ['a switched install with GA_STORE=medplum', SWITCHED, 'medplum', 'sqlite'],
  // A setup that stopped before ga setup wrote the config: .env already names the store (setup.sh writes it first).
  ['an unfinished Medplum setup re-run without GA_STORE', undefined, '', 'medplum', 'TZ=UTC\nCOMPOSE_PROFILES=medplum\n'],
  ['an unfinished store setup re-run with GA_STORE=medplum', undefined, 'medplum', 'sqlite', 'COMPOSE_PROFILES=sqlite\n'],
  ['a new install whose .env has no profile line', undefined, '', 'sqlite', 'TZ=UTC\n'],
])('%s', (_, config, gaStore, want, env?: string) => {
  expect(profile(config, gaStore, env)).toBe(want);
});

// setup.sh reads this install's ports from .env with envval: quotes and a trailing comment are Docker's, not the value.
test.each([['GA_STORE_PORT=8220'], ['GA_STORE_PORT="8220"'], ["GA_STORE_PORT='8220'"], ['GA_STORE_PORT=8220 # second person'], ['GA_STORE_PORT="8220" # x']])('envval reads %s', (line) => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-envval-'));
  try {
    writeFileSync(join(dir, '.env'), `TZ=UTC\nGA_STORE_PORT=1\n${line}\n`);
    const r = spawnSync('sh', ['-c', `. "${SCRIPT}"; echo "[$(envval GA_STORE_PORT)][$(envval GA_FHIR_PORT)]"`], { cwd: dir, encoding: 'utf8', env: { PATH: process.env.PATH } });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe('[8220][]');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
