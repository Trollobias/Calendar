export function resolveEventImageUrl(rawUrl?: string | null): string {
  const url = (rawUrl ?? '').trim();
  if (!url) return '';
  if (url.startsWith('/')) return url;
  if (url.startsWith('https://') || url.startsWith('http://')) {
    return `/api/image-proxy?url=${encodeURIComponent(url)}`;
  }
  return '';
}
