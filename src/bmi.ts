// Body mass index computed by GA from a clinic weight and height, for the vitals tool, health_summary and the ga ui page
// (docs/z-scores.md, "BMI"). From 2 to 20 years also BMI-for-age (src/growth.ts).
import { day, growthZ, screenZ, type GrowthMeasure } from './growth.ts';

// A weight or length converted to kg or cm exactly, and the precision to show it at (0.1 from pounds, inches and metres, 0.01 kg
// from grams and ounces). unit: a UCUM code or the unit as written, in any case.
export type Converted = [exact: number, shownTo?: number] | undefined;
export const toKg = (unit: string, v: number): Converted => {
  const u = unit.toLowerCase();
  return u === 'kg' ? [v] : u === '[lb_av]' || u === 'lb' || u === 'lbs' ? [v * 0.45359237, 10] : u === 'g' ? [v / 1000, 100] : u === '[oz_av]' || u === 'oz' ? [v * 0.028349523125, 100] : undefined;
};
export const toCm = (unit: string, v: number): Converted => {
  const u = unit.toLowerCase();
  return u === 'cm' ? [v] : u === '[in_i]' || u === 'in' || u === 'inch' || u === 'inches' ? [v * 2.54, 10] : u === 'm' ? [v * 100, 10] : undefined;
};

// A body weight or height by its LOINC code or its exact name: a text search for "weight" also finds "Dosing weight" and "Ideal body weight".
export const isWeight = (loinc: string | undefined, name: string) => loinc === '29463-7' || /^(body )?weight$/i.test(name);
export const isHeight = (loinc: string | undefined, name: string) => loinc === '8302-2' || loinc === '8306-3' || /^(body )?height$/i.test(name);

export type Measure = { t: string; value: number; id: string }; // t: the date (and time) as written; value: kg or cm, exact
type ComputedBmi = { t: string; bmi: number; weight: Measure; height: Measure };
// An adult's height changes little: a weight takes the nearest height within a year. A child's changes month to month: same day only.
const ADULT_HEIGHT_DAYS = 365;

// The ids of a child's readings whose growth z-score is set aside as a probable error (screenZ, docs/z-scores.md), as on the page.
function setAside(ms: Measure[], measure: GrowthMeasure, person: { gender?: string; birthDate?: string }): Set<string> {
  const zs = [...ms].sort((a, b) => a.t.localeCompare(b.t)).flatMap((m) => {
    const g = growthZ(measure, person.gender, person.birthDate, m.t, m.value);
    return g ? [{ id: m.id, t: m.t, z: Math.round(g.z * 100) / 100, implausible: g.implausible }] : [];
  });
  const why = screenZ(zs);
  return new Set(zs.filter((_, i) => why[i]).map((z) => z.id));
}

// One BMI per weight that has a height to pair with, oldest first; none from a weight or height set aside (setAside). None under 2 years (the CDC uses weight-for-length there) or on
// a day in recordedDays (YYYY-MM-DD: the clinic recorded a BMI that day); the same day and BMI twice (one weight from two sources)
// is one. Without a birth date, same-day heights only.
export function pairBmi(weights: Measure[], heights: Measure[], person: { gender?: string; birthDate?: string }, recordedDays = new Set<string>()): ComputedBmi[] {
  const born = person.birthDate && /^\d{4}-\d{2}-\d{2}/.test(person.birthDate) ? day(person.birthDate) : undefined;
  const doubted = new Set([...setAside(weights, 'weight', person), ...setAside(heights, 'height', person)]);
  const seen = new Set<string>(), out: ComputedBmi[] = [];
  for (const weight of [...weights].sort((a, b) => a.t.localeCompare(b.t))) {
    const d = day(weight.t), months = born === undefined ? undefined : (d - born) / 30.4375;
    if (doubted.has(weight.id) || recordedDays.has(weight.t.slice(0, 10)) || (months !== undefined && months < 24)) continue;
    const window = months === undefined || months <= 240 ? 0 : ADULT_HEIGHT_DAYS;
    let height: Measure | undefined;
    for (const x of heights) {
      if (doubted.has(x.id)) continue;
      const gap = Math.abs(day(x.t) - d);
      if (gap <= window && (!height || gap <= Math.abs(day(height.t) - d))) height = x;
    }
    if (!height) continue;
    const bmi = weight.value / (height.value / 100) ** 2, key = `${weight.t.slice(0, 10)}|${bmi.toFixed(1)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ t: weight.t, bmi, weight, height });
  }
  return out;
}
