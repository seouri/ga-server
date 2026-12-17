import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { printLink } from '../src/share/cli.ts';
import { createShare } from '../src/share/store.ts';

test('ga share prints the SMART Health Link, and a terminal QR that fits 80 columns', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ga-cli-link-'));
  try {
    const { share, token } = createShare(dir, { audience: 'doctor', label: 'Dr. Kim, cardiology follow-up: labs and medications from the last two years', patientId: 'p', baseUrl: 'https://my-macbook-pro.tail1a2b3c.ts.net' });
    const out: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => { out.push(s); });
    await printLink(share, token);
    spy.mockRestore();
    expect(out.join('\n')).toContain(`#shlink:/`);
    const qr = out.find((s) => s.includes('▄') || s.includes('█'))!;
    expect(Math.max(...qr.split('\n').map((l) => l.replace(/\x1b\[[0-9;]*m/g, '').length))).toBeLessThanOrEqual(80);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
