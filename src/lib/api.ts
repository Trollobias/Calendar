import type {
  AppSettings,
  CalendarCollection,
  CalendarEvent,
  CalendarKind,
  EventSource,
  EventSourceWebsite,
  EventTier,
  ModelStats,
  MorningBriefing,
  ScoredCandidate,
  SwipeDirection,
  SyncStatus,
} from '../shared/types.ts';
import { readCacheSnapshot, writeCacheSnapshot } from './offlineCache.ts';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const resp = await fetch(url, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    throw new Error(typeof data.error === 'string' ? data.error : `Request failed (${resp.status})`);
  }
  return data as T;
}

export interface EventsPayload {
  events: Array<CalendarEvent & { days_until: number; visible_in_overview: boolean }>;
  hidden_future_count: number;
  timezone: string;
}

export async function fetchEvents(overview = false): Promise<EventsPayload> {
  const cacheKey = overview ? 'events_overview' : 'events_all';
  try {
    const data = await requestJson<EventsPayload>(`/api/events?overview=${overview ? 'true' : 'false'}`);
    await writeCacheSnapshot(cacheKey, data);
    return data;
  } catch (err) {
    const cached = await readCacheSnapshot<EventsPayload>(cacheKey);
    if (cached) return cached;
    throw err;
  }
}

export async function createCalendarEvent(input: {
  calendar_id?: string;
  title: string;
  description?: string;
  start_at: string;
  end_at?: string | null;
  all_day?: boolean;
  venue?: string;
  city?: string;
  url?: string;
  category?: string;
  tier: EventTier;
  color_hex?: string;
}): Promise<CalendarEvent> {
  const res = await requestJson<{ event: CalendarEvent }>('/api/events', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.event;
}

export async function updateCalendarEvent(
  id: string,
  patch: Partial<{
    calendar_id: string;
    title: string;
    description: string;
    start_at: string;
    end_at: string | null;
    all_day: boolean;
    venue: string;
    city: string;
    url: string;
    category: string;
    tier: EventTier;
    color_hex: string;
  }>
): Promise<CalendarEvent> {
  const res = await requestJson<{ event: CalendarEvent }>(`/api/events/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return res.event;
}

export async function deleteCalendarEvent(id: string): Promise<void> {
  await requestJson(`/api/events/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function fetchCalendars(): Promise<CalendarCollection[]> {
  try {
    const res = await requestJson<{ calendars: CalendarCollection[] }>('/api/calendars');
    await writeCacheSnapshot('calendars', res.calendars);
    return res.calendars;
  } catch (err) {
    const cached = await readCacheSnapshot<CalendarCollection[]>('calendars');
    if (cached) return cached;
    throw err;
  }
}

export async function createCalendarEntry(input: {
  name: string;
  kind?: CalendarKind;
  color_hex?: string;
  visible?: boolean;
  radicale_url?: string;
  radicale_username?: string;
  radicale_password?: string;
}): Promise<CalendarCollection> {
  const res = await requestJson<{ calendar: CalendarCollection }>('/api/calendars', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.calendar;
}

export async function updateCalendarEntry(
  id: string,
  patch: Partial<{
    name: string;
    kind: CalendarKind;
    color_hex: string;
    visible: boolean;
    radicale_url: string;
    radicale_username: string;
    radicale_password: string;
  }>
): Promise<CalendarCollection> {
  const res = await requestJson<{ calendar: CalendarCollection }>(
    `/api/calendars/${encodeURIComponent(id)}`,
    {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }
  );
  return res.calendar;
}

export async function deleteCalendarEntry(id: string): Promise<void> {
  await requestJson(`/api/calendars/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function syncRadicaleCalendarEntry(
  id: string,
  mode: 'import' | 'export' | 'both' = 'both'
): Promise<{
  result: {
    calendar_id: string;
    mode: 'import' | 'export' | 'both';
    imported: number;
    updated: number;
    exported: number;
    deleted_remote: number;
    status: string;
  };
  calendars: CalendarCollection[];
}> {
  return requestJson(`/api/calendars/${encodeURIComponent(id)}/sync`, {
    method: 'POST',
    body: JSON.stringify({ mode }),
  });
}

export async function importIcsToCalendar(
  id: string,
  ics: string
): Promise<{ summary: { imported: number; updated: number; total_parsed: number } }> {
  return requestJson(`/api/calendars/${encodeURIComponent(id)}/import-ics`, {
    method: 'POST',
    body: JSON.stringify({ ics }),
  });
}

export function getCalendarExportUrl(id: string): string {
  return `/api/calendars/${encodeURIComponent(id)}/export.ics`;
}

export interface DeckPayload {
  deck: ScoredCandidate[];
  model_stats: ModelStats;
}

export async function fetchSwipingDeck(): Promise<DeckPayload> {
  try {
    const data = await requestJson<DeckPayload>('/api/swiping/deck');
    await writeCacheSnapshot('swiping_deck', data);
    return data;
  } catch (err) {
    const cached = await readCacheSnapshot<DeckPayload>('swiping_deck');
    if (cached) return cached;
    throw err;
  }
}

export async function submitSwipe(
  candidateId: string,
  direction: SwipeDirection,
  tier?: EventTier,
  calendarId?: string
): Promise<{
  createdEvent: CalendarEvent | null;
  modelStats: ModelStats;
  remaining_count: number;
  next_candidate?: ScoredCandidate | null;
}> {
  return requestJson('/api/swiping/swipe', {
    method: 'POST',
    body: JSON.stringify({
      candidate_id: candidateId,
      direction,
      tier,
      calendar_id: calendarId,
    }),
  });
}

export async function runScrape(options: {
  city?: string;
  url?: string;
  sources?: EventSource[];
  website_id?: string;
}): Promise<{
  summary: {
    fetched: number;
    inserted: number;
    skipped_duplicates: number;
    sources: string[];
    website_results?: Array<{ id: string; name: string; fetched: number; status: string }>;
  };
  deck: ScoredCandidate[];
  websites?: EventSourceWebsite[];
}> {
  return requestJson('/api/swiping/scrape', {
    method: 'POST',
    body: JSON.stringify(options),
  });
}

export async function fetchWebsites(): Promise<EventSourceWebsite[]> {
  try {
    const res = await requestJson<{ websites: EventSourceWebsite[] }>('/api/websites');
    await writeCacheSnapshot('websites', res.websites);
    return res.websites;
  } catch (err) {
    const cached = await readCacheSnapshot<EventSourceWebsite[]>('websites');
    if (cached) return cached;
    throw err;
  }
}

export async function createWebsiteEntry(input: {
  name: string;
  adapter: EventSourceWebsite['adapter'];
  url?: string;
  town?: string;
  enabled?: boolean;
}): Promise<EventSourceWebsite> {
  const res = await requestJson<{ website: EventSourceWebsite }>('/api/websites', {
    method: 'POST',
    body: JSON.stringify(input),
  });
  return res.website;
}

export async function updateWebsiteEntry(
  id: string,
  patch: Partial<{
    name: string;
    adapter: EventSourceWebsite['adapter'];
    url: string;
    town: string;
    enabled: boolean;
  }>
): Promise<EventSourceWebsite> {
  const res = await requestJson<{ website: EventSourceWebsite }>(`/api/websites/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  return res.website;
}

export async function deleteWebsiteEntry(id: string): Promise<void> {
  await requestJson(`/api/websites/${encodeURIComponent(id)}`, { method: 'DELETE' });
}

export async function retrainModel(): Promise<DeckPayload> {
  return requestJson('/api/swiping/retrain', { method: 'POST' });
}

export interface BriefingPayload {
  briefing: MorningBriefing;
  digest_text: string;
}

export async function fetchMorningBriefing(): Promise<BriefingPayload> {
  try {
    const data = await requestJson<BriefingPayload>('/api/briefing');
    await writeCacheSnapshot('briefing', data);
    return data;
  } catch (err) {
    const cached = await readCacheSnapshot<BriefingPayload>('briefing');
    if (cached) return cached;
    throw err;
  }
}

export async function sendMorningBriefingNow(): Promise<{
  briefing: MorningBriefing;
  delivery: { sent: boolean; channel: string; message: string; preview_text: string };
}> {
  return requestJson('/api/briefing/send', { method: 'POST' });
}

export async function fetchSettings(): Promise<AppSettings> {
  try {
    const res = await requestJson<{ settings: AppSettings }>('/api/settings');
    await writeCacheSnapshot('settings', res.settings);
    return res.settings;
  } catch (err) {
    const cached = await readCacheSnapshot<AppSettings>('settings');
    if (cached) return cached;
    throw err;
  }
}

export async function saveSettings(
  patch: Partial<AppSettings> & { sync_category_events?: boolean }
): Promise<AppSettings> {
  const res = await requestJson<{ settings: AppSettings }>('/api/settings', {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
  await writeCacheSnapshot('settings', res.settings);
  return res.settings;
}

export async function fetchSyncStatus(): Promise<SyncStatus> {
  return requestJson<{ status: SyncStatus }>('/api/sync/status').then((r) => r.status);
}

export async function triggerSync(options: {
  current_ssid?: string;
  force?: boolean;
}): Promise<SyncStatus> {
  return requestJson<{ status: SyncStatus }>('/api/sync/trigger', {
    method: 'POST',
    body: JSON.stringify(options),
  }).then((r) => r.status);
}
