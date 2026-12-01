import * as cheerio from 'cheerio';
import { parseGenericEventHtml } from './genericAdapter.ts';
import {
  cleanDescriptionText,
  extractPriceFromDescription,
  normalizeSafeExternalUrl,
  normalizeSafeImageUrl,
  normalizeTownSlug,
  parsePriceEur,
  pickCategoryImage,
  validatePublicScrapeUrl,
  type EventSourceAdapter,
  type ScrapedEventInput,
  type ScrapeOptions,
} from './types.ts';

export const rausgegangenAdapter: EventSourceAdapter = {
  name: 'rausgegangen',
  parseHtml(html: string, baseUrl: string, city = 'Berlin'): ScrapedEventInput[] {
    const $ = cheerio.load(html);
    const parsed: ScrapedEventInput[] = [];

    $('.event-tile, a[href*="/events/"]').each((idx, el) => {
      const tile = $(el);
      const title = (
        tile.find('h2, h3, .event-tile__title, [data-testid="event-title"]').first().text() || ''
      ).trim();
      const rawStart =
        tile.attr('data-start') ||
        tile.find('time[datetime]').first().attr('datetime') ||
        '';
      if (!title || !rawStart) return;
      const dt = new Date(rawStart);
      if (Number.isNaN(dt.getTime())) return;

      const venue = (
        tile.find('.event-tile__venue, .venue, [data-testid="event-venue"]').first().text() || ''
      ).trim();
      const desc = cleanDescriptionText(
        tile.find('.event-tile__desc, .description, p').first().html() ||
          tile.find('.event-tile__desc, .description, p').first().text()
      );
      const category = (
        tile.attr('data-category') ||
        tile.find('.event-tile__category, .category').first().text() ||
        'general'
      )
        .trim()
        .toLowerCase();
      const priceText = tile.find('.event-tile__price, .price').first().text();
      const priceEur = parsePriceEur(priceText) ?? extractPriceFromDescription(desc);
      const href = tile.is('a') ? tile.attr('href') || '' : tile.find('a[href]').first().attr('href') || '';
      const imgEl = tile.find('img').first();
      const rawImg = imgEl.attr('data-src') || imgEl.attr('src') || imgEl.attr('srcset') || '';
      const originalImg = normalizeSafeImageUrl(rawImg, baseUrl);

      parsed.push({
        source: 'rausgegangen',
        external_id: tile.attr('data-id') || `rg-${idx}`,
        title,
        description: desc,
        start_at: dt.toISOString(),
        end_at: null,
        venue,
        city,
        url: normalizeSafeExternalUrl(href, baseUrl),
        image_url: originalImg || pickCategoryImage(category, `${title} ${desc}`),
        category,
        tags: [],
        price_eur: priceEur,
      });
    });

    if (parsed.length > 0) return parsed;
    return parseGenericEventHtml(html, baseUrl, city, 'rausgegangen');
  },

  async fetchEvents(options: ScrapeOptions = {}): Promise<ScrapedEventInput[]> {
    const city = (options.city ?? 'Berlin').trim() || 'Berlin';
    const slug = normalizeTownSlug(city);
    const targetUrl = options.url
      ? validatePublicScrapeUrl(options.url).toString()
      : `https://rausgegangen.de/en/${encodeURIComponent(slug)}/`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 5000);
    try {
      const resp = await fetch(targetUrl, {
        signal: controller.signal,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
          Accept: 'text/html,application/xhtml+xml',
        },
      });

      if (resp.status === 403 || resp.headers.get('cdn-challenge') === 'true') {
        throw new Error('Blocked by rausgegangen.de bot protection (HTTP 403)');
      }
      if (!resp.ok) {
        throw new Error(`rausgegangen.de returned HTTP ${resp.status}`);
      }

      const html = await resp.text();
      if (html.includes('bunny-shield') || html.includes('Establishing a secure connection')) {
        throw new Error('Blocked by rausgegangen.de browser verification challenge');
      }

      return this.parseHtml(html, targetUrl, city);
    } finally {
      clearTimeout(timeout);
    }
  },
};
