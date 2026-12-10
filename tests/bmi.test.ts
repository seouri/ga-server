import { expect, test } from 'vitest';
import { pairBmi, toCm, toKg } from '../src/bmi.ts';

const w = (t: string, value: number, id = `w-${t}`) => ({ t, value, id });
const h = (t: string, value: number, id = `h-${t}`) => ({ t, value, id });
const adult = { gender: 'female', birthDate: '1970-05-01' };

test('toKg and toCm: UCUM codes and the usual spellings, exact; an unknown unit gives nothing', () => {
  expect(toKg('[lb_av]', 150)).toEqual([150 * 0.45359237, 10]);
  expect(toKg('kg', 70)).toEqual([70]);
  expect(toKg('g', 3250)).toEqual([3.25, 100]);
  expect(toKg('[oz_av]', 16)).toEqual([16 * 0.028349523125, 100]);
  expect(toKg('stone', 11)).toBeUndefined();
  expect(toCm('[in_i]', 65)).toEqual([65 * 2.54, 10]);
  expect(toCm('m', 1.7)).toEqual([170, 10]);
  expect(toCm('ft', 5)).toBeUndefined();
});

test('pairBmi: an adult weight takes the height of the same day, else the nearest within a year either side', () => {
  const out = pairBmi([w('2024-03-01', 70), w('2024-06-01T10:00:00Z', 72), w('2026-01-01', 75)], [h('2024-03-01', 170), h('2024-09-01', 168)], adult);
  expect(out.map((b) => [b.t, Math.round(b.bmi * 100) / 100, b.height.id])).toEqual([
    ['2024-03-01', 24.22, 'h-2024-03-01'],
    ['2024-06-01T10:00:00Z', 25.51, 'h-2024-09-01'], // 92 days to September, 92 to March: the later wins a tie
  ]); // 2026: no height within a year
});

test('pairBmi: a child (2 to 20 years) pairs only a weight and height of the same day, with BMI-for-age; none under 2 years', () => {
  const kid = { gender: 'male', birthDate: '2018-01-01' };
  const out = pairBmi([w('2019-06-01', 9), w('2023-01-01', 20), w('2023-02-01', 21)], [h('2019-06-01', 75), h('2023-01-01', 110)], kid);
  expect(out.map((b) => b.t)).toEqual(['2023-01-01']);
});

test('pairBmi: no birth date pairs the same day only; a day that already has a recorded BMI, or the same weight twice, gives one or none', () => {
  expect(pairBmi([w('2024-01-01', 70), w('2024-02-01', 70)], [h('2024-01-01', 170)], {}).map((b) => b.t)).toEqual(['2024-01-01']);
  expect(pairBmi([w('2024-01-01', 70)], [h('2024-01-01', 170)], adult, new Set(['2024-01-01']))).toEqual([]);
  expect(pairBmi([w('2024-01-01', 70, 'a'), w('2024-01-01', 70, 'b')], [h('2024-01-01', 170)], adult)).toHaveLength(1);
});

test('pairBmi: a child\'s height of the next day does not pair; an adult\'s is taken up to 365 days away, not 366; adult from 20 years', () => {
  const kid = { gender: 'female', birthDate: '2010-01-01' };
  expect(pairBmi([w('2020-01-01', 30)], [h('2020-01-02', 140)], kid)).toEqual([]);
  expect(pairBmi([w('2029-12-01', 60)], [h('2029-11-01', 165)], kid)).toEqual([]); // 19.9 years: same day only
  expect(pairBmi([w('2030-02-01', 60)], [h('2029-11-01', 165)], kid)).toHaveLength(1); // 20.1 years
  expect(pairBmi([w('2030-01-01', 60)], [h('2029-11-01', 165)], kid)).toEqual([]); // day 7305: 240.0 months, still same day only
  expect(pairBmi([w('2025-01-01', 70)], [h('2024-01-02', 170)], adult)).toHaveLength(1); // 365 days
  expect(pairBmi([w('2025-01-01', 70)], [h('2024-01-01', 170)], adult)).toEqual([]); // 366 days
});

test('pairBmi: no BMI from a weight or height set aside as a probable error (the growth z-score screen), as on the page', () => {
  const kid = { gender: 'male', birthDate: '2018-01-01' };
  const out = pairBmi([w('2023-01-01', 20), w('2023-03-01', 200)], [h('2023-01-01', 110), h('2023-03-01', 111)], kid);
  expect(out.map((b) => b.weight.id)).toEqual(['w-2023-01-01']);
  expect(pairBmi([w('2023-03-01', 21)], [h('2023-03-01', 35)], kid)).toEqual([]); // inches entered as cm
});
