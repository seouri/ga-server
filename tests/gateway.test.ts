import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { GaError } from '../src/config.ts';
import { createGateway } from '../src/gateway/server.ts';
import { createProvider } from '../src/gateway/oauth.ts';
import { enrollLink, ownerCookie } from '../src/gateway/passkey.ts';
import { readJson, writeJson } from '../src/gateway/store.ts';
import { newCalendarToken, revokeCalendar } from '../src/calendar.ts';
import { newUpload, uploadPath } from '../src/gateway/uploads.ts';
import { previewLink } from '../src/confirm.ts';

const PUBLIC = 'https://ga.example.ts.net';
const RESOURCE = `${PUBLIC}/mcp`;
const WWW = `Bearer resource_metadata="${PUBLIC}/.well-known/oauth-protected-resource/mcp"`;
const META = { resource: RESOURCE, authorization_servers: [PUBLIC], scopes_supported: ['ga'], bearer_methods_supported: ['header'] };

let dir: string;
let server: Server;
let base: string;
let calls: { publicUrl: string; clientName: string }[];
let logins: string[];
let passkeyOk = false;
const calendarAgents: (string | undefined)[] = [];

let incoming: unknown[] = [];
let notifyNow = new Date(2026, 10, 7, 12);
const audits: string[] = [];
let toolsFail = false;
let oneTool = false;
let withNotify = true;
let storeUp = true;
let setupCode: string | undefined;
function start(publicUrl: string | null = PUBLIC): Promise<void> {
  server = createGateway({
    publicUrl: publicUrl ?? undefined,
    dir,
    tools: (remote) => {
      calls.push(remote);
      if (toolsFail) throw new Error('secret detail');
      const m = new McpServer({ name: 'fake', version: '0' });
      if (oneTool) m.registerTool('fake_tool', { description: 'x' }, async () => ({ content: [] }));
      return m;
    },
    share: { dir: join(dir, 'share'), load: async () => { throw new Error('unused'); }, log: async () => {}, fetchBinary: async () => { throw new Error('unused'); } },
    completeLogin: async (search) => {
      logins.push(search);
      const state = new URLSearchParams(search).get('state');
      if (state === 'nope') throw new GaError('unknown_state');
      if (state === 'old') throw new GaError('login_expired');
      if (state === 'bad') throw new GaError('token exchange failed: secret detail');
      return {};
    },
    verifyPasskey: async () => passkeyOk,
    storeHealthy: async () => storeUp,
    setupCode,
    notify: withNotify ? { dir: join(dir, 'notify'), now: () => notifyNow, client: { createResource: async (r: any) => { audits.push(r.entity[0].what.display + '|' + r.agent[0].who.display); return r; } } as never, onIncoming: async (m) => { incoming.push(m); } } : undefined,
    calendar: async (_id, ua) => { calendarAgents.push(ua); return 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'; },
  });
  return new Promise((ok) => server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; ok(); }));
}

beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'ga-gw-')); calls = []; logins = []; incoming = []; withNotify = true; notifyNow = new Date(2026, 10, 7, 12); audits.length = 0; passkeyOk = false; toolsFail = false; oneTool = false; storeUp = true; setupCode = undefined; });
afterEach(async () => { await new Promise((ok) => server?.close(ok)); rmSync(dir, { recursive: true, force: true }); });

// A second provider on the same directory mints tokens the gateway will find.
async function mint(o: { aud?: string; redirect?: string } = {}) {
  const p = createProvider({ publicUrl: PUBLIC, dir });
  const clientId = `c-${Math.random().toString(36).slice(2)}`;
  await p.Client.adapter.upsert(clientId, {
    client_id: clientId, client_id_issued_at: 1, redirect_uris: [o.redirect ?? 'https://claude.ai/api/mcp/auth_callback'],
    token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
  });
  const client = await p.Client.find(clientId);
  const at = new p.AccessToken({ client, accountId: 'owner', grantId: 'g1', scope: 'ga' });
  at.setAudience(o.aud ?? RESOURCE);
  return { p, clientId, token: (await at.save()) as string };
}

const initialize = (token?: string, ip = '198.51.100.1') =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-forwarded-for': ip,
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } }),
  });

async function expect401(r: Response) {
  expect(r.status).toBe(401);
  expect(r.headers.get('www-authenticate')).toBe(WWW);
}

test('a valid token runs the tools for the client app', async () => {
  await start();
  const { token } = await mint();
  const r = await initialize(token);
  expect(r.status).toBe(200);
  await r.text();
  expect(calls).toEqual([{ publicUrl: PUBLIC, clientName: 'claude.ai', dir, disconnect: expect.any(Function) }]);
  expect((await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } })).status).toBe(405);
});

// The store (ga-store, 127.0.0.1:8120) is never reachable through the one public service (/healthz is the gateway's own, tested below).
test('the gateway never proxies the FHIR store', async () => {
  for (const pub of [PUBLIC, null]) {
    await start(pub);
    for (const path of ['/fhir/R4/Patient', '/fhir/R4/', '/fhir']) {
      const r = await fetch(`${base}${path}`, { headers: { authorization: 'Bearer x' } });
      expect(r.status, path).toBe(404);
      expect(await r.text()).not.toContain('resourceType');
    }
    await new Promise((ok) => server.close(ok));
  }
});

test('bad bearer tokens get 401 and run nothing', async () => {
  await start();
  await expect401(await initialize());
  await expect401(await initialize('not-a-token'));
  await expect401(await initialize((await mint({ aud: 'https://other/mcp' })).token));

  const gone = await mint();
  await gone.p.Client.adapter.destroy(gone.clientId);
  await expect401(await initialize(gone.token));

  // Expired by its own exp, while the store still holds it.
  const old = await mint();
  const f = join(dir, 'oidc', 'AccessToken', `${createHash('sha256').update(old.token).digest('hex')}.json`);
  const e = JSON.parse(readFileSync(f, 'utf8'));
  e.payload.exp = Math.floor(Date.now() / 1000) - 10;
  writeFileSync(f, JSON.stringify(e));
  await expect401(await initialize(old.token));

  for (const m of ['GET', 'DELETE']) await expect401(await fetch(`${base}/mcp`, { method: m }));
  expect(calls).toEqual([]);
});

test('20 failed bearer attempts per IP, then 429; a valid token is never limited', async () => {
  await start();
  for (let i = 0; i < 20; i++) await expect401(await initialize('bad', '203.0.113.7'));
  expect((await initialize('bad', '203.0.113.7')).status).toBe(429);
  expect((await initialize('bad', '203.0.113.8')).status).toBe(401);
  // No token at all is a discovery probe, not a failed attempt.
  for (let i = 0; i < 25; i++) await expect401(await initialize(undefined, '203.0.113.9'));
  const { token } = await mint();
  const r = await initialize(token, '203.0.113.7');
  expect(r.status).toBe(200);
  await r.text();
});

// A chat app back after an idle hour presents its expired token: 401 (so it refreshes), never 429, and not counted.
test('an expired token of ours gets 401 even after junk tokens from its IP, and is not counted', async () => {
  await start();
  const old = await mint();
  // An hour later, as the store sees it: the token's exp and the adapter's own expiry both moved back an hour.
  const f = join(dir, 'oidc', 'AccessToken', `${createHash('sha256').update(old.token).digest('hex')}.json`);
  const e = JSON.parse(readFileSync(f, 'utf8'));
  e.payload.exp -= 3601;
  e.expiresAt -= 3601_000;
  writeFileSync(f, JSON.stringify(e));
  for (let i = 0; i < 20; i++) await expect401(await initialize('bad', '203.0.113.7'));
  for (let i = 0; i < 5; i++) {
    const r = await initialize(old.token, '203.0.113.7');
    await expect401(r);
    expect(await r.json()).toEqual({ error: 'invalid_token' });
  }
  for (let i = 0; i < 25; i++) await expect401(await initialize(old.token, '203.0.113.10'));
  await expect401(await initialize('bad', '203.0.113.10'));
  expect(calls).toEqual([]);
});

test('protected resource metadata is exact', async () => {
  await start();
  for (const p of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-protected-resource']) {
    const r = await fetch(base + p);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual(META);
  }
});

test('the provider sees the public host whatever the request says', async () => {
  await start();
  const r = await fetch(`${base}/.well-known/oauth-authorization-server`, { headers: { 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' } });
  const m = await r.json();
  expect(m.issuer).toBe(PUBLIC);
  expect(m.authorization_endpoint).toBe(`${PUBLIC}/auth`);
  expect(m.registration_endpoint).toBe(`${PUBLIC}/reg`);
});

// koa (under oidc-provider) trusts a Host carrying URL delimiters (GHSA-hmmp-q352-cg4j, no fixed version): the gateway replaces Host.
test('a forged Host header never reaches the provider', async () => {
  await start();
  for (const host of ['evil.example', 'evil.example/x', 'evil.example\\@ga.example', 'evil.example?.ga.example']) {
    const body = await new Promise<string>((ok, no) => http.get(`${base}/.well-known/oauth-authorization-server`, { headers: { host } }, (res) => {
      let b = ''; res.on('data', (c) => (b += c)); res.on('end', () => ok(b));
    }).on('error', no));
    expect(body).not.toContain('evil');
    expect(JSON.parse(body).issuer).toBe(PUBLIC);
  }
});

test('/callback: unknown or expired state 404, other failures generic, success page', async () => {
  await start();
  for (const s of ['nope', 'old']) {
    const r = await fetch(`${base}/callback?state=${s}&code=x`);
    expect(r.status).toBe(404);
    expect(await r.text()).toContain('This login link is no longer valid');
  }
  const bad = await fetch(`${base}/callback?state=bad`);
  expect(bad.status).toBe(400);
  expect(await bad.text()).not.toContain('secret detail');
  const ok = await fetch(`${base}/callback/?state=good&code=c`);
  expect(ok.status).toBe(200);
  expect(await ok.text()).toContain('GA received the authorization. You can close this window and return to your chat.');
  expect(logins.at(-1)).toBe('?state=good&code=c');
});

test('share pages, unknown paths and logout', async () => {
  await start();
  const s = await fetch(`${base}/s/badtoken`);
  expect(s.status).toBe(404);
  expect(await s.text()).toContain('This link is no longer active');
  const u = await fetch(`${base}/nope`);
  expect(u.status).toBe(404);
  expect(await u.text()).not.toContain('This link is no longer active');
  expect((await fetch(`${base}/session/end?post_logout_redirect_uri=https://evil.example`)).status).toBe(404);
});

test('interaction and enroll pages refuse strangers', async () => {
  await start();
  expect((await fetch(`${base}/interaction/abc`)).status).toBe(400);
  expect((await fetch(`${base}/interaction/abc/login`, { method: 'POST', body: '{}' })).status).toBe(400);
  expect((await fetch(`${base}/interaction/abc/consent`, { method: 'POST', body: 'decision=allow' })).status).toBe(400);
  const r = await fetch(`${base}/enroll/nope`);
  expect(r.status).toBe(404);
  expect(await r.text()).toContain('ga passkey link');
  expect((await fetch(`${base}/enroll/nope`, { method: 'POST', body: '{}' })).status).toBe(400);
});

test('the consent page names the redirect host, the registration age and warns', async () => {
  await start();
  const redirect = 'https://claude.ai/api/mcp/auth_callback';
  const reg = await (await fetch(`${base}/reg`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect] }) })).json();
  const q = new URLSearchParams({ client_id: reg.client_id, response_type: 'code', redirect_uri: redirect, scope: 'ga', resource: RESOURCE, code_challenge: 'x'.repeat(43), code_challenge_method: 'S256' });
  const jar = new Map<string, string>([['ga_owner', ownerCookie(dir).split(';')[0].slice(9)]]); // signed in: login skipped, consent shown
  let url = `${base}/auth?${q}`;
  let html = '';
  for (let i = 0; i < 6 && !html; i++) {
    const r = await fetch(url, { redirect: 'manual', headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const k = kv.slice(0, kv.indexOf('=')); jar.set(k, kv.slice(k.length + 1)); }
    const loc = r.headers.get('location');
    if (loc) url = base + new URL(loc, base).pathname + new URL(loc, base).search;
    else html = await r.text();
  }
  expect(html).toContain('claude.ai wants to use your GA record');
  expect(html).toContain('Access goes to <strong>claude.ai</strong>');
  expect(html).toContain('registered with GA 0 minutes ago');
  expect(html).toContain('Only allow if you just clicked Connect in this app.');
});

test('a valid enroll link shows the registration page and keeps its token', async () => {
  await start();
  const link = enrollLink(dir, PUBLIC);
  const path = new URL(link).pathname;
  for (let i = 0; i < 2; i++) {
    const r = await fetch(base + path);
    expect(r.status).toBe(200);
    const csp = r.headers.get('content-security-policy')!;
    const nonce = /script-src 'nonce-([^']+)'/.exec(csp)?.[1];
    expect(nonce).toBeTruthy();
    const html = await r.text();
    expect(html).toContain(`<script nonce="${nonce}">`);
    expect(html).toContain('parseCreationOptionsFromJSON');
  }
  // A forged registration does not burn the link.
  expect((await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"x"}' })).status).toBe(400);
  expect((await fetch(base + path)).status).toBe(200);
});

test('without a public URL only share pages and /callback exist', async () => {
  await start(null);
  expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(404);
  expect((await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).status).toBe(404);
  expect((await fetch(`${base}/s/badtoken`)).status).toBe(404);
  expect((await fetch(`${base}/callback?state=good`)).status).toBe(200);
});

test('registration requests are limited per IP; authorization requests only far above an owner\'s sign-ins', async () => {
  await start();
  const h = { 'x-forwarded-for': '203.0.113.20' };
  for (let i = 0; i < 300; i++) expect((await fetch(`${base}/auth`, { headers: h, redirect: 'manual' })).status).not.toBe(429);
  expect((await fetch(`${base}/auth`, { headers: h, redirect: 'manual' })).status).toBe(429);
  for (let i = 0; i < 20; i++) expect((await fetch(`${base}/reg`, { method: 'POST', headers: h, body: '{}' })).status).not.toBe(429);
  expect((await fetch(`${base}/reg`, { method: 'POST', headers: h, body: '{}' })).status).toBe(429);
});

test('upload links: passkey first, owner POST stores once, strangers store nothing', async () => {
  await start();
  writeJson(dir, 'passkeys.json', [{ id: 'AAAA', publicKey: 'AAAA', counter: 0 }]);
  const bad = await fetch(`${base}/upload/nope`);
  expect(bad.status).toBe(404);
  expect(await bad.text()).toContain('This upload link is no longer valid');

  const u = newUpload(dir, PUBLIC);
  const path = `/upload/${u.token}`;
  const post = (cookie = '', name = 'lab report.pdf') =>
    fetch(`${base}${path}?name=${encodeURIComponent(name)}`, { method: 'POST', headers: { cookie }, body: '%PDF-1.4 synthetic' });
  // Not signed in: the passkey page, and a POST stores nothing and keeps the link.
  const page = await fetch(base + path);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('Sign in with passkey');
  expect((await post()).status).toBe(403);
  expect(existsSync(join(dir, 'uploads'))).toBe(false);

  const login = () => fetch(`${base}${path}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"AAAA"}' });
  expect((await login()).status).toBe(400);
  await fetch(base + path);
  passkeyOk = true;
  const signed = await login();
  expect(signed.status).toBe(200);
  expect(await signed.json()).toEqual({ redirect: path });
  const cookie = signed.headers.getSetCookie()[0].split(';')[0];
  expect((await login()).status).toBe(400); // the challenge was single use

  const picker = await fetch(base + path, { headers: { cookie } });
  const nonce = /script-src 'nonce-([^']+)'/.exec(picker.headers.get('content-security-policy')!)?.[1];
  expect(await picker.text()).toContain(`<script nonce="${nonce}">`);
  const ok = await post(cookie);
  expect(ok.status).toBe(200);
  const { fileId } = await ok.json();
  expect(fileId).toBe(u.fileId);
  expect(readFileSync(uploadPath(dir, fileId), 'utf8')).toBe('%PDF-1.4 synthetic');
  expect(uploadPath(dir, fileId).endsWith('/lab_report.pdf')).toBe(true);
  // Used: refused, nothing more stored.
  expect((await post(cookie)).status).toBe(404);
  expect(readdirSync(join(dir, 'uploads'))).toEqual([fileId]);
});

test('confirm links: only the signed-in owner sees the preview and confirms; GET never uses the code', async () => {
  await start();
  writeJson(dir, 'passkeys.json', [{ id: 'AAAA', publicKey: 'AAAA', counter: 0 }]);
  let runs = 0;
  const { confirmUrl } = previewLink(PUBLIC, { title: 'Create a share link', view: { label: '<b>Mom</b>', scope: 'labs' }, run: async () => (runs++, { done: 'Share created.', link: `${PUBLIC}/s/tok` }) });
  const path = new URL(confirmUrl).pathname;
  const post = (cookie = '') => fetch(base + path, { method: 'POST', headers: { cookie }, body: '' });

  expect((await fetch(`${base}/confirm/${'x'.repeat(43)}`)).status).toBe(404);
  // A stranger (or the agent) gets the passkey page, and its POST runs nothing.
  expect(await (await fetch(base + path)).text()).toContain('Sign in with passkey');
  expect(await (await post()).text()).toContain('Sign in with passkey');
  expect(runs).toBe(0);

  passkeyOk = true;
  const signed = await fetch(`${base}${path}/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"id":"AAAA"}' });
  expect(await signed.json()).toEqual({ redirect: path });
  const cookie = signed.headers.getSetCookie()[0].split(';')[0];
  const page = await (await fetch(base + path, { headers: { cookie } })).text();
  expect(page).toContain('&lt;b&gt;Mom&lt;/b&gt;');
  expect(page).toContain(`<form method="post" action="${path}">`);
  expect(runs).toBe(0);

  const ok = await post(cookie);
  expect(ok.status).toBe(200);
  const done = await ok.text();
  expect(done).toContain('Share created.');
  expect(done).toContain(`${PUBLIC}/s/tok`);
  expect(runs).toBe(1);
  expect((await post(cookie)).status).toBe(404); // single use
  expect(runs).toBe(1);
});

test('an upload over 2 GB is refused with 413 before the link is used', async () => {
  await start();
  const u = newUpload(dir, PUBLIC);
  const status = await new Promise<number>((ok, fail) => {
    const r = http.request(`${base}/upload/${u.token}`, { method: 'POST', headers: { cookie: ownerCookie(dir).split(';')[0], 'content-length': String(2 * 1024 ** 3 + 1) } }, (res) => {
      res.resume();
      ok(res.statusCode!);
    });
    r.on('error', fail);
    r.write('x');
  });
  expect(status).toBe(413);
  expect(existsSync(join(dir, 'uploads'))).toBe(false);
});

test('calendar link: valid token serves the feed, a wrong or revoked one is 404, and it needs remote access', async () => {
  await start();
  const token = newCalendarToken(dir);
  const ok = await fetch(`${base}/cal/${token}.ics`, { headers: { 'user-agent': 'Google-Calendar-Importer' } });
  expect(ok.status).toBe(200);
  expect(ok.headers.get('content-type')).toMatch(/^text\/calendar/);
  expect(await ok.text()).toContain('BEGIN:VCALENDAR');
  expect((await fetch(`${base}/cal/${token}.ics`, { method: 'HEAD' })).status).toBe(200);
  expect(calendarAgents).toEqual(['Google-Calendar-Importer']); // the fetching app is passed on for the access log; HEAD builds nothing
  expect((await fetch(`${base}/cal/${'x'.repeat(43)}.ics`)).status).toBe(404);
  newCalendarToken(dir); // a new link replaces the old one
  expect((await fetch(`${base}/cal/${token}.ics`)).status).toBe(404);
  const t2 = newCalendarToken(dir);
  revokeCalendar(dir);
  expect((await fetch(`${base}/cal/${t2}.ics`)).status).toBe(404);
  server.close();
  await start(null);
  expect((await fetch(`${base}/cal/${newCalendarToken(dir)}.ics`)).status).toBe(404);
});

// The iMessage bridge exchange: a bearer token is the only gate on a public route.
const TOKEN = 'a'.repeat(43);
const exchange = (body: unknown, token: string | null = TOKEN, method = 'POST') =>
  fetch(`${base}/notify/exchange`, { method, headers: token ? { Authorization: `Bearer ${token}` } : {}, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined });
const empty = { incoming: [], sent: [], failed: [] };

test('notify exchange: no or wrong token is 401 and the outbox is untouched', async () => {
  const { enqueue, pending } = await import('../src/notify/outbox.ts');
  const nd = join(dir, 'notify');
  mkdirSync(nd, { recursive: true }); writeFileSync(join(nd, 'token'), TOKEN);
  enqueue(nd, { id: 'm1', text: 'hi', kind: 'result', keys: [] });
  await start();
  for (const t of [null, 'b'.repeat(43), 'short']) expect((await exchange({ ...empty, sent: ['m1'] }, t)).status).toBe(401);
  expect(pending(nd)).toHaveLength(1);
  expect((await exchange(empty, null, 'GET')).status).toBe(401);
  expect((await exchange(empty, TOKEN, 'GET')).status).toBe(405);
});

test('notify exchange: right token returns pending, acked ids are gone next call, failures stay', async () => {
  const { enqueue, pending } = await import('../src/notify/outbox.ts');
  const nd = join(dir, 'notify');
  mkdirSync(nd, { recursive: true }); writeFileSync(join(nd, 'token'), TOKEN);
  enqueue(nd, { id: 'm1', text: 'one', kind: 'result', keys: [] });
  enqueue(nd, { id: 'm2', text: 'two', kind: 'digest', keys: [] });
  await start();
  const r = await exchange({ incoming: [{ from: '+1', text: 'hello', at: 'x' }], sent: [], failed: [] });
  expect(r.status).toBe(200);
  expect(await r.json()).toEqual({ outgoing: [{ id: 'm1', text: 'one' }, { id: 'm2', text: 'two' }] });
  await new Promise((ok) => setTimeout(ok, 20));
  expect(incoming).toEqual([{ from: '+1', text: 'hello', at: 'x' }]);
  const r2 = await exchange({ incoming: [], sent: ['m1'], failed: [{ id: 'm2', error: 'down' }] });
  expect(await r2.json()).toEqual({ outgoing: [{ id: 'm2', text: 'two' }] });
  expect(pending(nd).map((o) => o.id)).toEqual(['m2']);
});

test('notify exchange: body over 64 KB is 413, not configured is 404', async () => {
  mkdirSync(join(dir, 'notify'), { recursive: true }); writeFileSync(join(dir, 'notify', 'token'), TOKEN);
  await start();
  expect((await exchange('x'.repeat(65 * 1024))).status).toBe(413);
  await new Promise((ok) => server.close(ok));
  withNotify = false;
  await start();
  expect((await exchange(empty)).status).toBe(404);
});

test('notify exchange: results and digests wait through sleep hours, replies do not; acks are logged by kind only', async () => {
  const { enqueue } = await import('../src/notify/outbox.ts');
  const nd = join(dir, 'notify');
  mkdirSync(nd, { recursive: true }); writeFileSync(join(nd, 'token'), TOKEN);
  writeJson(nd, 'settings.json', { to: '+1', digestAt: '09:00', sleep: ['22:00', '07:00'], setupAt: '2026-11-01T00:00:00.000Z' });
  enqueue(nd, { id: 'r1', text: 'secret result text', kind: 'result', keys: [] });
  enqueue(nd, { id: 'p1', text: 'reply', kind: 'reply', keys: [] });
  await start();
  notifyNow = new Date(2026, 10, 7, 23);
  expect(await (await exchange(empty)).json()).toEqual({ outgoing: [{ id: 'p1', text: 'reply' }] });
  notifyNow = new Date(2026, 10, 8, 7);
  expect(((await (await exchange(empty)).json()) as any).outgoing.map((o: any) => o.id)).toEqual(['r1', 'p1']);
  await exchange({ ...empty, sent: ['r1'] });
  await new Promise((ok) => setTimeout(ok, 20));
  expect(audits).toEqual(['sent result|iMessage']);
});

test('healthz: 200 ok while the store answers, 503 when not, with or without a public URL; GET only', async () => {
  for (const url of [PUBLIC, null]) {
    await start(url);
    const r = await fetch(`${base}/healthz`);
    expect([r.status, await r.text(), r.headers.get('content-type')]).toEqual([200, 'ok', expect.stringContaining('text/plain')]);
    storeUp = false;
    const down = await fetch(`${base}/healthz`);
    expect([down.status, await down.text()]).toEqual([503, 'store not answering']);
    storeUp = true;
    expect((await fetch(`${base}/healthz`, { method: 'HEAD' })).status).toBe(405);
    expect((await fetch(`${base}/healthz`, { method: 'POST' })).status).toBe(405);
    await new Promise((ok) => server.close(ok));
  }
});

const CODE = 'correct horse battery';
const setup = (code: string, ip = '198.51.100.1') =>
  fetch(`${base}/setup`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': ip }, body: JSON.stringify({ code }) });

test('setup code: the right code leads to the enroll page, and the code is never logged', async () => {
  const logged: string[] = [];
  const spies = (['log', 'error', 'warn'] as const).map((k) => vi.spyOn(console, k).mockImplementation((...a: unknown[]) => { logged.push(a.join(' ')); }));
  setupCode = CODE;
  await start();
  const page = await fetch(`${base}/`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('Setup code');
  const wrong = await setup('wrong code entirely');
  expect([wrong.status, (await wrong.json()).done]).toEqual([400, 'That setup code is not right.']);
  const ok = await setup(CODE);
  expect(ok.status).toBe(200);
  const { redirect } = await ok.json();
  expect(redirect).toMatch(/^\/enroll\/[A-Za-z0-9_-]+$/);
  expect((await fetch(`${base}${redirect}`)).status).toBe(200);
  spies.forEach((s) => s.mockRestore());
  expect(logged.join('\n')).not.toContain(CODE);
});

test('setup code: 10 attempts an hour in all, from any address, even with the right code', async () => {
  setupCode = CODE;
  await start();
  for (let i = 0; i < 10; i++) expect((await setup('wrong code entirely', `198.51.100.${i}`)).status).toBe(400);
  const r = await setup(CODE, '203.0.113.9');
  expect(r.status).toBe(429);
  expect(await r.json()).toEqual({ done: 'Too many tries. Wait an hour, then try again.' });
});

test('setup code: the 10 tries count the last 60 minutes, and a restart does not reset them', async () => {
  setupCode = CODE;
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const t0 = Date.now();
    await start();
    expect((await setup('wrong code entirely')).status).toBe(400);
    vi.setSystemTime(t0 + 59 * 60_000);
    for (let i = 0; i < 9; i++) expect((await setup('wrong code entirely')).status).toBe(400);
    await new Promise((ok) => server.close(ok));
    await start(); // a restart
    expect((await setup(CODE)).status).toBe(429);
    vi.setSystemTime(t0 + 61 * 60_000); // the first try is over an hour old; the nine are not
    expect((await setup('wrong code entirely')).status).toBe(400);
    expect((await setup(CODE)).status).toBe(429);
  } finally {
    vi.useRealTimers();
  }
});

test('setup code: shorter than 12 characters is unavailable', async () => {
  setupCode = 'short';
  await start();
  expect(await (await fetch(`${base}/`)).text()).toContain('too short');
  expect((await setup('short')).status).toBe(404);
});

test('setup code: off once a passkey exists, and when none is set', async () => {
  setupCode = CODE;
  await start();
  writeJson(dir, 'passkeys.json', [{ id: 'AAAA', publicKey: 'AAAA', counter: 0 }]);
  expect((await fetch(`${base}/`)).status).toBe(404);
  expect((await setup(CODE)).status).toBe(404);
  await new Promise((ok) => server.close(ok));
  rmSync(join(dir, 'passkeys.json'));
  setupCode = undefined;
  await start();
  expect((await fetch(`${base}/`)).status).toBe(404);
  expect((await setup(CODE)).status).toBe(404);
});

test('setup code: its enroll token is refused once a passkey exists, and lasts 10 minutes', async () => {
  setupCode = CODE;
  await start();
  const { redirect } = await (await setup(CODE)).json();
  const [f] = readdirSync(join(dir, 'enroll'));
  const exp = Number(readFileSync(join(dir, 'enroll', f), 'utf8'));
  expect(exp - Date.now()).toBeLessThanOrEqual(10 * 60_000);
  expect((await fetch(`${base}${redirect}`)).status).toBe(200);
  writeJson(dir, 'passkeys.json', [{ id: 'AAAA', publicKey: 'AAAA', counter: 0 }]);
  expect((await fetch(`${base}${redirect}`)).status).toBe(404);
});

test('setup code: its enroll token stays first-sign-up only across a gateway restart', async () => {
  setupCode = CODE;
  await start();
  const { redirect } = await (await setup(CODE)).json();
  await new Promise((ok) => server.close(ok));
  await start();
  writeJson(dir, 'passkeys.json', [{ id: 'AAAA', publicKey: 'AAAA', counter: 0 }]);
  expect((await fetch(`${base}${redirect}`)).status).toBe(404);
});

test('OAuth failures are logged by reason, never with a token', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    const wrong = await mint({ aud: 'https://other/mcp' });
    await initialize('not-a-token');
    await initialize(wrong.token);
    await initialize(); // discovery, not a failure
    const r = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code&code=nope&client_id=nobody' });
    expect(r.status).toBeGreaterThanOrEqual(400);
    const lines = log.mock.calls.map((c) => c.join(' '));
    expect(lines).toContain('mcp: token refused (not issued by this GA: 11 characters)');
    expect(lines).toContain('mcp: token refused (wrong resource)');
    expect(lines.filter((l) => l.startsWith('mcp:'))).toHaveLength(2);
    expect(lines.some((l) => l.startsWith('oauth token request failed: invalid_client'))).toBe(true);
    expect(lines.join('\n')).not.toContain(wrong.token);
  } finally { log.mockRestore(); }
});

test('OAuth failure lines are capped at 100 an hour, so strangers cannot fill the disk', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    for (let i = 0; i < 60; i++) {
      await initialize('junk', `198.51.100.${i}`);
      await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code&code=nope&client_id=nobody' });
    }
    expect(log.mock.calls.filter((c) => /^(mcp:|oauth )/.test(String(c[0])))).toHaveLength(100);
  } finally { log.mockRestore(); }
});

test('an internal OAuth error is logged by its error type, without its message', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    const f = join(dir, 'oidc', 'Client', `${createHash('sha256').update('broken').digest('hex')}.json`);
    mkdirSync(join(dir, 'oidc', 'Client'), { recursive: true });
    writeFileSync(f, '{not json /secret/path');
    const r = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code&code=nope&client_id=broken' });
    expect(r.status).toBe(500);
    const lines = log.mock.calls.map((c) => c.join(' '));
    expect(lines).toContain('oauth server failed: SyntaxError');
    expect(lines.join('\n')).not.toContain('secret');
  } finally { log.mockRestore(); }
});

test('a token not in GA\'s format is told apart, by shape only', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    await initialize('eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln');
    const lines = log.mock.calls.map((c) => c.join(' '));
    expect(lines).toEqual(['mcp: token refused (not GA\'s format: 41 characters, 2 dots)']);
  } finally { log.mockRestore(); }
});

test('a token GA issues is logged with the app it went to, never the token', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    const { p, clientId } = await mint({ redirect: 'https://grok.com/connectors/oauth/callback' });
    const client = await p.Client.find(clientId);
    const grant = new p.Grant({ accountId: 'owner', clientId });
    grant.addOIDCScope('ga offline_access');
    grant.addResourceScope(RESOURCE, 'ga offline_access');
    const grantId = await grant.save();
    const rt = await new p.RefreshToken({ client, accountId: 'owner', grantId, scope: 'ga offline_access', resource: RESOURCE, gty: 'authorization_code' } as never).save();
    const r = await fetch(`${base}/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: rt, client_id: clientId, resource: RESOURCE }) });
    const t = await r.json();
    expect(r.status, JSON.stringify(t)).toBe(200);
    const lines = log.mock.calls.map((c) => c.join(' '));
    expect(lines).toEqual(['oauth token issued to Grok (refresh_token)']);
    expect(lines.join('\n')).not.toContain(t.access_token);
  } finally { log.mockRestore(); }
});

test('a header without the exact "Bearer " word says so, and still gives the shape', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    const a = 'a'.repeat(43);
    for (const h of [`bearer ${a}`, a, 'Bearer ', `Bearer  ${a}`, `Bearer\t${a}`]) {
      await fetch(`${base}/mcp`, { method: 'POST', headers: { authorization: h, 'x-forwarded-for': '198.51.100.9' } });
    }
    expect(log.mock.calls.map((c) => c.join(' '))).toEqual([
      'mcp: token refused (not GA\'s format: "bearer" instead of "Bearer", 43 characters, 0 dots)',
      'mcp: token refused (not GA\'s format: no "Bearer " prefix, 43 characters, 0 dots)',
      'mcp: token refused (not GA\'s format: empty token, 0 characters, 0 dots)',
      'mcp: token refused (not GA\'s format: not one space after Bearer, 43 characters, 0 dots)',
      'mcp: token refused (not GA\'s format: not one space after Bearer, 43 characters, 0 dots)',
    ]);
  } finally { log.mockRestore(); }
});

test('each accepted /mcp request is logged by app, method, status and time; never arguments or results', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    const { token } = await mint({ redirect: 'https://oauth-redirect.googleusercontent.com/r/x' });
    await (await initialize(token)).text();
    const call = (body: unknown) => fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then((r) => r.text());
    await call({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'lab_results', arguments: { name: 'secret-arg' } } });
    await fetch(`${base}/mcp`, { headers: { authorization: `Bearer ${token}` } });
    toolsFail = true;
    expect((await initialize(token)).status).toBe(500);
    const lines = log.mock.calls.map((c) => c.join(' '));
    expect(lines[0]).toMatch(/^mcp: Gemini app initialize → 200, \d+ ms$/);
    expect(lines[1]).toMatch(/^mcp: Gemini app tools\/call lab_results → 200 \(error -32601\), \d+ ms$/);
    expect(lines[2]).toMatch(/^mcp: Gemini app GET → 405, \d+ ms$/);
    expect(lines[3]).toBe('gateway error on /mcp: Error');
    expect(lines.join('\n')).not.toMatch(/secret|Bearer/);
  } finally { log.mockRestore(); }
});

test('the tool list line says how many tools GA sent', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    oneTool = true;
    await start();
    const { token } = await mint({ redirect: 'https://oauth-redirect.googleusercontent.com/r/x' });
    const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    expect(await r.text()).toContain('fake_tool');
    expect(log.mock.calls.map((c) => c.join(' '))).toEqual([expect.stringMatching(/^mcp: Gemini app tools\/list → 200 \(1 tools\), \d+ ms$/)]);
  } finally { log.mockRestore(); }
});

test('busy chat-app use never uses up the budget for failure lines', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    const { token } = await mint();
    for (let i = 0; i < 100; i++) await (await initialize(token)).text();
    await initialize('junk', '198.51.100.77');
    expect(log.mock.calls.map((c) => c.join(' '))).toContain('mcp: token refused (not issued by this GA: 4 characters)');
  } finally { log.mockRestore(); }
});

test('a method name that could forge or stretch a log line is logged as ?', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await start();
    const { token } = await mint();
    await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'x\nmcp: forged' }) })).text();
    const lines = log.mock.calls.map((c) => c.join(' '));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^mcp: claude\.ai \? → 200 \(error -32601\), \d+ ms$/);
  } finally { log.mockRestore(); }
});
