import express from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { estimateMeal, EstimateError } from './ai.js';
import * as algo from './algorithm.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LB_PER_KG = 2.20462;
const CM_PER_IN = 2.54;
const DAY_MS = 24 * 60 * 60 * 1000;
const SEXES = ['male', 'female', 'other'];
const ACTIVITY = ['sedentary', 'light', 'moderate', 'active', 'very_active'];
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

export function createApp({ dbFile, uploadDir, now = () => Date.now() } = {}) {
  dbFile ??= process.env.DB_FILE || path.join(ROOT, 'data', 'app.db');
  uploadDir ??= process.env.UPLOAD_DIR || path.join(ROOT, 'data', 'uploads');
  fs.mkdirSync(uploadDir, { recursive: true });
  const db = openDb(dbFile);
  const app = express();
  app.use(express.json({ limit: '15mb' }));
  app.use(express.static(path.join(ROOT, 'public')));
  // The Android APK is dropped here by the deploy script.
  app.use('/download', express.static(process.env.DOWNLOAD_DIR || path.join(ROOT, 'downloads')));
  app.get('/api/health', (req, res) => res.json({ ok: true }));

  // ---------- auth ----------

  function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
    const hash = crypto.scryptSync(password, salt, 64).toString('hex');
    return `${salt}:${hash}`;
  }

  function checkPassword(password, stored) {
    const [salt, hash] = stored.split(':');
    const candidate = crypto.scryptSync(password, salt, 64);
    return crypto.timingSafeEqual(candidate, Buffer.from(hash, 'hex'));
  }

  function startSession(res, userId) {
    const token = crypto.randomBytes(32).toString('hex');
    db.prepare('INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)').run(token, userId, now());
    res.cookie('sid', token, { httpOnly: true, sameSite: 'lax', maxAge: 180 * DAY_MS, secure: process.env.SECURE_COOKIES === '1' });
  }

  function readCookie(req, name) {
    const header = req.headers.cookie || '';
    for (const part of header.split(';')) {
      const [k, ...v] = part.trim().split('=');
      if (k === name) return decodeURIComponent(v.join('='));
    }
    return null;
  }

  function requireUser(req, res, next) {
    const token = readCookie(req, 'sid');
    const user = token
      ? db.prepare('SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE token = ?').get(token)
      : null;
    if (!user) return res.status(401).json({ error: 'Please sign in.' });
    // Keep the user's time zone current (travel, daylight saving) so "today" matches their phone.
    const tz = Number(req.headers['x-tz-offset']);
    if (req.headers['x-tz-offset'] != null && Number.isInteger(tz) && Math.abs(tz) <= 840 && tz !== user.tz_offset_min) {
      db.prepare('UPDATE users SET tz_offset_min = ? WHERE id = ?').run(tz, user.id);
      user.tz_offset_min = tz;
    }
    req.user = user;
    req.sessionToken = token;
    next();
  }

  app.post('/api/register', (req, res) => {
    if (process.env.ALLOW_SIGNUPS === '0') {
      return res.status(403).json({ error: 'Sign-ups are closed on this server.' });
    }
    const { username, password } = req.body ?? {};
    if (typeof username !== 'string' || !/^[\w.-]{3,32}$/.test(username)) {
      return res.status(400).json({ error: 'Username must be 3 to 32 letters, numbers, dots, dashes or underscores.' });
    }
    if (typeof password !== 'string' || password.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters.' });
    }
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) {
      return res.status(409).json({ error: 'That username is taken.' });
    }
    const { lastInsertRowid } = db
      .prepare('INSERT INTO users (username, password_hash, created_at) VALUES (?, ?, ?)')
      .run(username, hashPassword(password), now());
    startSession(res, Number(lastInsertRowid));
    res.status(201).json({ ok: true });
  });

  app.post('/api/login', (req, res) => {
    const { username, password } = req.body ?? {};
    const user = typeof username === 'string' && db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!user || typeof password !== 'string' || !checkPassword(password, user.password_hash)) {
      return res.status(401).json({ error: 'Wrong username or password.' });
    }
    startSession(res, user.id);
    res.json({ ok: true });
  });

  app.post('/api/logout', requireUser, (req, res) => {
    db.prepare('DELETE FROM sessions WHERE token = ?').run(req.sessionToken);
    res.clearCookie('sid');
    res.json({ ok: true });
  });

  // ---------- profile ----------

  app.get('/api/profile', requireUser, (req, res) => res.json(publicProfile(req.user)));

  app.put('/api/profile', requireUser, (req, res) => {
    const b = req.body ?? {};
    const units = b.units === 'imperial' ? 'imperial' : 'metric';
    const errors = [];
    const age = Number(b.age);
    const height = Number(b.height);
    const goal = b.goalWeight === '' || b.goalWeight == null ? null : Number(b.goalWeight);
    const weeklyLoss = Number(b.weeklyLoss ?? (units === 'imperial' ? 1 : 0.5));
    if (!SEXES.includes(b.sex)) errors.push('Choose a sex for the calorie formula.');
    if (!(age >= 13 && age <= 110)) errors.push('Age must be between 13 and 110.');
    if (!ACTIVITY.includes(b.activityLevel)) errors.push('Choose an activity level.');
    const heightCm = units === 'imperial' ? height * CM_PER_IN : height;
    if (!(heightCm >= 100 && heightCm <= 250)) errors.push('Height looks out of range.');
    const goalKg = goal == null ? null : toKg(goal, units);
    if (goal != null && !(goalKg >= 30 && goalKg <= 300)) errors.push('Goal weight looks out of range.');
    const weeklyLossKg = toKg(weeklyLoss, units);
    if (!(weeklyLossKg >= 0 && weeklyLossKg <= 1)) errors.push('Weekly loss should be at most 1 kg (2.2 lb).');
    if (errors.length) return res.status(400).json({ error: errors.join(' ') });

    const tz = Number.isFinite(Number(b.tzOffsetMin)) ? Math.round(Number(b.tzOffsetMin)) : req.user.tz_offset_min;
    db.prepare(
      `UPDATE users SET sex = ?, birth_year = ?, height_cm = ?, activity_level = ?, goal_weight_kg = ?,
       weekly_loss_kg = ?, units = ?, tz_offset_min = ? WHERE id = ?`,
    ).run(b.sex, new Date(now()).getUTCFullYear() - Math.round(age), heightCm, b.activityLevel, goalKg, weeklyLossKg, units, tz, req.user.id);
    res.json(publicProfile(db.prepare('SELECT * FROM users WHERE id = ?').get(req.user.id)));
  });

  // ---------- weigh-ins ----------

  app.post('/api/weigh-ins', requireUser, (req, res) => {
    const weightKg = toKg(Number(req.body?.weight), req.user.units);
    if (!(weightKg >= 30 && weightKg <= 300)) return res.status(400).json({ error: 'That weight looks out of range.' });
    db.prepare('INSERT INTO weigh_ins (user_id, weight_kg, at) VALUES (?, ?, ?)').run(req.user.id, weightKg, now());
    res.status(201).json(dashboard(req.user));
  });

  app.get('/api/weigh-ins', requireUser, (req, res) => {
    const rows = loadWeighIns(req.user.id);
    res.json(rows.map((w) => ({ at: w.at, weight: fromKg(w.weightKg, req.user.units) })));
  });

  // ---------- meals ----------

  // When a meal was eaten: now, or an earlier time from the last 36 hours.
  function eatenAt(value) {
    const t = now();
    if (value == null || value === '') return t;
    const at = Number(value);
    if (!Number.isFinite(at) || at > t + 5 * 60000 || at < t - 36 * 3600000) return null;
    return Math.min(t, Math.round(at));
  }

  function canLogMeals(user, res) {
    if (!profileComplete(user)) return res.status(409).json({ error: 'Finish your profile first.' }), false;
    if (!loadWeighIns(user.id).length) return res.status(409).json({ error: 'Enter your current weight first.' }), false;
    return true;
  }

  function insertMeal(userId, m) {
    const { lastInsertRowid } = db.prepare(
      `INSERT INTO meals (user_id, description, photo_file, est_kcal, protein_g, carbs_g, fat_g, items_json, ai_notes,
       confidence, at, source, repeat_of, portion)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      userId, m.description, m.photoFile, m.estKcal, m.protein, m.carbs, m.fat, m.itemsJson, m.notes,
      m.confidence, m.at, m.source, m.repeatOf ?? null, m.portion ?? 1,
    );
    return Number(lastInsertRowid);
  }

  // Log a new meal: a photo plus description, or a description alone.
  app.post('/api/meals', requireUser, async (req, res) => {
    const description = String(req.body?.description ?? '').trim().slice(0, 300);
    const photo = req.body?.photo ? String(req.body.photo) : '';
    if (description.length < 2) return res.status(400).json({ error: "Tell me what you're eating, e.g. bacon and eggs." });
    let mediaType = null;
    let imageBase64 = null;
    if (photo) {
      const match = photo.match(/^data:(image\/[\w+.-]+);base64,(.+)$/s);
      if (!match) return res.status(400).json({ error: "That photo couldn't be read. Try taking it again." });
      [, mediaType, imageBase64] = match;
      if (!IMAGE_TYPES.includes(mediaType)) return res.status(400).json({ error: 'Photo must be JPEG, PNG, WebP or GIF.' });
    } else if (description.length < 4) {
      return res.status(400).json({ error: 'Without a photo, describe the meal in a few words (and amounts if you can).' });
    }
    const at = eatenAt(req.body?.at);
    if (at == null) return res.status(400).json({ error: 'Pick a time within the last day and a half.' });
    if (!canLogMeals(req.user, res)) return;

    let estimate;
    try {
      estimate = await estimateMeal({ imageBase64, mediaType, description });
    } catch (err) {
      if (err instanceof EstimateError) return res.status(422).json({ error: err.message });
      console.error('Meal estimate failed:', err);
      return res.status(502).json({ error: 'Could not reach Claude to estimate the meal. Please try again.' });
    }
    if (!estimate.is_food) {
      return res.status(422).json({
        error: photo
          ? "That photo doesn't look like food. Try again with your meal in frame."
          : "That doesn't sound like food or drink. Try describing it another way.",
      });
    }

    let photoFile = '';
    if (photo) {
      photoFile = `${crypto.randomUUID()}.${mediaType.split('/')[1].replace('jpeg', 'jpg')}`;
      fs.writeFileSync(path.join(uploadDir, photoFile), Buffer.from(imageBase64, 'base64'));
    }
    const id = insertMeal(req.user.id, {
      description, photoFile, at, source: photo ? 'photo' : 'text',
      estKcal: Math.max(0, estimate.total_kcal), protein: estimate.protein_g, carbs: estimate.carbs_g, fat: estimate.fat_g,
      itemsJson: JSON.stringify(estimate.items), notes: estimate.notes, confidence: estimate.confidence,
    });
    res.status(201).json({ ...dashboard(req.user), loggedMealId: id });
  });

  // Log an earlier meal again: reuses its photo and estimate, no new photo or AI call needed.
  app.post('/api/meals/:id/repeat', requireUser, (req, res) => {
    const src = db.prepare('SELECT * FROM meals WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
    if (!src) return res.status(404).json({ error: 'Meal not found.' });
    const portion = req.body?.portion == null ? 1 : Number(req.body.portion);
    if (!(portion >= 0.25 && portion <= 4)) return res.status(400).json({ error: 'Portion should be between a quarter and 4 times.' });
    const at = eatenAt(req.body?.at);
    if (at == null) return res.status(400).json({ error: 'Pick a time within the last day and a half.' });
    if (!canLogMeals(req.user, res)) return;
    // Scale from the original single portion so repeats of repeats don't drift.
    const scale = portion / (src.portion || 1);
    const items = JSON.parse(src.items_json || '[]').map((it) => ({ ...it, kcal: Math.round(it.kcal * scale) }));
    const id = insertMeal(req.user.id, {
      description: src.description, photoFile: src.photo_file, at, source: 'repeat', repeatOf: src.repeat_of ?? src.id, portion,
      estKcal: src.est_kcal * scale, protein: (src.protein_g ?? 0) * scale, carbs: (src.carbs_g ?? 0) * scale, fat: (src.fat_g ?? 0) * scale,
      itemsJson: JSON.stringify(items), notes: src.ai_notes, confidence: src.confidence,
    });
    res.status(201).json({ ...dashboard(req.user), loggedMealId: id });
  });

  // Change when a meal was eaten, or rename it. The estimate stays as it is.
  app.patch('/api/meals/:id', requireUser, (req, res) => {
    const meal = db.prepare('SELECT * FROM meals WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
    if (!meal) return res.status(404).json({ error: 'Meal not found.' });
    let at = meal.at;
    if (req.body?.at != null) {
      at = eatenAt(req.body.at);
      if (at == null) return res.status(400).json({ error: 'Pick a time within the last day and a half.' });
    }
    let description = meal.description;
    if (req.body?.description != null) {
      description = String(req.body.description).trim().slice(0, 300);
      if (description.length < 2) return res.status(400).json({ error: 'Give the meal a name.' });
    }
    db.prepare('UPDATE meals SET at = ?, description = ? WHERE id = ?').run(at, description, meal.id);
    res.json(dashboard(req.user));
  });

  app.get('/api/meals', requireUser, (req, res) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 7));
    const { calibration } = state(req.user);
    const rows = db
      .prepare('SELECT * FROM meals WHERE user_id = ? AND at >= ? ORDER BY at DESC')
      .all(req.user.id, now() - days * DAY_MS);
    res.json(rows.map((m) => publicMeal(m, calibration)));
  });

  // Meal history grouped by the user's local day, with totals against the daily budget.
  app.get('/api/history', requireUser, (req, res) => {
    const days = Math.min(90, Math.max(1, Number(req.query.days) || 14));
    const user = req.user;
    const s = state(user);
    const budget = s.profile ? algo.dailyPointBudget(s.profile) : null;
    const t = now();
    const rows = db
      .prepare('SELECT * FROM meals WHERE user_id = ? AND at >= ? ORDER BY at DESC')
      .all(user.id, t - (days + 1) * DAY_MS);
    const byDay = new Map();
    for (let i = 0; i < days; i++) byDay.set(algo.dayKey(t - i * DAY_MS, user.tz_offset_min), []);
    for (const m of rows) byDay.get(algo.dayKey(m.at, user.tz_offset_min))?.push(m);
    const out = [...byDay].map(([day, meals]) => {
      const pm = meals.map((m) => publicMeal(m, s.calibration));
      return {
        day,
        points: pm.reduce((a, m) => a + m.points, 0),
        kcal: Math.round(meals.reduce((a, m) => a + m.est_kcal, 0)),
        protein: Math.round(meals.reduce((a, m) => a + (m.protein_g || 0), 0)),
        carbs: Math.round(meals.reduce((a, m) => a + (m.carbs_g || 0), 0)),
        fat: Math.round(meals.reduce((a, m) => a + (m.fat_g || 0), 0)),
        meals: pm,
      };
    });
    const logged = out.filter((d) => d.meals.length);
    res.json({
      budget,
      today: algo.dayKey(t, user.tz_offset_min),
      days: out,
      summary: {
        daysLogged: logged.length,
        avgPoints: logged.length ? Math.round(logged.reduce((a, d) => a + d.points, 0) / logged.length) : 0,
        daysUnderBudget: budget == null ? 0 : logged.filter((d) => d.points <= budget).length,
      },
    });
  });

  // Earlier meals to pick from: one entry per distinct meal (by name), most used first.
  app.get('/api/meals/library', requireUser, (req, res) => {
    const { calibration } = state(req.user);
    const rows = db
      .prepare('SELECT * FROM meals WHERE user_id = ? AND at >= ? ORDER BY at DESC')
      .all(req.user.id, now() - 120 * DAY_MS);
    const groups = new Map();
    for (const m of rows) {
      const key = m.description.trim().toLowerCase().replace(/\s+/g, ' ');
      const g = groups.get(key);
      if (!g) {
        // Use the latest single-portion log as the template, falling back to the latest of any size.
        groups.set(key, { latest: m, template: m, count: 1, photo: m.photo_file ? m : null });
      } else {
        g.count++;
        if (!g.photo && m.photo_file) g.photo = m;
        if ((g.template.portion ?? 1) !== 1 && (m.portion ?? 1) === 1) g.template = m;
      }
    }
    const recentCut = now() - 30 * DAY_MS;
    const list = [...groups.values()]
      .map((g) => {
        const base = publicMeal(g.template, calibration);
        const scale = 1 / (g.template.portion || 1);
        return {
          ...base,
          photoUrl: g.photo ? `/api/photos/${g.photo.photo_file}` : null,
          estKcal: Math.round(g.template.est_kcal * scale),
          points: algo.mealPoints(g.template.est_kcal * scale, calibration),
          timesLogged: g.count,
          lastAt: g.latest.at,
          recent: g.latest.at >= recentCut,
        };
      })
      .sort((a, b) => b.recent - a.recent || b.timesLogged - a.timesLogged || b.lastAt - a.lastAt);
    res.json(list.slice(0, 60));
  });

  app.delete('/api/meals/:id', requireUser, (req, res) => {
    const meal = db.prepare('SELECT * FROM meals WHERE id = ? AND user_id = ?').get(Number(req.params.id), req.user.id);
    if (!meal) return res.status(404).json({ error: 'Meal not found.' });
    db.prepare('DELETE FROM meals WHERE id = ?').run(meal.id);
    // Repeated meals share the original's photo, so only remove it once nothing uses it.
    const stillUsed = meal.photo_file && db.prepare('SELECT 1 FROM meals WHERE photo_file = ?').get(meal.photo_file);
    if (meal.photo_file && !stillUsed) fs.rmSync(path.join(uploadDir, meal.photo_file), { force: true });
    res.json(dashboard(req.user));
  });

  app.get('/api/photos/:file', requireUser, (req, res) => {
    if (!req.params.file) return res.status(404).end();
    const meal = db.prepare('SELECT photo_file FROM meals WHERE photo_file = ? AND user_id = ?').get(req.params.file, req.user.id);
    if (!meal) return res.status(404).end();
    res.set('Cache-Control', 'private, max-age=604800, immutable');
    res.sendFile(path.join(uploadDir, meal.photo_file));
  });

  // ---------- dashboard ----------

  app.get('/api/dashboard', requireUser, (req, res) => res.json(dashboard(req.user)));

  function loadWeighIns(userId) {
    return db
      .prepare('SELECT weight_kg, at FROM weigh_ins WHERE user_id = ? ORDER BY at')
      .all(userId)
      .map((w) => ({ weightKg: w.weight_kg, at: w.at }));
  }

  function loadMeals(userId) {
    return db
      .prepare('SELECT est_kcal, at FROM meals WHERE user_id = ? ORDER BY at')
      .all(userId)
      .map((m) => ({ estKcal: m.est_kcal, at: m.at }));
  }

  function toAlgoProfile(user, weightKg) {
    const age = new Date(now()).getUTCFullYear() - user.birth_year;
    const reachedGoal = user.goal_weight_kg != null && weightKg <= user.goal_weight_kg;
    return {
      weightKg, heightCm: user.height_cm, age, sex: user.sex, activityLevel: user.activity_level,
      weeklyLossKg: user.weekly_loss_kg, reachedGoal, tzOffsetMin: user.tz_offset_min,
    };
  }

  // Everything derived for a user, computed fresh from stored data.
  function state(user) {
    const weighIns = loadWeighIns(user.id);
    const meals = loadMeals(user.id);
    if (!profileComplete(user) || !weighIns.length) return { weighIns, meals, calibration: 1, profile: null };
    const latest = weighIns[weighIns.length - 1];
    const profile = toAlgoProfile(user, latest.weightKg);
    const { calibration, history } = algo.calibrate({ profile, weighIns, meals });
    return { weighIns, meals, profile, calibration, calibrationHistory: history };
  }

  function dashboard(user) {
    user = db.prepare('SELECT * FROM users WHERE id = ?').get(user.id);
    const s = state(user);
    const t = now();
    const weighIn = algo.weighInStatus(s.weighIns, t);
    const base = {
      profile: publicProfile(user),
      needsProfile: !profileComplete(user),
      needsFirstWeight: !s.weighIns.length,
      weighIn: { ...weighIn, message: weighInMessage(weighIn, s.weighIns.length, t) },
    };
    if (!s.profile) return base;

    const budget = algo.dailyPointBudget(s.profile);
    const clock = algo.mealClock({ meals: s.meals, now: t, calibration: s.calibration, budget, tzOffsetMin: user.tz_offset_min });
    const todayKey = algo.dayKey(t, user.tz_offset_min);
    const todayMeals = db
      .prepare('SELECT * FROM meals WHERE user_id = ? AND at >= ? ORDER BY at DESC')
      .all(user.id, t - 2 * DAY_MS)
      .filter((m) => algo.dayKey(m.at, user.tz_offset_min) === todayKey);
    const first = s.weighIns[0];
    const latest = s.weighIns[s.weighIns.length - 1];

    return {
      ...base,
      weight: {
        current: fromKg(latest.weightKg, user.units),
        start: fromKg(first.weightKg, user.units),
        change: fromKg(latest.weightKg - first.weightKg, user.units),
        goal: user.goal_weight_kg == null ? null : fromKg(user.goal_weight_kg, user.units),
        unit: user.units === 'imperial' ? 'lb' : 'kg',
        history: s.weighIns.map((w) => ({ at: w.at, weight: fromKg(w.weightKg, user.units) })),
      },
      energy: {
        bmr: Math.round(algo.bmr(s.profile)),
        maintenanceKcal: Math.round(algo.tdee(s.profile)),
        targetKcal: Math.round(algo.dailyTargetKcal(s.profile)),
        kcalPerPoint: algo.KCAL_PER_POINT,
      },
      points: {
        budget,
        today: clock.pointsToday,
        remaining: clock.pointsRemaining,
        calibration: s.calibration,
        calibrationNote: calibrationNote(s.calibration, s.calibrationHistory),
      },
      mealClock: clock,
      today: {
        kcal: Math.round(todayMeals.reduce((t, m) => t + m.est_kcal, 0)),
        protein: Math.round(todayMeals.reduce((t, m) => t + (m.protein_g || 0), 0)),
        carbs: Math.round(todayMeals.reduce((t, m) => t + (m.carbs_g || 0), 0)),
        fat: Math.round(todayMeals.reduce((t, m) => t + (m.fat_g || 0), 0)),
      },
      todayMeals: todayMeals.map((m) => publicMeal(m, s.calibration)),
    };
  }

  function publicMeal(m, calibration) {
    return {
      id: m.id,
      description: m.description,
      photoUrl: m.photo_file ? `/api/photos/${m.photo_file}` : null,
      source: m.source || 'photo',
      portion: m.portion ?? 1,
      estKcal: Math.round(m.est_kcal),
      points: algo.mealPoints(m.est_kcal, calibration),
      protein: m.protein_g, carbs: m.carbs_g, fat: m.fat_g,
      items: JSON.parse(m.items_json || '[]'),
      notes: m.ai_notes,
      confidence: m.confidence,
      at: m.at,
    };
  }

  function publicProfile(u) {
    const imperial = u.units === 'imperial';
    return {
      username: u.username,
      sex: u.sex,
      age: u.birth_year ? new Date(now()).getUTCFullYear() - u.birth_year : null,
      height: u.height_cm == null ? null : round1(imperial ? u.height_cm / CM_PER_IN : u.height_cm),
      activityLevel: u.activity_level,
      goalWeight: u.goal_weight_kg == null ? null : fromKg(u.goal_weight_kg, u.units),
      weeklyLoss: fromKg(u.weekly_loss_kg, u.units),
      units: u.units,
    };
  }

  return app;
}

function profileComplete(u) {
  return Boolean(u.sex && u.birth_year && u.height_cm && u.activity_level);
}

function weighInMessage(w, count, now) {
  if (!count) return "Step on the scale and enter your starting weight. We'll ask again once a week.";
  if (w.due) return `It's been ${w.daysSince} days since your last weigh-in. Weigh yourself now, ideally first thing in the morning.`;
  const days = Math.ceil((w.dueAt - now) / DAY_MS);
  return `Next weigh-in due in ${days} day${days === 1 ? '' : 's'}. Weigh at the same time of day each week for the best results.`;
}

function calibrationNote(calibration, history = []) {
  const learned = history.filter((h) => h.calibration != null).length;
  if (!learned) return 'Points use the photo estimates as-is until a couple of weekly weigh-ins come in.';
  const pct = Math.round((calibration - 1) * 100);
  if (Math.abs(pct) < 3) return `Your weigh-ins match the estimates closely (${learned} week${learned === 1 ? '' : 's'} of data).`;
  return pct > 0
    ? `Your weigh-ins suggest meals are worth ${pct}% more than the photo estimates, so points are scaled up.`
    : `Your weigh-ins suggest meals are worth ${-pct}% less than the photo estimates, so points are scaled down.`;
}

function toKg(value, units) {
  return units === 'imperial' ? value / LB_PER_KG : value;
}

function fromKg(kg, units) {
  return round1(units === 'imperial' ? kg * LB_PER_KG : kg);
}

function round1(x) {
  return Math.round(x * 10) / 10;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  if (!process.env.ANTHROPIC_API_KEY && !process.env.CLAUDE_CODE_OAUTH_TOKEN && process.env.MOCK_AI !== '1') {
    console.warn('Neither ANTHROPIC_API_KEY nor CLAUDE_CODE_OAUTH_TOKEN is set: meal estimates will fail. Set one, or run with MOCK_AI=1 to try the app with fake estimates.');
  }
  createApp().listen(port, () => console.log(`Weight loss app listening on http://localhost:${port}`));
}
