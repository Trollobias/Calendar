import type { CalendarEvent, MorningBriefing } from '../shared/types.ts';
import {
  diffCalendarDays,
  formatLocalDateShort,
  formatLocalTime,
  getLocalDateKey,
  isEventVisibleInOverview,
} from '../shared/visibility.ts';
import { getSettings, listEvents, type SqliteDb } from './db.ts';

export function buildMorningBriefing(
  db: SqliteDb,
  referenceDate: Date = new Date()
): MorningBriefing {
  const settings = getSettings(db);
  const tz = settings.briefing_timezone || 'Europe/Berlin';
  const dateKey = getLocalDateKey(referenceDate, tz);
  const events = listEvents(db, false);

  const todayItems: Array<CalendarEvent & { days_until: number }> = [];
  const importantUpcoming: Array<CalendarEvent & { days_until: number }> = [];
  const deadlines: Array<CalendarEvent & { days_until: number }> = [];
  let hiddenFutureCount = 0;

  for (const ev of events) {
    const daysUntil = diffCalendarDays(ev.start_at, referenceDate, tz);
    const visible = isEventVisibleInOverview(ev, referenceDate, tz);

    if (!visible) {
      if (daysUntil > 0) {
        hiddenFutureCount += 1;
      }
      continue;
    }

    const enriched = { ...ev, days_until: daysUntil };
    if (ev.tier === 'deadline') {
      deadlines.push(enriched);
    }
    if (daysUntil === 0) {
      todayItems.push(enriched);
    } else if (ev.tier === 'important' && daysUntil > 0 && daysUntil <= 7) {
      importantUpcoming.push(enriched);
    }
  }

  const lastLog = db
    .prepare('SELECT delivered_at FROM briefing_logs WHERE date_key = ? AND status = ?')
    .get(dateKey, 'sent') as { delivered_at: string } | undefined;

  const telegramConfigured = Boolean(
    process.env.TELEGRAM_BOT_TOKEN && (settings.telegram_chat_id || process.env.TELEGRAM_CHAT_ID)
  );

  return {
    date_key: dateKey,
    timezone: tz,
    scheduled_time: settings.briefing_time || '07:30',
    generated_at: referenceDate.toISOString(),
    today_items: todayItems,
    important_upcoming: importantUpcoming,
    deadlines,
    hidden_future_count: hiddenFutureCount,
    telegram_configured: telegramConfigured,
    last_delivered_at: lastLog?.delivered_at ?? null,
  };
}

export function formatBriefingDigestText(briefing: MorningBriefing): string {
  const lines: string[] = [];
  lines.push(`Morning Briefing — ${briefing.date_key} (${briefing.timezone})`);
  lines.push('');

  lines.push(`TODAY (${briefing.today_items.length})`);
  if (briefing.today_items.length === 0) {
    lines.push('  • No scheduled events or possibilities for today.');
  } else {
    for (const item of briefing.today_items) {
      const timeStr = item.all_day ? 'All day' : formatLocalTime(item.start_at, briefing.timezone);
      const venuePart = item.venue ? ` @ ${item.venue}` : '';
      lines.push(`  • [${item.tier.toUpperCase()}] ${timeStr} — ${item.title}${venuePart}`);
    }
  }

  lines.push('');
  lines.push(`IMPORTANT — NEXT 7 DAYS (${briefing.important_upcoming.length})`);
  if (briefing.important_upcoming.length === 0) {
    lines.push('  • Clear for the next 7 days.');
  } else {
    for (const item of briefing.important_upcoming) {
      const dateStr = formatLocalDateShort(item.start_at, briefing.timezone);
      lines.push(`  • ${dateStr} (+${item.days_until}d) — ${item.title}`);
    }
  }

  lines.push('');
  lines.push(`DEADLINES — ALWAYS VISIBLE (${briefing.deadlines.length})`);
  if (briefing.deadlines.length === 0) {
    lines.push('  • No active deadlines.');
  } else {
    for (const item of briefing.deadlines) {
      const dateStr = formatLocalDateShort(item.start_at, briefing.timezone);
      const tag = item.days_until === 0 ? 'TODAY' : `in ${item.days_until}d`;
      lines.push(`  • ${dateStr} (${tag}) — ${item.title}`);
    }
  }

  return lines.join('\n');
}
