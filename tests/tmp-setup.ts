// Every temp folder a test run makes (tests, and the GA code they run) goes under one folder, removed when the run ends:
// many tests leave theirs behind. Runs in the main process before the workers start, so they inherit TMPDIR.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export default function setup(): () => void {
  const old = process.env.TMPDIR, dir = mkdtempSync(join(tmpdir(), 'ga-vitest-'));
  process.env.TMPDIR = dir;
  return () => {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = old;
  };
}
