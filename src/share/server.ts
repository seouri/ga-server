// Internet-facing share pages (behind Tailscale Funnel, served by ga gateway serve). Only /s/<token>/... exists; the token is re-checked against shares.json on every request.
import { randomBytes } from 'node:crypto';
import type http from 'node:http';
import type { Attachment, DocumentReference } from '@medplum/fhirtypes';
import { type AccessEvent, UNSAFE } from './audit.ts';
import { toPdf } from './export.ts';
import { renderInactive, renderPage, renderQr, scopeWords } from './page.ts';
import { BINARY_URL, type Scoped, inScope } from './scope.ts';
import { jweWriter, shlKey, shlLink } from './shl.ts';
import { findByToken, takeQuestion, type Share } from './store.ts';
import { clean, recordRows, summarize, toBundle } from './summary.ts';

export type ShareDeps = {
  dir: string;
  load: (share: Share) => Promise<Scoped>;
  log: (share: Share, e: AccessEvent) => Promise<void>;
  // undefined: gone, or not this patient's.
  fetchBinary: (ref: string, patientId: string) => Promise<{ data: Buffer; contentType: string } | undefined>;
  ask?: (q: string, s: Scoped, share: Share) => Promise<string>;
  now?: () => Date;
};

export const HEADERS: Record<string, string> = {
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-store',
  'X-Robots-Tag': 'noindex',
  'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
};
const BODY_LIMIT = 20 * 1024;
const MAX_Q = 2000;
const WINDOW = 10 * 60_000;
const MAX_FAILS = 20;
const MAX_IPS = 10_000;
const PREFLIGHT = { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type' };
const SHL_FILE_TTL = 3600_000; // the spec's upper limit for a location link
const MAX_SHL_FILES = 10_000;
const TABS = new Set(['summary', 'records', 'ask', 'download']);
const HTML = 'text/html; charset=utf-8';

type Res = http.ServerResponse;
export const send = (res: Res, status: number, body: string | Buffer, type = HTML, extra: Record<string, string> = {}): void => {
  res.writeHead(status, { 'Content-Type': type, ...extra });
  res.end(body);
};
const notFound = (res: Res): void => send(res, 404, renderInactive());
export const safeName = (s: string, fallback = 'document'): string => s.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[._]+/, '').slice(0, 100) || fallback;
const attach = (name: string): Record<string, string> => ({ 'Content-Disposition': `attachment; filename="${safeName(name)}"` });
// e.g. Jane_Doe_health-summary_2026-11-06_0930.pdf: whose records and when, in the machine's zone.
export function downloadName(s: Scoped, kind: 'health-summary.pdf' | 'health-records-FHIR.json', at: Date): string {
  const n = s.patient.name?.[0];
  const who = safeName(n?.text ?? [...(n?.given ?? []), n?.family].filter(Boolean).join(' '), 'patient');
  const pad = (x: number): string => String(x).padStart(2, '0');
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}_${pad(at.getHours())}${pad(at.getMinutes())}`;
  const [base, ext] = kind.split('.');
  return `${who}_${base}_${stamp}.${ext}`;
}

export class TooLarge extends Error {}
export function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((ok, fail) => {
    if (Number(req.headers['content-length']) > BODY_LIMIT) return fail(new TooLarge());
    const chunks: Buffer[] = [];
    let n = 0;
    req.on('data', (c: Buffer) => {
      n += c.length;
      if (n > BODY_LIMIT) { req.removeAllListeners('data'); fail(new TooLarge()); } else chunks.push(c);
    });
    req.on('end', () => ok(Buffer.concat(chunks).toString('utf8')));
    req.on('error', fail);
  });
}

// Waits for the socket to drain, or for the client to go away.
const drained = (res: Res): Promise<void> => new Promise((ok) => {
  if (res.destroyed) return ok(); // already gone: 'close' has fired and will not fire again
  const done = (): void => { res.off('drain', done); res.off('close', done); ok(); };
  res.on('drain', done);
  res.on('close', done);
});

// The share's Bundle as JSON text, written piece by piece; false when the client went away first.
async function writeBundle(res: Res, s: Scoped, put: (text: string) => Promise<void>): Promise<boolean> {
  await put('{"resourceType":"Bundle","type":"collection","entry":[');
  let first = true;
  const entry = async (e: unknown): Promise<void> => {
    await put((first ? '' : ',') + JSON.stringify(e));
    first = false;
  };
  for (const e of toBundle(s).entry ?? []) {
    if (res.destroyed) return false;
    await entry(e);
  }
  // Apple readings straight from the record, a page at a time: never all in memory.
  for await (const page of s.applePages?.() ?? []) {
    for (const r of page) {
      if (res.destroyed) return false;
      await entry({ resource: clean(r) });
    }
  }
  await put(']}');
  return true;
}
const writer = (res: Res) => async (text: string): Promise<void> => {
  if (!res.write(text)) await drained(res);
};

async function streamBundle(res: Res, s: Scoped, name: string): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'application/fhir+json', ...attach(name) });
  if (await writeBundle(res, s, writer(res))) res.end();
}

// The same Bundle as a compact JWE for a SMART Health Link app.
async function streamJwe(res: Res, s: Scoped, token: string): Promise<void> {
  res.writeHead(200, { 'Content-Type': 'application/jose' });
  const w = jweWriter(shlKey(token), writer(res));
  if (!(await writeBundle(res, s, (text) => w.update(text)))) return;
  await w.final();
  res.end();
}

async function serveDoc(res: Res, id: string, s: Scoped, share: Share, deps: ShareDeps): Promise<boolean> {
  const d = s.resources.find((r): r is DocumentReference => r.resourceType === 'DocumentReference' && r.id === id && inScope(r, share));
  const atts = (d?.content ?? []).map((c) => c.attachment).filter((a): a is Attachment => !!a);
  const inline = atts.find((a) => a.data);
  if (inline) {
    send(res, 200, Buffer.from(inline.data!, 'base64'), inline.contentType ?? 'application/octet-stream', attach(inline.title ?? `document-${id}`));
    return true;
  }
  for (const a of atts) {
    const bid = a.url && BINARY_URL.exec(a.url)?.[1];
    // Only a Binary an in-scope record links (loadScoped's list), and only this patient's.
    if (!bid || !s.binaries?.includes(bid)) continue;
    const b = await deps.fetchBinary(`Binary/${bid}`, share.patientId);
    if (!b) continue;
    send(res, 200, b.data, b.contentType || a.contentType || 'application/octet-stream', attach(a.title ?? `document-${id}`));
    return true;
  }
  return false;
}

// Failed token lookups per client IP, fixed window from the first failure. fail() records one and says whether the IP is over the limit.
// Bounded: at maxIps the oldest IP is evicted (Map insertion order), O(1) per request.
export function failLimiter(maxIps = MAX_IPS, maxFails = MAX_FAILS, window = WINDOW): { fail: (ip: string, t: number) => boolean; size: () => number } {
  const fails = new Map<string, { start: number; n: number }>();
  return {
    fail(ip, t) {
      let f = fails.get(ip);
      if (f && t - f.start >= window) { fails.delete(ip); f = undefined; }
      if (f) return ++f.n > maxFails;
      if (fails.size >= maxIps) fails.delete(fails.keys().next().value!);
      fails.set(ip, { start: t, n: 1 });
      return false;
    },
    size: () => fails.size,
  };
}

// [check] Task 8: confirm Funnel replaces (not appends to) X-Forwarded-For; if it appends, the first value is client-controlled.
// The rightmost entry is the one the single trusted proxy (Funnel) saw, whether it appends or replaces; anything left of it is client-supplied.
export function clientIp(req: http.IncomingMessage): string {
  const xff = req.headers['x-forwarded-for'];
  return (Array.isArray(xff) ? xff.at(-1) : xff)?.split(',').at(-1)?.trim() || req.socket.remoteAddress || 'unknown';
}

// The /s/... routes, served by the gateway.
export function shareHandler(deps: ShareDeps): (req: http.IncomingMessage, res: Res) => Promise<void> {
  const now = deps.now ?? (() => new Date());
  const limiter = failLimiter();
  // Location links handed out by SHL manifests: id → which share, for whom, until when. Lost on restart: the app asks the manifest again.
  const shlFiles = new Map<string, { shareId: string; recipient: string; until: number }>();
  // The summary PDF, rendered once per loaded scope (the load cache keeps a share's Scoped for its TTL), not per download.
  const pdfs = new WeakMap<Scoped, { id: string; pdf: Promise<Buffer> }>();
  const pdfOf = (s: Scoped, share: Share): Promise<Buffer> => {
    const hit = pdfs.get(s);
    if (hit?.id === share.id) return hit.pdf;
    const pdf = toPdf(summarize(s), recordRows(s), { label: share.label, created: share.created, scope: scopeWords(share) });
    pdfs.set(s, { id: share.id, pdf });
    pdf.catch(() => pdfs.get(s)?.pdf === pdf && pdfs.delete(s));
    return pdf;
  };

  return async function handle(req: http.IncomingMessage, res: Res): Promise<void> {
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    const ip = clientIp(req);
    const ua = req.headers['user-agent'];
    const t = now();

    let url: URL;
    try { url = new URL(req.url ?? '/', 'http://localhost'); } catch { return notFound(res); }
    const m = /^\/s\/([A-Za-z0-9_-]+)(\/.*)?$/.exec(url.pathname);
    if (!m) return notFound(res);
    const [, token, rest = ''] = m;
    const shl = rest === '/shl' || rest.startsWith('/shl/file/');
    // SHL routes are fetched by browser viewers on other sites (content encrypted, token needed); errors too, so a viewer sees a 404 when the link ended.
    if (shl) res.setHeader('Access-Control-Allow-Origin', '*');

    const share = findByToken(deps.dir, token!, t);
    // Only failed lookups count and only they get 429: a valid link keeps working behind a shared IP.
    if (!share) return limiter.fail(ip, t.getTime()) ? send(res, 429, 'Too many requests', 'text/plain; charset=utf-8') : notFound(res);

    const log = (e: Omit<AccessEvent, 'ip' | 'ua'>): void => {
      deps.log(share, { ...e, ip, ...(ua && { ua }) }).catch(() => {}); // a broken log never breaks the response
    };

    if (shl) {
      if (req.method === 'OPTIONS') return send(res, 204, '', 'text/plain', PREFLIGHT);
      if (rest === '/shl' && req.method === 'POST') {
        let body: string;
        try { body = await readBody(req); } catch (e) {
          if (!(e instanceof TooLarge)) throw e;
          res.on('finish', () => req.destroy());
          return send(res, 413, '{"error":"request too large"}', 'application/json', { Connection: 'close' });
        }
        let recipient: unknown;
        try { recipient = (JSON.parse(body) as { recipient?: unknown } | null)?.recipient; } catch {}
        // Control and text-direction characters out (it goes into the access log), then at most 100 characters.
        const who = typeof recipient === 'string' ? recipient.replace(UNSAFE, '').trim().slice(0, 100) : '';
        if (!who) return send(res, 400, '{"error":"recipient is required"}', 'application/json');
        const now = t.getTime();
        for (const [k, v] of shlFiles) if (v.until <= now) shlFiles.delete(k);
        if (shlFiles.size >= MAX_SHL_FILES) shlFiles.delete(shlFiles.keys().next().value!);
        const id = randomBytes(32).toString('base64url');
        shlFiles.set(id, { shareId: share.id, recipient: who, until: now + SHL_FILE_TTL });
        const location = `${share.baseUrl}/s/${token}/shl/file/${id}`;
        return send(res, 200, JSON.stringify({ status: 'can-change', files: [{ contentType: 'application/fhir+json', location }] }), 'application/json');
      }
      if (rest.startsWith('/shl/file/') && req.method === 'GET') {
        const f = shlFiles.get(rest.slice('/shl/file/'.length));
        if (!f || f.shareId !== share.id || f.until <= t.getTime()) return notFound(res);
        const s = await deps.load(share);
        log({ kind: 'download', detail: `SHL: ${f.recipient}` });
        return streamJwe(res, s, token!);
      }
      return notFound(res);
    }

    const route = req.method === 'POST' ? (rest === '/ask' ? 'ask' : '') : req.method === 'GET' ? rest : '';
    const known = route === '' || route === '/' || route === 'ask' || route === '/qr' || route === '/download/summary.pdf' || route === '/download/records.json' || route.startsWith('/doc/');
    if (!known || (route === '' && req.method !== 'GET')) return notFound(res);
    const pageBase = `/s/${token}`;

    if (route === '/qr') return send(res, 200, await renderQr(shlLink(share, token!) ?? `${share.baseUrl}/s/${token}`));

    if (route === 'ask') {
      let body: string | undefined;
      try { body = await readBody(req); } catch (e) {
        if (!(e instanceof TooLarge)) throw e;
      }
      const s = await deps.load(share);
      const page = (o: { answer?: { q: string; a: string }; notice?: string }, status = 200, extra: Record<string, string> = {}): void =>
        send(res, status, renderPage(share, summarize(s), recordRows(s), { base: pageBase, tab: 'ask', askEnabled: !!deps.ask, ...o }), HTML, extra);
      // A question that is not asked still shows the page and its records: logged as a view.
      const refused = (notice?: string, status?: number, extra?: Record<string, string>): void => (log({ kind: 'view' }), page(notice ? { notice } : {}, status, extra));
      if (body === undefined) {
        res.on('finish', () => req.destroy());
        return refused('Question too long', 413, { Connection: 'close' });
      }
      const q = (new URLSearchParams(body).get('q') ?? '').trim();
      if (!deps.ask) return refused();
      if (!q) return refused('Please enter a question.');
      if (q.length > MAX_Q) return refused(`Questions are limited to ${MAX_Q} characters.`);
      if (!takeQuestion(deps.dir, share.id, t)) return refused('Question limit reached for today');
      let a: string;
      try { a = await deps.ask(q, s, share); } catch {
        log({ kind: 'question', detail: q });
        return page({ notice: 'Sorry, the question could not be answered right now.' });
      }
      log({ kind: 'question', detail: q, answerLength: a.length });
      return page({ answer: { q, a } });
    }

    const s = await deps.load(share);
    if (route === '/download/records.json') {
      log({ kind: 'download', detail: 'records.json' });
      return streamBundle(res, s, downloadName(s, 'health-records-FHIR.json', now()));
    }
    if (route === '/download/summary.pdf') {
      const pdf = await pdfOf(s, share);
      log({ kind: 'download', detail: 'summary.pdf' });
      return send(res, 200, pdf, 'application/pdf', attach(downloadName(s, 'health-summary.pdf', now())));
    }
    if (route.startsWith('/doc/')) {
      let id: string;
      try { id = decodeURIComponent(route.slice(5)); } catch { return notFound(res); }
      if (!(await serveDoc(res, id, s, share, deps))) return notFound(res);
      return log({ kind: 'doc', detail: id });
    }
    const tab = url.searchParams.get('tab');
    log({ kind: 'view' });
    return send(res, 200, renderPage(share, summarize(s), recordRows(s), {
      base: pageBase,
      tab: tab && TABS.has(tab) ? (tab as 'summary') : undefined,
      page: Number(url.searchParams.get('page')) || 1,
      group: url.searchParams.get('group') ?? undefined,
      askEnabled: !!deps.ask,
    }));
  };
}
