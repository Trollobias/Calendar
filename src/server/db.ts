import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { buildDedupKey } from '../shared/dedup.ts';
import {
  DEFAULT_CATEGORY_COLORS,
  getCategoryForColor,
  getColorForCategory,
  normalizeCategoryKey,
  type AppSettings,
  type CalendarCollection,
  type CalendarEvent,
  type CalendarKind,
  type EventSource,
  type EventSourceWebsite,
  type EventTier,
  type ScrapedCandidate,
  type SwipeRecord,
} from '../shared/types.ts';
import { createInitialModelState, type ModelStateRecord } from './model/preferenceModel.ts';

export type SqliteDb = DatabaseSync;

export function openDatabase(dbPath?: string): SqliteDb {
  const resolved = dbPath ?? process.env.SQLITE_DB_PATH ?? './data/calendar-sorter.db';
  if (resolved !== ':memory:') {
    const dir = path.dirname(path.resolve(resolved));
    fs.mkdirSync(dir, { recursive: true });
  }
  const db = new DatabaseSync(resolved);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  return db;
}

export function initSchema(db: SqliteDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      calendar_id TEXT NOT NULL DEFAULT 'default-personal',
      external_uid TEXT,
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      start_at TEXT NOT NULL,
      end_at TEXT,
      all_day INTEGER NOT NULL DEFAULT 0,
      venue TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'manual',
      category TEXT NOT NULL DEFAULT 'general',
      tags_json TEXT NOT NULL DEFAULT '[]',
      price_eur REAL,
      tier TEXT NOT NULL CHECK(tier IN ('deadline', 'important', 'possibility')) DEFAULT 'possibility',
      color_hex TEXT NOT NULL,
      dedup_key TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_events_start ON events(start_at);
    CREATE INDEX IF NOT EXISTS idx_events_updated ON events(updated_at);
    CREATE INDEX IF NOT EXISTS idx_events_dedup ON events(dedup_key);

    CREATE TABLE IF NOT EXISTS scraped_candidates (
      id TEXT PRIMARY KEY,
      dedup_key TEXT NOT NULL UNIQUE,
      source TEXT NOT NULL,
      external_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      start_at TEXT NOT NULL,
      end_at TEXT,
      venue TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      url TEXT NOT NULL DEFAULT '',
      image_url TEXT NOT NULL DEFAULT '',
      category TEXT NOT NULL DEFAULT 'general',
      tags_json TEXT NOT NULL DEFAULT '[]',
      price_eur REAL,
      status TEXT NOT NULL CHECK(status IN ('unseen', 'liked', 'dismissed')) DEFAULT 'unseen',
      detail_fetched INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_candidates_status ON scraped_candidates(status);
    CREATE INDEX IF NOT EXISTS idx_candidates_updated ON scraped_candidates(updated_at);

    CREATE TABLE IF NOT EXISTS swipes (
      id TEXT PRIMARY KEY,
      candidate_id TEXT NOT NULL,
      event_id TEXT,
      direction TEXT NOT NULL CHECK(direction IN ('right', 'left')),
      label INTEGER NOT NULL CHECK(label IN (0, 1)),
      predicted_score REAL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_swipes_updated ON swipes(updated_at);

    CREATE TABLE IF NOT EXISTS model_state (
      id TEXT PRIMARY KEY,
      weights_json TEXT NOT NULL,
      bias REAL NOT NULL DEFAULT 0,
      grad_sq_json TEXT NOT NULL,
      grad_sq_bias REAL NOT NULL DEFAULT 1,
      feature_dim INTEGER NOT NULL,
      l2_lambda REAL NOT NULL DEFAULT 0.015,
      learning_rate REAL NOT NULL DEFAULT 0.25,
      training_samples INTEGER NOT NULL DEFAULT 0,
      positive_samples INTEGER NOT NULL DEFAULT 0,
      negative_samples INTEGER NOT NULL DEFAULT 0,
      last_loss REAL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_state (
      peer_id TEXT PRIMARY KEY,
      last_sync_at TEXT,
      last_status TEXT NOT NULL DEFAULT 'idle',
      last_pulled_count INTEGER NOT NULL DEFAULT 0,
      last_pushed_count INTEGER NOT NULL DEFAULT 0,
      last_error TEXT
    );

    CREATE TABLE IF NOT EXISTS briefing_logs (
      date_key TEXT PRIMARY KEY,
      delivered_at TEXT NOT NULL,
      channel TEXT NOT NULL,
      status TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS source_websites (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      adapter TEXT NOT NULL CHECK(adapter IN ('wasgehtapp', 'rausgegangen', 'generic')),
      url TEXT NOT NULL DEFAULT '',
      town TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      last_scraped_at TEXT,
      last_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_websites_updated ON source_websites(updated_at);

    CREATE TABLE IF NOT EXISTS calendars (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('local', 'radicale')) DEFAULT 'local',
      color_hex TEXT NOT NULL DEFAULT '#2ECC71',
      visible INTEGER NOT NULL DEFAULT 1,
      radicale_url TEXT NOT NULL DEFAULT '',
      radicale_username TEXT NOT NULL DEFAULT '',
      radicale_password TEXT NOT NULL DEFAULT '',
      last_synced_at TEXT,
      last_sync_status TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_calendars_updated ON calendars(updated_at);
  `);

  const evCols = db.prepare('PRAGMA table_info(events)').all() as Array<{ name: string }>;
  if (!evCols.some((c) => c.name === 'calendar_id')) {
    db.exec("ALTER TABLE events ADD COLUMN calendar_id TEXT NOT NULL DEFAULT 'default-personal';");
  }
  if (!evCols.some((c) => c.name === 'external_uid')) {
    db.exec('ALTER TABLE events ADD COLUMN external_uid TEXT;');
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_calendar ON events(calendar_id);');
  db.exec('CREATE INDEX IF NOT EXISTS idx_events_ext_uid ON events(external_uid);');

  const candCols = db.prepare('PRAGMA table_info(scraped_candidates)').all() as Array<{ name: string }>;
  if (!candCols.some((c) => c.name === 'detail_fetched')) {
    db.exec('ALTER TABLE scraped_candidates ADD COLUMN detail_fetched INTEGER NOT NULL DEFAULT 0;');
  }

  ensureDefaultSettings(db);
  ensureModelState(db);
  ensureDefaultWebsites(db);
  ensureDefaultCalendars(db);
  purgeLegacyFakeCandidates(db);
}

function ensureDefaultCalendars(db: SqliteDb): void {
  const countRow = db.prepare('SELECT COUNT(*) as c FROM calendars').get() as { c: number };
  if (countRow.c > 0) return;

  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO calendars (
      id, name, kind, color_hex, visible, radicale_url, radicale_username, radicale_password,
      last_synced_at, last_sync_status, created_at, updated_at, deleted_at
    ) VALUES (?, ?, 'local', ?, 1, '', '', '', NULL, NULL, ?, ?, NULL)
  `).run('default-personal', 'Personal', '#2ECC71', now, now);
}

const LEGACY_FAKE_EXTERNAL_IDS = [
  'wga-indie-kantine',
  'wga-kunstquartier',
  'wga-flohmarkt-sunday',
  'wga-rust-coding',
  'wga-kino-35mm',
  'rg-secret-session',
  'rg-club-nacht',
  'rg-poetry-theater',
  'rg-ceramic-studio',
  'rg-gallery-sunday',
];

function purgeLegacyFakeCandidates(db: SqliteDb): void {
  const placeholders = LEGACY_FAKE_EXTERNAL_IDS.map(() => '?').join(', ');
  db.prepare(
    `DELETE FROM scraped_candidates WHERE status = 'unseen' AND external_id IN (${placeholders})`
  ).run(...LEGACY_FAKE_EXTERNAL_IDS);
}

function ensureDefaultWebsites(db: SqliteDb): void {
  const countRow = db.prepare('SELECT COUNT(*) as c FROM source_websites').get() as { c: number };
  if (countRow.c > 0) return;

  const now = new Date().toISOString();
  const stmt = db.prepare(`
    INSERT INTO source_websites (
      id, name, adapter, url, town, enabled, last_scraped_at, last_status,
      created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, 1, NULL, NULL, ?, ?, NULL)
  `);
  stmt.run('default-wasgehtapp', 'wasgehtapp', 'wasgehtapp', '', '', now, now);
  stmt.run('default-rausgegangen', 'rausgegangen', 'rausgegangen', '', '', now, now);
}

function sanitizeCategoryColors(raw: unknown): Record<string, string> {
  const result: Record<string, string> = { ...DEFAULT_CATEGORY_COLORS };
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const key = normalizeCategoryKey(k);
      if (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim())) {
        result[key] = v.trim().toUpperCase();
      }
    }
  }
  return result;
}

function ensureDefaultSettings(db: SqliteDb): void {
  const now = new Date().toISOString();
  const defaults: AppSettings = {
    home_wifi_ssid: process.env.HOME_WIFI_SSID ?? 'HomeLAN-5G',
    sync_target_url: process.env.HOME_SYNC_TARGET_URL ?? '',
    auto_sync_on_home_wifi: true,
    briefing_time: '07:30',
    briefing_timezone: 'Europe/Berlin',
    scrape_city: 'Berlin',
    telegram_enabled: false,
    telegram_chat_id: process.env.TELEGRAM_CHAT_ID ?? '',
    peer_id: `device-${randomUUID().slice(0, 8)}`,
    category_colors: DEFAULT_CATEGORY_COLORS,
  };

  const stmt = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)'
  );
  for (const [key, val] of Object.entries(defaults)) {
    stmt.run(key, JSON.stringify(val), now);
  }
}

function ensureModelState(db: SqliteDb): void {
  const existing = db.prepare('SELECT id FROM model_state WHERE id = ?').get('option_c_v1');
  if (!existing) {
    const initial = createInitialModelState();
    saveModelState(db, initial);
  }
}

export function getSettings(db: SqliteDb): AppSettings {
  const rows = db.prepare('SELECT key, value_json FROM settings').all() as Array<{
    key: string;
    value_json: string;
  }>;
  const map: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      map[row.key] = JSON.parse(row.value_json);
    } catch {
      map[row.key] = row.value_json;
    }
  }
  return {
    home_wifi_ssid: String(map.home_wifi_ssid ?? 'HomeLAN-5G'),
    sync_target_url: String(map.sync_target_url ?? ''),
    auto_sync_on_home_wifi: Boolean(map.auto_sync_on_home_wifi ?? true),
    briefing_time: String(map.briefing_time ?? '07:30'),
    briefing_timezone: String(map.briefing_timezone ?? 'Europe/Berlin'),
    scrape_city: String(map.scrape_city ?? 'Berlin'),
    telegram_enabled: Boolean(map.telegram_enabled ?? false),
    telegram_chat_id: String(map.telegram_chat_id ?? ''),
    peer_id: String(map.peer_id ?? 'local-device'),
    category_colors: sanitizeCategoryColors(map.category_colors),
  };
}

export function updateSettings(db: SqliteDb, patch: Partial<AppSettings>): AppSettings {
  const now = new Date().toISOString();
  const stmt = db.prepare(
    `INSERT INTO settings (key, value_json, updated_at)
     VALUES (?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
  );
  const allowed: Array<keyof AppSettings> = [
    'home_wifi_ssid',
    'sync_target_url',
    'auto_sync_on_home_wifi',
    'briefing_time',
    'briefing_timezone',
    'scrape_city',
    'telegram_enabled',
    'telegram_chat_id',
    'category_colors',
  ];
  for (const key of allowed) {
    if (patch[key] !== undefined) {
      const value =
        key === 'category_colors' ? sanitizeCategoryColors(patch.category_colors) : patch[key];
      stmt.run(key, JSON.stringify(value), now);
    }
  }
  return getSettings(db);
}

export function applyCategoryColorsToEvents(
  db: SqliteDb,
  categoryColors: Record<string, string>
): number {
  const now = new Date().toISOString();
  const activeEvents = listEvents(db, false);
  const updateStmt = db.prepare('UPDATE events SET color_hex = ?, updated_at = ? WHERE id = ?');
  let updatedCount = 0;

  db.exec('BEGIN');
  try {
    for (const ev of activeEvents) {
      const expectedColor = getColorForCategory(ev.category, categoryColors);
      if (ev.color_hex.toUpperCase() !== expectedColor.toUpperCase()) {
        updateStmt.run(expectedColor, now, ev.id);
        updatedCount += 1;
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return updatedCount;
}

export function getModelState(db: SqliteDb): ModelStateRecord {
  const row = db.prepare('SELECT * FROM model_state WHERE id = ?').get('option_c_v1') as Record<string, unknown>;
  return {
    id: String(row.id),
    weights: JSON.parse(String(row.weights_json)) as number[],
    bias: Number(row.bias),
    grad_sq: JSON.parse(String(row.grad_sq_json)) as number[],
    grad_sq_bias: Number(row.grad_sq_bias),
    feature_dim: Number(row.feature_dim),
    l2_lambda: Number(row.l2_lambda),
    learning_rate: Number(row.learning_rate),
    training_samples: Number(row.training_samples),
    positive_samples: Number(row.positive_samples),
    negative_samples: Number(row.negative_samples),
    last_loss: row.last_loss === null ? null : Number(row.last_loss),
    updated_at: String(row.updated_at),
  };
}

export function saveModelState(db: SqliteDb, state: ModelStateRecord): void {
  db.prepare(`
    INSERT INTO model_state (
      id, weights_json, bias, grad_sq_json, grad_sq_bias,
      feature_dim, l2_lambda, learning_rate, training_samples,
      positive_samples, negative_samples, last_loss, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      weights_json = excluded.weights_json,
      bias = excluded.bias,
      grad_sq_json = excluded.grad_sq_json,
      grad_sq_bias = excluded.grad_sq_bias,
      feature_dim = excluded.feature_dim,
      l2_lambda = excluded.l2_lambda,
      learning_rate = excluded.learning_rate,
      training_samples = excluded.training_samples,
      positive_samples = excluded.positive_samples,
      negative_samples = excluded.negative_samples,
      last_loss = excluded.last_loss,
      updated_at = excluded.updated_at
  `).run(
    state.id,
    JSON.stringify(state.weights),
    state.bias,
    JSON.stringify(state.grad_sq),
    state.grad_sq_bias,
    state.feature_dim,
    state.l2_lambda,
    state.learning_rate,
    state.training_samples,
    state.positive_samples,
    state.negative_samples,
    state.last_loss,
    state.updated_at
  );
}

function mapEventRow(row: Record<string, unknown>): CalendarEvent {
  return {
    id: String(row.id),
    calendar_id: String(row.calendar_id ?? 'default-personal'),
    external_uid: row.external_uid ? String(row.external_uid) : null,
    title: String(row.title),
    description: String(row.description ?? ''),
    start_at: String(row.start_at),
    end_at: row.end_at ? String(row.end_at) : null,
    all_day: Boolean(row.all_day),
    venue: String(row.venue ?? ''),
    city: String(row.city ?? ''),
    url: String(row.url ?? ''),
    image_url: String(row.image_url ?? ''),
    source: (row.source as EventSource) ?? 'manual',
    category: String(row.category ?? 'general'),
    tags: JSON.parse(String(row.tags_json ?? '[]')) as string[],
    price_eur: row.price_eur === null || row.price_eur === undefined ? null : Number(row.price_eur),
    tier: (row.tier as EventTier) ?? 'possibility',
    color_hex: String(row.color_hex),
    dedup_key: row.dedup_key ? String(row.dedup_key) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: row.deleted_at ? String(row.deleted_at) : null,
  };
}

export function listEvents(db: SqliteDb, includeDeleted = false): CalendarEvent[] {
  const sql = includeDeleted
    ? 'SELECT * FROM events ORDER BY start_at ASC'
    : 'SELECT * FROM events WHERE deleted_at IS NULL ORDER BY start_at ASC';
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  return rows.map(mapEventRow);
}

export function getEventById(db: SqliteDb, id: string): CalendarEvent | null {
  const row = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapEventRow(row) : null;
}

export interface CreateEventInput {
  id?: string;
  calendar_id?: string;
  external_uid?: string | null;
  title: string;
  description?: string;
  start_at: string;
  end_at?: string | null;
  all_day?: boolean;
  venue?: string;
  city?: string;
  url?: string;
  image_url?: string;
  source?: EventSource;
  category?: string;
  tags?: string[];
  price_eur?: number | null;
  tier?: EventTier;
  color_hex?: string;
  dedup_key?: string | null;
}

export function createEvent(db: SqliteDb, input: CreateEventInput): CalendarEvent {
  const now = new Date().toISOString();
  const id = input.id ?? randomUUID();
  const calendarId = (input.calendar_id ?? 'default-personal').trim() || 'default-personal';
  const tier: EventTier = input.tier ?? 'possibility';
  const settings = getSettings(db);

  let category = normalizeCategoryKey(input.category ?? 'general');
  if (input.color_hex && input.category === undefined) {
    const inferredCategory = getCategoryForColor(input.color_hex, settings.category_colors);
    if (inferredCategory) {
      category = inferredCategory;
    }
  }

  let defaultColor = getColorForCategory(category, settings.category_colors);
  if (input.category === undefined && calendarId !== 'default-personal') {
    const cal = getCalendarById(db, calendarId);
    if (cal && !cal.deleted_at) {
      defaultColor = cal.color_hex;
      const inferredFromCal = getCategoryForColor(cal.color_hex, settings.category_colors);
      if (inferredFromCal && !input.color_hex) {
        category = inferredFromCal;
      }
    }
  }

  const colorHex = input.color_hex ?? defaultColor;
  const dedupKey = input.dedup_key ?? buildDedupKey(input.title, input.start_at, input.venue ?? '');

  db.prepare(`
    INSERT INTO events (
      id, calendar_id, external_uid, title, description, start_at, end_at, all_day, venue, city, url,
      image_url, source, category, tags_json, price_eur, tier, color_hex,
      dedup_key, created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
  `).run(
    id,
    calendarId,
    input.external_uid ?? null,
    input.title.trim(),
    input.description ?? '',
    input.start_at,
    input.end_at ?? null,
    input.all_day ? 1 : 0,
    input.venue ?? '',
    input.city ?? '',
    input.url ?? '',
    input.image_url ?? '',
    input.source ?? 'manual',
    category,
    JSON.stringify(input.tags ?? []),
    input.price_eur ?? null,
    tier,
    colorHex,
    dedupKey,
    now,
    now
  );

  return getEventById(db, id)!;
}

export function updateEvent(
  db: SqliteDb,
  id: string,
  patch: Partial<CreateEventInput>
): CalendarEvent | null {
  const existing = getEventById(db, id);
  if (!existing || existing.deleted_at) return null;

  const now = new Date().toISOString();
  const settings = getSettings(db);
  const nextTier = patch.tier ?? existing.tier;
  const nextCalendarId =
    patch.calendar_id !== undefined ? patch.calendar_id.trim() || 'default-personal' : existing.calendar_id;

  let nextCategory =
    patch.category !== undefined ? normalizeCategoryKey(patch.category) : existing.category;
  let nextColor = existing.color_hex;

  if (patch.color_hex !== undefined && patch.category !== undefined) {
    nextColor = patch.color_hex;
  } else if (patch.category !== undefined) {
    nextColor = getColorForCategory(nextCategory, settings.category_colors);
  } else if (patch.color_hex !== undefined) {
    nextColor = patch.color_hex;
    const matchedCategory = getCategoryForColor(patch.color_hex, settings.category_colors);
    if (matchedCategory) {
      nextCategory = matchedCategory;
    }
  }

  const nextTitle = patch.title !== undefined ? patch.title.trim() : existing.title;
  const nextStart = patch.start_at ?? existing.start_at;
  const nextVenue = patch.venue ?? existing.venue;

  db.prepare(`
    UPDATE events SET
      calendar_id = ?, external_uid = ?,
      title = ?, description = ?, start_at = ?, end_at = ?, all_day = ?,
      venue = ?, city = ?, url = ?, image_url = ?, category = ?,
      tags_json = ?, price_eur = ?, tier = ?, color_hex = ?,
      dedup_key = ?, updated_at = ?
    WHERE id = ?
  `).run(
    nextCalendarId,
    patch.external_uid !== undefined ? patch.external_uid : existing.external_uid,
    nextTitle,
    patch.description ?? existing.description,
    nextStart,
    patch.end_at !== undefined ? patch.end_at : existing.end_at,
    patch.all_day !== undefined ? (patch.all_day ? 1 : 0) : existing.all_day ? 1 : 0,
    nextVenue,
    patch.city ?? existing.city,
    patch.url ?? existing.url,
    patch.image_url ?? existing.image_url,
    nextCategory,
    JSON.stringify(patch.tags ?? existing.tags),
    patch.price_eur !== undefined ? patch.price_eur : existing.price_eur,
    nextTier,
    nextColor,
    buildDedupKey(nextTitle, nextStart, nextVenue),
    now,
    id
  );

  return getEventById(db, id);
}

export function softDeleteEvent(db: SqliteDb, id: string): boolean {
  const existing = getEventById(db, id);
  if (!existing || existing.deleted_at) return false;
  const now = new Date().toISOString();
  db.prepare('UPDATE events SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
  return true;
}

export function mapCandidateRow(row: Record<string, unknown>): ScrapedCandidate {
  return {
    id: String(row.id),
    dedup_key: String(row.dedup_key),
    source: row.source as EventSource,
    external_id: String(row.external_id ?? ''),
    title: String(row.title),
    description: String(row.description ?? ''),
    start_at: String(row.start_at),
    end_at: row.end_at ? String(row.end_at) : null,
    venue: String(row.venue ?? ''),
    city: String(row.city ?? ''),
    url: String(row.url ?? ''),
    image_url: String(row.image_url ?? ''),
    category: String(row.category ?? 'general'),
    tags: JSON.parse(String(row.tags_json ?? '[]')) as string[],
    price_eur: row.price_eur === null || row.price_eur === undefined ? null : Number(row.price_eur),
    status: row.status as ScrapedCandidate['status'],
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: row.deleted_at ? String(row.deleted_at) : null,
  };
}

export function listUnseenCandidates(db: SqliteDb): ScrapedCandidate[] {
  const rows = db
    .prepare("SELECT * FROM scraped_candidates WHERE status = 'unseen' AND deleted_at IS NULL ORDER BY start_at ASC")
    .all() as Array<Record<string, unknown>>;
  return rows.map(mapCandidateRow);
}

export function listSwipes(db: SqliteDb): SwipeRecord[] {
  const rows = db
    .prepare('SELECT * FROM swipes WHERE deleted_at IS NULL ORDER BY created_at ASC')
    .all() as Array<Record<string, unknown>>;
  return rows.map((r) => ({
    id: String(r.id),
    candidate_id: String(r.candidate_id),
    event_id: r.event_id ? String(r.event_id) : null,
    direction: r.direction as SwipeRecord['direction'],
    label: Number(r.label) as 0 | 1,
    predicted_score: r.predicted_score === null ? null : Number(r.predicted_score),
    created_at: String(r.created_at),
    updated_at: String(r.updated_at),
    deleted_at: r.deleted_at ? String(r.deleted_at) : null,
  }));
}

function mapWebsiteRow(row: Record<string, unknown>): EventSourceWebsite {
  return {
    id: String(row.id),
    name: String(row.name),
    adapter: row.adapter as EventSourceWebsite['adapter'],
    url: String(row.url ?? ''),
    town: String(row.town ?? ''),
    enabled: Boolean(row.enabled),
    last_scraped_at: row.last_scraped_at ? String(row.last_scraped_at) : null,
    last_status: row.last_status ? String(row.last_status) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: row.deleted_at ? String(row.deleted_at) : null,
  };
}

export function listWebsites(db: SqliteDb, includeDeleted = false): EventSourceWebsite[] {
  const sql = includeDeleted
    ? 'SELECT * FROM source_websites ORDER BY created_at ASC'
    : 'SELECT * FROM source_websites WHERE deleted_at IS NULL ORDER BY created_at ASC';
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  return rows.map(mapWebsiteRow);
}

export function getWebsiteById(db: SqliteDb, id: string): EventSourceWebsite | null {
  const row = db
    .prepare('SELECT * FROM source_websites WHERE id = ?')
    .get(id) as Record<string, unknown> | undefined;
  return row ? mapWebsiteRow(row) : null;
}

export interface CreateWebsiteInput {
  id?: string;
  name: string;
  adapter: EventSourceWebsite['adapter'];
  url?: string;
  town?: string;
  enabled?: boolean;
}

export function createWebsite(db: SqliteDb, input: CreateWebsiteInput): EventSourceWebsite {
  const now = new Date().toISOString();
  const id = input.id ?? randomUUID();
  db.prepare(`
    INSERT INTO source_websites (
      id, name, adapter, url, town, enabled, last_scraped_at, last_status,
      created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)
  `).run(
    id,
    input.name.trim(),
    input.adapter,
    (input.url ?? '').trim(),
    (input.town ?? '').trim(),
    input.enabled === false ? 0 : 1,
    now,
    now
  );
  return getWebsiteById(db, id)!;
}

export function updateWebsite(
  db: SqliteDb,
  id: string,
  patch: Partial<{
    name: string;
    adapter: EventSourceWebsite['adapter'];
    url: string;
    town: string;
    enabled: boolean;
    last_scraped_at: string | null;
    last_status: string | null;
  }>
): EventSourceWebsite | null {
  const existing = getWebsiteById(db, id);
  if (!existing || existing.deleted_at) return null;

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE source_websites SET
      name = ?, adapter = ?, url = ?, town = ?, enabled = ?,
      last_scraped_at = ?, last_status = ?, updated_at = ?
    WHERE id = ?
  `).run(
    patch.name !== undefined ? patch.name.trim() : existing.name,
    patch.adapter ?? existing.adapter,
    patch.url !== undefined ? patch.url.trim() : existing.url,
    patch.town !== undefined ? patch.town.trim() : existing.town,
    patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0,
    patch.last_scraped_at !== undefined ? patch.last_scraped_at : existing.last_scraped_at,
    patch.last_status !== undefined ? patch.last_status : existing.last_status,
    now,
    id
  );
  return getWebsiteById(db, id);
}

export function softDeleteWebsite(db: SqliteDb, id: string): boolean {
  const existing = getWebsiteById(db, id);
  if (!existing || existing.deleted_at) return false;
  const now = new Date().toISOString();
  db.prepare('UPDATE source_websites SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
  return true;
}

export function seedInitialDataIfEmpty(db: SqliteDb): void {
  const eventCountRow = db.prepare('SELECT COUNT(*) as c FROM events').get() as { c: number };
  const candCountRow = db.prepare('SELECT COUNT(*) as c FROM scraped_candidates').get() as { c: number };
  if (eventCountRow.c > 0 || candCountRow.c > 0) return;

  const now = new Date();
  const isoDayOffset = (days: number, hour: number, minute = 0): string => {
    const d = new Date(now);
    d.setDate(d.getDate() + days);
    d.setHours(hour, minute, 0, 0);
    return d.toISOString();
  };

  // Seed calendar items demonstrating all 3 visibility tiers & category-linked TimeTree colors
  const initialEvents: CreateEventInput[] = [
    {
      title: 'Quarterly Tax Prep & Receipts Filing',
      description: 'Submit Q4 expense ledger and tax prepayment adjustment.',
      start_at: isoDayOffset(18, 17, 0),
      venue: 'Home Office',
      city: 'Berlin',
      source: 'manual',
      category: 'admin',
      tags: ['finance', 'tax'],
      tier: 'deadline',
    },
    {
      title: 'Apartment Lease Renewal Notice',
      description: 'Confirm renewal addendum with property management.',
      start_at: isoDayOffset(3, 12, 0),
      venue: 'Email / Portal',
      city: 'Berlin',
      source: 'manual',
      category: 'admin',
      tags: ['housing', 'deadline'],
      tier: 'deadline',
    },
    {
      title: 'Dentist Checkup — Mitte',
      description: 'Annual checkup and cleaning.',
      start_at: isoDayOffset(2, 9, 30),
      end_at: isoDayOffset(2, 10, 30),
      venue: 'Praxis Friedrichstraße',
      city: 'Berlin',
      source: 'manual',
      category: 'health',
      tags: ['appointment'],
      tier: 'important',
    },
    {
      title: 'Team Architecture Review & Sprint Sync',
      description: 'Review local-first sync edge cases and Q1 roadmap.',
      start_at: isoDayOffset(0, 14, 0),
      end_at: isoDayOffset(0, 15, 15),
      venue: 'Studio Kreuzberg',
      city: 'Berlin',
      source: 'manual',
      category: 'work',
      tags: ['architecture', 'sync'],
      tier: 'important',
    },
    {
      title: 'Evening Acoustic Session (Sample)',
      description: 'Personal possibility placeholder showing same-day visibility.',
      start_at: isoDayOffset(0, 20, 0),
      end_at: isoDayOffset(0, 22, 30),
      venue: 'Kuppelhalle',
      city: 'Berlin',
      image_url: '/src/assets/images/event_live_concert_1796041253042.jpg',
      source: 'manual',
      category: 'music',
      tags: ['live', 'acoustic', 'ambient'],
      price_eur: 18,
      tier: 'possibility',
    },
    {
      title: 'Spring Conference Talk Proposal',
      description: 'Submit abstract on edge-first SQLite synchronization.',
      start_at: isoDayOffset(12, 23, 59),
      venue: 'CFP Portal',
      city: 'Berlin',
      source: 'manual',
      category: 'tech',
      tags: ['speaking', 'cfp'],
      tier: 'important', // Intentionally > 7 days out so it demonstrates 7-day lookahead hiding in Overview!
    },
    {
      title: 'Weekend Vinyl & Street Food Market (Sample)',
      description: 'Personal possibility placeholder +4 days out (hidden in Overview until that day).',
      start_at: isoDayOffset(4, 13, 0),
      venue: 'RAW-Gelände',
      city: 'Berlin',
      image_url: '/src/assets/images/event_outdoor_market_1796041252469.jpg',
      source: 'manual',
      category: 'market',
      tags: ['vinyl', 'food', 'outdoor'],
      price_eur: 0,
      tier: 'possibility', // Intentionally +4 days out so it's hidden in Overview until that day!
    },
    {
      title: 'Design & Code Retreat',
      description: 'Three-day focused build sprint spanning multiple calendar days.',
      start_at: isoDayOffset(1, 9, 0),
      end_at: isoDayOffset(3, 18, 0),
      all_day: true,
      venue: 'Brandenburg Lakehouse',
      city: 'Berlin',
      source: 'manual',
      category: 'work',
      tags: ['retreat', 'sprint'],
      tier: 'important',
    },
  ];

  for (const ev of initialEvents) {
    createEvent(db, ev);
  }
}

function mapCalendarRow(row: Record<string, unknown>): CalendarCollection {
  return {
    id: String(row.id),
    name: String(row.name),
    kind: (row.kind as CalendarKind) ?? 'local',
    color_hex: String(row.color_hex ?? '#2ECC71'),
    visible: Boolean(row.visible),
    radicale_url: String(row.radicale_url ?? ''),
    radicale_username: String(row.radicale_username ?? ''),
    has_password: Boolean(String(row.radicale_password ?? '').length > 0),
    last_synced_at: row.last_synced_at ? String(row.last_synced_at) : null,
    last_sync_status: row.last_sync_status ? String(row.last_sync_status) : null,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    deleted_at: row.deleted_at ? String(row.deleted_at) : null,
  };
}

export function listCalendars(db: SqliteDb, includeDeleted = false): CalendarCollection[] {
  const sql = includeDeleted
    ? 'SELECT * FROM calendars ORDER BY created_at ASC'
    : 'SELECT * FROM calendars WHERE deleted_at IS NULL ORDER BY created_at ASC';
  const rows = db.prepare(sql).all() as Array<Record<string, unknown>>;
  return rows.map(mapCalendarRow);
}

export function getCalendarById(db: SqliteDb, id: string): CalendarCollection | null {
  const row = db.prepare('SELECT * FROM calendars WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  return row ? mapCalendarRow(row) : null;
}

export function getCalendarWithSecrets(
  db: SqliteDb,
  id: string
): (CalendarCollection & { radicale_password: string }) | null {
  const row = db.prepare('SELECT * FROM calendars WHERE id = ?').get(id) as
    | Record<string, unknown>
    | undefined;
  if (!row) return null;
  return {
    ...mapCalendarRow(row),
    radicale_password: String(row.radicale_password ?? ''),
  };
}

export interface CreateCalendarInput {
  id?: string;
  name: string;
  kind?: CalendarKind;
  color_hex?: string;
  visible?: boolean;
  radicale_url?: string;
  radicale_username?: string;
  radicale_password?: string;
}

export function createCalendar(db: SqliteDb, input: CreateCalendarInput): CalendarCollection {
  const now = new Date().toISOString();
  const id = input.id ?? randomUUID();
  db.prepare(`
    INSERT INTO calendars (
      id, name, kind, color_hex, visible, radicale_url, radicale_username, radicale_password,
      last_synced_at, last_sync_status, created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL)
  `).run(
    id,
    input.name.trim(),
    input.kind ?? 'local',
    input.color_hex ?? '#2ECC71',
    input.visible === false ? 0 : 1,
    (input.radicale_url ?? '').trim(),
    (input.radicale_username ?? '').trim(),
    input.radicale_password ?? '',
    now,
    now
  );
  return getCalendarById(db, id)!;
}

export function updateCalendar(
  db: SqliteDb,
  id: string,
  patch: Partial<{
    name: string;
    kind: CalendarKind;
    color_hex: string;
    visible: boolean;
    radicale_url: string;
    radicale_username: string;
    radicale_password: string;
    last_synced_at: string | null;
    last_sync_status: string | null;
  }>
): CalendarCollection | null {
  const existing = getCalendarWithSecrets(db, id);
  if (!existing || existing.deleted_at) return null;

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE calendars SET
      name = ?, kind = ?, color_hex = ?, visible = ?,
      radicale_url = ?, radicale_username = ?, radicale_password = ?,
      last_synced_at = ?, last_sync_status = ?, updated_at = ?
    WHERE id = ?
  `).run(
    patch.name !== undefined ? patch.name.trim() : existing.name,
    patch.kind ?? existing.kind,
    patch.color_hex ?? existing.color_hex,
    patch.visible !== undefined ? (patch.visible ? 1 : 0) : existing.visible ? 1 : 0,
    patch.radicale_url !== undefined ? patch.radicale_url.trim() : existing.radicale_url,
    patch.radicale_username !== undefined ? patch.radicale_username.trim() : existing.radicale_username,
    patch.radicale_password !== undefined ? patch.radicale_password : existing.radicale_password,
    patch.last_synced_at !== undefined ? patch.last_synced_at : existing.last_synced_at,
    patch.last_sync_status !== undefined ? patch.last_sync_status : existing.last_sync_status,
    now,
    id
  );
  return getCalendarById(db, id);
}

export function softDeleteCalendar(db: SqliteDb, id: string): boolean {
  if (id === 'default-personal') return false;
  const existing = getCalendarById(db, id);
  if (!existing || existing.deleted_at) return false;
  const now = new Date().toISOString();
  db.exec('BEGIN');
  try {
    db.prepare("UPDATE events SET calendar_id = 'default-personal', updated_at = ? WHERE calendar_id = ? AND deleted_at IS NULL").run(
      now,
      id
    );
    db.prepare('UPDATE calendars SET deleted_at = ?, updated_at = ? WHERE id = ?').run(now, now, id);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return true;
}
