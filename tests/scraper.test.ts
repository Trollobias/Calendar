import assert from 'node:assert/strict';
import test from 'node:test';
import { createApiApp } from '../src/server/app.ts';
import { createEvent, openDatabase } from '../src/server/db.ts';
import { genericAdapter } from '../src/server/scraper/genericAdapter.ts';
import { upsertScrapedCandidates } from '../src/server/scraper/index.ts';
import { rausgegangenAdapter } from '../src/server/scraper/rausgegangenAdapter.ts';
import {
  cleanDescriptionText,
  extractPriceFromDescription,
  validatePublicScrapeUrl,
} from '../src/server/scraper/types.ts';
import { parseWasgehtDetailHtml, wasgehtappAdapter } from '../src/server/scraper/wasgehtappAdapter.ts';

test('wasgehtapp, rausgegangen, and generic HTML/JSON-LD extraction + deduplication', () => {
  const wgaHtml = `
    <div class="wga-event-card" data-event-id="w1" data-category="music" data-start-at="2026-12-02T20:00:00+01:00">
      <h2 class="wga-title">Indie Night Berlin</h2>
      <span class="wga-venue">Lido Kreuzberg</span>
      <p class="wga-desc">Live guitars and synth pop.</p>
      <span class="wga-price">15 €</span>
      <a href="/events/indie-night">Details</a>
    </div>
  `;
  const wgaItems = wasgehtappAdapter.parseHtml(wgaHtml, 'https://wasgehtapp.de/berlin', 'Berlin');
  assert.equal(wgaItems.length, 1);
  assert.equal(wgaItems[0].title, 'Indie Night Berlin');
  assert.equal(wgaItems[0].price_eur, 15);
  assert.equal(wgaItems[0].source, 'wasgehtapp');

  const rgHtml = `
    <a class="event-tile" href="/events/indie-night" data-category="music" data-start="2026-12-02T20:15:00+01:00">
      <h3 class="event-tile__title">Indie Night Berlin!</h3>
      <span class="event-tile__venue">Lido Kreuzberg</span>
      <span class="event-tile__price">15,00 EUR</span>
    </a>
  `;
  const rgItems = rausgegangenAdapter.parseHtml(rgHtml, 'https://rausgegangen.de/en/berlin/', 'Berlin');
  assert.equal(rgItems.length, 1);
  assert.equal(rgItems[0].source, 'rausgegangen');

  const jsonLdHtml = `
    <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Event",
        "name": "Morning Design Talk",
        "startDate": "2026-12-04T10:00:00+01:00",
        "description": "Design systems meetup. Entry 12,50 € at the door.",
        "image": "https://example.org/photos/talk.jpg",
        "location": { "@type": "Place", "name": "Betahaus" }
      }
    </script>
  `;
  const genericItems = genericAdapter.parseHtml(jsonLdHtml, 'https://example.org/events', 'Berlin');
  assert.equal(genericItems.length, 1);
  assert.equal(genericItems[0].title, 'Morning Design Talk');
  assert.equal(genericItems[0].price_eur, 12.5);
  assert.equal(genericItems[0].image_url, 'https://example.org/photos/talk.jpg');
  assert.match(genericItems[0].description, /Design systems meetup/);

  // Deduplication across sources (same normalized title, hour bucket, venue) and existing calendar events
  const db = openDatabase(':memory:');
  createEvent(db, {
    title: 'Morning Design Talk',
    start_at: '2026-12-04T10:00:00+01:00',
    venue: 'Betahaus',
    tier: 'important',
  });

  const summary = upsertScrapedCandidates(db, [...wgaItems, ...rgItems, ...genericItems]);
  assert.equal(summary.inserted, 1); // Only wgaItems[0]; rgItems[0] dedups against wgaItems[0], genericItems[0] dedups against existing event
  assert.equal(summary.skipped_duplicates, 2);
});

test('extracts original photos, cleaned descriptions, and description prices accurately', () => {
  const detailHtml = `
    <div class="detail_image">
      <img src="images/termine/46872158.jpg?date=abc123" class="im"/>
    </div>
    <div class="details">
      <div class="beschreibung makelinks">
        <p>Festliches Weihnachtskonzert mit über 40 Musikern am 02.12.2026 um 19:30 Uhr.</p>
        <p>Preis/Tickets (ab): ab 21,30 €</p>
      </div>
    </div>
  `;
  const detail = parseWasgehtDetailHtml(
    detailHtml,
    'https://www.wasgehtapp.de/termin_details.php?id=46872158&date=2026-12-02&bb=1'
  );
  assert.equal(detail.imageUrl, 'https://www.wasgehtapp.de/images/termine/46872158.jpg?date=abc123');
  assert.equal(detail.priceEur, 21.3);
  assert.match(detail.description, /Festliches Weihnachtskonzert/);

  assert.equal(extractPriceFromDescription('Montag 30.11.2026 tür 19:00 29,45€ via Eventim'), 29.45);
  assert.equal(extractPriceFromDescription('VVK 15,- € / AK 18 €'), 15);
  assert.equal(extractPriceFromDescription('Eintritt frei, Spenden willkommen'), 0);
  assert.equal(extractPriceFromDescription('Über 60 Konzerte und 90s Indie Pop um 20:00 Uhr.'), null);

  assert.equal(cleanDescriptionText('&lt;p&gt;Hallo Welt&lt;br&gt;Zeile 2&lt;/p&gt;'), 'Hallo Welt\nZeile 2');
});

test('SSRF URL validation blocks loopback, metadata, and RFC1918 addresses', async () => {
  assert.throws(() => validatePublicScrapeUrl('http://127.0.0.1:3000/secret'));
  assert.throws(() => validatePublicScrapeUrl('http://169.254.169.254/latest/meta-data/'));
  assert.throws(() => validatePublicScrapeUrl('http://192.168.1.20/admin'));
  assert.throws(() => validatePublicScrapeUrl('file:///etc/passwd'));
  const ok = validatePublicScrapeUrl('https://rausgegangen.de/en/berlin/');
  assert.equal(ok.hostname, 'rausgegangen.de');

  const db = openDatabase(':memory:');
  const app = createApiApp(db);
  const srv = await new Promise<{ server: ReturnType<typeof app.listen>; port: number }>((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      resolve({ server, port: addr.port });
    });
  });
  try {
    const res = await fetch(
      `http://127.0.0.1:${srv.port}/api/image-proxy?url=${encodeURIComponent('http://127.0.0.1:3000/secret.png')}`
    );
    assert.equal(res.status, 400);
  } finally {
    srv.server.closeAllConnections?.();
    await new Promise<void>((r) => srv.server.close(() => r()));
  }
});
