import { timingSafeEqual } from 'node:crypto';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import type { CalendarKind, EventSource, EventSourceWebsite, EventTier, SwipeDirection } from '../shared/types.ts';
import { diffCalendarDays, isEventVisibleInOverview } from '../shared/visibility.ts';
import { buildMorningBriefing, formatBriefingDigestText } from './briefing.ts';
import {
  applyCategoryColorsToEvents,
  createCalendar,
  createEvent,
  createWebsite,
  getCalendarById,
  getEventById,
  getModelState,
  getSettings,
  getWebsiteById,
  listCalendars,
  listEvents,
  listWebsites,
  softDeleteCalendar,
  softDeleteEvent,
  softDeleteWebsite,
  updateCalendar,
  updateEvent,
  updateSettings,
  updateWebsite,
  type SqliteDb,
} from './db.ts';
import { summarizeModelStats } from './model/preferenceModel.ts';
import {
  importIcsEventsToCalendar,
  serializeEventsToIcs,
  syncRadicaleCalendar,
  validateRadicaleUrl,
} from './radicale.ts';
import { runWeeklyScrape } from './scraper/index.ts';
import { validatePublicScrapeUrl } from './scraper/types.ts';
import { getRankedSwipingDeck, recordSwipe, retrainModelFromSwipes } from './swiping.ts';
import {
  getSyncStatus,
  handleSyncExchange,
  triggerHomeWifiSync,
  type SyncExchangeRequest,
} from './sync.ts';
import { deliverMorningBriefing } from './telegram.ts';

const VALID_TIERS: EventTier[] = ['deadline', 'important', 'possibility'];
const VALID_DIRECTIONS: SwipeDirection[] = ['right', 'left'];
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

function verifySyncSecret(req: Request): boolean {
  const expected = process.env.SYNC_SHARED_SECRET;
  if (!expected) return true;
  const auth = req.headers.authorization ?? '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const a = Buffer.from(token);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

export function createApiApp(db: SqliteDb): Express {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({ ok: true, time: new Date().toISOString() });
  });

  app.get('/api/image-proxy', async (req: Request, res: Response) => {
    const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
    if (!rawUrl) {
      res.status(400).json({ error: 'Missing url parameter' });
      return;
    }

    let safeUrl: URL;
    try {
      safeUrl = validatePublicScrapeUrl(rawUrl);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid image URL' });
      return;
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const headers: Record<string, string> = {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
        Referer: `${safeUrl.origin}/`,
      };
      if (safeUrl.hostname.endsWith('wasgehtapp.de')) {
        headers.Cookie = 'JSC=1';
      }

      const upstream = await fetch(safeUrl.toString(), {
        signal: controller.signal,
        headers,
      });
      if (!upstream.ok) {
        res.status(upstream.status).end();
        return;
      }

      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (!contentType.startsWith('image/') || contentType.includes('svg')) {
        res.status(415).end();
        return;
      }

      const buf = Buffer.from(await upstream.arrayBuffer());
      if (buf.byteLength === 0 || buf.byteLength > 5 * 1024 * 1024) {
        res.status(413).end();
        return;
      }

      res.setHeader('Content-Type', contentType.split(';')[0]);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.send(buf);
    } catch {
      res.status(502).end();
    } finally {
      clearTimeout(timeout);
    }
  });

  // ── Calendar Events CRUD ────────────────────────────────────────────────
  app.get('/api/events', (req: Request, res: Response) => {
    const settings = getSettings(db);
    const tz = settings.briefing_timezone || 'Europe/Berlin';
    const now = new Date();
    const enforceOverview = req.query.overview === 'true';
    const tierFilter = typeof req.query.tier === 'string' ? req.query.tier : '';

    const allEvents = listEvents(db, false);
    const enriched = allEvents
      .filter((ev) => {
        if (tierFilter && VALID_TIERS.includes(tierFilter as EventTier) && ev.tier !== tierFilter) {
          return false;
        }
        if (enforceOverview) {
          return isEventVisibleInOverview(ev, now, tz);
        }
        return true;
      })
      .map((ev) => ({
        ...ev,
        days_until: diffCalendarDays(ev.start_at, now, tz),
        visible_in_overview: isEventVisibleInOverview(ev, now, tz),
      }));

    const hiddenFutureCount = allEvents.filter(
      (ev) => !isEventVisibleInOverview(ev, now, tz) && diffCalendarDays(ev.start_at, now, tz) > 0
    ).length;

    res.json({
      events: enriched,
      hidden_future_count: hiddenFutureCount,
      timezone: tz,
    });
  });

  app.post('/api/events', (req: Request, res: Response) => {
    const body = req.body ?? {};
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    const startAt = typeof body.start_at === 'string' ? body.start_at : '';
    if (!title || !startAt || Number.isNaN(Date.parse(startAt))) {
      res.status(400).json({ error: 'Valid title and start_at ISO date are required' });
      return;
    }

    const calendarId =
      typeof body.calendar_id === 'string' && body.calendar_id.trim()
        ? body.calendar_id.trim()
        : 'default-personal';
    const targetCal = getCalendarById(db, calendarId);
    if (!targetCal || targetCal.deleted_at) {
      res.status(400).json({ error: 'Selected calendar does not exist' });
      return;
    }

    const tier: EventTier = VALID_TIERS.includes(body.tier) ? body.tier : 'possibility';
    const colorHex =
      typeof body.color_hex === 'string' && HEX_COLOR_RE.test(body.color_hex)
        ? body.color_hex
        : undefined;

    const created = createEvent(db, {
      calendar_id: calendarId,
      title,
      description: typeof body.description === 'string' ? body.description : '',
      start_at: new Date(startAt).toISOString(),
      end_at:
        typeof body.end_at === 'string' && !Number.isNaN(Date.parse(body.end_at))
          ? new Date(body.end_at).toISOString()
          : null,
      all_day: Boolean(body.all_day),
      venue: typeof body.venue === 'string' ? body.venue : '',
      city: typeof body.city === 'string' ? body.city : '',
      url: typeof body.url === 'string' ? body.url : '',
      category: typeof body.category === 'string' ? body.category : 'general',
      tags: Array.isArray(body.tags) ? body.tags.map(String) : [],
      price_eur: typeof body.price_eur === 'number' ? body.price_eur : null,
      tier,
      color_hex: colorHex,
      source: 'manual',
    });

    res.status(201).json({ event: created });
  });

  app.patch('/api/events/:id', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const existing = getEventById(db, id);
    if (!existing || existing.deleted_at) {
      res.status(404).json({ error: 'Event not found' });
      return;
    }

    const body = req.body ?? {};
    const patch: Record<string, unknown> = {};
    if (typeof body.calendar_id === 'string' && body.calendar_id.trim()) {
      const targetCal = getCalendarById(db, body.calendar_id.trim());
      if (!targetCal || targetCal.deleted_at) {
        res.status(400).json({ error: 'Selected calendar does not exist' });
        return;
      }
      patch.calendar_id = targetCal.id;
    }
    if (typeof body.title === 'string') {
      if (!body.title.trim()) {
        res.status(400).json({ error: 'Title cannot be empty' });
        return;
      }
      patch.title = body.title.trim();
    }
    if (typeof body.description === 'string') patch.description = body.description;
    if (typeof body.start_at === 'string') {
      if (Number.isNaN(Date.parse(body.start_at))) {
        res.status(400).json({ error: 'Invalid start_at date' });
        return;
      }
      patch.start_at = new Date(body.start_at).toISOString();
    }
    if (body.end_at === null) {
      patch.end_at = null;
    } else if (typeof body.end_at === 'string' && !Number.isNaN(Date.parse(body.end_at))) {
      patch.end_at = new Date(body.end_at).toISOString();
    }
    if (typeof body.all_day === 'boolean') patch.all_day = body.all_day;
    if (typeof body.venue === 'string') patch.venue = body.venue;
    if (typeof body.city === 'string') patch.city = body.city;
    if (typeof body.url === 'string') patch.url = body.url;
    if (typeof body.category === 'string') patch.category = body.category;
    if (VALID_TIERS.includes(body.tier)) patch.tier = body.tier;
    if (typeof body.color_hex === 'string' && HEX_COLOR_RE.test(body.color_hex)) {
      patch.color_hex = body.color_hex;
    }

    const updated = updateEvent(db, id, patch);
    res.json({ event: updated });
  });

  app.delete('/api/events/:id', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const ok = softDeleteEvent(db, id);
    if (!ok) {
      res.status(404).json({ error: 'Event not found' });
      return;
    }
    res.json({ deleted: true, id });
  });

  // ── Calendars & Radicale CalDAV Collections ──────────────────────────────
  const VALID_CALENDAR_KINDS: CalendarKind[] = ['local', 'radicale'];

  app.get('/api/calendars', (_req: Request, res: Response) => {
    res.json({ calendars: listCalendars(db, false) });
  });

  app.post('/api/calendars', (req: Request, res: Response) => {
    const body = req.body ?? {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const kind: CalendarKind = VALID_CALENDAR_KINDS.includes(body.kind) ? body.kind : 'local';
    const colorHex =
      typeof body.color_hex === 'string' && HEX_COLOR_RE.test(body.color_hex)
        ? body.color_hex
        : '#2ECC71';
    const radicaleUrl = typeof body.radicale_url === 'string' ? body.radicale_url.trim() : '';

    if (!name) {
      res.status(400).json({ error: 'Calendar name is required' });
      return;
    }

    if (kind === 'radicale' && !radicaleUrl) {
      res.status(400).json({ error: 'Radicale collection URL is required for Radicale calendars' });
      return;
    }

    if (radicaleUrl) {
      try {
        validateRadicaleUrl(radicaleUrl);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid Radicale URL' });
        return;
      }
    }

    const calendar = createCalendar(db, {
      name,
      kind,
      color_hex: colorHex,
      visible: body.visible !== false,
      radicale_url: radicaleUrl,
      radicale_username: typeof body.radicale_username === 'string' ? body.radicale_username.trim() : '',
      radicale_password: typeof body.radicale_password === 'string' ? body.radicale_password : '',
    });
    res.status(201).json({ calendar });
  });

  app.patch('/api/calendars/:id', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const existing = getCalendarById(db, id);
    if (!existing || existing.deleted_at) {
      res.status(404).json({ error: 'Calendar not found' });
      return;
    }

    const body = req.body ?? {};
    const patch: Parameters<typeof updateCalendar>[2] = {};
    if (typeof body.name === 'string') {
      if (!body.name.trim()) {
        res.status(400).json({ error: 'Calendar name cannot be empty' });
        return;
      }
      patch.name = body.name.trim();
    }
    if (VALID_CALENDAR_KINDS.includes(body.kind)) {
      patch.kind = body.kind;
    }
    if (typeof body.color_hex === 'string' && HEX_COLOR_RE.test(body.color_hex)) {
      patch.color_hex = body.color_hex;
    }
    if (typeof body.visible === 'boolean') {
      patch.visible = body.visible;
    }
    if (typeof body.radicale_url === 'string') {
      const nextUrl = body.radicale_url.trim();
      if (nextUrl) {
        try {
          validateRadicaleUrl(nextUrl);
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid Radicale URL' });
          return;
        }
      }
      patch.radicale_url = nextUrl;
    }
    if (typeof body.radicale_username === 'string') {
      patch.radicale_username = body.radicale_username.trim();
    }
    if (typeof body.radicale_password === 'string' && body.radicale_password.length > 0) {
      patch.radicale_password = body.radicale_password;
    }

    const updated = updateCalendar(db, id, patch);
    res.json({ calendar: updated });
  });

  app.delete('/api/calendars/:id', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    if (id === 'default-personal') {
      res.status(400).json({ error: 'Default Personal calendar cannot be deleted' });
      return;
    }
    const ok = softDeleteCalendar(db, id);
    if (!ok) {
      res.status(404).json({ error: 'Calendar not found' });
      return;
    }
    res.json({ deleted: true, id });
  });

  app.post('/api/calendars/:id/sync', async (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const body = req.body ?? {};
    const mode =
      body.mode === 'import' || body.mode === 'export' || body.mode === 'both'
        ? body.mode
        : 'import';
    try {
      const result = await syncRadicaleCalendar(db, id, mode);
      res.json({ result, calendars: listCalendars(db, false) });
    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      console.error(`[API Sync Endpoint ERROR] Calendar ${id}:`, errorMsg);
      res.status(400).json({ error: errorMsg });
    }
  });

  app.get('/api/calendars/:id/export.ics', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const cal = getCalendarById(db, id);
    if (!cal || cal.deleted_at) {
      res.status(404).json({ error: 'Calendar not found' });
      return;
    }
    const settings = getSettings(db);
    const tz = settings.briefing_timezone || 'Europe/Berlin';
    const events = listEvents(db, false).filter((ev) => ev.calendar_id === id);
    const ics = serializeEventsToIcs(cal.name, events, tz);
    const safeFileName = cal.name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-') || 'calendar';
    res.setHeader('Content-Type', 'text/calendar; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeFileName}.ics"`);
    res.send(ics);
  });

  app.post('/api/calendars/:id/import-ics', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const cal = getCalendarById(db, id);
    if (!cal || cal.deleted_at) {
      res.status(404).json({ error: 'Calendar not found' });
      return;
    }
    const body = req.body ?? {};
    const icsText = typeof body.ics === 'string' ? body.ics : '';
    if (!icsText.trim() || !icsText.includes('BEGIN:VEVENT')) {
      res.status(400).json({ error: 'Valid iCalendar (.ics) content with at least one VEVENT is required' });
      return;
    }
    const summary = importIcsEventsToCalendar(db, id, icsText);
    res.json({ summary });
  });

  // ── Swiping Deck, Scraping & Option C Model ─────────────────────────────
  app.get('/api/swiping/deck', (_req: Request, res: Response) => {
    const deck = getRankedSwipingDeck(db);
    const modelStats = summarizeModelStats(getModelState(db));
    res.json({ deck, model_stats: modelStats });
  });

  app.post('/api/swiping/swipe', (req: Request, res: Response) => {
    const body = req.body ?? {};
    const candidateId = typeof body.candidate_id === 'string' ? body.candidate_id : '';
    const direction = body.direction as SwipeDirection;
    const tierOverride = VALID_TIERS.includes(body.tier) ? (body.tier as EventTier) : undefined;
    const calendarId =
      typeof body.calendar_id === 'string' && body.calendar_id.trim()
        ? body.calendar_id.trim()
        : undefined;

    if (!candidateId || !VALID_DIRECTIONS.includes(direction)) {
      res.status(400).json({ error: 'candidate_id and direction (right|left) are required' });
      return;
    }

    try {
      const result = recordSwipe(db, candidateId, direction, tierOverride, calendarId);
      const nextDeck = getRankedSwipingDeck(db);
      res.json({
        ...result,
        remaining_count: nextDeck.length,
        next_candidate: nextDeck[0] ?? null,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Swipe failed';
      res.status(400).json({ error: msg });
    }
  });

  app.post('/api/swiping/scrape', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const settings = getSettings(db);
      const body = req.body ?? {};
      const city = typeof body.city === 'string' && body.city.trim() ? body.city.trim() : settings.scrape_city;
      const url = typeof body.url === 'string' && body.url.trim() ? body.url.trim() : undefined;
      const websiteId = typeof body.website_id === 'string' && body.website_id.trim() ? body.website_id.trim() : undefined;
      const validSources: EventSource[] = ['wasgehtapp', 'rausgegangen', 'generic'];
      const sources = Array.isArray(body.sources)
        ? (body.sources.filter((s: unknown) => validSources.includes(s as EventSource)) as EventSource[])
        : undefined;

      const summary = await runWeeklyScrape(db, { city, url, sources, website_id: websiteId });
      const deck = getRankedSwipingDeck(db);
      const websites = listWebsites(db, false);
      res.json({ summary, deck, websites });
    } catch (err) {
      if (err instanceof Error && /not allowed|Invalid event URL|Only http/i.test(err.message)) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  // ── Website Manager CRUD ────────────────────────────────────────────────
  const VALID_ADAPTERS: Array<EventSourceWebsite['adapter']> = ['wasgehtapp', 'rausgegangen', 'generic'];

  app.get('/api/websites', (_req: Request, res: Response) => {
    res.json({ websites: listWebsites(db, false) });
  });

  app.post('/api/websites', (req: Request, res: Response) => {
    const body = req.body ?? {};
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    const adapter = body.adapter as EventSourceWebsite['adapter'];
    const rawUrl = typeof body.url === 'string' ? body.url.trim() : '';
    const town = typeof body.town === 'string' ? body.town.trim() : '';

    if (!name || !VALID_ADAPTERS.includes(adapter)) {
      res.status(400).json({ error: 'Name and valid adapter (wasgehtapp|rausgegangen|generic) are required' });
      return;
    }

    if (adapter === 'generic' && !rawUrl) {
      res.status(400).json({ error: 'A public event page URL is required for generic venue websites' });
      return;
    }

    if (rawUrl) {
      try {
        validatePublicScrapeUrl(rawUrl);
      } catch (err) {
        res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid website URL' });
        return;
      }
    }

    const website = createWebsite(db, {
      name,
      adapter,
      url: rawUrl,
      town,
      enabled: body.enabled !== false,
    });
    res.status(201).json({ website });
  });

  app.patch('/api/websites/:id', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const existing = getWebsiteById(db, id);
    if (!existing || existing.deleted_at) {
      res.status(404).json({ error: 'Website not found' });
      return;
    }

    const body = req.body ?? {};
    const patch: Parameters<typeof updateWebsite>[2] = {};
    if (typeof body.name === 'string') {
      if (!body.name.trim()) {
        res.status(400).json({ error: 'Name cannot be empty' });
        return;
      }
      patch.name = body.name.trim();
    }
    if (VALID_ADAPTERS.includes(body.adapter)) {
      patch.adapter = body.adapter;
    }
    if (typeof body.url === 'string') {
      const nextUrl = body.url.trim();
      if (nextUrl) {
        try {
          validatePublicScrapeUrl(nextUrl);
        } catch (err) {
          res.status(400).json({ error: err instanceof Error ? err.message : 'Invalid website URL' });
          return;
        }
      }
      patch.url = nextUrl;
    }
    if (typeof body.town === 'string') patch.town = body.town.trim();
    if (typeof body.enabled === 'boolean') patch.enabled = body.enabled;

    const updated = updateWebsite(db, id, patch);
    res.json({ website: updated });
  });

  app.delete('/api/websites/:id', (req: Request, res: Response) => {
    const id = String(req.params.id ?? '');
    const ok = softDeleteWebsite(db, id);
    if (!ok) {
      res.status(404).json({ error: 'Website not found' });
      return;
    }
    res.json({ deleted: true, id });
  });

  app.post('/api/swiping/retrain', (_req: Request, res: Response) => {
    const modelStats = retrainModelFromSwipes(db);
    const deck = getRankedSwipingDeck(db);
    res.json({ model_stats: modelStats, deck });
  });

  app.get('/api/model/stats', (_req: Request, res: Response) => {
    const stats = summarizeModelStats(getModelState(db));
    res.json({ model_stats: stats });
  });

  // ── Morning Briefing & Bot Delivery ─────────────────────────────────────
  app.get('/api/briefing', (_req: Request, res: Response) => {
    const briefing = buildMorningBriefing(db);
    res.json({
      briefing,
      digest_text: formatBriefingDigestText(briefing),
    });
  });

  app.post('/api/briefing/send', async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const briefing = buildMorningBriefing(db);
      const result = await deliverMorningBriefing(db, briefing);
      res.json({ briefing, delivery: result });
    } catch (err) {
      next(err);
    }
  });

  // ── Settings & Home Wi-Fi 2-Way Sync ────────────────────────────────────
  app.get('/api/settings', (_req: Request, res: Response) => {
    res.json({ settings: getSettings(db) });
  });

  app.patch('/api/settings', (req: Request, res: Response) => {
    const body = req.body ?? {};
    let categoryColorsPatch: Record<string, string> | undefined;
    if (body.category_colors && typeof body.category_colors === 'object' && !Array.isArray(body.category_colors)) {
      categoryColorsPatch = {};
      for (const [k, v] of Object.entries(body.category_colors as Record<string, unknown>)) {
        const cleanKey = k.trim().toLowerCase();
        if (cleanKey && typeof v === 'string' && HEX_COLOR_RE.test(v.trim())) {
          categoryColorsPatch[cleanKey] = v.trim().toUpperCase();
        }
      }
    }

    const updated = updateSettings(db, {
      home_wifi_ssid: typeof body.home_wifi_ssid === 'string' ? body.home_wifi_ssid.trim() : undefined,
      sync_target_url: typeof body.sync_target_url === 'string' ? body.sync_target_url.trim() : undefined,
      auto_sync_on_home_wifi:
        typeof body.auto_sync_on_home_wifi === 'boolean' ? body.auto_sync_on_home_wifi : undefined,
      briefing_time:
        typeof body.briefing_time === 'string' && /^\d{2}:\d{2}$/.test(body.briefing_time)
          ? body.briefing_time
          : undefined,
      briefing_timezone:
        typeof body.briefing_timezone === 'string' && body.briefing_timezone.trim()
          ? body.briefing_timezone.trim()
          : undefined,
      scrape_city: typeof body.scrape_city === 'string' && body.scrape_city.trim() ? body.scrape_city.trim() : undefined,
      telegram_enabled:
        typeof body.telegram_enabled === 'boolean' ? body.telegram_enabled : undefined,
      telegram_chat_id:
        typeof body.telegram_chat_id === 'string' ? body.telegram_chat_id.trim() : undefined,
      category_colors: categoryColorsPatch,
    });

    let recoloredEvents = 0;
    if (categoryColorsPatch && body.sync_category_events !== false) {
      recoloredEvents = applyCategoryColorsToEvents(db, updated.category_colors);
    }

    res.json({ settings: updated, recolored_events: recoloredEvents });
  });

  app.get('/api/sync/status', (_req: Request, res: Response) => {
    res.json({ status: getSyncStatus(db) });
  });

  app.post('/api/sync/exchange', (req: Request, res: Response) => {
    if (!verifySyncSecret(req)) {
      res.status(401).json({ error: 'Unauthorized sync peer' });
      return;
    }
    const body = (req.body ?? {}) as SyncExchangeRequest;
    if (!body.records || typeof body.records !== 'object') {
      res.status(400).json({ error: 'Missing records payload' });
      return;
    }
    const response = handleSyncExchange(db, body);
    res.json(response);
  });

  app.post('/api/sync/trigger', async (req: Request, res: Response, next: NextFunction) => {
    try {
      const body = req.body ?? {};
      const status = await triggerHomeWifiSync(db, {
        currentSsid: typeof body.current_ssid === 'string' ? body.current_ssid : undefined,
        force: Boolean(body.force),
      });
      res.json({ status });
    } catch (err) {
      if (err instanceof Error && /Invalid sync|blocked|must use http/i.test(err.message)) {
        res.status(400).json({ error: err.message });
        return;
      }
      next(err);
    }
  });

  app.use('/api', (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Internal server error';
    res.status(500).json({ error: message });
  });

  return app;
}
