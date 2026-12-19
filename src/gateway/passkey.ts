import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { AuthenticationResponseJSON, RegistrationResponseJSON } from '@simplewebauthn/server';
import { readJson, writeJson } from './store.ts';
import { sha256 as hash } from '../identity.ts';

type Passkey = { id: string; publicKey: string; counter: number; transports?: string[] };
const DAY = 24 * 3600_000;
const COOKIE_MS = 12 * 3600_000;
const rp = (publicUrl: string) => ({ rpID: new URL(publicUrl).hostname, origin: publicUrl });
const keys = (dir: string): Passkey[] => readJson<Passkey[]>(dir, 'passkeys.json', []);

// One file per link, named by its hash (the link itself is shown once): using a link deletes its file, and only one delete
// succeeds, so the CLI making a link while the gateway uses another never rewrites a shared file (which could revive a used one).
const enrollDir = (dir: string): string => join(dir, 'enroll');
const expiryOf = (dir: string, h: string): number => {
  try {
    return Number(readFileSync(join(enrollDir(dir), h), 'utf8')) || 0;
  } catch {
    return 0;
  }
};
const expiry = (dir: string, token: string): number => expiryOf(dir, hash(token));

export function enrollLink(dir: string, publicUrl: string, now = Date.now(), ttl = DAY): string {
  const token = randomBytes(32).toString('base64url');
  mkdirSync(enrollDir(dir), { recursive: true, mode: 0o700 });
  // Expired links go; an empty file may be another process's link mid-write, so it stays.
  for (const h of readdirSync(enrollDir(dir))) if (expiryOf(dir, h) && expiryOf(dir, h) <= now) rmSync(join(enrollDir(dir), h), { force: true });
  writeFileSync(join(enrollDir(dir), hash(token)), String(now + ttl), { mode: 0o600 });
  return `${publicUrl}/enroll/${token}`;
}

// Non-consuming, so a link-preview bot opening the URL does not burn the token.
export const enrollTokenValid = (dir: string, token: string, now = Date.now()): boolean => expiry(dir, token) > now;

export function takeEnrollToken(dir: string, token: string, now = Date.now()): boolean {
  const ok = expiry(dir, token) > now;
  try {
    unlinkSync(join(enrollDir(dir), hash(token)));
  } catch {
    return false; // never existed, or another request used it first
  }
  return ok;
}

export const registrationOptions = (dir: string, publicUrl: string) =>
  generateRegistrationOptions({
    rpName: 'GA',
    rpID: rp(publicUrl).rpID,
    userName: 'owner',
    authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    excludeCredentials: keys(dir).map((k) => ({ id: k.id, transports: k.transports })),
  });

// Stores a passkey only with a live enrollment token, consumed after the library verifies.
export async function verifyRegistration(dir: string, publicUrl: string, token: string, response: RegistrationResponseJSON, expectedChallenge: string, requireNoPasskey = false): Promise<boolean> {
  if (!enrollTokenValid(dir, token)) return false;
  const { rpID, origin } = rp(publicUrl);
  try {
    const v = await verifyRegistrationResponse({ response, expectedChallenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true });
    // A setup token only opens the first sign-up: re-checked after the await, with no await before the write.
    if (!v.verified || (requireNoPasskey && keys(dir).length) || !takeEnrollToken(dir, token)) return false;
    const { id, publicKey, counter, transports } = v.registrationInfo.credential;
    writeJson(dir, 'passkeys.json', [...keys(dir).filter((k) => k.id !== id), { id, publicKey: Buffer.from(publicKey).toString('base64url'), counter, transports }]);
    return true;
  } catch {
    return false;
  }
}

export const authenticationOptions = (dir: string, publicUrl: string) =>
  generateAuthenticationOptions({ rpID: rp(publicUrl).rpID, userVerification: 'required', allowCredentials: keys(dir).map((k) => ({ id: k.id, transports: k.transports })) });

export async function verifyAuthentication(dir: string, publicUrl: string, response: AuthenticationResponseJSON, expectedChallenge: string): Promise<boolean> {
  const all = keys(dir);
  const k = all.find((p) => p.id === response.id);
  if (!k) return false;
  const { rpID, origin } = rp(publicUrl);
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge,
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: { id: k.id, publicKey: Buffer.from(k.publicKey, 'base64url'), counter: k.counter, transports: k.transports },
    });
    if (!v.verified) return false;
    const fresh = keys(dir);
    for (const p of fresh) if (p.id === k.id) p.counter = v.authenticationInfo.newCounter;
    writeJson(dir, 'passkeys.json', fresh);
    return true;
  } catch {
    return false;
  }
}

function cookieKey(dir: string): Buffer {
  const f = join(dir, 'cookie.key');
  if (!existsSync(f)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(f, randomBytes(32), { mode: 0o600, flag: 'wx' });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  return readFileSync(f);
}
const sign = (dir: string, exp: string): string => createHmac('sha256', cookieKey(dir)).update(exp).digest('base64url');

export function ownerCookie(dir: string, now = Date.now()): string {
  const exp = String(now + COOKIE_MS);
  return `ga_owner=${exp}.${sign(dir, exp)}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${COOKIE_MS / 1000}`;
}

export function isOwner(dir: string, cookieHeader: string | undefined, now = Date.now()): boolean {
  const raw = cookieHeader?.split(';').map((c) => c.trim()).find((c) => c.startsWith('ga_owner='))?.slice(9);
  const [exp, mac] = raw?.split('.') ?? [];
  if (!exp || !mac || !/^\d+$/.test(exp) || Number(exp) <= now) return false;
  const a = Buffer.from(mac);
  const b = Buffer.from(sign(dir, exp));
  return a.length === b.length && timingSafeEqual(a, b);
}
