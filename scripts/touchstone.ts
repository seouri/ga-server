// One AEGIS Touchstone run against GA's store code: a throwaway all-types store in a new temp folder (no data; Touchstone writes
// its own synthetic fixtures) behind `ngrok http` on the owner's static domain. ngrok adds this run's token to every request.
// Ctrl-C, or ngrok exiting, stops both and deletes the folder. Never GA's store: no GA config is read. docs/operations.md.
// TOUCHSTONE_NGROK_DOMAIN=<domain> node scripts/touchstone.ts
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveStore, storeToken } from '../src/store/server.ts';

const fail = (msg: string) => { console.error(msg); process.exit(1); };
const domain = process.env.TOUCHSTONE_NGROK_DOMAIN;
if (!domain) fail('TOUCHSTONE_NGROK_DOMAIN is required');
if (process.env.GA_CONFIG || process.env.GA_STORE) fail('refusing to run with GA_CONFIG/GA_STORE set: this script never uses GA\'s store');

const dir = mkdtempSync(join(tmpdir(), 'touchstone-'));
console.log(`store folder: ${dir}`);
const tokenFile = join(dir, 'token');
const server = await serveStore({ file: join(dir, 'store.db'), port: 0, tokenFile, publicBase: `https://${domain}/`, graphqlIntrospection: true });
const port = (server.address() as AddressInfo).port;

const ngrok = spawn(process.env.NGROK_BIN ?? 'ngrok', ['http', `http://127.0.0.1:${port}`, '--url', domain!, '--log', 'stdout', '--request-header-add', `Authorization: Bearer ${storeToken(tokenFile)}`],
  { stdio: ['ignore', 'inherit', 'pipe'] }); // --log stdout: plain log lines, no full-screen console that would take Ctrl-C
let lastErr = '', stopping = false;
ngrok.stderr!.on('data', (d: Buffer) => { process.stderr.write(d); lastErr = d.toString().trim().split('\n').pop() || lastErr; });

function stop(code: number): void {
  if (stopping) return;
  stopping = true;
  ngrok.kill();
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
  if (code) console.error(`ngrok stopped: ${lastErr || 'no message'}`);
  process.exit(code);
}
ngrok.once('error', (e) => { lastErr = e.message; stop(1); });
ngrok.once('exit', () => stop(1));
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.once(sig, () => stop(0));
console.log(`Touchstone base: https://${domain}/fhir/R4 (Ctrl-C to stop and delete the store)`);
