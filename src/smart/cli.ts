// ga keys / connect / sync / status / disconnect. Prints counts, type names and error codes only: never tokens, names of people or content.
import { execFile } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { envValue, GaError, getClient, loadConfig } from '../config.ts';
import { disconnectSource, enableTypes } from './actions.ts';
import { connect, startLogin, waitForLogin } from './auth.ts';
import type { Client } from './auth.ts';
import { operatorChanges, pinnedOperator, pin, readOperatorSource, useOperator } from './operator.ts';
import { clientFor, resolveFhirBase, vendorOf } from './orgs.ts';
import { ensureKeys, readApp, readSources, smartDir, writeApp } from './store.ts';
import type { SourceRec } from './store.ts';
import { readStatus, syncAll, syncSource } from './sync.ts';
import type { SyncResult } from './sync.ts';

const USAGE: Record<string, string> = {
  keys: 'ga keys',
  connect: 'ga connect <fhir-base-url | organization name> [--client-id <id>] [--name <label>] [--redirect-uri <https url>]',
  sync: 'ga sync [--dry-run] [--enable <Type,...>|all] [source] | ga sync --daemon',
  status: 'ga status',
  disconnect: 'ga disconnect <source>',
  operator: 'ga operator show | use <path|url|default> | update [--yes] | check [<path|url>]',
};
const OPTIONS = {
  keys: {},
  connect: { 'client-id': { type: 'string' }, name: { type: 'string' }, 'redirect-uri': { type: 'string' } },
  sync: { 'dry-run': { type: 'boolean' }, enable: { type: 'string' }, daemon: { type: 'boolean' } },
  status: {},
  disconnect: {},
  operator: { yes: { type: 'boolean' } },
} as const;
const HOUR_MS = 3_600_000;
// network, server or a held lock: worth a retry soon; off (login needed) is not
const failed = (r: SyncResult): boolean => r.status === 'error' || r.error === 'busy';
const NO_SOURCES = 'no sources connected';

// Medplum client and patient. GA_PATIENT_ID is for tests only, as in mcp.ts.
async function ga() {
  const cfg = loadConfig();
  return { client: await getClient(cfg), patientId: process.env.GA_PATIENT_ID || cfg.patientId };
}

function pick(sources: SourceRec[], arg: string | undefined): SourceRec[] {
  if (!arg) return sources;
  const s = sources.find((x) => x.key === arg || x.name === arg);
  if (!s) throw new GaError(`unknown source: ${arg} (see ga status)`);
  return [s];
}

function print(r: SyncResult, log: (s: string) => void = console.log): void {
  const c = r.report;
  const dry = r.dryRun ? ' (dry run: nothing written)' : '';
  const counts = c ? ` created ${c.created}, updated ${c.updated}, possible duplicates ${c.possibleDuplicates}, invalid ${c.invalid}${dry}` : '';
  const hint =
    r.error?.startsWith('refused:') ? `: the portal refused ${r.error.slice(8)}; reconnect with it selected (ga connect <fhir-base-url>) or enable the other types only (ga sync --enable <Type,...> ${r.source})`
    : r.status === 'off' && r.error !== 'busy' ? ': run ga connect <fhir-base-url>'
    : '';
  log(`${r.source}: ${r.status}${counts}${r.error ? ` error ${r.error}${hint}` : ''}`);
  const types = [...new Set([...Object.keys(r.fetched ?? {}), ...Object.keys(c?.byType ?? {})])].filter((t) => t !== 'Patient').sort();
  for (const t of types) {
    const n = c?.byType?.[t] ?? { created: 0, linked: 0, updated: 0, flagged: 0 };
    log(`  ${t}: fetched ${r.fetched?.[t] ?? 0}, created ${n.created}, linked ${n.linked}, updated ${n.updated}, flagged ${n.flagged}`);
  }
  if (r.dryRun && c) log('  created on a type GA already holds from Epic (C-CDA/EHI) = likely duplicates — leave that type disabled');
  for (const [t, why] of Object.entries(r.skipped ?? {}).sort()) log(`  skipped ${t}: ${why}`);
}

function browser(url: string): void {
  console.log(`Log in to the patient portal in your browser. Choose the longest access duration offered.\n${url}`);
  // GA_OPEN=fetch: tests only, plays a browser against the auto-approving mock server.
  if (process.env.GA_OPEN === 'fetch') return void fetch(url).catch(() => undefined);
  if (process.platform === 'darwin') execFile('open', [url], () => undefined); // the URL is printed either way
}

// Wakes hourly and syncs once 24 h of wall-clock time has passed (1 h after a failed run), so Mac or VM sleep,
// which pauses timers, never pushes the daily sync out by the hours spent asleep.
async function daemon(): Promise<never> {
  let last = 0;
  let wait = 0; // startup: sync now
  for (;; await new Promise((r) => setTimeout(r, HOUR_MS))) {
    if (Date.now() - last < wait) continue;
    last = Date.now();
    const at = new Date(last).toISOString();
    let retry = false;
    try {
      // Log in before checking sources, so "no sources connected" also proves the container reaches Medplum.
      const { client, patientId } = await ga();
      const dir = smartDir();
      if (!readSources(dir).length) console.log(`${at} ${NO_SOURCES}`);
      for (const r of await syncAll(client, dir, patientId)) {
        print(r, (s) => console.log(`${at} ${s}`));
        retry ||= failed(r);
      }
    } catch (e) {
      retry = true;
      console.error(`${at} sync failed: ${e instanceof GaError ? e.message : 'sync_error'}`);
    }
    wait = retry ? HOUR_MS : 24 * HOUR_MS;
  }
}

const none = 'no operator pinned: using the shipped default (ga operator use <path|url|default> to pin one)';

export async function operatorCommand(args: string[], dir: string, log: (s: string) => void = console.log): Promise<void> {
  const [sub, arg] = args;
  const usage = () => new GaError(`usage: ${USAGE.operator}`);
  if (sub === 'show' && args.length === 1) {
    const op = pinnedOperator(dir);
    log(op ? `${op.name} (from ${op.from ?? 'unknown'})\nrelay: ${op.relay}` : none);
    for (const r of op?.registrations ?? []) log(`  ${r.vendor}/${r.environment}: ${r.clientId}${r.dynamicRegistration ? ' (dynamic registration)' : ''}`);
  } else if (sub === 'use' && args.length === 2) {
    const op = await useOperator(dir, arg);
    log(`pinned ${op.name} from ${arg}`);
  } else if (sub === 'update' && (args.length === 1 || (args.length === 2 && arg === '--yes'))) {
    const old = pinnedOperator(dir);
    if (!old?.from) throw new GaError('no operator pinned: ga operator use <path|url|default>');
    const fresh = { ...(await readOperatorSource(old.from)), from: old.from };
    const changes = operatorChanges(old, fresh);
    if (!changes.length) log('operator unchanged');
    else {
      changes.forEach((c) => log(c));
      if (arg === '--yes') pin(dir, fresh);
      else log('run ga operator update --yes to apply');
    }
  } else if (sub === 'check' && args.length <= 2) {
    const op = arg ? await readOperatorSource(arg) : (pinnedOperator(dir) ?? (await readOperatorSource('default')));
    log(`schema: ok (${op.registrations.length} registrations)`);
    const ok = await fetch(op.relay, { signal: AbortSignal.timeout(10_000) }).then((r) => r.status === 200, () => false);
    log(`relay ${op.relay}: ${ok ? 'ok' : 'not reachable (expected 200)'}`);
    for (const r of op.registrations) log(`${r.vendor}/${r.environment} client: not checked`);
    if (!ok) process.exitCode = 1;
  } else throw usage();
}

// Returns false when argv is not a SMART command.
export async function smartCommand(argv: string[]): Promise<boolean> {
  const cmd = argv[0] as keyof typeof OPTIONS;
  if (!Object.hasOwn(OPTIONS, cmd)) return false;
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    const parsed = parseArgs({ args: argv.slice(1), options: OPTIONS[cmd], allowPositionals: true, strict: true });
    values = parsed.values as typeof values;
    positionals = parsed.positionals;
  } catch {
    throw new GaError(`usage: ${USAGE[cmd]}`);
  }
  const usage = (ok: boolean) => {
    if (!ok) throw new GaError(`usage: ${USAGE[cmd]}`);
  };
  const dir = smartDir();

  if (cmd === 'operator') {
    await operatorCommand(argv.slice(1), dir);
  } else if (cmd === 'keys') {
    usage(!positionals.length);
    const { publicJwks, publicPem } = await ensureKeys(dir);
    console.log(JSON.stringify(publicJwks, null, 2));
    console.log(publicPem.trim());
    console.log(
      `Public key only (also in ${join(dir, 'public.jwks.json')}). Epic needs it at a public JWK Set URL: ` +
        `publish it as described in docs/epic-setup.md. It is a public key, never health data.`,
    );
  } else if (cmd === 'connect') {
    usage(positionals.length === 1);
    const org = resolveFhirBase(positionals[0], readSources(dir));
    const id = values['client-id'] as string | undefined;
    const redirect = values['redirect-uri'] as string | undefined;
    let client: Client;
    let relay: string | undefined;
    let redirectUri: string | undefined;
    if (id || redirect) {
      // Today's own-registration path, unchanged.
      const clientId = id || readApp(dir).clientId;
      if (!clientId) throw new GaError('first connect needs --client-id <id> (the client ID from your app registration)');
      if (redirect && !/^https:\/\/[^/?#]+\/[^?#]*$/.test(redirect)) throw new GaError('--redirect-uri must be an https URL, e.g. https://<machine>.<tailnet>.ts.net/callback');
      // app.json holds one own app, and the sources connected with it refresh with its client ID: another vendor's ID must not replace it.
      const app = readApp(dir);
      const vendor = id ? await vendorOf(org.fhirBase) : undefined;
      const mine = app.vendor ?? 'epic';
      if (id && app.clientId && id !== app.clientId && vendor && vendor !== mine) {
        throw new GaError(`app.json holds your ${mine} app, which your ${mine} hospitals refresh with, so it is not replaced: for a ${vendor} hospital use the shipped operator, or publish your own ${vendor} app as an operator file (docs/operators.md)`);
      }
      writeApp(dir, { ...app, ...(id && { clientId: id }), ...(id && !app.clientId && vendor && vendor !== 'epic' && { vendor }), ...(redirect && { redirectUri: redirect }) });
      client = { kind: 'own', clientId };
      redirectUri = redirect ?? readApp(dir).redirectUri;
    } else {
      ({ client, relay, redirectUri } = await clientFor(dir, org.fhirBase));
    }
    const { client: medplum, patientId } = await ga(); // fails before the login when GA is not running
    const name = (values.name as string | undefined) ?? org.name;
    const pub = (process.env.GA_PUBLIC_URL || envValue('GA_PUBLIC_URL', join(dirname(fileURLToPath(import.meta.url)), '..', '..', '.env')))?.replace(/\/+$/, '');
    let src: SourceRec;
    if (relay ? pub : redirectUri) {
      // The gateway receives the callback (https redirect, or the relay forwarding to <GA_PUBLIC_URL>/callback) and finishes the login.
      const { url, state } = await startLogin(dir, org.fhirBase, client, relay ?? redirectUri!, name, relay ? `${pub}/callback` : undefined);
      browser(url);
      src = await waitForLogin(dir, state);
    } else {
      src = await connect(dir, org.fhirBase, client, browser, { name, ...(relay && { relay }) });
    }
    if (src.warning) console.log(src.warning); // before the sync below, which is the retry it announces
    // No enabled types yet: syncSource only dry-runs.
    const r = await syncSource(medplum, dir, src, patientId);
    print(r);
    if (r.status === 'pending' && !r.error) {
      console.log(`Next: enable only the types that are new to GA or link to what it holds: ga sync --enable <Type,...> ${src.key}`);
    }
    if (failed(r)) process.exitCode = 1;
  } else if (cmd === 'sync') {
    if (values.daemon) {
      usage(!positionals.length && !values.enable && !values['dry-run']);
      await daemon();
    }
    usage(positionals.length <= 1);
    const sources = readSources(dir);
    if (!sources.length) {
      if (values.enable) throw new GaError(`${NO_SOURCES}: run ga connect <fhir-base-url> first`);
      console.log(NO_SOURCES);
      return true;
    }
    const chosen = pick(sources, positionals[0]);
    if (values.enable) {
      if (chosen.length > 1) throw new GaError('several sources connected: name the source, e.g. ga sync --enable <Type,...> <source>');
      chosen[0] = enableTypes(dir, chosen[0].key, values.enable === 'all' ? 'all' : (values.enable as string).split(','));
    }
    const { client, patientId } = await ga();
    for (const src of chosen) {
      const r = await syncSource(client, dir, src, patientId, { dryRun: !!values['dry-run'] });
      print(r);
      if (failed(r)) process.exitCode = 1;
    }
  } else if (cmd === 'status') {
    usage(!positionals.length);
    if (!readSources(dir).length) {
      console.log(NO_SOURCES);
      return true;
    }
    const { client, patientId } = await ga();
    for (const s of await readStatus(client, patientId, dir)) {
      const types =
        (s.enabledTypes.length ? s.enabledTypes.join(',') : 'none (dry run only)') +
        (s.syncedTypes ? ` (not yet synced; last synced: ${s.syncedTypes.join(',') || 'none'})` : '');
      console.log(
        `${s.name} (${s.source}): ${s.status}${s.error ? ` (${s.error})` : ''}, last success ${s.lastSuccess ?? 'never'}${s.stale ? ', STALE' : ''}, types: ${types}`,
      );
    }
  } else {
    usage(positionals.length === 1);
    const [src] = pick(readSources(dir), positionals[0]);
    const { client, patientId } = await ga();
    await disconnectSource(client, dir, src.key, patientId);
    console.log(`${src.key}: disconnected; records already fetched stay. Reconnect: ga connect ${src.fhirBase}`);
  }
  return true;
}
