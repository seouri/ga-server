import { expect, test } from 'vitest';
// @ts-expect-error a browser module (plain JavaScript, no types)
import { fisheye, fmt, laneRange, perPixel, ticks, toDay } from '../src/ui/web/scale.js';

const base = { min: toDay('2007-01-01'), max: toDay('2027-01-01'), focus: toDay('2026-11-23'), c: 60, left: 100, width: 1200 };

test('fisheye: fills the width, increases with time, and inverts', () => {
  const s = fisheye(base);
  expect(s.x(base.min)).toBeCloseTo(100, 6);
  expect(s.x(base.max)).toBeCloseTo(1300, 6);
  let last = -Infinity;
  for (let d = base.min; d <= base.max; d += 17) { const x = s.x(d); expect(x).toBeGreaterThan(last); last = x; }
  for (const d of [base.min + 5, toDay('2015-06-01'), base.focus - 30, base.focus, base.focus + 20]) expect(s.invert(s.x(d))).toBeCloseTo(d, 3);
});

test('fisheye: detail at the focus, compression far away, no jump at the edge of the focus window, a floor for far years', () => {
  const s = fisheye(base);
  const near = s.pxPerDay(base.focus), far = s.pxPerDay(toDay('2008-01-01'));
  expect(near / far).toBeGreaterThan(20);
  expect(s.pxPerDay(base.focus - 59.999)).toBeCloseTo(s.pxPerDay(base.focus - 60.001), 3);
  expect(s.x(toDay('2009-01-01')) - s.x(toDay('2008-01-01'))).toBeGreaterThan(8); // a far year keeps a readable width
  expect(s.x(base.focus + 1) - s.x(base.focus)).toBeCloseTo(near, 6); // linear inside the window
});

test('fisheye: linear mode is plain proportional time; a focus outside the record is clamped', () => {
  const s = fisheye({ ...base, linear: true });
  expect(s.x((base.min + base.max) / 2)).toBeCloseTo(700, 6);
  expect(fisheye({ ...base, focus: base.max + 900 }).focus).toBe(base.max);
});

test('ticks: every year is marked; months and days appear only near the focus', () => {
  const s = fisheye(base), t = ticks(s);
  expect(t.filter((x: { unit: string }) => x.unit === 'year').length).toBeGreaterThanOrEqual(20);
  const months = t.filter((x: { unit: string; label: string }) => x.unit === 'month' && x.label);
  expect(months.length).toBeGreaterThan(2);
  expect(months.every((m: { t: number }) => Math.abs(m.t - base.focus) < 3 * 365)).toBe(true);
  expect(t.some((x: { unit: string; t: number }) => x.unit === 'day' && Math.abs(x.t - base.focus) > 400)).toBe(false);
});

test('perPixel names the local scale', () => {
  expect(perPixel(1 / 400)).toBe('1 px ≈ 1.1 years');
  expect(perPixel(1 / 9)).toBe('1 px ≈ 9 days');
  expect(perPixel(2)).toBe('1 day ≈ 2 px');
});

test('laneRange: a lone value far off its neighbour (a slipped decimal, a weight ten times too large) is left out of the scale, at either end; real growth is not', () => {
  expect(laneRange([80, 90, 100])).toEqual({ lo: 80, hi: 100 }); // a growing child's newest height stays on the scale
  expect(laneRange([70, 71, 72, 7.2])).toEqual({ lo: 70, hi: 72 });
  expect(laneRange([5.2, 5.4, 5.3, 52])).toEqual({ lo: 5.2, hi: 5.4 });
  expect(laneRange([70, 70, 70, 71])).toEqual({ lo: 70, hi: 71 });
  expect(laneRange([3.3, 7.0, 9, 10])).toEqual({ lo: 3.3, hi: 10 }); // birth weight, then the first year
  expect(laneRange([10, 11, 12, 25])).toEqual({ lo: 10, hi: 25 }); // a toddler, then a reading years later
  expect(laneRange([-1, 0.2, 3])).toEqual({ lo: -1, hi: 3 }); // z-scores: not all positive, the whole range
  expect(laneRange([4000, 8000, 9000], true)).toEqual({ lo: 0, hi: 9000 }); // bars start at zero
  expect(laneRange([])).toEqual({ lo: 0, hi: 1 }); // a lane of question marks only
  const many = Array.from({ length: 200 }, (_, i) => 60 + i / 10);
  expect(laneRange([...many, 600])).toEqual({ lo: 60.2, hi: 79.8 }); // from 100 values on: the top and bottom 1 in 100
});

test('laneRange: a z-score or percentile lane keeps every value, however far apart (real extremes are the point of those lanes)', () => {
  expect(laneRange([0.1, 0.2, 1.2], false, 'SD')).toEqual({ lo: 0.1, hi: 1.2 });
  expect(laneRange([3, 40, 50], false, '%')).toEqual({ lo: 3, hi: 50 });
  expect(laneRange([70, 71, 72, 7.2], false, 'kg')).toEqual({ lo: 70, hi: 72 }); // a measurement lane still leaves out a slipped decimal
});

test('laneRange: a child\'s clinic growth lane keeps every value (a birth weight, then school-age weights); its z-score lane screens the errors', () => {
  expect(laneRange([3.4, 25, 27, 30], false, 'kg', true)).toEqual({ lo: 3.4, hi: 30 });
  expect(laneRange([3.4, 25, 27, 30], false, 'kg')).toEqual({ lo: 25, hi: 30 }); // an adult's lane: no z-scores to screen it
  expect(laneRange([3.4, ...Array.from({ length: 150 }, (_, i) => 40 + i / 10)], false, 'kg', true).lo).toBe(3.4); // a year of home scale readings too
});

test('fmt: a reading is labelled with the day written in it, whatever its UTC offset (as the record writes it)', () => {
  expect(fmt(toDay('2024-03-01T19:30:00-08:00'))).toBe('Mar 1, 2024');
  expect(fmt(toDay('2024-03-01T00:30:00+09:00'))).toBe('Mar 1, 2024');
  expect(fmt(toDay('2024-03-01T23:59:59.500Z'))).toBe('Mar 1, 2024');
  expect(fmt(toDay('2024-03-01'), false)).toBe('Mar 2024');
});
