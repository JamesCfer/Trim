// Pure functions for the energy model, the points system and the meal clock.
// Everything here works in metric units (kg, cm) and calories (kcal).

export const KCAL_PER_KG = 7700; // energy in 1 kg of body fat, the standard estimate
export const KCAL_PER_POINT = 50; // 1 point is worth ~50 calibrated kcal
export const WEIGH_IN_INTERVAL_DAYS = 7;

const ACTIVITY_MULTIPLIERS = {
  sedentary: 1.2, // desk job, little exercise
  light: 1.375, // exercise 1-3 days/week
  moderate: 1.55, // exercise 3-5 days/week
  active: 1.725, // exercise 6-7 days/week
  very_active: 1.9, // physical job plus training
};

const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

// Mifflin-St Jeor resting energy expenditure.
export function bmr({ weightKg, heightCm, age, sex }) {
  const base = 10 * weightKg + 6.25 * heightCm - 5 * age;
  if (sex === 'male') return base + 5;
  if (sex === 'female') return base - 161;
  return base - 78; // midpoint of the two offsets for "other / prefer not to say"
}

export function activityMultiplier(level) {
  return ACTIVITY_MULTIPLIERS[level] ?? ACTIVITY_MULTIPLIERS.sedentary;
}

export function tdee(profile) {
  return bmr(profile) * activityMultiplier(profile.activityLevel);
}

// Daily calorie target: maintenance minus the deficit needed for the chosen
// weekly loss rate, never below a safe floor.
export function dailyTargetKcal(profile) {
  const maintenance = tdee(profile);
  const lossPerWeek = profile.reachedGoal ? 0 : profile.weeklyLossKg ?? 0.5;
  const deficit = (lossPerWeek * KCAL_PER_KG) / 7;
  const floor = profile.sex === 'male' ? 1500 : 1200;
  return Math.max(floor, maintenance - deficit);
}

export function dailyPointBudget(profile) {
  return Math.round(dailyTargetKcal(profile) / KCAL_PER_POINT);
}

// Points for one meal. The AI calorie guess is only a relative measure of how
// "big" a meal is; the calibration factor (learned from weigh-ins) converts it
// into what that meal is actually worth for this person.
export function mealPoints(estKcal, calibration = 1) {
  return Math.max(0, Math.round((estKcal * calibration) / KCAL_PER_POINT));
}

// Learn the calibration factor from weigh-ins.
//
// Between two weigh-ins we know the real weight change and the sum of the AI's
// calorie estimates. Energy balance says:
//   calibration * loggedKcal - maintenance * days = weightChangeKg * 7700
// so the calibration that would explain the observed change is:
//   observed = (maintenance * days + weightChangeKg * 7700) / loggedKcal
// Weekly weight is noisy (water, salt, timing), so each observation only moves
// the factor part of the way, and it is clamped to a plausible range.
export const CALIBRATION_MIN = 0.6;
export const CALIBRATION_MAX = 1.6;
const LEARNING_RATE = 0.35;
const MIN_WINDOW_DAYS = 5;
const MIN_LOGGED_DAY_FRACTION = 0.7;

export function calibrate({ profile, weighIns, meals, start = 1 }) {
  const sorted = [...weighIns].sort((a, b) => a.at - b.at);
  let calibration = start;
  const history = [];

  for (let i = 1; i < sorted.length; i++) {
    const from = sorted[i - 1];
    const to = sorted[i];
    const days = (to.at - from.at) / DAY_MS;
    if (days < MIN_WINDOW_DAYS) continue;

    const windowMeals = meals.filter((m) => m.at >= from.at && m.at < to.at);
    const loggedDays = new Set(windowMeals.map((m) => dayKey(m.at, profile.tzOffsetMin))).size;
    if (loggedDays < Math.floor(days * MIN_LOGGED_DAY_FRACTION)) {
      history.push({ from: from.at, to: to.at, skipped: 'not enough days logged' });
      continue;
    }

    // Only days that were actually logged count toward expected burn, so a
    // missed day doesn't look like a fast.
    const loggedKcal = windowMeals.reduce((s, m) => s + m.estKcal, 0);
    if (loggedKcal <= 0) continue;
    const avgWeight = (from.weightKg + to.weightKg) / 2;
    const maintenance = tdee({ ...profile, weightKg: avgWeight });
    const change = to.weightKg - from.weightKg;
    const scale = loggedDays / days;
    const observed = (maintenance * loggedDays + change * KCAL_PER_KG * scale) / loggedKcal;
    const bounded = clamp(observed, CALIBRATION_MIN, CALIBRATION_MAX);
    calibration = clamp(
      calibration + LEARNING_RATE * (bounded - calibration),
      CALIBRATION_MIN,
      CALIBRATION_MAX,
    );
    history.push({ from: from.at, to: to.at, observed: round2(observed), calibration: round2(calibration) });
  }
  return { calibration: round2(calibration), history };
}

// Meal clock: when the next meal should be, from recent eating patterns.
//
// - The typical gap between meals is the median gap between consecutive meals
//   on the same day over the last few days (overnight gaps are ignored).
// - A bigger-than-usual last meal pushes the next one later, a smaller one
//   pulls it earlier.
// - If the next meal would land after the usual last meal of the day, or the
//   day's points are used up, the clock points at tomorrow's usual first meal.
const DEFAULT_GAP_H = 4;
const DEFAULT_FIRST_MEAL_H = 8; // 08:00 local
const DEFAULT_LAST_MEAL_H = 19.5; // 19:30 local
const LOOKBACK_DAYS = 4;
const MAX_SAME_DAY_GAP_H = 8;

export function mealClock({ meals, now, calibration = 1, budget, tzOffsetMin = 0 }) {
  const recent = meals
    .filter((m) => m.at >= now - LOOKBACK_DAYS * DAY_MS && m.at <= now)
    .sort((a, b) => a.at - b.at);

  const gaps = [];
  const firstHours = [];
  const lastHours = [];
  const byDay = new Map();
  for (const m of recent) {
    const key = dayKey(m.at, tzOffsetMin);
    if (!byDay.has(key)) byDay.set(key, []);
    byDay.get(key).push(m);
  }
  for (const dayMeals of byDay.values()) {
    for (let i = 1; i < dayMeals.length; i++) {
      const g = (dayMeals[i].at - dayMeals[i - 1].at) / HOUR_MS;
      if (g >= 0.5 && g <= MAX_SAME_DAY_GAP_H) gaps.push(g);
    }
    firstHours.push(localHour(dayMeals[0].at, tzOffsetMin));
    lastHours.push(localHour(dayMeals[dayMeals.length - 1].at, tzOffsetMin));
  }

  const typicalGapH = gaps.length >= 2 ? median(gaps) : DEFAULT_GAP_H;
  const firstMealH = firstHours.length >= 2 ? median(firstHours) : DEFAULT_FIRST_MEAL_H;
  const lastMealH = lastHours.length >= 2 ? median(lastHours) : DEFAULT_LAST_MEAL_H;
  const daysTracked = byDay.size;
  const mealsPerDay = daysTracked ? recent.length / daysTracked : null;

  const todayKey = dayKey(now, tzOffsetMin);
  const todayMeals = byDay.get(todayKey) ?? [];
  const pointsToday = todayMeals.reduce((s, m) => s + mealPoints(m.estKcal, calibration), 0);
  const remaining = budget - pointsToday;

  const last = recent[recent.length - 1];
  let nextAt;
  let reason;
  if (!last) {
    nextAt = nextLocalTime(now, firstMealH, tzOffsetMin);
    reason = 'No recent meals yet, so this uses a default schedule.';
  } else {
    const avgPoints = recent.reduce((s, m) => s + mealPoints(m.estKcal, calibration), 0) / recent.length;
    const lastPoints = mealPoints(last.estKcal, calibration);
    const sizeRatio = avgPoints > 0 ? clamp(lastPoints / avgPoints, 0.6, 1.5) : 1;
    nextAt = last.at + typicalGapH * sizeRatio * HOUR_MS;
    reason =
      sizeRatio > 1.1
        ? 'Your last meal was bigger than usual, so the next one is pushed back.'
        : sizeRatio < 0.9
          ? 'Your last meal was lighter than usual, so the next one comes sooner.'
          : 'Based on your usual gap between meals.';

    const lateCutoff = sameDayLocalTime(last.at, lastMealH + 0.5, tzOffsetMin);
    if (nextAt > lateCutoff || (remaining <= 0 && dayKey(last.at, tzOffsetMin) === todayKey)) {
      nextAt = sameDayLocalTime(last.at, firstMealH, tzOffsetMin) + DAY_MS;
      reason =
        remaining <= 0
          ? "You've used today's points, so the next meal is tomorrow's breakfast."
          : 'That would be later than you usually eat, so the next meal is tomorrow morning.';
    }
  }

  return {
    lastMealAt: last ? last.at : null,
    nextMealAt: nextAt,
    secondsUntil: Math.round((nextAt - now) / 1000),
    overdue: nextAt <= now,
    reason,
    typicalGapHours: round2(typicalGapH),
    mealsPerDay: mealsPerDay === null ? null : round2(mealsPerDay),
    daysTracked,
    pointsToday,
    pointsRemaining: remaining,
  };
}

export function weighInStatus(weighIns, now) {
  if (!weighIns.length) return { due: true, dueAt: now, lastAt: null, daysSince: null };
  const lastAt = Math.max(...weighIns.map((w) => w.at));
  const dueAt = lastAt + WEIGH_IN_INTERVAL_DAYS * DAY_MS;
  return { due: now >= dueAt, dueAt, lastAt, daysSince: Math.floor((now - lastAt) / DAY_MS) };
}

// ---------- helpers ----------

// tzOffsetMin is the browser's Date#getTimezoneOffset() (minutes behind UTC).
export function dayKey(ts, tzOffsetMin = 0) {
  const d = new Date(ts - tzOffsetMin * 60000);
  return d.toISOString().slice(0, 10);
}

function localHour(ts, tzOffsetMin) {
  const d = new Date(ts - tzOffsetMin * 60000);
  return d.getUTCHours() + d.getUTCMinutes() / 60;
}

function localMidnight(ts, tzOffsetMin) {
  const shifted = ts - tzOffsetMin * 60000;
  return shifted - (shifted % DAY_MS) + tzOffsetMin * 60000;
}

function sameDayLocalTime(ts, hour, tzOffsetMin) {
  return localMidnight(ts, tzOffsetMin) + hour * HOUR_MS;
}

// The next occurrence of `hour` local time after `now`.
function nextLocalTime(now, hour, tzOffsetMin) {
  const today = sameDayLocalTime(now, hour, tzOffsetMin);
  return today > now ? today : today + DAY_MS;
}

function median(xs) {
  const s = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

function round2(x) {
  return Math.round(x * 100) / 100;
}
