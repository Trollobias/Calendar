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

function parseBerlinDateTime(dateStr: string, timeText: string): string | null {
  const match = timeText.match(/(\d{1,2}):(\d{2})/);
  const hh = match ? match[1].padStart(2, '0') : '20';
  const mm = match ? match[2] : '00';
  const probe = new Date(`${dateStr}T${hh}:${mm}:00Z`);
  if (Number.isNaN(probe.getTime())) return null;

  const tzParts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Berlin',
    timeZoneName: 'shortOffset',
  }).formatToParts(probe);
  const offsetStr = tzParts.find((p) => p.type === 'timeZoneName')?.value ?? 'GMT+1';
  const offMatch = offsetStr.match(/GMT([+-]\d{1,2})(?::(\d{2}))?/);
  const offHours = offMatch ? Number.parseInt(offMatch[1], 10) : 1;
  const offMins = offMatch && offMatch[2] ? Number.parseInt(offMatch[2], 10) : 0;
  const sign = offHours >= 0 ? '+' : '-';
  const absH = String(Math.abs(offHours)).padStart(2, '0');
  const absM = String(offMins).padStart(2, '0');

  const isoWithOffset = `${dateStr}T${hh}:${mm}:00${sign}${absH}:${absM}`;
  const parsed = new Date(isoWithOffset);
  return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
}

function mapCategoryFromClass(classAttr: string): string {
  const tokens = classAttr.toLowerCase().split(/\s+/);
  const map: Record<string, string> = {
    konzert: 'music',
    party: 'club',
    buehne: 'theater',
    kino: 'cinema',
    kunst: 'art',
    wort: 'literature',
    sonstiges: 'general',
  };
  for (const t of tokens) {
    if (map[t]) return map[t];
  }
  return 'general';
}

export function parseWasgehtDetailHtml(
  html: string,
  detailUrl: string
): { imageUrl: string; description: string; priceEur: number | null } {
  const $ = cheerio.load(html);

  const rawImg =
    $('.detail_image img.im').first().attr('src') ||
    $('.detail_image img').first().attr('src') ||
    $('meta[property="og:image"]').attr('content') ||
    '';
  const imageUrl = normalizeSafeImageUrl(rawImg, detailUrl);

  const descHtml = $('.details .beschreibung').first().html() || $('.beschreibung').first().html() || '';
  let description = cleanDescriptionText(descHtml);
  if (/^(?:website|homepage)$/i.test(description)) {
    description = '';
  }
  if (description.length > 1500) {
    description = `${description.slice(0, 1497).trimEnd()}...`;
  }

  const priceElementText = $('.preis, .price').first().text();
  const detailText = cleanDescriptionText($('.details').first().html() || '');
  const priceEur =
    parsePriceEur(priceElementText) ??
    extractPriceFromDescription(description) ??
    extractPriceFromDescription(detailText);

  return { imageUrl, description, priceEur };
}

export const wasgehtappAdapter: EventSourceAdapter = {
  name: 'wasgehtapp',

  parseHtml(html: string, baseUrl: string, city = 'Berlin'): ScrapedEventInput[] {
    const $ = cheerio.load(html);
    const parsed: ScrapedEventInput[] = [];

    let pageDate = new Date().toISOString().slice(0, 10);
    try {
      const u = new URL(baseUrl);
      const qDate = u.searchParams.get('date');
      if (qDate && /^\d{4}-\d{2}-\d{2}$/.test(qDate)) {
        pageDate = qDate;
      }
    } catch {
      // ignore invalid baseUrl
    }

    // 1. Real www.wasgehtapp.de markup: <div class="termin inline">
    $('.termin.inline').each((idx, el) => {
      const card = $(el);
      if (card.hasClass('past')) return;

      const targetLink = card.find('h3.titel a.target').first();
      const title = targetLink.text().replace(/\s+/g, ' ').trim();
      const href = targetLink.attr('href') || '';
      if (!title || !href) return;

      let itemDate = pageDate;
      const dateMatch = href.match(/date=(\d{4}-\d{2}-\d{2})/);
      if (dateMatch) itemDate = dateMatch[1];

      const idMatch = href.match(/id=(\d+)/);
      const externalId = idMatch ? `wga-${idMatch[1]}` : `wga-${idx}-${itemDate}`;

      const timeText = card.find('.zeitloc .zeit').first().text().trim();
      const startIso = parseBerlinDateTime(itemDate, timeText);
      if (!startIso) return;

      const locEl = card.find('.zeitloc a.location').first().clone();
      locEl.find('.icon').remove();
      const venue = locEl.text().replace(/\s+/g, ' ').trim();

      const tags = card
        .find('.subtitel a.tag')
        .map((_, t) => $(t).text().trim().toLowerCase())
        .get()
        .filter(Boolean);

      const subClone = card.find('.subtitel').first().clone();
      subClone.find('.icon, a.tag').remove();
      const desc = cleanDescriptionText(subClone.html() || subClone.text()).replace(/,\s*$/g, '').trim();

      const katClass = card.find('.kat_ind').first().attr('class') || '';
      const category = mapCategoryFromClass(katClass);

      const listingUrl = normalizeSafeExternalUrl(href, baseUrl);
      const imgEl = card.find('img').first();
      const rawCardImg = imgEl.attr('data-src') || imgEl.attr('src') || imgEl.attr('srcset') || '';
      const originalImg = normalizeSafeImageUrl(rawCardImg, baseUrl);
      const priceText = card.find('.preis, .price').first().text();
      const priceEur = parsePriceEur(priceText) ?? extractPriceFromDescription(desc);

      parsed.push({
        source: 'wasgehtapp',
        external_id: externalId,
        title,
        description: desc,
        start_at: startIso,
        end_at: null,
        venue,
        city,
        url: listingUrl,
        image_url: originalImg || pickCategoryImage(category, `${title} ${desc}`),
        category,
        tags,
        price_eur: priceEur,
      });
    });

    if (parsed.length > 0) return parsed;

    // 2. Test/custom card markup (.wga-event-card) + generic JSON-LD fallback
    $('.wga-event-card, [data-wga-event], .event-card').each((idx, el) => {
      const card = $(el);
      const title = (card.find('.wga-title, h2, h3, .event-title').first().text() || '').trim();
      const rawStart =
        card.attr('data-start-at') ||
        card.find('time[datetime]').first().attr('datetime') ||
        '';
      if (!title || !rawStart) return;
      const dt = new Date(rawStart);
      if (Number.isNaN(dt.getTime())) return;

      const venue = (card.find('.wga-venue, .venue').first().text() || '').trim();
      const desc = cleanDescriptionText(card.find('.wga-desc, .description, p').first().html() || '');
      const category = (
        card.attr('data-category') ||
        card.find('.wga-category, .category').first().text() ||
        'general'
      )
        .trim()
        .toLowerCase();
      const priceText = card.find('.wga-price, .price').first().text();
      const priceEur = parsePriceEur(priceText) ?? extractPriceFromDescription(desc);
      const href = card.find('a[href]').first().attr('href') || '';
      const imgEl = card.find('img').first();
      const rawImg = imgEl.attr('data-src') || imgEl.attr('src') || imgEl.attr('srcset') || '';
      const originalImg = normalizeSafeImageUrl(rawImg, baseUrl);
      const tags = card
        .find('.tag, [data-tag]')
        .map((_, t) => $(t).text().trim().toLowerCase())
        .get()
        .filter(Boolean);

      parsed.push({
        source: 'wasgehtapp',
        external_id: card.attr('data-event-id') || `wga-${idx}`,
        title,
        description: desc,
        start_at: dt.toISOString(),
        end_at: null,
        venue,
        city,
        url: normalizeSafeExternalUrl(href, baseUrl),
        image_url: originalImg || pickCategoryImage(category, `${title} ${desc}`),
        category,
        tags,
        price_eur: priceEur,
      });
    });

    if (parsed.length > 0) return parsed;
    return parseGenericEventHtml(html, baseUrl, city, 'wasgehtapp');
  },

  async fetchEvents(options: ScrapeOptions = {}): Promise<ScrapedEventInput[]> {
    const city = (options.city ?? 'Berlin').trim() || 'Berlin';
    const headers = {
      'User-Agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml',
      Cookie: 'JSC=1',
    };

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 18000);

    try {
      let cityBaseUrl: string;
      if (options.url) {
        cityBaseUrl = validatePublicScrapeUrl(options.url).toString();
      } else {
        const citiesResp = await fetch('https://www.wasgehtapp.de/staedte.php', {
          signal: controller.signal,
          headers,
        });
        if (!citiesResp.ok) {
          throw new Error(`wasgehtapp.de returned HTTP ${citiesResp.status}`);
        }
        const citiesHtml = await citiesResp.text();
        const $c = cheerio.load(citiesHtml);
        const normTarget = normalizeTownSlug(city);

        let matchedHref = '';
        $c('a[href*="geo_id="]').each((_, a) => {
          if (matchedHref) return;
          const href = $c(a).attr('href') || '';
          const linkText = $c(a).text().trim();
          let ortParam = '';
          try {
            ortParam = new URL(href, 'https://www.wasgehtapp.de/').searchParams.get('ort') || '';
          } catch {
            ortParam = '';
          }
          if (
            normalizeTownSlug(ortParam) === normTarget ||
            normalizeTownSlug(linkText) === normTarget
          ) {
            matchedHref = href;
          }
        });

        if (!matchedHref) {
          throw new Error(`Town "${city}" was not found on wasgehtapp.de/staedte.php`);
        }
        cityBaseUrl = new URL(matchedHref, 'https://www.wasgehtapp.de/').toString();
      }

      // Fetch full 7-day week in parallel (keeping ALL active events per day)
      const daysToFetch = options.url ? 1 : Math.min(7, Math.max(1, options.daysAhead ?? 7));
      const baseParsed = new URL(cityBaseUrl);

      const dayUrls = Array.from({ length: daysToFetch }, (_, d) => {
        const dt = new Date();
        dt.setDate(dt.getDate() + d);
        const dateKey = new Intl.DateTimeFormat('en-CA', {
          timeZone: 'Europe/Berlin',
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
        }).format(dt);

        const dayUrl = new URL(baseParsed.toString());
        if (!options.url) {
          dayUrl.searchParams.set('date', dateKey);
        }
        return dayUrl.toString();
      });

      const dayLists = await Promise.all(
        dayUrls.map(async (u) => {
          try {
            const resp = await fetch(u, { signal: controller.signal, headers });
            if (!resp.ok) return [] as ScrapedEventInput[];
            const html = await resp.text();
            return this.parseHtml(html, u, city);
          } catch {
            return [] as ScrapedEventInput[];
          }
        })
      );

      const allEvents = dayLists.flat();

      // Enrich the first batch upfront (fast response) while remaining events are enriched in the background
      const enrichOne = async (item: ScrapedEventInput): Promise<ScrapedEventInput> => {
        if (!item.url || !item.url.includes('termin_details.php')) {
          return item;
        }
        try {
          const detailUrl = new URL(item.url);
          detailUrl.searchParams.set('bb', '1');
          const detailCtrl = new AbortController();
          const detailTimer = setTimeout(() => detailCtrl.abort(), 4500);
          try {
            const dResp = await fetch(detailUrl.toString(), {
              signal: detailCtrl.signal,
              headers,
            });
            if (!dResp.ok) return item;
            const dHtml = await dResp.text();
            const parsedDetail = parseWasgehtDetailHtml(dHtml, detailUrl.toString());
            const fullDesc =
              parsedDetail.description.length > item.description.length
                ? parsedDetail.description
                : item.description;
            return {
              ...item,
              image_url: parsedDetail.imageUrl || item.image_url,
              description: fullDesc,
              price_eur: parsedDetail.priceEur ?? item.price_eur,
              detail_fetched: true,
            };
          } finally {
            clearTimeout(detailTimer);
          }
        } catch {
          return item;
        }
      };

      const upfrontLimit = Math.max(0, options.detailLimit ?? 18);
      const upfrontSlice = allEvents.slice(0, upfrontLimit);
      const remainderSlice = allEvents.slice(upfrontLimit);

      const BATCH_SIZE = 6;
      const enrichedUpfront: ScrapedEventInput[] = [];
      for (let i = 0; i < upfrontSlice.length; i += BATCH_SIZE) {
        const batch = upfrontSlice.slice(i, i + BATCH_SIZE);
        const results = await Promise.all(batch.map(enrichOne));
        enrichedUpfront.push(...results);
      }

      return [...enrichedUpfront, ...remainderSlice];
    } finally {
      clearTimeout(timeout);
    }
  },
};
