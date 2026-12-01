import assert from 'node:assert/strict';
import type { Express } from 'express';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApiApp } from '../src/server/app.ts';
import { buildMorningBriefing } from '../src/server/briefing.ts';
import {
  createEvent,
  getEventById,
  openDatabase,
  softDeleteEvent,
  updateEvent,
  updateSettings,
} from '../src/server/db.ts';
import { triggerHomeWifiSync } from '../src/server/sync.ts';

async function listenEphemeral(app: Express) {
  return await new Promise<{ server: ReturnType<Express['listen']>; port: number }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port });
    });
  });
}

test('2-way LWW sync + tombstone deletion propagation between two SQLite peers', async () => {
  const dbA = openDatabase(':memory:');
  const dbB = openDatabase(':memory:');

  const appB = createApiApp(dbB);
  const { server: serverB, port } = await listenEphemeral(appB);
  const peerBUrl = `http://127.0.0.1:${port}`;

  try {
    updateSettings(dbA, {
      home_wifi_ssid: 'MyHomeWiFi',
      sync_target_url: peerBUrl,
      auto_sync_on_home_wifi: true,
    });

    const evA = createEvent(dbA, {
      id: 'evt-shared',
      title: 'Initial Title on A',
      start_at: '2026-12-03T18:00:00+01:00',
      tier: 'important',
      color_hex: '#D97706',
    });

    const evB = createEvent(dbB, {
      id: 'evt-from-b',
      title: 'Deadline on B',
      start_at: '2026-12-20T12:00:00+01:00',
      tier: 'deadline',
      color_hex: '#DC2626',
    });

    // Sync skipped when off home Wi-Fi
    const skipped = await triggerHomeWifiSync(dbA, { currentSsid: 'CafeGuestWiFi' });
    assert.equal(skipped.last_status, 'skipped_off_home_wifi');

    // Sync succeeds on Home Wi-Fi
    const synced1 = await triggerHomeWifiSync(dbA, { currentSsid: 'MyHomeWiFi' });
    assert.equal(synced1.last_status, 'synced');
    assert.ok(getEventById(dbA, evB.id));
    assert.ok(getEventById(dbB, evA.id));

    // Newer update on B wins LWW
    await new Promise((r) => setTimeout(r, 15));
    updateEvent(dbB, 'evt-shared', { title: 'Updated Newer Title on B', color_hex: '#1D4ED8' });

    const synced2 = await triggerHomeWifiSync(dbA, { currentSsid: 'MyHomeWiFi' });
    assert.equal(synced2.last_status, 'synced');
    assert.equal(getEventById(dbA, 'evt-shared')?.title, 'Updated Newer Title on B');
    assert.equal(getEventById(dbA, 'evt-shared')?.color_hex, '#1D4ED8');

    // Tombstone deletion on A propagates to B without resurrection
    await new Promise((r) => setTimeout(r, 15));
    softDeleteEvent(dbA, evB.id);
    const synced3 = await triggerHomeWifiSync(dbA, { currentSsid: 'MyHomeWiFi' });
    assert.equal(synced3.last_status, 'synced');
    assert.ok(getEventById(dbB, evB.id)?.deleted_at !== null);
  } finally {
    serverB.closeAllConnections?.();
    await new Promise<void>((resolve) => serverB.close(() => resolve()));
  }
});

test('Morning briefing & Express API CRUD round-trip', async () => {
  const db = openDatabase(':memory:');
  const now = new Date('2026-11-30T06:30:00Z'); // 07:30 Europe/Berlin

  createEvent(db, {
    title: 'Far Deadline',
    start_at: '2027-02-01T12:00:00+01:00',
    tier: 'deadline',
  });
  createEvent(db, {
    title: 'Week Important',
    start_at: '2026-12-05T15:00:00+01:00',
    tier: 'important',
  });
  createEvent(db, {
    title: 'Today Possibility',
    start_at: '2026-11-30T20:00:00+01:00',
    tier: 'possibility',
  });
  createEvent(db, {
    title: 'Tomorrow Possibility (Hidden in Briefing)',
    start_at: '2026-12-01T20:00:00+01:00',
    tier: 'possibility',
  });

  const briefing = buildMorningBriefing(db, now);
  assert.equal(briefing.deadlines.length, 1);
  assert.equal(briefing.important_upcoming.length, 1);
  assert.equal(briefing.today_items.length, 1);
  assert.equal(briefing.hidden_future_count, 1);

  const app = createApiApp(db);
  const { server: srv, port } = await listenEphemeral(app);

  try {
    const createRes = await fetch(`http://127.0.0.1:${port}/api/events`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        title: 'API Created Event',
        start_at: '2026-11-30T16:00:00+01:00',
        tier: 'important',
        color_hex: '#4F46E5',
      }),
    });
    assert.equal(createRes.status, 201);
    const { event } = (await createRes.json()) as { event: { id: string; color_hex: string } };
    assert.equal(event.color_hex, '#4F46E5');

    const delRes = await fetch(`http://127.0.0.1:${port}/api/events/${event.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    assert.ok(getEventById(db, event.id)?.deleted_at !== null);
  } finally {
    srv.closeAllConnections?.();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
