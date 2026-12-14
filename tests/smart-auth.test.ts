import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { generateKeyPair, exportJWK } from 'jose';
import { completeLogin } from '../src/smart/actions.ts';
import { accessToken, connect, finishLogin, keyFor, pendingName, resultName, scopeFor, startLogin, SCOPE, sourceKey, waitForLogin } from '../src/smart/auth.ts';
import { createHash } from 'node:crypto';
import type { Tokens } from '../src/smart/auth.ts';
import { ensureKeys, loadSecret, readSources, saveSecret, writeApp } from '../src/smart/store.ts';
import { startMock } from './smart/mock-server.ts';
import type { MockOpts, MockSmart } from './smart/mock-server.ts';

const clientId = 'synthetic-client';
const own = { kind: 'own' as const, clientId };
let dir: string;
let mock: MockSmart | undefined;

// Plays the browser: follow the auto-approving authorize redirect into the callback listener.
const browser = async (url: string): Promise<void> => {
  await fetch(url);
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ga-smart-auth-'));
});
afterEach(async () => {
  await mock?.close();
  mock = undefined;
  rmSync(dir, { recursive: true, force: true });
});

async function setup(o: Partial<MockOpts> = {}) {
  const { publicJwks } = await ensureKeys(dir);
  writeApp(dir, { clientId });
  mock = await startMock({ clientId, jwks: publicJwks, ...o });
  const src = await connect(dir, mock.fhirBase, own, browser, { name: 'Test Hospital', port: 0 });
  return { m: mock, src };
}

const expire = (key: string): void => {
  const t = loadSecret<Tokens>(dir, key)!;
  saveSecret(dir, key, { ...t, expires_at: Date.now() - 1000 });
};

describe('sourceKey', () => {
  it('is the lower-cased host with dots as dashes', () => {
    expect(sourceKey('https://FHIR.Example.org/api/FHIR/R4')).toBe('fhir-example-org');
  });
});

describe('keyFor', () => {
  const a = { key: 'fhir-shared-example', name: 'A', fhirBase: 'https://fhir.shared.example/A/api/FHIR/R4' };
  it("is the saved source's key at that address, however the address is written", () => {
    expect(keyFor('https://FHIR.shared.example/A/api/FHIR/R4/', [a])).toBe('fhir-shared-example');
  });
  it('is the host while no other address holds it', () => {
    expect(keyFor('https://fhir.shared.example/B/api/FHIR/R4', [])).toBe('fhir-shared-example');
  });
  it("on a host another address holds: the host plus the address's hash, as the Apple Health import keys a second tenant", () => {
    const hash = createHash('sha256').update('https://fhir.shared.example/B/api/FHIR/R4').digest('hex').slice(0, 8);
    expect(keyFor('https://fhir.shared.example/B/api/FHIR/R4/', [a])).toBe(`fhir-shared-example-${hash}`);
  });
  it('two Oracle Health hospitals, one shared host: two keys', () => {
    const first = { key: 'fhir-myrecord-cerner-com', name: 'A', fhirBase: 'https://fhir-myrecord.cerner.com/r4/tenant-a' };
    const second = keyFor('https://fhir-myrecord.cerner.com/r4/tenant-b', [first]);
    expect(second).not.toBe(first.key);
    expect(second).toMatch(/^fhir-myrecord-cerner-com-[0-9a-f]{8}$/);
  });
});

describe('connect', () => {
  it('two hospitals on one host are two sources: the second never takes over the first', async () => {
    const { m: first, src: a } = await setup();
    const tokensA = loadSecret<Tokens>(dir, a.key)!;
    const { publicJwks } = await ensureKeys(dir);
    const second = await startMock({ clientId, jwks: publicJwks });
    try {
      const b = await connect(dir, second.fhirBase, own, browser, { name: 'Second', port: 0 });
      expect(b.key).toBe(keyFor(second.fhirBase, [a]));
      expect(b.key).not.toBe(a.key);
      expect(readSources(dir)).toEqual([a, b]);
      expect(loadSecret<Tokens>(dir, a.key)).toEqual(tokensA);
      // reconnecting either keeps its own key
      expect((await connect(dir, second.fhirBase, own, browser, { port: 0 })).key).toBe(b.key);
      expect((await connect(dir, first.fhirBase, own, browser, { port: 0 })).key).toBe(a.key);
      expect(readSources(dir)).toHaveLength(2);
    } finally {
      await second.close();
    }
  });

  it('stores encrypted tokens and upserts sources.json', async () => {
    const { m, src } = await setup();
    expect(src).toMatchObject({ key: '127-0-0-1', name: 'Test Hospital', fhirBase: m.fhirBase, patient: 'synthetic-patient-1' });
    const f = join(dir, 'tokens', `${src.key}.enc`);
    expect(existsSync(f)).toBe(true);
    expect(statSync(f).mode & 0o777).toBe(0o600);
    expect(readSources(dir)).toEqual([src]);
    const t = loadSecret<Tokens>(dir, src.key)!;
    expect(t.refresh_token).toBe(m.currentRefresh());
    expect(t.patient).toBe('synthetic-patient-1');
    expect(t.expires_at).toBeGreaterThan(Date.now());
    // reconnect keeps one record
    await connect(dir, m.fhirBase, own, browser, { port: 0 });
    expect(readSources(dir)).toHaveLength(1);
  });

  it('signs the client assertion with the registered RS384 key (mock verifies)', async () => {
    const { m } = await setup();
    expect(m.stats.assertions).toBe(1);
    expect(m.stats.rejected).toEqual([]);
  });

  // GA never requests openid/fhirUser, so no id_token is issued or validated (a malformed one would break every refresh).
  it('requests read-only scopes without openid, so an id_token-capable server issues none', async () => {
    const { m, src } = await setup({ idToken: 'unadvertised' });
    expect(src.patient).toBe('synthetic-patient-1');
    expect(m.stats.scopes).toEqual([SCOPE]);
    expect(SCOPE).toMatch(/^offline_access launch\/patient patient\/AllergyIntolerance\.read .*patient\/Observation\.read/);
    expect(SCOPE).not.toMatch(/openid|fhirUser|\*|write/);
  });

  it('is refused when the registered key differs', async () => {
    await ensureKeys(dir);
    const other = await generateKeyPair('RS384');
    const jwk = { ...(await exportJWK(other.publicKey)), kid: 'other', alg: 'RS384' };
    mock = await startMock({ clientId, jwks: { keys: [jwk] } });
    await expect(connect(dir, mock.fhirBase, own, browser, { port: 0 })).rejects.toThrow(/invalid_client/);
    expect(mock.stats.rejected[0]).toMatch(/^assertion/);
  });

  it('rejects a callback whose state does not match', async () => {
    const { publicJwks } = await ensureKeys(dir);
    mock = await startMock({ clientId, jwks: publicJwks });
    const tamper = async (url: string): Promise<void> => {
      const r = await fetch(url, { redirect: 'manual' });
      const cb = new URL(r.headers.get('location')!);
      cb.searchParams.set('state', 'forged');
      await fetch(cb);
    };
    await expect(connect(dir, mock.fhirBase, own, tamper, { port: 0 })).rejects.toThrow(/state/);
    expect(mock.stats.assertions).toBe(0);
    expect(readSources(dir)).toEqual([]);
  });
});

describe('accessToken', () => {
  it('returns the stored token while it is fresh', async () => {
    const { m, src } = await setup();
    expect(await accessToken(dir, src)).toBe(loadSecret<Tokens>(dir, src.key)!.access_token);
    expect(m.stats.refreshes).toBe(0);
  });

  it('refreshes after expiry and persists the rotated refresh token', async () => {
    const { m, src } = await setup();
    const before = loadSecret<Tokens>(dir, src.key)!;
    expire(src.key);
    const at = await accessToken(dir, src);
    const after = loadSecret<Tokens>(dir, src.key)!;
    expect(at).not.toBe(before.access_token);
    expect(after.access_token).toBe(at);
    expect(after.refresh_token).not.toBe(before.refresh_token);
    expect(after.refresh_token).toBe(m.currentRefresh());
    expect(after.patient).toBe('synthetic-patient-1'); // refresh response had no patient
    expect(existsSync(join(dir, `${src.key}.lock`))).toBe(false);
    expire(src.key);
    await accessToken(dir, src);
    expect(m.stats.refreshes).toBe(2);
    expect(m.stats.reuse).toBe(0);
  });

  it('fetches the SMART configuration outside the refresh lock', async () => {
    const { m, src } = await setup();
    const lockHeld: boolean[] = [];
    m.onRequest = (u) => {
      if (u.pathname.endsWith('/smart-configuration')) lockHeld.push(existsSync(join(dir, `${src.key}.lock`)));
    };
    expire(src.key);
    await accessToken(dir, src);
    expect(lockHeld).toEqual([false]);
    expect(m.stats.refreshes).toBe(1);
  });

  it('keeps the stored refresh token when the response omits one', async () => {
    const { m, src } = await setup({ rotate: false });
    const rt = loadSecret<Tokens>(dir, src.key)!.refresh_token;
    expire(src.key);
    await accessToken(dir, src);
    expect(loadSecret<Tokens>(dir, src.key)!.refresh_token).toBe(rt);
    expect(m.stats.refreshes).toBe(1);
  });

  it('two concurrent calls refresh once and both get a valid token', async () => {
    const { m, src } = await setup();
    expire(src.key);
    const [a, b] = await Promise.all([accessToken(dir, src), accessToken(dir, src)]);
    expect(a).toBe(b);
    expect(m.stats.refreshes).toBe(1);
    expect(m.stats.reuse).toBe(0);
    expect(m.authorized({ headers: { authorization: `Bearer ${a}` } } as never)).toBe(true);
  });

  it('throws invalid_grant after the server revokes tokens', async () => {
    const { m, src } = await setup();
    m.revokeAll();
    expire(src.key);
    const err = await accessToken(dir, src).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/invalid_grant/);
    expect((err as Error).message).not.toMatch(/rt-|at-/);
  });

  it('throws no_refresh_token once the access token expires and none was issued', async () => {
    const { src } = await setup({ noRefresh: true });
    expect(loadSecret<Tokens>(dir, src.key)!.refresh_token).toBeUndefined();
    expire(src.key);
    await expect(accessToken(dir, src)).rejects.toThrow(/no_refresh_token/);
  });

  it('breaks a stale lock', async () => {
    const { src } = await setup();
    const { writeFileSync, utimesSync } = await import('node:fs');
    const lock = join(dir, `${src.key}.lock`);
    writeFileSync(lock, '');
    const old = new Date(Date.now() - 3 * 60_000);
    utimesSync(lock, old, old);
    expire(src.key);
    await expect(accessToken(dir, src)).resolves.toMatch(/^at-/);
  });
});

describe('startLogin / finishLogin', () => {
  const redirectUri = 'https://ga.example.ts.net/callback';
  async function start() {
    const { publicJwks } = await ensureKeys(dir);
    mock = await startMock({ clientId, jwks: publicJwks, redirectUri });
    const { url, state } = await startLogin(dir, mock.fhirBase, own, redirectUri, 'Test Hospital');
    const cb = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')!);
    return { state, search: cb.search };
  }
  const tokenFiles = (): string[] => (existsSync(join(dir, 'tokens')) ? readdirSync(join(dir, 'tokens')).filter((f) => f.startsWith('127')) : []);

  it('finishes a login started elsewhere and stores tokens', async () => {
    const { search } = await start();
    const src = await finishLogin(dir, search);
    expect(src).toMatchObject({ key: '127-0-0-1', name: 'Test Hospital', patient: 'synthetic-patient-1' });
    expect(loadSecret<Tokens>(dir, src.key)!.refresh_token).toBeTruthy();
    expect(readSources(dir)).toEqual([src]);
  });

  it('completes a pending login written by the previous version (clientId, no client)', async () => {
    const { search, state } = await start();
    const { client: _c, ...rest } = loadSecret<{ client: unknown }>(dir, pendingName(state))!;
    saveSecret(dir, pendingName(state), { ...rest, clientId });
    const src = await finishLogin(dir, search);
    expect(src.key).toBe('127-0-0-1');
  });

  it('is single use and rejects a forged state', async () => {
    const { search } = await start();
    await finishLogin(dir, search);
    await expect(finishLogin(dir, search)).rejects.toThrow('unknown_state');
    await expect(finishLogin(dir, '?code=x&state=forged')).rejects.toThrow('unknown_state');
  });

  it('two concurrent callbacks with one state: exactly one exchanges', async () => {
    const { search } = await start();
    const r = await Promise.allSettled([finishLogin(dir, search), finishLogin(dir, search)]);
    expect(r.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
    expect((r.find((x) => x.status === 'rejected') as PromiseRejectedResult).reason.message).toBe('unknown_state');
    expect(mock!.stats.assertions).toBe(1);
  });

  it('rejects an expired login and stores no tokens', async () => {
    const { search } = await start();
    await expect(finishLogin(dir, search, new Date(Date.now() + 11 * 60_000))).rejects.toThrow('login_expired');
    expect(tokenFiles()).toEqual([]);
    await expect(finishLogin(dir, search)).rejects.toThrow('unknown_state');
  });

  describe('completeLogin', () => {
    const results = (): string[] => (existsSync(join(dir, 'tokens')) ? readdirSync(join(dir, 'tokens')).filter((f) => f.startsWith('result-')) : []);
    const fake = async (_c: unknown, _d: unknown, s: { key: string }, _p: unknown, o?: { dryRun?: boolean }) => ({ source: s.key, status: 'pending' as const, dryRun: o?.dryRun, fetched: { Condition: 3 } });
    const run = (search: string) => completeLogin({} as never, dir, 'p', search, fake as never);

    it('forged state: rejects unknown_state and writes no result', async () => {
      await expect(run('?code=x&state=forged')).rejects.toThrow('unknown_state');
      expect(results()).toEqual([]);
    });

    it('real login: result file holds the source and the dry run; a newer login replaces it', async () => {
      const a = await start();
      expect(await run(a.search)).toMatchObject({ dryRun: true, fetched: { Condition: 3 } });
      expect(loadSecret(dir, resultName(a.state))).toMatchObject({ source: { key: '127-0-0-1' }, result: { dryRun: true, fetched: { Condition: 3 } } });
      const l = await startLogin(dir, mock!.fhirBase, own, redirectUri); // same hospital again
      const b = { state: l.state, search: new URL((await fetch(l.url, { redirect: 'manual' })).headers.get('location')!).search };
      await run(b.search);
      expect(results()).toEqual([`${resultName(b.state)}.enc`]);
    });

    it("another hospital on the same host keeps its own result: one login's dry run never deletes the other's", async () => {
      const a = await start();
      await run(a.search);
      const second = await startMock({ clientId, jwks: (await ensureKeys(dir)).publicJwks, redirectUri });
      try {
        const l = await startLogin(dir, second.fhirBase, own, redirectUri);
        await run(new URL((await fetch(l.url, { redirect: 'manual' })).headers.get('location')!).search);
        expect(results().sort()).toEqual([`${resultName(a.state)}.enc`, `${resultName(l.state)}.enc`].sort());
      } finally {
        await second.close();
      }
    });

    it('a later failure for the same hospital leaves the success result alone', async () => {
      const a = await start();
      await run(a.search);
      const l = await startLogin(dir, mock!.fhirBase, own, redirectUri);
      await expect(run(`?code=bad&state=${l.state}`)).rejects.toThrow();
      expect(results().sort()).toEqual([`${resultName(a.state)}.enc`, `${resultName(l.state)}.enc`].sort());
      expect(loadSecret(dir, resultName(a.state))).toMatchObject({ source: { key: '127-0-0-1' } });
    });

    it('expired login: result carries the error and fhirBase', async () => {
      const { state, search } = await start();
      const { saveSecret: save } = await import('../src/smart/store.ts');
      const p = loadSecret<{ expires: number }>(dir, pendingName(state))!;
      save(dir, pendingName(state), { ...p, expires: Date.now() - 1 });
      await expect(run(search)).rejects.toThrow('login_expired');
      expect(loadSecret(dir, resultName(state))).toEqual({ error: 'login_expired', fhirBase: mock!.fhirBase });
    });
  });

  it('waitForLogin returns the result written by the gateway, or times out naming the gateway', async () => {
    const src = { key: 'k', name: 'n', fhirBase: 'https://x', patient: 'p' };
    saveSecret(dir, resultName('s1'), { source: src, result: { source: 'k', status: 'pending' } });
    expect(await waitForLogin(dir, 's1', 1000)).toEqual(src);
    saveSecret(dir, resultName('s2'), { error: 'boom', fhirBase: 'https://x' });
    await expect(waitForLogin(dir, 's2', 1000)).rejects.toThrow('boom');
    await expect(waitForLogin(dir, 's3', 10)).rejects.toThrow('docker compose up -d ga-gateway');
  });
});

describe('operator clients (public, dynamically registered)', () => {
  const op = (dynamicRegistration: boolean) => ({ kind: 'operator' as const, clientId, operator: 'test', dynamicRegistration });
  async function operator(o: Partial<MockOpts>, dynamicRegistration: boolean) {
    mock = await startMock({ clientId, jwks: { keys: [] }, publicClient: true, ...o });
    mock.opts.redirectUri = `${mock.origin}/relay`;
    const src = await connect(dir, mock.fhirBase, op(dynamicRegistration), browser, { name: 'Test Hospital', port: 0, relay: `${mock.origin}/relay` });
    return { m: mock, src };
  }

  it('public client through a relay: redirect_uri is the relay, refresh uses no assertion', async () => {
    const { m, src } = await operator({}, false);
    expect(src.registration).toEqual({ kind: 'public', clientId, operator: 'test' });
    expect(src.warning).toBeUndefined();
    expect(m.stats.redirects).toEqual([`${m.origin}/relay`]);
    expect(readSources(dir)[0].registration?.kind).toBe('public');
    expire(src.key);
    expect(await accessToken(dir, src)).toMatch(/^at-/);
    expect(m.stats.refreshes).toBe(1);
    expect(m.stats.assertions).toBe(0);
    expect(m.stats.registrations).toBe(0);
  });

  it('a public source without a refresh token surfaces invalid_grant at expiry', async () => {
    const { src } = await operator({ noRefresh: true }, false);
    expire(src.key);
    await expect(accessToken(dir, src)).rejects.toThrow('invalid_grant');
  });

  it('dynamic: registers, keeps the private key as a secret, then uses jwt-bearer once for concurrent callers', async () => {
    const { m, src } = await operator({ dcr: true }, true);
    expect(src.registration).toEqual({ kind: 'dynamic', clientId: 'dyn-1', operator: 'test' });
    expect(m.stats.registrations).toBe(1);
    expect(m.stats.jwtBearer).toBe(1); // connect swapped the sign-in token (revoked by the mock on registration) for a jwt-bearer one
    expect(m.authorized({ headers: { authorization: `Bearer ${await accessToken(dir, src)}` } } as never)).toBe(true);
    expect(m.stats.jwtBearer).toBe(1);
    expect(loadSecret<{ d?: string; kid?: string }>(dir, `dcr-${src.key}`)).toMatchObject({ d: expect.any(String), kid: expect.any(String) });
    expire(src.key);
    const [a, b] = await Promise.all([accessToken(dir, src), accessToken(dir, src)]);
    expect(a).toBe(b);
    expect(m.stats.jwtBearer).toBe(2);
    expect(m.stats.rejected).toEqual([]); // no jti reuse
    expect(loadSecret<Tokens>(dir, src.key)!.patient).toBe('synthetic-patient-1');
    expire(src.key);
    await accessToken(dir, src);
    expect(m.stats.jwtBearer).toBe(3);
  });

  it('a jwt-bearer failure right after registering warns, keeps dynamic and the key, and stores no fresh token', async () => {
    mock = await startMock({ clientId, jwks: { keys: [] }, publicClient: true, dcr: true, rejectJwtBearer: true });
    mock.opts.redirectUri = `${mock.origin}/relay`;
    const src = await connect(dir, mock.fhirBase, op(true), browser, { port: 0, relay: `${mock.origin}/relay` });
    expect(src.registration?.kind).toBe('dynamic');
    expect(src.warning).toBe('dynamic client registered, but its first token failed: invalid_client; GA retries on the next sync, and if that fails too, sign in again');
    expect(loadSecret(dir, `dcr-${src.key}`)).toBeTruthy();
    expect(loadSecret<Tokens>(dir, src.key)!.expires_at).toBe(0);
    await expect(accessToken(dir, src)).rejects.toThrow('invalid_grant');
  });

  it('a reconnect that ends without a dynamic client deletes the old per-install key', async () => {
    const { m, src } = await operator({ dcr: true }, true);
    expect(loadSecret(dir, `dcr-${src.key}`)).toBeTruthy();
    const again = await connect(dir, m.fhirBase, op(false), browser, { name: 'Test Hospital', port: 0, relay: `${m.origin}/relay` });
    expect(again.registration?.kind).toBe('public');
    expect(loadSecret(dir, `dcr-${src.key}`)).toBeUndefined();
  });

  it('uses the advertised registration_endpoint when there is one', async () => {
    const { m, src } = await operator({ dcr: true, registrationPath: '/elsewhere/reg' }, true);
    expect(src.registration?.kind).toBe('dynamic');
    expect(m.stats.registrations).toBe(1);
  });

  it('a failed registration keeps the public client and returns a warning that is not persisted', async () => {
    const { src } = await operator({ dcr: true, rejectRegister: true }, true);
    expect(src.registration).toEqual({ kind: 'public', clientId, operator: 'test' });
    expect(src.warning).toBe('dynamic registration failed: invalid_request');
    expect(readSources(dir)[0].warning).toBeUndefined();
    expect(loadSecret(dir, `dcr-${src.key}`)).toBeUndefined();
    expect(loadSecret<Tokens>(dir, src.key)!.refresh_token).toBeTruthy();
  });

  it('dynamicRegistration false: no registration is attempted even when the server offers one', async () => {
    const { m } = await operator({ dcr: true }, false);
    expect(m.stats.registrations).toBe(0);
  });

  it('jwt-bearer rejected: invalid_grant, and the key stays', async () => {
    const { m, src } = await operator({ dcr: true }, true);
    m.opts.rejectJwtBearer = true;
    expire(src.key);
    await expect(accessToken(dir, src)).rejects.toThrow('invalid_grant');
    expect(loadSecret(dir, `dcr-${src.key}`)).toBeTruthy();
  });

  it('legacy: a source without registration refreshes with private_key_jwt from app.json', async () => {
    const { publicJwks } = await ensureKeys(dir);
    writeApp(dir, { clientId });
    mock = await startMock({ clientId, jwks: publicJwks, dcr: true });
    const src = await connect(dir, mock.fhirBase, own, browser, { port: 0 });
    expect(src.registration).toBeUndefined();
    expire(src.key);
    await accessToken(dir, src);
    expect(mock.stats.assertions).toBe(2);
    expect(mock.stats.registrations).toBe(0);
  });

  it('startLogin with a destination: pending holds the client and finishLogin completes through the relay', async () => {
    mock = await startMock({ clientId, jwks: { keys: [] }, publicClient: true, dcr: true });
    mock.opts.redirectUri = `${mock.origin}/relay`;
    const dest = 'https://ga.example.ts.net/callback';
    const client = op(true);
    const { url, state } = await startLogin(dir, mock.fhirBase, client, `${mock.origin}/relay`, 'Test Hospital', dest);
    expect(loadSecret<{ client: unknown }>(dir, pendingName(state))!.client).toEqual(client);
    const toRelay = new URL((await fetch(url, { redirect: 'manual' })).headers.get('location')!);
    expect(toRelay.origin + toRelay.pathname).toBe(`${mock.origin}/relay`);
    const toGa = new URL((await fetch(toRelay, { redirect: 'manual' })).headers.get('location')!);
    expect(toGa.origin + toGa.pathname).toBe(dest);
    const src = await finishLogin(dir, toGa.search);
    expect(src.registration).toMatchObject({ kind: 'dynamic', clientId: 'dyn-1' });
  });
});

describe('scopeFor', () => {
  it("drops patient scopes a server does not advertise, but only when it advertises any (Epic lists none)", () => {
    expect(scopeFor({ scopes_supported: ['fhirUser', 'launch', 'openid'] })).toBe(SCOPE);
    expect(scopeFor({})).toBe(SCOPE);
    expect(scopeFor({ scopes_supported: ['patient/*.read'] })).toBe(SCOPE); // a wildcard offers every type
    expect(scopeFor({ scopes_supported: ['patient/Observation.read', 'patient/Patient.read'] })).toBe('offline_access launch/patient patient/Observation.read patient/Patient.read');
    // A server listing only SMART v2 forms is asked in them (read and search only); v1 wins when both are listed.
    expect(scopeFor({ scopes_supported: ['patient/Observation.rs', 'patient/Patient.read', 'patient/Patient.rs', 'patient/Condition.cruds'] })).toBe('offline_access launch/patient patient/Observation.rs patient/Patient.read');
  });

  it('a public client asks only for advertised types, and a refresh without patient keeps the first patient (Oracle Health)', async () => {
    const advertised = SCOPE.split(' ').filter((s) => s !== 'patient/Location.read');
    mock = await startMock({ clientId, jwks: { keys: [] }, publicClient: true, scopesSupported: advertised });
    mock.opts.redirectUri = `${mock.origin}/relay`;
    const op = { kind: 'operator' as const, clientId, operator: 'test', dynamicRegistration: false };
    const src = await connect(dir, mock.fhirBase, op, browser, { name: 'Test Hospital', port: 0, relay: `${mock.origin}/relay` });
    expect(mock.stats.scopes[0].split(' ')).not.toContain('patient/Location.read');
    expect(mock.stats.scopes[0].split(' ')).toContain('patient/Observation.read');
    expire(src.key);
    expect(await accessToken(dir, src)).toMatch(/^at-/);
    expect(mock.stats.refreshes).toBe(1);
    expect(loadSecret<Tokens>(dir, src.key)!.patient).toBe('synthetic-patient-1'); // the mock's refresh reply has no patient
  });
});
