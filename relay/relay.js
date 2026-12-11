// Static sign-in relay: a hospital returns here with ?code&state; the page forwards that query to the
// user's own GA, whose /callback address is encoded in state. It stores nothing but the user's
// "always send" list, and makes no request except an optional allow.json beside it.

const b64u = (s) => btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');

// state = <random>.<base64url(destination)>; ASCII destinations only (btoa would throw otherwise).
export function encodeState(random, destination) {
  return `${random}.${b64u(destination)}`;
}

// The destination, or null unless it is a canonical http(s) callback URL we are willing to forward to.
export function destinationOf(state) {
  const dot = state.indexOf('.');
  if (dot < 0 || !/^[A-Za-z0-9_-]+$/.test(state.slice(dot + 1))) return null;
  let d;
  try { d = atob(state.slice(dot + 1).replaceAll('-', '+').replaceAll('_', '/')); } catch { return null; }
  let u;
  try { u = new URL(d); } catch { return null; }
  const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
  if (!local && u.protocol !== 'https:') return null;
  // href equality also rejects non-ASCII hosts, dot segments and anything not already in canonical form
  if (u.href !== d || u.username || u.password || u.hash || u.search || !u.pathname.endsWith('/callback')) return null;
  return d;
}

export function forwardUrl(destination, search) {
  return destination + search;
}

// allow.json patterns: a full URL where `*` matches within one host label (no dots or slashes),
// e.g. https://*.example.org/callback. Everything else matches literally.
export function allowed(destination, patterns) {
  return patterns.some((p) => new RegExp(`^${p.split('*').map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^./]*')}$`).test(destination));
}

// A meta CSP cannot send frame-ancestors, so refuse to run framed: a click-jacked frame could plant "always send".
export const framed = (w) => w.top !== w.self;

const KEY = 'ga-relay-trusted';

async function run() {
  const $ = (id) => document.getElementById(id);
  const show = (id) => { $(id).hidden = false; };
  if (framed(window)) return show('invalid');
  const search = location.search;
  const dest = destinationOf(new URLSearchParams(search).get('state') ?? '');
  if (!dest) return show('invalid');
  let patterns = null;
  try {
    const r = await fetch('allow.json');
    if (r.ok) patterns = (await r.json()).patterns;
  } catch { /* no allowlist */ }
  if (Array.isArray(patterns) && !allowed(dest, patterns)) return show('refused');
  let trusted = [];
  try { trusted = JSON.parse(localStorage.getItem(KEY) ?? '[]'); } catch { /* none */ }
  if (Array.isArray(trusted) && trusted.includes(dest)) return location.replace(forwardUrl(dest, search));
  $('dest').textContent = dest;
  show('ask');
  $('send').onclick = () => location.replace(forwardUrl(dest, search));
  $('always').onclick = () => {
    localStorage.setItem(KEY, JSON.stringify([...new Set([...(Array.isArray(trusted) ? trusted : []), dest])]));
    location.replace(forwardUrl(dest, search));
  };
}

if (typeof document !== 'undefined') run();
