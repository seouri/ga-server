// tests/tmp-setup.ts: a run's temp folders go under one folder, removed when the run ends (tests leave theirs behind).
import { tmpdir } from 'node:os';
import { basename } from 'node:path';
import { expect, test } from 'vitest';

test('tests make their temp folders inside the run\'s own folder', () => {
  expect(basename(tmpdir())).toMatch(/^ga-vitest-/);
});
