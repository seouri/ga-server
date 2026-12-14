// Rebuilds config/endpoints.json from each vendor's public list of patient-facing R4 endpoints: each organization with its
// state, FHIR base and vendor. Run: node scripts/endpoints.ts [epic-brands.json [oracle-endpoints.json]]
// Epic: open.epic.com/Endpoints/Brands (~95 MB). Oracle Health: its Millennium patient list on GitHub.
import { readFileSync, writeFileSync } from 'node:fs';

const EPIC = 'https://open.epic.com/Endpoints/Brands';
const ORACLE = 'https://raw.githubusercontent.com/oracle-samples/ignite-endpoints/main/oracle_health_fhir_endpoints/millennium_patient_r4_endpoints.json';
type R = { resourceType: string; id: string; name?: string; address?: string | { state?: string }[]; endpoint?: { reference: string }[] };
type Org = { name: string; state: string; vendor: string; fhirBase: string };

const bundle = async (url: string, file?: string): Promise<R[]> => {
  let text: string;
  if (file) text = readFileSync(file, 'utf8');
  else {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url} answered ${r.status}`);
    text = await r.text();
  }
  return (JSON.parse(text) as { entry: { resource: R }[] }).entry.map((e) => e.resource);
};

// Organizations whose endpoint reference resolves; refs: how the list refers to an Endpoint (Epic urn:uuid:<id>, Oracle Endpoint/<id>).
function orgs(res: R[], vendor: string, ref: (id: string) => string): Org[] {
  // the same address with and without a final / is one portal (auth.ts trims it too)
  const trimmed = res.filter((r) => r.resourceType === 'Endpoint').map((r) => [ref(r.id), (r.address as string).replace(/\/+$/, '')] as const);
  // one spelling per address: Epic lists a few in two letter cases (one portal: auth.ts sameBase); the first in sort order (FHIR before fhir)
  const spelling = new Map<string, string>();
  for (const a of trimmed.map(([, a]) => a).sort()) if (!spelling.has(a.toLowerCase())) spelling.set(a.toLowerCase(), a);
  const base = new Map(trimmed.map(([r, a]) => [r, spelling.get(a.toLowerCase())!]));
  const out = res
    .filter((r) => r.resourceType === 'Organization' && r.name && r.endpoint?.length)
    .flatMap((o) => o.endpoint!.map((e) => ({ name: o.name!, state: (o.address as { state?: string }[] | undefined)?.[0]?.state ?? '', vendor, fhirBase: base.get(e.reference) })))
    .filter((o): o is Org => !!o.fhirBase);
  if (out.length < 500) throw new Error(`only ${out.length} ${vendor} organizations: not its endpoint list?`);
  return out;
}

const organizations = [
  ...orgs(await bundle(EPIC, process.argv[2]), 'epic', (id) => `urn:uuid:${id}`),
  ...orgs(await bundle(ORACLE, process.argv[3]), 'oracle', (id) => `Endpoint/${id}`),
]
  .sort((a, b) => a.name.localeCompare(b.name) || a.fhirBase.localeCompare(b.fhirBase))
  .filter((o, i, all) => !i || o.name !== all[i - 1].name || o.fhirBase !== all[i - 1].fhirBase); // a list may name one twice
writeFileSync(new URL('../config/endpoints.json', import.meta.url), `${JSON.stringify({ sources: [EPIC, ORACLE], fetched: new Date().toISOString().slice(0, 10), organizations }, null, 0).replaceAll('},{', '},\n{')}\n`);
console.log(`${organizations.length} organizations`);
