export function getImageProxyUrls(original: string, customProxy: string, enabled = false): string[] {
  if (!enabled || !/^https:\/\//i.test(original)) {
    return [];
  }

  const encodedUrl = encodeURIComponent(original);
  const urls = new Set<string>();
  for (const rawPrefix of (customProxy || '').split(',')) {
    const prefix = rawPrefix.trim();
    if (!/^https?:\/\//i.test(prefix)) {
      continue;
    }

    const isLocalProxy = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d+)?\/BSOverlayProxy\/v1\/proxy\?url=$/i.test(prefix);
    const imagePrefix = isLocalProxy ? prefix.replace(/\/proxy\?url=$/i, '/image?url=') : prefix;
    const target = imagePrefix + encodedUrl;

    try {
      const url = new URL(target);
      if (!url.username && !url.password) {
        urls.add(target);
      }
    } catch {
      // Ignore malformed proxy URLs.
    }
  }

  return [...urls];
}
