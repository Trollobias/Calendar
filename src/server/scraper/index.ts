import { randomUUID } from 'node:crypto';
import { buildDedupKey } from '../../shared/dedup.ts';
import type { EventSource } from '../../shared/types.ts';
import { getSettings, getWebsiteById, listWebsites, updateWebsite, type SqliteDb } from '../db.ts';
import { genericAdapter } from './genericAdapter.ts';
import { rausgegangenAdapter } from './rausgegangenAdapter.ts';
import { validatePublicScrapeUrl, type EventSourceAdapter, type ScrapedEventInput, type ScrapeOptions } from './types.ts';
import { parseWasgehtDetailHtml, wasgehtappAdapter } from './wasgehtappAdapter.ts';
import { getRankedSwipingDeck } from '../swiping.ts';

export const ADAPTERS: Record<string, EventSourceAdapter> = {
  wasgehtapp: wasgehtappAdapter,
  rausgegangen: rausgegangenAdapter,
  generic: genericAdapter,
};

export interface ScrapeResultSummary {
  fetched: number;
  inserted: number;
  skipped_duplicates: number;
  sources: string[];
  website_results?: Array<{ id: string; name: string; fetched: number; status: string }>;
}

export function upsertScrapedCandidates(
  db: SqliteDb,
  items: ScrapedEventInput[]
): { inserted: number; skipped_duplicates: number } {
  const existingEventKeys = new Set(
    (
      db
        .prepare('SELECT dedup_key FROM events WHERE deleted_at IS NULL AND dedup_key IS NOT NULL')
        .all() as Array<{ dedup_key: string }>
    ).map((r) => r.dedup_key)
  );
  const existingCandidateRows = db
    .prepare(
      'SELECT id, dedup_key, status, description, image_url, price_eur, url, detail_fetched FROM scraped_candidates WHERE deleted_at IS NULL'
    )
    .all() as Array<{
    id: string;
    dedup_key: string;
    status: string;
    description: string;
    image_url: string;
    price_eur: number | null;
    url: string;
    detail_fetched: number;
  }>;
  const existingCandidateByKey = new Map(existingCandidateRows.map((r) => [r.dedup_key, r]));

  const now = new Date().toISOString();
  const insertStmt = db.prepare(`
    INSERT INTO scraped_candidates (
      id, dedup_key, source, external_id, title, description,
      start_at, end_at, venue, city, url, image_url, category,
      tags_json, price_eur, status, detail_fetched, created_at, updated_at, deleted_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'unseen', ?, ?, ?, NULL)
  `);
  const enrichStmt = db.prepare(`
    UPDATE scraped_candidates SET
      description = ?, image_url = ?, price_eur = ?, url = ?, detail_fetched = ?, updated_at = ?
    WHERE id = ? AND status = 'unseen'
  `);

  let inserted = 0;
  let skippedDuplicates = 0;

  db.exec('BEGIN');
  try {
    for (const item of items) {
      const dedupKey = buildDedupKey(item.title, item.start_at, item.venue);
      const existingCand = existingCandidateByKey.get(dedupKey);
      if (existingCand || existingEventKeys.has(dedupKey)) {
        if (existingCand && existingCand.status === 'unseen') {
          const nextDesc =
            (item.description ?? '').length > existingCand.description.length
              ? item.description
              : existingCand.description;
          const nextImg =
            item.image_url &&
            item.image_url.startsWith('http') &&
            !existingCand.image_url.startsWith('http')
              ? item.image_url
              : existingCand.image_url || item.image_url || '';
          const nextPrice = existingCand.price_eur ?? item.price_eur ?? null;
          const nextUrl = existingCand.url || item.url || '';
          const nextDetailFetched =
            existingCand.detail_fetched || item.detail_fetched ? 1 : 0;
          if (
            nextDesc !== existingCand.description ||
            nextImg !== existingCand.image_url ||
            nextPrice !== existingCand.price_eur ||
            nextUrl !== existingCand.url ||
            nextDetailFetched !== existingCand.detail_fetched
          ) {
            enrichStmt.run(
              nextDesc,
              nextImg,
              nextPrice,
              nextUrl,
              nextDetailFetched,
              now,
              existingCand.id
            );
            existingCand.description = nextDesc;
            existingCand.image_url = nextImg;
            existingCand.price_eur = nextPrice;
            existingCand.url = nextUrl;
            existingCand.detail_fetched = nextDetailFetched;
          }
        }
        skippedDuplicates += 1;
        continue;
      }
      existingCandidateByKey.set(dedupKey, {
        id: '',
        dedup_key: dedupKey,
        status: 'unseen',
        description: item.description ?? '',
        image_url: item.image_url ?? '',
        price_eur: item.price_eur ?? null,
        url: item.url ?? '',
        detail_fetched: item.detail_fetched ? 1 : 0,
      });
      insertStmt.run(
        randomUUID(),
        dedupKey,
        item.source,
        item.external_id,
        item.title.trim(),
        item.description ?? '',
        item.start_at,
        item.end_at ?? null,
        item.venue ?? '',
        item.city ?? '',
        item.url ?? '',
        item.image_url ?? '',
        item.category ?? 'general',
        JSON.stringify(item.tags ?? []),
        item.price_eur ?? null,
        item.detail_fetched ? 1 : 0,
        now,
        now
      );
      inserted += 1;
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return { inserted, skipped_duplicates: skippedDuplicates };
}

export async function runWeeklyScrape(
  db: SqliteDb,
  options: ScrapeOptions & { sources?: EventSource[]; website_id?: string } = {}
): Promise<ScrapeResultSummary> {
  const settings = getSettings(db);
  const defaultTown = options.city?.trim() || settings.scrape_city || 'Berlin';
  const allItems: ScrapedEventInput[] = [];
  const usedSources: string[] = [];
  const websiteResults: Array<{ id: string; name: string; fetched: number; status: string }> = [];

  // Mode 1: Direct URL extraction or explicit source list
  if (options.url) {
    const adapter = ADAPTERS.generic;
    const items = await adapter.fetchEvents({ ...options, city: defaultTown });
    allItems.push(...items);
    usedSources.push('generic');
  } else if (options.sources && options.sources.length > 0 && !options.website_id) {
    for (const src of options.sources) {
      const adapter = ADAPTERS[src];
      if (!adapter) continue;
      try {
        const items = await adapter.fetchEvents({ ...options, city: defaultTown });
        allItems.push(...items);
        usedSources.push(src);
        websiteResults.push({
          id: src,
          name: src,
          fetched: items.length,
          status: `${items.length} fetched (${defaultTown})`,
        });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Fetch error';
        websiteResults.push({
          id: src,
          name: src,
          fetched: 0,
          status: `Error: ${errMsg}`,
        });
      }
    }
  } else {
    // Mode 2: Scrape from managed Website Manager entries in SQLite
    const targets = options.website_id
      ? [getWebsiteById(db, options.website_id)].filter((w): w is NonNullable<typeof w> => Boolean(w && !w.deleted_at))
      : listWebsites(db, false).filter((w) => w.enabled);

    for (const site of targets) {
      const adapter = ADAPTERS[site.adapter];
      if (!adapter) continue;
      const town = site.town.trim() || defaultTown;
      const now = new Date().toISOString();
      try {
        const siteUrl = site.url.trim() ? validatePublicScrapeUrl(site.url.trim()).toString() : undefined;
        const items = await adapter.fetchEvents({
          city: town,
          url: siteUrl,
          daysAhead: options.daysAhead,
        });
        const tagged = items.map((ev) => ({
          ...ev,
          venue: ev.venue || (site.adapter === 'generic' ? site.name : ''),
        }));
        allItems.push(...tagged);
        usedSources.push(site.name);
        const statusMsg = `${tagged.length} fetched (${town})`;
        updateWebsite(db, site.id, { last_scraped_at: now, last_status: statusMsg });
        websiteResults.push({ id: site.id, name: site.name, fetched: tagged.length, status: statusMsg });
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : 'Fetch error';
        updateWebsite(db, site.id, { last_scraped_at: now, last_status: `Error: ${errMsg}` });
        websiteResults.push({ id: site.id, name: site.name, fetched: 0, status: `Error: ${errMsg}` });
      }
    }
  }

  const { inserted, skipped_duplicates } = upsertScrapedCandidates(db, allItems);
  return {
    fetched: allItems.length,
    inserted,
    skipped_duplicates,
    sources: usedSources,
    website_results: websiteResults.length > 0 ? websiteResults : undefined,
  };
}

export async function enrichPendingWasgehtDetails(db: SqliteDb, batchLimit = 24): Promise<number> {
  const pendingRows = db
    .prepare(
      `SELECT id, description, image_url, price_eur, url
       FROM scraped_candidates
       WHERE status = 'unseen'
         AND deleted_at IS NULL
         AND source = 'wasgehtapp'
         AND detail_fetched = 0
         AND url LIKE '%wasgehtapp.de/termin_details.php%'`
    )
    .all() as Array<{
    id: string;
    description: string;
    image_url: string;
    price_eur: number | null;
    url: string;
  }>;

  if (pendingRows.length === 0) return 0;

  // Prioritize enriching cards near the top of the ranked swipe deck first
  const pendingById = new Map(pendingRows.map((r) => [r.id, r]));
  const rankedDeck = getRankedSwipingDeck(db);
  const ordered: typeof pendingRows = [];
  for (const cand of rankedDeck) {
    const match = pendingById.get(cand.id);
    if (match) {
      ordered.push(match);
      pendingById.delete(cand.id);
    }
    if (ordered.length >= batchLimit) break;
  }
  for (const rest of pendingById.values()) {
    if (ordered.length >= batchLimit) break;
    ordered.push(rest);
  }

  const headers = {
    'User-Agent':
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
    Accept: 'text/html,application/xhtml+xml',
    Cookie: 'JSC=1',
  };

  const updateStmt = db.prepare(`
    UPDATE scraped_candidates SET
      description = ?, image_url = ?, price_eur = ?, detail_fetched = 1, updated_at = ?
    WHERE id = ?
  `);

  let updatedCount = 0;
  const CONCURRENCY = 6;

  for (let i = 0; i < ordered.length; i += CONCURRENCY) {
    const chunk = ordered.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (row) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 4500);
        try {
          const detailUrl = new URL(row.url);
          detailUrl.searchParams.set('bb', '1');
          const resp = await fetch(detailUrl.toString(), { signal: controller.signal, headers });
          const now = new Date().toISOString();
          if (!resp.ok) {
            updateStmt.run(row.description, row.image_url, row.price_eur, now, row.id);
            return;
          }
          const html = await resp.text();
          const detail = parseWasgehtDetailHtml(html, detailUrl.toString());
          const nextDesc =
            detail.description.length > row.description.length ? detail.description : row.description;
          const nextImg = detail.imageUrl || row.image_url;
          const nextPrice = row.price_eur ?? detail.priceEur ?? null;
          updateStmt.run(nextDesc, nextImg, nextPrice, now, row.id);
          updatedCount += 1;
        } catch {
          // Leave detail_fetched=0 on transient network error so it can retry later
        } finally {
          clearTimeout(timer);
        }
      })
    );
  }

  return updatedCount;
}
