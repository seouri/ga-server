import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';

const compose = readFileSync(new URL('../compose.yaml', import.meta.url), 'utf8');

// Every published port is loopback-only (the store, Medplum, the gateway), quoted or not; the store is chosen by
// .ga/config.json, never by compose.
test('compose publishes ports on 127.0.0.1 only and never sets GA_STORE', () => {
  const ports = (text: string) => [...text.matchAll(/^\s+- ['"]?([\d.]*:?(?:\d+|\$\{\w+:-\d+\}):\d+)['"]?\s*(?:#.*)?$/gm)].map((m) => m[1]);
  expect(ports(compose).length).toBeGreaterThan(3);
  for (const p of ports(compose)) expect(p).toMatch(/^127\.0\.0\.1:/);
  expect(ports("    ports:\n      - 8120:8120\n")).toEqual(['8120:8120']);
  expect(ports("    ports:\n      - '${GA_STORE_PORT:-8120}:8120'\n")).toEqual(['${GA_STORE_PORT:-8120}:8120']);
  expect(compose).not.toMatch(/GA_STORE:/);
});

// migrate-store opens .ga/store/ga.db itself: the ga-store container must not hold it open meanwhile (host and container
// locks on one file are not reliable across Docker Desktop's file sharing).
test('migrate-store stops ga-store with the writers and starts it again', async () => {
  const { dockerServices } = await import('../src/migrate-store.ts');
  const { commands } = dockerServices('.');
  expect(commands.stop).toBe('docker compose --profile sqlite stop ga-sync ga-gateway ga-store');
  expect(commands.start(false)).toBe('docker compose up -d ga-sync ga-gateway'); // not `start`: it cannot rerun the one-shot binary-perms they depend on
  expect(commands.start(true)).toBe('docker compose --profile sqlite up -d');
});

// Each store is a profile (COMPOSE_PROFILES in .env picks it): Medplum's services in medplum, ga-store and its backup in
// sqlite. ga-sync and ga-gateway run on either and require neither, so a switched install can drop Medplum entirely.
test('Medplum is the medplum profile, ga-store the sqlite one; ga-sync and ga-gateway require neither', () => {
  const service = (name: string) => compose.split(/^  (?=\S)/m).find((b) => b.startsWith(`${name}:`)) ?? '';
  for (const s of ['ga-store', 'ga-backup-store']) expect(service(s), s).toMatch(/^\s+profiles: \['sqlite'\]$/m);
  for (const s of ['postgres', 'redis', 'binary-perms', 'medplum-server', 'medplum-app', 'ga-backup']) expect(service(s), s).toMatch(/^\s+profiles: \['medplum'\]$/m);
  for (const s of ['ga-sync', 'ga-gateway']) {
    expect(service(s), s).not.toMatch(/profiles:/);
    expect(service(s), s).toMatch(/ga-store:\n\s+condition: service_started[^\n]*\n\s+required: false/);
    expect(service(s), s).toMatch(/medplum-server:\n\s+condition: service_healthy[^\n]*\n\s+required: false/);
  }
});

// C-CDA converts in process (vendor/medplum-ccda): no converter service, no ccda profile.
test('compose has no fhir-converter', () => {
  expect(compose).not.toMatch(/fhir-converter|profiles: \['ccda'\]/);
});

test('only ga-gateway has a fixed hostname: a recreated gateway knows its own dead import lock, and ga-sync (same low pid in its container) never shares it', () => {
  const service = (name: string) => compose.split(/^  (?=\S)/m).find((b) => b.startsWith(`${name}:`)) ?? '';
  expect(service('ga-gateway')).toMatch(/\n\s+hostname: ga-gateway\n/);
  expect(service('ga-sync')).not.toMatch(/hostname:/);
});

// A second person's copy writes its own store port into .ga/config.json (storeUrl, for its host CLI): inside the container
// ga-store must still listen on 8120, where its published port, its healthcheck and ga-sync and ga-gateway reach it.
test('ga-store listens on 8120 inside whatever storeUrl the config holds; the services reach it by name', () => {
  const service = (name: string) => compose.split(/^  (?=\S)/m).find((b) => b.startsWith(`${name}:`)) ?? '';
  for (const s of ['ga-store', 'ga-sync', 'ga-gateway']) expect(service(s), s).toMatch(/^\s+GA_STORE_URL: 'http:\/\/ga-store:8120\/'( +#.*)?$/m);
  expect(service('ga-store')).toMatch(/'127\.0\.0\.1:\$\{GA_STORE_PORT:-8120\}:8120'/);
});
