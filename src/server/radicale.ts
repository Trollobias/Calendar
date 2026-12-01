import { randomUUID } from 'node:crypto';
import type { CalendarEvent } from '../shared/types.ts';
import { getEventDateRangeKeys, getLocalDateKey, shiftDateKey } from '../shared/visibility.ts';
import {
  createEvent,
  getCalendarById,
  getCalendarWithSecrets,
  getSettings,
  updateCalendar,
  updateEvent,
  type SqliteDb,
} from './db.ts';

export interface ParsedIcsEvent {
  uid: string;
  summary: string;
  description: string;
  location: string;
  url: string;
  category: string;
  start_at: string;
  end_at: string | null;
  all_day: boolean;
  last_modified: string | null;
}

export interface RadicaleSyncResult {
  calendar_id: string;
  mode: 'import' | 'export' | 'both';
  imported: number;
  updated: number;
  exported: number;
  deleted_remote: number;
  status: string;
}

export function validateRadicaleUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Invalid Radicale calendar URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Radicale URL must use http or https');
  }
  const host = parsed.hostname.toLowerCase();
  if (host === '169.254.169.254' || host.startsWith('169.254.')) {
    throw new Error('Link-local metadata addresses are blocked');
  }
  return parsed;
}

function unescapeIcsText(value: string): string {
  return value
    .replace(/\\n/gi, '\n')
    .replace(/\\,/g, ',')
    .replace(/\\;/g, ';')
    .replace(/\\\\/g, '\\');
}

function escapeIcsText(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/\r?\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function formatDateKeyToIcsDate(dateKey: string): string {
  return dateKey.replace(/-/g, '');
}

function formatIsoToIcsUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
  }
  return d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Converts a local wall-clock timestamp (YYYY-MM-DD HH:MM:SS) in a given IANA timezone into a UTC ISO string.
 */
function zonedWallTimeToUtcIso(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  timeZone: string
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

function parseIcsDateTime(
  rawValue: string,
  params: Record<string, string>,
  defaultTimeZone: string
): { iso: string; isDateOnly: boolean; dateKey: string } | null {
  const clean = rawValue.trim();

  // DATE-only format: YYYYMMDD
  const dateOnlyMatch = clean.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (dateOnlyMatch || params.VALUE?.toUpperCase() === 'DATE') {
    const m = dateOnlyMatch ?? clean.match(/^(\d{4})-?(\d{2})-?(\d{2})/);
    if (!m) return null;
    const dateKey = `${m[1]}-${m[2]}-${m[3]}`;
    return {
      iso: `${dateKey}T12:00:00.000Z`,
      isDateOnly: true,
      dateKey,
    };
  }

  // DATE-TIME format: YYYYMMDDTHHMMSS(Z)?
  const dtMatch = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})?(Z)?$/i);
  if (!dtMatch) {
    const fallback = Date.parse(clean);
    if (!Number.isNaN(fallback)) {
      const iso = new Date(fallback).toISOString();
      return { iso, isDateOnly: false, dateKey: iso.slice(0, 10) };
    }
    return null;
  }

  const year = Number(dtMatch[1]);
  const month = Number(dtMatch[2]);
  const day = Number(dtMatch[3]);
  const hour = Number(dtMatch[4]);
  const minute = Number(dtMatch[5]);
  const second = Number(dtMatch[6] ?? '0');
  const isUtc = Boolean(dtMatch[7]);

  if (isUtc) {
    const iso = new Date(Date.UTC(year, month - 1, day, hour, minute, second)).toISOString();
    return { iso, isDateOnly: false, dateKey: iso.slice(0, 10) };
  }

  const tz = params.TZID || defaultTimeZone;
  const iso = zonedWallTimeToUtcIso(year, month, day, hour, minute, second, tz);
  return { iso, isDateOnly: false, dateKey: `${dtMatch[1]}-${dtMatch[2]}-${dtMatch[3]}` };
}

export function parseIcsEvents(icsText: string, defaultTimeZone = 'Europe/Berlin'): ParsedIcsEvent[] {
  // RFC 5545 unfolding: CRLF or LF followed by single space or tab
  const unfolded = icsText.replace(/\r?\n[ \t]/g, '');
  const lines = unfolded.split(/\r?\n/);

  const parsed: ParsedIcsEvent[] = [];
  let inEvent = false;
  let current: Record<string, { value: string; params: Record<string, string> }> = {};

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    if (line.toUpperCase() === 'BEGIN:VEVENT') {
      inEvent = true;
      current = {};
      continue;
    }

    if (line.toUpperCase() === 'END:VEVENT') {
      inEvent = false;
      const startProp = current.DTSTART;
      const summary = unescapeIcsText(current.SUMMARY?.value ?? '').trim();
      if (startProp && summary) {
        const startParsed = parseIcsDateTime(startProp.value, startProp.params, defaultTimeZone);
        if (startParsed) {
          let endIso: string | null = null;
          let allDay = startParsed.isDateOnly;

          if (current.DTEND) {
            const endParsed = parseIcsDateTime(
              current.DTEND.value,
              current.DTEND.params,
              defaultTimeZone
            );
            if (endParsed) {
              if (endParsed.isDateOnly || allDay) {
                allDay = true;
                // RFC 5545 DTEND;VALUE=DATE is exclusive; subtract 1 day when strictly after DTSTART
                const inclusiveEndKey =
                  endParsed.dateKey > startParsed.dateKey
                    ? shiftDateKey(endParsed.dateKey, -1)
                    : startParsed.dateKey;
                endIso = `${inclusiveEndKey}T12:00:00.000Z`;
              } else {
                endIso = endParsed.iso;
              }
            }
          }

          let lastModified: string | null = null;
          if (current['LAST-MODIFIED']) {
            const lm = parseIcsDateTime(
              current['LAST-MODIFIED'].value,
              current['LAST-MODIFIED'].params,
              defaultTimeZone
            );
            lastModified = lm?.iso ?? null;
          }

          const rawCategories = current.CATEGORIES?.value ?? '';
          const category =
            unescapeIcsText(rawCategories.split(',')[0] ?? '').trim() || 'general';

          parsed.push({
            uid: unescapeIcsText(current.UID?.value ?? '').trim() || `ics-${randomUUID()}`,
            summary,
            description: unescapeIcsText(current.DESCRIPTION?.value ?? '').trim(),
            location: unescapeIcsText(current.LOCATION?.value ?? '').trim(),
            url: unescapeIcsText(current.URL?.value ?? '').trim(),
            category,
            start_at: startParsed.iso,
            end_at: endIso,
            all_day: allDay,
            last_modified: lastModified,
          });
        }
      }
      current = {};
      continue;
    }

    if (!inEvent) continue;

    const colonIdx = line.indexOf(':');
    if (colonIdx === -1) continue;
    const left = line.slice(0, colonIdx);
    const value = line.slice(colonIdx + 1);

    const [propRaw, ...paramParts] = left.split(';');
    const propName = propRaw.trim().toUpperCase();
    const params: Record<string, string> = {};
    for (const part of paramParts) {
      const eq = part.indexOf('=');
      if (eq !== -1) {
        const k = part.slice(0, eq).trim().toUpperCase();
        const v = part.slice(eq + 1).trim().replace(/^"|"$/g, '');
        params[k] = v;
      }
    }

    current[propName] = { value, params };
  }

  return parsed;
}

function serializeVEventLines(event: CalendarEvent, timeZone: string): string[] {
  const uid = (event.external_uid || event.id).trim();
  const lines: string[] = ['BEGIN:VEVENT', `UID:${escapeIcsText(uid)}`];
  lines.push(`DTSTAMP:${formatIsoToIcsUtc(event.updated_at || new Date().toISOString())}`);
  lines.push(`LAST-MODIFIED:${formatIsoToIcsUtc(event.updated_at || new Date().toISOString())}`);

  if (event.all_day) {
    const { startKey, endKey } = getEventDateRangeKeys(event, timeZone);
    const exclusiveEndKey = shiftDateKey(endKey, 1);
    lines.push(`DTSTART;VALUE=DATE:${formatDateKeyToIcsDate(startKey)}`);
    lines.push(`DTEND;VALUE=DATE:${formatDateKeyToIcsDate(exclusiveEndKey)}`);
  } else {
    lines.push(`DTSTART:${formatIsoToIcsUtc(event.start_at)}`);
    if (event.end_at) {
      lines.push(`DTEND:${formatIsoToIcsUtc(event.end_at)}`);
    }
  }

  lines.push(`SUMMARY:${escapeIcsText(event.title)}`);
  if (event.description) {
    lines.push(`DESCRIPTION:${escapeIcsText(event.description)}`);
  }
  if (event.venue) {
    lines.push(`LOCATION:${escapeIcsText(event.venue)}`);
  }
  if (event.url) {
    lines.push(`URL:${event.url}`);
  }
  if (event.category && event.category !== 'general') {
    lines.push(`CATEGORIES:${escapeIcsText(event.category)}`);
  }
  lines.push('END:VEVENT');
  return lines;
}

export function serializeEventsToIcs(
  calendarName: string,
  events: CalendarEvent[],
  timeZone = 'Europe/Berlin'
): string {
  const lines: string[] = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//Calendar Sorter//CalDAV Export//EN',
    'CALSCALE:GREGORIAN',
    `X-WR-CALNAME:${escapeIcsText(calendarName)}`,
    `X-WR-TIMEZONE:${timeZone}`,
  ];

  for (const ev of events) {
    if (ev.deleted_at) continue;
    lines.push(...serializeVEventLines(ev, timeZone));
  }

  lines.push('END:VCALENDAR', '');
  return lines.join('\r\n');
}

export function serializeSingleEventToIcs(event: CalendarEvent, timeZone = 'Europe/Berlin'): string {
  return serializeEventsToIcs('Calendar Sorter', [event], timeZone);
}

export function importIcsEventsToCalendar(
  db: SqliteDb,
  calendarId: string,
  icsText: string
): { imported: number; updated: number; total_parsed: number } {
  const cal = getCalendarById(db, calendarId);
  if (!cal || cal.deleted_at) {
    throw new Error('Target calendar not found');
  }
  const settings = getSettings(db);
  const tz = settings.briefing_timezone || 'Europe/Berlin';
  const parsed = parseIcsEvents(icsText, tz);

  let imported = 0;
  let updated = 0;

  for (const item of parsed) {
    const existing = db
      .prepare('SELECT id, deleted_at, updated_at, external_uid FROM events WHERE calendar_id = ? AND (external_uid = ? OR id = ?)')
      .get(calendarId, item.uid, item.uid) as
      | { id: string; deleted_at: string | null; updated_at: string; external_uid: string | null }
      | undefined;

    if (existing) {
      if (existing.deleted_at) {
        // Respect local delete unless remote LAST-MODIFIED is strictly newer
        if (!item.last_modified || Date.parse(item.last_modified) <= Date.parse(existing.deleted_at)) {
          continue;
        }
        const now = new Date().toISOString();
        db.prepare('UPDATE events SET deleted_at = NULL, updated_at = ? WHERE id = ?').run(now, existing.id);
      }

      if (
        item.last_modified &&
        !Number.isNaN(Date.parse(item.last_modified)) &&
        Date.parse(item.last_modified) < Date.parse(existing.updated_at) - 1000
      ) {
        continue;
      }

      updateEvent(db, existing.id, {
        calendar_id: calendarId,
        external_uid: item.uid,
        title: item.summary,
        description: item.description,
        start_at: item.start_at,
        end_at: item.end_at,
        all_day: item.all_day,
        venue: item.location,
        url: item.url,
        category: item.category,
      });
      updated += 1;
    } else {
      createEvent(db, {
        calendar_id: calendarId,
        external_uid: item.uid,
        title: item.summary,
        description: item.description,
        start_at: item.start_at,
        end_at: item.end_at,
        all_day: item.all_day,
        venue: item.location,
        url: item.url,
        source: 'manual',
        category: item.category,
        tier: 'important',
        ...(item.category === 'general' ? { color_hex: cal.color_hex } : {}),
      });
      imported += 1;
    }
  }

  return { imported, updated, total_parsed: parsed.length };
}

function buildAuthHeaders(username: string, password: string): Record<string, string> {
  const headers: Record<string, string> = {};
  if (username || password) {
    const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

function decodeXmlEntities(xml: string): string {
  return xml
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractCalendarDataFromCaldavXml(xml: string): string {
  const blocks: string[] = [];
  const regex = /<(?:[a-zA-Z0-9_-]+:)?calendar-data[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?calendar-data>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    let inner = match[1].trim();
    const cdata = inner.match(/^<!\[CDATA\[([\s\S]*?)\]\]>$/);
    if (cdata) {
      inner = cdata[1];
    } else {
      inner = decodeXmlEntities(inner);
    }
    if (inner.includes('BEGIN:VEVENT')) {
      blocks.push(inner);
    }
  }
  return blocks.join('\r\n');
}

function buildResourceUrl(collectionUrl: URL, uid: string): string {
  const base = collectionUrl.toString().replace(/\/+$/, '');
  const cleanUid = uid.replace(/\.ics$/i, '').replace(/[^a-zA-Z0-9_.-]/g, '_');
  return `${base}/${cleanUid}.ics`;
}

function extractIcsHrefsFromXml(xml: string): string[] {
  const hrefs: string[] = [];
  const regex = /<(?:[a-zA-Z0-9_-]+:)?href[^>]*>([^<]+\.ics)<\/(?:[a-zA-Z0-9_-]+:)?href>/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    const raw = decodeXmlEntities(match[1].trim());
    if (raw && !hrefs.includes(raw)) {
      hrefs.push(raw);
    }
  }
  return hrefs;
}

interface DiscoveredCollection {
  href: string;
  isCalendar: boolean;
  displayName?: string;
}

function extractCollectionsFromPropfindXml(xml: string): DiscoveredCollection[] {
  const collections: DiscoveredCollection[] = [];
  const respRegex = /<(?:[a-zA-Z0-9_-]+:)?response[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?response>/gi;
  let respMatch: RegExpExecArray | null;
  while ((respMatch = respRegex.exec(xml)) !== null) {
    const block = respMatch[1];
    const hrefMatch = block.match(/<(?:[a-zA-Z0-9_-]+:)?href[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?href>/i);
    if (!hrefMatch) continue;
    const href = decodeXmlEntities(hrefMatch[1].trim());

    const isCalendar = /<(?:[a-zA-Z0-9_-]+:)?calendar\b/i.test(block);
    const nameMatch = block.match(
      /<(?:[a-zA-Z0-9_-]+:)?displayname[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_-]+:)?displayname>/i
    );
    const displayName = nameMatch ? decodeXmlEntities(nameMatch[1].trim()) : undefined;

    collections.push({ href, isCalendar, displayName });
  }
  return collections;
}

async function resolveRadicaleCalendarUrl(
  initialUrl: URL,
  authHeaders: Record<string, string>,
  calName: string
): Promise<{ url: URL; wasAutoResolved: boolean }> {
  let testUrl = new URL(initialUrl.toString());
  if (!testUrl.pathname.endsWith('/')) {
    testUrl.pathname = `${testUrl.pathname}/`;
  }

  console.log(`[Radicale CalDAV] Checking collection structure at: ${testUrl.toString()}`);

  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 6000);
    const propfindResp = await fetch(testUrl.toString(), {
      method: 'PROPFIND',
      headers: {
        ...authHeaders,
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:resourcetype />
    <D:displayname />
  </D:prop>
</D:propfind>`,
      signal: controller.signal,
    }).finally(() => clearTimeout(timeout));

    console.log(
      `[Radicale CalDAV] PROPFIND ${testUrl.toString()} -> HTTP ${propfindResp.status} ${propfindResp.statusText}`
    );

    if (propfindResp.ok) {
      const xml = await propfindResp.text();
      const collections = extractCollectionsFromPropfindXml(xml);
      console.log(
        `[Radicale CalDAV] Discovered ${collections.length} WebDAV resource(s):`,
        collections.map((c) => `${c.href} (${c.isCalendar ? 'CALENDAR' : 'collection'}${c.displayName ? ` "${c.displayName}"` : ''})`)
      );

      // Check if testUrl itself is a calendar collection
      const selfPath = testUrl.pathname.replace(/\/+$/, '');
      const selfItem = collections.find((c) => {
        const itemPath = c.href.replace(/\/+$/, '');
        return itemPath === selfPath || itemPath.endsWith(selfPath);
      });
      if (selfItem?.isCalendar) {
        console.log(`[Radicale CalDAV] Confirmed target is directly a calendar collection: ${testUrl.toString()}`);
        return { url: testUrl, wasAutoResolved: false };
      }

      // If testUrl is a parent directory (e.g. user home /username/), discover child calendars
      const childCalendars = collections.filter((c) => c.isCalendar);
      if (childCalendars.length > 0) {
        const match =
          childCalendars.find(
            (c) => c.displayName && c.displayName.toLowerCase() === calName.toLowerCase()
          ) ?? childCalendars[0];

        const resolved = new URL(match.href, testUrl);
        if (!resolved.pathname.endsWith('/')) {
          resolved.pathname = `${resolved.pathname}/`;
        }
        console.log(
          `[Radicale CalDAV] Auto-resolved parent URL to child calendar collection: ${resolved.toString()} (Name: "${match.displayName || 'unnamed'}")`
        );
        return { url: resolved, wasAutoResolved: true };
      }
    } else {
      const errText = await propfindResp.text().catch(() => '');
      console.log(
        `[Radicale CalDAV] PROPFIND returned non-OK status: HTTP ${propfindResp.status}. Body preview:\n${errText.slice(0, 300)}`
      );

      if (propfindResp.status === 404) {
        console.log(`[Radicale CalDAV] Collection not found (HTTP 404). Attempting MKCALENDAR to initialize...`);
        const mkResp = await fetch(testUrl.toString(), {
          method: 'MKCALENDAR',
          headers: {
            ...authHeaders,
            'Content-Type': 'application/xml; charset=utf-8',
          },
          body: `<?xml version="1.0" encoding="utf-8" ?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set>
    <D:prop>
      <D:displayname>${escapeIcsText(calName)}</D:displayname>
    </D:prop>
  </D:set>
</C:mkcalendar>`,
        });
        console.log(`[Radicale CalDAV] MKCALENDAR ${testUrl.toString()} -> HTTP ${mkResp.status} ${mkResp.statusText}`);
        if (mkResp.status === 201) {
          console.log(`[Radicale CalDAV] Successfully created calendar collection via MKCALENDAR!`);
          return { url: testUrl, wasAutoResolved: true };
        }
      }
    }
  } catch (err) {
    console.warn(`[Radicale CalDAV] Note during URL resolution: ${err instanceof Error ? err.message : err}`);
  }

  return { url: testUrl, wasAutoResolved: false };
}

async function fetchCalendarEventsFromRadicale(
  targetUrl: URL,
  authHeaders: Record<string, string>
): Promise<string> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12000);
  try {
    // 1. Direct GET
    console.log(`[Radicale CalDAV Import] 1. GET ${targetUrl.toString()}`);
    const getResp = await fetch(targetUrl.toString(), {
      method: 'GET',
      headers: {
        ...authHeaders,
        Accept: 'text/calendar, text/plain, */*',
      },
      signal: controller.signal,
    });
    console.log(
      `[Radicale CalDAV Import] GET returned HTTP ${getResp.status} ${getResp.statusText} (${getResp.headers.get('content-type') || 'no content-type'})`
    );
    if (getResp.ok) {
      const getBody = await getResp.text();
      if (getBody.includes('BEGIN:VCALENDAR') && getBody.includes('BEGIN:VEVENT')) {
        console.log(`[Radicale CalDAV Import] Direct GET returned complete .ics calendar data.`);
        return getBody;
      }
    }

    // 2. CalDAV REPORT calendar-query
    console.log(`[Radicale CalDAV Import] 2. CalDAV REPORT (calendar-query) to ${targetUrl.toString()}`);
    const reportXml = `<?xml version="1.0" encoding="utf-8" ?>
<C:calendar-query xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag />
    <C:calendar-data />
  </D:prop>
  <C:filter>
    <C:comp-filter name="VCALENDAR">
      <C:comp-filter name="VEVENT" />
    </C:comp-filter>
  </C:filter>
</C:calendar-query>`;

    const reportResp = await fetch(targetUrl.toString(), {
      method: 'REPORT',
      headers: {
        ...authHeaders,
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: reportXml,
      signal: controller.signal,
    });

    console.log(
      `[Radicale CalDAV Import] REPORT returned HTTP ${reportResp.status} ${reportResp.statusText}`
    );

    if (reportResp.ok) {
      const xmlText = await reportResp.text();
      const extracted = extractCalendarDataFromCaldavXml(xmlText);
      if (extracted.includes('BEGIN:VEVENT')) {
        console.log(`[Radicale CalDAV Import] Extracted calendar events from REPORT response.`);
        return extracted;
      }
      console.log(`[Radicale CalDAV Import] REPORT returned XML without calendar-data elements.`);
    } else {
      const repErr = await reportResp.text().catch(() => '');
      console.warn(`[Radicale CalDAV Import] REPORT failed (HTTP ${reportResp.status}): ${repErr.slice(0, 200)}`);
    }

    // 3. PROPFIND Depth: 1 fallback
    console.log(`[Radicale CalDAV Import] 3. PROPFIND Depth:1 fallback to ${targetUrl.toString()}`);
    const propfindResp = await fetch(targetUrl.toString(), {
      method: 'PROPFIND',
      headers: {
        ...authHeaders,
        Depth: '1',
        'Content-Type': 'application/xml; charset=utf-8',
      },
      body: `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag />
    <C:calendar-data />
  </D:prop>
</D:propfind>`,
      signal: controller.signal,
    });

    console.log(
      `[Radicale CalDAV Import] PROPFIND returned HTTP ${propfindResp.status} ${propfindResp.statusText}`
    );

    if (propfindResp.ok) {
      const xml = await propfindResp.text();
      const extracted = extractCalendarDataFromCaldavXml(xml);
      if (extracted.includes('BEGIN:VEVENT')) {
        console.log(`[Radicale CalDAV Import] Extracted inlined calendar data from PROPFIND.`);
        return extracted;
      }

      // If calendar-data wasn't inlined, fetch individual .ics resources
      const icsHrefs = extractIcsHrefsFromXml(xml);
      console.log(`[Radicale CalDAV Import] Discovered ${icsHrefs.length} .ics event file href(s):`, icsHrefs);
      if (icsHrefs.length > 0) {
        const eventBlocks: string[] = [];
        for (const href of icsHrefs.slice(0, 50)) {
          const evUrl = new URL(href, targetUrl);
          const evResp = await fetch(evUrl.toString(), {
            headers: authHeaders,
            signal: controller.signal,
          });
          if (evResp.ok) {
            const body = await evResp.text();
            if (body.includes('BEGIN:VEVENT')) {
              eventBlocks.push(body);
            }
          }
        }
        if (eventBlocks.length > 0) {
          console.log(`[Radicale CalDAV Import] Successfully fetched ${eventBlocks.length} individual .ics event(s).`);
          return eventBlocks.join('\r\n');
        }
      }
    }

    return '';
  } finally {
    clearTimeout(timeout);
  }
}

export async function syncRadicaleCalendar(
  db: SqliteDb,
  calendarId: string,
  mode: 'import' | 'export' | 'both' = 'both'
): Promise<RadicaleSyncResult> {
  const cal = getCalendarWithSecrets(db, calendarId);
  if (!cal || cal.deleted_at) {
    throw new Error('Calendar not found');
  }
  if (!cal.radicale_url) {
    throw new Error('Radicale collection URL is required to sync');
  }

  console.log(`\n================================================================`);
  console.log(`[Radicale CalDAV] >>> SYNC INITIATED for Calendar: "${cal.name}" (ID: ${calendarId})`);
  console.log(`[Radicale CalDAV] Configured URL: ${cal.radicale_url}`);
  console.log(`[Radicale CalDAV] Mode: ${mode}`);
  console.log(
    `[Radicale CalDAV] Auth: ${cal.radicale_username ? `User "${cal.radicale_username}" (Password set: ${cal.has_password})` : 'Anonymous / None'}`
  );
  console.log(`================================================================`);

  const initialUrl = validateRadicaleUrl(cal.radicale_url);
  const authHeaders = buildAuthHeaders(cal.radicale_username, cal.radicale_password);
  const settings = getSettings(db);
  const tz = settings.briefing_timezone || 'Europe/Berlin';

  // Auto-discover / verify calendar collection URL
  const { url: targetUrl, wasAutoResolved } = await resolveRadicaleCalendarUrl(
    initialUrl,
    authHeaders,
    cal.name
  );
  if (wasAutoResolved && targetUrl.toString() !== initialUrl.toString()) {
    console.log(
      `[Radicale CalDAV] Updating calendar record in database with resolved URL: ${targetUrl.toString()}`
    );
    updateCalendar(db, calendarId, { radicale_url: targetUrl.toString() });
  }

  let imported = 0;
  let updated = 0;
  let exported = 0;
  let deletedRemote = 0;

  try {
    // 1. Import from Radicale collection (persisted immediately)
    if (mode === 'import' || mode === 'both') {
      console.log(`[Radicale CalDAV] STEP 1: Importing events from Radicale collection...`);
      const icsPayload = await fetchCalendarEventsFromRadicale(targetUrl, authHeaders);
      if (icsPayload) {
        const res = importIcsEventsToCalendar(db, calendarId, icsPayload);
        imported = res.imported;
        updated = res.updated;
        console.log(
          `[Radicale CalDAV] Import SUCCESS: ${imported} added, ${updated} updated (${res.total_parsed} parsed from server).`
        );
      } else {
        console.log(`[Radicale CalDAV] Import complete: 0 events found on server.`);
      }
    }

    // 2. Export active local events and propagate local deletions to Radicale
    if (mode === 'export' || mode === 'both') {
      const allCalEvents = db
        .prepare('SELECT * FROM events WHERE calendar_id = ?')
        .all(calendarId) as Array<Record<string, unknown>>;

      const lastSyncedAt = cal.last_synced_at ? Date.parse(cal.last_synced_at) : 0;
      const eventsToExport = allCalEvents.filter((row) => {
        const deletedAt = row.deleted_at ? String(row.deleted_at) : null;
        const externalUid = row.external_uid ? String(row.external_uid) : null;
        const updatedAt = row.updated_at ? Date.parse(String(row.updated_at)) : 0;

        if (deletedAt && externalUid) {
          return true; // Local deletion of remote event
        }
        if (!externalUid) {
          return true; // Brand new local event created in this calendar
        }
        if (lastSyncedAt > 0 && updatedAt > lastSyncedAt) {
          return true; // Existing remote event modified locally since last sync
        }
        return false; // Unmodified remote import — skip export
      });

      console.log(
        `[Radicale CalDAV] STEP 2: Checking ${allCalEvents.length} local event(s), ${eventsToExport.length} modified/new need export to Radicale...`
      );

      for (const row of eventsToExport) {
        const id = String(row.id);
        const externalUid = row.external_uid ? String(row.external_uid) : id;
        const deletedAt = row.deleted_at ? String(row.deleted_at) : null;
        let resourceUrl = buildResourceUrl(targetUrl, externalUid);

        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 8000);
        try {
          if (deletedAt) {
            if (row.external_uid) {
              console.log(`[Radicale CalDAV Export] DELETE -> ${resourceUrl}`);
              const delResp = await fetch(resourceUrl, {
                method: 'DELETE',
                headers: authHeaders,
                signal: controller.signal,
              });
              console.log(
                `[Radicale CalDAV Export] DELETE response: HTTP ${delResp.status} ${delResp.statusText}`
              );
              if (delResp.ok || delResp.status === 404 || delResp.status === 204) {
                deletedRemote += 1;
              }
            }
          } else {
            const evObj: CalendarEvent = {
              id,
              calendar_id: String(row.calendar_id ?? calendarId),
              external_uid: externalUid,
              title: String(row.title),
              description: String(row.description ?? ''),
              start_at: String(row.start_at),
              end_at: row.end_at ? String(row.end_at) : null,
              all_day: Boolean(row.all_day),
              venue: String(row.venue ?? ''),
              city: String(row.city ?? ''),
              url: String(row.url ?? ''),
              image_url: String(row.image_url ?? ''),
              source: (row.source as CalendarEvent['source']) ?? 'manual',
              category: String(row.category ?? 'general'),
              tags: JSON.parse(String(row.tags_json ?? '[]')) as string[],
              price_eur:
                row.price_eur === null || row.price_eur === undefined
                  ? null
                  : Number(row.price_eur),
              tier: (row.tier as CalendarEvent['tier']) ?? 'possibility',
              color_hex: String(row.color_hex ?? cal.color_hex),
              dedup_key: row.dedup_key ? String(row.dedup_key) : null,
              created_at: String(row.created_at),
              updated_at: String(row.updated_at),
              deleted_at: null,
            };

            const icsBody = serializeSingleEventToIcs(evObj, tz);
            console.log(`[Radicale CalDAV Export] PUT "${evObj.title}" -> ${resourceUrl}`);
            let putResp = await fetch(resourceUrl, {
              method: 'PUT',
              headers: {
                ...authHeaders,
                'Content-Type': 'text/calendar; charset=utf-8',
              },
              body: icsBody,
              signal: controller.signal,
            });

            console.log(
              `[Radicale CalDAV Export] PUT response: HTTP ${putResp.status} ${putResp.statusText}`
            );

            // If Radicale returns 404 or 409 (e.g. no-uid-conflict or missing collection), handle gracefully
            if (putResp.status === 409 || putResp.status === 404) {
              const errSnippet = await putResp.text().catch(() => '');
              console.warn(
                `[Radicale CalDAV Export] Initial PUT returned HTTP ${putResp.status}. Server message:\n${errSnippet}`
              );

              // If 409 is a no-uid-conflict, locate and delete the conflicting remote resource first
              if (errSnippet.includes('no-uid-conflict') || putResp.status === 409) {
                console.log(`[Radicale CalDAV Export] Resolving potential UID conflict on server...`);
                try {
                  const propfindResp = await fetch(targetUrl.toString(), {
                    method: 'PROPFIND',
                    headers: {
                      ...authHeaders,
                      Depth: '1',
                      'Content-Type': 'application/xml; charset=utf-8',
                    },
                    body: `<?xml version="1.0" encoding="utf-8" ?>
<D:propfind xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:prop>
    <D:getetag />
    <C:calendar-data />
  </D:prop>
</D:propfind>`,
                  });
                  if (propfindResp.ok) {
                    const xml = await propfindResp.text();
                    const icsHrefs = extractIcsHrefsFromXml(xml);
                    for (const href of icsHrefs) {
                      const evUrl = new URL(href, targetUrl);
                      const evResp = await fetch(evUrl.toString(), { headers: authHeaders });
                      if (evResp.ok) {
                        const body = await evResp.text();
                        if (body.includes(`UID:${externalUid}`) || body.includes(`UID:${id}`)) {
                          console.log(`[Radicale CalDAV Export] Found existing remote resource for UID at: ${evUrl.toString()}. Updating in place.`);
                          resourceUrl = evUrl.toString();
                          break;
                        }
                      }
                    }
                  }
                } catch (conflictErr) {
                  console.warn(`[Radicale CalDAV Export] Conflict resolution check notice:`, conflictErr);
                }
              }

              // Try MKCALENDAR in case parent collection needs initialization (safe to ignore if 409)
              try {
                await fetch(targetUrl.toString(), {
                  method: 'MKCALENDAR',
                  headers: {
                    ...authHeaders,
                    'Content-Type': 'application/xml; charset=utf-8',
                  },
                  body: `<?xml version="1.0" encoding="utf-8" ?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
  <D:set>
    <D:prop>
      <D:displayname>${escapeIcsText(cal.name)}</D:displayname>
    </D:prop>
  </D:set>
</C:mkcalendar>`,
                });
              } catch {
                // Ignore MKCALENDAR error if collection already exists
              }

              // Retry PUT
              console.log(`[Radicale CalDAV Export] Retrying PUT for "${evObj.title}" -> ${resourceUrl}`);
              putResp = await fetch(resourceUrl, {
                method: 'PUT',
                headers: {
                  ...authHeaders,
                  'Content-Type': 'text/calendar; charset=utf-8',
                },
                body: icsBody,
                signal: controller.signal,
              });
              console.log(
                `[Radicale CalDAV Export] Retry PUT response: HTTP ${putResp.status} ${putResp.statusText}`
              );
            }

            if (!putResp.ok) {
              const radBody = await putResp.text().catch(() => '');
              console.error(`\n!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!`);
              console.error(`[Radicale CalDAV ERROR] PUT FAILED!`);
              console.error(`Target Resource URL: ${resourceUrl}`);
              console.error(`Target Collection:   ${targetUrl.toString()}`);
              console.error(`HTTP Status:         ${putResp.status} ${putResp.statusText}`);
              console.error(`Radicale Error Body:\n${radBody || '(empty body)'}`);
              console.error(`!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n`);

              if (putResp.status === 409) {
                throw new Error(
                  `Radicale PUT failed with HTTP 409 Conflict. Server response: "${radBody.trim() || 'Parent collection does not exist'}". Target was: ${resourceUrl}. Please ensure your URL ends with an existing calendar collection path (e.g. http://host:5232/username/calendar-id/). In Radicale's web interface, click on your calendar to copy its exact URL.`
                );
              }
              throw new Error(`Radicale PUT failed with HTTP ${putResp.status}: ${radBody || putResp.statusText}`);
            }

            if (!row.external_uid) {
              db.prepare('UPDATE events SET external_uid = ? WHERE id = ?').run(externalUid, id);
            }
            exported += 1;
            console.log(`[Radicale CalDAV Export] Successfully exported "${evObj.title}".`);
          }
        } finally {
          clearTimeout(timeout);
        }
      }
    }

    const now = new Date().toISOString();
    const statusText = `ok: +${imported} imported, ${updated} updated, ${exported} pushed${
      deletedRemote > 0 ? `, ${deletedRemote} deleted` : ''
    }`;
    console.log(`[Radicale CalDAV] >>> SYNC COMPLETED SUCCESSFULLY: ${statusText}\n`);
    updateCalendar(db, calendarId, {
      last_synced_at: now,
      last_sync_status: statusText,
    });

    return {
      calendar_id: calendarId,
      mode,
      imported,
      updated,
      exported,
      deleted_remote: deletedRemote,
      status: statusText,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Radicale sync failed';
    console.error(`[Radicale CalDAV] >>> SYNC FAILED with error: ${msg}\n`);
    updateCalendar(db, calendarId, {
      last_sync_status: `error: ${msg}`,
    });
    throw err;
  }
}
