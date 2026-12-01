import {
  Calendar as CalendarIcon,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  Eye,
  EyeOff,
  Plus,
  RefreshCw,
  Settings2,
} from 'lucide-react';
import React, { useEffect, useMemo, useState } from 'react';
import {
  getCalendarExportUrl,
  syncRadicaleCalendarEntry,
  updateCalendarEntry,
  updateCalendarEvent,
} from '../lib/api.ts';
import {
  buildMonthMatrix,
  computeRescheduledEventTimes,
  getMonthYearInTimezone,
  layoutTimedDayColumns,
  layoutWeekSpanningSegments,
} from '../shared/calendarGrid.ts';
import {
  DEFAULT_CATEGORY_COLORS,
  TIER_CONFIG,
  getColorForCategory,
  normalizeCategoryKey,
  type CalendarCollection,
  type CalendarEvent,
  type EventTier,
} from '../shared/types.ts';
import {
  diffCalendarDays,
  formatLocalDateShort,
  formatLocalTime,
  getEventDateRangeKeys,
  getLocalDateKey,
  isEventVisibleInOverview,
  shiftDateKey,
} from '../shared/visibility.ts';

type CalendarViewMode = 'month' | 'week' | 'day' | 'agenda';

interface CalendarTabProps {
  events: Array<CalendarEvent & { days_until: number; visible_in_overview: boolean }>;
  calendars: CalendarCollection[];
  categoryColors?: Record<string, string>;
  hiddenFutureCount: number;
  timezone: string;
  loading: boolean;
  onCreateNew: (defaultDateIso?: string, defaultCalendarId?: string) => void;
  onSelectEvent: (event: CalendarEvent) => void;
  onCalendarsChanged: (nextCalendars: CalendarCollection[]) => void;
  onEventsUpdated: () => void;
  onOpenSettings: () => void;
}

const WEEKDAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;
const HOURS = Array.from({ length: 18 }, (_, i) => i + 6); // 06:00 .. 23:00
const MAX_MONTH_LANES = 4;

function getContrastTextColor(hex: string): string {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return '#FFFFFF';
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return luminance > 0.68 ? '#0F172A' : '#FFFFFF';
}

function getLocalHourMinute(iso: string, timeZone: string): { hour: number; minute: number } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { hour: 9, minute: 0 };
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const hour = Number(parts.find((p) => p.type === 'hour')?.value ?? '9') % 24;
  const minute = Number(parts.find((p) => p.type === 'minute')?.value ?? '0');
  return { hour, minute };
}

function isoFromDateKeyAndHour(dateKey: string, hour = 12): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  return new Date(y, m - 1, d, hour, 0, 0, 0).toISOString();
}

export const CalendarTab: React.FC<CalendarTabProps> = ({
  events,
  calendars,
  categoryColors = DEFAULT_CATEGORY_COLORS,
  hiddenFutureCount,
  timezone,
  loading,
  onCreateNew,
  onSelectEvent,
  onCalendarsChanged,
  onEventsUpdated,
  onOpenSettings,
}) => {
  const [viewMode, setViewMode] = useState<CalendarViewMode>('month');
  const [tierFilter, setTierFilter] = useState<'all' | EventTier>('all');
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [respectLookahead, setRespectLookahead] = useState(true);
  const [anchorDate, setAnchorDate] = useState<Date>(() => new Date());
  const [focusedCalendarId, setFocusedCalendarId] = useState<string | null>(null);
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [syncingCalId, setSyncingCalId] = useState<string | null>(null);
  const [calNotice, setCalNotice] = useState<string | null>(null);
  const [draggingEventId, setDraggingEventId] = useState<string | null>(null);
  const [hoveredOverflowDateKey, setHoveredOverflowDateKey] = useState<string | null>(null);
  const [dropTargetDayKey, setDropTargetDayKey] = useState<string | null>(null);
  const [dropTimePreview, setDropTimePreview] = useState<{
    dateKey: string;
    hour: number;
    minute: number;
    topPx: number;
  } | null>(null);
  const [optimisticSchedule, setOptimisticSchedule] = useState<
    Record<string, { start_at: string; end_at: string | null; all_day?: boolean }>
  >({});

  useEffect(() => {
    setOptimisticSchedule({});
  }, [events]);

  const effectiveEvents = useMemo(() => {
    const keys = Object.keys(optimisticSchedule);
    if (keys.length === 0) return events;
    return events.map((ev) => {
      const override = optimisticSchedule[ev.id];
      if (!override) return ev;
      return {
        ...ev,
        start_at: override.start_at,
        end_at: override.end_at,
        ...(override.all_day !== undefined ? { all_day: override.all_day } : {}),
      };
    });
  }, [events, optimisticSchedule]);

  const todayKey = getLocalDateKey(new Date(), timezone);
  const selectedDayKey = getLocalDateKey(anchorDate, timezone);
  const { year: activeYear, month: activeMonth } = getMonthYearInTimezone(anchorDate, timezone);

  const calendarById = useMemo(() => {
    const map = new Map<string, CalendarCollection>();
    for (const cal of calendars) {
      map.set(cal.id, cal);
    }
    return map;
  }, [calendars]);

  const visibleCalendarIds = useMemo(() => {
    if (focusedCalendarId) {
      return new Set([focusedCalendarId]);
    }
    const set = new Set<string>();
    for (const c of calendars) {
      if (c.visible) set.add(c.id);
    }
    if (calendars.length === 0) {
      set.add('default-personal');
    }
    return set;
  }, [calendars, focusedCalendarId]);

  const calendarEventCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const ev of effectiveEvents) {
      const cid = ev.calendar_id || 'default-personal';
      counts.set(cid, (counts.get(cid) ?? 0) + 1);
    }
    return counts;
  }, [effectiveEvents]);

  const availableCategories = useMemo(() => {
    const map = new Map<string, string>();
    for (const [k, v] of Object.entries(categoryColors)) {
      map.set(normalizeCategoryKey(k), v);
    }
    for (const ev of effectiveEvents) {
      const k = normalizeCategoryKey(ev.category);
      if (!map.has(k)) {
        map.set(k, ev.color_hex || getColorForCategory(k, categoryColors));
      }
    }
    return Array.from(map.entries());
  }, [categoryColors, effectiveEvents]);

  const filteredEvents = useMemo(() => {
    const now = new Date();
    return effectiveEvents.filter((ev) => {
      const cid = ev.calendar_id || 'default-personal';
      if (!visibleCalendarIds.has(cid)) return false;
      if (tierFilter !== 'all' && ev.tier !== tierFilter) return false;
      if (categoryFilter !== 'all' && normalizeCategoryKey(ev.category) !== categoryFilter) {
        return false;
      }
      if (viewMode === 'agenda' && respectLookahead) {
        return isEventVisibleInOverview(ev, now, timezone);
      }
      return true;
    });
  }, [categoryFilter, effectiveEvents, respectLookahead, tierFilter, timezone, viewMode, visibleCalendarIds]);

  const monthMatrix = useMemo(
    () => buildMonthMatrix(activeYear, activeMonth, todayKey),
    [activeMonth, activeYear, todayKey]
  );

  const monthTitle = useMemo(() => {
    const d = new Date(Date.UTC(activeYear, activeMonth, 15));
    return new Intl.DateTimeFormat('en-US', {
      timeZone: 'UTC',
      month: 'long',
      year: 'numeric',
    }).format(d);
  }, [activeMonth, activeYear]);

  const weekDays = useMemo(() => {
    const anchorUtc = new Date(`${selectedDayKey}T12:00:00Z`);
    const jsDow = anchorUtc.getUTCDay();
    const diffToMonday = jsDow === 0 ? -6 : 1 - jsDow;
    const mondayKey = shiftDateKey(selectedDayKey, diffToMonday);

    return Array.from({ length: 7 }, (_, i) => {
      const dateKey = shiftDateKey(mondayKey, i);
      const d = new Date(`${dateKey}T12:00:00Z`);
      const dayNum = Number(dateKey.slice(8, 10));
      const weekday = WEEKDAY_NAMES[i];
      return {
        dateKey,
        dayNum,
        weekday,
        isToday: dateKey === todayKey,
        label: new Intl.DateTimeFormat('en-GB', {
          timeZone: 'UTC',
          weekday: 'short',
          day: 'numeric',
          month: 'short',
        }).format(d),
      };
    });
  }, [selectedDayKey, todayKey]);

  const selectedDayEvents = useMemo(() => {
    return filteredEvents.filter((ev) => {
      const { startKey, endKey } = getEventDateRangeKeys(ev, timezone);
      return selectedDayKey >= startKey && selectedDayKey <= endKey;
    });
  }, [filteredEvents, selectedDayKey, timezone]);

  const weekSpanningEvents = useMemo(() => {
    return filteredEvents.filter((ev) => {
      const { isMultiDay } = getEventDateRangeKeys(ev, timezone);
      return ev.all_day || isMultiDay;
    });
  }, [filteredEvents, timezone]);

  const weekSpanLayout = useMemo(
    () =>
      layoutWeekSpanningSegments(
        weekDays.map((d) => ({ dateKey: d.dateKey })),
        weekSpanningEvents,
        timezone
      ),
    [timezone, weekDays, weekSpanningEvents]
  );

  const handleShiftPeriod = (delta: number) => {
    if (viewMode === 'month') {
      const d = new Date(Date.UTC(activeYear, activeMonth + delta, 1, 12, 0, 0));
      setAnchorDate(d);
    } else if (viewMode === 'week') {
      const nextKey = shiftDateKey(selectedDayKey, delta * 7);
      setAnchorDate(new Date(`${nextKey}T12:00:00Z`));
    } else {
      const nextKey = shiftDateKey(selectedDayKey, delta);
      setAnchorDate(new Date(`${nextKey}T12:00:00Z`));
    }
  };

  const handleToggleCalendarVisible = async (cal: CalendarCollection) => {
    const optimistic = calendars.map((c) =>
      c.id === cal.id ? { ...c, visible: !c.visible } : c
    );
    onCalendarsChanged(optimistic);
    try {
      const updated = await updateCalendarEntry(cal.id, { visible: !cal.visible });
      onCalendarsChanged(calendars.map((c) => (c.id === cal.id ? updated : c)));
    } catch {
      onCalendarsChanged(calendars);
    }
  };

  const handleSyncRadicale = async (cal: CalendarCollection, mode: 'import' | 'both' = 'import') => {
    setSyncingCalId(cal.id);
    setCalNotice(null);
    try {
      const res = await syncRadicaleCalendarEntry(cal.id, mode);
      onCalendarsChanged(res.calendars);
      onEventsUpdated();
      setCalNotice(`${cal.name} (${mode === 'import' ? 'Imported' : '2-Way'}): ${res.result.status}`);
    } catch (err) {
      setCalNotice(err instanceof Error ? err.message : `Sync failed for ${cal.name}`);
    } finally {
      setSyncingCalId(null);
    }
  };

  const activeCalendarLabel = focusedCalendarId
    ? calendarById.get(focusedCalendarId)?.name ?? 'Calendar'
    : `All included (${calendars.filter((c) => c.visible).length || 1})`;

  const defaultCreateCalId = focusedCalendarId ?? calendars.find((c) => c.visible)?.id ?? 'default-personal';

  const dayAllDayEvents = useMemo(
    () =>
      selectedDayEvents.filter((ev) => {
        const { isMultiDay } = getEventDateRangeKeys(ev, timezone);
        return ev.all_day || isMultiDay;
      }),
    [selectedDayEvents, timezone]
  );

  const dayTimedEvents = useMemo(
    () =>
      selectedDayEvents.filter((ev) => {
        const { isMultiDay } = getEventDateRangeKeys(ev, timezone);
        return !ev.all_day && !isMultiDay;
      }),
    [selectedDayEvents, timezone]
  );

  const dayTimedPlacements = useMemo(
    () => layoutTimedDayColumns(dayTimedEvents, timezone),
    [dayTimedEvents, timezone]
  );

  const clearDragState = () => {
    setDraggingEventId(null);
    setDropTargetDayKey(null);
    setDropTimePreview(null);
  };

  const handleEventDragStart = (e: React.DragEvent, ev: CalendarEvent) => {
    e.stopPropagation();
    setDraggingEventId(ev.id);
    setHoveredOverflowDateKey(null);
    e.dataTransfer.setData('text/plain', ev.id);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleRescheduleDrop = async (
    eventId: string,
    target: { dateKey: string; hour?: number; minute?: number; forceAllDay?: boolean }
  ) => {
    clearDragState();
    const ev = effectiveEvents.find((item) => item.id === eventId);
    if (!ev) return;

    const patch = computeRescheduledEventTimes(ev, target, timezone);
    setOptimisticSchedule((prev) => ({ ...prev, [ev.id]: patch }));
    setAnchorDate(new Date(`${target.dateKey}T12:00:00Z`));

    try {
      await updateCalendarEvent(ev.id, patch);
      onEventsUpdated();
      const timeLabel =
        patch.all_day ?? ev.all_day
          ? 'All day'
          : formatLocalTime(patch.start_at, timezone);
      setCalNotice(
        `Rescheduled "${ev.title}" to ${formatLocalDateShort(`${target.dateKey}T12:00:00Z`, 'UTC')} · ${timeLabel}`
      );
    } catch (err) {
      setOptimisticSchedule((prev) => {
        const next = { ...prev };
        delete next[ev.id];
        return next;
      });
      setCalNotice(err instanceof Error ? err.message : `Failed to reschedule "${ev.title}"`);
    }
  };

  const computeSnappedSlotFromEvent = (
    e: React.DragEvent<HTMLDivElement>,
    hourHeightPx: number
  ): { hour: number; minute: number; topPx: number } => {
    const rect = e.currentTarget.getBoundingClientRect();
    const offsetY = Math.max(0, Math.min(HOURS.length * hourHeightPx - 15, e.clientY - rect.top));
    const totalMinutes = (offsetY / hourHeightPx) * 60;
    const snapped = Math.max(0, Math.min((HOURS.length - 1) * 60 + 45, Math.round(totalMinutes / 15) * 15));
    const hour = 6 + Math.floor(snapped / 60);
    const minute = snapped % 60;
    const topPx = (snapped / 60) * hourHeightPx;
    return { hour, minute, topPx };
  };

  return (
    <div className="space-y-4">
      {/* TimeTree-inspired Top Control Bar */}
      <div className="rounded-2xl border border-slate-200 bg-white p-3.5 sm:p-4 shadow-2xs space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Calendar Switcher + Date Title */}
          <div className="flex flex-wrap items-center gap-2.5">
            <div className="relative">
              <button
                type="button"
                onClick={() => setSwitcherOpen((v) => !v)}
                className="inline-flex min-h-[40px] items-center gap-2 rounded-xl border border-slate-200 bg-slate-50 px-3 text-xs font-semibold text-slate-900 hover:bg-slate-100 cursor-pointer"
              >
                <span
                  className="h-3 w-3 rounded-full shrink-0"
                  style={{
                    backgroundColor: focusedCalendarId
                      ? calendarById.get(focusedCalendarId)?.color_hex ?? '#2ECC71'
                      : '#2ECC71',
                  }}
                />
                <span className="max-w-[160px] truncate">{activeCalendarLabel}</span>
                <ChevronDown className="h-3.5 w-3.5 text-slate-500" />
              </button>

              {switcherOpen && (
                <div className="absolute left-0 top-11 z-30 w-80 rounded-2xl border border-slate-200 bg-white p-3 shadow-xl space-y-2.5">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <span className="text-xs font-semibold text-slate-800">
                      Calendars (Switch &amp; Include)
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setFocusedCalendarId(null);
                        setSwitcherOpen(false);
                      }}
                      className={`rounded-md px-2 py-1 text-[11px] font-medium cursor-pointer ${
                        focusedCalendarId === null
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                      }`}
                    >
                      Show All Included
                    </button>
                  </div>

                  <ul className="max-h-64 overflow-y-auto space-y-1.5">
                    {calendars.map((cal) => {
                      const isFocused = focusedCalendarId === cal.id;
                      const count = calendarEventCounts.get(cal.id) ?? 0;
                      const syncing = syncingCalId === cal.id;
                      return (
                        <li
                          key={cal.id}
                          className={`rounded-xl border p-2 transition-colors ${
                            isFocused
                              ? 'border-slate-900 bg-slate-50'
                              : 'border-slate-100 bg-white hover:bg-slate-50/70'
                          }`}
                        >
                          <div className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              aria-label={`Include ${cal.name} in calendar view`}
                              checked={cal.visible}
                              onChange={() => void handleToggleCalendarVisible(cal)}
                              className="h-4 w-4 rounded border-slate-300 text-emerald-600 cursor-pointer"
                            />
                            <button
                              type="button"
                              onClick={() => {
                                setFocusedCalendarId(isFocused ? null : cal.id);
                                setSwitcherOpen(false);
                              }}
                              className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                            >
                              <span
                                className="h-3 w-3 shrink-0 rounded-full"
                                style={{ backgroundColor: cal.color_hex }}
                              />
                              <span className="truncate text-xs font-semibold text-slate-900">
                                {cal.name}
                              </span>
                              <span className="ml-auto font-mono text-[11px] text-slate-400 tabular-nums">
                                {count}
                              </span>
                            </button>
                          </div>

                          <div className="mt-1.5 flex items-center justify-between gap-2 pl-6 text-[11px] text-slate-500">
                            <span className="truncate">
                              {cal.kind === 'radicale' ? 'Radicale CalDAV' : 'Local SQLite'}
                            </span>
                            <div className="flex items-center gap-1.5 shrink-0">
                              {cal.kind === 'radicale' && cal.radicale_url && (
                                <button
                                  type="button"
                                  disabled={syncing}
                                  onClick={() => void handleSyncRadicale(cal, 'import')}
                                  title="Import events from remote calendar (safe, read-only to remote)"
                                  className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100 cursor-pointer"
                                >
                                  <RefreshCw className={`h-3 w-3 ${syncing ? 'animate-spin' : ''}`} />
                                  Sync
                                </button>
                              )}
                              <a
                                href={getCalendarExportUrl(cal.id)}
                                download
                                className="inline-flex items-center gap-1 rounded-md border border-slate-200 bg-white px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:bg-slate-100"
                              >
                                <Download className="h-3 w-3" />
                                .ics
                              </a>
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>

                  <button
                    type="button"
                    onClick={() => {
                      setSwitcherOpen(false);
                      onOpenSettings();
                    }}
                    className="flex w-full min-h-[36px] items-center justify-center gap-1.5 rounded-xl border border-slate-200 bg-slate-50 text-xs font-medium text-slate-800 hover:bg-slate-100 cursor-pointer"
                  >
                    <Settings2 className="h-3.5 w-3.5" />
                    Register Radicale &amp; Manage Calendars
                  </button>
                </div>
              )}
            </div>

            {/* Period Navigation */}
            <div className="flex items-center gap-1">
              <button
                type="button"
                aria-label="Previous period"
                onClick={() => handleShiftPeriod(-1)}
                className="flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <ChevronLeft className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setAnchorDate(new Date())}
                className="min-h-[38px] rounded-lg border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                Today
              </button>
              <button
                type="button"
                aria-label="Next period"
                onClick={() => handleShiftPeriod(1)}
                className="flex min-h-[38px] min-w-[38px] items-center justify-center rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                <ChevronRight className="h-4 w-4" />
              </button>
            </div>

            <h1 className="text-base sm:text-lg font-bold tracking-tight text-slate-900 tabular-nums">
              {viewMode === 'month'
                ? monthTitle
                : viewMode === 'week'
                  ? `${weekDays[0].label} — ${weekDays[6].label}`
                  : viewMode === 'day'
                    ? formatLocalDateShort(anchorDate.toISOString(), timezone)
                    : 'Tiered Overview'}
            </h1>
          </div>

          {/* View Switcher & New Event */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-xl bg-slate-100 p-1">
              {(
                [
                  { id: 'month', label: 'Month' },
                  { id: 'week', label: 'Week' },
                  { id: 'day', label: 'Day' },
                  { id: 'agenda', label: 'Overview' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setViewMode(tab.id)}
                  className={`min-h-[34px] rounded-lg px-3 text-xs font-semibold transition-colors whitespace-nowrap cursor-pointer ${
                    viewMode === tab.id
                      ? 'bg-white text-slate-900 shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => onCreateNew(isoFromDateKeyAndHour(selectedDayKey, 12), defaultCreateCalId)}
              className="inline-flex min-h-[40px] items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 text-xs font-semibold text-white hover:bg-emerald-700 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <Plus className="h-4 w-4" />
              New Event
            </button>
          </div>
        </div>

        {/* Quick TimeTree Calendar Inclusion Chips & Tier Filter */}
        <div className="flex flex-wrap items-center justify-between gap-2.5 border-t border-slate-100 pt-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {calendars.map((cal) => {
              const included = focusedCalendarId ? focusedCalendarId === cal.id : cal.visible;
              return (
                <button
                  key={cal.id}
                  type="button"
                  onClick={() => {
                    if (focusedCalendarId) {
                      setFocusedCalendarId(cal.id);
                    } else {
                      void handleToggleCalendarVisible(cal);
                    }
                  }}
                  title={
                    focusedCalendarId
                      ? `Switch focus to ${cal.name}`
                      : included
                        ? `Exclude ${cal.name} from view`
                        : `Include ${cal.name} in view`
                  }
                  className={`inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition-colors cursor-pointer ${
                    included
                      ? 'border-slate-300 bg-white text-slate-900 shadow-2xs'
                      : 'border-slate-200 bg-slate-50 text-slate-400'
                  }`}
                >
                  <span
                    className="flex h-3.5 w-3.5 items-center justify-center rounded-sm text-white"
                    style={{ backgroundColor: included ? cal.color_hex : '#CBD5E1' }}
                  >
                    {included && <Check className="h-2.5 w-2.5 stroke-[3]" />}
                  </span>
                  <span>{cal.name}</span>
                  {cal.kind === 'radicale' && (
                    <span className="text-[10px] font-mono text-slate-400">DAV</span>
                  )}
                </button>
              );
            })}
            {focusedCalendarId && (
              <button
                type="button"
                onClick={() => setFocusedCalendarId(null)}
                className="min-h-[30px] rounded-lg border border-slate-200 bg-slate-100 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-200 cursor-pointer"
              >
                Exit single-calendar view
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-lg bg-slate-100 p-0.5">
              {(['all', 'deadline', 'important', 'possibility'] as const).map((t) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setTierFilter(t)}
                  className={`min-h-[28px] rounded-md px-2 text-[11px] font-medium capitalize transition-colors cursor-pointer ${
                    tierFilter === t
                      ? 'bg-white text-slate-900 shadow-2xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {t}
                </button>
              ))}
            </div>

            {viewMode === 'agenda' && (
              <button
                type="button"
                onClick={() => setRespectLookahead((v) => !v)}
                className="inline-flex min-h-[30px] items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 text-[11px] font-medium text-slate-700 hover:bg-slate-50 cursor-pointer"
              >
                {respectLookahead ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                {respectLookahead ? `Tier rules (${hiddenFutureCount} hidden)` : 'Showing all'}
              </button>
            )}
          </div>
        </div>

        {/* Linked Category & Color Filter Strip */}
        <div className="flex flex-wrap items-center gap-1.5 border-t border-slate-100 pt-2">
          <span className="text-[11px] font-medium text-slate-500 mr-1">Categories:</span>
          <button
            type="button"
            onClick={() => setCategoryFilter('all')}
            className={`min-h-[26px] rounded-md border px-2 text-[11px] font-medium transition-colors cursor-pointer ${
              categoryFilter === 'all'
                ? 'border-slate-900 bg-slate-900 text-white'
                : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
            }`}
          >
            All
          </button>
          {availableCategories.map(([catKey, hex]) => {
            const active = categoryFilter === catKey;
            return (
              <button
                key={catKey}
                type="button"
                onClick={() => setCategoryFilter(active ? 'all' : catKey)}
                className={`inline-flex min-h-[26px] items-center gap-1.5 rounded-md border px-2 text-[11px] font-medium capitalize transition-colors cursor-pointer ${
                  active
                    ? 'border-slate-900 bg-slate-900 text-white'
                    : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                }`}
              >
                <span
                  className="h-2 w-2 rounded-full shrink-0"
                  style={{ backgroundColor: hex }}
                />
                {catKey}
              </button>
            );
          })}
        </div>

        {calNotice && (
          <div className="rounded-xl bg-slate-900 px-3 py-2 text-xs text-white flex items-center justify-between">
            <span>{calNotice}</span>
            <button
              type="button"
              onClick={() => setCalNotice(null)}
              className="text-slate-300 hover:text-white text-[11px] cursor-pointer"
            >
              Dismiss
            </button>
          </div>
        )}
      </div>

      {/* Main Calendar Surface */}
      {loading ? (
        <div className="h-96 rounded-2xl border border-slate-200 bg-white animate-pulse" />
      ) : viewMode === 'month' ? (
        <div className="space-y-4">
          {/* TimeTree Month Grid with Multi-Day Spanning Bars */}
          <div className="rounded-2xl border border-slate-200 bg-white shadow-2xs">
            {/* Weekday Column Header */}
            <div className="grid grid-cols-7 rounded-t-2xl border-b border-slate-200 bg-slate-50/80">
              {WEEKDAY_NAMES.map((dayName, idx) => (
                <div
                  key={dayName}
                  className={`py-2 text-center text-[11px] font-semibold uppercase tracking-wider ${
                    idx >= 5 ? 'text-rose-500' : 'text-slate-500'
                  }`}
                >
                  {dayName}
                </div>
              ))}
            </div>

            {/* Week Rows */}
            <div className="divide-y divide-slate-200">
              {monthMatrix.map((week, weekIdx) => {
                const { segments, laneCount } = layoutWeekSpanningSegments(
                  week,
                  filteredEvents,
                  timezone
                );
                const visibleSegments = segments.filter((s) => s.lane < MAX_MONTH_LANES);
                const renderedLanes = Math.max(Math.min(laneCount, MAX_MONTH_LANES), 2);
                const overflowByCol = Array.from({ length: 7 }, (_, col) => {
                  return segments.filter(
                    (s) => s.lane >= MAX_MONTH_LANES && col >= s.startCol && col < s.startCol + s.spanCols
                  ).length;
                });
                const isLastWeek = weekIdx === monthMatrix.length - 1;
                const expandedColIdx =
                  !draggingEventId && hoveredOverflowDateKey
                    ? week.findIndex(
                        (d, idx) => d.dateKey === hoveredOverflowDateKey && overflowByCol[idx] > 0
                      )
                    : -1;
                const expandedDay = expandedColIdx >= 0 ? week[expandedColIdx] : null;
                const expandedDaySegments = expandedDay
                  ? segments.filter(
                      (s) => expandedColIdx >= s.startCol && expandedColIdx < s.startCol + s.spanCols
                    )
                  : [];

                return (
                  <div
                    key={week[0].dateKey}
                    onMouseLeave={() => {
                      if (expandedColIdx >= 0) {
                        setHoveredOverflowDateKey(null);
                      }
                    }}
                    className={`relative min-h-[112px] sm:min-h-[132px] ${
                      expandedColIdx >= 0 ? 'z-20' : 'z-0'
                    }`}
                  >
                    {/* Background 7-Day Cells */}
                    <div className="grid grid-cols-7 h-full min-h-[112px] sm:min-h-[132px] divide-x divide-slate-100">
                      {week.map((day, colIdx) => {
                        const isSelected = day.dateKey === selectedDayKey;
                        const overflowCount = overflowByCol[colIdx];
                        const isDropTarget = dropTargetDayKey === day.dateKey;
                        const cornerClass = isLastWeek
                          ? colIdx === 0
                            ? 'rounded-bl-2xl'
                            : colIdx === 6
                              ? 'rounded-br-2xl'
                              : ''
                          : '';

                        return (
                          <div
                            key={day.dateKey}
                            onClick={() => setAnchorDate(new Date(`${day.dateKey}T12:00:00Z`))}
                            onMouseEnter={() => {
                              if (!draggingEventId) {
                                setHoveredOverflowDateKey(overflowCount > 0 ? day.dateKey : null);
                              }
                            }}
                            onDragOver={(e) => {
                              if (!draggingEventId) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = 'move';
                              if (dropTargetDayKey !== day.dateKey) {
                                setDropTargetDayKey(day.dateKey);
                              }
                            }}
                            onDragLeave={() => {
                              if (dropTargetDayKey === day.dateKey) {
                                setDropTargetDayKey(null);
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const id = e.dataTransfer.getData('text/plain') || draggingEventId;
                              if (id) {
                                void handleRescheduleDrop(id, { dateKey: day.dateKey });
                              }
                            }}
                            className={`group flex flex-col justify-between p-1.5 transition-colors cursor-pointer ${cornerClass} ${
                              isDropTarget
                                ? 'bg-emerald-50/80 ring-2 ring-inset ring-emerald-500'
                                : !day.inCurrentMonth
                                  ? 'bg-slate-50/70'
                                  : isSelected
                                    ? 'bg-emerald-50/50'
                                    : 'bg-white hover:bg-slate-50/60'
                            }`}
                          >
                            <div className="flex items-center justify-between">
                              <span
                                className={`inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-xs font-semibold tabular-nums ${
                                  day.isToday
                                    ? 'bg-emerald-600 text-white'
                                    : isSelected
                                      ? 'ring-2 ring-slate-900 text-slate-900'
                                      : day.inCurrentMonth
                                        ? colIdx >= 5
                                          ? 'text-rose-600'
                                          : 'text-slate-800'
                                        : 'text-slate-400'
                                }`}
                              >
                                {day.dayNumber}
                              </span>
                              <button
                                type="button"
                                aria-label={`Add event on ${day.dateKey}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onCreateNew(
                                    isoFromDateKeyAndHour(day.dateKey, 12),
                                    defaultCreateCalId
                                  );
                                }}
                                className="opacity-0 group-hover:opacity-100 focus:opacity-100 flex h-5 w-5 items-center justify-center rounded text-slate-400 hover:bg-slate-200 hover:text-slate-800 cursor-pointer"
                              >
                                <Plus className="h-3 w-3" />
                              </button>
                            </div>

                            {/* Reserve vertical space under day header for spanning lanes */}
                            <div style={{ height: `${renderedLanes * 22 + (overflowCount > 0 ? 18 : 4)}px` }} />

                            {overflowCount > 0 && (
                              <div className="text-[10px] font-semibold text-slate-500 pl-0.5 tabular-nums">
                                +{overflowCount} more
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {/* Foreground Spanning Event Bars Overlay (CSS Grid Columns 1..7) */}
                    <div
                      className="pointer-events-none absolute inset-x-0 top-8 z-10 grid grid-cols-7 gap-y-1 px-0.5"
                      style={{ gridAutoRows: '20px' }}
                    >
                      {visibleSegments.map((seg) => {
                        const textColor = getContrastTextColor(seg.event.color_hex);
                        const timeLabel =
                          !seg.isMultiDay && !seg.event.all_day
                            ? `${formatLocalTime(seg.event.start_at, timezone)} `
                            : '';

                        const radiusClass = `${
                          seg.continuesFromPrevWeek ? 'rounded-l-none' : 'rounded-l-md'
                        } ${seg.continuesToNextWeek ? 'rounded-r-none' : 'rounded-r-md'}`;

                        return (
                          <button
                            key={`${weekIdx}-${seg.event.id}`}
                            type="button"
                            draggable
                            onDragStart={(e) => handleEventDragStart(e, seg.event)}
                            onDragEnd={clearDragState}
                            onMouseMove={(e) => {
                              if (draggingEventId) return;
                              const rowEl = e.currentTarget.parentElement;
                              if (!rowEl) return;
                              const rect = rowEl.getBoundingClientRect();
                              const col = Math.min(
                                6,
                                Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * 7))
                              );
                              setHoveredOverflowDateKey(
                                overflowByCol[col] > 0 ? week[col].dateKey : null
                              );
                            }}
                            onClick={(e) => {
                              e.stopPropagation();
                              onSelectEvent(seg.event);
                            }}
                            title={`${seg.event.title}${seg.event.venue ? ` · ${seg.event.venue}` : ''} (Drag to reschedule)`}
                            style={{
                              gridColumn: `${seg.startCol + 1} / span ${seg.spanCols}`,
                              gridRow: `${seg.lane + 1}`,
                              backgroundColor: seg.event.color_hex,
                              color: textColor,
                            }}
                            className={`pointer-events-auto mx-0.5 flex h-5 items-center gap-1 overflow-hidden px-1.5 text-left text-[11px] font-semibold shadow-2xs transition-opacity hover:opacity-90 cursor-grab active:cursor-grabbing ${radiusClass} ${
                              draggingEventId === seg.event.id ? 'opacity-40' : ''
                            }`}
                          >
                            {seg.continuesFromPrevWeek && (
                              <span className="shrink-0 opacity-80">‹</span>
                            )}
                            <span className="truncate">
                              {timeLabel}
                              {seg.event.title}
                            </span>
                            {seg.continuesToNextWeek && (
                              <span className="ml-auto shrink-0 opacity-80">›</span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {/* Hover-Extended Overflow Day Cell (extends downwards to show all events) */}
                    {expandedDay && (
                      <div
                        onClick={() => setAnchorDate(new Date(`${expandedDay.dateKey}T12:00:00Z`))}
                        onMouseLeave={() => setHoveredOverflowDateKey(null)}
                        style={{
                          left: `${(expandedColIdx / 7) * 100}%`,
                          width: `${100 / 7}%`,
                        }}
                        className="absolute top-0 z-30 min-h-full rounded-xl border border-slate-300 bg-white p-1.5 shadow-xl ring-1 ring-slate-900/5 flex flex-col gap-1 cursor-pointer"
                      >
                        <div className="flex items-center justify-between mb-0.5">
                          <span
                            className={`inline-flex h-6 min-w-6 items-center justify-center rounded-full px-1 text-xs font-semibold tabular-nums ${
                              expandedDay.isToday
                                ? 'bg-emerald-600 text-white'
                                : expandedDay.dateKey === selectedDayKey
                                  ? 'ring-2 ring-slate-900 text-slate-900'
                                  : expandedDay.inCurrentMonth
                                    ? expandedColIdx >= 5
                                      ? 'text-rose-600'
                                      : 'text-slate-800'
                                    : 'text-slate-400'
                            }`}
                          >
                            {expandedDay.dayNumber}
                          </span>
                          <button
                            type="button"
                            aria-label={`Add event on ${expandedDay.dateKey}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              onCreateNew(
                                isoFromDateKeyAndHour(expandedDay.dateKey, 12),
                                defaultCreateCalId
                              );
                            }}
                            className="flex h-5 w-5 items-center justify-center rounded text-slate-500 hover:bg-slate-200 hover:text-slate-800 cursor-pointer"
                          >
                            <Plus className="h-3 w-3" />
                          </button>
                        </div>

                        <div className="flex flex-col gap-1 pb-1">
                          {expandedDaySegments.map((seg) => {
                            const textColor = getContrastTextColor(seg.event.color_hex);
                            const timeLabel =
                              !seg.isMultiDay && !seg.event.all_day
                                ? `${formatLocalTime(seg.event.start_at, timezone)} `
                                : '';
                            return (
                              <button
                                key={`exp-${expandedDay.dateKey}-${seg.event.id}`}
                                type="button"
                                draggable
                                onDragStart={(e) => handleEventDragStart(e, seg.event)}
                                onDragEnd={clearDragState}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onSelectEvent(seg.event);
                                }}
                                title={`${seg.event.title}${seg.event.venue ? ` · ${seg.event.venue}` : ''} (Drag to reschedule)`}
                                style={{
                                  backgroundColor: seg.event.color_hex,
                                  color: textColor,
                                }}
                                className="flex h-5 w-full items-center gap-1 overflow-hidden rounded-md px-1.5 text-left text-[11px] font-semibold shadow-2xs transition-opacity hover:opacity-90 cursor-grab active:cursor-grabbing"
                              >
                                {seg.continuesFromPrevWeek && (
                                  <span className="shrink-0 opacity-80">‹</span>
                                )}
                                <span className="truncate">
                                  {timeLabel}
                                  {seg.event.title}
                                </span>
                                {seg.continuesToNextWeek && (
                                  <span className="ml-auto shrink-0 opacity-80">›</span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* TimeTree Selected Day Details Drawer */}
          <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-2xs">
            <div className="flex items-center justify-between border-b border-slate-100 bg-slate-50/70 px-4 py-3">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  {formatLocalDateShort(`${selectedDayKey}T12:00:00Z`, 'UTC')}
                  {selectedDayKey === todayKey && (
                    <span className="ml-2 rounded-md bg-emerald-600 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                      Today
                    </span>
                  )}
                </h2>
                <p className="text-xs text-slate-500">
                  {selectedDayEvents.length} {selectedDayEvents.length === 1 ? 'event' : 'events'} on
                  this day
                </p>
              </div>
              <button
                type="button"
                onClick={() => onCreateNew(isoFromDateKeyAndHour(selectedDayKey, 12), defaultCreateCalId)}
                className="inline-flex min-h-[36px] items-center gap-1 rounded-xl border border-slate-200 bg-white px-3 text-xs font-semibold text-slate-800 hover:bg-slate-100 cursor-pointer"
              >
                <Plus className="h-3.5 w-3.5" />
                Add on day
              </button>
            </div>

            {selectedDayEvents.length === 0 ? (
              <div className="px-5 py-8 text-center text-xs text-slate-500">
                No visible events for {selectedDayKey}. Click “Add on day” to schedule one.
              </div>
            ) : (
              <ul className="divide-y divide-slate-100">
                {selectedDayEvents.map((ev) => {
                  const { startKey, endKey, isMultiDay } = getEventDateRangeKeys(ev, timezone);
                  const calName = calendarById.get(ev.calendar_id)?.name ?? 'Personal';
                  return (
                    <li key={ev.id}>
                      <button
                        type="button"
                        onClick={() => onSelectEvent(ev)}
                        className="flex w-full items-start gap-3.5 px-4 py-3 text-left hover:bg-slate-50 transition-colors cursor-pointer"
                      >
                        <span
                          className="mt-0.5 w-1.5 self-stretch rounded-full shrink-0"
                          style={{ backgroundColor: ev.color_hex }}
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span className="font-semibold text-sm text-slate-900 truncate">
                              {ev.title}
                            </span>
                            <span className="font-mono text-xs text-slate-500 tabular-nums shrink-0">
                              {isMultiDay
                                ? `${startKey} → ${endKey}`
                                : ev.all_day
                                  ? 'All day'
                                  : ev.end_at
                                    ? `${formatLocalTime(ev.start_at, timezone)}–${formatLocalTime(ev.end_at, timezone)}`
                                    : formatLocalTime(ev.start_at, timezone)}
                            </span>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                            <span className="font-medium text-slate-700 capitalize">{ev.category}</span>
                            <span aria-hidden="true">·</span>
                            <span>{calName}</span>
                            <span aria-hidden="true">·</span>
                            <span>{TIER_CONFIG[ev.tier].label}</span>
                            {ev.venue && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="truncate">{ev.venue}</span>
                              </>
                            )}
                            {ev.price_eur !== null && (
                              <>
                                <span aria-hidden="true">·</span>
                                <span className="tabular-nums">
                                  {ev.price_eur === 0 ? 'Free' : `${ev.price_eur} €`}
                                </span>
                              </>
                            )}
                          </div>
                          {ev.description && (
                            <p className="mt-1 text-xs text-slate-600 line-clamp-2">{ev.description}</p>
                          )}
                        </div>
                      </button>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        </div>
      ) : viewMode === 'week' ? (
        /* TimeTree Week Grid: Multi-day Spanning Track + 7-Day Hourly Grid */
        <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xs">
          <div className="overflow-x-auto">
            <div className="min-w-[740px]">
              {/* 7-Day Header */}
              <div className="grid grid-cols-[56px_1fr] border-b border-slate-200 bg-slate-50/80">
                <div className="border-r border-slate-200 p-2 text-[10px] font-semibold uppercase text-slate-400 flex items-end justify-center">
                  All day
                </div>
                <div className="grid grid-cols-7 divide-x divide-slate-200">
                  {weekDays.map((day) => {
                    const isSelected = day.dateKey === selectedDayKey;
                    const isAllDayDrop = dropTargetDayKey === `allday-${day.dateKey}`;
                    return (
                      <button
                        key={day.dateKey}
                        type="button"
                        onClick={() => setAnchorDate(new Date(`${day.dateKey}T12:00:00Z`))}
                        onDragOver={(e) => {
                          if (!draggingEventId) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          if (dropTargetDayKey !== `allday-${day.dateKey}`) {
                            setDropTargetDayKey(`allday-${day.dateKey}`);
                          }
                        }}
                        onDragLeave={() => {
                          if (dropTargetDayKey === `allday-${day.dateKey}`) {
                            setDropTargetDayKey(null);
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const id = e.dataTransfer.getData('text/plain') || draggingEventId;
                          if (id) {
                            void handleRescheduleDrop(id, {
                              dateKey: day.dateKey,
                              forceAllDay: true,
                            });
                          }
                        }}
                        className={`flex flex-col items-center py-2 transition-colors cursor-pointer ${
                          isAllDayDrop
                            ? 'bg-emerald-100/80 ring-2 ring-inset ring-emerald-500'
                            : isSelected
                              ? 'bg-emerald-50/60'
                              : 'hover:bg-slate-100/70'
                        }`}
                      >
                        <span className="text-[11px] font-medium text-slate-500">{day.weekday}</span>
                        <span
                          className={`mt-0.5 inline-flex h-7 w-7 items-center justify-center rounded-full text-xs font-bold tabular-nums ${
                            day.isToday
                              ? 'bg-emerald-600 text-white'
                              : isSelected
                                ? 'bg-slate-900 text-white'
                                : 'text-slate-900'
                          }`}
                        >
                          {day.dayNum}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* All-Day / Multi-Day Spanning Track */}
              {weekSpanLayout.segments.length > 0 && (
                <div className="grid grid-cols-[56px_1fr] border-b border-slate-200 bg-slate-50/40">
                  <div className="border-r border-slate-200 px-1 py-2 text-center text-[10px] font-medium text-slate-400">
                    Span
                  </div>
                  <div
                    className="grid grid-cols-7 gap-y-1 p-1.5"
                    style={{ gridAutoRows: '22px' }}
                  >
                    {weekSpanLayout.segments.map((seg) => {
                      const textColor = getContrastTextColor(seg.event.color_hex);
                      return (
                        <button
                          key={`wspan-${seg.event.id}`}
                          type="button"
                          draggable
                          onDragStart={(e) => handleEventDragStart(e, seg.event)}
                          onDragEnd={clearDragState}
                          onClick={() => onSelectEvent(seg.event)}
                          title={`${seg.event.title} (Drag to reschedule)`}
                          style={{
                            gridColumn: `${seg.startCol + 1} / span ${seg.spanCols}`,
                            gridRow: `${seg.lane + 1}`,
                            backgroundColor: seg.event.color_hex,
                            color: textColor,
                          }}
                          className={`mx-0.5 flex h-[22px] items-center gap-1 overflow-hidden px-2 text-left text-[11px] font-semibold cursor-grab active:cursor-grabbing hover:opacity-90 ${
                            seg.continuesFromPrevWeek ? 'rounded-l-none' : 'rounded-l-md'
                          } ${seg.continuesToNextWeek ? 'rounded-r-none' : 'rounded-r-md'} ${
                            draggingEventId === seg.event.id ? 'opacity-40' : ''
                          }`}
                        >
                          <span className="truncate">{seg.event.title}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Hourly Timed Grid (06:00 - 23:00) */}
              <div className="grid grid-cols-[56px_1fr] max-h-[600px] overflow-y-auto">
                {/* Hour Labels */}
                <div className="border-r border-slate-200 bg-slate-50/40 divide-y divide-slate-100">
                  {HOURS.map((h) => (
                    <div
                      key={h}
                      className="h-14 pr-2 pt-1 text-right font-mono text-[11px] text-slate-400 tabular-nums"
                    >
                      {String(h).padStart(2, '0')}:00
                    </div>
                  ))}
                </div>

                {/* 7 Day Columns */}
                <div className="grid grid-cols-7 divide-x divide-slate-200">
                  {weekDays.map((day) => {
                    const timedForDay = filteredEvents.filter((ev) => {
                      const { startKey, isMultiDay } = getEventDateRangeKeys(ev, timezone);
                      return !ev.all_day && !isMultiDay && startKey === day.dateKey;
                    });
                    const placements = layoutTimedDayColumns(timedForDay, timezone);
                    const previewHere =
                      dropTimePreview?.dateKey === day.dateKey ? dropTimePreview : null;

                    return (
                      <div
                        key={day.dateKey}
                        onDragOver={(e) => {
                          if (!draggingEventId) return;
                          e.preventDefault();
                          e.dataTransfer.dropEffect = 'move';
                          const slot = computeSnappedSlotFromEvent(e, 56);
                          setDropTimePreview({ dateKey: day.dateKey, ...slot });
                        }}
                        onDragLeave={(e) => {
                          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                            if (dropTimePreview?.dateKey === day.dateKey) {
                              setDropTimePreview(null);
                            }
                          }
                        }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const id = e.dataTransfer.getData('text/plain') || draggingEventId;
                          const slot = computeSnappedSlotFromEvent(e, 56);
                          if (id) {
                            void handleRescheduleDrop(id, {
                              dateKey: day.dateKey,
                              hour: slot.hour,
                              minute: slot.minute,
                            });
                          }
                        }}
                        className="relative divide-y divide-slate-100"
                      >
                        {HOURS.map((h) => (
                          <div
                            key={h}
                            onClick={() =>
                              onCreateNew(
                                isoFromDateKeyAndHour(day.dateKey, h),
                                defaultCreateCalId
                              )
                            }
                            title={`Create event on ${day.dateKey} at ${String(h).padStart(2, '0')}:00`}
                            className="h-14 hover:bg-emerald-50/40 transition-colors cursor-pointer"
                          />
                        ))}

                        {previewHere && (
                          <div
                            style={{ top: `${previewHere.topPx}px` }}
                            className="pointer-events-none absolute inset-x-0 z-20 border-t-2 border-emerald-600"
                          >
                            <span className="ml-1 inline-block -translate-y-1/2 rounded bg-emerald-600 px-1 py-0.5 font-mono text-[10px] font-semibold text-white shadow-xs">
                              {String(previewHere.hour).padStart(2, '0')}:
                              {String(previewHere.minute).padStart(2, '0')}
                            </span>
                          </div>
                        )}

                        {placements.map((p) => {
                          const ev = p.event;
                          const topPx = (p.startMinFrom6 / 60) * 56;
                          const heightPx = Math.max(24, (p.durationMin / 60) * 56);
                          const textColor = getContrastTextColor(ev.color_hex);
                          const leftPct = (p.colIndex / p.colCount) * 100;
                          const widthPct = (p.colSpan / p.colCount) * 100;

                          return (
                            <button
                              key={ev.id}
                              type="button"
                              draggable
                              onDragStart={(e) => handleEventDragStart(e, ev)}
                              onDragEnd={clearDragState}
                              onClick={(e) => {
                                e.stopPropagation();
                                onSelectEvent(ev);
                              }}
                              title={`${ev.title} (${formatLocalTime(ev.start_at, timezone)}) · Drag to reschedule`}
                              style={{
                                top: `${topPx}px`,
                                height: `${heightPx}px`,
                                left: `calc(${leftPct}% + 2px)`,
                                width: `calc(${widthPct}% - 4px)`,
                                backgroundColor: ev.color_hex,
                                color: textColor,
                              }}
                              className={`absolute z-10 overflow-hidden rounded-lg border border-white/25 px-1.5 py-1 text-left shadow-xs hover:opacity-95 cursor-grab active:cursor-grabbing ${
                                draggingEventId === ev.id ? 'opacity-40' : ''
                              }`}
                            >
                              <div className="font-mono text-[10px] opacity-90 leading-tight tabular-nums truncate">
                                {formatLocalTime(ev.start_at, timezone)}
                              </div>
                              <div className="text-[11px] font-semibold leading-tight truncate">
                                {ev.title}
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      ) : viewMode === 'day' ? (
        /* TimeTree Day Timeline View */
        <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-2xs">
          {/* All-Day / Multi-Day Banner */}
          {dayAllDayEvents.length > 0 && (
            <div className="border-b border-slate-200 bg-slate-50/70 p-3 space-y-1.5">
              <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                All-Day &amp; Multi-Day
              </div>
              <div className="space-y-1.5">
                {dayAllDayEvents.map((ev) => {
                  const { startKey, endKey, isMultiDay } = getEventDateRangeKeys(ev, timezone);
                  const textColor = getContrastTextColor(ev.color_hex);
                  return (
                    <button
                      key={ev.id}
                      type="button"
                      draggable
                      onDragStart={(e) => handleEventDragStart(e, ev)}
                      onDragEnd={clearDragState}
                      onClick={() => onSelectEvent(ev)}
                      title={`${ev.title} (Drag to hourly timeline to schedule a time)`}
                      style={{ backgroundColor: ev.color_hex, color: textColor }}
                      className={`flex w-full items-center justify-between gap-3 rounded-xl px-3.5 py-2 text-left text-xs font-semibold shadow-2xs hover:opacity-95 cursor-grab active:cursor-grabbing ${
                        draggingEventId === ev.id ? 'opacity-40' : ''
                      }`}
                    >
                      <span className="truncate">{ev.title}</span>
                      <span className="font-mono text-[11px] opacity-90 shrink-0 tabular-nums">
                        {isMultiDay ? `${startKey} → ${endKey}` : 'All day'}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {/* Hourly Rows */}
          <div className="grid grid-cols-[64px_1fr] max-h-[620px] overflow-y-auto">
            <div className="border-r border-slate-200 bg-slate-50/40 divide-y divide-slate-100">
              {HOURS.map((h) => (
                <div
                  key={h}
                  className="h-16 pr-2.5 pt-1 text-right font-mono text-xs text-slate-400 tabular-nums"
                >
                  {String(h).padStart(2, '0')}:00
                </div>
              ))}
            </div>

            <div
              onDragOver={(e) => {
                if (!draggingEventId) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = 'move';
                const slot = computeSnappedSlotFromEvent(e, 64);
                setDropTimePreview({ dateKey: selectedDayKey, ...slot });
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  if (dropTimePreview?.dateKey === selectedDayKey) {
                    setDropTimePreview(null);
                  }
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                const id = e.dataTransfer.getData('text/plain') || draggingEventId;
                const slot = computeSnappedSlotFromEvent(e, 64);
                if (id) {
                  void handleRescheduleDrop(id, {
                    dateKey: selectedDayKey,
                    hour: slot.hour,
                    minute: slot.minute,
                  });
                }
              }}
              className="relative divide-y divide-slate-100"
            >
              {HOURS.map((h) => (
                <div
                  key={h}
                  onClick={() =>
                    onCreateNew(isoFromDateKeyAndHour(selectedDayKey, h), defaultCreateCalId)
                  }
                  className="h-16 px-3 flex items-center text-xs text-transparent hover:text-slate-400 hover:bg-emerald-50/40 transition-colors cursor-pointer"
                >
                  + Add at {String(h).padStart(2, '0')}:00
                </div>
              ))}

              {dropTimePreview?.dateKey === selectedDayKey && (
                <div
                  style={{ top: `${dropTimePreview.topPx}px` }}
                  className="pointer-events-none absolute inset-x-0 z-20 border-t-2 border-emerald-600"
                >
                  <span className="ml-2 inline-block -translate-y-1/2 rounded bg-emerald-600 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white shadow-xs">
                    {String(dropTimePreview.hour).padStart(2, '0')}:
                    {String(dropTimePreview.minute).padStart(2, '0')}
                  </span>
                </div>
              )}

              {dayTimedPlacements.map((p) => {
                const ev = p.event;
                const topPx = (p.startMinFrom6 / 60) * 64;
                const heightPx = Math.max(38, (p.durationMin / 60) * 64);
                const textColor = getContrastTextColor(ev.color_hex);
                const calName = calendarById.get(ev.calendar_id)?.name ?? 'Personal';
                const leftPct = (p.colIndex / p.colCount) * 100;
                const widthPct = (p.colSpan / p.colCount) * 100;

                return (
                  <button
                    key={ev.id}
                    type="button"
                    draggable
                    onDragStart={(e) => handleEventDragStart(e, ev)}
                    onDragEnd={clearDragState}
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectEvent(ev);
                    }}
                    title={`${ev.title} (Drag to reschedule)`}
                    style={{
                      top: `${topPx}px`,
                      height: `${heightPx}px`,
                      left: `calc(${leftPct}% + 6px)`,
                      width: `calc(${widthPct}% - 12px)`,
                      backgroundColor: ev.color_hex,
                      color: textColor,
                    }}
                    className={`absolute z-10 flex flex-col justify-center overflow-hidden rounded-xl border border-white/25 px-3 py-1.5 text-left shadow-sm hover:opacity-95 cursor-grab active:cursor-grabbing ${
                      draggingEventId === ev.id ? 'opacity-40' : ''
                    }`}
                  >
                    <div className="flex items-baseline justify-between gap-2">
                      <span className="font-semibold text-sm truncate">{ev.title}</span>
                      <span className="font-mono text-xs opacity-90 shrink-0 tabular-nums">
                        {ev.end_at
                          ? `${formatLocalTime(ev.start_at, timezone)}–${formatLocalTime(ev.end_at, timezone)}`
                          : formatLocalTime(ev.start_at, timezone)}
                      </span>
                    </div>
                    <div className="text-[11px] opacity-90 truncate">
                      {calName}
                      {ev.venue ? ` · ${ev.venue}` : ''}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      ) : (
        /* Overview (Tiered Visibility Agenda View) */
        <div className="rounded-2xl border border-slate-200 bg-white overflow-hidden shadow-2xs">
          {filteredEvents.length === 0 ? (
            <div className="flex flex-col items-center justify-center px-6 py-16 text-center">
              <CalendarIcon className="h-8 w-8 text-slate-400" />
              <h2 className="mt-3 text-base font-semibold text-slate-900">No visible events</h2>
              <p className="mt-1 max-w-sm text-sm text-slate-600">
                Create an event, include more calendars, or toggle hidden future events.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-slate-100">
              {filteredEvents.map((ev) => {
                const daysUntil = diffCalendarDays(ev.start_at, new Date(), timezone);
                const { startKey, endKey, isMultiDay } = getEventDateRangeKeys(ev, timezone);
                const calName = calendarById.get(ev.calendar_id)?.name ?? 'Personal';
                return (
                  <li key={ev.id}>
                    <button
                      type="button"
                      onClick={() => onSelectEvent(ev)}
                      className="flex w-full items-center gap-4 px-5 py-4 text-left hover:bg-slate-50/80 transition-colors cursor-pointer"
                    >
                      <span
                        className="h-4 w-4 shrink-0 rounded-md"
                        style={{ backgroundColor: ev.color_hex }}
                        aria-hidden="true"
                      />
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                          <span className="font-medium text-slate-900 truncate">{ev.title}</span>
                          <span className="font-mono text-xs text-slate-500 tabular-nums shrink-0">
                            {isMultiDay
                              ? `${startKey} → ${endKey}`
                              : `${formatLocalDateShort(ev.start_at, timezone)} · ${
                                  ev.all_day ? 'All day' : formatLocalTime(ev.start_at, timezone)
                                }`}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-slate-500">
                          <span className="font-medium text-slate-700 capitalize">{ev.category}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-slate-700">{calName}</span>
                          <span aria-hidden="true">·</span>
                          <span className="font-medium text-slate-700">
                            {TIER_CONFIG[ev.tier].label}
                          </span>
                          <span aria-hidden="true">·</span>
                          <span className="tabular-nums">
                            {daysUntil === 0
                              ? 'Today'
                              : daysUntil > 0
                                ? `In ${daysUntil}d`
                                : `${Math.abs(daysUntil)}d ago`}
                          </span>
                          {ev.venue && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="truncate">{ev.venue}</span>
                            </>
                          )}
                          {ev.price_eur !== null && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="tabular-nums">
                                {ev.price_eur === 0 ? 'Free' : `${ev.price_eur} €`}
                              </span>
                            </>
                          )}
                        </div>
                        {ev.description && (
                          <p className="mt-1 text-xs text-slate-600 line-clamp-2">{ev.description}</p>
                        )}
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
};
