import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { readJson } from '../src/gateway/store.ts';

// Two registrations that both pass the library's check, in the order the test releases them.
const gates: Array<() => void> = [];
vi.mock('@simplewebauthn/server', async (orig) => ({
  ...(await orig<typeof import('@simplewebauthn/server')>()),
  verifyRegistrationResponse: vi.fn(async ({ response }: { response: { id: string } }) => {
    await new Promise<void>((ok) => gates.push(ok));
    return { verified: true, registrationInfo: { credential: { id: response.id, publicKey: new Uint8Array([1]), counter: 0 } } };
  }),
}));
const { enrollLink, verifyRegistration } = await import('../src/gateway/passkey.ts');

const url = 'https://ga.example';
const tokenOf = (d: string): string => enrollLink(d, url).split('/').pop()!;

test('two setup tokens racing: only one passkey is saved', async () => {
  const d = mkdtempSync(join(tmpdir(), 'ga-pk-'));
  const [a, b] = [tokenOf(d), tokenOf(d)];
  const ra = verifyRegistration(d, url, a, { id: 'A' } as never, 'c', true);
  const rb = verifyRegistration(d, url, b, { id: 'B' } as never, 'c', true);
  await vi.waitFor(() => expect(gates.length).toBe(2));
  gates.forEach((g) => g());
  expect((await Promise.all([ra, rb])).filter(Boolean)).toHaveLength(1);
  expect(readJson<unknown[]>(d, 'passkeys.json', [])).toHaveLength(1);
  rmSync(d, { recursive: true, force: true });
});

test('a setup token minted before the first passkey is refused after it; a link token still adds a second', async () => {
  const d = mkdtempSync(join(tmpdir(), 'ga-pk-'));
  gates.length = 0;
  const first = verifyRegistration(d, url, tokenOf(d), { id: 'A' } as never, 'c');
  await vi.waitFor(() => expect(gates.length).toBe(1));
  gates[0]();
  expect(await first).toBe(true);
  gates.length = 0;
  const setup = verifyRegistration(d, url, tokenOf(d), { id: 'B' } as never, 'c', true);
  const link = verifyRegistration(d, url, tokenOf(d), { id: 'C' } as never, 'c');
  await vi.waitFor(() => expect(gates.length).toBe(2));
  gates.forEach((g) => g());
  expect([await setup, await link]).toEqual([false, true]);
  expect(readJson<unknown[]>(d, 'passkeys.json', [])).toHaveLength(2);
  rmSync(d, { recursive: true, force: true });
});
