// Weight-for-age and height-for-age z-scores of a child, as the CDC recommends for the United States: the WHO growth standards
// under 24 months, the CDC 2000 growth charts from 2 to 20 years. Methods and references: docs/clinical-methods.md.
// config/growth-reference.json holds the published L, M, S parameters: WHO by day of age (0 to 731), CDC by half month (23.5 to 240).
import { readFileSync } from 'node:fs';

type Row = [number, number, number, number, number, number]; // weight L, M, S; height (length) L, M, S
type Ref = { cdc: { ages: number[]; boys: Row[]; girls: Row[] }; who: { boys: Row[]; girls: Row[] } };
export type GrowthMeasure = 'weight' | 'height'; // kg; cm
// implausible: the reason the value is outside the published limits for a biologically plausible value (below), if it is.
export type GrowthZ = { z: number; reference: 'WHO' | 'CDC 2000'; implausible?: string };

let ref: Ref | undefined;
const table = (): Ref => (ref ??= JSON.parse(readFileSync(new URL('../config/growth-reference.json', import.meta.url), 'utf8')) as Ref);
const DAYS_PER_MONTH = 30.4375;
const lmsZ = (x: number, l: number, m: number, s: number): number => (Math.abs(l) < 0.01 ? Math.log(x / m) / s : ((x / m) ** l - 1) / (l * s));
const lmsValue = (z: number, l: number, m: number, s: number): number => (Math.abs(l) < 0.01 ? m * Math.exp(s * z) : m * (1 + l * s * z) ** (1 / l));

// The z-score at an age in days. Under 24 months: WHO, the table row of that day; a weight z beyond 3 (or -3) is measured in
// units of the distance between the 2nd and 3rd standard deviations, as WHO specifies. From 24 months: CDC 2000, its parameters
// interpolated between the half-month ages. No reference past 240 months, for a value that is not positive, or before birth.
export function growthZAtAge(measure: GrowthMeasure, sex: 'male' | 'female', ageDays: number, value: number): GrowthZ | undefined {
  if (!(value > 0) || !(ageDays >= 0)) return undefined;
  const t = table(), o = measure === 'weight' ? 0 : 3;
  if (ageDays < 24 * DAYS_PER_MONTH) {
    const row = (sex === 'male' ? t.who.boys : t.who.girls)[Math.round(ageDays)];
    if (!row) return undefined;
    const [l, m, s] = [row[o], row[o + 1], row[o + 2]];
    let z = lmsZ(value, l, m, s);
    if (measure === 'weight' && z > 3) { const sd3 = lmsValue(3, l, m, s); z = 3 + (value - sd3) / (sd3 - lmsValue(2, l, m, s)); }
    if (measure === 'weight' && z < -3) { const sd3 = lmsValue(-3, l, m, s); z = -3 + (value - sd3) / (lmsValue(-2, l, m, s) - sd3); }
    return { z, reference: 'WHO', ...flag(measure, 'WHO', z) };
  }
  const months = ageDays / DAYS_PER_MONTH, ages = t.cdc.ages, rows = sex === 'male' ? t.cdc.boys : t.cdc.girls;
  if (months > ages[ages.length - 1]) return undefined;
  let i = 0;
  while (i < ages.length - 2 && ages[i + 1] <= months) i++;
  const f = Math.max(0, Math.min(1, (months - ages[i]) / (ages[i + 1] - ages[i])));
  const at = (k: number) => rows[i][o + k] + f * (rows[i + 1][o + k] - rows[i][o + k]);
  const [l, m, s] = [at(0), at(1), at(2)];
  // The CDC's modified z: the distance from the median in units of half the distance from the median to z +2 (above it) or -2 (below).
  const modified = (value - m) / (0.5 * Math.abs(lmsValue(value > m ? 2 : -2, l, m, s) - m));
  return { z: lmsZ(value, l, m, s), reference: 'CDC 2000', ...flag(measure, 'CDC 2000', modified) };
}

// A date as written (its first ten characters, YYYY-MM-DD) as a day number.
const day = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86400000;
// Biologically implausible values (docs/z-scores.md), as each reference's own program flags them: WHO (its anthro package) on the
// z-score, weight below -6 or above 5, length or height below -6 or above 6; the CDC (its SAS program for the 2000 charts, cut
// points of 2016) on the modified z-score, weight below -5 or above 8, height below -5 or above 4. A value at a limit stands.
export const IMPLAUSIBLE: Record<GrowthZ['reference'], Record<GrowthMeasure, [number, number]>> = {
  WHO: { weight: [-6, 5], height: [-6, 6] },
  'CDC 2000': { weight: [-5, 8], height: [-5, 4] },
};
export function flag(measure: GrowthMeasure, reference: GrowthZ['reference'], score: number): { implausible?: string } {
  const [lo, hi] = IMPLAUSIBLE[reference][measure];
  if (score >= lo && score <= hi) return {};
  const what = reference === 'WHO' ? `z ${Math.round(score * 100) / 100}` : `modified z ${Math.round(score * 100) / 100}`;
  return { implausible: `outside ${reference === 'WHO' ? "WHO's" : "the CDC's"} limits for a plausible ${measure} (${what}; limits ${lo} to ${hi})` };
}

// The same from dates as written (YYYY-MM-DD, or the first ten characters of a date and time): age in whole days.
export function growthZ(measure: GrowthMeasure, sex: string | undefined, birthDate: string | undefined, date: string, value: number): GrowthZ | undefined {
  if ((sex !== 'male' && sex !== 'female') || !birthDate || !/^\d{4}-\d{2}-\d{2}/.test(birthDate) || !/^\d{4}-\d{2}-\d{2}/.test(date)) return undefined;
  return growthZAtAge(measure, sex, day(date) - day(birthDate), value);
}

// Screening of a series of z-scores for readings that are probably errors (a mistyped weight, a wrong unit). These rules are
// heuristics and are expected to change; whatever they are, they live here and are described in docs/z-scores.md.
// Today: (1) a value outside the published limits for a plausible value (implausible, above); (2) a z-score that differs by 2 standard deviations or more
// from the last accepted one, when that one is no more than a year older, unless the next reading agrees with it: two readings
// in a row that agree outvote the one before them, which is set aside instead (a wrong first reading). A screened reading is not drawn as a value: the page
// shows a small red question mark in its place. Nothing is removed from the record.
export const Z_SCREEN = { maxJump: 2, jumpDays: 365 };
export type ZPoint = { t: string; z: number; implausible?: string };
// For each point, in the order given (oldest first): undefined when it stands, else the reason it is set aside.
export function screenZ(points: ZPoint[], rule = Z_SCREEN): (string | undefined)[] {
  const out: (string | undefined)[] = [];
  const near = (a: ZPoint, b: ZPoint) => day(b.t) - day(a.t) <= rule.jumpDays;
  let last: number | undefined, pending: number | undefined; // the last accepted reading; the reading just set aside as a jump from it
  points.forEach((p, i) => {
    if (p.implausible) return void out.push(p.implausible);
    const a = last === undefined ? undefined : points[last];
    if (a && near(a, p) && Math.abs(p.z - a.z) >= rule.maxJump) {
      const b = pending === undefined ? undefined : points[pending];
      if (b && near(b, p) && Math.abs(p.z - b.z) < rule.maxJump) { // two readings in a row agree: the one they both leave is the odd one
        out[last!] = `the two readings after it agree with each other and differ from it by ${rule.maxJump} standard deviations or more within a year (z ${a.z} on ${a.t.slice(0, 10)}, then ${b.z} and ${p.z})`;
        out[pending!] = undefined;
        last = i; pending = undefined;
        return void out.push(undefined);
      }
      pending = i;
      return void out.push(`a change of ${Math.round(Math.abs(p.z - a.z) * 100) / 100} standard deviations within a year of the reading before it (z ${a.z} on ${a.t.slice(0, 10)}, then ${p.z})`);
    }
    last = i; pending = undefined;
    out.push(undefined);
  });
  return out;
}
