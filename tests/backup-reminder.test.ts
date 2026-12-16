import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { backupReminder } from '../src/backup/reminder.ts';
import { registerMaintenanceTools } from '../src/tools/maintenance.ts';
import { whatsNew } from '../src/whats-new.ts';
import { tempStore, type TempStore } from './temp-store.ts';

let s: TempStore, p: string;
const dir = mkdtempSync(join(tmpdir(), 'ga-backup-'));
const env = { GA_ONE_CONTAINER: '1' };
const URL = 'https://ga.example';
const now = new Date('2026-12-15T12:00:00Z');
const ago = (d: number) => new Date(now.getTime() - d * 864e5);
const last = (d: number) => writeFileSync(join(dir, 'backup.json'), JSON.stringify({ lastDownload: ago(d).toISOString() }));
const run = (e: Record<string, string> = env) => backupReminder(s.client, p, dir, URL, now, e);
const notNow = (d: number) => s.client.createResource({ resourceType: 'Basic', subject: { reference: `Patient/${p}` }, created: ago(d).toLocaleDateString('en-CA'),
  code: { coding: [{ system: 'urn:ga-server:reminder', code: 'not-now' }] }, extension: [{ url: 'urn:ga-server:ext:topic', valueString: 'backup' }] } as never);

beforeAll(async () => {
  s = await tempStore();
  p = (await s.client.createResource({ resourceType: 'Patient', birthDate: '2018-01-01', gender: 'female' })).id!;
});
afterAll(async () => { await s.close(); rmSync(dir, { recursive: true, force: true }); });

test('whats_new carries it when no maintenance item is raised', async () => {
  vi.stubEnv('GA_ONE_CONTAINER', '1');
  vi.stubEnv('GA_PUBLIC_URL', URL);
  try {
    const r = await whatsNew(s.client, p, Promise.resolve([]), { dir, asOf: '2026-12-15' });
    expect(r.byTheWay?.topic).toBe('backup');
  } finally { vi.unstubAllEnvs(); }
});

test('reminder rules', async () => {
  expect(await run({})).toBeUndefined();
  expect((await run())?.line).toBe(`By the way, you haven't saved a backup of your GA record off this server yet. Want to download one now? ${URL}/backup`);
  last(31);
  expect((await run())?.line).toBe(`By the way, your last GA backup download was 31 days ago. Want to download a fresh one? ${URL}/backup`);
  last(29);
  expect(await run()).toBeUndefined();
  last(40);
  await notNow(15);
  expect((await run())?.topic).toBe('backup'); // the hold has run out
  await notNow(5); // the newest reminder wins
  expect(await run()).toBeUndefined();
});

test('postpone backup: not now and until work, dismiss and done are refused', async () => {
  const server = new McpServer({ name: 't', version: '0' });
  registerMaintenanceTools(server, { client: s.client, cfg: {} as never, patientId: p });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const c = new Client({ name: 't', version: '0' });
  await Promise.all([server.connect(a), c.connect(b)]);
  const call = async (args: object) => (await c.callTool({ name: 'postpone', arguments: { topic: 'backup', ...args } })) as { isError?: boolean; content: { text: string }[] };
  const d = await call({ dismiss: true });
  expect(d.isError).toBe(true);
  expect(d.content[0].text).toContain('backups can be postponed, not dismissed');
  expect((await call({ done: { date: '2026' } })).isError).toBe(true);
  expect(JSON.parse((await call({ until: '2099-01-01' })).content[0].text).recorded).toBe('postpone');
  expect(await run()).toBeUndefined(); // held until 2099
});
