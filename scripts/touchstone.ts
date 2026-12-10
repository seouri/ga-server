// One AEGIS Touchstone run against GA's store code: a throwaway all-types store in a new temp folder (no data; Touchstone writes
// its own synthetic fixtures) behind `ngrok http` on the owner's static domain. ngrok adds this run's token to every request.
// Ctrl-C, or ngrok exiting, stops both and deletes the folder. Never GA's store: no GA config is read. docs/operations.md.
// TOUCHSTONE_NGROK_DOMAIN=<domain> node scripts/touchstone.ts
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStore, storeToken } from '../src/store/server.ts';

const fail = (msg: string): never => { console.error(msg); process.exit(1); };
const domain = process.env.TOUCHSTONE_NGROK_DOMAIN;
if (!domain) fail('TOUCHSTONE_NGROK_DOMAIN is required');
if (process.env.GA_CONFIG || process.env.GA_STORE) fail('refusing to run with GA_CONFIG/GA_STORE set: this script never uses GA\'s store');

const dir = mkdtempSync(join(tmpdir(), 'touchstone-'));
console.log(`store folder: ${dir}`);
// Until the tunnel is up, any failure just deletes the folder; stop() below takes over once both run.
let stop = (code: number): void => { rmSync(dir, { recursive: true, force: true }); process.exit(code); };
process.on('uncaughtException', (e) => { console.error(e); stop(1); });
const tokenFile = join(dir, 'token');
const server = await serveStore({ file: join(dir, 'store.db'), port: 0, tokenFile, publicBase: `https://${domain}/`, graphqlIntrospection: true })
  .catch((e: Error) => { console.error(e.message); stop(1); return undefined as never; });
const port = (server.address() as AddressInfo).port;
// The token goes to ngrok in a file in the run's 0700 folder, not on its command line, where any local user could read it with ps.
const policy = join(dir, 'policy.json');
writeFileSync(policy, JSON.stringify({ on_http_request: [{ actions: [{ type: 'add-headers', config: { headers: { authorization: `Bearer ${storeToken(tokenFile)}` } } }] }] }), { mode: 0o600 });

const ngrok = spawn(process.env.NGROK_BIN ?? 'ngrok', ['http', `http://127.0.0.1:${port}`, '--url', domain!, '--log', 'stdout', '--traffic-policy-file', policy],
  { stdio: ['ignore', 'inherit', 'inherit'] }); // --log stdout: plain log lines, no full-screen console that would take Ctrl-C
let stopping = false;

stop = (code: number): void => {
  if (stopping) return;
  stopping = true;
  ngrok.kill();
  server.closeAllConnections();
  // the store's database closes on the server's close; the folder goes after it
  server.close(() => {
    rmSync(dir, { recursive: true, force: true });
    if (code) console.error('ngrok stopped (its message is above)');
    process.exit(code);
  });
};
ngrok.once('error', (e) => { console.error(e.message); stop(1); });
ngrok.once('exit', (code, signal) => stop(code === 0 || signal === 'SIGINT' || signal === 'SIGHUP' ? 0 : 1)); // Ctrl-C or the terminal closing reached ngrok before our handler ran
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(sig, () => stop(0)); // SIGHUP: the terminal closed; a second signal waits for the first stop
console.log(`Touchstone base: https://${domain}/fhir/R4 (Ctrl-C to stop and delete the store)`);
