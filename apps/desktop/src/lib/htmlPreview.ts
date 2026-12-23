import { logger } from "./log";

export type HtmlLocation = { url: string; size?: number };
export type HtmlPreview = { url?: string; size?: number; srcDoc?: string; message?: string };

/**
 * Maximum HTML payload size (`2 MiB`) safe to auto-mount inside an in-process `<iframe className="viewer-html-frame">`.
 * On macOS `WKWebView`, an in-DOM `<iframe>` shares the main window's `com.apple.WebKit.WebContent` process and UI thread;
 * multi-megabyte HTML reports packed with base64 Retina PNGs or thousands of layers trigger recursive
 * `RenderLayerCompositor::computeCompositingRequirements` + synchronous image decoding that stalls the entire app.
 * Above `2 MiB`, `FileViewer` routes the user to the process-isolated Built-in Native Browser child `WKWebView` or system browser.
 */
export const INLINE_HTML_IFRAME_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Hard ceiling (`8 MiB`) above which same-process main-WebContent `<iframe>` mounting is unconditionally disabled
 * (even if an inline override is requested), guaranteeing multi-10MB self-contained reports can never freeze the app.
 */
export const HARD_BLOCK_INLINE_HTML_IFRAME_BYTES = 8 * 1024 * 1024;

export interface InlineHtmlPreviewDecision {
  mode: "hidden" | "inline-iframe" | "heavy-guard";
  byteSize: number | null;
  allowForceInline: boolean;
}

export function resolveInlineHtmlPreviewDecision(opts: {
  isHtml: boolean;
  preview: boolean;
  isTabActive?: boolean;
  byteSize?: number | null;
  forceInline?: boolean;
}): InlineHtmlPreviewDecision {
  const normalizedSize =
    typeof opts.byteSize === "number" && Number.isFinite(opts.byteSize) && opts.byteSize >= 0
      ? opts.byteSize
      : null;
  if (!opts.isHtml || !opts.preview || opts.isTabActive === false) {
    return {
      mode: "hidden",
      byteSize: normalizedSize,
      allowForceInline: normalizedSize === null || normalizedSize <= HARD_BLOCK_INLINE_HTML_IFRAME_BYTES,
    };
  }
  if (normalizedSize !== null && normalizedSize > HARD_BLOCK_INLINE_HTML_IFRAME_BYTES) {
    return {
      mode: "heavy-guard",
      byteSize: normalizedSize,
      allowForceInline: false,
    };
  }
  if (normalizedSize !== null && normalizedSize > INLINE_HTML_IFRAME_MAX_BYTES) {
    if (opts.forceInline) {
      return {
        mode: "inline-iframe",
        byteSize: normalizedSize,
        allowForceInline: true,
      };
    }
    return {
      mode: "heavy-guard",
      byteSize: normalizedSize,
      allowForceInline: true,
    };
  }
  return {
    mode: "inline-iframe",
    byteSize: normalizedSize,
    allowForceInline: true,
  };
}

/**
 * Byte-size threshold (`256 KiB`) where HTML documents begin contributing size weight to
 * complexity scoring. Real-world interactive blueprints and animated reports commonly sit
 * between `256 KiB` and `2 MiB` while still saturating the main WebView GPU compositor.
 */
export const HTML_COMPLEX_AUTO_ISOLATE_BYTES = 256 * 1024;

/**
 * Weighted complexity score threshold at or above which an HTML document is flagged as
 * `isHeavy: true` (triggers Web/H5 non-blocking hint and isolates even when `preferIsolatedNative: false`).
 */
export const HTML_COMPLEX_SCORE_THRESHOLD = 100;

/**
 * Per-signal compositor / rasterization weights grounded in WebKit offscreen render-target cost:
 * - `backdrop-filter` and `filter: blur(...)` allocate per-layer GPU blur passes.
 * - `@keyframes` and `requestAnimationFrame` drive continuous per-frame compositor ticks.
 * - `<canvas>`, dense `<svg>`, `box-shadow`, and 3D/chart engines escalate main-thread rasterization.
 */
export const HTML_COMPLEX_BACKDROP_FILTER_WEIGHT = 12;
export const HTML_COMPLEX_BLUR_FILTER_WEIGHT = 8;
export const HTML_COMPLEX_KEYFRAMES_WEIGHT = 4;
export const HTML_COMPLEX_BOX_SHADOW_WEIGHT = 1;
export const HTML_COMPLEX_CANVAS_WEIGHT = 28;
export const HTML_COMPLEX_SVG_WEIGHT = 2;
export const HTML_COMPLEX_GRAPHICS_LIB_WEIGHT = 45;
export const HTML_COMPLEX_RAF_WEIGHT = 30;

/** DOM density thresholds for large HTML trees whose layout/recalc stalls the main UI thread. */
export const HTML_COMPLEX_TAG_HIGH_THRESHOLD = 1_500;
export const HTML_COMPLEX_TAG_STEP = 500;
export const HTML_COMPLEX_TAG_STEP_WEIGHT = 15;

/** Maximum size-weight contribution for files between `HTML_COMPLEX_AUTO_ISOLATE_BYTES` and `INLINE_HTML_IFRAME_MAX_BYTES`. */
export const HTML_COMPLEX_SIZE_MAX_SUB_2MIB_WEIGHT = 60;

/** Minimum occurrence counts required before listing each human-readable complexity reason. */
const HTML_REASON_BACKDROP_FILTER_MIN = 4;
const HTML_REASON_BLUR_FILTER_MIN = 4;
const HTML_REASON_KEYFRAMES_MIN = 8;
const HTML_REASON_BOX_SHADOW_MIN = 40;
const HTML_REASON_SVG_MIN = 12;

// Strictly linear-time O(N) patterns (no nested unbounded quantifiers).
// `BLUR_FILTER_RE` excludes `backdrop-filter` via `(?:^|[^\w-])` so backdrop blurs are not double-counted.
const BACKDROP_FILTER_RE = /backdrop-filter\s*:/gi;
const BLUR_FILTER_RE = /(?:^|[^\w-])(?:-webkit-)?filter\s*:\s*[^;{}]{0,80}\bblur\s*\(/gi;
const KEYFRAMES_RE = /@(?:-webkit-)?keyframes\b/gi;
const BOX_SHADOW_RE = /box-shadow\s*:/gi;
const CANVAS_TAG_RE = /<canvas(?:\s|>|\/)/gi;
const SVG_TAG_RE = /<svg(?:\s|>|\/)/gi;
const GRAPHICS_LIB_RE = /\b(?:webgl2?|three\.|echarts\b|chart\.js\b|mermaid\b|d3\.|gsap\b|lottie\b)/gi;
const RAF_RE = /\brequestAnimationFrame\b/g;

export interface HtmlPreviewComplexityMetrics {
  byteSize: number;
  backdropFilterCount: number;
  blurFilterCount: number;
  keyframesCount: number;
  boxShadowCount: number;
  canvasCount: number;
  svgCount: number;
  graphicsLibMatches: number;
  rafCount: number;
  tagCount: number;
}

export interface HtmlPreviewComplexityAnalysis {
  isHeavy: boolean;
  score: number;
  reasons: string[];
  metrics: HtmlPreviewComplexityMetrics;
}

function countRegexMatchesLinear(text: string, pattern: RegExp): number {
  pattern.lastIndex = 0;
  let count = 0;
  while (pattern.exec(text) !== null) {
    count += 1;
  }
  pattern.lastIndex = 0;
  return count;
}

function countOpeningHtmlTagsLinear(text: string): number {
  let count = 0;
  const limit = text.length - 1;
  for (let i = 0; i < limit; i += 1) {
    if (text.charCodeAt(i) !== 60 /* '<' */) continue;
    const next = text.charCodeAt(i + 1);
    if ((next >= 65 && next <= 90) || (next >= 97 && next <= 122)) {
      count += 1;
    }
  }
  return count;
}

/**
 * Pure O(N) complexity analyzer for HTML previews.
 * Detects GPU/compositor killers (`backdrop-filter`, `filter: blur`, `@keyframes`, dense `box-shadow`),
 * heavy graphics (`<canvas>`, dense `<svg>`, WebGL/Three/ECharts/Chart.js/Mermaid/D3/GSAP/Lottie),
 * continuous animation loops (`requestAnimationFrame`), dense DOM trees, and payload byte size.
 */
export function analyzeHtmlPreviewComplexity(
  htmlText: string | null | undefined,
  byteSize?: number | null,
): HtmlPreviewComplexityAnalysis {
  const source = typeof htmlText === "string" ? htmlText : "";
  const normalizedBytes =
    typeof byteSize === "number" && Number.isFinite(byteSize) && byteSize >= 0
      ? Math.floor(byteSize)
      : source.length;

  const backdropFilterCount = source ? countRegexMatchesLinear(source, BACKDROP_FILTER_RE) : 0;
  const blurFilterCount = source ? countRegexMatchesLinear(source, BLUR_FILTER_RE) : 0;
  const keyframesCount = source ? countRegexMatchesLinear(source, KEYFRAMES_RE) : 0;
  const boxShadowCount = source ? countRegexMatchesLinear(source, BOX_SHADOW_RE) : 0;
  const canvasCount = source ? countRegexMatchesLinear(source, CANVAS_TAG_RE) : 0;
  const svgCount = source ? countRegexMatchesLinear(source, SVG_TAG_RE) : 0;
  const graphicsLibMatches = source ? countRegexMatchesLinear(source, GRAPHICS_LIB_RE) : 0;
  const rafCount = source ? countRegexMatchesLinear(source, RAF_RE) : 0;
  const tagCount = source ? countOpeningHtmlTagsLinear(source) : 0;

  let sizeScore = 0;
  if (normalizedBytes > INLINE_HTML_IFRAME_MAX_BYTES) {
    sizeScore = HTML_COMPLEX_SCORE_THRESHOLD;
  } else if (normalizedBytes >= HTML_COMPLEX_AUTO_ISOLATE_BYTES) {
    const span = INLINE_HTML_IFRAME_MAX_BYTES - HTML_COMPLEX_AUTO_ISOLATE_BYTES;
    sizeScore = Math.round(
      ((normalizedBytes - HTML_COMPLEX_AUTO_ISOLATE_BYTES) / span) *
        HTML_COMPLEX_SIZE_MAX_SUB_2MIB_WEIGHT,
    );
  }

  const tagScore =
    tagCount > HTML_COMPLEX_TAG_HIGH_THRESHOLD
      ? Math.ceil((tagCount - HTML_COMPLEX_TAG_HIGH_THRESHOLD) / HTML_COMPLEX_TAG_STEP) *
        HTML_COMPLEX_TAG_STEP_WEIGHT
      : 0;

  const score =
    sizeScore +
    tagScore +
    backdropFilterCount * HTML_COMPLEX_BACKDROP_FILTER_WEIGHT +
    blurFilterCount * HTML_COMPLEX_BLUR_FILTER_WEIGHT +
    keyframesCount * HTML_COMPLEX_KEYFRAMES_WEIGHT +
    boxShadowCount * HTML_COMPLEX_BOX_SHADOW_WEIGHT +
    canvasCount * HTML_COMPLEX_CANVAS_WEIGHT +
    svgCount * HTML_COMPLEX_SVG_WEIGHT +
    graphicsLibMatches * HTML_COMPLEX_GRAPHICS_LIB_WEIGHT +
    rafCount * HTML_COMPLEX_RAF_WEIGHT;

  const reasons: string[] = [];
  if (normalizedBytes > INLINE_HTML_IFRAME_MAX_BYTES) {
    reasons.push("文件体积较大");
  }
  if (backdropFilterCount >= HTML_REASON_BACKDROP_FILTER_MIN) {
    reasons.push(`毛玻璃特效较多（${backdropFilterCount} 处）`);
  }
  if (blurFilterCount >= HTML_REASON_BLUR_FILTER_MIN) {
    reasons.push(`高斯模糊滤镜较多（${blurFilterCount} 处）`);
  }
  if (keyframesCount >= HTML_REASON_KEYFRAMES_MIN) {
    reasons.push(`连续关键帧动画较多（${keyframesCount} 组）`);
  }
  if (boxShadowCount >= HTML_REASON_BOX_SHADOW_MIN) {
    reasons.push(`多层阴影绘制密集（${boxShadowCount} 处）`);
  }
  if (canvasCount > 0) {
    reasons.push(`包含画布实时渲染（${canvasCount} 处）`);
  }
  if (svgCount >= HTML_REASON_SVG_MIN) {
    reasons.push(`包含大量矢量图形（${svgCount} 处）`);
  }
  if (graphicsLibMatches > 0) {
    reasons.push("包含图形或动效引擎脚本");
  }
  if (rafCount > 0) {
    reasons.push("包含逐帧动画循环");
  }
  if (tagCount > HTML_COMPLEX_TAG_HIGH_THRESHOLD) {
    reasons.push(`页面节点密集（${tagCount} 个标签）`);
  }

  return {
    isHeavy: score >= HTML_COMPLEX_SCORE_THRESHOLD,
    score,
    reasons,
    metrics: {
      byteSize: normalizedBytes,
      backdropFilterCount,
      blurFilterCount,
      keyframesCount,
      boxShadowCount,
      canvasCount,
      svgCount,
      graphicsLibMatches,
      rafCount,
      tagCount,
    },
  };
}

/** ASCII control characters (`0x00–0x1F`, `0x7F`, including CR/LF/NUL/TAB) rejected before URL parsing. */
const URL_CONTROL_CHARS_RE = /[\u0000-\u001f\u007f]/;
const URL_CONTROL_CHARS_GLOBAL_RE = /[\u0000-\u001f\u007f]+/g;

/**
 * Strips ASCII control characters (`\r`, `\n`, `\t`, `\0`, etc.) and path separators from an HTML
 * `<title>` or file name so registered capability URLs always pass `isSafeCapabilityPathname`.
 */
export function sanitizeHtmlPreviewTitle(rawTitle: string | undefined, fallbackName = "preview.html"): string {
  const clean = (value: string | undefined): string =>
    typeof value === "string"
      ? value
          .replace(URL_CONTROL_CHARS_GLOBAL_RE, " ")
          .replace(/[/\\]+/g, " ")
          .replace(/\s+/g, " ")
          .trim()
      : "";
  const primary = clean(rawTitle);
  if (primary && primary !== "." && primary !== "..") return primary;
  const fallback = clean(fallbackName);
  if (fallback && fallback !== "." && fallback !== "..") return fallback;
  return "preview.html";
}

/** Extracts and sanitizes the `<title>` element from an HTML string, falling back cleanly when absent. */
export function extractHtmlTitleFromText(html: string, fallbackName = "preview.html"): string {
  const match = /<title>([^<]{1,512})<\/title>/i.exec(html);
  return sanitizeHtmlPreviewTitle(match?.[1], fallbackName);
}

const NON_LOCAL_HTML_ASSET_PREFIXES = [
  "http:",
  "https:",
  "data:",
  "blob:",
  "//",
  "#",
  "mailto:",
  "javascript:",
  "about:",
] as const;

function isLocalRelativeHtmlAssetUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const lower = trimmed.toLowerCase();
  for (const prefix of NON_LOCAL_HTML_ASSET_PREFIXES) {
    if (lower.startsWith(prefix)) return false;
  }
  return true;
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}

function isAsciiWhitespace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12;
}

function isHtmlAttrNameChar(code: number): boolean {
  return (
    isAsciiLetter(code) ||
    (code >= 48 && code <= 57) ||
    code === 45 || // '-'
    code === 95 || // '_'
    code === 58 // ':'
  );
}

/**
 * Finds the end index right after the matching closing tag (`</script>` / `</style>`) in strictly
 * O(N) linear time without regex backtracking. Returns `html.length` if unclosed.
 */
function findRawTextElementEnd(html: string, from: number, closeTagLower: string): number {
  const len = html.length;
  const tagLen = closeTagLower.length;
  let pos = from;
  while (pos < len) {
    const lt = html.indexOf("<", pos);
    if (lt < 0 || lt + 2 + tagLen > len) return len;
    if (html.charCodeAt(lt + 1) === 47 /* '/' */) {
      let matched = true;
      for (let j = 0; j < tagLen; j += 1) {
        const c = html.charCodeAt(lt + 2 + j);
        const lowerC = c >= 65 && c <= 90 ? c + 32 : c;
        if (lowerC !== closeTagLower.charCodeAt(j)) {
          matched = false;
          break;
        }
      }
      if (matched) {
        const afterName = lt + 2 + tagLen;
        if (afterName < len) {
          const delim = html.charCodeAt(afterName);
          if (delim === 62 /* '>' */) return afterName + 1;
          if (isAsciiWhitespace(delim) || delim === 47 /* '/' */) {
            const gt = html.indexOf(">", afterName);
            return gt >= 0 ? gt + 1 : len;
          }
        }
      }
    }
    pos = lt + 1;
  }
  return len;
}

/**
 * Strictly O(N) linear-time scanner detecting whether an HTML document references any local
 * relative external assets via:
 * - `<link rel="...stylesheet..." href="...">`
 * - `<script src="...">`
 * - `<img src="...">`
 *
 * Skips remote/inline/special URL schemes (`http:`, `https:`, `data:`, `blob:`, `//`, `#`,
 * `mailto:`, `javascript:`, `about:`), HTML comments, and raw `<script>` / `<style>` bodies so
 * self-contained reports with embedded scripts or `data:` images never trigger false positives.
 */
export function hasLocalRelativeHtmlAssets(html: string): boolean {
  if (!html) return false;
  const len = html.length;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt < 0 || lt + 2 >= len) return false;

    // Skip HTML comments `<!-- ... -->`
    if (
      html.charCodeAt(lt + 1) === 33 /* '!' */ &&
      lt + 3 < len &&
      html.charCodeAt(lt + 2) === 45 /* '-' */ &&
      html.charCodeAt(lt + 3) === 45 /* '-' */
    ) {
      const endComment = html.indexOf("-->", lt + 4);
      if (endComment < 0) return false;
      i = endComment + 3;
      continue;
    }

    const firstCode = html.charCodeAt(lt + 1);
    if (!isAsciiLetter(firstCode)) {
      i = lt + 1;
      continue;
    }

    let nameEnd = lt + 2;
    while (nameEnd < len && isAsciiLetter(html.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    const nameLen = nameEnd - (lt + 1);
    if (nameEnd < len) {
      const nextCode = html.charCodeAt(nameEnd);
      if (!isAsciiWhitespace(nextCode) && nextCode !== 62 /* '>' */ && nextCode !== 47 /* '/' */) {
        i = nameEnd;
        continue;
      }
    }

    const tagName =
      nameLen >= 3 && nameLen <= 6 ? html.slice(lt + 1, nameEnd).toLowerCase() : "";

    const inspectTag = tagName === "link" || tagName === "script" || tagName === "img";
    const skipRawBody = tagName === "script" || tagName === "style";

    if (!inspectTag && !skipRawBody) {
      i = nameEnd;
      continue;
    }

    let pos = nameEnd;
    let relVal: string | null = null;
    let hrefVal: string | null = null;
    let srcVal: string | null = null;
    let selfClosing = false;
    let closedTag = false;

    while (pos < len) {
      while (pos < len && isAsciiWhitespace(html.charCodeAt(pos))) pos += 1;
      if (pos >= len) break;

      const ch = html.charCodeAt(pos);
      if (ch === 62 /* '>' */) {
        pos += 1;
        closedTag = true;
        break;
      }
      if (ch === 47 /* '/' */) {
        if (pos + 1 < len && html.charCodeAt(pos + 1) === 62 /* '>' */) {
          selfClosing = true;
          pos += 2;
          closedTag = true;
          break;
        }
        pos += 1;
        continue;
      }

      if (!isHtmlAttrNameChar(ch)) {
        pos += 1;
        continue;
      }

      const attrStart = pos;
      while (pos < len && isHtmlAttrNameChar(html.charCodeAt(pos))) pos += 1;
      const attrName = inspectTag ? html.slice(attrStart, pos).toLowerCase() : "";

      while (pos < len && isAsciiWhitespace(html.charCodeAt(pos))) pos += 1;
      let attrValue: string | null = null;
      if (pos < len && html.charCodeAt(pos) === 61 /* '=' */) {
        pos += 1;
        while (pos < len && isAsciiWhitespace(html.charCodeAt(pos))) pos += 1;
        if (pos < len) {
          const q = html.charCodeAt(pos);
          if (q === 34 /* '"' */ || q === 39 /* "'" */) {
            const valStart = pos + 1;
            const valEnd = html.indexOf(q === 34 ? '"' : "'", valStart);
            if (valEnd < 0) return false; // unclosed quote reaches EOF cleanly in O(N)
            if (inspectTag && (attrName === "rel" || attrName === "href" || attrName === "src")) {
              attrValue = html.slice(valStart, valEnd);
            }
            pos = valEnd + 1;
          } else {
            const valStart = pos;
            while (
              pos < len &&
              !isAsciiWhitespace(html.charCodeAt(pos)) &&
              html.charCodeAt(pos) !== 62 /* '>' */
            ) {
              pos += 1;
            }
            if (inspectTag && (attrName === "rel" || attrName === "href" || attrName === "src")) {
              attrValue = html.slice(valStart, pos);
            }
          }
        }
      }

      if (inspectTag && attrValue !== null) {
        if (attrName === "rel") relVal = attrValue;
        else if (attrName === "href") hrefVal = attrValue;
        else if (attrName === "src") srcVal = attrValue;
      }
    }

    if (!closedTag) return false;

    if (tagName === "link" && relVal !== null && hrefVal !== null) {
      const hasStylesheetToken = relVal
        .toLowerCase()
        .split(/\s+/)
        .includes("stylesheet");
      if (hasStylesheetToken && isLocalRelativeHtmlAssetUrl(hrefVal)) {
        return true;
      }
    } else if ((tagName === "script" || tagName === "img") && srcVal !== null) {
      if (isLocalRelativeHtmlAssetUrl(srcVal)) {
        return true;
      }
    }

    if (skipRawBody && !selfClosing) {
      i = findRawTextElementEnd(html, pos, tagName);
    } else {
      i = pos;
    }
  }

  return false;
}

/** Dual-lane 32-bit FNV-1a parameters for zero-copy full-content HTML preview fingerprinting. */
const FNV1A_32_OFFSET_A = 0x811c9dc5;
const FNV1A_32_PRIME_A = 0x01000193;
const FNV1A_32_OFFSET_B = 0x9e3779b9;
const FNV1A_32_PRIME_B = 0x85ebca6b;
const FNV1A_LANE_B_MIX_LO = 31;
const FNV1A_LANE_B_MIX_HI = 37;

/**
 * Pure O(N) full-content dual-lane 64-bit FNV-1a fingerprint (plus exact UTF-16 length)
 * for in-memory HTML preview content. Covers every character so equal-length middle-of-document
 * edits always produce a distinct signature without copying multi-megabyte strings.
 */
export function hashHtmlPreviewSource(text: string): string {
  let h1 = FNV1A_32_OFFSET_A;
  let h2 = FNV1A_32_OFFSET_B;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const lo = code & 0xff;
    const hi = code >>> 8;
    h1 ^= lo;
    h1 = Math.imul(h1, FNV1A_32_PRIME_A) >>> 0;
    h2 ^= lo ^ ((i & 0xff) * FNV1A_LANE_B_MIX_LO);
    h2 = Math.imul(h2, FNV1A_32_PRIME_B) >>> 0;
    if (hi !== 0) {
      h1 ^= hi;
      h1 = Math.imul(h1, FNV1A_32_PRIME_A) >>> 0;
      h2 ^= hi ^ (((i + 1) & 0xff) * FNV1A_LANE_B_MIX_HI);
      h2 = Math.imul(h2, FNV1A_32_PRIME_B) >>> 0;
    }
  }
  return `${text.length.toString(16)}:${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

function isSafeCapabilityPathname(pathname: string): boolean {
  if (!pathname.startsWith("/cap/") || pathname.length <= "/cap/".length) {
    return false;
  }
  if (pathname.includes("\\") || /%5c/i.test(pathname)) {
    return false;
  }
  const rawSegments = pathname.split("/");
  for (const seg of rawSegments) {
    if (seg === "." || seg === "..") return false;
    if (!seg) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return false;
    }
    if (URL_CONTROL_CHARS_RE.test(decoded) || decoded.includes("/") || decoded.includes("\\")) {
      return false;
    }
    if (decoded === "." || decoded === "..") {
      return false;
    }
  }
  return true;
}

/**
 * Returns true when `url` is a valid non-`blob:` preview URL permitted inside a child native WebView:
 * - `http://` and `https://` (excluding credentials, control chars, internal Tauri app origins, and unsafe/non-`/cap/` `pocket-local.localhost`)
 * - `pocket-local://localhost/cap/...` (macOS/Linux scoped HTML capability scheme, strictly `localhost`, no credentials/port/traversal)
 */
export function isIsolatedNativeHtmlPreviewUrl(url: string | null | undefined): boolean {
  if (typeof url !== "string") return false;
  if (URL_CONTROL_CHARS_RE.test(url)) return false;
  const trimmed = url.trim();
  if (!trimmed || /^blob:/i.test(trimmed)) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.protocol === "pocket-local:") {
    return (
      parsed.hostname.toLowerCase() === "localhost" &&
      !parsed.port &&
      isSafeCapabilityPathname(parsed.pathname)
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "tauri.localhost" || host === "ipc.localhost" || host === "asset.localhost") {
    return false;
  }
  if (host === "pocket-local.localhost") {
    return (
      parsed.protocol === "http:" &&
      !parsed.port &&
      isSafeCapabilityPathname(parsed.pathname)
    );
  }
  return true;
}

export interface ShouldUseIsolatedNativeHtmlPreviewOptions {
  browserSupported: boolean;
  previewUrl?: string | null;
  htmlDecision: Pick<InlineHtmlPreviewDecision, "mode">;
  forceInline?: boolean;
  /**
   * Defaults to `true` on Desktop so ALL local capability / HTTP(S) HTML previews run in a
   * process-isolated native child WebView, preventing `< 2 MiB` GPU-heavy pages from stalling the main window.
   */
  preferIsolatedNative?: boolean;
  complexity?: Pick<HtmlPreviewComplexityAnalysis, "isHeavy"> | null;
}

/**
 * Decides whether an HTML preview should mount inside `<IsolatedHtmlPreviewStage>` instead of an
 * in-process `<iframe className="viewer-html-frame">`.
 */
export function shouldUseIsolatedNativeHtmlPreview(
  opts: ShouldUseIsolatedNativeHtmlPreviewOptions,
): boolean {
  if (!opts.browserSupported) return false;
  if (opts.htmlDecision.mode === "hidden") return false;
  if (opts.forceInline) return false;
  if (!isIsolatedNativeHtmlPreviewUrl(opts.previewUrl)) return false;
  if (opts.htmlDecision.mode === "heavy-guard") return true;
  if (opts.preferIsolatedNative !== false) return true;
  return Boolean(opts.complexity?.isHeavy);
}

const LOCAL_FILE_MISSING_RE =
  /\bENOENT\b|no such file|cannot find the file|system cannot find|not\s+found|没有这个文件|找不到|不存在/i;

/** Returns true when a local preview lookup error definitively indicates the file does not exist on disk. */
export function isDefiniteLocalFileMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return Boolean(msg && LOCAL_FILE_MISSING_RE.test(msg));
}

/** Only one transport owns a document. Source and editing use a separate, explicit read. */
export async function resolveHtmlPreview(opts: {
  local?: () => Promise<HtmlLocation | null>;
  direct?: HtmlLocation;
  bundle?: () => Promise<{ html: string; title?: string }>;
  register?: (title: string, html: string) => Promise<string | null>;
  /** Optional diagnostic callback invoked whenever local preview lookup fails instead of silently swallowing. */
  onLocalError?: (error: unknown) => void;
  /** When true and `local` misses, falls back to `bundle` (e.g. hostd `smartResolveFile` / `portal.bundleHtml`). */
  fallbackBundleOnLocalMiss?: boolean;
  /** When true and `local` fails with ENOENT / missing file on the same host, fail fast instead of waiting 15s on `portal.bundleHtml`. */
  fastFailLocalMissing?: boolean;
}): Promise<HtmlPreview> {
  const empty = { message: "HTML 文件为空", size: 0 };
  if (opts.local || opts.direct) {
    let target: HtmlLocation | null | undefined;
    let localErr: unknown = null;
    if (opts.local) {
      try {
        target = await opts.local();
      } catch (err) {
        localErr = err;
        logger.warn("files", "htmlPreview.local.failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        opts.onLocalError?.(err);
        target = null;
      }
    } else {
      target = opts.direct;
    }
    if (target) {
      return target.size === 0 ? empty : target;
    }
    if (opts.fastFailLocalMissing && localErr && isDefiniteLocalFileMissingError(localErr)) {
      return { message: "本地 HTML 文件不存在或已被移动，无法预览" };
    }
    if (!opts.fallbackBundleOnLocalMiss || !opts.bundle) {
      return { message: "无法预览本地文件，请用系统默认应用打开" };
    }
    logger.warn("files", "htmlPreview.local.miss.fallback");
  }
  if (!opts.bundle) return { message: "文件所在的 Agent 已离线" };
  try {
    const { html, title } = await opts.bundle();
    if (!html) return empty;
    const url = await opts.register?.(title || "preview.html", html).catch((err) => {
      logger.warn("files", "htmlPreview.register.failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
    return url ? { url } : { srcDoc: html };
  } catch (error) {
    logger.warn("files", "htmlPreview.bundle.failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      message:
        error instanceof Error && error.message.includes("上限")
          ? "超过中继预览上限，请用直连或下载查看"
          : "预览失败，请查看源码或下载文件",
    };
  }
}

/** The existing LAN probe budget covers both issuing the ticket and reaching its HTTP port. */
export const DIRECT_PREVIEW_TIMEOUT_MS = 1_500;
export function waitForDirectTicket<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function isWebHtmlPreview(url: string, origin: string): boolean {
  if (!url.startsWith("blob:") || origin === "null") return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Local file grants and object URLs expire with their issuing process. */
export function omitPreviewLocation(key: string, value: unknown): unknown {
  if (key !== "url" || typeof value !== "string") return value;
  if (
    /^(?:blob:|pocket-local:\/\/localhost\/cap\/|http:\/\/pocket-local\.localhost\/cap\/|http:\/\/127\.0\.0\.1:\d+\/preview\/[a-f0-9]{32}\/document(?:[?#]|$))/i.test(
      value,
    )
  ) {
    return "about:blank";
  }
  return value;
}
