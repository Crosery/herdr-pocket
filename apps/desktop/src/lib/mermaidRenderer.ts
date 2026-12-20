/**
 * Real-time, zero-flicker Mermaid rendering engine for Herdr Pocket Desktop & HarmonyOS Web.
 *
 * Design invariants:
 * - Strict lazy dynamic `import("mermaid")` so startup & non-Mermaid screens pay zero bundle cost.
 * - Serialized single-flight offscreen queue with stale-job skipping during streaming bursts.
 * - Mandatory `securityLevel: "strict"`, `suppressErrorRendering: true`, `logLevel: "fatal"`,
 *   plus a defense-in-depth SVG AST sanitizer blocking `<script>`, `on*=` handlers, and unsafe URIs.
 * - Bounded LRU cache (`MERMAID_SVG_CACHE_MAX` entries & `MERMAID_SVG_CACHE_MAX_BYTES` UTF-16 budget)
 *   keyed by `(theme, normalizedSource)` for synchronous 0ms reuse across re-renders, scrolls, and tabs.
 */
import type { Mermaid, MermaidConfig } from "mermaid";

export type MermaidColorScheme = "light" | "dark";

/** Bounded LRU entry ceiling matching the approved Module #6 design specification (`LRU(64)`). */
export const MERMAID_SVG_CACHE_MAX = 64;
/** Bounded UTF-16 byte ceiling for cached Mermaid SVG strings (8 MiB). */
export const MERMAID_SVG_CACHE_MAX_BYTES = 8 * 1024 * 1024;
/** Retained cache ceiling under soft memory pressure. */
export const MERMAID_CACHE_SOFT_PRESSURE_MAX = 16;
/** Retained cache ceiling under hard memory pressure (full eviction). */
export const MERMAID_CACHE_HARD_PRESSURE_MAX = 0;
/** Streaming coalesce interval (ms) to merge rapid token bursts into latest-snapshot renders. */
export const MERMAID_STREAM_DEBOUNCE_MS = 85;
/** Maximum Mermaid source length accepted for rendering (anti-DoS guard). */
export const MERMAID_MAX_SOURCE_CHARS = 64_000;
/** Interactive lightbox zoom bounds and step. */
export const MERMAID_ZOOM_MIN = 0.5;
export const MERMAID_ZOOM_MAX = 3.0;
export const MERMAID_ZOOM_STEP = 0.25;
export const MERMAID_ZOOM_DEFAULT = 1.0;

const MERMAID_SANDBOX_ID = "hp-mermaid-offscreen-sandbox";
const SVG_ENTRY_OVERHEAD_BYTES = 128;

export interface MermaidCachedDiagram {
  svg: string;
  width: number;
  height: number;
  diagramType: string;
  bytes: number;
}

export type MermaidRenderOutcome =
  | { ok: true; diagram: MermaidCachedDiagram; fromCache: boolean }
  | {
      ok: false;
      reason: "empty" | "too_large" | "syntax" | "sanitized_empty" | "runtime" | "cancelled";
      message?: string;
    };

export interface MermaidCacheStats {
  size: number;
  bytes: number;
  maxEntries: number;
  maxBytes: number;
  hits: number;
  misses: number;
}

const DIAGRAM_TYPE_LABELS: Readonly<Record<string, string>> = {
  flowchart: "流程图",
  "flowchart-v2": "流程图",
  "flowchart-elk": "流程图",
  graph: "流程图",
  sequence: "时序图",
  sequencediagram: "时序图",
  class: "类图",
  classdiagram: "类图",
  state: "状态图",
  statediagram: "状态图",
  "statediagram-v2": "状态图",
  er: "实体关系图",
  erdiagram: "实体关系图",
  gantt: "甘特图",
  pie: "饼图",
  mindmap: "思维导图",
  timeline: "时间线",
  gitgraph: "Git 分支图",
  journey: "用户旅程图",
  quadrantchart: "四象限图",
  requirement: "需求图",
  c4: "架构图",
  sankey: "桑基图",
  xychart: "坐标图",
  block: "块图",
  packet: "数据包图",
  kanban: "看板图",
  architecture: "架构图",
  radar: "雷达图",
  treemap: "树图",
};

/** Normalizes line endings and trims outer whitespace so equivalent sources share one cache key. */
export function normalizeMermaidSource(raw: string): string {
  return raw.replace(/\r\n?/g, "\n").trim();
}

/** True when a Markdown code-fence info language identifies a Mermaid block. */
export function isMermaidFenceLanguage(lang: string | undefined | null): boolean {
  if (!lang) return false;
  return lang.trim().split(/\s+/)[0]?.toLowerCase() === "mermaid";
}

/**
 * Deterministically checks whether a CommonMark fenced code block raw token has its closing fence.
 * Used during streaming so unclosed ```` ```mermaid ```` blocks stay in zero-flicker streaming mode
 * without guessing based on arbitrary time windows.
 */
export function isMarkdownFenceClosed(rawToken: string | undefined | null): boolean {
  if (!rawToken) return true;
  const normalized = rawToken.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0] ?? "");
  if (!openMatch) return true;
  const openMarker = openMatch[1]!;
  const fenceChar = openMarker[0]!;
  const fenceLen = openMarker.length;

  let lastIdx = lines.length - 1;
  while (lastIdx > 0 && lines[lastIdx]!.trim() === "") {
    lastIdx -= 1;
  }
  if (lastIdx <= 0) return false;
  const closingLine = lines[lastIdx]!;
  const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(closingLine);
  if (!closeMatch) return false;
  const closeMarker = closeMatch[1]!;
  return closeMarker[0] === fenceChar && closeMarker.length >= fenceLen;
}

/** Returns a concise Chinese label for a Mermaid diagram type identifier. */
export function formatMermaidDiagramLabel(diagramType: string | undefined | null): string {
  if (!diagramType) return "图表";
  const key = diagramType.trim().toLowerCase();
  return DIAGRAM_TYPE_LABELS[key] ?? DIAGRAM_TYPE_LABELS[key.replace(/[-_](?:v\d+|beta|elk)$/, "")] ?? "图表";
}

/** Builds the deterministic cache key for a `(theme, normalizedSource)` pair. */
export function mermaidCacheKey(source: string, theme: MermaidColorScheme): string {
  return `${theme}\u0000${normalizeMermaidSource(source)}`;
}

// ---------------------------------------------------------------------------
// Bounded LRU SVG cache
// ---------------------------------------------------------------------------

const mermaidSvgCache = new Map<string, MermaidCachedDiagram>();
let mermaidSvgCacheBytes = 0;
let mermaidSvgCacheHits = 0;
let mermaidSvgCacheMisses = 0;

function estimateDiagramBytes(key: string, svg: string, diagramType: string): number {
  return SVG_ENTRY_OVERHEAD_BYTES + (key.length + svg.length + diagramType.length) * 2;
}

/** Synchronous O(1) LRU lookup so re-mounts, scrolls, and tab switches paint in 0ms. */
export function getCachedMermaidDiagram(
  source: string,
  theme: MermaidColorScheme,
): MermaidCachedDiagram | null {
  const norm = normalizeMermaidSource(source);
  if (!norm) return null;
  const key = `${theme}\u0000${norm}`;
  const hit = mermaidSvgCache.get(key);
  if (!hit) return null;
  mermaidSvgCacheHits += 1;
  mermaidSvgCache.delete(key);
  mermaidSvgCache.set(key, hit);
  return hit;
}

/** Stores a validated Mermaid SVG in the bounded LRU cache. */
export function setCachedMermaidDiagram(
  source: string,
  theme: MermaidColorScheme,
  entry: Omit<MermaidCachedDiagram, "bytes">,
): MermaidCachedDiagram {
  const norm = normalizeMermaidSource(source);
  const key = `${theme}\u0000${norm}`;
  const bytes = estimateDiagramBytes(key, entry.svg, entry.diagramType);
  const full: MermaidCachedDiagram = { ...entry, bytes };

  const existing = mermaidSvgCache.get(key);
  if (existing) {
    mermaidSvgCache.delete(key);
    mermaidSvgCacheBytes -= existing.bytes;
  }

  if (bytes <= MERMAID_SVG_CACHE_MAX_BYTES) {
    mermaidSvgCache.set(key, full);
    mermaidSvgCacheBytes += bytes;
    trimMermaidSvgCache(MERMAID_SVG_CACHE_MAX);
  }
  return full;
}

/** Trims the Mermaid SVG LRU cache down to `maxEntries` (or clears when `0`). */
export function trimMermaidSvgCache(maxEntries: number): number {
  const cap = Math.max(0, Math.floor(maxEntries));
  if (cap === 0) {
    const removed = mermaidSvgCache.size;
    mermaidSvgCache.clear();
    mermaidSvgCacheBytes = 0;
    return removed;
  }
  let removed = 0;
  while (mermaidSvgCache.size > cap || mermaidSvgCacheBytes > MERMAID_SVG_CACHE_MAX_BYTES) {
    const oldest = mermaidSvgCache.entries().next().value;
    if (!oldest) break;
    mermaidSvgCache.delete(oldest[0]);
    mermaidSvgCacheBytes -= oldest[1].bytes;
    removed += 1;
  }
  return removed;
}

export function getMermaidSvgCacheStats(): MermaidCacheStats {
  return {
    size: mermaidSvgCache.size,
    bytes: mermaidSvgCacheBytes,
    maxEntries: MERMAID_SVG_CACHE_MAX,
    maxBytes: MERMAID_SVG_CACHE_MAX_BYTES,
    hits: mermaidSvgCacheHits,
    misses: mermaidSvgCacheMisses,
  };
}

export function clearMermaidSvgCacheForTest(): void {
  trimMermaidSvgCache(0);
  mermaidSvgCacheHits = 0;
  mermaidSvgCacheMisses = 0;
}

// ---------------------------------------------------------------------------
// Theme mapping aligned with Herdr Pocket monochrome + crisp accent tokens
// ---------------------------------------------------------------------------

const MERMAID_FONT_STACK =
  '"Nunito", -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", "HarmonyOS Sans SC", "Microsoft YaHei", system-ui, sans-serif';

export function buildMermaidThemeConfig(scheme: MermaidColorScheme): MermaidConfig {
  const isDark = scheme === "dark";
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    logLevel: "fatal",
    deterministicIds: false,
    fontFamily: MERMAID_FONT_STACK,
    secure: ["secure", "securityLevel", "startOnLoad", "maxTextSize", "maxEdges", "suppressErrorRendering"],
    theme: "base",
    flowchart: {
      htmlLabels: false,
      curve: "basis",
      padding: 14,
      nodeSpacing: 36,
      rankSpacing: 46,
      useMaxWidth: true,
    },
    sequence: {
      useMaxWidth: true,
      actorMargin: 44,
      boxMargin: 10,
      messageMargin: 32,
      mirrorActors: false,
    },
    themeVariables: isDark
      ? {
          darkMode: true,
          fontFamily: MERMAID_FONT_STACK,
          fontSize: "13px",
          background: "#1E2027",
          primaryColor: "#242731",
          primaryTextColor: "#F4F4F5",
          primaryBorderColor: "#424656",
          secondaryColor: "#16171C",
          secondaryTextColor: "#F4F4F5",
          secondaryBorderColor: "#3A3E4D",
          tertiaryColor: "#1E293B",
          tertiaryTextColor: "#93C5FD",
          tertiaryBorderColor: "#3B82F6",
          lineColor: "#60A5FA",
          textColor: "#F4F4F5",
          mainBkg: "#242731",
          nodeBorder: "#424656",
          clusterBkg: "#16171C",
          clusterBorder: "#3A3E4D",
          titleColor: "#F4F4F5",
          edgeLabelBackground: "#16171C",
          actorBkg: "#242731",
          actorBorder: "#424656",
          actorTextColor: "#F4F4F5",
          actorLineColor: "#71717A",
          signalColor: "#93C5FD",
          signalTextColor: "#F4F4F5",
          labelBoxBkgColor: "#16171C",
          labelBoxBorderColor: "#3A3E4D",
          labelTextColor: "#F4F4F5",
          loopTextColor: "#A1A1AA",
          noteBkgColor: "#1E293B",
          noteTextColor: "#DBEAFE",
          noteBorderColor: "#3B82F6",
          activationBkgColor: "#1E293B",
          activationBorderColor: "#60A5FA",
          sectionBkgColor: "#16171C",
          altSectionBkgColor: "#1E2027",
          gridColor: "#2A2D37",
          cScale0: "#242731",
          cScale1: "#1E293B",
          cScale2: "#1B352F",
          cScale3: "#2E2546",
        }
      : {
          darkMode: false,
          fontFamily: MERMAID_FONT_STACK,
          fontSize: "13px",
          background: "#F8F9FA",
          primaryColor: "#FFFFFF",
          primaryTextColor: "#111827",
          primaryBorderColor: "#CBD5E1",
          secondaryColor: "#F1F3F5",
          secondaryTextColor: "#111827",
          secondaryBorderColor: "#CBD5E1",
          tertiaryColor: "#EFF6FF",
          tertiaryTextColor: "#1D4ED8",
          tertiaryBorderColor: "#93C5FD",
          lineColor: "#2563EB",
          textColor: "#111827",
          mainBkg: "#FFFFFF",
          nodeBorder: "#CBD5E1",
          clusterBkg: "#FFFFFF",
          clusterBorder: "#CBD5E1",
          titleColor: "#111827",
          edgeLabelBackground: "#F8F9FA",
          actorBkg: "#FFFFFF",
          actorBorder: "#CBD5E1",
          actorTextColor: "#111827",
          actorLineColor: "#94A3B8",
          signalColor: "#2563EB",
          signalTextColor: "#111827",
          labelBoxBkgColor: "#FFFFFF",
          labelBoxBorderColor: "#CBD5E1",
          labelTextColor: "#111827",
          loopTextColor: "#52525B",
          noteBkgColor: "#EFF6FF",
          noteTextColor: "#1E3A8A",
          noteBorderColor: "#93C5FD",
          activationBkgColor: "#EFF6FF",
          activationBorderColor: "#2563EB",
          sectionBkgColor: "#FFFFFF",
          altSectionBkgColor: "#F8F9FA",
          gridColor: "#E5E7EB",
          cScale0: "#FFFFFF",
          cScale1: "#EFF6FF",
          cScale2: "#DCFCE7",
          cScale3: "#EEF2FF",
        },
  };
}

// ---------------------------------------------------------------------------
// Defense-in-depth SVG validation & XSS sanitizer
// ---------------------------------------------------------------------------

const MERMAID_ERROR_SVG_RE =
  /aria-roledescription\s*=\s*["']error["']|\bclass\s*=\s*["'][^"']*\berror-icon\b|Syntax error in text/i;
const DANGEROUS_TAG_BLOCK_RE =
  /<(script|iframe|object|embed|applet)\b[^>]*>[\s\S]*?<\/\1\s*>/gi;
const DANGEROUS_TAG_SINGLE_RE =
  /<\/?(?:script|iframe|object|embed|applet|base|meta|link|form)\b[^>]*\/?>/gi;
const INLINE_EVENT_ATTR_RE =
  /\s+on[a-z][a-z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi;
const URI_ATTR_RE =
  /\s+((?:xlink:)?href|src|action|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi;
const UNSAFE_URI_SCHEME_RE = /^(?:javascript|vbscript|data\s*:\s*text\/html):/i;
const FORBIDDEN_SVG_ELEMENTS = new Set([
  "script",
  "iframe",
  "object",
  "embed",
  "applet",
  "base",
  "meta",
  "link",
  "form",
]);

function decodeEntitiesForUriCheck(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const n = parseInt(hex, 16);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const n = parseInt(dec, 10);
      return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "";
    })
    .replace(/[\u0000-\u0020]+/g, "");
}

function isUnsafeSvgUri(raw: string): boolean {
  const normalized = decodeEntitiesForUriCheck(raw);
  return UNSAFE_URI_SCHEME_RE.test(normalized);
}

function extractSvgDimensions(svgText: string): { width: number; height: number } {
  const vbMatch = /\bviewBox\s*=\s*["']\s*([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)[\s,]+([+-]?\d*\.?\d+)\s*["']/i.exec(
    svgText,
  );
  if (vbMatch) {
    const w = Number(vbMatch[3]);
    const h = Number(vbMatch[4]);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      return { width: Math.ceil(w), height: Math.ceil(h) };
    }
  }
  const openTagMatch = /<svg\b[^>]*>/i.exec(svgText);
  const openTag = openTagMatch?.[0] ?? "";
  const wMatch = /\bwidth\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i.exec(openTag);
  const hMatch = /\bheight\s*=\s*["'](\d+(?:\.\d+)?)(?:px)?["']/i.exec(openTag);
  const w = wMatch ? Number(wMatch[1]) : 0;
  const h = hMatch ? Number(hMatch[1]) : 0;
  return {
    width: Number.isFinite(w) && w > 0 ? Math.ceil(w) : 0,
    height: Number.isFinite(h) && h > 0 ? Math.ceil(h) : 0,
  };
}

function stripUnsafeSvgTagAttributes(rawSvg: string): string {
  // Remove forbidden elements first, then sanitize attributes strictly inside opening tags
  // so literal text inside `<text>`/`<tspan>` (e.g. `onError=retry`) is never corrupted.
  const withoutForbidden = rawSvg
    .replace(DANGEROUS_TAG_BLOCK_RE, "")
    .replace(DANGEROUS_TAG_SINGLE_RE, "");
  return withoutForbidden.replace(
    /<([A-Za-z][A-Za-z0-9:._-]*)(\s[^<>]*?)(\/?)>/g,
    (_full, tagName: string, attrs: string, selfClose: string) => {
      const cleanedAttrs = attrs
        .replace(INLINE_EVENT_ATTR_RE, "")
        .replace(URI_ATTR_RE, (attrFull, _attr: string, dq?: string, sq?: string, bare?: string) => {
          const val = dq ?? sq ?? bare ?? "";
          return isUnsafeSvgUri(val) ? "" : attrFull;
        });
      return `<${tagName}${cleanedAttrs}${selfClose}>`;
    },
  );
}

/**
 * Validates that an SVG produced by Mermaid is non-error, well-formed, and completely stripped of
 * executable script elements, inline event attributes, and unsafe `javascript:` / `data:text/html` URIs.
 */
export function sanitizeAndValidateMermaidSvg(
  rawSvg: string,
): { svg: string; width: number; height: number } | null {
  if (!rawSvg || typeof rawSvg !== "string") return null;
  const trimmed = rawSvg.trim();
  if (!/<svg\b/i.test(trimmed) || !/<\/svg\s*>$/i.test(trimmed)) return null;
  if (MERMAID_ERROR_SVG_RE.test(trimmed)) return null;

  let cleaned: string;

  // In browser environments, parse with Chrome/WebKit's inert HTML5 DOMParser so HTML-serialized
  // Mermaid SVGs (e.g. `<br>`, `&nbsp;`, escaped literal text) parse cleanly without XML false-rejects
  // while every real hostile element, `on*` attribute, and unsafe URI is stripped before insertion.
  if (typeof DOMParser !== "undefined") {
    try {
      const doc = new DOMParser().parseFromString(trimmed, "text/html");
      const root = doc.body.querySelector("svg");
      if (!root) {
        return null;
      }
      if (
        root.getAttribute("aria-roledescription")?.toLowerCase() === "error" ||
        root.querySelector(".error-icon, .error-text")
      ) {
        return null;
      }
      const allNodes = [root, ...Array.from(root.querySelectorAll("*"))];
      for (const el of allNodes) {
        const tag = el.localName.toLowerCase();
        if (el !== root && FORBIDDEN_SVG_ELEMENTS.has(tag)) {
          el.remove();
          continue;
        }
        for (const attr of Array.from(el.attributes)) {
          const nameLower = attr.name.toLowerCase();
          if (nameLower.startsWith("on")) {
            el.removeAttribute(attr.name);
            continue;
          }
          if (
            (nameLower === "href" ||
              nameLower === "xlink:href" ||
              nameLower === "src" ||
              nameLower === "action" ||
              nameLower === "formaction") &&
            isUnsafeSvgUri(attr.value)
          ) {
            el.removeAttribute(attr.name);
          }
        }
      }
      root.setAttribute("data-hp-mermaid-svg", "true");
      cleaned = root.outerHTML;
    } catch {
      return null;
    }
  } else {
    cleaned = stripUnsafeSvgTagAttributes(trimmed);
    if (!cleaned.includes('data-hp-mermaid-svg="true"')) {
      cleaned = cleaned.replace(/<svg\b/i, '<svg data-hp-mermaid-svg="true"');
    }
  }

  const dims = extractSvgDimensions(cleaned);
  return { svg: cleaned, width: dims.width, height: dims.height };
}

// ---------------------------------------------------------------------------
// Lazy dynamic Mermaid loader + serialized single-flight offscreen queue
// ---------------------------------------------------------------------------

let mermaidModulePromise: Promise<Mermaid> | null = null;
let initializedTheme: MermaidColorScheme | null = null;
let renderSequence = 0;
let renderQueue: Promise<void> = Promise.resolve();

async function loadMermaidModule(): Promise<Mermaid> {
  if (!mermaidModulePromise) {
    mermaidModulePromise = import("mermaid").then((mod) => {
      const api = (mod.default ?? mod) as Mermaid;
      if (typeof api.setParseErrorHandler === "function") {
        api.setParseErrorHandler(() => {});
      }
      return api;
    });
  }
  return mermaidModulePromise;
}

function getOrCreateOffscreenSandbox(): HTMLDivElement | null {
  if (typeof document === "undefined" || !document.body) return null;
  let el = document.getElementById(MERMAID_SANDBOX_ID) as HTMLDivElement | null;
  if (!el) {
    el = document.createElement("div");
    el.id = MERMAID_SANDBOX_ID;
    el.setAttribute("data-hp-mermaid-sandbox", "true");
    el.setAttribute("aria-hidden", "true");
    el.style.position = "fixed";
    el.style.left = "-100000px";
    el.style.top = "0";
    el.style.width = "1080px";
    el.style.opacity = "0";
    el.style.pointerEvents = "none";
    el.style.visibility = "hidden";
    el.style.overflow = "hidden";
    el.style.contain = "layout style";
    document.body.appendChild(el);
  }
  return el;
}

function cleanupStrayMermaidDom(renderId: string, sandbox: HTMLDivElement | null): void {
  if (sandbox) {
    sandbox.textContent = "";
  }
  if (typeof document === "undefined") return;
  const strayIds = [renderId, `d${renderId}`];
  for (const id of strayIds) {
    const node = document.getElementById(id);
    if (node && (!node.closest || !node.closest("[data-hp-mermaid-foreground]"))) {
      node.remove();
    }
  }
  // Sweep any direct body error SVGs Mermaid might ever leave behind.
  if (document.body) {
    for (const child of Array.from(document.body.children)) {
      if (child.id === MERMAID_SANDBOX_ID) continue;
      if (
        child.getAttribute("aria-roledescription") === "error" ||
        (child.id && /^d?hp-mmd-\d+$/.test(child.id)) ||
        (child.tagName.toLowerCase() === "div" &&
          child.id.startsWith("d") &&
          child.querySelector('svg[aria-roledescription="error"]'))
      ) {
        child.remove();
      }
    }
  }
}

function enqueueSerialJob<T>(job: () => Promise<T>): Promise<T> {
  const result = renderQueue.then(job, job);
  renderQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * Parses and renders a Mermaid diagram inside a hidden offscreen container using a serialized
 * single-flight queue, strict security mode, and bounded LRU cache.
 */
export async function renderMermaidOffscreen(
  rawSource: string,
  theme: MermaidColorScheme,
  options?: { isStale?: () => boolean },
): Promise<MermaidRenderOutcome> {
  const normalized = normalizeMermaidSource(rawSource);
  if (!normalized) {
    return { ok: false, reason: "empty" };
  }
  if (normalized.length > MERMAID_MAX_SOURCE_CHARS) {
    return { ok: false, reason: "too_large", message: "图表源码超出最大渲染长度限制" };
  }

  const cached = getCachedMermaidDiagram(normalized, theme);
  if (cached) {
    return { ok: true, diagram: cached, fromCache: true };
  }

  mermaidSvgCacheMisses += 1;

  if (typeof document === "undefined") {
    return { ok: false, reason: "runtime", message: "当前环境无浏览器渲染上下文" };
  }

  return enqueueSerialJob(async (): Promise<MermaidRenderOutcome> => {
    if (options?.isStale?.()) {
      return { ok: false, reason: "cancelled" };
    }

    // Re-check cache inside the serialized queue in case an identical diagram finished ahead of us.
    const lateHit = getCachedMermaidDiagram(normalized, theme);
    if (lateHit) {
      return { ok: true, diagram: lateHit, fromCache: true };
    }

    const sandbox = getOrCreateOffscreenSandbox();
    if (!sandbox) {
      return { ok: false, reason: "runtime", message: "无法创建离屏渲染容器" };
    }

    const renderId = `hp-mmd-${++renderSequence}`;
    try {
      const mermaid = await loadMermaidModule();
      if (options?.isStale?.()) {
        return { ok: false, reason: "cancelled" };
      }

      if (initializedTheme !== theme) {
        mermaid.initialize(buildMermaidThemeConfig(theme));
        if (typeof mermaid.setParseErrorHandler === "function") {
          mermaid.setParseErrorHandler(() => {});
        }
        initializedTheme = theme;
      }

      const parsed = await mermaid.parse(normalized, { suppressErrors: true });
      if (!parsed) {
        return { ok: false, reason: "syntax" };
      }
      if (options?.isStale?.()) {
        return { ok: false, reason: "cancelled" };
      }

      const rendered = await mermaid.render(renderId, normalized, sandbox);
      const sanitized = sanitizeAndValidateMermaidSvg(rendered?.svg ?? "");
      if (!sanitized) {
        return { ok: false, reason: "sanitized_empty" };
      }

      const diagramType =
        (typeof parsed === "object" && parsed && "diagramType" in parsed && typeof parsed.diagramType === "string"
          ? parsed.diagramType
          : rendered?.diagramType) || "diagram";

      const cachedEntry = setCachedMermaidDiagram(normalized, theme, {
        svg: sanitized.svg,
        width: sanitized.width,
        height: sanitized.height,
        diagramType,
      });

      return { ok: true, diagram: cachedEntry, fromCache: false };
    } catch (err) {
      return {
        ok: false,
        reason: "syntax",
        message: err instanceof Error ? err.message : String(err),
      };
    } finally {
      cleanupStrayMermaidDom(renderId, sandbox);
    }
  });
}
