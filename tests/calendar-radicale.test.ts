import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApiApp } from '../src/server/app.ts';
import { createEvent, getEventById, listEvents, openDatabase, softDeleteEvent, updateEvent } from '../src/server/db.ts';
import { parseIcsEvents, serializeEventsToIcs, syncRadicaleCalendar } from '../src/server/radicale.ts';
import { handleSyncExchange } from '../src/server/sync.ts';
import {
  buildMonthMatrix,
  computeRescheduledEventTimes,
  layoutTimedDayColumns,
  layoutWeekSpanningSegments,
} from '../src/shared/calendarGrid.ts';
import {
  DEFAULT_CATEGORY_COLORS,
  getCategoryForColor,
  getColorForCategory,
  type CalendarEvent,
} from '../src/shared/types.ts';

test('buildMonthMatrix and layoutWeekSpanningSegments split multi-day events across week boundaries', () => {
  // Dec 2026: Dec 1 is Tuesday -> week 0 starts Mon 2026-11-30 .. Sun 2026-12-06
  // Week 1 starts Mon 2026-12-07 .. Sun 2026-12-13
  const weeks = buildMonthMatrix(2026, 11, '2026-12-05');
  assert.equal(weeks[0][0].dateKey, '2026-11-30');
  assert.equal(weeks[0][6].dateKey, '2026-12-06');
  assert.equal(weeks[1][0].dateKey, '2026-12-07');

  const multiDayEvent: CalendarEvent = {
    id: 'ev-span',
    calendar_id: 'default-personal',
    external_uid: null,
    title: 'Design Sprint',
    description: '',
    start_at: '2026-12-04T12:00:00.000Z',
    end_at: '2026-12-08T12:00:00.000Z',
    all_day: true,
    venue: 'Berlin',
    city: 'Berlin',
    url: '',
    image_url: '',
    source: 'manual',
    category: 'work',
    tags: [],
    price_eur: null,
    tier: 'important',
    color_hex: '#2ECC71',
    dedup_key: null,
    created_at: '2026-11-30T00:00:00.000Z',
    updated_at: '2026-11-30T00:00:00.000Z',
    deleted_at: null,
  };

  const singleNightEvent: CalendarEvent = {
    ...multiDayEvent,
    id: 'ev-night',
    title: 'Late Gig',
    start_at: '2026-12-05T19:00:00Z', // 20:00 Berlin
    end_at: '2026-12-05T23:00:00Z', // 00:00 next day Berlin -> stays on Dec 5!
    all_day: false,
  };

  const w0 = layoutWeekSpanningSegments(weeks[0], [multiDayEvent, singleNightEvent], 'Europe/Berlin');
  const spanW0 = w0.segments.find((s) => s.event.id === 'ev-span')!;
  const nightW0 = w0.segments.find((s) => s.event.id === 'ev-night')!;

  assert.equal(spanW0.startCol, 4); // Fri Dec 4
  assert.equal(spanW0.spanCols, 3); // Fri, Sat, Sun
  assert.equal(spanW0.continuesFromPrevWeek, false);
  assert.equal(spanW0.continuesToNextWeek, true);

  assert.equal(nightW0.startCol, 5); // Sat Dec 5 only
  assert.equal(nightW0.spanCols, 1);
  assert.notEqual(nightW0.lane, spanW0.lane);

  const w1 = layoutWeekSpanningSegments(weeks[1], [multiDayEvent], 'Europe/Berlin');
  assert.equal(w1.segments[0].startCol, 0); // Mon Dec 7
  assert.equal(w1.segments[0].spanCols, 2); // Mon, Tue Dec 8
  assert.equal(w1.segments[0].continuesFromPrevWeek, true);
  assert.equal(w1.segments[0].continuesToNextWeek, false);
});

test('parseIcsEvents and serializeEventsToIcs handle RFC 5545 VALUE=DATE exclusive end and escaping', () => {
  const icsInput = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'BEGIN:VEVENT',
    'UID:multi-day-001',
    'DTSTART;VALUE=DATE:20261205',
    'DTEND;VALUE=DATE:20261208',
    'SUMMARY:Winter Retreat\\, Phase 1',
    'DESCRIPTION:Line 1\\nLine 2\\; details',
    'LOCATION:Brandenburg',
    'END:VEVENT',
    'BEGIN:VEVENT',
    'UID:timed-002',
    'DTSTART;TZID=Europe/Berlin:20261210T140000',
    'DTEND;TZID=Europe/Berlin:20261210T163000',
    'SUMMARY:Berlin Sync',
    'END:VEVENT',
    'END:VCALENDAR',
  ].join('\r\n');

  const parsed = parseIcsEvents(icsInput, 'Europe/Berlin');
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].uid, 'multi-day-001');
  assert.equal(parsed[0].all_day, true);
  assert.equal(parsed[0].start_at.slice(0, 10), '2026-12-05');
  assert.equal(parsed[0].end_at?.slice(0, 10), '2026-12-07'); // Dec 8 exclusive -> Dec 7 inclusive
  assert.equal(parsed[0].summary, 'Winter Retreat, Phase 1');
  assert.equal(parsed[0].description, 'Line 1\nLine 2; details');

  assert.equal(parsed[1].uid, 'timed-002');
  assert.equal(parsed[1].all_day, false);
  // Dec 10 in Europe/Berlin is CET (UTC+1) -> 14:00 = 13:00Z
  assert.equal(parsed[1].start_at, '2026-12-10T13:00:00.000Z');
  assert.equal(parsed[1].end_at, '2026-12-10T15:30:00.000Z');

  const reSerialized = serializeEventsToIcs(
    'Test Cal',
    [
      {
        id: 'ev-1',
        calendar_id: 'cal-1',
        external_uid: 'multi-day-001',
        title: parsed[0].summary,
        description: parsed[0].description,
        start_at: parsed[0].start_at,
        end_at: parsed[0].end_at,
        all_day: true,
        venue: 'Brandenburg',
        city: '',
        url: '',
        image_url: '',
        source: 'manual',
        category: 'general',
        tags: [],
        price_eur: null,
        tier: 'important',
        color_hex: '#2ECC71',
        dedup_key: null,
        created_at: '2026-11-30T00:00:00.000Z',
        updated_at: '2026-11-30T00:00:00.000Z',
        deleted_at: null,
      },
    ],
    'Europe/Berlin'
  );

  assert.ok(reSerialized.includes('DTSTART;VALUE=DATE:20261205'));
  assert.ok(reSerialized.includes('DTEND;VALUE=DATE:20261208'));
  assert.ok(reSerialized.includes('SUMMARY:Winter Retreat\\, Phase 1'));
});

test('Radicale CalDAV 2-way sync imports, pushes, deletes, and never leaks passwords in API or LAN sync', async () => {
  const remoteResources = new Map<string, string>();
  remoteResources.set(
    'remote-1.ics',
    [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:remote-1',
      'DTSTART;VALUE=DATE:20261212',
      'DTEND;VALUE=DATE:20261214',
      'SUMMARY:Radicale Weekend Trip',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n')
  );

  let seenAuthHeader = '';
  const radicaleServer = http.createServer((req, res) => {
    seenAuthHeader = String(req.headers.authorization ?? '');
    const urlPath = req.url ?? '/';
    if (req.method === 'GET' && urlPath === '/alice/shared/') {
      const mergedVEvents = Array.from(remoteResources.values())
        .map((ics) => {
          const m = ics.match(/BEGIN:VEVENT[\s\S]*?END:VEVENT/);
          return m ? m[0] : '';
        })
        .filter(Boolean)
        .join('\r\n');
      res.writeHead(200, { 'Content-Type': 'text/calendar; charset=utf-8' });
      res.end(`BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${mergedVEvents}\r\nEND:VCALENDAR\r\n`);
      return;
    }

    if (req.method === 'PUT' && urlPath.startsWith('/alice/shared/')) {
      const file = urlPath.replace('/alice/shared/', '');
      let body = '';
      req.on('data', (chunk) => {
        body += String(chunk);
      });
      req.on('end', () => {
        remoteResources.set(file, body);
        res.writeHead(201);
        res.end();
      });
      return;
    }

    if (req.method === 'DELETE' && urlPath.startsWith('/alice/shared/')) {
      const file = urlPath.replace('/alice/shared/', '');
      remoteResources.delete(file);
      res.writeHead(204);
      res.end();
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => radicaleServer.listen(0, '127.0.0.1', () => resolve()));
  const radicalePort = (radicaleServer.address() as AddressInfo).port;
  const db = openDatabase(':memory:');
  const app = createApiApp(db);
  const apiServer = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const apiPort = (apiServer.address() as AddressInfo).port;

  try {
    // Register Radicale calendar via REST API
    const regResp = await fetch(`http://127.0.0.1:${apiPort}/api/calendars`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Shared House',
        kind: 'radicale',
        color_hex: '#9B59B6',
        radicale_url: `http://127.0.0.1:${radicalePort}/alice/shared/`,
        radicale_username: 'alice',
        radicale_password: 'super-secret-password',
      }),
    });
    assert.equal(regResp.status, 201);
    const regData = (await regResp.json()) as {
      calendar: Record<string, unknown>;
    };
    assert.equal(regData.calendar.has_password, true);
    assert.equal(regData.calendar.radicale_password, undefined);

    const calId = String(regData.calendar.id);

    // Create local event inside Shared House calendar
    const localEv = createEvent(db, {
      calendar_id: calId,
      title: 'House Dinner',
      start_at: '2026-12-15T19:00:00Z',
      tier: 'important',
    });
    assert.equal(localEv.color_hex, '#9B59B6');

    // Trigger Radicale 2-way sync
    const syncRes = await syncRadicaleCalendar(db, calId, 'both');
    assert.equal(syncRes.imported, 1);
    assert.equal(syncRes.exported, 1); // House Dinner only (remote-1 is already remote)
    assert.ok(seenAuthHeader.startsWith('Basic '));
    assert.ok(remoteResources.has(`${localEv.id}.ics`));

    // Verify exported .ics endpoint
    const exportResp = await fetch(`http://127.0.0.1:${apiPort}/api/calendars/${calId}/export.ics`);
    assert.equal(exportResp.status, 200);
    const exportText = await exportResp.text();
    assert.ok(exportText.includes('Radicale Weekend Trip'));
    assert.ok(exportText.includes('House Dinner'));

    // Soft-delete local event and verify DELETE propagates to Radicale
    softDeleteEvent(db, localEv.id);
    const syncDelRes = await syncRadicaleCalendar(db, calId, 'export');
    assert.equal(syncDelRes.deleted_remote, 1);
    assert.equal(remoteResources.has(`${localEv.id}.ics`), false);

    // Verify LAN sync payload does not leak radicale_password
    const syncExchange = handleSyncExchange(db, {
      peer_id: 'peer-test',
      since: null,
      records: { events: [], scraped_candidates: [], swipes: [], settings: [] },
    });
    const syncedCals = syncExchange.changes.calendars ?? [];
    assert.ok(syncedCals.some((c) => c.id === calId));
    for (const c of syncedCals) {
      assert.equal(c.radicale_password, undefined);
    }

    // Deleting the calendar moves remaining events back to default-personal
    const delCalResp = await fetch(`http://127.0.0.1:${apiPort}/api/calendars/${calId}`, {
      method: 'DELETE',
    });
    assert.equal(delCalResp.status, 200);
    const remaining = listEvents(db, false);
    assert.ok(remaining.some((e) => e.title === 'Radicale Weekend Trip' && e.calendar_id === 'default-personal'));
  } finally {
    apiServer.closeAllConnections?.();
    radicaleServer.closeAllConnections?.();
    await new Promise<void>((r) => apiServer.close(() => r()));
    await new Promise<void>((r) => radicaleServer.close(() => r()));
  }
});

test('Event color and category stay linked 2-way across CRUD and category_colors settings updates', async () => {
  assert.equal(getColorForCategory('music'), DEFAULT_CATEGORY_COLORS.music);
  assert.equal(getColorForCategory('Konzert'), DEFAULT_CATEGORY_COLORS.music);
  assert.equal(getCategoryForColor(DEFAULT_CATEGORY_COLORS.work), 'work');

  const db = openDatabase(':memory:');
  const musicEv = createEvent(db, {
    title: 'Jazz Session',
    start_at: '2026-12-10T20:00:00Z',
    category: 'music',
    tier: 'possibility',
  });
  assert.equal(musicEv.color_hex, DEFAULT_CATEGORY_COLORS.music);

  // Changing category updates color_hex automatically
  const updatedToWork = updateEvent(db, musicEv.id, { category: 'work' })!;
  assert.equal(updatedToWork.category, 'work');
  assert.equal(updatedToWork.color_hex, DEFAULT_CATEGORY_COLORS.work);

  // Changing color_hex to a linked TimeTree swatch updates category automatically
  const updatedToHealth = updateEvent(db, musicEv.id, {
    color_hex: DEFAULT_CATEGORY_COLORS.health,
  })!;
  assert.equal(updatedToHealth.category, 'health');
  assert.equal(updatedToHealth.color_hex, DEFAULT_CATEGORY_COLORS.health);

  // Creating event by color infers linked category
  const adminByColor = createEvent(db, {
    title: 'Tax Deadline',
    start_at: '2026-12-20T12:00:00Z',
    color_hex: DEFAULT_CATEGORY_COLORS.admin,
    tier: 'deadline',
  });
  assert.equal(adminByColor.category, 'admin');

  // Updating category_colors via PATCH /api/settings recolors matching events
  const app = createApiApp(db);
  const srv = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (srv.address() as AddressInfo).port;
  try {
    const patchRes = await fetch(`http://127.0.0.1:${port}/api/settings`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category_colors: {
          ...DEFAULT_CATEGORY_COLORS,
          health: '#16A34A',
        },
        sync_category_events: true,
      }),
    });
    assert.equal(patchRes.status, 200);
    const body = (await patchRes.json()) as {
      recolored_events: number;
      settings: { category_colors: Record<string, string> };
    };
    assert.equal(body.settings.category_colors.health, '#16A34A');
    assert.equal(body.recolored_events, 1);
    assert.equal(getEventById(db, musicEv.id)?.color_hex, '#16A34A');
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('POST /api/swiping/swipe stores right-swiped event in chosen calendar_id', async () => {
  const db = openDatabase(':memory:');
  const app = createApiApp(db);
  const srv = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = (srv.address() as AddressInfo).port;

  try {
    const calRes = await fetch(`http://127.0.0.1:${port}/api/calendars`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Weekend Picks',
        kind: 'local',
        color_hex: '#2ECC71',
      }),
    });
    assert.equal(calRes.status, 201);
    const { calendar } = (await calRes.json()) as { calendar: { id: string } };

    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO scraped_candidates (
        id, dedup_key, source, external_id, title, description, start_at,
        end_at, venue, city, url, image_url, category, tags_json, price_eur,
        status, detail_fetched, created_at, updated_at, deleted_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, '', '', ?, '[]', 0, 'unseen', 0, ?, ?, NULL)
    `).run(
      'cand-cal-1',
      'dedup-cal-1',
      'generic',
      'ext-1',
      'Open Air Jazz',
      'Jazz concert',
      '2026-12-10T19:00:00Z',
      'Stadtpark',
      'Hamburg',
      'music',
      now,
      now
    );

    const swipeRes = await fetch(`http://127.0.0.1:${port}/api/swiping/swipe`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        candidate_id: 'cand-cal-1',
        direction: 'right',
        tier: 'important',
        calendar_id: calendar.id,
      }),
    });
    assert.equal(swipeRes.status, 200);
    const swipeData = (await swipeRes.json()) as {
      createdEvent: CalendarEvent | null;
    };
    assert.ok(swipeData.createdEvent);
    assert.equal(swipeData.createdEvent.calendar_id, calendar.id);
    assert.equal(swipeData.createdEvent.tier, 'important');
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

test('layoutTimedDayColumns arranges concurrent events side-by-side and resets columns per cluster', () => {
  const baseEvent: CalendarEvent = {
    id: 'e1',
    calendar_id: 'default-personal',
    external_uid: null,
    title: 'Event 1',
    description: '',
    start_at: '2026-12-10T09:00:00.000Z', // 10:00 Berlin (CET UTC+1)
    end_at: '2026-12-10T11:00:00.000Z', // 12:00 Berlin
    all_day: false,
    venue: '',
    city: '',
    url: '',
    image_url: '',
    source: 'manual',
    category: 'work',
    tags: [],
    price_eur: null,
    tier: 'important',
    color_hex: '#2ECC71',
    dedup_key: null,
    created_at: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
    deleted_at: null,
  };

  // Overlapping cluster:
  // e1: 10:00 - 12:00
  // e2: 10:30 - 11:30
  // e3: 11:00 - 12:30 (overlaps both e1 and e2 -> needs 3 columns)
  // Later separate cluster:
  // e4: 15:00 - 16:00 (no overlap -> 1 full-width column)
  const events: CalendarEvent[] = [
    baseEvent,
    {
      ...baseEvent,
      id: 'e2',
      title: 'Event 2',
      start_at: '2026-12-10T09:30:00.000Z',
      end_at: '2026-12-10T10:30:00.000Z',
    },
    {
      ...baseEvent,
      id: 'e3',
      title: 'Event 3',
      start_at: '2026-12-10T10:00:00.000Z',
      end_at: '2026-12-10T11:30:00.000Z',
    },
    {
      ...baseEvent,
      id: 'e4',
      title: 'Event 4',
      start_at: '2026-12-10T14:00:00.000Z',
      end_at: '2026-12-10T15:00:00.000Z',
    },
  ];

  const placements = layoutTimedDayColumns(events, 'Europe/Berlin');
  const p1 = placements.find((p) => p.event.id === 'e1')!;
  const p2 = placements.find((p) => p.event.id === 'e2')!;
  const p3 = placements.find((p) => p.event.id === 'e3')!;
  const p4 = placements.find((p) => p.event.id === 'e4')!;

  assert.equal(p1.colCount, 3);
  assert.equal(p2.colCount, 3);
  assert.equal(p3.colCount, 3);
  assert.deepEqual(
    new Set([p1.colIndex, p2.colIndex, p3.colIndex]),
    new Set([0, 1, 2])
  );

  // Separate later cluster gets full width
  assert.equal(p4.colCount, 1);
  assert.equal(p4.colIndex, 0);
  assert.equal(p4.colSpan, 1);
});

test('computeRescheduledEventTimes handles month drops, timed drops, all-day conversions, and forceAllDay', () => {
  // Timed event: Dec 10 14:00-15:30 Berlin (13:00Z - 14:30Z)
  const timedEv = {
    start_at: '2026-12-10T13:00:00.000Z',
    end_at: '2026-12-10T14:30:00.000Z',
    all_day: false,
  };

  // Month drop to Dec 15 preserves 14:00 Berlin local time and 90-min duration
  const monthDrop = computeRescheduledEventTimes(timedEv, { dateKey: '2026-12-15' }, 'Europe/Berlin');
  assert.equal(monthDrop.start_at, '2026-12-15T13:00:00.000Z');
  assert.equal(monthDrop.end_at, '2026-12-15T14:30:00.000Z');
  assert.equal(monthDrop.all_day, undefined);

  // Week/Day drop to Dec 16 at 09:15 Berlin preserves 90-min duration -> ends 10:45 Berlin
  const timedDrop = computeRescheduledEventTimes(
    timedEv,
    { dateKey: '2026-12-16', hour: 9, minute: 15 },
    'Europe/Berlin'
  );
  assert.equal(timedDrop.start_at, '2026-12-16T08:15:00.000Z');
  assert.equal(timedDrop.end_at, '2026-12-16T09:45:00.000Z');

  // Dragging an all-day multi-day event onto another Month day preserves its 2-day span
  const allDaySpan = {
    start_at: '2026-12-04T12:00:00.000Z',
    end_at: '2026-12-06T12:00:00.000Z',
    all_day: true,
  };
  const allDayMonthDrop = computeRescheduledEventTimes(
    allDaySpan,
    { dateKey: '2026-12-10' },
    'Europe/Berlin'
  );
  assert.equal(allDayMonthDrop.start_at, '2026-12-10T12:00:00.000Z');
  assert.equal(allDayMonthDrop.end_at, '2026-12-12T12:00:00.000Z');

  // Dragging an all-day event into a timed slot sets all_day=false and defaults to 60 min
  const allDayToTimed = computeRescheduledEventTimes(
    allDaySpan,
    { dateKey: '2026-12-11', hour: 16, minute: 30 },
    'Europe/Berlin'
  );
  assert.equal(allDayToTimed.all_day, false);
  assert.equal(allDayToTimed.start_at, '2026-12-11T15:30:00.000Z');
  assert.equal(allDayToTimed.end_at, '2026-12-11T16:30:00.000Z');

  // Dragging a timed event onto the Week All-day header marks it all_day=true
  const timedToAllDay = computeRescheduledEventTimes(
    timedEv,
    { dateKey: '2026-12-18', forceAllDay: true },
    'Europe/Berlin'
  );
  assert.equal(timedToAllDay.all_day, true);
  assert.equal(timedToAllDay.start_at, '2026-12-18T12:00:00.000Z');
  assert.equal(timedToAllDay.end_at, '2026-12-18T12:00:00.000Z');
});


