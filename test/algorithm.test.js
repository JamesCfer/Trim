import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as algo from '../src/algorithm.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const profile = { weightKg: 90, heightCm: 178, age: 35, sex: 'male', activityLevel: 'sedentary', weeklyLossKg: 0.5, tzOffsetMin: 0 };

test('BMR matches Mifflin-St Jeor', () => {
  assert.equal(algo.bmr(profile), 10 * 90 + 6.25 * 178 - 5 * 35 + 5);
  assert.equal(algo.bmr({ ...profile, sex: 'female' }), 10 * 90 + 6.25 * 178 - 5 * 35 - 161);
});

test('daily target subtracts the weekly-loss deficit and respects the floor', () => {
  const maintenance = algo.tdee(profile);
  assert.equal(Math.round(algo.dailyTargetKcal(profile)), Math.round(maintenance - 550));
  const tiny = { weightKg: 45, heightCm: 150, age: 70, sex: 'female', activityLevel: 'sedentary', weeklyLossKg: 1 };
  assert.equal(algo.dailyTargetKcal(tiny), 1200);
});

test('calibration stays at 1 when weight change matches the estimates', () => {
  const maintenance = algo.tdee(profile);
  const start = Date.UTC(2026, 0, 5, 7);
  // Eat exactly 550 kcal/day under maintenance for 7 days: expect -0.5 kg.
  const meals = [];
  for (let d = 0; d < 7; d++) for (let m = 0; m < 3; m++) {
    meals.push({ at: start + d * DAY + (1 + m * 5) * HOUR, estKcal: (maintenance - 550) / 3 });
  }
  const weighIns = [{ at: start, weightKg: 90.25 }, { at: start + 7 * DAY, weightKg: 89.75 }];
  const { calibration } = algo.calibrate({ profile, weighIns, meals });
  assert.ok(Math.abs(calibration - 1) < 0.03, `calibration ${calibration}`);
});

test('calibration rises when the person gains despite eating "under" target', () => {
  const start = Date.UTC(2026, 0, 5, 7);
  const meals = [];
  for (let d = 0; d < 7; d++) meals.push({ at: start + d * DAY + 5 * HOUR, estKcal: 1500 });
  const weighIns = [{ at: start, weightKg: 90 }, { at: start + 7 * DAY, weightKg: 90.3 }];
  const { calibration } = algo.calibrate({ profile, weighIns, meals });
  assert.ok(calibration > 1.1, `calibration ${calibration}`);
  assert.ok(calibration <= algo.CALIBRATION_MAX);
});

test('calibration ignores weeks with too few logged days', () => {
  const start = Date.UTC(2026, 0, 5, 7);
  const meals = [{ at: start + DAY, estKcal: 500 }];
  const weighIns = [{ at: start, weightKg: 90 }, { at: start + 7 * DAY, weightKg: 92 }];
  const { calibration, history } = algo.calibrate({ profile, weighIns, meals });
  assert.equal(calibration, 1);
  assert.equal(history[0].skipped, 'not enough days logged');
});

test('meal points scale with calibration', () => {
  assert.equal(algo.mealPoints(500), 10);
  assert.equal(algo.mealPoints(500, 1.2), 12);
});

test('meal clock uses the median same-day gap and ignores overnight gaps', () => {
  const day0 = Date.UTC(2026, 0, 5);
  const meals = [];
  for (let d = 0; d < 3; d++) {
    for (const h of [8, 12, 16, 19]) meals.push({ at: day0 + d * DAY + h * HOUR, estKcal: 500 });
  }
  const now = day0 + 3 * DAY + 9 * HOUR;
  meals.push({ at: day0 + 3 * DAY + 8 * HOUR, estKcal: 500 });
  const c = algo.mealClock({ meals, now, budget: 40 });
  // gaps of 4, 4, 3 hours per day -> median 4
  assert.equal(c.typicalGapHours, 4);
  assert.equal(c.nextMealAt, day0 + 3 * DAY + 12 * HOUR);
  assert.equal(c.pointsToday, 10);
});

test('meal clock pushes back after a big meal and points to tomorrow when late', () => {
  const day0 = Date.UTC(2026, 0, 5);
  const meals = [];
  for (let d = 0; d < 3; d++) for (const h of [8, 12, 16, 19]) meals.push({ at: day0 + d * DAY + h * HOUR, estKcal: 500 });
  const big = { at: day0 + 3 * DAY + 8 * HOUR, estKcal: 1000 };
  const c = algo.mealClock({ meals: [...meals, big], now: big.at + HOUR, budget: 40 });
  assert.ok(c.nextMealAt > big.at + 4 * HOUR, 'bigger meal should push the next one later');

  const late = { at: day0 + 3 * DAY + 19 * HOUR, estKcal: 500 };
  const c2 = algo.mealClock({ meals: [...meals, late], now: late.at + HOUR, budget: 40 });
  assert.equal(c2.nextMealAt, day0 + 4 * DAY + 8 * HOUR);
});

test('meal clock respects the timezone offset', () => {
  // UTC-5 (getTimezoneOffset() = 300): local 08:00 is 13:00 UTC.
  const now = Date.UTC(2026, 0, 5, 10); // 05:00 local
  const c = algo.mealClock({ meals: [], now, budget: 40, tzOffsetMin: 300 });
  assert.equal(c.nextMealAt, Date.UTC(2026, 0, 5, 13));
});

test('weigh-in is due after 7 days', () => {
  const t = Date.UTC(2026, 0, 1);
  assert.equal(algo.weighInStatus([], t).due, true);
  assert.equal(algo.weighInStatus([{ at: t, weightKg: 90 }], t + 6 * DAY).due, false);
  assert.equal(algo.weighInStatus([{ at: t, weightKg: 90 }], t + 7 * DAY).due, true);
});
