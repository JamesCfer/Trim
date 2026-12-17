// Thin client: all data and calculations live on the server. This file only
// renders what the API returns and sends user input back.

const $ = (id) => document.getElementById(id);
const android = window.TrimAndroid; // present inside the Android app
let dash = null;
let clockTimer = null;
let registering = false;
let currentTab = 'home';
let editingProfile = false;

if (android) document.documentElement.classList.add('in-app');

const OFFLINE_MESSAGE = "Couldn't reach Trim. Check your connection and try again.";

async function api(path, options = {}) {
  const method = options.method || 'GET';
  const send = () => fetch(path, {
    method,
    headers: {
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      'X-Tz-Offset': String(new Date().getTimezoneOffset()),
    },
    body: options.body ? JSON.stringify(options.body) : undefined,
    credentials: 'same-origin',
  });
  let res;
  try {
    res = await send();
  } catch {
    // fetch only throws when no response came back at all (signal dropped,
    // wifi to mobile data switch, app sent to the background). Reads are safe
    // to repeat, so try those once more; never repeat a save, which might have
    // reached the server.
    try {
      if (method !== 'GET') throw new Error('not retried');
      await new Promise((r) => setTimeout(r, 1500));
      res = await send();
    } catch {
      const err = new Error(OFFLINE_MESSAGE);
      err.offline = true;
      throw err;
    }
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Something went wrong (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.remove('hidden');
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => t.classList.add('hidden'), 2800);
}

function show(view) {
  for (const el of document.querySelectorAll('.view')) el.classList.add('hidden');
  $(`view-${view}`).classList.remove('hidden');
  const tabbed = ['home', 'meals', 'progress', 'account'].includes(view);
  $('tabbar').classList.toggle('hidden', !tabbed);
  if (tabbed) {
    currentTab = view;
    for (const b of document.querySelectorAll('.tabbar [data-tab]')) b.classList.toggle('active', b.dataset.tab === view);
  }
  window.scrollTo(0, 0);
}

async function boot() {
  try {
    dash = await api('/api/dashboard');
  } catch (err) {
    if (err.status === 401) return show('auth');
    toast(err.message);
    return;
  }
  route();
}

function route() {
  if (dash.needsProfile || dash.needsFirstWeight) return openProfile(false);
  renderAll();
  openTab(currentTab);
  loadLibrary().then(() => { if (dash) renderQuick(); });
}

function openTab(tab) {
  if (tab === 'meals') loadHistory();
  show(tab);
}

for (const b of document.querySelectorAll('.tabbar [data-tab]')) b.onclick = () => openTab(b.dataset.tab);
$('fab').onclick = () => openLog();

// ---------- auth ----------

$('auth-toggle').onclick = () => {
  registering = !registering;
  $('auth-title').textContent = registering ? 'Create your account' : 'Welcome back';
  $('auth-submit').textContent = registering ? 'Create account' : 'Sign in';
  $('auth-toggle').textContent = registering ? 'Have an account? Sign in' : 'New here? Create an account';
  $('auth-form').password.autocomplete = registering ? 'new-password' : 'current-password';
};

$('auth-form').onsubmit = async (e) => {
  e.preventDefault();
  $('auth-error').textContent = '';
  const f = e.target;
  try {
    await api(registering ? '/api/register' : '/api/login', {
      method: 'POST',
      body: { username: f.username.value.trim(), password: f.password.value },
    });
    f.reset();
    currentTab = 'home';
    await boot();
  } catch (err) {
    $('auth-error').textContent = err.message;
  }
};

$('logout').onclick = async () => {
  await api('/api/logout', { method: 'POST' }).catch(() => {});
  dash = null;
  clearInterval(clockTimer);
  android?.clearReminders?.();
  show('auth');
};

// ---------- profile ----------

function setUnits(units) {
  document.body.dataset.units = units;
  for (const el of document.querySelectorAll('.wunit')) el.textContent = units === 'imperial' ? 'lb' : 'kg';
}

function openProfile(editing) {
  editingProfile = editing;
  const f = $('profile-form');
  const p = dash.profile;
  const units = p.units || 'metric';
  f.units.value = units;
  setUnits(units);
  for (const r of f.querySelectorAll('input[name="sex"]')) r.checked = r.value === p.sex;
  f.age.value = p.age ?? '';
  f.activityLevel.value = p.activityLevel || 'sedentary';
  f.goalWeight.value = p.goalWeight ?? '';
  f.weeklyLoss.value = p.weeklyLoss ?? (units === 'imperial' ? 1 : 0.5);
  if (p.height != null) {
    if (units === 'imperial') {
      f.heightFt.value = Math.floor(p.height / 12);
      f.heightIn.value = Math.round((p.height % 12) * 10) / 10;
    } else {
      f.heightCm.value = p.height;
    }
  }
  $('first-weight-wrap').classList.toggle('hidden', !dash.needsFirstWeight);
  f.currentWeight.required = dash.needsFirstWeight;
  $('profile-back').classList.toggle('hidden', !editing);
  $('profile-eyebrow').textContent = editing ? 'Settings' : "Let's get started";
  $('profile-title').textContent = editing ? 'Edit profile' : 'About you';
  $('profile-save').textContent = editing ? 'Save changes' : 'Start tracking';
  $('profile-error').textContent = '';
  show('profile');
}

for (const radio of document.querySelectorAll('input[name="units"]')) {
  radio.onchange = () => {
    const f = $('profile-form');
    const toImperial = radio.value === 'imperial';
    // Convert anything already typed so switching units doesn't scramble it.
    const conv = (input, factor) => { if (input.value) input.value = Math.round(Number(input.value) * factor * 10) / 10; };
    const w = toImperial ? 2.20462 : 1 / 2.20462;
    conv(f.currentWeight, w); conv(f.goalWeight, w); conv(f.weeklyLoss, w);
    if (toImperial && f.heightCm.value) {
      const inches = Number(f.heightCm.value) / 2.54;
      f.heightFt.value = Math.floor(inches / 12);
      f.heightIn.value = Math.round((inches % 12) * 10) / 10;
    } else if (!toImperial && f.heightFt.value) {
      f.heightCm.value = Math.round((Number(f.heightFt.value) * 12 + Number(f.heightIn.value || 0)) * 2.54);
    }
    setUnits(radio.value);
  };
}

$('profile-back').onclick = () => { renderAll(); show('account'); };
$('edit-profile').onclick = () => openProfile(true);

$('profile-form').onsubmit = async (e) => {
  e.preventDefault();
  $('profile-error').textContent = '';
  const f = e.target;
  const units = f.units.value;
  const sex = f.querySelector('input[name="sex"]:checked')?.value;
  const height = units === 'imperial'
    ? Number(f.heightFt.value || 0) * 12 + Number(f.heightIn.value || 0)
    : Number(f.heightCm.value);
  try {
    await api('/api/profile', {
      method: 'PUT',
      body: {
        units, sex, age: f.age.value, height, activityLevel: f.activityLevel.value,
        goalWeight: f.goalWeight.value, weeklyLoss: f.weeklyLoss.value,
        tzOffsetMin: new Date().getTimezoneOffset(),
      },
    });
    if (dash.needsFirstWeight) {
      await api('/api/weigh-ins', { method: 'POST', body: { weight: f.currentWeight.value } });
    }
    dash = await api('/api/dashboard');
    currentTab = editingProfile ? 'account' : 'home';
    route();
    if (editingProfile) toast('Profile saved');
  } catch (err) {
    $('profile-error').textContent = err.message;
  }
};

// ---------- rendering ----------

function renderAll() {
  setUnits(dash.profile.units);
  renderHome();
  renderProgress();
  renderAccount();
  syncAndroid();
}

function ring(el, frac, r) {
  const circ = 2 * Math.PI * r;
  el.style.strokeDasharray = `${Math.max(0, Math.min(1, frac)) * circ} ${circ}`;
}

function renderHome() {
  const now = new Date();
  const hour = now.getHours();
  const part = hour < 12 ? 'Good morning' : hour < 18 ? 'Good afternoon' : 'Good evening';
  const name = dash.profile.username;
  $('greeting').textContent = `${part}, ${name[0].toUpperCase()}${name.slice(1)}`;
  $('avatar').textContent = name[0].toUpperCase();
  $('today-date').textContent = now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });

  const w = dash.weighIn;
  $('weighin-banner').classList.toggle('hidden', !w.due);
  $('weighin-text').textContent = w.message;

  const pts = dash.points;
  const over = pts.remaining < 0;
  $('points-remaining').textContent = Math.abs(pts.remaining);
  $('points-left-label').textContent = over ? 'points over' : 'points left';
  $('points-today').textContent = pts.today;
  $('points-budget').textContent = pts.budget;
  ring($('points-progress'), pts.today / Math.max(1, pts.budget), 50);
  document.querySelector('.points-ring').classList.toggle('over', over);

  // Rough daily reference amounts, only for scaling the bars.
  const t = dash.today;
  const kcal = dash.energy.targetKcal;
  const ref = { protein: (kcal * 0.25) / 4, carbs: (kcal * 0.45) / 4, fat: (kcal * 0.3) / 9 };
  for (const k of ['protein', 'carbs', 'fat']) {
    $(`m-${k}`).textContent = `${t[k]}g`;
    $(`bar-${k}`).style.width = `${Math.min(100, (t[k] / ref[k]) * 100)}%`;
  }

  const list = $('today-meals');
  list.innerHTML = '';
  for (const m of dash.todayMeals) list.appendChild(mealItem(m));
  $('today-empty').classList.toggle('hidden', dash.todayMeals.length > 0);
  $('today-kcal').textContent = dash.todayMeals.length
    ? `${dash.todayMeals.length} meal${dash.todayMeals.length === 1 ? '' : 's'} · ~${t.kcal} kcal`
    : '';
  $('android-promo').classList.toggle('hidden', Boolean(android) || !/android/i.test(navigator.userAgent));

  renderQuick();
  startClock();
}

// ---------- meal library (earlier meals to log again) ----------

let library = [];

async function loadLibrary() {
  library = await api('/api/meals/library').catch(() => library);
  return library;
}

function mealThumb(m, cls = '') {
  const wrap = document.createElement('div');
  wrap.className = `thumb ${cls}`;
  if (m.photoUrl) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    img.src = m.photoUrl;
    wrap.appendChild(img);
  } else {
    wrap.classList.add('text-thumb');
    wrap.style.setProperty('--h', String(hueFor(m.description)));
    wrap.innerHTML = '<svg><use href="#i-bowl"/></svg>';
  }
  return wrap;
}

function hueFor(text) {
  let h = 0;
  for (const c of text.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) % 360;
  return h;
}

function renderQuick() {
  const strip = $('quick-strip');
  strip.innerHTML = '';
  const top = library.slice(0, 10);
  $('quick-wrap').classList.toggle('hidden', top.length === 0);
  for (const m of top) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'quick-item';
    b.appendChild(mealThumb(m));
    const name = document.createElement('span');
    name.className = 'q-name';
    name.textContent = m.description;
    const pts = document.createElement('span');
    pts.className = 'q-pts';
    pts.textContent = `${m.points} pts`;
    b.append(name, pts);
    b.onclick = () => openRepeat(m);
    strip.appendChild(b);
  }
}

$('quick-more').onclick = () => openLog('again');
$('today-empty').onclick = () => openLog();
$('avatar').onclick = () => openTab('account');

function renderProgress() {
  const wt = dash.weight;
  const u = wt.unit;
  const sign = wt.change > 0 ? '+' : '';
  $('w-current').textContent = `${wt.current} ${u}`;
  $('w-change').textContent = `${sign}${wt.change} ${u}`;
  $('w-change').style.color = wt.change < 0 ? 'var(--brand)' : wt.change > 0 ? 'var(--danger)' : '';
  if (wt.goal != null) {
    const togo = Math.round((wt.current - wt.goal) * 10) / 10;
    $('w-togo').textContent = togo <= 0 ? 'Reached!' : `${togo} ${u}`;
    const total = wt.start - wt.goal;
    $('goal-bar').classList.toggle('hidden', total <= 0);
    $('goal-fill').style.width = `${total > 0 ? Math.max(2, Math.min(100, ((wt.start - wt.current) / total) * 100)) : 0}%`;
  } else {
    $('w-togo').textContent = 'No goal';
    $('goal-bar').classList.add('hidden');
  }
  drawChart(wt.history, wt.goal, u);
  $('weighin-next').textContent = dash.weighIn.due ? 'Your weekly weigh-in is due.' : dash.weighIn.message;

  const e = dash.energy;
  const pts = dash.points;
  $('calibration-note').textContent = pts.calibrationNote;
  $('numbers').innerHTML = '';
  for (const [k, v] of [
    ['Resting burn (BMR)', `${e.bmr} kcal`],
    ['Maintenance', `${e.maintenanceKcal} kcal`],
    ['Daily target', `${e.targetKcal} kcal`],
    ['Daily points', `${pts.budget} pts`],
    ['Points calibration', `${pts.calibration.toFixed(2)}×`],
    ['Usual gap between meals', `${dash.mealClock.typicalGapHours} h`],
  ]) {
    $('numbers').insertAdjacentHTML('beforeend', `<span class="k">${k}</span><span class="v">${v}</span>`);
  }
}

function renderAccount() {
  const p = dash.profile;
  $('account-user').textContent = `@${p.username}`;
  const u = p.units === 'imperial' ? 'lb' : 'kg';
  const height = p.units === 'imperial' ? `${Math.floor(p.height / 12)}′ ${Math.round(p.height % 12)}″` : `${p.height} cm`;
  const activity = { sedentary: 'Mostly sitting', light: 'Light', moderate: 'Moderate', active: 'Active', very_active: 'Very active' };
  const rows = [
    ['Sex', p.sex ? p.sex[0].toUpperCase() + p.sex.slice(1) : '-'],
    ['Age', p.age],
    ['Height', height],
    ['Activity', activity[p.activityLevel]],
    ['Goal weight', p.goalWeight != null ? `${p.goalWeight} ${u}` : 'Not set'],
    ['Target loss', `${p.weeklyLoss} ${u} / week`],
  ];
  $('profile-summary').innerHTML = '';
  for (const [k, v] of rows) {
    const a = document.createElement('span'); a.className = 'k'; a.textContent = k;
    const b = document.createElement('span'); b.className = 'v'; b.textContent = v;
    $('profile-summary').append(a, b);
  }
  $('apk-link').classList.toggle('hidden', Boolean(android));
}

function timeLabel(at) {
  return new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
}

function mealItem(m) {
  const li = document.createElement('li');
  li.appendChild(mealThumb(m));
  const meta = document.createElement('div');
  meta.className = 'meta';
  const name = document.createElement('strong');
  name.textContent = m.description;
  const sub = document.createElement('span');
  const portion = m.portion && m.portion !== 1 ? ` · ${m.portion === 0.5 ? 'half' : `${m.portion}x`}` : '';
  sub.textContent = `${timeLabel(m.at)} · ~${m.estKcal} kcal${portion}`;
  meta.append(name, sub);
  const pill = document.createElement('span');
  pill.className = 'pill';
  pill.textContent = `${m.points} pts`;
  li.append(meta, pill);
  li.onclick = () => showMeal(m);
  return li;
}

function portionLabel(p) {
  return { 0.5: 'half portion', 1.5: '1.5x portion', 2: 'double portion' }[p] || `${p}x portion`;
}

function afterMealChange() {
  renderAll();
  if (currentTab === 'meals') loadHistory();
  loadLibrary().then(renderQuick);
}

function showMeal(m, intro = '') {
  const body = $('meal-dialog-body');
  body.innerHTML = `
    <div class="dialog-media"></div>
    <div class="dialog-content">
      <p class="eyebrow intro"></p>
      <div class="big-points"><b></b><span class="muted">points</span></div>
      <h2 class="desc"></h2>
      <div class="macro-chips"></div>
      <ul class="items"></ul>
      <p class="note"></p>
      <div class="meal-actions">
        <button type="button" class="btn secondary act-again"><svg><use href="#i-repeat"/></svg>Log again</button>
        <label class="btn secondary act-time"><svg><use href="#i-clock"/></svg><span>Change time</span><input type="time" aria-label="Eaten at"></label>
        <button type="button" class="btn secondary danger act-delete" aria-label="Delete meal"><svg><use href="#i-trash"/></svg></button>
      </div>
      <p class="error dialog-error"></p>
    </div>`;
  body.querySelector('.dialog-media').appendChild(mealThumb(m, 'large'));
  body.querySelector('.intro').textContent = intro || new Date(m.at).toLocaleString([], { weekday: 'long', hour: 'numeric', minute: '2-digit' });
  body.querySelector('.big-points b').textContent = m.points;
  body.querySelector('.desc').textContent = m.description;
  const chips = body.querySelector('.macro-chips');
  for (const t of [`~${m.estKcal} kcal`, `${Math.round(m.protein ?? 0)}g protein`, `${Math.round(m.carbs ?? 0)}g carbs`, `${Math.round(m.fat ?? 0)}g fat`]) {
    const s = document.createElement('span'); s.textContent = t; chips.appendChild(s);
  }
  if (m.portion && m.portion !== 1) {
    const s = document.createElement('span'); s.textContent = portionLabel(m.portion); chips.appendChild(s);
  }
  const ul = body.querySelector('.items');
  for (const it of m.items) {
    const li = document.createElement('li');
    const a = document.createElement('span'); a.textContent = `${it.name} · ${it.portion}`;
    const b = document.createElement('span'); b.textContent = `~${Math.round(it.kcal)} kcal`;
    li.append(a, b);
    ul.appendChild(li);
  }
  const how = m.source === 'text' ? ' Estimated from the description only.' : '';
  body.querySelector('.note').textContent = `${m.notes ?? ''}${how} Confidence: ${m.confidence ?? 'unknown'}.`;
  const err = body.querySelector('.dialog-error');

  body.querySelector('.act-again').onclick = () => { $('meal-dialog').close(); openRepeat(m); };

  const timeInput = body.querySelector('.act-time input');
  timeInput.value = hhmm(new Date(m.at));
  // Older meals can't be moved (the server only accepts the last day and a half).
  body.querySelector('.act-time').classList.toggle('hidden', Date.now() - m.at > 30 * 3600000);
  timeInput.onchange = async () => {
    err.textContent = '';
    try {
      dash = await api(`/api/meals/${m.id}`, { method: 'PATCH', body: { at: timeToTs(timeInput.value, m.at) } });
      $('meal-dialog').close();
      afterMealChange();
      toast('Time updated');
    } catch (ex) {
      err.textContent = ex.message;
    }
  };

  body.querySelector('.act-delete').onclick = async () => {
    if (!confirm('Delete this meal?')) return;
    try {
      dash = await api(`/api/meals/${m.id}`, { method: 'DELETE' });
      $('meal-dialog').close();
      afterMealChange();
      toast('Meal deleted');
    } catch (ex) {
      err.textContent = ex.message;
    }
  };
  $('meal-dialog').showModal();
}

function hhmm(d) {
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// Turn a time-of-day into a timestamp on the same day as `ref`, or the most
// recent past occurrence when no reference is given.
function timeToTs(value, ref) {
  const [h, m] = value.split(':').map(Number);
  const d = ref ? new Date(ref) : new Date();
  d.setHours(h, m, 0, 0);
  if (!ref && d.getTime() > Date.now() + 5 * 60000) d.setDate(d.getDate() - 1);
  return d.getTime();
}

function startClock() {
  clearInterval(clockTimer);
  const c = dash.mealClock;
  const target = c.nextMealAt;
  const start = c.lastMealAt ?? target - c.typicalGapHours * 3600000;
  const sameDay = new Date(target).toDateString() === new Date().toDateString();
  $('clock-time').textContent = (sameDay ? 'at ' : '') +
    new Date(target).toLocaleString([], sameDay ? { hour: 'numeric', minute: '2-digit' } : { weekday: 'short', hour: 'numeric', minute: '2-digit' });
  $('clock-reason').textContent = c.reason;
  const box = $('clock-box');
  const tick = () => {
    const ms = target - Date.now();
    const el = $('clock-countdown');
    if (ms <= 0) {
      el.textContent = 'Time to eat';
      box.classList.add('due');
      $('clock-progress').style.width = '100%';
      return;
    }
    box.classList.remove('due');
    const s = Math.floor(ms / 1000);
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    el.textContent = h ? `${h}h ${String(m).padStart(2, '0')}m` : `${m}:${String(s % 60).padStart(2, '0')}`;
    const frac = (Date.now() - start) / Math.max(1, target - start);
    $('clock-progress').style.width = `${Math.max(0, Math.min(1, frac)) * 100}%`;
  };
  tick();
  clockTimer = setInterval(tick, 1000);
}

function drawChart(history, goal, unit) {
  const svg = $('weight-chart');
  svg.setAttribute('viewBox', history.length < 2 ? '0 0 320 44' : '0 0 320 150');
  if (history.length < 2) {
    svg.innerHTML = '<text x="160" y="26" text-anchor="middle" class="empty-text">Your trend line appears after your second weigh-in</text>';
    return;
  }
  const W = 320, H = 150, L = 34, R = 10, T = 10, B = 22;
  const xs = history.map((h) => h.at);
  const ys = history.map((h) => h.weight).concat(goal != null ? [goal] : []);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)];
  const pad = Math.max(1, (Math.max(...ys) - Math.min(...ys)) * 0.15);
  const [y0, y1] = [Math.min(...ys) - pad, Math.max(...ys) + pad];
  const px = (x) => L + ((x - x0) / Math.max(1, x1 - x0)) * (W - L - R);
  const py = (y) => T + (1 - (y - y0) / (y1 - y0)) * (H - T - B);
  let html = '<defs><linearGradient id="chartFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="var(--brand)" stop-opacity=".28"/><stop offset="1" stop-color="var(--brand)" stop-opacity="0"/></linearGradient></defs>';
  for (let i = 0; i <= 3; i++) {
    const v = y0 + ((y1 - y0) * i) / 3;
    html += `<line class="grid" x1="${L}" x2="${W - R}" y1="${py(v)}" y2="${py(v)}"/><text x="${L - 6}" y="${py(v) + 3}" text-anchor="end">${Math.round(v)}</text>`;
  }
  if (goal != null) html += `<line class="goal" x1="${L}" x2="${W - R}" y1="${py(goal)}" y2="${py(goal)}"/><text x="${W - R}" y="${py(goal) - 5}" text-anchor="end">goal</text>`;
  const pts = history.map((h) => `${px(h.at)},${py(h.weight)}`);
  html += `<path class="area" d="M${px(x0)},${H - B} L${pts.join(' L')} L${px(x1)},${H - B} Z"/>`;
  html += `<polyline class="line" points="${pts.join(' ')}"/>`;
  for (const h of history) html += `<circle class="dot" cx="${px(h.at)}" cy="${py(h.weight)}" r="3.5"/>`;
  const fmt = (t) => new Date(t).toLocaleDateString([], { month: 'short', day: 'numeric' });
  html += `<text x="${L}" y="${H - 6}">${fmt(x0)}</text><text x="${W - R}" y="${H - 6}" text-anchor="end">${fmt(x1)}</text>`;
  svg.innerHTML = html;
  svg.setAttribute('aria-label', `Weight chart in ${unit}`);
}

let mealHistory = null;
let selectedDay = null;

async function loadHistory() {
  try {
    mealHistory = await api('/api/history?days=14');
  } catch (err) {
    toast(err.message);
    return;
  }
  if (!mealHistory.days.some((d) => d.day === selectedDay)) selectedDay = mealHistory.today;
  renderHistory();
}

function dayDate(key) {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(y, m - 1, d);
}

function renderHistory() {
  const h = mealHistory;
  const sum = h.summary;
  $('s-avg').textContent = sum.daysLogged ? `${sum.avgPoints} pts` : '-';
  $('s-under').textContent = sum.daysLogged ? `${sum.daysUnderBudget} / ${sum.daysLogged}` : '-';
  $('s-logged').textContent = `${sum.daysLogged} / ${h.days.length}`;

  const strip = $('day-strip');
  strip.innerHTML = '';
  const maxPts = Math.max(h.budget || 1, ...h.days.map((d) => d.points));
  // Oldest on the left so it reads like a timeline.
  for (const d of [...h.days].reverse()) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'day-col';
    if (d.day === selectedDay) b.classList.add('sel');
    if (h.budget && d.points > h.budget) b.classList.add('over');
    if (!d.meals.length) b.classList.add('none');
    const date = dayDate(d.day);
    b.innerHTML = '<div class="col"><i></i></div><span class="dow"></span><span class="dnum"></span>';
    b.querySelector('i').style.height = `${Math.max(d.meals.length ? 6 : 0, (d.points / maxPts) * 100)}%`;
    b.querySelector('.dow').textContent = date.toLocaleDateString([], { weekday: 'narrow' });
    b.querySelector('.dnum').textContent = date.getDate();
    b.setAttribute('aria-label', `${date.toDateString()}: ${d.points} points`);
    b.onclick = () => { selectedDay = d.day; renderHistory(); };
    strip.appendChild(b);
  }
  requestAnimationFrame(() => { strip.scrollLeft = strip.scrollWidth; });

  const day = h.days.find((d) => d.day === selectedDay) || h.days[0];
  const date = dayDate(day.day);
  $('day-label').textContent = day.day === h.today ? 'Today'
    : date.toLocaleDateString([], { weekday: 'long', month: 'short', day: 'numeric' });
  $('day-points').textContent = h.budget ? `${day.points} of ${h.budget} points` : `${day.points} points`;
  $('day-kcal').textContent = day.meals.length ? `~${day.kcal} kcal` : '';
  const frac = h.budget ? day.points / h.budget : 0;
  $('day-bar').style.width = `${Math.min(100, frac * 100)}%`;
  $('day-bar').classList.toggle('over', frac > 1);
  $('day-macros').textContent = day.meals.length
    ? `${day.protein}g protein · ${day.carbs}g carbs · ${day.fat}g fat`
    : '';
  const ul = $('day-meals');
  ul.innerHTML = '';
  // Oldest first within a day reads naturally as breakfast to dinner.
  for (const m of [...day.meals].reverse()) ul.appendChild(mealItem(m));
  $('day-empty').classList.toggle('hidden', day.meals.length > 0);
}

for (const form of document.querySelectorAll('.weighin-form')) {
  form.onsubmit = async (e) => {
    e.preventDefault();
    const err = form.parentElement.querySelector('.weighin-error');
    err.textContent = '';
    try {
      dash = await api('/api/weigh-ins', { method: 'POST', body: { weight: form.weight.value } });
      form.reset();
      renderAll();
      toast('Weight saved. See you next week!');
    } catch (ex) {
      err.textContent = ex.message;
    }
  };
}

// Hand the next meal time and weigh-in date to the Android app for notifications.
function syncAndroid() {
  if (!android?.scheduleReminders) return;
  android.scheduleReminders(JSON.stringify({
    mealAt: dash.mealClock.nextMealAt,
    weighInAt: dash.weighIn.dueAt,
    pointsLeft: dash.points.remaining,
  }));
}

// ---------- logging a meal ----------

let photoDataUrl = null;
let logMode = 'photo';

function setMode(mode) {
  logMode = mode;
  for (const b of document.querySelectorAll('.modes button')) b.classList.toggle('active', b.dataset.mode === mode);
  $('mode-again').classList.toggle('hidden', mode !== 'again');
  $('meal-form').classList.toggle('hidden', mode === 'again');
  $('photo-drop').classList.toggle('hidden', mode !== 'photo');
  $('text-hint').classList.toggle('hidden', mode !== 'text');
  $('chips').classList.toggle('hidden', mode === 'text');
  $('desc-label').textContent = mode === 'text' ? 'Describe your meal' : 'What is it?';
  $('desc-input').rows = mode === 'text' ? 4 : 2;
  $('desc-input').placeholder = mode === 'text'
    ? 'e.g. chicken breast, a cup of rice and some broccoli'
    : 'e.g. bacon and eggs with toast';
  $('meal-submit').textContent = mode === 'text' ? 'Estimate from description' : 'Estimate points';
  $('meal-error').textContent = '';
  if (mode === 'again') renderLibrary();
}

for (const b of document.querySelectorAll('.modes button')) b.onclick = () => setMode(b.dataset.mode);

async function openLog(mode) {
  $('meal-form').reset();
  photoDataUrl = null;
  $('photo-preview').classList.add('hidden');
  $('photo-hint').classList.remove('hidden');
  $('when-input').value = hhmm(new Date());
  $('when-input').dataset.initial = $('when-input').value;
  $('lib-search').value = '';
  setMode(mode || (library.length ? 'again' : 'photo'));
  show('log');
  await loadLibrary();
  if (!mode && library.length && logMode === 'photo' && !photoDataUrl) setMode('again');
  else if (logMode === 'again') renderLibrary();
  renderChips();
}

function renderChips() {
  const chips = $('chips');
  chips.innerHTML = '';
  for (const m of library.slice(0, 6)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = m.description;
    b.onclick = () => { $('desc-input').value = m.description; };
    chips.appendChild(b);
  }
}

function renderLibrary() {
  const q = $('lib-search').value.trim().toLowerCase();
  const grid = $('lib-grid');
  grid.innerHTML = '';
  const list = library.filter((m) => !q || m.description.toLowerCase().includes(q));
  for (const m of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lib-item';
    b.appendChild(mealThumb(m));
    const info = document.createElement('div');
    info.className = 'lib-info';
    const name = document.createElement('strong');
    name.textContent = m.description;
    const sub = document.createElement('span');
    sub.textContent = `${m.points} pts${m.timesLogged > 1 ? ` · ${m.timesLogged}x` : ''}`;
    info.append(name, sub);
    b.appendChild(info);
    b.onclick = () => openRepeat(m);
    grid.appendChild(b);
  }
  $('lib-empty').classList.toggle('hidden', list.length > 0);
  $('lib-empty').querySelector('span').textContent = library.length
    ? `No saved meal matches "${$('lib-search').value.trim()}". Try Photo or Describe instead.`
    : 'Meals you log will show up here so you can log them again in one tap.';
}

$('lib-search').oninput = renderLibrary;

$('meal-cancel').onclick = () => { renderAll(); show(currentTab); };

$('photo-input').onchange = async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    photoDataUrl = await shrinkImage(file, 1280);
  } catch {
    $('meal-error').textContent = "Couldn't read that photo. Try taking it again.";
    return;
  }
  $('photo-preview').src = photoDataUrl;
  $('photo-preview').classList.remove('hidden');
  $('photo-hint').classList.add('hidden');
  $('meal-error').textContent = '';
};

// Resize before upload so phone photos (often 5+ MB) send quickly.
function shrinkImage(file, maxSide) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxSide / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(img.src);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = reject;
    img.src = URL.createObjectURL(file);
  });
}

// Only send a time when the user moved it away from "now".
function whenValue(input) {
  const v = input.value;
  if (!v || v === hhmm(new Date()) || v === input.dataset.initial) return undefined;
  return timeToTs(v);
}

function mealLogged(intro) {
  currentTab = 'home';
  renderAll();
  show('home');
  const latest = dash.todayMeals.find((m) => m.id === dash.loggedMealId);
  if (latest) showMeal(latest, intro);
  else toast('Meal logged');
  loadLibrary().then(renderQuick);
}

$('meal-form').onsubmit = async (e) => {
  e.preventDefault();
  $('meal-error').textContent = '';
  const description = $('desc-input').value.trim();
  if (logMode === 'photo' && !photoDataUrl) {
    $('meal-error').textContent = 'Take a photo of your meal, or switch to Describe to log it without one.';
    return;
  }
  $('meal-submit').disabled = true;
  $('loading-text').textContent = logMode === 'photo' ? 'Claude is looking at your meal...' : 'Claude is estimating your meal...';
  $('loading').classList.remove('hidden');
  try {
    dash = await api('/api/meals', {
      method: 'POST',
      body: { photo: logMode === 'photo' ? photoDataUrl : undefined, description, at: whenValue($('when-input')) },
    });
    mealLogged(`Logged · ${dash.points.remaining} points left today`);
  } catch (err) {
    $('meal-error').textContent = err.offline
      ? "Couldn't reach Trim, so the meal wasn't sent. Your photo and description are still here: check your connection and tap the button again."
      : err.message;
  } finally {
    $('meal-submit').disabled = false;
    $('loading').classList.add('hidden');
  }
};

// ---------- log again ----------

let repeatMeal = null;

function openRepeat(m) {
  repeatMeal = m;
  const f = $('repeat-form');
  f.reset();
  $('repeat-media').innerHTML = '';
  $('repeat-media').appendChild(mealThumb(m, 'large'));
  $('repeat-name').textContent = m.description;
  const last = m.lastAt ?? m.at;
  $('repeat-sub').textContent = `~${m.estKcal} kcal per portion` +
    (last ? ` · last had ${new Date(last).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })}` : '');
  f.when.value = hhmm(new Date());
  f.when.dataset.initial = f.when.value;
  $('repeat-error').textContent = '';
  updateRepeatPoints();
  $('repeat-dialog').showModal();
}

function repeatPortion() {
  return Number($('repeat-form').querySelector('input[name="portion"]:checked')?.value || 1);
}

function updateRepeatPoints() {
  if (!repeatMeal) return;
  // Preview only; the server works out the real points.
  const base = repeatMeal.points / (repeatMeal.portion || 1);
  $('repeat-points').textContent = `· ${Math.round(base * repeatPortion())} pts`;
}

for (const r of document.querySelectorAll('#portion-seg input')) r.onchange = updateRepeatPoints;

$('repeat-form').onsubmit = async (e) => {
  if (e.submitter?.value !== 'log') return; // Cancel closes the dialog normally.
  e.preventDefault();
  $('repeat-error').textContent = '';
  $('repeat-submit').disabled = true;
  try {
    dash = await api(`/api/meals/${repeatMeal.id}/repeat`, {
      method: 'POST',
      body: { portion: repeatPortion(), at: whenValue($('repeat-form').when) },
    });
    $('repeat-dialog').close();
    mealLogged(`Logged again · ${dash.points.remaining} points left today`);
  } catch (err) {
    $('repeat-error').textContent = err.message;
  } finally {
    $('repeat-submit').disabled = false;
  }
};

// Refresh when the app comes back to the foreground (e.g. after a weekly gap).
document.addEventListener('visibilitychange', () => {
  const onTab = ['home', 'meals', 'progress', 'account'].some((v) => !$(`view-${v}`).classList.contains('hidden'));
  if (document.visibilityState === 'visible' && dash && onTab) boot();
});

boot();
