import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import { flag, growthZ, growthZAtAge, screenZ } from '../src/growth.ts';

// Cases from the validation files of the CDC's growth-chart programs (CDC-DNPAO/CDCAnthro: output of the CDC SAS program and of WHO Anthro): no patient data.
test('CDC 2000, 2 to 20 years: weight-for-age and height-for-age z as the CDC SAS program gives them', () => {
  const cases: [sex: 'male' | 'female', months: number, kg: number, cm: number, waz: number, haz: number][] = [
    ['male', 197.880903, 88.000000, 176.0000, 1.72368, 0.19890],
    ['male', 239.310062, 39.490000, 157.0000, -4.75776, -2.75181],
    ['female', 203.466119, 70.100000, 171.7000, 1.20229, 1.35918],
    ['male', 156.517454, 50.348744, 160.0200, 0.46373, 0.45614],
    ['female', 219.597536, 67.585252, 172.7200, 0.94973, 1.47755],
    ['female', 230.735113, 88.450497, 162.5600, 1.87660, -0.11074],
  ];
  for (const [sex, months, kg, cm, waz, haz] of cases) {
    expect(growthZAtAge('weight', sex, months * 30.4375, kg)).toMatchObject({ reference: 'CDC 2000' });
    expect(growthZAtAge('weight', sex, months * 30.4375, kg)?.z).toBeCloseTo(waz, 3);
    expect(growthZAtAge('height', sex, months * 30.4375, cm)?.z).toBeCloseTo(haz, 3);
  }
});

test('WHO, under 24 months: weight-for-age and length-for-age z as WHO Anthro gives them (two decimals)', () => {
  const cases: [sex: 'male' | 'female', days: number, kg: number, cm: number, zwei: number, zlen: number][] = [
    ['male', 259, 8.2, 68.3, -0.61, -1.35],
    ['male', 289, 8.5, 71.1, -0.56, -0.67],
    ['female', 411, 8.8, 71.7, -0.43, -1.55],
    ['female', 289, 9.8, 75.2, 1.29, 1.8],
    ['female', 320, 8.6, 67.2, 0.0, -1.98],
    ['female', 350, 9.5, 76.7, 0.59, 1.3],
  ];
  for (const [sex, days, kg, cm, zwei, zlen] of cases) {
    expect(growthZAtAge('weight', sex, days, kg)).toMatchObject({ reference: 'WHO' });
    expect(Math.abs((growthZAtAge('weight', sex, days, kg)?.z as number) - zwei)).toBeLessThan(0.011);
    expect(Math.abs((growthZAtAge('height', sex, days, cm)?.z as number) - zlen)).toBeLessThan(0.006);
  }
});

test('growthZ: age from the dates as written; no answer without sex or birth date, before birth, or past 20 years', () => {
  expect(growthZ('weight', 'female', '2020-01-01', '2021-01-01T15:00:00Z', 9)?.reference).toBe('WHO'); // 366 days
  expect(growthZ('weight', 'female', '2020-01-01', '2023-01-01', 14)?.reference).toBe('CDC 2000');
  expect(growthZ('weight', undefined, '2020-01-01', '2023-01-01', 14)).toBeUndefined();
  expect(growthZ('weight', 'unknown', '2020-01-01', '2023-01-01', 14)).toBeUndefined();
  expect(growthZ('weight', 'male', undefined, '2023-01-01', 14)).toBeUndefined();
  expect(growthZ('weight', 'male', '2020-01-01', '2019-12-31', 3)).toBeUndefined();
  expect(growthZ('height', 'male', '1990-01-01', '2020-01-01', 180)).toBeUndefined();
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
  expect(growthZAtAge('weight', 'male', 100, 52)?.implausible).toMatch(/WHO's limits for a plausible weight \(z 47.41; limits -6 to 5\)/);
  expect(growthZAtAge('height', 'male', 10 * 365.25, 70)?.implausible).toMatch(/the CDC's limits for a plausible height \(modified z -10.66; limits -5 to 4\)/);
  // the CDC's modified z: (x - M) / half the distance from M to the value at z +2 (above M) or z -2 (below), at 120.5 months
  const [l, m, s] = (JSON.parse(readFileSync(new URL('../config/growth-reference.json', import.meta.url), 'utf8')) as { cdc: { boys: number[][] } }).cdc.boys[97];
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
  const [l, m, s] = (JSON.parse(readFileSync(new URL('../config/growth-reference.json', import.meta.url), 'utf8')) as { who: { girls: number[][] } }).who.girls[100];
  const at = (z: number) => m * (1 + l * s * z) ** (1 / l);
  expect(growthZAtAge('weight', 'female', 100, at(3) + 0.5 * (at(3) - at(2)))?.z).toBeCloseTo(3.5, 6);
  expect(growthZAtAge('weight', 'female', 100, at(-3) - 0.5 * (at(-2) - at(-3)))?.z).toBeCloseTo(-3.5, 6);
  expect(growthZAtAge('weight', 'female', 100, at(2.5))?.z).toBeCloseTo(2.5, 6); // within 3: the plain LMS z
});

test('day 730 is WHO, day 731 CDC 2000; the same child reads a little differently on the two (a small jump is expected)', () => {
  for (const [measure, value] of [['weight', 12], ['height', 86]] as const) {
    const who = growthZAtAge(measure, 'female', 730, value)!, cdc = growthZAtAge(measure, 'female', 731, value)!;
    expect([who.reference, cdc.reference]).toEqual(['WHO', 'CDC 2000']);
    expect(Math.abs(who.z - cdc.z)).toBeLessThan(0.6);
  }
});
