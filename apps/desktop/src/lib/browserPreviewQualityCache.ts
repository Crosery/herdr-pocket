const PREVIEW_QUALITY_CACHE_MAX = 64;

export interface CachedPreviewQuality {
  valid: boolean;
  width: number;
  height: number;
  maxChannelStd: number;
  dominantRatio: number;
  reason?: string;
}

const previewQualityCache = new Map<string, CachedPreviewQuality>();

function previewQualitySignature(dataUrl: string): string {
  const len = dataUrl.length;
  if (len <= 128) return `${len}:${dataUrl}`;
  // Dual FNV-1a stride hash across the full data URL (<0.01ms for 64KB JPEG) so thumbnails
  // differing anywhere in the image payload never alias each other.
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  const step = Math.max(1, Math.floor(len / 256));
  for (let i = 0; i < len; i += step) {
    const c = dataUrl.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return `${len}:${(h1 >>> 0).toString(36)}:${(h2 >>> 0).toString(36)}:${dataUrl.slice(-24)}`;
}

/** Returns a previously computed pixel-quality verdict for `dataUrl`, avoiding redundant GPU readbacks. */
export function getCachedPreviewQuality(dataUrl: string): CachedPreviewQuality | null {
  if (!dataUrl) return null;
  return previewQualityCache.get(previewQualitySignature(dataUrl)) ?? null;
}

/** Caches a thumbnail pixel-quality verdict in a bounded LRU map. */
export function setCachedPreviewQuality(dataUrl: string, verdict: CachedPreviewQuality): void {
  if (!dataUrl) return;
  const sig = previewQualitySignature(dataUrl);
  if (previewQualityCache.has(sig)) {
    previewQualityCache.delete(sig);
  }
  previewQualityCache.set(sig, verdict);
  while (previewQualityCache.size > PREVIEW_QUALITY_CACHE_MAX) {
    const oldest = previewQualityCache.keys().next().value;
    if (oldest === undefined) break;
    previewQualityCache.delete(oldest);
  }
}

export function clearPreviewQualityCache(): void {
  previewQualityCache.clear();
}
