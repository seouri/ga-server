// SMART standalone launch: PKCE S256 + state, rotating refresh tokens; private_key_jwt (RS384) for the install's own app, or a public
// operator client that registers itself per install (dynamic client registration) and then uses the jwt-bearer grant.
import { randomBytes } from 'node:crypto';
import { closeSync, openSync, renameSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import * as oidc from 'openid-client';
import { GaError } from '../config.ts';
import { deleteSecret, loadSecret, readApp, readSources, saveSecret, signingKey, writeSources } from './store.ts';
import { encodeState } from '../../relay/relay.js';
import { jwtBearerGrant, newKey, register } from './dcr.ts';
import type { JWK } from 'jose';
import type { SourceRec } from './store.ts';
import type { SyncResult } from './sync.ts';
import { sha256 as hash } from '../identity.ts';

// own: the install's registered app (app.json), private_key_jwt. operator: a shared public app, signed in through the operator's relay page.
export type Client = { kind: 'own'; clientId: string } | { kind: 'operator'; clientId: string; operator: string; dynamicRegistration: boolean };

export type Tokens = { access_token: string; refresh_token?: string; expires_at: number; patient: string; scope?: string };

// No openid/fhirUser: GA never uses the id_token, and openid-client validates one on every refresh (a malformed one breaks sync).
// Epic grants no wildcard (patient/*.read came back as only "launch/patient offline_access"), so each type is named;
// keep in step with the API list in docs/epic-setup.md.
const READ_TYPES = ['AllergyIntolerance', 'Binary', 'CarePlan', 'CareTeam', 'Condition', 'Device', 'DiagnosticReport', 'DocumentReference',
  'Encounter', 'Goal', 'Immunization', 'Location', 'Medication', 'MedicationRequest', 'Observation', 'Organization', 'Patient',
  'Practitioner', 'PractitionerRole', 'Procedure', 'Provenance', 'ServiceRequest'];
export const SCOPE = ['offline_access', 'launch/patient', ...READ_TYPES.map((t) => `patient/${t}.read`)].join(' ');

// GA's scope minus the patient scopes a server does not advertise: Oracle Health lists its patient scopes and lacks some of
// GA's types. A server that lists none (Epic), or a patient/* wildcard, gets the full list.
export function scopeFor(smart: { scopes_supported?: unknown }): string {
  const offered = Array.isArray(smart.scopes_supported) ? (smart.scopes_supported as unknown[]).filter((s): s is string => typeof s === 'string') : [];
  if (!offered.some((s) => s.startsWith('patient/')) || offered.some((s) => /^patient\/\*\./.test(s))) return SCOPE; // none listed, or a wildcard
  // Per type, the v1 form if listed, else SMART v2 read-and-search; never a write scope.
  const pick = (s: string) => (s.startsWith('patient/') ? [s, s.replace(/\.read$/, '.rs')].find((f) => offered.includes(f)) : s);
  return SCOPE.split(' ').map(pick).filter(Boolean).join(' ');
}

export const sourceKey = (fhirBase: string): string => new URL(fhirBase).hostname.toLowerCase().replaceAll('.', '-');
const trimmed = (fhirBase: string): string => {
  const u = new URL(fhirBase);
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
};
// One portal however its address is written: the host's case and a final / do not matter.
export const sameBase = (a: string, b: string): boolean => trimmed(a).toLowerCase() === trimmed(b).toLowerCase();
// A FHIR base's source key: the saved source's at that address; else the host (sourceKey), unless another address on that host
// holds it (a shared Epic host): then the host plus a hash of the address, as the Apple Health import keys a second tenant.
export function keyFor(fhirBase: string, sources: SourceRec[]): string {
  const saved = sources.find((s) => sameBase(s.fhirBase, fhirBase));
  if (saved) return saved.key;
  const host = sourceKey(fhirBase);
  return sources.some((s) => s.key === host) ? `${host}-${hash(trimmed(fhirBase)).slice(0, 8)}` : host;
}

const isLocal = (u: string): boolean => ['127.0.0.1', 'localhost'].includes(new URL(u).hostname);

// Never put a token or response body in an error: the OAuth error code, else the library's fixed message plus its direct cause's message only.
const oauthError = (e: unknown, what: string): GaError => {
  if (e instanceof GaError) return e;
  const code = (e as { error?: unknown }).error;
  const cause = (e as Error).cause;
  const detail = cause instanceof Error ? `${(e as Error).message}: ${cause.message}` : (e as Error).message;
  return new GaError(`${what} failed: ${typeof code === 'string' ? code : detail}`);
};

const discoverFor = (dir: string, base: string, c: Client) => discover(dir, base, c.clientId, c.kind === 'own' ? 'own' : 'public');

async function discover(dir: string, fhirBase: string, clientId: string, kind: 'own' | 'public' = 'own'): Promise<{ config: oidc.Configuration; smart: oidc.ServerMetadata }> {
  const base = fhirBase.replace(/\/+$/, '');
  if (!base.startsWith('https://') && !isLocal(base)) throw new GaError('FHIR base must be https');
  const r = await fetch(`${base}/.well-known/smart-configuration`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) throw new GaError(`smart-configuration: HTTP ${r.status}`);
  const smart = (await r.json()) as oidc.ServerMetadata;
  if (typeof smart.token_endpoint !== 'string' || typeof smart.authorization_endpoint !== 'string') throw new GaError('smart-configuration lacks endpoints');
  const meta = { ...smart, issuer: smart.issuer ?? base }; // SMART configuration is not OIDC discovery; openid-client needs an issuer
  const tokenEndpoint = smart.token_endpoint;
  // SMART/Epic want aud = token endpoint, not the issuer the library defaults to, and a typ JWT header (the SMART sandbox rejects its absence).
  const auth = kind === 'public' ? oidc.None() : oidc.PrivateKeyJwt(
    await signingKey(dir),
    {
      [oidc.modifyAssertion]: (h, p) => {
        h.typ = 'JWT';
        p.aud = tokenEndpoint;
      },
    },
  );
  const config = new oidc.Configuration(meta, clientId, {}, auth);
  // Plain http only for a loopback server (tests); openid-client refuses it everywhere else.
  if (isLocal(base) && isLocal(tokenEndpoint) && isLocal(smart.authorization_endpoint)) oidc.allowInsecureRequests(config);
  return { config, smart };
}

const toTokens = (r: oidc.TokenEndpointResponse, prev?: Tokens): Tokens => {
  const patient = typeof r.patient === 'string' ? r.patient : prev?.patient;
  if (!patient) throw new GaError('token response lacks patient');
  return {
    access_token: r.access_token,
    refresh_token: r.refresh_token ?? prev?.refresh_token,
    expires_at: Date.now() + (r.expires_in ?? 300) * 1000, // shortcut: 5 min when the server omits expires_in
    patient,
    scope: r.scope ?? prev?.scope,
  };
};

// Waits for one GET /callback on 127.0.0.1 and answers the browser at once (the exchange happens after); resolves its query.
// "/" too: a Tailscale Funnel path mount may strip "/callback" before proxying here.
function listen(port: number): Promise<{ port: number; callback: Promise<string>; close: () => void }> {
  return new Promise((resolve, reject) => {
    let got: (search: string) => void;
    let fail: (e: Error) => void;
    const callback = new Promise<string>((res, rej) => {
      got = res;
      fail = rej;
    });
    callback.catch(() => {}); // the timeout may fire while open() is still running; connect awaits callback later
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', `http://localhost:${(server.address() as AddressInfo).port}`);
      if (req.method !== 'GET' || !['/callback', '/callback/', '/'].includes(u.pathname) || !u.searchParams.has('state')) {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' }).end('GA received the authorization. You can close this window.');
      got(u.search);
    });
    const timer = setTimeout(() => fail(new GaError('authorization timed out')), 10 * 60_000);
    const close = () => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    };
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ port: (server.address() as AddressInfo).port, callback, close }));
  });
}

// Code-for-token exchange shared by connect (localhost listener) and finishLogin (gateway): saves tokens, upserts sources.json.
// openid-client sends the callback URL's origin and path as redirect_uri, so rebuild it from the registered one.
async function exchange(
  dir: string,
  { config, smart }: { config: oidc.Configuration; smart: oidc.ServerMetadata },
  client: Client,
  base: string,
  redirectUri: string,
  search: string,
  verifier: string,
  state: string,
  name?: string,
): Promise<SourceRec> {
  const current = new URL(redirectUri);
  current.search = search;
  const r = await oidc.authorizationCodeGrant(config, current, { pkceCodeVerifier: verifier, expectedState: state }).catch((e: unknown) => {
    throw oauthError(e, 'authorization');
  });
  const sources = readSources(dir);
  const key = keyFor(base, sources);
  let t = toTokens(r);
  saveSecret(dir, key, t);
  const prev = sources.find((s) => s.key === key);
  let registration: SourceRec['registration'];
  let warning: string | undefined;
  if (client.kind === 'operator') {
    registration = { kind: 'public', clientId: client.clientId, operator: client.operator };
    if (client.dynamicRegistration) {
      let registered = false;
      try {
        // Epic does not advertise it: its endpoint is the token endpoint with /token replaced by /register.
        const endpoint = smart.registration_endpoint ?? smart.token_endpoint!.replace(/\/token$/, '/register');
        if (endpoint === smart.token_endpoint) throw new GaError('no_registration_endpoint');
        const { priv, pub } = await newKey();
        const id = await register(endpoint, t.access_token, client.clientId, pub);
        saveSecret(dir, `dcr-${key}`, priv);
        registration = { kind: 'dynamic', clientId: id, operator: client.operator };
        registered = true;
        // Epic revokes the sign-in token once the client registers: never keep it. Until the jwt-bearer token is saved it is stored expired.
        saveSecret(dir, key, { ...t, expires_at: 0 });
        await withLock(dir, key, async () => {
          t = toTokens((await jwtBearerGrant(smart.token_endpoint!, id, priv)) as oidc.TokenEndpointResponse, t);
          saveSecret(dir, key, t);
        });
      } catch (e) {
        const code = e instanceof GaError ? e.message : 'network_error';
        warning = registered ? `dynamic client registered, but its first token failed: ${code}; GA retries on the next sync, and if that fails too, sign in again` : `dynamic registration failed: ${code}`; // keep the public client
      }
    }
  }
  const rec: SourceRec = { ...prev, key, name: name ?? prev?.name ?? key, fhirBase: base, patient: t.patient };
  if (registration) rec.registration = registration;
  else delete rec.registration; // a reconnect with the install's own app replaces an earlier operator registration
  if (rec.registration?.kind !== 'dynamic') deleteSecret(dir, `dcr-${key}`); // an earlier per-install key could still mint tokens
  writeSources(dir, [...sources.filter((s) => s.key !== key), rec]);
  return warning ? { ...rec, warning } : rec;
}

const authUrl = async (config: oidc.Configuration, smart: oidc.ServerMetadata, base: string, redirectUri: string, state: string, verifier: string): Promise<URL> =>
  oidc.buildAuthorizationUrl(config, {
    redirect_uri: redirectUri,
    scope: scopeFor(smart),
    state,
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    aud: base,
  });

export async function connect(
  dir: string,
  fhirBase: string,
  client: Client,
  open: (url: string) => void | Promise<void>,
  opts: { name?: string; port?: number; relay?: string } = {},
): Promise<SourceRec> {
  const base = fhirBase.replace(/\/+$/, '');
  const d = await discoverFor(dir, base, client);
  const verifier = oidc.randomPKCECodeVerifier();
  const cb = await listen(opts.port ?? 8765);
  try {
    const local = `http://localhost:${cb.port}/callback`;
    // Through a relay the hospital redirects to the relay page, which forwards to the loopback address encoded in state.
    const redirectUri = opts.relay ?? local;
    const state = opts.relay ? encodeState(oidc.randomState(), `http://127.0.0.1:${cb.port}/callback`) : oidc.randomState();
    await open((await authUrl(d.config, d.smart, base, redirectUri, state, verifier)).href);
    return await exchange(dir, d, client, base, redirectUri, await cb.callback, verifier, state, opts.name);
  } finally {
    cb.close();
  }
}

// Login in two halves through encrypted files, so the process that receives the redirect (the gateway) need not be the one that started it.
export const pendingName = (state: string): string => `pending-${hash(state)}`;
export const resultName = (state: string): string => `result-${hash(state)}`;
export type LoginResult = { source: SourceRec; result: SyncResult } | { error: string; fhirBase: string };
type Pending = { verifier: string; state: string; fhirBase: string; client?: Client; clientId?: string; redirectUri: string; name?: string; expires: number }; // clientId: a file the previous version wrote
const LOGIN_TTL_MS = 10 * 60_000;

// With `destination` (the gateway's /callback), redirectUri is the operator's relay and state carries the destination.
export async function startLogin(dir: string, fhirBase: string, client: Client, redirectUri: string, name?: string, destination?: string): Promise<{ url: string; state: string }> {
  const base = fhirBase.replace(/\/+$/, '');
  const d = await discoverFor(dir, base, client);
  const verifier = oidc.randomPKCECodeVerifier();
  const state = destination ? encodeState(oidc.randomState(), destination) : oidc.randomState();
  const url = (await authUrl(d.config, d.smart, base, redirectUri, state, verifier)).href;
  const p: Pending = { verifier, state, fhirBase: base, client, redirectUri, name, expires: Date.now() + LOGIN_TTL_MS };
  saveSecret(dir, pendingName(state), p);
  return { url, state };
}

export async function finishLogin(dir: string, search: string, now: Date = new Date()): Promise<SourceRec> {
  const state = new URLSearchParams(search).get('state') ?? '';
  // Claim by rename before reading: of two concurrent callbacks with one state only one wins; single use even when expired or the exchange fails.
  const claimed = `claimed-${hash(state)}-${randomBytes(6).toString('hex')}`;
  try {
    renameSync(join(dir, 'tokens', `${pendingName(state)}.enc`), join(dir, 'tokens', `${claimed}.enc`));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new GaError('unknown_state');
    throw e;
  }
  const p = loadSecret<Pending>(dir, claimed);
  if (!p) throw new GaError('unknown_state');
  deleteSecret(dir, claimed);
  if (now.getTime() > p.expires) throw new GaError('login_expired');
  const client: Client = p.client ?? { kind: 'own', clientId: p.clientId! };
  const d = await discoverFor(dir, p.fhirBase, client);
  return exchange(dir, d, client, p.fhirBase, p.redirectUri, search, p.verifier, p.state, p.name);
}

// Polls for the result the gateway writes (completeLogin).
export async function waitForLogin(dir: string, state: string, timeoutMs = 600_000): Promise<SourceRec> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const r = loadSecret<LoginResult>(dir, resultName(state));
    if (r) {
      deleteSecret(dir, resultName(state));
      if ('error' in r) throw new GaError(r.error);
      return r.source;
    }
    if (Date.now() > end) throw new GaError('login not completed: the gateway must be running: docker compose up -d ga-gateway');
    await new Promise((res) => setTimeout(res, 500));
  }
}

// Exclusive per-source lock so two processes never spend the same rotating refresh token.
async function withLock<T>(dir: string, key: string, fn: () => Promise<T>): Promise<T> {
  const f = join(dir, `${key}.lock`);
  for (let i = 0; ; i++) {
    try {
      closeSync(openSync(f, 'wx'));
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(f).mtimeMs > 2 * 60_000) rmSync(f, { force: true }); // stale
      } catch {
        // lock vanished between open and stat: retry
      }
      if (i >= 300) throw new GaError('token refresh locked');
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  try {
    return await fn();
  } finally {
    rmSync(f, { force: true });
  }
}

const fresh = (t: Tokens): boolean => t.expires_at - Date.now() > 60_000;

export async function accessToken(dir: string, src: SourceRec): Promise<string> {
  const reg = src.registration;
  const clientId = reg?.clientId ?? readApp(dir).clientId;
  if (!clientId) throw new GaError('no_client_id');
  const t = loadSecret<Tokens>(dir, src.key);
  if (!t) throw new GaError('not_connected');
  if (fresh(t)) return t.access_token;
  // Network discovery stays outside the lock: a stall inside it could outlive the 2-min stale limit.
  const { config, smart } = await discover(dir, src.fhirBase, clientId, reg ? 'public' : 'own');
  return withLock(dir, src.key, async () => {
    const cur = loadSecret<Tokens>(dir, src.key) ?? t; // another process may have refreshed already
    if (fresh(cur)) return cur.access_token;
    let r: oidc.TokenEndpointResponse;
    if (reg?.kind === 'dynamic') {
      const priv = loadSecret<JWK>(dir, `dcr-${src.key}`);
      if (!priv) throw new GaError('invalid_grant');
      const j = await jwtBearerGrant(smart.token_endpoint!, clientId, priv).catch((e: unknown) => {
        const m = e instanceof GaError ? e.message : '';
        throw m === 'invalid_client' || m === 'invalid_grant' ? new GaError('invalid_grant') : oauthError(e, 'token refresh');
      });
      r = j as oidc.TokenEndpointResponse;
    } else {
      if (!cur.refresh_token) throw new GaError(reg ? 'invalid_grant' : 'no_refresh_token'); // a public client without one (Epic) must sign in again
      r = await oidc.refreshTokenGrant(config, cur.refresh_token).catch((e: unknown) => {
        throw (e as { error?: unknown }).error === 'invalid_grant' ? new GaError('invalid_grant') : oauthError(e, 'token refresh');
      });
    }
    const next = toTokens(r, cur);
    saveSecret(dir, src.key, next); // persist the rotated refresh token before anyone uses the access token
    return next.access_token;
  });
}
