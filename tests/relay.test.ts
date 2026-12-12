// The static sign-in relay page's pure functions: state encoding, destination validation, forwarding.
import { expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { allowed, allowlist, arm, destinationOf, framed, encodeState, forwardUrl } from '../relay/relay.js';

test('the Send buttons start disabled and arm after a pause, so a double-click on another page cannot land on them', () => {
  const html = readFileSync(new URL('../relay/index.html', import.meta.url), 'utf8');
  expect(html).toMatch(/<button id="send" disabled>/);
  expect(html).toMatch(/<button id="always" disabled>/);
  const buttons = [{ disabled: true }, { disabled: true }];
  let later: (() => void) | undefined;
  let wait = 0;
  arm(buttons, (fn, ms) => { later = fn; wait = ms; });
  expect(buttons.every((b) => b.disabled)).toBe(true);
  expect(wait).toBeGreaterThanOrEqual(500);
  later!();
  expect(buttons.some((b) => b.disabled)).toBe(false);
});

test('state round trip', () => {
  for (const d of ['http://127.0.0.1:8765/callback', 'http://localhost:8765/callback', 'https://ga.example.net/callback']) {
    const s = encodeState('rand123', d);
    expect(s.startsWith('rand123.')).toBe(true);
    expect(destinationOf(s)).toBe(d);
  }
});

test('destinationOf refuses anything else', () => {
  const bad = ['javascript:alert(1)', 'data:text/html,x', 'http://evil.example/callback', 'https://x.example/other',
    'https://x.example/callback#f', 'https://u:p@x.example/callback', 'https://x.example/callback/../x', 'https://é.example/callback'];
  for (const d of bad) expect(destinationOf(encodeState('r', d)), d).toBeNull();
  expect(destinationOf('nodot')).toBeNull();
  expect(destinationOf('r.!!!not base64')).toBeNull();
  expect(destinationOf('')).toBeNull();
});

test('forwardUrl replaces the query in full', () => {
  expect(forwardUrl('https://ga.example.net/callback', '?code=c&state=s')).toBe('https://ga.example.net/callback?code=c&state=s');
  expect(forwardUrl('https://ga.example.net/callback', '?error=access_denied&state=s')).toBe('https://ga.example.net/callback?error=access_denied&state=s');
  expect(forwardUrl('https://ga.example.net/callback', '')).toBe('https://ga.example.net/callback');
});

test('allow.json patterns: * stays within one host label', () => {
  const p = ['https://*.example.org/callback'];
  expect(allowed('https://ga.example.org/callback', p)).toBe(true);
  expect(allowed('https://a.b.example.org/callback', p)).toBe(false);
  expect(allowed('https://ga.example.org.evil.net/callback', p)).toBe(false);
});

test('framed: a page whose top window is another window is framed', () => {
  const w = {};
  expect(framed({ top: w, self: w })).toBe(false);
  expect(framed({ top: {}, self: w })).toBe(true);
});

test('allowlist fails closed: only a 404 means none; anything else broken refuses everything', async () => {
  const res = (status: number, body: unknown) => async () => ({ ok: status === 200, status, json: async () => { if (body === 'bad') throw new Error('parse'); return body; } });
  expect(await allowlist(res(404, null))).toBeNull();
  expect(await allowlist(res(200, { patterns: ['https://*.example.org/callback'] }))).toEqual(['https://*.example.org/callback']);
  for (const body of ['bad', {}, { patterns: 'x' }, { patterns: [1] }, null]) expect(await allowlist(res(200, body)), String(body)).toEqual([]);
  expect(await allowlist(async () => { throw new Error('offline'); })).toEqual([]);
  expect(await allowlist(res(500, null))).toEqual([]);
});
