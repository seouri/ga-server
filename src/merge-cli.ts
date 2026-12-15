// `ga duplicates merge`, `ga merge A B`, `ga merge --log` (docs/superpowers/specs/2026-12-15-merge-duplicates-design.md).
import type { MedplumClient } from '@medplum/core';
import type { Extension, Observation, Resource } from '@medplum/fhirtypes';
import { GaError } from './config.ts';
import { DUP_OF, sameLabResult } from './engine.ts';
import { arrivedAt } from './identity.ts';
import { mergeLog, mergeRecords, planMerge } from './merge.ts';

const BY = 'ga-server-cli';
const USAGE = 'usage: ga duplicates merge [--yes] | ga merge <Type/id> <Type/id> [--yes] | ga merge --log';
type Pair = { keep: string; drop: string; date: string; name: string; value: string };

const refOf = (r: Resource) => `${r.resourceType}/${r.id}`;
const o = (r: Resource) => r as Observation;
export const date = (r: Resource) => (o(r).effectiveDateTime ?? '').slice(0, 10);
export const name = (r: Resource) => o(r).code?.text ?? o(r).code?.coding?.find((c) => c.display)?.display ?? '';
export const value = (r: Resource) => o(r).valueQuantity ? [o(r).valueQuantity?.value, o(r).valueQuantity?.unit].filter((x) => x !== undefined).join(' ') : (o(r).valueString ?? '');
export const source = (r: Resource) => (r.meta?.tag ?? []).filter((t) => t.code?.startsWith('src-')).map((t) => t.code).join(', ') || 'unknown source';
const arrived = (r: Resource) => Date.parse(arrivedAt(r) ?? '') || 0;
const partners = (r: Resource) => ((r as Resource & { extension?: Extension[] }).extension ?? []).filter((e) => e.url === DUP_OF).map((e) => e.valueReference?.reference ?? '');

// Flagged pairs the automatic rule would merge: each once, only when each record's flagged partners hold no other match.
export async function safePairs(client: MedplumClient): Promise<Pair[]> {
  const flagged = await client.searchResources('Observation', { _tag: 'urn:ga-server:tag|possible-duplicate', _count: '1000' }, { cache: 'no-cache' });
  const byRef = new Map(flagged.map((r) => [refOf(r), r]));
  const matches = (r: Resource) => partners(r).flatMap((p) => byRef.get(p) ?? []).filter((p) => sameLabResult(r, p));
  const seen = new Set<string>();
  const out: Pair[] = [];
  for (const r of flagged) {
    const [p, ...more] = matches(r);
    if (!p || more.length || matches(p).length !== 1 || seen.has(refOf(p))) continue;
    seen.add(refOf(r));
    // No arrival extension: stored before arrival tracking, so earliest.
    const [keep, drop] = arrived(p) < arrived(r) ? [p, r] : [r, p];
    out.push({ keep: refOf(keep), drop: refOf(drop), date: date(keep), name: name(keep), value: value(keep) });
  }
  return out;
}

export async function mergeCommand(client: MedplumClient, argv: string[], out: (line: string) => void, opts: { lockDir?: string } = {}): Promise<void> {
  const yes = argv[argv.length - 1] === '--yes';
  const args = yes ? argv.slice(0, -1) : argv;
  if (args.length === 2 && args[0] === 'duplicates' && args[1] === 'merge') {
    const pairs = await safePairs(client);
    if (!yes) {
      for (const p of pairs) out(`${p.date}  ${p.name}  ${p.value}  keep ${p.keep}  drop ${p.drop}`);
      out(pairs.length ? `${pairs.length} pairs to merge; run with --yes to merge them` : 'no pairs to merge');
      return;
    }
    for (const p of pairs) await mergeRecords(client, p.keep, p.drop, BY, opts);
    out(`merged ${pairs.length} pairs`);
  } else if (args.length === 3 && args[0] === 'merge' && !args[1].startsWith('-') && !args[2].startsWith('-')) {
    const [, a, b] = args;
    if (yes) {
      await mergeRecords(client, a, b, BY, opts);
      out(`merged ${b} into ${a}`);
      return;
    }
    const { keep, drop, merged } = await planMerge(client, a, b);
    out(`keep ${a}: ${date(keep)} ${name(keep)} ${value(keep)} (${source(keep)})`);
    out(`drop ${b}: ${date(drop)} ${name(drop)} ${value(drop)} (${source(drop)})`);
    out(`result: ${date(merged)} ${value(merged)}`);
    out('run with --yes to merge');
  } else if (!yes && argv.length === 2 && argv[0] === 'merge' && argv[1] === '--log') {
    for (const e of await mergeLog(client)) out(`${e.date}  ${e.name ?? ''}  kept ${e.kept}  dropped ${e.dropped}  by ${e.by}`);
  } else throw new GaError(USAGE);
}
