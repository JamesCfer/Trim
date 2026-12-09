import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.MOCK_AI = '1';
const { createApp } = await import('../src/server.js');

// 1x1 JPEG
const PHOTO =
  'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=';

const DAY = 24 * 60 * 60 * 1000;

async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-'));
  let clock = Date.UTC(2026, 0, 5, 13);
  const app = createApp({ dbFile: path.join(dir, 'test.db'), uploadDir: path.join(dir, 'uploads'), now: () => clock });
  const server = app.listen(0);
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', cookie },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json().catch(() => null) };
  };
  return { call, server, advance: (ms) => (clock += ms), dir };
}

test('full flow: register, profile, weigh in, log meals, weekly reminder', async () => {
  const { call, server, advance, dir } = await start();
  try {
    assert.equal((await call('GET', '/api/dashboard')).status, 401);
    assert.equal((await call('POST', '/api/register', { username: 'james', password: 'short' })).status, 400);
    assert.equal((await call('POST', '/api/register', { username: 'james', password: 'password123' })).status, 201);

    let d = (await call('GET', '/api/dashboard')).body;
    assert.equal(d.needsProfile, true);
    assert.equal(d.needsFirstWeight, true);

    // Meals are blocked until the profile and first weight exist.
    assert.equal((await call('POST', '/api/meals', { photo: PHOTO, description: 'eggs' })).status, 409);

    const p = await call('PUT', '/api/profile', {
      units: 'imperial', sex: 'male', age: 35, height: 70, activityLevel: 'light', goalWeight: 180, weeklyLoss: 1, tzOffsetMin: 0,
    });
    assert.equal(p.status, 200);
    assert.equal(p.body.height, 70);

    d = (await call('POST', '/api/weigh-ins', { weight: 200 })).body;
    assert.equal(d.weight.current, 200);
    assert.equal(d.weight.unit, 'lb');
    assert.equal(d.weighIn.due, false);
    assert.ok(d.points.budget > 20 && d.points.budget < 60, `budget ${d.points.budget}`);

    // A description is always required; a broken photo is rejected.
    assert.equal((await call('POST', '/api/meals', { photo: PHOTO, description: '' })).status, 400);
    assert.equal((await call('POST', '/api/meals', { photo: 'nope', description: 'bacon and eggs' })).status, 400);

    const m = await call('POST', '/api/meals', { photo: PHOTO, description: 'bacon and eggs' });
    assert.equal(m.status, 201);
    assert.equal(m.body.todayMeals.length, 1);
    assert.equal(m.body.todayMeals[0].estKcal, 220);
    assert.equal(m.body.todayMeals[0].points, 4);
    assert.equal(m.body.points.today, 4);
    assert.ok(m.body.mealClock.nextMealAt > Date.UTC(2026, 0, 5, 13));

    // Photos are only served to their owner.
    const photoUrl = m.body.todayMeals[0].photoUrl;
    assert.equal((await call('GET', '/api/meals')).body.length, 1);
    await call('POST', '/api/logout');
    assert.equal((await call('GET', photoUrl)).status, 401);
    await call('POST', '/api/register', { username: 'other', password: 'password123' });
    assert.equal((await call('GET', photoUrl)).status, 404);
    await call('POST', '/api/login', { username: 'james', password: 'password123' });

    // A week later the weigh-in reminder shows.
    advance(7 * DAY);
    d = (await call('GET', '/api/dashboard')).body;
    assert.equal(d.weighIn.due, true);
    assert.match(d.weighIn.message, /7 days/);

    // Deleting removes the meal and its photo.
    const id = m.body.todayMeals[0].id;
    assert.equal((await call('DELETE', `/api/meals/${id}`)).status, 200);
    assert.equal(fs.readdirSync(path.join(dir, 'uploads')).length, 0);
  } finally {
    server.close();
  }
});

test('text-only meals, repeats from the library, history and editing', async () => {
  const { call, server, advance, dir } = await start();
  try {
    await call('POST', '/api/register', { username: 'jess', password: 'password123' });
    await call('PUT', '/api/profile', { units: 'metric', sex: 'female', age: 30, height: 165, activityLevel: 'light', weeklyLoss: 0.5, tzOffsetMin: 0 });
    await call('POST', '/api/weigh-ins', { weight: 70 });

    // Text only: no photo needed.
    const t = await call('POST', '/api/meals', { description: 'chicken and rice' });
    assert.equal(t.status, 201);
    const textMeal = t.body.todayMeals.find((m) => m.id === t.body.loggedMealId);
    assert.equal(textMeal.photoUrl, null);
    assert.equal(textMeal.source, 'text');
    assert.equal(textMeal.estKcal, 450);
    assert.equal((await call('POST', '/api/meals', { description: 'egg' })).status, 400);

    // Photo meal, then repeat it at double portion without a new photo.
    advance(4 * 3600000);
    const p = await call('POST', '/api/meals', { photo: PHOTO, description: 'Bacon and eggs' });
    const orig = p.body.todayMeals.find((m) => m.id === p.body.loggedMealId);
    advance(3600000);
    const r = await call('POST', `/api/meals/${orig.id}/repeat`, { portion: 2 });
    assert.equal(r.status, 201);
    const rep = r.body.todayMeals.find((m) => m.id === r.body.loggedMealId);
    assert.equal(rep.photoUrl, orig.photoUrl);
    assert.equal(rep.estKcal, 440);
    assert.equal(rep.source, 'repeat');
    assert.equal((await call('POST', `/api/meals/${orig.id}/repeat`, { portion: 9 })).status, 400);
    assert.equal((await call('POST', `/api/meals/${orig.id}/repeat`, { at: Date.UTC(2025, 0, 1) })).status, 400);

    // Repeating a repeat scales from the single portion.
    const rr = await call('POST', `/api/meals/${rep.id}/repeat`, { portion: 1 });
    assert.equal(rr.body.todayMeals.find((m) => m.id === rr.body.loggedMealId).estKcal, 220);

    // The library has one entry per meal name, single portion, most used first.
    const lib = (await call('GET', '/api/meals/library')).body;
    assert.equal(lib.length, 2);
    assert.equal(lib[0].description, 'Bacon and eggs');
    assert.equal(lib[0].timesLogged, 3);
    assert.equal(lib[0].estKcal, 220);
    assert.equal(lib[1].photoUrl, null);

    // History groups by day with totals.
    const h = (await call('GET', '/api/history?days=7')).body;
    assert.equal(h.days.length, 7);
    assert.equal(h.days[0].day, h.today);
    assert.equal(h.days[0].meals.length, 4);
    assert.equal(h.summary.daysLogged, 1);
    assert.ok(h.budget > 0);

    // Edit the time and name of a meal.
    const earlier = Date.UTC(2026, 0, 5, 9);
    const e = await call('PATCH', `/api/meals/${textMeal.id}`, { at: earlier, description: 'Chicken, rice and peas' });
    assert.equal(e.status, 200);
    const edited = e.body.todayMeals.find((m) => m.id === textMeal.id);
    assert.equal(edited.at, earlier);
    assert.equal(edited.description, 'Chicken, rice and peas');

    // The shared photo stays until the last meal using it is deleted.
    await call('DELETE', `/api/meals/${orig.id}`);
    assert.equal(fs.readdirSync(path.join(dir, 'uploads')).length, 1);
    assert.equal((await call('GET', rep.photoUrl)).status, 200);
    await call('DELETE', `/api/meals/${rep.id}`);
    await call('DELETE', `/api/meals/${rr.body.loggedMealId}`);
    assert.equal(fs.readdirSync(path.join(dir, 'uploads')).length, 0);
  } finally {
    server.close();
  }
});
