/**
 * Normalizes event metadata into a deterministic deduplication key
 * across scraping runs and sources (title + hour bucket + venue).
 */
export function normalizeTextToken(input: string): string {
  return input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

export function normalizeHourBucket(isoDate: string): string {
  const parsed = new Date(isoDate);
  if (Number.isNaN(parsed.getTime())) {
    return isoDate.slice(0, 13);
  }
  return parsed.toISOString().slice(0, 13); // YYYY-MM-DDTHH
}

export function buildDedupKey(title: string, startAt: string, venue = ''): string {
  const normTitle = normalizeTextToken(title);
  const hourBucket = normalizeHourBucket(startAt);
  const normVenue = normalizeTextToken(venue).replace(/\b(berlin|koln|koeln|cologne|gmbh|ev)\b/g, '').trim();
  const composite = `${normTitle}|${hourBucket}|${normVenue}`;

  // Pure-TS FNV-1a 64-bit style dual hash (deterministic across Node & browser)
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < composite.length; i++) {
    const ch = composite.charCodeAt(i);
    h1 ^= ch;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= ch + i;
    h2 = Math.imul(h2, 0x01000193);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `${hex1}${hex2}`;
}
