import type { EventSource } from '../../shared/types.ts';

export interface ScrapedEventInput {
  source: EventSource;
  external_id: string;
  title: string;
  description: string;
  start_at: string;
  end_at?: string | null;
  venue: string;
  city: string;
  url: string;
  image_url: string;
  category: string;
  tags: string[];
  price_eur: number | null;
  detail_fetched?: boolean;
}

export interface ScrapeOptions {
  city?: string;
  url?: string;
  daysAhead?: number;
  detailLimit?: number;
}

export interface EventSourceAdapter {
  name: EventSource;
  parseHtml(html: string, baseUrl: string, city?: string): ScrapedEventInput[];
  fetchEvents(options?: ScrapeOptions): Promise<ScrapedEventInput[]>;
}

const PRIVATE_IP_PATTERNS = [
  /^127\./,
  /^10\./,
  /^0\./,
  /^169\.254\./,
  /^192\.168\./,
  /^172\.(1[6-9]|2\d|3[0-1])\./,
  /^::1$/i,
  /^fc00:/i,
  /^fe80:/i,
];

export function validatePublicScrapeUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid event URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error('Only http/https URLs are permitted');
  }
  const host = parsed.hostname.toLowerCase();
  if (
    host === 'localhost' ||
    host === '0.0.0.0' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    PRIVATE_IP_PATTERNS.some((rx) => rx.test(host))
  ) {
    throw new Error('Private or loopback hosts are not allowed for external scraping');
  }
  return parsed;
}

export function pickCategoryImage(category: string, text = ''): string {
  const hay = `${category} ${text}`.toLowerCase();
  if (/(concert|konzert|music|musik|indie|jazz|club|dj|techno|live)/.test(hay)) {
    return '/src/assets/images/event_live_concert_1796041253042.jpg';
  }
  if (/(art|kunst|gallery|galerie|exhibition|ausstellung|museum|vernissage)/.test(hay)) {
    return '/src/assets/images/event_art_exhibition_1796041251531.jpg';
  }
  if (/(market|markt|flohmarkt|food|vinyl|street|outdoor|festival)/.test(hay)) {
    return '/src/assets/images/event_outdoor_market_1796041252469.jpg';
  }
  if (/(cinema|kino|film|theater|theatre|stage|comedy|screening)/.test(hay)) {
    return '/src/assets/images/event_cinema_theater_1796041252694.jpg';
  }
  return '/src/assets/images/event_creative_workshop_1796041256051.jpg';
}

export function parsePriceEur(raw: unknown): number | null {
  if (typeof raw === 'number' && !Number.isNaN(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const lower = raw.toLowerCase().trim();
  if (!lower) return null;
  if (/\b(free|kostenlos|eintritt frei|freier eintritt|gratis|umsonst|0\s*€)\b/.test(lower)) return 0;
  const match = lower.match(/(\d+(?:[.,]\d{1,2})?)/);
  if (!match) return null;
  const num = Number.parseFloat(match[1].replace(',', '.'));
  return Number.isNaN(num) ? null : num;
}

export function extractPriceFromDescription(text: string): number | null {
  if (!text || !text.trim()) return null;

  if (
    /\b(eintritt\s*frei|frei(?:er|es)?\s+eintritt|kostenlos|gratis|free\s*entry|free\s*admission|admission\s*free|umsonst|pay\s*what\s*you\s*want)\b/i.test(
      text
    )
  ) {
    // Only return 0 if no explicit paid ticket amount also follows like "Eintritt frei für Kinder, Erw. 12€"
    if (!/\d+(?:[.,]\d{1,2})?\s*(?:€|eur|euro)/i.test(text)) {
      return 0;
    }
  }

  // 1. Number followed by €, EUR, Euro (handles "29,45€", "21.3 €", "15,- €", "18 EUR")
  const afterAmountRegex = /(\d{1,4})(?:[.,](\d{1,2})|,\s*[-–])?\s*(?:€|eur\b|euro\b)/gi;
  for (const m of text.matchAll(afterAmountRegex)) {
    const whole = m[1];
    const frac = m[2] ?? '';
    const num = Number.parseFloat(frac ? `${whole}.${frac}` : whole);
    if (!Number.isNaN(num) && num >= 0 && num <= 1000) {
      return num;
    }
  }

  // 2. € / EUR followed by number (handles "€ 15", "€18.50", "EUR 22,00")
  const prefixCurrencyRegex = /(?:€|eur\b)\s*(\d{1,4})(?:[.,](\d{1,2})|,\s*[-–])?/gi;
  for (const m of text.matchAll(prefixCurrencyRegex)) {
    const whole = m[1];
    const frac = m[2] ?? '';
    const num = Number.parseFloat(frac ? `${whole}.${frac}` : whole);
    if (!Number.isNaN(num) && num >= 0 && num <= 1000) {
      return num;
    }
  }

  // 3. Explicit German/English ticket labels without symbol (e.g., "VVK: 18", "Abendkasse 20", "Eintritt: 12,50")
  const labeledRegex =
    /\b(?:eintritt|vvk|vorverkauf|ak|abendkasse|preis(?:\/tickets)?(?:\s*\(ab\))?|tickets?|admission)\s*(?:ab|:)?\s*(\d{1,3})(?:[.,](\d{1,2}))?(?!\s*[:.]\d{2}\b|\s*(?:uhr|h\b|%|jahre|min|personen|plätze))/gi;
  for (const m of text.matchAll(labeledRegex)) {
    const whole = m[1];
    const frac = m[2] ?? '';
    const num = Number.parseFloat(frac ? `${whole}.${frac}` : whole);
    if (!Number.isNaN(num) && num >= 0 && num <= 1000) {
      return num;
    }
  }

  return null;
}

export function cleanDescriptionText(raw: string): string {
  if (!raw) return '';
  let text = raw
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");

  // Convert block / line-break HTML tags to newlines before stripping tags (handles escaped tags too)
  text = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(?:p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  return text
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line, idx, arr) => line.length > 0 || (idx > 0 && arr[idx - 1].length > 0))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function normalizeSafeExternalUrl(raw: string, baseUrl: string): string {
  if (!raw) return '';
  try {
    const resolved = new URL(raw.trim(), baseUrl);
    if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
      return resolved.toString();
    }
    return '';
  } catch {
    return '';
  }
}

export function normalizeSafeImageUrl(raw: string, baseUrl: string): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed || trimmed.startsWith('data:')) return '';
  // Pick first URL if srcset-style string was passed
  const candidate = trimmed.includes(' ') && trimmed.includes(',') ? trimmed.split(',')[0].trim().split(/\s+/)[0] : trimmed;
  const safe = normalizeSafeExternalUrl(candidate, baseUrl);
  if (!safe) return '';
  // Skip obvious UI icons / ad banners / trackers
  if (/(?:bars\.png|eventim|adticket|youtube\.svg|spotify\.svg|logo|favicon|spacer|pixel|1x1)/i.test(safe)) {
    return '';
  }
  try {
    const parsed = new URL(safe);
    if (parsed.protocol === 'http:' && parsed.hostname.endsWith('wasgehtapp.de')) {
      parsed.protocol = 'https:';
      return parsed.toString();
    }
    return parsed.toString();
  } catch {
    return '';
  }
}

export function normalizeTownSlug(town: string): string {
  return town
    .trim()
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'berlin';
}

