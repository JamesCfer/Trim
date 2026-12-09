import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

export function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id              INTEGER PRIMARY KEY,
      username        TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash   TEXT NOT NULL,
      sex             TEXT,
      birth_year      INTEGER,
      height_cm       REAL,
      activity_level  TEXT DEFAULT 'sedentary',
      goal_weight_kg  REAL,
      weekly_loss_kg  REAL DEFAULT 0.5,
      units           TEXT DEFAULT 'metric',
      tz_offset_min   INTEGER DEFAULT 0,
      calibration     REAL DEFAULT 1.0,
      created_at      INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      token       TEXT PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at  INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS weigh_ins (
      id          INTEGER PRIMARY KEY,
      user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      weight_kg   REAL NOT NULL,
      at          INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS weigh_ins_user_at ON weigh_ins(user_id, at);

    CREATE TABLE IF NOT EXISTS meals (
      id            INTEGER PRIMARY KEY,
      user_id       INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      description   TEXT NOT NULL,
      photo_file    TEXT NOT NULL,
      est_kcal      REAL NOT NULL,
      protein_g     REAL,
      carbs_g       REAL,
      fat_g         REAL,
      items_json    TEXT,
      ai_notes      TEXT,
      confidence    TEXT,
      at            INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS meals_user_at ON meals(user_id, at);
  `);
  // Later additions. photo_file is '' for meals logged from a description only.
  const mealCols = db.prepare('PRAGMA table_info(meals)').all().map((c) => c.name);
  if (!mealCols.includes('source')) db.exec("ALTER TABLE meals ADD COLUMN source TEXT NOT NULL DEFAULT 'photo'");
  if (!mealCols.includes('repeat_of')) db.exec('ALTER TABLE meals ADD COLUMN repeat_of INTEGER');
  if (!mealCols.includes('portion')) db.exec('ALTER TABLE meals ADD COLUMN portion REAL NOT NULL DEFAULT 1');
  return db;
}
