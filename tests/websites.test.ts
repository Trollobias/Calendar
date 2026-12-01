import assert from 'node:assert/strict';
import type { Express } from 'express';
import type { AddressInfo } from 'node:net';
import test from 'node:test';
import { createApiApp } from '../src/server/app.ts';
import { listWebsites, openDatabase, updateSettings } from '../src/server/db.ts';
import { runWeeklyScrape } from '../src/server/scraper/index.ts';
import { normalizeTownSlug } from '../src/server/scraper/types.ts';
import { triggerHomeWifiSync } from '../src/server/sync.ts';

async function listenEphemeral(app: Express) {
  return await new Promise<{ server: ReturnType<Express['listen']>; port: number }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as AddressInfo;
      resolve({ server, port: addr.port });
    });
  });
}

test('normalizeTownSlug converts German umlauts and whitespace cleanly', () => {
  assert.equal(normalizeTownSlug('Köln'), 'koeln');
  assert.equal(normalizeTownSlug('München'), 'muenchen');
  assert.equal(normalizeTownSlug('Düsseldorf'), 'duesseldorf');
  assert.equal(normalizeTownSlug('Berlin'), 'berlin');
});

test('Website Manager API CRUD, town inheritance, SSRF validation, and 2-way sync', async () => {
  const dbA = openDatabase(':memory:');
  const dbB = openDatabase(':memory:');

  // Default websites exist on fresh DB
  const initialSites = listWebsites(dbA);
  assert.equal(initialSites.length, 2);
  assert.deepEqual(
    initialSites.map((s) => s.adapter),
    ['wasgehtapp', 'rausgegangen']
  );

  const appA = createApiApp(dbA);
  const appB = createApiApp(dbB);
  const srvA = await listenEphemeral(appA);
  const srvB = await listenEphemeral(appB);

  try {
    // Reject private/SSRF URL on custom website creation
    const badRes = await fetch(`http://127.0.0.1:${srvA.port}/api/websites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Internal Probe',
        adapter: 'generic',
        url: 'http://169.254.169.254/latest/meta-data/',
      }),
    });
    assert.equal(badRes.status, 400);

    // Add a valid venue website & update default town to Köln
    const addRes = await fetch(`http://127.0.0.1:${srvA.port}/api/websites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Gebäude 9',
        adapter: 'generic',
        url: 'https://gebaeude9.de/konzerte',
        town: 'Köln',
      }),
    });
    assert.equal(addRes.status, 201);
    const { website } = (await addRes.json()) as { website: { id: string; name: string; town: string } };
    assert.equal(website.name, 'Gebäude 9');
    assert.equal(website.town, 'Köln');

    updateSettings(dbA, {
      scrape_city: 'Köln',
      home_wifi_ssid: 'HomeNet',
      sync_target_url: `http://127.0.0.1:${srvB.port}`,
    });

    // Scrape default wasgehtapp, rausgegangen (blocked 403), and custom venue website using deterministic HTTP fixtures
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.startsWith(`http://127.0.0.1:${srvA.port}`) || urlStr.startsWith(`http://127.0.0.1:${srvB.port}`)) {
        return origFetch(input, init);
      }
      if (urlStr === 'https://www.wasgehtapp.de/staedte.php') {
        return new Response(
          '<a href="index.php?geo_id=51407&ort=K%C3%B6ln">Köln</a>',
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.startsWith('https://www.wasgehtapp.de/index.php')) {
        return new Response(
          `
          <div class="termin inline">
            <div class="kat_ind konzert"><b>Konzert</b></div>
            <h3 class="titel"><a href="termin_details.php?id=9901&date=2026-12-02" class="target">Kölner Live Session</a></h3>
            <div class="subtitel">Live indie band, <a class="tag">indie</a></div>
            <div class="zeitloc"><span class="zeit">20:30 Uhr</span> <a class="location">Bumann & Sohn</a></div>
          </div>
          `,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      if (urlStr.includes('rausgegangen.de')) {
        return new Response('<html>Establishing a secure connection</html>', {
          status: 403,
          headers: { 'cdn-challenge': 'true' },
        });
      }
      if (urlStr.includes('gebaeude9.de')) {
        return new Response(
          `
          <script type="application/ld+json">
            {"@context":"https://schema.org","@type":"Event","name":"Gebäude 9 Showcase","startDate":"2026-12-03T21:00:00+01:00"}
          </script>
          `,
          { status: 200, headers: { 'Content-Type': 'text/html' } }
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const summary = await runWeeklyScrape(dbA, { sources: undefined });
      assert.ok(summary.sources.includes('wasgehtapp'));
      assert.ok(summary.sources.includes('Gebäude 9'));
      assert.equal(summary.inserted, 2);

      const updatedSites = listWebsites(dbA);
      const wga = updatedSites.find((s) => s.adapter === 'wasgehtapp');
      const rg = updatedSites.find((s) => s.adapter === 'rausgegangen');
      const g9 = updatedSites.find((s) => s.id === website.id);
      assert.ok(wga?.last_status?.includes('(Köln)'));
      assert.ok(rg?.last_status?.includes('Error: Blocked by rausgegangen.de'));
      assert.ok(g9?.last_status?.includes('(Köln)'));
    } finally {
      globalThis.fetch = origFetch;
    }

    // 2-way sync propagates custom venue website to peer B
    const syncRes = await triggerHomeWifiSync(dbA, { currentSsid: 'HomeNet' });
    assert.equal(syncRes.last_status, 'synced');
    const peerBSites = listWebsites(dbB);
    assert.ok(peerBSites.some((s) => s.id === website.id && s.name === 'Gebäude 9'));

    // Delete on A propagates tombstone to B
    await new Promise((r) => setTimeout(r, 15));
    const delRes = await fetch(`http://127.0.0.1:${srvA.port}/api/websites/${website.id}`, {
      method: 'DELETE',
    });
    assert.equal(delRes.status, 200);
    await triggerHomeWifiSync(dbA, { currentSsid: 'HomeNet' });
    assert.ok(!listWebsites(dbB).some((s) => s.id === website.id));
  } finally {
    srvA.server.closeAllConnections?.();
    srvB.server.closeAllConnections?.();
    await Promise.all([
      new Promise<void>((r) => srvA.server.close(() => r())),
      new Promise<void>((r) => srvB.server.close(() => r())),
    ]);
  }
});
