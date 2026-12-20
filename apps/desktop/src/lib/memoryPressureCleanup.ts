import { clearBrowserSpacePreviews } from "./browserSpaces";
import {
  clearInlineVideoPosterCache,
  inlineVideoSlotPool,
} from "./inlineVideoBudget";
import {
  MARKDOWN_CACHE_HARD_PRESSURE_MAX,
  MARKDOWN_CACHE_SOFT_PRESSURE_MAX,
  trimMarkdownParseCache,
} from "./markdown";
import {
  MERMAID_CACHE_HARD_PRESSURE_MAX,
  MERMAID_CACHE_SOFT_PRESSURE_MAX,
  trimMermaidSvgCache,
} from "./mermaidRenderer";
import {
  DESKTOP_THUMB_SOFT_PRESSURE_MAX,
  clearDesktopMediaCache,
  trimDesktopMediaCache,
} from "./mediaReadQueue";

export type MemoryPressureLevel = "soft" | "hard";

export function parseMemoryPressureLevel(payload: unknown): MemoryPressureLevel {
  if (payload && typeof payload === "object" && (payload as { level?: unknown }).level === "hard") {
    return "hard";
  }
  return "soft";
}

/**
 * Releases un-evicted frontend caches and active inline video pipelines in response to
 * `pocket:memory-pressure` so WebKit2GTK / WKWebView RSS can return to baseline after heavy
 * chat/media sessions (Issue #51).
 */
export function applyMemoryPressureCacheTrim(level: MemoryPressureLevel): {
  evictedMarkdownEntries: number;
  evictedMediaEntries: number;
  evictedBrowserPreviews: number;
} {
  if (level === "hard") {
    const evictedMarkdownEntries = trimMarkdownParseCache(MARKDOWN_CACHE_HARD_PRESSURE_MAX);
    trimMermaidSvgCache(MERMAID_CACHE_HARD_PRESSURE_MAX);
    const evictedMediaEntries = trimDesktopMediaCache(0);
    clearDesktopMediaCache();
    inlineVideoSlotPool.evictAll();
    clearInlineVideoPosterCache();
    const evictedBrowserPreviews = clearBrowserSpacePreviews();
    return { evictedMarkdownEntries, evictedMediaEntries, evictedBrowserPreviews };
  }
  const evictedMarkdownEntries = trimMarkdownParseCache(MARKDOWN_CACHE_SOFT_PRESSURE_MAX);
  trimMermaidSvgCache(MERMAID_CACHE_SOFT_PRESSURE_MAX);
  const evictedMediaEntries = trimDesktopMediaCache(DESKTOP_THUMB_SOFT_PRESSURE_MAX);
  return { evictedMarkdownEntries, evictedMediaEntries, evictedBrowserPreviews: 0 };
}
