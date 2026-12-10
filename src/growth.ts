// Weight-for-age and height-for-age z-scores of a child, as the CDC recommends for the United States: the WHO growth standards
// under 24 months, the CDC 2000 growth charts from 2 to 20 years; BMI-for-age z-score and percentile from 2 to 20 years by the
// CDC's extended BMI-for-age charts (2022). Methods and references: docs/z-scores.md.
// The L, M, S parameters are read from the CDC's own files in config/growth (byte for byte as cdc.gov serves them; README there):
// WHO by month of age (0 to 24), CDC at mid-month ages (24, 24.5, 25.5, ... 239.5, 240; the BMI file also 240.5).
import { readFileSync } from 'node:fs';

export type GrowthMeasure = 'weight' | 'height' | 'bmi'; // kg; cm; kg/m2
// implausible: the reason the value is outside the published limits for a biologically plausible value (below), if it is.
// percentile: BMI only (above the 95th, the CDC's extended percentile, which z follows).
export type GrowthZ = { z: number; reference: 'WHO' | 'CDC 2000' | 'CDC 2022 extended'; percentile?: number; implausible?: string };
type Sex = 'male' | 'female';
type Table = { ages: number[]; l: number[]; m: number[]; s: number[] }; // ascending ages in months

const FILES: Record<GrowthMeasure, { who?: Record<Sex, string>; cdc: string }> = {
  weight: { who: { male: 'WHO-Boys-Weight-for-age-Percentiles.csv', female: 'WHO-Girls-Weight-for-age-Percentiles.csv' }, cdc: 'wtage.csv' },
  height: { who: { male: 'WHO-Boys-Length-for-age-Percentiles.csv', female: 'WHO-Girls-Length-for-age-Percentiles.csv' }, cdc: 'statage.csv' },
  bmi: { cdc: 'bmi-age-2022.csv' }, // the CDC hosts no WHO BMI table, and recommends none under 2 years
};
// One CDC file as a table, by column name. The files keep the CDC's bytes: CR LF line endings, and a BOM in the WHO files.
// A row whose age is not a number is dropped (a repeated header row, as some other CDC files have). sex: keep the rows of that
// Sex (1 male, 2 female), for the CDC files; the WHO files are one per sex and have no Sex column. Column names in any case
// (the BMI file's are lower case).
function read(name: string, sex?: Sex): Table {
  const [head, ...lines] = readFileSync(new URL(`../config/growth/${name}`, import.meta.url), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim());
  const cols = head.split(',').map((c) => c.trim().toLowerCase()), at = (c: string) => { const i = cols.indexOf(c.toLowerCase()); if (i < 0) throw new Error(`${name}: no ${c} column`); return i; };
  const [age, l, m, s, sx] = [at(sex ? 'Agemos' : 'Month'), at('L'), at('M'), at('S'), sex ? at('Sex') : -1];
  const rows = lines.map((x) => x.split(',').map(Number)).filter((r) => Number.isFinite(r[age]) && (!sex || r[sx] === (sex === 'male' ? 1 : 2))).sort((a, b) => a[age] - b[age]);
  if (!rows.length) throw new Error(`${name}: no rows${sex ? ` for ${sex}` : ''}`);
  return { ages: rows.map((r) => r[age]), l: rows.map((r) => r[l]), m: rows.map((r) => r[m]), s: rows.map((r) => r[s]) };
}
const tables = new Map<string, Table>();
const table = (measure: GrowthMeasure, reference: GrowthZ['reference'], sex: Sex): Table => {
  const key = `${measure}|${reference}|${sex}`;
  return tables.get(key) ?? tables.set(key, reference === 'WHO' ? read(FILES[measure].who![sex]) : read(FILES[measure].cdc, sex)).get(key)!;
};
// L, M and S at an age in months, interpolated linearly between the two rows around it; undefined outside the table's ages.
function lmsAt(t: Table, months: number): [number, number, number] | undefined {
  const n = t.ages.length;
  if (months < t.ages[0] || months > t.ages[n - 1]) return undefined;
  let i = 0;
  while (i < n - 2 && t.ages[i + 1] <= months) i++;
  const f = n === 1 ? 0 : (months - t.ages[i]) / (t.ages[i + 1] - t.ages[i]);
  const at = (v: number[]) => v[i] + f * (v[i + 1] - v[i]);
  return [at(t.l), at(t.m), at(t.s)];
}

const DAYS_PER_MONTH = 30.4375;
// The log form is the limit at L = 0 only: rows with L near 0 (-0.003 in statage.csv at 39.5 months) take the power form, as the CDC does.
const lmsZ = (x: number, l: number, m: number, s: number): number => (l === 0 ? Math.log(x / m) / s : Math.expm1(l * Math.log(x / m)) / (l * s)); // expm1: exact for tiny L too
const lmsValue = (z: number, l: number, m: number, s: number): number => (l === 0 ? m * Math.exp(s * z) : m * (1 + l * s * z) ** (1 / l));

// The standard normal tail Q(x) = 1 - Φ(x), accurate in relative terms far into the tail (erfc: Numerical Recipes' Chebyshev fit,
// relative error below 1.2e-7), and its inverse (Acklam's algorithm, relative error below 1.2e-9), for a tail probability.
const upperTail = (x: number): number => {
  const a = Math.abs(x) / Math.SQRT2, t = 1 / (1 + 0.5 * a);
  const erfc = t * Math.exp(-a * a - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807
    + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? erfc / 2 : 1 - erfc / 2;
};
const zOfUpperTail = (q: number): number => { // the z with Q(z) = q
  if (q > 0.5) return -zOfUpperTail(1 - q);
  if (q > 0.02425) {
    const r = (0.5 - q) ** 2, u = 0.5 - q;
    return (((((-39.69683028665376 * r + 220.9460984245205) * r - 275.9285104469687) * r + 138.357751867269) * r - 30.66479806614716) * r + 2.506628277459239) * u
      / (((((-54.47609879822406 * r + 161.5858368580409) * r - 155.6989798598866) * r + 66.80131188771972) * r - 13.28068155288572) * r + 1);
  }
  const r = Math.sqrt(-2 * Math.log(q));
  return -(((((-0.007784894002430293 * r - 0.3223964580411365) * r - 2.400758277161838) * r - 2.549732539343734) * r + 4.374664141464968) * r + 2.938163982698783)
    / ((((0.007784695709041462 * r + 0.3224671290700398) * r + 2.445134137142996) * r + 3.754408661907416) * r + 1);
};
const Z95 = 1.6448536269514722;
// BMI-for-age at one age, by the CDC's extended charts (2022): at or below the 95th percentile the LMS z-score of the 2000 charts;
// above it, percentile = 90 + 10 x Φ((BMI - P95) / sigma), z from that percentile. sigma is the CDC's regression on age in years.
function bmiZ(bmi: number, [l, m, s]: [number, number, number], sex: Sex, months: number): { z: number; percentile: number } {
  const p95 = lmsValue(Z95, l, m, s);
  if (bmi <= p95) { const z = lmsZ(bmi, l, m, s); return { z, percentile: 100 * (1 - upperTail(z)) }; }
  const y = months / 12, sigma = sex === 'female' ? 0.8334 + 0.3712 * y - 0.0011 * y * y : 0.3728 + 0.5196 * y - 0.0091 * y * y;
  const tail = 0.1 * upperTail((bmi - p95) / sigma); // 1 - percentile/100, kept apart so a percentile near 100 keeps its digits
  // The CDC's SAS program sets the extended z to 8.21 at its top (a tail too small for floating point would give NaN).
  return { z: tail > 0 ? Math.min(8.21, zOfUpperTail(tail)) : 8.21, percentile: 100 * (1 - tail) };
}

// The z-score at an age in days (age in months: days / 30.4375). Under 24 months: WHO; a weight z beyond 3 (or -3) is measured
// in units of the distance between the 2nd and 3rd standard deviations, as WHO specifies. From 24 months (exactly 24 is the CDC's):
// CDC 2000. BMI: from 24 months only, by the CDC's extended charts. No reference past 240 months, for a value that is not
// positive, or before birth.
export function growthZAtAge(measure: GrowthMeasure, sex: Sex, ageDays: number, value: number): GrowthZ | undefined {
  if (!(value > 0) || !(ageDays >= 0)) return undefined;
  const months = ageDays / DAYS_PER_MONTH;
  if (months > 240 || (measure === 'bmi' && months < 24)) return undefined;
  if (months < 24) {
    const [l, m, s] = lmsAt(table(measure, 'WHO', sex), months)!;
    let z = lmsZ(value, l, m, s);
    if (measure === 'weight' && z > 3) { const sd3 = lmsValue(3, l, m, s); z = 3 + (value - sd3) / (sd3 - lmsValue(2, l, m, s)); }
    if (measure === 'weight' && z < -3) { const sd3 = lmsValue(-3, l, m, s); z = -3 + (value - sd3) / (lmsValue(-2, l, m, s) - sd3); }
    return { z, reference: 'WHO', ...flag(measure, 'WHO', z) };
  }
  const reference = measure === 'bmi' ? 'CDC 2022 extended' : 'CDC 2000';
  const lms = lmsAt(table(measure, reference, sex), months);
  if (!lms) return undefined;
  const [l, m, s] = lms;
  // The CDC's modified z: the distance from the median in units of half the distance from the median to z +2 (above it) or -2 (below).
  const modified = (value - m) / (0.5 * Math.abs(lmsValue(value > m ? 2 : -2, l, m, s) - m));
  const score = measure === 'bmi' ? bmiZ(value, lms, sex, months) : { z: lmsZ(value, l, m, s) };
  return { ...score, reference, ...flag(measure, reference, modified) };
}

// A date as written (its first ten characters, YYYY-MM-DD) as a day number.
export const day = (d: string) => Date.UTC(Number(d.slice(0, 4)), Number(d.slice(5, 7)) - 1, Number(d.slice(8, 10))) / 86400000;
// Biologically implausible values (docs/z-scores.md), as each reference's own program flags them: WHO (its anthro package) on the
// z-score, weight below -6 or above 5, length or height below -6 or above 6; the CDC (its SAS program for the 2000 charts, cut
// points of 2016) on the modified z-score, weight below -5 or above 8, height below -5 or above 4, BMI below -4 or above 8.
// A value at a limit stands.
export const IMPLAUSIBLE: Record<GrowthZ['reference'], Partial<Record<GrowthMeasure, [number, number]>>> = {
  WHO: { weight: [-6, 5], height: [-6, 6] },
  'CDC 2000': { weight: [-5, 8], height: [-5, 4] },
  'CDC 2022 extended': { bmi: [-4, 8] },
};
export function flag(measure: GrowthMeasure, reference: GrowthZ['reference'], score: number): { implausible?: string } {
  const [lo, hi] = IMPLAUSIBLE[reference][measure]!;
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
