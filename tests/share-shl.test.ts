import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { compactDecrypt } from 'jose';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { jweWriter, shlKey, shlLink } from '../src/share/shl.ts';
import { createShare } from '../src/share/store.ts';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ga-shl-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const payload = (link: string) => JSON.parse(Buffer.from(link.split('#shlink:/')[1]!, 'base64url').toString());

test('the link is the share page with an SHL payload after the fragment', () => {
  const { share, token } = createShare(dir, { audience: 'doctor', label: 'x'.repeat(100), patientId: 'p', baseUrl: 'https://ga.example' });
  const link = shlLink(share, token)!;
  expect(link.startsWith(`https://ga.example/s/${token}#shlink:/`)).toBe(true);
  const p = payload(link);
  expect(p).toEqual({ url: `https://ga.example/s/${token}/shl`, key: shlKey(token).toString('base64url'), exp: Math.floor(Date.parse(share.expires!) / 1000), flag: 'L', label: 'x'.repeat(80) });
  expect(p.key).toHaveLength(43);
});

test('no exp for a share that never expires', () => {
  const { share, token } = createShare(dir, { audience: 'family', label: 'Fam', patientId: 'p', baseUrl: 'https://ga.example', expires: 'never' });
  expect(payload(shlLink(share, token)!)).not.toHaveProperty('exp');
});

test('no SHL when the manifest url would pass 128 characters', () => {
  const { share, token } = createShare(dir, { audience: 'family', label: 'Fam', patientId: 'p', baseUrl: `https://${'a'.repeat(80)}.example` });
  expect(shlLink(share, token)).toBeUndefined();
});

async function encrypt(key: Buffer, chunks: string[]): Promise<string> {
  let out = '';
  const w = jweWriter(key, async (s) => { out += s; });
  for (const c of chunks) await w.update(c);
  await w.final();
  return out;
}

test('jweWriter output decrypts with jose to the written text', async () => {
  const key = shlKey('some-token');
  const text = 'x'.repeat(100_001);
  const out = await encrypt(key, [text.slice(0, 1), text.slice(1, 3), text.slice(3, 50_003), text.slice(50_003)]);
  const { plaintext, protectedHeader } = await compactDecrypt(out, key);
  expect(Buffer.from(plaintext).toString()).toBe(text);
  expect(protectedHeader).toEqual({ alg: 'dir', enc: 'A256GCM', cty: 'application/fhir+json' });
});

test('two encryptions use different IVs', async () => {
  const key = shlKey('some-token');
  const [a, b] = [await encrypt(key, ['same']), await encrypt(key, ['same'])];
  expect(a.split('.')[2]).not.toBe(b.split('.')[2]);
});
