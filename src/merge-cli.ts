// `ga duplicates merge`, `ga merge A B`, `ga merge --log` (docs/superpowers/specs/2026-12-15-merge-duplicates-design.md).
import type { MedplumClient } from '@medplum/core';
import type { Extension, Identifier, Resource } from '@medplum/fhirtypes';
import { GaError } from './config.ts';
import { DUP_OF, sameLabResult } from './engine.ts';
import { arrivedAt } from './identity.ts';
import { date, mergeLog, mergeRecords, name, planMerge, source, value } from './merge.ts';

const BY = 'ga-server-cli';
const USAGE = 'usage: ga duplicates merge [--yes] | ga merge <Type/id> <Type/id> [--yes] | ga merge --log';
type Pair = { keep: string; drop: string; date: string; name: string; value: string };

const refOf = (r: Resource) => `${r.resourceType}/${r.id}`;
const arrived = (r: Resource) => Date.parse(arrivedAt(r) ?? '') || 0;
const partners = (r: Resource) => ((r as Resource & { extension?: Extension[] }).extension ?? []).filter((e) => e.url === DUP_OF).map((e) => e.valueReference?.reference ?? '');

const ids = (r: Resource) => ((r as Resource & { identifier?: Identifier[] }).identifier ?? []).map((i) => `${i.system}|${i.value}`);
const pairKey = (a: string, b: string) => [a, b].sort().join(' ');

// Flagged pairs the automatic rule would merge: each once, only when each record's flagged partners hold no other match.
// Also a merge stopped before its delete (the partner already holds all of the record's identifiers), the partner kept.
// `manual`: the other flagged pairs, which need `ga merge`.
export async function safePairs(client: MedplumClient): Promise<{ pairs: Pair[]; manual: number }> {
  const flagged = await client.searchResources('Observation', { _tag: 'urn:ga-server:tag|possible-duplicate', _count: '1000' }, { cache: 'no-cache' });
  const byRef = new Map<string, Resource>(flagged.map((r) => [refOf(r), r]));
  const matches = (r: Resource) => partners(r).flatMap((p) => byRef.get(p) ?? []).filter((p) => sameLabResult(r, p));
  const seen = new Set<string>();
  const out: Pair[] = [];
  const all = new Set(flagged.flatMap((r) => partners(r).map((p) => pairKey(refOf(r), p))));
  const push = (keep: Resource, drop: Resource) => {
    seen.add(refOf(keep)).add(refOf(drop));
    all.delete(pairKey(refOf(keep), refOf(drop)));
    out.push({ keep: refOf(keep), drop: refOf(drop), date: date(keep), name: name(keep), value: value(keep) });
  };
  for (const r of flagged) {
    if (seen.has(refOf(r))) continue;
    // A stopped merge: its kept record lost the flag, so read it.
    const stopped = await (async () => {
      for (const ref of partners(r)) {
        const p = byRef.get(ref) ?? (await client.readReference({ reference: ref }, { cache: 'no-cache' }).catch(() => undefined));
        if (p && !seen.has(ref) && ids(r).length && ids(r).every((i) => ids(p).includes(i))) return p;
      }
    })();
    if (stopped) {
      push(stopped, r);
      continue;
    }
    const [p, ...more] = matches(r);
    if (!p || more.length || matches(p).length !== 1 || seen.has(refOf(p))) continue;
    // No arrival extension: stored before arrival tracking, so earliest.
    const [keep, drop] = arrived(p) < arrived(r) ? [p, r] : [r, p];
    push(keep, drop);
  }
  return { pairs: out, manual: all.size };
}

export async function mergeCommand(client: MedplumClient, argv: string[], out: (line: string) => void, opts: { lockDir?: string } = {}): Promise<void> {
  const yes = argv[argv.length - 1] === '--yes';
  const args = yes ? argv.slice(0, -1) : argv;
  if (args.length === 2 && args[0] === 'duplicates' && args[1] === 'merge') {
    const { pairs, manual } = await safePairs(client);
    if (!yes) {
      for (const p of pairs) out(`${p.date}  ${p.name}  ${p.value}  keep ${p.keep}  drop ${p.drop}`);
      out(pairs.length ? `${pairs.length} pairs to merge; run with --yes to merge them` : 'no pairs to merge');
      if (manual) out(`${manual} flagged pairs need a manual merge (ga merge)`);
      return;
    }
    for (const [i, p] of pairs.entries()) {
      try {
        await mergeRecords(client, p.keep, p.drop, BY, opts);
      } catch (e) {
        out(`merged ${i} of ${pairs.length}; finish with: ga merge ${p.keep} ${p.drop} --yes`);
        throw e;
      }
    }
    out(`merged ${pairs.length} pairs`);
  } else if (args.length === 3 && args[0] === 'merge' && !args[1].startsWith('-') && !args[2].startsWith('-')) {
    const [, a, b] = args;
    if (yes) {
      await mergeRecords(client, a, b, BY, opts);
      out(`merged ${b} into ${a}`);
      return;
    }
    const { keep, drop, merged, values } = await planMerge(client, a, b);
    out(`keep ${a}: ${date(keep)} ${name(keep)} ${value(keep)} (${source(keep)})`);
    out(`drop ${b}: ${date(drop)} ${name(drop)} ${value(drop)} (${source(drop)})`);
    out(`result: ${date(merged)} ${value(merged)}`);
    out(`values from ${values.from}: ${values.why}`);
    out('run with --yes to merge');
  } else if (!yes && argv.length === 2 && argv[0] === 'merge' && argv[1] === '--log') {
    for (const e of await mergeLog(client)) out(`${e.date}  ${e.name ?? ''}  kept ${e.kept}  dropped ${e.dropped}  by ${e.by}`);
  } else throw new GaError(USAGE);
}
