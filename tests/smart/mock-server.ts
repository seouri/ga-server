// Synthetic SMART on FHIR server for tests: 127.0.0.1, random port, no real data.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { destinationOf } from '../../relay/relay.js';
import { SignJWT, createLocalJWKSet, generateKeyPair, jwtVerify } from 'jose';
import type { JSONWebKeySet } from 'jose';

export type Handler = (req: IncomingMessage, res: ServerResponse, url: URL) => void | Promise<void>;

export type MockOpts = {
  clientId: string;
  jwks: { keys: object[] };
  patient?: string;
  noRefresh?: boolean; // fallback A: never issue a refresh token
  rotate?: boolean; // default true; false = refresh response omits refresh_token and the old one stays valid
  expiresIn?: number;
  redirectUri?: string; // a registered https redirect (Funnel) accepted besides http://localhost:<port>/callback
  // Return an RS256 id_token from the code exchange when `openid` was requested (iss = <origin>/oauth2), with `issuer` advertised or not.
  idToken?: 'advertised' | 'unadvertised';
  publicClient?: boolean; // token endpoint takes client_id with no assertion (a public client)
  // Dynamic client registration (field names as Epic's, see docs/superpowers/spikes/2026-12-11-epic-dcr.md): POST <registrationPath> with
  // the first access token as Bearer registers jwks and returns client_id 'dyn-1'; the jwt-bearer grant then verifies against those jwks.
  // The endpoint is NOT advertised (as Epic) unless registrationPath is given.
  dcr?: boolean;
  registrationPath?: string; // serve and advertise registration_endpoint here instead of the derived /oauth2/register
  rejectRegister?: boolean; // registration answers 400 invalid_request
  rejectJwtBearer?: boolean; // jwt-bearer answers 400 invalid_client
  scopesSupported?: string[]; // advertised scopes_supported instead of the default list
};

export type MockSmart = {
  origin: string;
  fhirBase: string;
  tokenEndpoint: string;
  opts: MockOpts;
  stats: { assertions: number; refreshes: number; reuse: number; rejected: string[]; scopes: string[]; redirects: string[]; registrations: number; jwtBearer: number }; // redirects: each authorize request's redirect_uri // scopes: each authorize request's scope
  currentRefresh: () => string | undefined;
  revokeAll: () => void;
  authorized: (req: IncomingMessage) => boolean; // bearer check for FHIR routes
  grant: () => string; // a valid access token without the OAuth dance (FHIR route tests)
  route: (path: string, h: Handler) => void; // add a route (exact pathname)
  onRequest?: (url: URL) => void; // test hook, runs before routing
  close: () => Promise<void>;
};

const json = (res: ServerResponse, status: number, body: unknown): void => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
};

const readBody = async (req: IncomingMessage): Promise<string> => {
  let s = '';
  for await (const c of req) s += c;
  return s;
};

export async function startMock(opts: MockOpts): Promise<MockSmart> {
  const routes = new Map<string, Handler>();
  const codes = new Map<string, { challenge: string; redirect: string; openid: boolean }>();
  const validRefresh = new Set<string>();
  const usedRefresh = new Set<string>();
  const access = new Set<string>();
  const jtis = new Set<string>();
  const patient = opts.patient ?? 'synthetic-patient-1';
  const keySet = createLocalJWKSet(opts.jwks as JSONWebKeySet);
  const kids = new Set(opts.jwks.keys.map((k) => (k as { kid?: string }).kid));
  let latest: string | undefined;
  let dynKeys: ReturnType<typeof createLocalJWKSet> | undefined;
  let dynKids = new Set<string | undefined>();
  const DYN = 'dyn-1';
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', m.origin);
    m.onRequest?.(url);
    const h = routes.get(url.pathname);
    if (!h) return json(res, 404, { error: 'not_found' });
    Promise.resolve(h(req, res, url)).catch(() => json(res, 500, { error: 'server_error' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const m: MockSmart = {
    origin,
    fhirBase: `${origin}/fhir`,
    tokenEndpoint: `${origin}/oauth2/token`,
    opts,
    stats: { assertions: 0, refreshes: 0, reuse: 0, rejected: [], scopes: [], redirects: [], registrations: 0, jwtBearer: 0 },
    currentRefresh: () => latest,
    revokeAll: () => {
      validRefresh.clear();
      access.clear();
    },
    authorized: (req) => access.has((req.headers.authorization ?? '').replace(/^Bearer /, '')),
    grant: () => {
      const at = `at-${randomUUID()}`;
      access.add(at);
      return at;
    },
    route: (path, h) => void routes.set(path, h),
    close: () => new Promise((r) => server.close(() => r())),
  };

  const idKey = (await generateKeyPair('RS256')).privateKey;
  const issuer = `${origin}/oauth2`;
  const issue = async (res: ServerResponse, withPatient: boolean, newRefresh: boolean, openid = false): Promise<void> => {
    const at = `at-${randomUUID()}`;
    access.add(at);
    const body: Record<string, unknown> = { access_token: at, token_type: 'Bearer', expires_in: opts.expiresIn ?? 3600, scope: 'patient/*.read offline_access' };
    if (withPatient) body.patient = patient;
    if (withPatient && openid && opts.idToken) {
      body.id_token = await new SignJWT({ fhirUser: `${m.fhirBase}/Patient/${patient}` })
        .setProtectedHeader({ alg: 'RS256' })
        .setIssuer(issuer)
        .setAudience(opts.clientId)
        .setSubject(patient)
        .setIssuedAt()
        .setExpirationTime('5m')
        .sign(idKey);
    }
    if (newRefresh && !opts.noRefresh) {
      latest = `rt-${randomUUID()}`;
      validRefresh.add(latest);
      body.refresh_token = latest;
    }
    json(res, 200, body);
  };
  const reject = (res: ServerResponse, error: string, why: string): void => {
    m.stats.rejected.push(why);
    json(res, 400, { error });
  };

  m.route('/fhir/.well-known/smart-configuration', (_q, res) =>
    json(res, 200, {
      authorization_endpoint: `${origin}/oauth2/authorize`,
      token_endpoint: m.tokenEndpoint,
      token_endpoint_auth_methods_supported: ['private_key_jwt'],
      ...(opts.dcr && opts.registrationPath ? { registration_endpoint: `${origin}${opts.registrationPath}` } : {}),
      token_endpoint_auth_signing_alg_values_supported: ['RS384'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      scopes_supported: opts.scopesSupported ?? ['openid', 'fhirUser', 'launch/patient', 'offline_access', 'patient/*.read'],
      response_types_supported: ['code'],
      code_challenge_methods_supported: ['S256'],
      ...(opts.idToken === 'advertised' ? { issuer } : {}),
      capabilities: ['launch-standalone', 'client-confidential-asymmetric', 'permission-offline', 'permission-patient', 'context-standalone-patient'],
    }),
  );

  m.route('/oauth2/authorize', (_q, res, url) => {
    const p = url.searchParams;
    const redirect = p.get('redirect_uri') ?? '';
    const ok =
      p.get('client_id') === opts.clientId &&
      p.get('response_type') === 'code' &&
      p.get('code_challenge_method') === 'S256' &&
      p.get('aud') === m.fhirBase &&
      (/^http:\/\/localhost:\d+\/callback$/.test(redirect) || redirect === opts.redirectUri);
    if (!ok) return json(res, 400, { error: 'invalid_request' });
    const code = `code-${randomUUID()}`;
    m.stats.scopes.push(p.get('scope') ?? '');
    m.stats.redirects.push(redirect);
    codes.set(code, { challenge: p.get('code_challenge') ?? '', redirect, openid: (p.get('scope') ?? '').split(' ').includes('openid') });
    const to = new URL(redirect);
    to.searchParams.set('code', code);
    to.searchParams.set('state', p.get('state') ?? '');
    res.writeHead(302, { location: to.href });
    res.end();
  });

  // Relay page stand-in: forwards ?code&state to the destination encoded in state (what the real static relay does in the browser).
  m.route('/relay', (_q, res, url) => {
    const dest = destinationOf(url.searchParams.get('state') ?? '');
    if (!dest) return json(res, 400, { error: 'invalid_state' });
    res.writeHead(302, { location: dest + url.search });
    res.end();
  });

  if (opts.dcr) {
    m.route(opts.registrationPath ?? '/oauth2/register', async (req, res) => {
      const body = JSON.parse(await readBody(req)) as { software_id?: string; jwks?: { keys: { kid?: string }[] } };
      if (req.method !== 'POST' || !access.has((req.headers.authorization ?? '').replace(/^Bearer /, '')) || body.software_id !== opts.clientId || !body.jwks?.keys?.length) {
        return json(res, 401, { error: 'invalid_client' });
      }
      if (opts.rejectRegister) return json(res, 400, { error: 'invalid_request' });
      access.delete((req.headers.authorization ?? '').replace(/^Bearer /, '')); // as Epic: the sign-in token dies once the client registers
      dynKeys = createLocalJWKSet(body.jwks as JSONWebKeySet);
      dynKids = new Set(body.jwks.keys.map((k) => k.kid));
      m.stats.registrations++;
      json(res, 201, { client_id: DYN, software_id: body.software_id, jwks: body.jwks, token_endpoint_auth_method: 'private_key_jwt' });
    });
  }

  m.route('/oauth2/token', async (req, res) => {
    const p = new URLSearchParams(await readBody(req));
    if (p.get('grant_type') === 'urn:ietf:params:oauth:grant-type:jwt-bearer') {
      try {
        if (!opts.dcr || opts.rejectJwtBearer || !dynKeys || p.get('client_id') !== DYN || p.has('scope')) throw new Error('client');
        const { payload, protectedHeader } = await jwtVerify(p.get('assertion') ?? '', dynKeys, { algorithms: ['RS384'], audience: m.tokenEndpoint, issuer: DYN, subject: DYN });
        if (!protectedHeader.kid || !dynKids.has(protectedHeader.kid)) throw new Error('kid');
        if (!payload.jti || jtis.has(payload.jti) || !payload.iat || !payload.nbf || !payload.exp) throw new Error('jti');
        jtis.add(payload.jti);
      } catch (e) {
        return reject(res, 'invalid_client', `jwt-bearer: ${(e as Error).message}`);
      }
      m.stats.jwtBearer++;
      return issue(res, true, false); // as Epic: patient, no refresh token
    }
    if (opts.publicClient && !p.has('client_assertion')) {
      if (p.get('client_id') !== opts.clientId) return reject(res, 'invalid_client', 'public client id');
      if (p.get('grant_type') === 'authorization_code') {
        const c = codes.get(p.get('code') ?? '');
        codes.delete(p.get('code') ?? '');
        const verifier = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
        if (!c || c.challenge !== verifier || c.redirect !== p.get('redirect_uri')) return reject(res, 'invalid_grant', 'code');
        return issue(res, true, true, c.openid);
      }
      if (p.get('grant_type') === 'refresh_token') {
        const rt = p.get('refresh_token') ?? '';
        if (!validRefresh.has(rt)) return reject(res, 'invalid_grant', 'refresh unknown');
        m.stats.refreshes++;
        validRefresh.delete(rt);
        return issue(res, false, true);
      }
      return reject(res, 'unsupported_grant_type', 'grant');
    }
    try {
      if (p.get('client_assertion_type') !== 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer') throw new Error('assertion type');
      const { payload, protectedHeader } = await jwtVerify(p.get('client_assertion') ?? '', keySet, {
        algorithms: ['RS384'],
        audience: m.tokenEndpoint,
        issuer: opts.clientId,
        subject: opts.clientId,
      });
      if (!protectedHeader.kid || !kids.has(protectedHeader.kid)) throw new Error('kid');
      if (protectedHeader.typ !== 'JWT') throw new Error('typ'); // SMART Backend Services / Epic: typ JWT
      if (payload.aud !== m.tokenEndpoint) throw new Error('aud'); // exactly the token endpoint, not an array
      if (!payload.jti || jtis.has(payload.jti)) throw new Error('jti');
      jtis.add(payload.jti);
      m.stats.assertions++;
    } catch (e) {
      return reject(res, 'invalid_client', `assertion: ${(e as Error).message}`);
    }
    if (p.get('grant_type') === 'authorization_code') {
      const c = codes.get(p.get('code') ?? '');
      codes.delete(p.get('code') ?? '');
      const verifier = createHash('sha256').update(p.get('code_verifier') ?? '').digest('base64url');
      if (!c || c.challenge !== verifier || c.redirect !== p.get('redirect_uri')) return reject(res, 'invalid_grant', 'code');
      return issue(res, true, true, c.openid);
    }
    if (p.get('grant_type') === 'refresh_token') {
      const rt = p.get('refresh_token') ?? '';
      if (usedRefresh.has(rt)) {
        m.stats.reuse++;
        return reject(res, 'invalid_grant', 'refresh reuse');
      }
      if (!validRefresh.has(rt)) return reject(res, 'invalid_grant', 'refresh unknown');
      m.stats.refreshes++;
      const rotate = opts.rotate !== false;
      if (rotate) {
        validRefresh.delete(rt);
        usedRefresh.add(rt);
      }
      return issue(res, false, rotate); // refresh responses omit patient
    }
    reject(res, 'unsupported_grant_type', 'grant');
  });

  return m;
}

const FIX = new URL('../fixtures/smart/', import.meta.url);
const BIN_TYPES: Record<string, string> = { html: 'text/html', rtf: 'text/rtf', pdf: 'application/pdf', xml: 'application/xml' };
const PAGE = 2;
const REJECTED = new Set(['Observation|exam', 'Condition|health-concern']); // Epic answers 400 for categories it doesn't support
const SEARCH_EXTRA = new Set(['patient', 'category', '_page']);

// Serves tests/fixtures/smart as an Epic-shaped FHIR R4 server: metadata, reads, patient searches (paged, PAGE per page,
// absolute next links, an OperationOutcome entry like Epic's), and Binary/<id> as raw bytes. Every route needs a bearer.
export function serveFixtures(m: MockSmart, opts: { noLastUpdated?: boolean } = {}): { requests: string[] } {
  const base = m.fhirBase;
  const fix = (f: string) => readFileSync(new URL(f, FIX), 'utf8').replaceAll('{{base}}', base);
  const db = (JSON.parse(fix('resources.json')) as { entry: { resource: { resourceType: string; id: string } & Record<string, unknown> }[] }).entry.map((e) => e.resource);
  if (opts.noLastUpdated) for (const r of db) delete (r.meta as { lastUpdated?: string } | undefined)?.lastUpdated; // as Epic serves notes and reports
  const requests: string[] = [];
  let served = 0;
  const guard = (h: Handler): Handler => (req, res, url) => {
    requests.push(url.pathname + url.search);
    if (!m.authorized(req)) return json(res, 401, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'login' }] });
    return h(req, res, url);
  };
  const cap = JSON.parse(fix('capability.json')) as { rest: { resource: { type: string }[] }[] };
  m.route('/fhir/metadata', guard((_q, res) => json(res, 200, cap)));
  for (const r of db) m.route(`/fhir/${r.resourceType}/${r.id}`, guard((_q, res) => json(res, 200, r)));
  const codes = (r: Record<string, unknown>) => JSON.stringify(r.category ?? []);
  const patientOf = (r: Record<string, unknown>) => ((r.subject ?? r.patient) as { reference?: string } | undefined)?.reference;
  for (const type of new Set([...db.map((r) => r.resourceType), ...cap.rest[0].resource.map((r) => r.type)])) {
    m.route(`/fhir/${type}`, guard((_q, res, url) => {
      const p = url.searchParams;
      const cat = p.get('category');
      if ([...p.keys()].some((k) => !SEARCH_EXTRA.has(k)) || !p.get('patient')) return json(res, 400, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'invalid' }] });
      if (cat && REJECTED.has(`${type}|${cat}`)) return json(res, 400, { resourceType: 'OperationOutcome', issue: [{ severity: 'error', code: 'not-supported' }] });
      const hits = db.filter((r) => r.resourceType === type && patientOf(r) === `Patient/${p.get('patient')}` && (!cat || codes(r).includes(`"${cat}"`)));
      const page = Number(p.get('_page') ?? '1');
      const next = new URL(url.href.replace(m.origin, base.replace(/\/fhir$/, '')));
      next.searchParams.set('_page', String(page + 1));
      json(res, 200, {
        resourceType: 'Bundle',
        type: 'searchset',
        total: hits.length,
        link: [{ relation: 'self', url: url.href }, ...(hits.length > page * PAGE ? [{ relation: 'next', url: next.href }] : [])],
        entry: [
          ...hits.slice((page - 1) * PAGE, page * PAGE).map((r) => ({ fullUrl: `${base}/${type}/${r.id}`, resource: r, search: { mode: 'match' } })),
          { resource: { resourceType: 'OperationOutcome', issue: [{ severity: 'information', code: 'informational' }] }, search: { mode: 'outcome' } },
        ],
      });
    }));
  }
  for (const f of readdirSync(new URL('binaries/', FIX))) {
    const [id, ext] = f.split('.');
    m.route(`/fhir/Binary/${id}`, guard((_q, res) => {
      res.writeHead(200, { 'content-type': BIN_TYPES[ext] });
      const bytes = readFileSync(new URL(`binaries/${f}`, FIX));
      // Like Epic's summary document, generated anew (new id, time, version) on every request.
      res.end(ext === 'xml' ? Buffer.concat([bytes, Buffer.from(`<!-- ${++served} -->\n`)]) : bytes);
    }));
  }
  return { requests };
}
