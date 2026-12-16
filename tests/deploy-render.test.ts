// The Render image and blueprint: what the image may take, what the blueprint asks for, what start.sh does.
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const read = (path: string) => readFileSync(path, 'utf8');
const lines = (path: string) =>
  read(path)
    .split('\n')
    .map((l) => l.replace(/\s+#.*$/, '').trim())
    .filter((l) => l && !l.startsWith('#'));

test('the image takes no record, backups or secrets', () => {
  const rules = lines('.dockerignore');
  expect(rules[0]).toBe('*');
  expect(rules.filter((r) => r.startsWith('!')).map((r) => r.slice(1))).toEqual([
    'package.json',
    'package-lock.json',
    'src',
    'config',
    'vendor',
    'scripts',
    'deploy',
    'relay',
  ]);
});

test('the blueprint asks for a setup code and a time zone and checks health', () => {
  const y = lines('render.yaml').map((l) => l.replace(/^- /, ''));
  for (const l of ['healthCheckPath: /healthz', 'numInstances: 1', "autoDeployTrigger: 'off'", 'mountPath: /data']) {
    expect(y).toContain(l);
  }
  for (const key of ['GA_SETUP_CODE', 'TZ']) {
    expect(y[y.indexOf(`key: ${key}`) + 1]).toBe('sync: false');
  }
});

test('start.sh prints no enrollment link and marks one container', () => {
  const s = read('deploy/render/start.sh');
  expect(s).not.toContain('passkey link');
  expect(s).toContain('GA_ONE_CONTAINER=1');
});
