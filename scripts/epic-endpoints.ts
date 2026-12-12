// Rebuilds config/endpoints.json from Epic's public list of organizations (open.epic.com/Endpoints/Brands, ~95 MB):
// each organization that has a patient-facing R4 endpoint, with its state and FHIR base. Run: node scripts/epic-endpoints.ts [brands.json]
import { readFileSync, writeFileSync } from 'node:fs';

const SOURCE = 'https://open.epic.com/Endpoints/Brands';
type R = { resourceType: string; id: string; name?: string; address?: string | { state?: string }[]; endpoint?: { reference: string }[] };

const download = async (): Promise<string> => {
  const r = await fetch(SOURCE);
  if (!r.ok) throw new Error(`Epic answered ${r.status} for ${SOURCE}`);
  return r.text();
};
const bundle = JSON.parse(process.argv[2] ? readFileSync(process.argv[2], 'utf8') : await download()) as { entry: { resource: R }[] };
const res = bundle.entry.map((e) => e.resource);
// the same address with and without a final / is one portal (auth.ts trims it too)
const trimmed = res.filter((r) => r.resourceType === 'Endpoint').map((r) => [`urn:uuid:${r.id}`, (r.address as string).replace(/\/+$/, '')] as const);
// one spelling per address: Epic lists a few in two letter cases (one portal: auth.ts sameBase); the first in sort order (FHIR before fhir)
const spelling = new Map<string, string>();
for (const a of trimmed.map(([, a]) => a).sort()) if (!spelling.has(a.toLowerCase())) spelling.set(a.toLowerCase(), a);
const base = new Map(trimmed.map(([ref, a]) => [ref, spelling.get(a.toLowerCase())!]));
const organizations = res
  .filter((r) => r.resourceType === 'Organization' && r.name && r.endpoint?.length)
  .flatMap((o) => o.endpoint!.map((e) => ({ name: o.name!, state: (o.address as { state?: string }[] | undefined)?.[0]?.state ?? '', vendor: 'epic', fhirBase: base.get(e.reference) })))
  .filter((o): o is { name: string; state: string; vendor: string; fhirBase: string } => !!o.fhirBase)
  .sort((a, b) => a.name.localeCompare(b.name) || a.fhirBase.localeCompare(b.fhirBase))
  .filter((o, i, all) => !i || o.name !== all[i - 1].name || o.fhirBase !== all[i - 1].fhirBase); // Epic lists a few twice
if (organizations.length < 500) throw new Error(`only ${organizations.length} organizations: not Epic's brands file?`);
writeFileSync(new URL('../config/endpoints.json', import.meta.url), `${JSON.stringify({ source: SOURCE, fetched: new Date().toISOString().slice(0, 10), organizations }, null, 0).replaceAll('},{', '},\n{')}\n`);
console.log(`${organizations.length} organizations`);
