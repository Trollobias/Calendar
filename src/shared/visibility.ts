import type { CalendarEvent, EventTier } from './types.ts';

/**
 * Returns YYYY-MM-DD in the specified IANA timezone.
 */
export function getLocalDateKey(dateInput: Date | string, timeZone = 'Europe/Berlin'): string {
  const date = typeof dateInput === 'string' ? new Date(dateInput) : dateInput;
  if (Number.isNaN(date.getTime())) {
    return '1970-01-01';
  }
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
}

/**
 * Computes signed whole calendar days from referenceDate to targetIso in timeZone.
 * 0 = same day, +1 = tomorrow, +7 = 7 days out, -1 = yesterday.
 */
export function diffCalendarDays(
  targetIso: string,
  referenceDate: Date | string = new Date(),
  timeZone = 'Europe/Berlin'
): number {
  const targetKey = getLocalDateKey(targetIso, timeZone);
  const refKey = getLocalDateKey(referenceDate, timeZone);
  const [ty, tm, td] = targetKey.split('-').map(Number);
  const [ry, rm, rd] = refKey.split('-').map(Number);
  const targetUtc = Date.UTC(ty, tm - 1, td);
  const refUtc = Date.UTC(ry, rm - 1, rd);
  return Math.round((targetUtc - refUtc) / 86_400_000);
}

export function shiftDateKey(dateKey: string, deltaDays: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * Returns inclusive [startKey, endKey] YYYY-MM-DD bounds in the target timezone.
 */
export function getEventDateRangeKeys(
  event: Pick<CalendarEvent, 'start_at' | 'end_at' | 'all_day'>,
  timeZone = 'Europe/Berlin'
): { startKey: string; endKey: string; isMultiDay: boolean } {
  const startKey = getLocalDateKey(event.start_at, timeZone);
  if (!event.end_at) {
    return { startKey, endKey: startKey, isMultiDay: false };
  }
  const endMs = Date.parse(event.end_at);
  const startMs = Date.parse(event.start_at);
  if (Number.isNaN(endMs) || endMs <= startMs) {
    return { startKey, endKey: startKey, isMultiDay: false };
  }

  let endKey = getLocalDateKey(event.end_at, timeZone);
  // If a timed event ends right at 00:00 on a later day (e.g. 20:00 -> 00:00), keep it on the start day
  if (!event.all_day && endKey > startKey && formatLocalTime(event.end_at, timeZone) === '00:00') {
    endKey = shiftDateKey(endKey, -1);
  }
  if (endKey < startKey) endKey = startKey;
  return {
    startKey,
    endKey,
    isMultiDay: endKey > startKey,
  };
}

/**
 * ADR-003 Tiered Visibility Rules:
 * - deadline: Always visible (today, future at any distance, or recent/active overdue)
 * - important: Visible within 7 days in advance (0 <= diffDays <= 7)
 * - possibility: Visible on the day only (diffDays === 0)
 */
export function isEventVisibleInOverview(
  event: Pick<CalendarEvent, 'tier' | 'start_at' | 'deleted_at'> & {
    end_at?: string | null;
    all_day?: boolean;
  },
  referenceDate: Date | string = new Date(),
  timeZone = 'Europe/Berlin'
): boolean {
  if (event.deleted_at) {
    return false;
  }
  const startOffset = diffCalendarDays(event.start_at, referenceDate, timeZone);
  if (event.end_at) {
    const { endKey } = getEventDateRangeKeys(
      { start_at: event.start_at, end_at: event.end_at, all_day: Boolean(event.all_day) },
      timeZone
    );
    const refKey = getLocalDateKey(referenceDate, timeZone);
    if (startOffset <= 0 && endKey >= refKey) {
      return isTierVisibleForDayOffset(event.tier, 0);
    }
  }
  return isTierVisibleForDayOffset(event.tier, startOffset);
}

export function isTierVisibleForDayOffset(tier: EventTier, daysUntil: number): boolean {
  switch (tier) {
    case 'deadline':
      // Deadlines remain visible at all times regardless of future distance (and keep today/upcoming active)
      return daysUntil >= 0;
    case 'important':
      return daysUntil >= 0 && daysUntil <= 7;
    case 'possibility':
      return daysUntil === 0;
    default:
      return false;
  }
}

export function formatLocalTime(iso: string, timeZone = 'Europe/Berlin'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '--:--';
  return new Intl.DateTimeFormat('de-DE', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(date);
}

export function formatLocalDateShort(iso: string, timeZone = 'Europe/Berlin'): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat('en-GB', {
    timeZone,
    weekday: 'short',
    day: 'numeric',
    month: 'short',
  }).format(date);
}
