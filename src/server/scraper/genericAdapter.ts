import * as cheerio from 'cheerio';
import {
  cleanDescriptionText,
  extractPriceFromDescription,
  normalizeSafeExternalUrl,
  normalizeSafeImageUrl,
  parsePriceEur,
  pickCategoryImage,
  validatePublicScrapeUrl,
  type EventSourceAdapter,
  type ScrapedEventInput,
  type ScrapeOptions,
} from './types.ts';

function extractJsonLdImage(rawImg: unknown, baseUrl: string): string {
  if (!rawImg) return '';
  if (typeof rawImg === 'string') return normalizeSafeImageUrl(rawImg, baseUrl);
  if (Array.isArray(rawImg)) {
    for (const entry of rawImg) {
      const found = extractJsonLdImage(entry, baseUrl);
      if (found) return found;
    }
    return '';
  }
  if (typeof rawImg === 'object') {
    const obj = rawImg as Record<string, unknown>;
    return normalizeSafeImageUrl(String(obj.url ?? obj.contentUrl ?? ''), baseUrl);
  }
  return '';
}

function extractJsonLdEvents($: cheerio.CheerioAPI, baseUrl: string, cityFallback: string): ScrapedEventInput[] {
  const ogImage = normalizeSafeImageUrl($('meta[property="og:image"]').attr('content') || '', baseUrl);
  const ogDesc = cleanDescriptionText(
    $('meta[property="og:description"]').attr('content') ||
      $('meta[name="description"]').attr('content') ||
      ''
  );
  const results: ScrapedEventInput[] = [];
  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw);
      const list = Array.isArray(parsed)
        ? parsed
        : parsed['@graph'] && Array.isArray(parsed['@graph'])
          ? parsed['@graph']
          : [parsed];

      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const typeVal = String(item['@type'] ?? '').toLowerCase();
        if (!typeVal.includes('event')) continue;

        const title = String(item.name ?? '').trim();
        const startAt = String(item.startDate ?? '').trim();
        if (!title || !startAt) continue;

        const loc = item.location ?? {};
        const venue = String(loc.name ?? loc.address?.streetAddress ?? '').trim();
        const city = String(loc.address?.addressLocality ?? cityFallback).trim() || cityFallback;
        const desc = cleanDescriptionText(String(item.description ?? '')) || ogDesc;
        const offers = Array.isArray(item.offers) ? item.offers[0] : item.offers;
        const price =
          (offers ? parsePriceEur(offers.price ?? offers.lowPrice ?? '') : null) ??
          extractPriceFromDescription(desc);
        const url = normalizeSafeExternalUrl(String(item.url ?? ''), baseUrl);
        const category = String(item.eventAttendanceMode ? 'general' : item.genre ?? 'general');
        const originalImg = extractJsonLdImage(item.image, baseUrl);

        results.push({
          source: 'generic',
          external_id: String(item.identifier ?? url ?? title).slice(0, 64),
          title,
          description: desc,
          start_at: new Date(startAt).toISOString(),
          end_at: item.endDate ? new Date(String(item.endDate)).toISOString() : null,
          venue,
          city,
          url,
          image_url: originalImg || (list.length === 1 ? ogImage : '') || pickCategoryImage(category, `${title} ${desc}`),
          category,
          tags: Array.isArray(item.keywords)
            ? item.keywords.map(String).slice(0, 5)
            : typeof item.keywords === 'string'
              ? item.keywords.split(',').map((s: string) => s.trim()).filter(Boolean).slice(0, 5)
              : [],
          price_eur: price,
        });
      }
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });
  return results;
}

export function parseGenericEventHtml(
  html: string,
  baseUrl: string,
  cityFallback = 'Berlin',
  sourceOverride: ScrapedEventInput['source'] = 'generic'
): ScrapedEventInput[] {
  const $ = cheerio.load(html);
  const jsonLd = extractJsonLdEvents($, baseUrl, cityFallback).map((item) => ({
    ...item,
    source: sourceOverride,
  }));
  if (jsonLd.length > 0) {
    return jsonLd;
  }

  const ogImage = normalizeSafeImageUrl($('meta[property="og:image"]').attr('content') || '', baseUrl);
  const ogDesc = cleanDescriptionText(
    $('meta[property="og:description"]').attr('content') ||
      $('meta[name="description"]').attr('content') ||
      ''
  );

  // Fallback heuristic: look for <article>, [itemtype*="Event"], or .event cards with <time datetime>
  const results: ScrapedEventInput[] = [];
  const candidates = $('[itemtype*="Event"], article, .event-card, .event-item, .event');
  candidates.each((idx, el) => {
    const node = $(el);
    const title = (
      node.find('[itemprop="name"], h1, h2, h3, .event-title, .title').first().text() || ''
    ).trim();
    const timeEl = node.find('time[datetime], [itemprop="startDate"]').first();
    const rawDate = timeEl.attr('datetime') || timeEl.attr('content') || timeEl.text().trim();
    if (!title || !rawDate) return;

    const parsedDate = new Date(rawDate);
    if (Number.isNaN(parsedDate.getTime())) return;

    const venue = (
      node.find('[itemprop="location"], .venue, .location, .event-venue').first().text() || ''
    ).trim();
    const descBlocks = node
      .find('[itemprop="description"], .description, .event-description, .excerpt, p')
      .map((_, p) => cleanDescriptionText($(p).html() || $(p).text()))
      .get()
      .filter(Boolean);
    const desc =
      descBlocks.length > 0
        ? Array.from(new Set(descBlocks)).join('\n')
        : candidates.length === 1
          ? ogDesc
          : '';
    const priceText = node.find('.price, [itemprop="price"]').first().text();
    const priceEur = parsePriceEur(priceText) ?? extractPriceFromDescription(`${priceText}\n${desc}`);
    const linkHref = node.find('a[href]').first().attr('href') || '';
    const category = (node.attr('data-category') || node.find('.category').first().text() || 'general').trim();
    const imgEl = node.find('img').first();
    const rawImg =
      imgEl.attr('data-src') ||
      imgEl.attr('data-lazy-src') ||
      imgEl.attr('src') ||
      imgEl.attr('srcset') ||
      '';
    const originalImg =
      normalizeSafeImageUrl(rawImg, baseUrl) || (candidates.length === 1 ? ogImage : '');

    results.push({
      source: sourceOverride,
      external_id: `${sourceOverride}-${idx}-${title.slice(0, 20)}`,
      title,
      description: desc,
      start_at: parsedDate.toISOString(),
      end_at: null,
      venue,
      city: cityFallback,
      url: normalizeSafeExternalUrl(linkHref, baseUrl),
      image_url: originalImg || pickCategoryImage(category, `${title} ${desc}`),
      category: category.toLowerCase(),
      tags: [],
      price_eur: priceEur,
    });
  });

  return results;
}

export const genericAdapter: EventSourceAdapter = {
  name: 'generic',
  parseHtml(html: string, baseUrl: string, city = 'Berlin'): ScrapedEventInput[] {
    return parseGenericEventHtml(html, baseUrl, city, 'generic');
  },
  async fetchEvents(options: ScrapeOptions = {}): Promise<ScrapedEventInput[]> {
    const city = options.city ?? 'Berlin';
    if (!options.url) {
      return [];
    }
    const safeUrl = validatePublicScrapeUrl(options.url);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    try {
      const resp = await fetch(safeUrl.toString(), {
        signal: controller.signal,
        headers: { 'User-Agent': 'CalendarSorterBot/1.0 (+local-first)' },
      });
      if (!resp.ok) {
        throw new Error(`HTTP ${resp.status} while fetching ${safeUrl.hostname}`);
      }
      const html = await resp.text();
      return this.parseHtml(html, safeUrl.toString(), city);
    } finally {
      clearTimeout(timeout);
    }
  },
};
