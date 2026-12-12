// The static sign-in relay page's pure functions: state encoding, destination validation, forwarding.
import { expect, test } from 'vitest';
import { readFileSync } from 'node:fs';
import { allowed, allowlist, arm, destinationOf, framed, encodeState, forwardUrl } from '../relay/relay.js';

// A fake window: timers run only when the test says, events fire on demand.
function fakeWindow() {
  const timers = new Map<number, { fn: () => void; ms: number }>();
  const handlers: Record<string, (() => void)[]> = {};
  let next = 1;
  return {
    timers,
    setTimeout: (fn: () => void, ms: number) => { timers.set(next, { fn, ms }); return next++; },
    clearTimeout: (id: number) => { timers.delete(id); },
    addEventListener: (type: string, fn: () => void) => { (handlers[type] ??= []).push(fn); },
    fire: (type: string) => { for (const fn of handlers[type] ?? []) fn(); },
    runTimers: () => { const all = [...timers.values()]; timers.clear(); for (const t of all) t.fn(); },
  };
}

test('the Send buttons start disabled and arm after a second, so a burst of clicks on another page cannot land on them', () => {
  const html = readFileSync(new URL('../relay/index.html', import.meta.url), 'utf8');
  expect(html).toMatch(/<button id="send" disabled>/);
  expect(html).toMatch(/<button id="always" disabled>/);
  const buttons = [{ disabled: true }, { disabled: true }];
  const w = fakeWindow();
  arm(buttons, w);
  expect(buttons.every((b) => b.disabled)).toBe(true);
  expect([...w.timers.values()].map((t) => t.ms)).toEqual([1000]);
  w.runTimers();
  expect(buttons.some((b) => b.disabled)).toBe(false);
});

test('the Send buttons disarm when the window loses focus and wait again when it returns', () => {
  const buttons = [{ disabled: true }, { disabled: true }];
  const w = fakeWindow();
  arm(buttons, w);
  w.fire('blur');
  w.runTimers(); // the pending arm was cancelled by blur
  expect(buttons.every((b) => b.disabled)).toBe(true);
  w.fire('focus');
  expect(buttons.every((b) => b.disabled)).toBe(true);
  w.runTimers();
  expect(buttons.some((b) => b.disabled)).toBe(false);
  w.fire('blur');
  expect(buttons.every((b) => b.disabled)).toBe(true);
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
