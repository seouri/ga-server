import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { flag, growthZ, growthZAtAge, screenZ } from '../src/growth.ts';

// Every check here is built from the CDC's own files in config/growth (no other source): each row's published percentiles.
const DIR = new URL('../config/growth/', import.meta.url);
const HASHES: Record<string, string> = {
  'wtage.csv': '3406c9d125bcb69c062a9e84eb8c0209bfe9346542bdc1d308643750dcc241b7',
  'statage.csv': '45130d2a9d7c50c54a47e7ba626b66c61d4554bc2d901198cedd9419a53f7251',
  'WHO-Boys-Weight-for-age-Percentiles.csv': '6fcb43be71ced3fb068d992a86f2a50ef7bb4c2b615b4554e67b6371578d0d7f',
  'WHO-Girls-Weight-for-age-Percentiles.csv': '00a152538466f649d58d66665e8f1fc0ab25bc3157c4706197eb772925ef7cae',
  'WHO-Boys-Length-for-age-Percentiles.csv': '42df3d55815c8f55bd64bffdda466913a24caeed6a9b3c7c651569a45b20d6f9',
  'WHO-Girls-Length-for-age-Percentiles.csv': '1b06300e72c137078e6fbed4a52238c04e2a3c445665e7f739ae62f34c294911',
  'bmi-age-2022.csv': '7f416a213157a5209bb6cbfd1b19292510248f3f31fe43c9ff63f6d8e39f7890',
};
test('the reference files are byte for byte the ones the CDC serves (config/growth/README.md)', () => {
  for (const [name, sha] of Object.entries(HASHES)) expect(createHash('sha256').update(readFileSync(new URL(name, DIR))).digest('hex'), name).toBe(sha);
});

// A CDC file's rows as objects by header name (the test's own reader, independent of src/growth.ts).
const rows = (name: string) => {
  const [head, ...lines] = readFileSync(new URL(name, DIR), 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
  const cols = head.split(',');
  return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [cols[i], Number(v)]))).filter((r) => !Number.isNaN(r[cols[0]]));
};
const Z97 = 1.8807936081512509; // the 97th percentile of the standard normal; the 2.3rd and 97.7th are WHO's -2 and +2

test('CDC 2000, 2 to 20 years: at every row of wtage.csv and statage.csv, P3, P50 and P97 give z -1.88, 0 and 1.88', () => {
  for (const [file, measure] of [['wtage.csv', 'weight'], ['statage.csv', 'height']] as const) {
    const all = rows(file);
    expect(all.length).toBe(436);
    for (const r of all) {
      const sex = r.Sex === 1 ? 'male' : 'female', days = r.Agemos * 30.4375;
      expect(growthZAtAge(measure, sex, days, r.P50)).toMatchObject({ reference: 'CDC 2000', z: expect.closeTo(0, 6) });
      expect(growthZAtAge(measure, sex, days, r.P3)?.z, `${file} ${sex} ${r.Agemos}`).toBeCloseTo(-Z97, 4);
      expect(growthZAtAge(measure, sex, days, r.P97)?.z, `${file} ${sex} ${r.Agemos}`).toBeCloseTo(Z97, 4);
    }
  }
});

test('WHO, under 24 months: at every month of the four WHO files, the 2.3rd, 50th and 97.7th percentiles give z -2, 0 and 2', () => {
  for (const [file, sex, measure] of [['WHO-Boys-Weight-for-age-Percentiles.csv', 'male', 'weight'], ['WHO-Girls-Weight-for-age-Percentiles.csv', 'female', 'weight'],
    ['WHO-Boys-Length-for-age-Percentiles.csv', 'male', 'height'], ['WHO-Girls-Length-for-age-Percentiles.csv', 'female', 'height']] as const) {
    const all = rows(file);
    expect(all.map((r) => r.Month)).toEqual(Array.from({ length: 25 }, (_, i) => i));
    for (const r of all.filter((x) => x.Month < 24)) { // month 24 is 730.5 days: the CDC chart's (its row only brackets the WHO band)
      const days = r.Month * 30.4375;
      expect(growthZAtAge(measure, sex, days, r['50th'])).toMatchObject({ reference: 'WHO', z: expect.closeTo(0, 6) });
      expect(growthZAtAge(measure, sex, days, r['2nd (2.3rd)'])?.z, `${file} ${r.Month}`).toBeCloseTo(-2, 4);
      expect(growthZAtAge(measure, sex, days, r['98th (97.7th)'])?.z, `${file} ${r.Month}`).toBeCloseTo(2, 4);
    }
  }
});

test('between two rows, L, M and S are interpolated linearly by age in months (WHO by whole month, the CDC at mid-month ages)', () => {
  const who = rows('WHO-Girls-Length-for-age-Percentiles.csv'), cdc = rows('statage.csv').filter((r) => r.Sex === 1);
  // L is 1 in WHO's length table, so the interpolated median is the mean of the two rows' medians
  expect(growthZAtAge('height', 'female', 5.5 * 30.4375, (who[5].M + who[6].M) / 2)?.z).toBeCloseTo(0, 9);
  const [a, b] = [cdc[10], cdc[11]], mid = (a.Agemos + b.Agemos) / 2, L = (a.L + b.L) / 2, M = (a.M + b.M) / 2, S = (a.S + b.S) / 2;
  expect(growthZAtAge('height', 'male', mid * 30.4375, M * (1 + L * S * 1.5) ** (1 / L))?.z).toBeCloseTo(1.5, 9);
});

test('growthZ: age from the dates as written; no answer without sex or birth date, before birth, or past 20 years', () => {
  expect(growthZ('weight', 'female', '2020-01-01', '2021-01-01T15:00:00Z', 9)?.reference).toBe('WHO'); // 366 days
  expect(growthZ('weight', 'female', '2020-01-01', '2023-01-01', 14)?.reference).toBe('CDC 2000');
  expect(growthZ('weight', undefined, '2020-01-01', '2023-01-01', 14)).toBeUndefined();
  expect(growthZ('weight', 'unknown', '2020-01-01', '2023-01-01', 14)).toBeUndefined();
  expect(growthZ('weight', 'male', undefined, '2023-01-01', 14)).toBeUndefined();
  expect(growthZ('weight', 'male', '2020-01-01', '2019-12-31', 3)).toBeUndefined();
  expect(growthZ('height', 'male', '1990-01-01', '2020-01-01', 180)).toBeUndefined();
  // the last day with a reference: 7305 days is 240.0 months; a day later there is none (no extrapolation past the table)
  expect(growthZAtAge('height', 'male', 7305, 176)?.reference).toBe('CDC 2000');
  expect(growthZAtAge('height', 'male', 7306, 176)).toBeUndefined();
  expect(growthZ('weight', 'male', '2020-01-01', '2023-01-01', 0)).toBeUndefined();
});

test('screenZ: a value outside the plausible limits, or 2 SD from the last accepted reading within a year, is set aside', () => {
  const why = screenZ([
    { t: '2021-03-03', z: 0.1 },
    { t: '2021-03-07', z: 31.5, implausible: 'outside the limits' },
    { t: '2021-03-18', z: 0.2 },   // compared with 0.1, not with the reading set aside
    { t: '2021-08-01', z: 2.3 },   // 2.1 from 0.2 within a year
    { t: '2021-09-01', z: 0.4 },   // compared with 0.2
    { t: '2023-03-01', z: 2.5 },   // 2.1 from 0.4, but more than a year later: stands
    { t: '2023-04-01', z: -4.2, implausible: 'outside the limits' },
    { t: '2023-05-01', z: 0.5 },   // exactly 2.0 from 2.5 within a year
  ]);
  expect(why.map((w) => w === undefined)).toEqual([true, false, true, false, true, true, false, false]);
  expect(why[1]).toBe('outside the limits');
  expect(why[3]).toMatch(/a change of 2.1 standard deviations within a year/);
});

test('plausible-value limits: WHO on the z-score under 2 years, the CDC on the modified z-score from 2 to 20; a value at a limit stands', () => {
  const at = (m: 'weight' | 'height', r: 'WHO' | 'CDC 2000', lo: number, hi: number) => {
    expect(flag(m, r, lo).implausible).toBeUndefined();
    expect(flag(m, r, hi).implausible).toBeUndefined();
    expect(flag(m, r, lo - 0.01).implausible).toMatch(`limits ${lo} to ${hi}`);
    expect(flag(m, r, hi + 0.01).implausible).toMatch(`limits ${lo} to ${hi}`);
  };
  at('weight', 'WHO', -6, 5);
  at('height', 'WHO', -6, 6);
  at('weight', 'CDC 2000', -5, 8);
  at('height', 'CDC 2000', -5, 4);
  // real extremes stand: a very small newborn (z about -5.9), a 15-year-old girl of 30 kg (z about -4.6)
  expect(growthZAtAge('weight', 'female', 0, 1.0)).toMatchObject({ reference: 'WHO', z: expect.closeTo(-5.85, 1) });
  expect(growthZAtAge('weight', 'female', 0, 1.0)?.implausible).toBeUndefined();
  expect(growthZAtAge('weight', 'female', 15 * 365.25, 30)?.implausible).toBeUndefined();
  // a weight ten times too large, a height in the wrong unit
  expect(growthZAtAge('weight', 'male', 100, 52)?.implausible).toMatch(/WHO's limits for a plausible weight \(z 47.43; limits -6 to 5\)/);
  expect(growthZAtAge('height', 'male', 10 * 365.25, 70)?.implausible).toMatch(/the CDC's limits for a plausible height \(modified z -10.66; limits -5 to 4\)/);
  // the CDC's modified z: (x - M) / half the distance from M to the value at z +2 (above M) or z -2 (below), at 120.5 months
  const { L: l, M: m, S: s } = rows('wtage.csv').find((r) => r.Sex === 1 && r.Agemos === 120.5)!;
  const at2 = (z: number) => m * (1 + l * s * z) ** (1 / l);
  expect(growthZAtAge('weight', 'male', 120.5 * 30.4375, m + 8.5 * 0.5 * (at2(2) - m))?.implausible).toMatch('modified z 8.5;');
  expect(growthZAtAge('weight', 'male', 120.5 * 30.4375, m - 4.9 * 0.5 * (m - at2(-2)))?.implausible).toBeUndefined();
  expect(growthZAtAge('weight', 'male', 120.5 * 30.4375, m - 5.1 * 0.5 * (m - at2(-2)))?.implausible).toMatch('modified z -5.1;');
});

test('screenZ: a wrong first reading does not set aside the real ones after it: two readings that agree outvote it', () => {
  const why = screenZ([{ t: '2021-01-01', z: 3.5 }, { t: '2021-03-01', z: 0.2 }, { t: '2021-06-01', z: 0.3 }, { t: '2021-09-01', z: 0.1 }]);
  expect(why.map((w) => w === undefined)).toEqual([false, true, true, true]);
  expect(why[0]).toMatch(/the two readings after it agree with each other/);
  // one reading that disagrees is still set aside; a second that disagrees with the first is too
  expect(screenZ([{ t: '2021-01-01', z: 0.1 }, { t: '2021-03-01', z: 3.5 }, { t: '2021-06-01', z: 0.2 }]).map((w) => w === undefined)).toEqual([true, false, true]);
  expect(screenZ([{ t: '2021-01-01', z: 0.1 }, { t: '2021-03-01', z: 3.5 }, { t: '2021-06-01', z: -2.5 }]).map((w) => w === undefined)).toEqual([true, false, false]);
});

test('WHO weight beyond 3 SD: measured in units of the distance between the 2nd and 3rd SD, as WHO specifies', () => {
  const { L: l, M: m, S: s } = rows('WHO-Girls-Weight-for-age-Percentiles.csv')[3]; // month 3
  const at = (z: number) => m * (1 + l * s * z) ** (1 / l);
  expect(growthZAtAge('weight', 'female', 3 * 30.4375, at(3) + 0.5 * (at(3) - at(2)))?.z).toBeCloseTo(3.5, 6);
  expect(growthZAtAge('weight', 'female', 3 * 30.4375, at(-3) - 0.5 * (at(-2) - at(-3)))?.z).toBeCloseTo(-3.5, 6);
  expect(growthZAtAge('weight', 'female', 3 * 30.4375, at(2.5))?.z).toBeCloseTo(2.5, 6); // within 3: the plain LMS z
});

test('day 730 is WHO, day 731 CDC 2000; the same child reads a little differently on the two (a small jump is expected)', () => {
  for (const [measure, value] of [['weight', 12], ['height', 86]] as const) {
    const who = growthZAtAge(measure, 'female', 730, value)!, cdc = growthZAtAge(measure, 'female', 731, value)!;
    expect([who.reference, cdc.reference]).toEqual(['WHO', 'CDC 2000']);
    expect(Math.abs(who.z - cdc.z)).toBeLessThan(0.6);
  }
});

test('BMI-for-age, 2 to 20 years: at every row of bmi-age-2022.csv, each published percentile and z-score column gives that percentile and z', () => {
  const all = rows('bmi-age-2022.csv');
  expect(all.length).toBe(438);
  const pct = { P3: 3, P5: 5, P10: 10, P25: 25, P50: 50, P75: 75, P85: 85, P90: 90, P95: 95, P98: 98, P99: 99, P99_9: 99.9, P99_99: 99.99 };
  const zs = { Z2neg: -2, Z1_5neg: -1.5, Z1neg: -1, Z0_5neg: -0.5, Z0: 0, Z0_5: 0.5, Z1: 1, Z1_5: 1.5, Z2: 2, Z2_5: 2.5, Z3: 3, Z3_5: 3.5, Z4: 4, Z4_5: 4.5, Z5: 5 };
  for (const r of all.filter((x) => x.agemos <= 240)) {
    const sex = r.sex === 1 ? 'male' : 'female', days = r.agemos * 30.4375, at = `${sex} ${r.agemos}`;
    for (const [col, p] of Object.entries(pct)) expect(growthZAtAge('bmi', sex, days, r[col])?.percentile, `${at} ${col}`).toBeCloseTo(p, 2);
    for (const [col, z] of Object.entries(zs)) expect(growthZAtAge('bmi', sex, days, r[col])?.z, `${at} ${col}`).toBeCloseTo(z, 3);
  }
});

test("BMI-for-age above the 95th percentile: the CDC's worked example (a boy, 50.5 months, BMI 22.6: 99.7683rd percentile); continuous at the 95th", () => {
  const days = 50.5 * 30.4375;
  expect(growthZAtAge('bmi', 'male', days, 22.6)).toMatchObject({ reference: 'CDC 2022 extended', percentile: expect.closeTo(99.7683, 4) });
  const r = rows('bmi-age-2022.csv').find((x) => x.sex === 1 && x.agemos === 50.5)!;
  const p95 = r.M * (1 + r.L * r.S * 1.6448536269514722) ** (1 / r.L);
  expect(growthZAtAge('bmi', 'male', days, p95 - 1e-7)?.z).toBeCloseTo(1.6448536, 5);
  expect(growthZAtAge('bmi', 'male', days, p95 + 1e-7)?.z).toBeCloseTo(1.6448536, 5);
});

test('BMI-for-age: none under 24 months (no BMI reference there) or past 240; CDC limits on the modified z, below -4 or above 8', () => {
  expect(growthZAtAge('bmi', 'female', 730, 16)).toBeUndefined();
  expect(growthZAtAge('bmi', 'female', 731, 16)).toMatchObject({ reference: 'CDC 2022 extended' });
  expect(growthZAtAge('bmi', 'female', 7305, 21)).toBeDefined();
  expect(growthZAtAge('bmi', 'female', 7306, 21)).toBeUndefined();
  expect(flag('bmi', 'CDC 2022 extended', -4).implausible).toBeUndefined();
  expect(flag('bmi', 'CDC 2022 extended', 8).implausible).toBeUndefined();
  expect(flag('bmi', 'CDC 2022 extended', -4.01).implausible).toMatch("the CDC's limits for a plausible bmi (modified z -4.01; limits -4 to 8)");
  expect(growthZAtAge('bmi', 'male', 10 * 365.25, 70)?.implausible).toMatch('limits -4 to 8'); // pounds entered as kilograms
  expect(growthZAtAge('bmi', 'male', 10 * 365.25, 30)?.implausible).toBeUndefined(); // severe obesity stands
});

test("BMI-for-age sigma: the CDC's regression on age gives the file's sigma at every row to 240 months", () => {
  for (const r of rows('bmi-age-2022.csv').filter((x) => x.agemos <= 240)) {
    const y = r.agemos / 12, sigma = r.sex === 2 ? 0.8334 + 0.3712 * y - 0.0011 * y * y : 0.3728 + 0.5196 * y - 0.0091 * y * y;
    expect(sigma, `${r.sex} ${r.agemos}`).toBeCloseTo(r.sigma, 4);
  }
});

test('BMI-for-age just above the 95th percentile follows the extended method: 90 + 10 x Φ((BMI - P95) / sigma), not the LMS', () => {
  for (const r of rows('bmi-age-2022.csv').filter((x) => x.agemos <= 240)) {
    const p95 = r.M * (1 + r.L * r.S * 1.6448536269514722) ** (1 / r.L), x = 0.05 / r.sigma;
    const expected = 95 + 10 * (x - x ** 3 / 6) / Math.sqrt(2 * Math.PI); // Φ(x) - 0.5 for a small x
    expect(growthZAtAge('bmi', r.sex === 1 ? 'male' : 'female', r.agemos * 30.4375, p95 + 0.05)?.percentile, `${r.sex} ${r.agemos}`).toBeCloseTo(expected, 4);
  }
});

test("BMI-for-age far above: z stops at 8.21, as the CDC's SAS program sets it, never NaN; the value is flagged implausible", () => {
  for (const bmi of [60, 80, 106.1, 500]) {
    const g = growthZAtAge('bmi', 'male', 790, bmi)!;
    expect(g.z, String(bmi)).toBe(8.21);
    expect(g.implausible).toMatch('limits -4 to 8');
  }
  expect(growthZAtAge('bmi', 'male', 10 * 365.25, 45)!.z).toBeLessThan(8.21);
});
