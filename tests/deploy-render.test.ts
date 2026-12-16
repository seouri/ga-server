// The Render image and blueprint: what the image may take, what the blueprint asks for, what start.sh does.
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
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
    '.claude/skills',
  ]);
});

// Chat-app instructions and share questions read the skills at run time: a file the image leaves out is a 500 on every /mcp call.
test('every file src reads beside itself is in the image', () => {
  const allowed = lines('.dockerignore').filter((r) => r.startsWith('!')).map((r) => r.slice(1));
  const reads: string[] = [];
  for (const f of readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))) {
    for (const m of read(join('src', f)).matchAll(/new URL\(['`]((?:\.\.\/)+[^'`$]+)/g)) reads.push(relative('.', resolve(dirname(join('src', f)), m[1])));
  }
  expect(reads).toContain('.claude/skills/ga/SKILL.md');
  expect(reads.filter((p) => !allowed.some((a) => p === a || p.startsWith(`${a}/`)))).toEqual([]);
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
