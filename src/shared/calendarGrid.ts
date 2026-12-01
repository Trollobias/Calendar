import type { CalendarEvent } from './types.ts';
import { getEventDateRangeKeys, getLocalDateKey, shiftDateKey } from './visibility.ts';

export interface CalendarGridDay {
  dateKey: string;
  dayNumber: number;
  inCurrentMonth: boolean;
  isToday: boolean;
}

export interface WeekEventSegment<T extends CalendarEvent = CalendarEvent> {
  event: T;
  startCol: number; // 0..6
  spanCols: number; // 1..7
  lane: number; // 0-based vertical lane inside the week row
  isMultiDay: boolean;
  continuesFromPrevWeek: boolean;
  continuesToNextWeek: boolean;
}

export function getMonthYearInTimezone(
  date: Date,
  timeZone = 'Europe/Berlin'
): { year: number; month: number; dateKey: string } {
  const dateKey = getLocalDateKey(date, timeZone);
  const [y, m] = dateKey.split('-').map(Number);
  return { year: y, month: m - 1, dateKey };
}

/**
 * Builds a Monday-first month grid (5 or 6 rows of 7 days).
 */
export function buildMonthMatrix(
  year: number,
  monthIndex: number,
  todayKey: string
): CalendarGridDay[][] {
  const firstOfMonth = new Date(Date.UTC(year, monthIndex, 1));
  const jsDow = firstOfMonth.getUTCDay(); // 0=Sun..6=Sat
  const offsetToMonday = jsDow === 0 ? -6 : 1 - jsDow;
  const gridStartKey = shiftDateKey(firstOfMonth.toISOString().slice(0, 10), offsetToMonday);

  const lastOfMonth = new Date(Date.UTC(year, monthIndex + 1, 0));
  const lastKey = lastOfMonth.toISOString().slice(0, 10);

  const weeks: CalendarGridDay[][] = [];
  let cursorKey = gridStartKey;

  for (let w = 0; w < 6; w++) {
    const row: CalendarGridDay[] = [];
    for (let d = 0; d < 7; d++) {
      const [cy, cm, cd] = cursorKey.split('-').map(Number);
      row.push({
        dateKey: cursorKey,
        dayNumber: cd,
        inCurrentMonth: cy === year && cm - 1 === monthIndex,
        isToday: cursorKey === todayKey,
      });
      cursorKey = shiftDateKey(cursorKey, 1);
    }
    weeks.push(row);
    if (cursorKey > lastKey && w >= 4) break;
  }

  return weeks;
}

/**
 * Packs all events intersecting a 7-day week row into non-overlapping horizontal lanes.
 * Multi-day and all-day events are placed first so continuous horizontal bars span cleanly across days.
 */
export function layoutWeekSpanningSegments<T extends CalendarEvent>(
  weekDays: Array<{ dateKey: string }>,
  events: T[],
  timeZone = 'Europe/Berlin'
): { segments: WeekEventSegment<T>[]; laneCount: number } {
  if (weekDays.length !== 7) {
    return { segments: [], laneCount: 0 };
  }
  const weekStartKey = weekDays[0].dateKey;
  const weekEndKey = weekDays[6].dateKey;
  const colByKey = new Map(weekDays.map((d, idx) => [d.dateKey, idx]));

  type CandidateSeg = {
    event: T;
    startCol: number;
    endCol: number;
    isMultiDay: boolean;
    continuesFromPrevWeek: boolean;
    continuesToNextWeek: boolean;
  };

  const rawSegs: CandidateSeg[] = [];

  for (const ev of events) {
    const { startKey, endKey, isMultiDay } = getEventDateRangeKeys(ev, timeZone);
    if (endKey < weekStartKey || startKey > weekEndKey) {
      continue;
    }

    const clampedStart = startKey < weekStartKey ? weekStartKey : startKey;
    const clampedEnd = endKey > weekEndKey ? weekEndKey : endKey;
    const startCol = colByKey.get(clampedStart) ?? 0;
    const endCol = colByKey.get(clampedEnd) ?? 6;

    rawSegs.push({
      event: ev,
      startCol,
      endCol,
      isMultiDay: isMultiDay || ev.all_day,
      continuesFromPrevWeek: startKey < weekStartKey,
      continuesToNextWeek: endKey > weekEndKey,
    });
  }

  // Sort: earlier startCol first, wider span / multi-day first, then chronological start_at
  rawSegs.sort((a, b) => {
    if (a.startCol !== b.startCol) return a.startCol - b.startCol;
    const spanA = a.endCol - a.startCol;
    const spanB = b.endCol - b.startCol;
    if (spanB !== spanA) return spanB - spanA;
    if (a.isMultiDay !== b.isMultiDay) return a.isMultiDay ? -1 : 1;
    return a.event.start_at.localeCompare(b.event.start_at);
  });

  // Greedy interval lane packing
  const lanes: boolean[][] = [];
  const segments: WeekEventSegment<T>[] = [];

  for (const seg of rawSegs) {
    let assignedLane = -1;
    for (let l = 0; l < lanes.length; l++) {
      let conflict = false;
      for (let c = seg.startCol; c <= seg.endCol; c++) {
        if (lanes[l][c]) {
          conflict = true;
          break;
        }
      }
      if (!conflict) {
        assignedLane = l;
        break;
      }
    }
    if (assignedLane === -1) {
      assignedLane = lanes.length;
      lanes.push(new Array<boolean>(7).fill(false));
    }
    for (let c = seg.startCol; c <= seg.endCol; c++) {
      lanes[assignedLane][c] = true;
    }

    segments.push({
      event: seg.event,
      startCol: seg.startCol,
      spanCols: seg.endCol - seg.startCol + 1,
      lane: assignedLane,
      isMultiDay: seg.isMultiDay,
      continuesFromPrevWeek: seg.continuesFromPrevWeek,
      continuesToNextWeek: seg.continuesToNextWeek,
    });
  }

  return { segments, laneCount: lanes.length };
}

export interface TimedEventPlacement<T extends CalendarEvent = CalendarEvent> {
  event: T;
  startMinFrom6: number; // clamped minutes from 06:00 (0 .. 1050)
  durationMin: number; // visual duration in minutes
  colIndex: number; // 0-based column inside overlap cluster
  colSpan: number; // number of columns spanned (>= 1)
  colCount: number; // total columns in overlap cluster (>= 1)
}

export function getLocalTimePartsInZone(
  iso: string,
  timeZone = 'Europe/Berlin'
): {
  dateKey: string;
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
} {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return { dateKey: '1970-01-01', year: 1970, month: 1, day: 1, hour: 9, minute: 0, second: 0 };
  }
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const map: Record<string, string> = {};
  for (const p of parts) {
    if (p.type !== 'literal') {
      map[p.type] = p.value;
    }
  }
  const year = Number(map.year ?? '1970');
  const month = Number(map.month ?? '1');
  const day = Number(map.day ?? '1');
  const hour = Number(map.hour ?? '9') % 24;
  const minute = Number(map.minute ?? '0');
  const second = Number(map.second ?? '0');
  return {
    dateKey: `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
    year,
    month,
    day,
    hour,
    minute,
    second,
  };
}

export function zonedWallTimeToUtcIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone = 'Europe/Berlin'
): string {
  const guessUtc = Date.UTC(year, month - 1, day, hour, minute, second);
  try {
    const formatter = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    });
    const parts = formatter.formatToParts(new Date(guessUtc));
    const map: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== 'literal') {
        map[p.type] = Number(p.value);
      }
    }
    const renderedHour = map.hour === 24 ? 0 : map.hour;
    const tzGuessAsUtc = Date.UTC(
      map.year,
      map.month - 1,
      map.day,
      renderedHour,
      map.minute,
      map.second
    );
    const offsetMs = tzGuessAsUtc - guessUtc;
    return new Date(guessUtc - offsetMs).toISOString();
  } catch {
    return new Date(guessUtc).toISOString();
  }
}

/**
 * Packs timed events on a single day into side-by-side non-overlapping columns
 * for Week and Day views (Google/Apple Calendar style cluster column layout).
 */
export function layoutTimedDayColumns<T extends CalendarEvent>(
  events: T[],
  timeZone = 'Europe/Berlin'
): TimedEventPlacement<T>[] {
  if (events.length === 0) return [];

  interface InternalItem {
    event: T;
    startMinFrom6: number;
    durationMin: number;
    collisionEndMin: number;
    colIndex: number;
    colSpan: number;
  }

  const items: InternalItem[] = events.map((ev) => {
    const { hour, minute } = getLocalTimePartsInZone(ev.start_at, timeZone);
    const rawStartMin = (hour - 6) * 60 + minute;
    const startMinFrom6 = Math.max(0, Math.min(18 * 60 - 30, rawStartMin));

    let durationMin = 60;
    if (ev.end_at) {
      const diffMin = Math.round((Date.parse(ev.end_at) - Date.parse(ev.start_at)) / 60_000);
      if (diffMin > 15 && diffMin < 18 * 60) {
        durationMin = diffMin;
      } else if (diffMin > 0 && diffMin <= 15) {
        durationMin = 30;
      }
    }
    const maxRemaining = Math.max(30, 18 * 60 - startMinFrom6);
    const clampedDuration = Math.min(durationMin, maxRemaining);
    const collisionEndMin = startMinFrom6 + Math.max(clampedDuration, 30);

    return {
      event: ev,
      startMinFrom6,
      durationMin: clampedDuration,
      collisionEndMin,
      colIndex: 0,
      colSpan: 1,
    };
  });

  items.sort((a, b) => {
    if (a.startMinFrom6 !== b.startMinFrom6) return a.startMinFrom6 - b.startMinFrom6;
    if (b.collisionEndMin !== a.collisionEndMin) return b.collisionEndMin - a.collisionEndMin;
    return a.event.id.localeCompare(b.event.id);
  });

  const placements: TimedEventPlacement<T>[] = [];
  let cluster: InternalItem[] = [];
  let clusterMaxEnd = -1;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const colEnds: number[] = [];

    for (const item of cluster) {
      let placedCol = -1;
      for (let c = 0; c < colEnds.length; c++) {
        if (colEnds[c] <= item.startMinFrom6) {
          placedCol = c;
          break;
        }
      }
      if (placedCol === -1) {
        placedCol = colEnds.length;
        colEnds.push(item.collisionEndMin);
      } else {
        colEnds[placedCol] = item.collisionEndMin;
      }
      item.colIndex = placedCol;
    }

    const colCount = colEnds.length;
    for (const item of cluster) {
      // Expand horizontally into adjacent free columns if no item in those columns overlaps vertically
      let span = 1;
      for (let c = item.colIndex + 1; c < colCount; c++) {
        const hasOverlapInCol = cluster.some(
          (other) =>
            other !== item &&
            other.colIndex === c &&
            other.startMinFrom6 < item.collisionEndMin &&
            other.collisionEndMin > item.startMinFrom6
        );
        if (hasOverlapInCol) break;
        span += 1;
      }
      placements.push({
        event: item.event,
        startMinFrom6: item.startMinFrom6,
        durationMin: item.durationMin,
        colIndex: item.colIndex,
        colSpan: span,
        colCount,
      });
    }
    cluster = [];
    clusterMaxEnd = -1;
  };

  for (const item of items) {
    if (cluster.length > 0 && item.startMinFrom6 >= clusterMaxEnd) {
      flushCluster();
    }
    cluster.push(item);
    if (item.collisionEndMin > clusterMaxEnd) {
      clusterMaxEnd = item.collisionEndMin;
    }
  }
  flushCluster();

  return placements;
}

/**
 * Computes new start_at, end_at, and optional all_day flag when dragging an event
 * to a target dateKey (Month / All-day drop) or dateKey + hour/minute (Week / Day timed drop).
 */
export function computeRescheduledEventTimes(
  event: Pick<CalendarEvent, 'start_at' | 'end_at' | 'all_day'>,
  target: { dateKey: string; hour?: number; minute?: number; forceAllDay?: boolean },
  timeZone = 'Europe/Berlin'
): { start_at: string; end_at: string | null; all_day?: boolean } {
  const [ty, tm, td] = target.dateKey.split('-').map(Number);

  // Convert a timed event to all-day when dropped on the all-day / span track
  if (target.forceAllDay) {
    const { startKey, endKey } = getEventDateRangeKeys(event, timeZone);
    const [sy, sm, sd] = startKey.split('-').map(Number);
    const [ey, em, ed] = endKey.split('-').map(Number);
    const spanDays = Math.max(0, Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000));
    const newStart = `${target.dateKey}T12:00:00.000Z`;
    const newEnd =
      spanDays > 0
        ? `${shiftDateKey(target.dateKey, spanDays)}T12:00:00.000Z`
        : event.end_at
          ? `${target.dateKey}T12:00:00.000Z`
          : null;
    return {
      start_at: newStart,
      end_at: newEnd,
      all_day: true,
    };
  }

  // Dropped on a specific hour/minute in Week or Day view
  if (typeof target.hour === 'number') {
    const newStartIso = zonedWallTimeToUtcIso(
      ty,
      tm,
      td,
      target.hour,
      target.minute ?? 0,
      0,
      timeZone
    );
    let durationMs = 60 * 60_000;
    if (!event.all_day && event.end_at) {
      const diff = Date.parse(event.end_at) - Date.parse(event.start_at);
      if (diff > 0) durationMs = diff;
    }
    const newEndIso =
      event.end_at || event.all_day
        ? new Date(Date.parse(newStartIso) + durationMs).toISOString()
        : null;
    return {
      start_at: newStartIso,
      end_at: newEndIso,
      ...(event.all_day ? { all_day: false } : {}),
    };
  }

  // Dropped on a Month day cell: preserve all-day status or original wall-clock hour/minute
  if (event.all_day) {
    const { startKey, endKey } = getEventDateRangeKeys(event, timeZone);
    const [sy, sm, sd] = startKey.split('-').map(Number);
    const [ey, em, ed] = endKey.split('-').map(Number);
    const spanDays = Math.max(0, Math.round((Date.UTC(ey, em - 1, ed) - Date.UTC(sy, sm - 1, sd)) / 86_400_000));
    const newStart = `${target.dateKey}T12:00:00.000Z`;
    const newEnd =
      spanDays > 0
        ? `${shiftDateKey(target.dateKey, spanDays)}T12:00:00.000Z`
        : event.end_at
          ? `${target.dateKey}T12:00:00.000Z`
          : null;
    return { start_at: newStart, end_at: newEnd };
  }

  const orig = getLocalTimePartsInZone(event.start_at, timeZone);
  const newStartIso = zonedWallTimeToUtcIso(
    ty,
    tm,
    td,
    orig.hour,
    orig.minute,
    orig.second,
    timeZone
  );
  let newEndIso: string | null = null;
  if (event.end_at) {
    const diff = Date.parse(event.end_at) - Date.parse(event.start_at);
    if (diff > 0) {
      newEndIso = new Date(Date.parse(newStartIso) + diff).toISOString();
    }
  }
  return { start_at: newStartIso, end_at: newEndIso };
}

