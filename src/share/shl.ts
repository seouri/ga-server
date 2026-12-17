// SMART Health Links (HL7 SMART Health Cards and Links IG, STU1) for shares: the payload, its key and the encrypted file.
import { createCipheriv, createHmac, randomBytes } from 'node:crypto';
import type { Share } from './store.ts';

// Derived from the token, so nothing new is stored; whoever holds the token can read the share page anyway.
export const shlKey = (token: string): Buffer => createHmac('sha256', token).update('ga-shl-key').digest();

// The share page link with the SHL payload in the fragment: a camera opens the page, an SHL app reads the payload.
export function shlLink(share: Share, token: string): string | undefined {
  const page = `${share.baseUrl}/s/${token}`;
  const url = `${page}/shl`;
  if (url.length > 128) return undefined; // the spec's limit on url
  const p = {
    url,
    key: shlKey(token).toString('base64url'),
    ...(share.expires && { exp: Math.floor(Date.parse(share.expires) / 1000) }),
    flag: 'L',
    label: share.label.slice(0, 80),
  };
  return `${page}#shlink:/${Buffer.from(JSON.stringify(p)).toString('base64url')}`;
}

const HEADER = Buffer.from(JSON.stringify({ alg: 'dir', enc: 'A256GCM', cty: 'application/fhir+json' })).toString('base64url');

// A compact JWE written as it is encrypted, so a big share never sits in memory: header..iv.ciphertext.tag.
export function jweWriter(key: Buffer, write: (s: string) => Promise<void>): { update(chunk: string): Promise<void>; final(): Promise<void> } {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(HEADER));
  let started = false;
  let carry: Buffer = Buffer.alloc(0); // base64url pieces must encode whole 3-byte groups to join into one string
  const begin = async (): Promise<void> => {
    if (!started) await write(`${HEADER}..${iv.toString('base64url')}.`);
    started = true;
  };
  const emit = async (b: Buffer, last: boolean): Promise<void> => {
    const all = carry.length ? Buffer.concat([carry, b]) : b;
    const n = last ? all.length : all.length - (all.length % 3);
    carry = all.subarray(n);
    if (n) await write(all.subarray(0, n).toString('base64url'));
  };
  return {
    async update(chunk) {
      await begin();
      await emit(cipher.update(chunk, 'utf8'), false);
    },
    async final() {
      await begin();
      await emit(cipher.final(), true);
      await write(`.${cipher.getAuthTag().toString('base64url')}`);
    },
  };
}
