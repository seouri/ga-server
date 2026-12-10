// scripts/touchstone.ts with a fake ngrok: the throwaway store, the tunnel's arguments, and cleanup on every way out.
import { afterEach, describe, expect, it } from 'vitest';
import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const SCRIPT = join(import.meta.dirname, '..', 'scripts', 'touchstone.ts');
const FAKE = `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.FAKE_NGROK_ARGS, JSON.stringify(process.argv.slice(2)));
console.log('started tunnel');
if (process.env.FAKE_NGROK_FAIL === '1') { console.error('ERR_NGROK_TEST bad domain'); process.exit(1); }
if (process.env.FAKE_NGROK_CTRL_C === 'exit0') process.exit(0); // ngrok's own Ctrl-C exit, seen before the script's
if (process.env.FAKE_NGROK_CTRL_C === 'signal') process.kill(process.pid, 'SIGINT');
if (process.env.FAKE_NGROK_CTRL_C === 'killed') process.kill(process.pid, 'SIGKILL'); // out of memory, pkill -9: not a Ctrl-C
setInterval(() => { if (process.ppid === 1) process.exit(); }, 200); // orphaned (script SIGKILLed by a failing test): go too
`;

let dir: string, child: ChildProcess | undefined;
afterEach(() => { child?.kill('SIGKILL'); child = undefined; rmSync(dir, { recursive: true, force: true }); });

function run(env: Record<string, string>) {
  dir = mkdtempSync(join(tmpdir(), 'touchstone-test-'));
  const bin = join(dir, 'ngrok.cjs');
  writeFileSync(bin, FAKE);
  chmodSync(bin, 0o755);
  const base = { ...process.env };
  delete base.GA_CONFIG;
  delete base.GA_STORE;
  child = spawn(process.execPath, [SCRIPT], { env: { ...base, NGROK_BIN: bin, FAKE_NGROK_ARGS: join(dir, 'args.json'), ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (d) => { out += d; });
  child.stderr!.on('data', (d) => { out += d; });
  const exited = new Promise<number | null>((r) => child!.once('exit', (c) => r(c)));
  return { out: () => out, exited, argsFile: join(dir, 'args.json') };
}
async function until(f: () => boolean, ms = 60_000): Promise<void> {
  for (const t = Date.now(); !f(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() - t > ms) throw new Error('timed out');
}
const folder = (out: string) => /store folder: (\S+)/.exec(out)?.[1];

describe('scripts/touchstone.ts', { timeout: 90_000 }, () => {
  it('starts an all-types store on a temp folder and ngrok with the run\'s token header and domain', async () => {
    const r = run({ TOUCHSTONE_NGROK_DOMAIN: 'example.ngrok-free.app' });
    await until(() => existsSync(r.argsFile) && /Touchstone base: https:\/\/example\.ngrok-free\.app\/fhir\/R4/.test(r.out()));
    const args: string[] = JSON.parse(readFileSync(r.argsFile, 'utf8'));
    expect(args[0]).toBe('http');
    expect(args[1]).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/); // not a bare port: ngrok dials "localhost", which can be ::1 where the store isn't listening (502)
    expect(args.slice(2)).toEqual(['--url', 'example.ngrok-free.app', '--log', 'stdout', '--traffic-policy-file', expect.stringMatching(/policy\.json$/)]);
    expect(args.join(' ')).not.toMatch(/Bearer/); // the token is never on the command line (ps)
    expect(statSync(args[7]).mode & 0o077).toBe(0);
    const policy = JSON.parse(readFileSync(args[7], 'utf8'));
    const auth: string = policy.on_http_request[0].actions[0].config.headers.authorization;
    expect(policy.on_http_request[0].actions[0].type).toBe('add-headers');
    const token = auth.slice('Bearer '.length);
    expect(token.length).toBeGreaterThanOrEqual(20);
    const m = await fetch(`${args[1]}/fhir/R4/metadata`, { headers: { authorization: `Bearer ${token}` } });
    expect(m.status).toBe(200);
    const types = (await m.json()).rest[0].resource.map((x: { type: string }) => x.type);
    expect(types).toContain('Medication');
    expect(types.length).toBeGreaterThan(140);
    const f = folder(r.out())!;
    expect(existsSync(f)).toBe(true);
    child!.kill('SIGINT');
    expect(await r.exited).toBe(0);
    expect(existsSync(f)).toBe(false);
  });

  it('closing the terminal (SIGHUP) stops both and deletes the folder', async () => {
    const r = run({ TOUCHSTONE_NGROK_DOMAIN: 'example.ngrok-free.app' });
    await until(() => /Touchstone base:/.test(r.out()));
    const f = folder(r.out())!;
    child!.kill('SIGHUP');
    expect(await r.exited).toBe(0);
    expect(existsSync(f)).toBe(false);
  });

  it('ngrok failing stops the store, deletes the folder, exits 1 and prints ngrok\'s message', async () => {
    const r = run({ TOUCHSTONE_NGROK_DOMAIN: 'example.ngrok-free.app', FAKE_NGROK_FAIL: '1' });
    expect(await r.exited).toBe(1);
    expect(r.out()).toContain('ERR_NGROK_TEST bad domain');
    expect(existsSync(folder(r.out())!)).toBe(false);
  });

  it('ngrok ending on Ctrl-C (its exit seen first) is a clean stop: exit 0, no error line, folder deleted', async () => {
    for (const how of ['exit0', 'signal']) {
      const r = run({ TOUCHSTONE_NGROK_DOMAIN: 'example.ngrok-free.app', FAKE_NGROK_CTRL_C: how });
      expect(await r.exited, how).toBe(0);
      expect(r.out()).not.toContain('ngrok stopped');
      expect(existsSync(folder(r.out())!)).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('ngrok killed by anything but Ctrl-C (SIGKILL) is a failure: exit 1 with the message', async () => {
    const r = run({ TOUCHSTONE_NGROK_DOMAIN: 'example.ngrok-free.app', FAKE_NGROK_CTRL_C: 'killed' });
    expect(await r.exited).toBe(1);
    expect(r.out()).toContain('ngrok stopped');
    expect(existsSync(folder(r.out())!)).toBe(false);
  });

  it('refuses without a domain, and when GA_CONFIG or GA_STORE is set', async () => {
    for (const [env, msg] of [
      [{}, 'TOUCHSTONE_NGROK_DOMAIN is required'],
      [{ TOUCHSTONE_NGROK_DOMAIN: 'x.test', GA_CONFIG: '/tmp/x.json' }, 'refusing to run with GA_CONFIG/GA_STORE set: this script never uses GA\'s store'],
      [{ TOUCHSTONE_NGROK_DOMAIN: 'x.test', GA_STORE: 'sqlite' }, 'refusing to run with GA_CONFIG/GA_STORE set: this script never uses GA\'s store'],
    ] as const) {
      const r = run(env as Record<string, string>);
      expect(await r.exited).toBe(1);
      expect(r.out()).toContain(msg);
      expect(folder(r.out())).toBeUndefined();
      expect(existsSync(r.argsFile)).toBe(false);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
