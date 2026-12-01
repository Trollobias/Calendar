import type { SyncStatus } from '../shared/types.ts';
import { getSettings, type SqliteDb } from './db.ts';
import { retrainModelFromSwipes } from './swiping.ts';

export interface SyncExchangeRecords {
  events: Array<Record<string, unknown>>;
  scraped_candidates: Array<Record<string, unknown>>;
  swipes: Array<Record<string, unknown>>;
  settings: Array<Record<string, unknown>>;
  source_websites?: Array<Record<string, unknown>>;
  calendars?: Array<Record<string, unknown>>;
}

export interface SyncExchangeRequest {
  peer_id: string;
  since: string | null;
  records: SyncExchangeRecords;
}

export interface SyncExchangeResponse {
  peer_id: string;
  server_time: string;
  merged_counts: {
    events: number;
    scraped_candidates: number;
    swipes: number;
    settings: number;
    source_websites: number;
    calendars: number;
  };
  changes: SyncExchangeRecords;
}

export function validateSyncTargetUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid sync target URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Sync target must use http or https');
  }
  const host = parsed.hostname.toLowerCase();
  // Always block cloud link-local metadata endpoints
  if (host === '169.254.169.254' || host.startsWith('169.254.')) {
    throw new Error('Link-local metadata addresses are blocked');
  }
  return parsed;
}

function isIncomingNewer(incomingUpdatedAt: string, existingUpdatedAt: string): boolean {
  const inMs = Date.parse(incomingUpdatedAt);
  const exMs = Date.parse(existingUpdatedAt);
  if (!Number.isNaN(inMs) && !Number.isNaN(exMs)) {
    return inMs > exMs;
  }
  return incomingUpdatedAt > existingUpdatedAt;
}

export function collectChangesSince(db: SqliteDb, since: string | null): SyncExchangeRecords {
  const filterSql = since ? 'WHERE updated_at > ?' : '';
  const params = since ? [since] : [];

  return {
    events: db.prepare(`SELECT * FROM events ${filterSql} ORDER BY updated_at ASC`).all(...params) as Array<
      Record<string, unknown>
    >,
    scraped_candidates: db
      .prepare(`SELECT * FROM scraped_candidates ${filterSql} ORDER BY updated_at ASC`)
      .all(...params) as Array<Record<string, unknown>>,
    swipes: db.prepare(`SELECT * FROM swipes ${filterSql} ORDER BY updated_at ASC`).all(...params) as Array<
      Record<string, unknown>
    >,
    settings: db
      .prepare(`SELECT * FROM settings ${since ? "WHERE key != 'peer_id' AND updated_at > ?" : "WHERE key != 'peer_id'"}`)
      .all(...params) as Array<Record<string, unknown>>,
    source_websites: db
      .prepare(`SELECT * FROM source_websites ${filterSql} ORDER BY updated_at ASC`)
      .all(...params) as Array<Record<string, unknown>>,
    calendars: db
      .prepare(
        `SELECT id, name, kind, color_hex, visible, radicale_url, radicale_username, last_synced_at, last_sync_status, created_at, updated_at, deleted_at FROM calendars ${filterSql} ORDER BY updated_at ASC`
      )
      .all(...params) as Array<Record<string, unknown>>,
  };
}

export function applySyncChanges(
  db: SqliteDb,
  incoming: SyncExchangeRecords
): {
  events: number;
  scraped_candidates: number;
  swipes: number;
  settings: number;
  source_websites: number;
  calendars: number;
} {
  let eventsMerged = 0;
  let candidatesMerged = 0;
  let swipesMerged = 0;
  let settingsMerged = 0;
  let websitesMerged = 0;
  let calendarsMerged = 0;

  db.exec('BEGIN');
  try {
    // 1. Events LWW + Tombstone merge
    for (const row of incoming.events ?? []) {
      const id = String(row.id ?? '');
      const updatedAt = String(row.updated_at ?? '');
      if (!id || !updatedAt) continue;

      const existing = db.prepare('SELECT id, updated_at FROM events WHERE id = ?').get(id) as
        | { id: string; updated_at: string }
        | undefined;

      if (!existing || isIncomingNewer(updatedAt, existing.updated_at)) {
        db.prepare(`
          INSERT INTO events (
            id, calendar_id, external_uid, title, description, start_at, end_at, all_day, venue, city, url,
            image_url, source, category, tags_json, price_eur, tier, color_hex,
            dedup_key, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            calendar_id = excluded.calendar_id,
            external_uid = excluded.external_uid,
            title = excluded.title,
            description = excluded.description,
            start_at = excluded.start_at,
            end_at = excluded.end_at,
            all_day = excluded.all_day,
            venue = excluded.venue,
            city = excluded.city,
            url = excluded.url,
            image_url = excluded.image_url,
            source = excluded.source,
            category = excluded.category,
            tags_json = excluded.tags_json,
            price_eur = excluded.price_eur,
            tier = excluded.tier,
            color_hex = excluded.color_hex,
            dedup_key = excluded.dedup_key,
            created_at = excluded.created_at,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `).run(
          id,
          String(row.calendar_id ?? 'default-personal'),
          row.external_uid ? String(row.external_uid) : null,
          String(row.title ?? ''),
          String(row.description ?? ''),
          String(row.start_at ?? new Date().toISOString()),
          row.end_at ? String(row.end_at) : null,
          Number(row.all_day ?? 0),
          String(row.venue ?? ''),
          String(row.city ?? ''),
          String(row.url ?? ''),
          String(row.image_url ?? ''),
          String(row.source ?? 'manual'),
          String(row.category ?? 'general'),
          String(row.tags_json ?? '[]'),
          row.price_eur === null || row.price_eur === undefined ? null : Number(row.price_eur),
          String(row.tier ?? 'possibility'),
          String(row.color_hex ?? '#0D9488'),
          row.dedup_key ? String(row.dedup_key) : null,
          String(row.created_at ?? updatedAt),
          updatedAt,
          row.deleted_at ? String(row.deleted_at) : null
        );
        eventsMerged += 1;
      }
    }

    // 2. Scraped candidates LWW + Tombstone merge (match by id or dedup_key)
    for (const row of incoming.scraped_candidates ?? []) {
      const id = String(row.id ?? '');
      const dedupKey = String(row.dedup_key ?? '');
      const updatedAt = String(row.updated_at ?? '');
      if (!id || !dedupKey || !updatedAt) continue;

      const existing = db
        .prepare('SELECT id, updated_at FROM scraped_candidates WHERE id = ? OR dedup_key = ?')
        .get(id, dedupKey) as { id: string; updated_at: string } | undefined;

      if (!existing || isIncomingNewer(updatedAt, existing.updated_at)) {
        const targetId = existing?.id ?? id;
        db.prepare(`
          INSERT INTO scraped_candidates (
            id, dedup_key, source, external_id, title, description, start_at,
            end_at, venue, city, url, image_url, category, tags_json, price_eur,
            status, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            source = excluded.source,
            external_id = excluded.external_id,
            title = excluded.title,
            description = excluded.description,
            start_at = excluded.start_at,
            end_at = excluded.end_at,
            venue = excluded.venue,
            city = excluded.city,
            url = excluded.url,
            image_url = excluded.image_url,
            category = excluded.category,
            tags_json = excluded.tags_json,
            price_eur = excluded.price_eur,
            status = excluded.status,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `).run(
          targetId,
          dedupKey,
          String(row.source ?? 'generic'),
          String(row.external_id ?? ''),
          String(row.title ?? ''),
          String(row.description ?? ''),
          String(row.start_at ?? new Date().toISOString()),
          row.end_at ? String(row.end_at) : null,
          String(row.venue ?? ''),
          String(row.city ?? ''),
          String(row.url ?? ''),
          String(row.image_url ?? ''),
          String(row.category ?? 'general'),
          String(row.tags_json ?? '[]'),
          row.price_eur === null || row.price_eur === undefined ? null : Number(row.price_eur),
          String(row.status ?? 'unseen'),
          String(row.created_at ?? updatedAt),
          updatedAt,
          row.deleted_at ? String(row.deleted_at) : null
        );
        candidatesMerged += 1;
      }
    }

    // 3. Swipes LWW + Tombstone merge
    for (const row of incoming.swipes ?? []) {
      const id = String(row.id ?? '');
      const updatedAt = String(row.updated_at ?? '');
      if (!id || !updatedAt) continue;

      const existing = db.prepare('SELECT id, updated_at FROM swipes WHERE id = ?').get(id) as
        | { id: string; updated_at: string }
        | undefined;

      if (!existing || isIncomingNewer(updatedAt, existing.updated_at)) {
        db.prepare(`
          INSERT INTO swipes (
            id, candidate_id, event_id, direction, label, predicted_score,
            created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            candidate_id = excluded.candidate_id,
            event_id = excluded.event_id,
            direction = excluded.direction,
            label = excluded.label,
            predicted_score = excluded.predicted_score,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `).run(
          id,
          String(row.candidate_id ?? ''),
          row.event_id ? String(row.event_id) : null,
          String(row.direction ?? 'left'),
          Number(row.label ?? 0),
          row.predicted_score === null || row.predicted_score === undefined
            ? null
            : Number(row.predicted_score),
          String(row.created_at ?? updatedAt),
          updatedAt,
          row.deleted_at ? String(row.deleted_at) : null
        );
        swipesMerged += 1;
      }
    }

    // 4. Settings LWW merge (never overwrite device peer_id)
    for (const row of incoming.settings ?? []) {
      const key = String(row.key ?? '');
      const updatedAt = String(row.updated_at ?? '');
      if (!key || key === 'peer_id' || !updatedAt) continue;

      const existing = db.prepare('SELECT key, updated_at FROM settings WHERE key = ?').get(key) as
        | { key: string; updated_at: string }
        | undefined;
      if (!existing || isIncomingNewer(updatedAt, existing.updated_at)) {
        db.prepare(`
          INSERT INTO settings (key, value_json, updated_at)
          VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
        `).run(key, String(row.value_json ?? 'null'), updatedAt);
        settingsMerged += 1;
      }
    }

    // 5. Source websites LWW + Tombstone merge
    for (const row of incoming.source_websites ?? []) {
      const id = String(row.id ?? '');
      const updatedAt = String(row.updated_at ?? '');
      if (!id || !updatedAt) continue;

      const existing = db.prepare('SELECT id, updated_at FROM source_websites WHERE id = ?').get(id) as
        | { id: string; updated_at: string }
        | undefined;
      if (!existing || isIncomingNewer(updatedAt, existing.updated_at)) {
        db.prepare(`
          INSERT INTO source_websites (
            id, name, adapter, url, town, enabled, last_scraped_at, last_status,
            created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            adapter = excluded.adapter,
            url = excluded.url,
            town = excluded.town,
            enabled = excluded.enabled,
            last_scraped_at = excluded.last_scraped_at,
            last_status = excluded.last_status,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `).run(
          id,
          String(row.name ?? ''),
          String(row.adapter ?? 'generic'),
          String(row.url ?? ''),
          String(row.town ?? ''),
          Number(row.enabled ?? 1),
          row.last_scraped_at ? String(row.last_scraped_at) : null,
          row.last_status ? String(row.last_status) : null,
          String(row.created_at ?? updatedAt),
          updatedAt,
          row.deleted_at ? String(row.deleted_at) : null
        );
        websitesMerged += 1;
      }
    }

    // 6. Calendars LWW + Tombstone merge (never overwrite local radicale_password from sync payload)
    for (const row of incoming.calendars ?? []) {
      const id = String(row.id ?? '');
      const updatedAt = String(row.updated_at ?? '');
      if (!id || !updatedAt) continue;

      const existing = db.prepare('SELECT id, updated_at FROM calendars WHERE id = ?').get(id) as
        | { id: string; updated_at: string }
        | undefined;
      if (!existing || isIncomingNewer(updatedAt, existing.updated_at)) {
        db.prepare(`
          INSERT INTO calendars (
            id, name, kind, color_hex, visible, radicale_url, radicale_username, radicale_password,
            last_synced_at, last_sync_status, created_at, updated_at, deleted_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            kind = excluded.kind,
            color_hex = excluded.color_hex,
            visible = excluded.visible,
            radicale_url = excluded.radicale_url,
            radicale_username = excluded.radicale_username,
            last_synced_at = excluded.last_synced_at,
            last_sync_status = excluded.last_sync_status,
            updated_at = excluded.updated_at,
            deleted_at = excluded.deleted_at
        `).run(
          id,
          String(row.name ?? 'Calendar'),
          String(row.kind ?? 'local'),
          String(row.color_hex ?? '#2ECC71'),
          Number(row.visible ?? 1),
          String(row.radicale_url ?? ''),
          String(row.radicale_username ?? ''),
          row.last_synced_at ? String(row.last_synced_at) : null,
          row.last_sync_status ? String(row.last_sync_status) : null,
          String(row.created_at ?? updatedAt),
          updatedAt,
          row.deleted_at ? String(row.deleted_at) : null
        );
        calendarsMerged += 1;
      }
    }

    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    events: eventsMerged,
    scraped_candidates: candidatesMerged,
    swipes: swipesMerged,
    settings: settingsMerged,
    source_websites: websitesMerged,
    calendars: calendarsMerged,
  };
}

export function handleSyncExchange(db: SqliteDb, req: SyncExchangeRequest): SyncExchangeResponse {
  const settings = getSettings(db);
  const serverTime = new Date().toISOString();
  const changesForPeer = collectChangesSince(db, req.since ?? null);
  const merged = applySyncChanges(db, req.records);

  if (merged.swipes > 0) {
    retrainModelFromSwipes(db);
  }

  return {
    peer_id: settings.peer_id,
    server_time: serverTime,
    merged_counts: merged,
    changes: changesForPeer,
  };
}

export function getSyncStatus(db: SqliteDb): SyncStatus {
  const settings = getSettings(db);
  const row = db.prepare('SELECT * FROM sync_state WHERE peer_id = ?').get(settings.peer_id) as
    | Record<string, unknown>
    | undefined;
  if (!row) {
    return {
      peer_id: settings.peer_id,
      last_sync_at: null,
      last_status: 'idle',
      last_pulled_count: 0,
      last_pushed_count: 0,
      last_error: null,
    };
  }
  return {
    peer_id: String(row.peer_id),
    last_sync_at: row.last_sync_at ? String(row.last_sync_at) : null,
    last_status: String(row.last_status ?? 'idle'),
    last_pulled_count: Number(row.last_pulled_count ?? 0),
    last_pushed_count: Number(row.last_pushed_count ?? 0),
    last_error: row.last_error ? String(row.last_error) : null,
  };
}

function saveSyncStatus(db: SqliteDb, status: SyncStatus): void {
  db.prepare(`
    INSERT INTO sync_state (
      peer_id, last_sync_at, last_status, last_pulled_count, last_pushed_count, last_error
    ) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(peer_id) DO UPDATE SET
      last_sync_at = excluded.last_sync_at,
      last_status = excluded.last_status,
      last_pulled_count = excluded.last_pulled_count,
      last_pushed_count = excluded.last_pushed_count,
      last_error = excluded.last_error
  `).run(
    status.peer_id,
    status.last_sync_at,
    status.last_status,
    status.last_pulled_count,
    status.last_pushed_count,
    status.last_error
  );
}

export async function triggerHomeWifiSync(
  db: SqliteDb,
  options: { currentSsid?: string; force?: boolean; targetUrlOverride?: string } = {}
): Promise<SyncStatus> {
  const settings = getSettings(db);
  const prevStatus = getSyncStatus(db);
  const targetRaw = (options.targetUrlOverride ?? settings.sync_target_url).trim();
  const onHomeWifi =
    !options.currentSsid ||
    options.currentSsid.trim().toLowerCase() === settings.home_wifi_ssid.trim().toLowerCase();

  if (!options.force && settings.auto_sync_on_home_wifi && options.currentSsid && !onHomeWifi) {
    const skipped: SyncStatus = {
      ...prevStatus,
      last_status: 'skipped_off_home_wifi',
      last_error: `Connected to "${options.currentSsid}" instead of home SSID "${settings.home_wifi_ssid}"`,
      current_wifi_ssid: options.currentSsid,
      on_home_wifi: false,
    };
    saveSyncStatus(db, skipped);
    return skipped;
  }

  if (!targetRaw) {
    const unconfigured: SyncStatus = {
      ...prevStatus,
      last_status: 'local_only',
      last_error: 'No Home LAN sync endpoint configured yet.',
      current_wifi_ssid: options.currentSsid,
      on_home_wifi: onHomeWifi,
    };
    saveSyncStatus(db, unconfigured);
    return unconfigured;
  }

  const parsedTarget = validateSyncTargetUrl(targetRaw);
  const exchangeUrl = parsedTarget.pathname.endsWith('/exchange')
    ? parsedTarget.toString()
    : `${parsedTarget.origin}/api/sync/exchange`;

  const outgoing = collectChangesSince(db, prevStatus.last_sync_at);
  const pushedCount =
    outgoing.events.length +
    outgoing.scraped_candidates.length +
    outgoing.swipes.length +
    outgoing.settings.length +
    (outgoing.calendars?.length ?? 0);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  const sharedSecret = process.env.SYNC_SHARED_SECRET;
  if (sharedSecret) {
    headers['Authorization'] = `Bearer ${sharedSecret}`;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const resp = await fetch(exchangeUrl, {
      method: 'POST',
      headers,
      signal: controller.signal,
      body: JSON.stringify({
        peer_id: settings.peer_id,
        since: prevStatus.last_sync_at,
        records: outgoing,
      } satisfies SyncExchangeRequest),
    });

    if (!resp.ok) {
      throw new Error(`Peer returned HTTP ${resp.status}`);
    }

    const peerResp = (await resp.json()) as SyncExchangeResponse;
    const pulledMerged = applySyncChanges(db, peerResp.changes);
    const pulledCount =
      pulledMerged.events +
      pulledMerged.scraped_candidates +
      pulledMerged.swipes +
      pulledMerged.settings +
      (pulledMerged.calendars ?? 0);

    if (pulledMerged.swipes > 0) {
      retrainModelFromSwipes(db);
    }

    const okStatus: SyncStatus = {
      peer_id: settings.peer_id,
      last_sync_at: peerResp.server_time || new Date().toISOString(),
      last_status: 'synced',
      last_pulled_count: pulledCount,
      last_pushed_count: pushedCount,
      last_error: null,
      current_wifi_ssid: options.currentSsid ?? settings.home_wifi_ssid,
      on_home_wifi: onHomeWifi,
    };
    saveSyncStatus(db, okStatus);
    return okStatus;
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'LAN sync peer unreachable';
    const failStatus: SyncStatus = {
      ...prevStatus,
      last_status: 'offline_queued',
      last_error: msg,
      current_wifi_ssid: options.currentSsid,
      on_home_wifi: onHomeWifi,
    };
    saveSyncStatus(db, failStatus);
    return failStatus;
  } finally {
    clearTimeout(timeout);
  }
}
