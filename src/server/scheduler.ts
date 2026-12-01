import { getLocalDateKey } from '../shared/visibility.ts';
import { buildMorningBriefing } from './briefing.ts';
import { getSettings, type SqliteDb } from './db.ts';
import { enrichPendingWasgehtDetails } from './scraper/index.ts';
import { deliverMorningBriefing } from './telegram.ts';

function getLocalHourMinute(date: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);
  const hh = parts.find((p) => p.type === 'hour')?.value ?? '00';
  const mm = parts.find((p) => p.type === 'minute')?.value ?? '00';
  return `${hh}:${mm}`;
}

export async function checkAndRunScheduledBriefing(
  db: SqliteDb,
  now: Date = new Date()
): Promise<boolean> {
  const settings = getSettings(db);
  if (!settings.telegram_enabled) return false;

  const tz = settings.briefing_timezone || 'Europe/Berlin';
  const targetTime = settings.briefing_time || '07:30';
  const currentHHMM = getLocalHourMinute(now, tz);
  if (currentHHMM !== targetTime) return false;

  const dateKey = getLocalDateKey(now, tz);
  const existing = db
    .prepare('SELECT status FROM briefing_logs WHERE date_key = ?')
    .get(dateKey) as { status: string } | undefined;
  if (existing?.status === 'sent') return false;

  const briefing = buildMorningBriefing(db, now);
  const result = await deliverMorningBriefing(db, briefing);
  return result.sent;
}

export function startBriefingScheduler(db: SqliteDb): NodeJS.Timeout {
  let enriching = false;

  const briefingTimer = setInterval(() => {
    checkAndRunScheduledBriefing(db).catch((err) => {
      console.error('[briefing-scheduler] error:', err instanceof Error ? err.message : err);
    });
  }, 30_000);
  briefingTimer.unref();

  const enrichTimer = setInterval(() => {
    if (enriching) return;
    enriching = true;
    enrichPendingWasgehtDetails(db, 24)
      .catch((err) => {
        console.warn('[detail-enricher] notice:', err instanceof Error ? err.message : err);
      })
      .finally(() => {
        enriching = false;
      });
  }, 5_000);
  enrichTimer.unref();

  return briefingTimer;
}
