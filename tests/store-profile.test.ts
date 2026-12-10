// setup.sh's store choice (scripts/store-profile.sh): a new install is on GA's own store, GA_STORE=medplum picks Medplum only
// for a new install, and an existing install never moves (re-running setup on a switched install must not point it at Medplum).
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'store-profile.sh');
const profile = (config: string | undefined, gaStore: string) => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-profile-'));
  try {
    if (config !== undefined) { mkdirSync(join(dir, '.ga')); writeFileSync(join(dir, '.ga', 'config.json'), config); }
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
])('%s', (_, config, gaStore, want) => {
  expect(profile(config, gaStore)).toBe(want);
});
