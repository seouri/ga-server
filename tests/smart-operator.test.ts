import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { operatorCommand } from '../src/smart/cli.ts';
import { chosenRegistration, loadDefaultOperator, operatorChanges, parseOperator, pinnedOperator } from '../src/smart/operator.ts';
import { GaError } from '../src/config.ts';
import { writeApp } from '../src/smart/store.ts';

const reg = (o = {}) => ({ vendor: 'epic', environment: 'production', clientId: 'abc', ...o });
const op = (o = {}) => ({ name: 'T', relay: 'https://a.example/', registrations: [reg()], ...o });
let dir: string;
beforeEach(() => void (dir = mkdtempSync(join(tmpdir(), 'ga-operator-'))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));
const put = (name: string, v: unknown) => (writeFileSync(join(dir, name), JSON.stringify(v)), join(dir, name));

test('parseOperator rejects bad files and accepts the shipped one', () => {
  expect(() => parseOperator(op({ relay: undefined }))).toThrow(/relay/);
  expect(() => parseOperator(op({ relay: 'http://example.org/' }))).toThrow(/relay/);
  expect(() => parseOperator(op({ registrations: [reg({ clientId: '' })] }))).toThrow(/clientId/);
  expect(() => parseOperator(op({ registrations: [reg(), reg()] }))).toThrow(/duplicate epic\/production/);
  expect(parseOperator(op({ relay: 'http://127.0.0.1:1/' })).relay).toBe('http://127.0.0.1:1/');
  // the page loads relay.js and allow.json relative to its own address: a folder URL needs its trailing slash
  expect(() => parseOperator(op({ relay: 'https://a.example/relay' }))).toThrow(/relay/);
  expect(parseOperator(op({ relay: 'https://a.example/relay/index.html' })).relay).toBe('https://a.example/relay/index.html');
  expect(loadDefaultOperator().registrations).toHaveLength(3);
});

test('chosenRegistration: pinned operator, else own app, else shipped default', () => {
  expect(chosenRegistration(dir, 'epic', 'production')).toMatchObject({ kind: 'operator', operator: { name: 'GA' } });
  writeApp(dir, { clientId: 'own' });
  expect(chosenRegistration(dir, 'epic', 'production')).toEqual({ kind: 'own', clientId: 'own' });
  put('operator.json', op());
  expect(chosenRegistration(dir, 'epic', 'production')).toMatchObject({ kind: 'operator', registration: { clientId: 'abc' } });
  expect(chosenRegistration(dir, 'epic', 'sandbox')).toBeUndefined();
});

test('operatorChanges names a relay change on its own line', () => {
  expect(operatorChanges(parseOperator(op()), parseOperator(op({ relay: 'https://b.example/' })))).toEqual(['relay: https://a.example/ → https://b.example/']);
});

test('operatorChanges shows the old and new values of a changed registration', () => {
  const next = parseOperator(op({ registrations: [reg({ clientId: 'xyz', dynamicRegistration: true })] }));
  expect(operatorChanges(parseOperator(op()), next)).toEqual(['changed epic/production: clientId abc → xyz, dynamicRegistration (unset) → true']);
});

test('operatorChanges treats an absent dynamicRegistration as false', () => {
  expect(operatorChanges(parseOperator(op()), parseOperator(op({ registrations: [reg({ dynamicRegistration: false })] })))).toEqual([]);
});

test('parseOperator ignores a scopes field: GA always requests its own read-only scopes', () => {
  expect(parseOperator(op({ registrations: [reg({ scopes: 'patient/*.write' })] })).registrations[0]).not.toHaveProperty('scopes');
});

test('operator update without --yes prints the change and keeps the pin; --yes applies', async () => {
  const from = put('src.json', op());
  const lines: string[] = [];
  await operatorCommand(['use', from], dir, (s) => lines.push(s));
  put('src.json', op({ relay: 'https://b.example/' }));
  lines.length = 0;
  await operatorCommand(['update'], dir, (s) => lines.push(s));
  expect(lines).toEqual(['relay: https://a.example/ → https://b.example/', 'run ga operator update --yes to apply']);
  expect(JSON.parse(readFileSync(join(dir, 'operator.json'), 'utf8')).relay).toBe('https://a.example/');
  await operatorCommand(['update', '--yes'], dir, () => undefined);
  expect(JSON.parse(readFileSync(join(dir, 'operator.json'), 'utf8')).relay).toBe('https://b.example/');
  lines.length = 0;
  await operatorCommand(['update'], dir, (s) => lines.push(s));
  expect(lines).toEqual(['operator unchanged']);
});

test('operator check: relay 200 is ok, 404 is not; vendor clients not checked', async () => {
  const { createServer } = await import('node:http');
  const s = createServer((req, res) => void res.writeHead(req.url === '/ok/' ? 200 : 404).end());
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(s.address() as { port: number }).port}`;
  try {
    for (const [path, word] of [['/ok/', 'ok'], ['/no/', 'not reachable']]) {
      const lines: string[] = [];
      process.exitCode = undefined;
      await operatorCommand(['check', put('c.json', op({ relay: `${base}${path}` }))], dir, (l) => lines.push(l));
      expect(lines[1]).toContain(`: ${word}`);
      expect(lines[2]).toBe('epic/production client: not checked');
    }
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = undefined;
    s.close();
  }
});

test('a corrupt pinned operator file is a GaError, for bad JSON and for a schema failure', () => {
  const msg = /pinned operator\.json is unreadable: run ga operator use <path\|url\|default> to replace it/;
  writeFileSync(join(dir, 'operator.json'), '{nope');
  expect(() => chosenRegistration(dir, 'epic', 'production')).toThrow(GaError);
  expect(() => chosenRegistration(dir, 'epic', 'production')).toThrow(msg);
  put('operator.json', op({ relay: 'http://example.org/' }));
  // a schema failure names the field, so the person knows what to fix
  expect(() => pinnedOperator(dir)).toThrow('pinned operator.json: operator file: invalid relay (needs https, and a folder URL ending in / or a page ending in .html); run ga operator use <path|url|default> to replace it');
});

test('an oracle registration parses; an unknown vendor does not', () => {
  expect(parseOperator({ name: 'Op', relay: 'https://op.example/relay/', registrations: [reg({ vendor: 'oracle' })] }).registrations[0].vendor).toBe('oracle');
  expect(() => parseOperator({ name: 'Op', relay: 'https://op.example/relay/', registrations: [reg({ vendor: 'cerner' })] })).toThrow(/vendor/);
});

test("a person's own app.json is an Epic registration unless it names its vendor", () => {
  writeApp(dir, { clientId: 'own-epic' });
  expect(chosenRegistration(dir, 'oracle', 'sandbox')).not.toMatchObject({ kind: 'own' });
  writeApp(dir, { clientId: 'own-oracle', vendor: 'oracle' });
  expect(chosenRegistration(dir, 'oracle', 'sandbox')).toEqual({ kind: 'own', clientId: 'own-oracle' });
  expect(chosenRegistration(dir, 'epic', 'production')).toMatchObject({ kind: 'operator' });
});

test('the shipped operator has the Oracle Health sandbox registration (public, refresh token)', () => {
  expect(loadDefaultOperator().registrations.find((r) => r.vendor === 'oracle' && r.environment === 'sandbox')).toEqual({ vendor: 'oracle', environment: 'sandbox', clientId: '1d773079-e620-4250-adba-93df4ba99bbb' });
});
