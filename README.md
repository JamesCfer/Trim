# Trim (weight loss tracker)

A mobile-friendly web app with an Android app that turns meal photos into points, learns what those points are really worth from your weekly weigh-ins, and counts down to your next meal. All data and calculations live on the server (Node + SQLite); the browser only displays results.

## Run it

Needs Node 22.13 or newer.

```bash
npm install
cp .env.example .env     # then put your Anthropic API key in .env
npm start                # real Claude estimates
npm run dev              # fake estimates, no key needed
npm test
```

Open http://localhost:3000. To use the phone camera, open it from your phone: either deploy it (any Node host works; set `SECURE_COOKIES=1` behind HTTPS) or use a tunnel such as `cloudflared tunnel --url http://localhost:3000`. Phone browsers only allow the camera on HTTPS pages.

Data is stored in `data/app.db` and meal photos in `data/uploads/` (override with `DB_FILE` and `UPLOAD_DIR`).

## How it works

**Profile.** Sex, age, height, activity level, goal weight and target weekly loss. With your latest weight, these give your resting burn (Mifflin-St Jeor BMR), your maintenance calories (BMR x activity factor) and a daily target (maintenance minus the deficit for your weekly loss, never below 1200 kcal for women or 1500 for men).

**Weekly weigh-ins.** Your starting weight is required before logging meals. Seven days after each weigh-in, a banner asks for a new one.

**Meals.** Three ways to log, from the + button:
- *Eat again*: pick a meal you've had before (searchable, most used first). It reuses that meal's photo and estimate with a portion size (half, same, 1.5x, double), so there's no new photo and no AI call.
- *Photo*: a photo plus a short description ("bacon and eggs"). The server sends both to Claude (`claude-opus-5-5`, vision, structured output), which returns items, portions, calories and macros. Non-food photos are rejected.
- *Describe*: a text description only, estimated by Claude from the words (amounts help).

Every log can be set to an earlier time (up to 36 hours back), and a logged meal's time can be changed afterwards. The Meals tab shows the last two weeks day by day against the daily point budget.

**Points.** 1 point = 50 calibrated calories. Your daily budget is your target divided by 50.

**Calibration (the learning part).** Photo calorie estimates will be off, so each weekly weigh-in is used to correct them. Between two weigh-ins the app knows your real weight change and the sum of estimated calories you logged. Energy balance (7700 kcal per kg) gives the factor that would explain the change:

```
observed = (maintenance x logged_days + weight_change_kg x 7700 x logged_days / days) / logged_kcal
```

The factor moves 35% of the way toward each week's observation (weekly weight is noisy), is clamped to 0.6 to 1.6, and skips weeks with fewer than 70% of days logged. Every meal's points use the current factor, so if you lose less than the estimates predict, meals become worth more points.

**Meal clock.** From the last 4 days of meals: the median gap between meals on the same day (overnight gaps ignored), your usual first and last meal times, and the size of your last meal relative to your average (a big meal pushes the next one later, a small one earlier). If the next meal would fall after your usual last meal, or today's points are used up, the clock counts down to tomorrow's usual first meal. Defaults (4 hour gap, 8:00 to 19:30) apply until there's enough history.

## Android app

`android/` is a native Kotlin app that wraps the web app (`https://trim.vtt-online.com` by default; override with `-PtrimBaseUrl=...`). It adds the phone camera for meal photos, notifications when the meal clock runs out and when the weekly weigh-in is due (rescheduled after reboots), pull to refresh, and an offline screen. All data still lives on the server.

`build-apk.sh` builds a signed release APK in a throwaway Android SDK Docker container and puts it in `downloads/trim.apk`, which the server serves at `/download/trim.apk`. The first run creates the signing key in `android-signing/`; keep that folder, because updates must be signed with the same key.

## Deploying (main server)

The server runs in Docker (`docker compose up -d --build` in the app folder) on the proxy manager's network, and the proxy serves it over HTTPS with the `*.vtt-online.com` wildcard certificate. Put `ANTHROPIC_API_KEY` in `.env` next to `docker-compose.yml`. The database and photos live in `data/`.

## Layout

- `src/algorithm.js`: energy model, points, calibration, meal clock (pure functions)
- `src/server.js`: Express API, auth (scrypt passwords, cookie sessions), photo storage
- `src/ai.js`: the Claude call; `MOCK_AI=1` swaps in a deterministic fake
- `src/db.js`: SQLite schema (Node's built-in `node:sqlite`)
- `public/`: the mobile web UI
- `android/`: the Android app
- `test/`: algorithm unit tests and an end-to-end API test
