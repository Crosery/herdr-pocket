/**
 * Sandboxed interactive micro-widget document builder, prompt bridge redactor,
 * Light/Dark theme CSS variable injector, and mobile `:hover` touch rewriter.
 *
 * Strictly enforces `<iframe sandbox="allow-scripts">` (never `allow-same-origin`).
 */

import {
  CHAT_DELIVERABLE_BRIDGE_NAMESPACE,
  CHAT_DELIVERABLE_LIMITS,
  clampWidgetHeightPx,
} from "./chatWidgetProtocol.ts";

// ---------------------------------------------------------------------------
// Sandboxed widget prompt redaction & postMessage bridge validation
// ---------------------------------------------------------------------------

const SENSITIVE_FIELD_KEY_RE =
  /(?:^|[_-])(?:pass(?:word|phrase)?|passwd|pwd|token|access[_-]?token|refresh[_-]?token|id[_-]?token|secret|client[_-]?secret|api[_-]?key|apikey|private[_-]?key|auth(?:orization)?|cookie|session[_-]?key|credential|bearer)(?:$|[_-])/i;

const INLINE_SECRET_ASSIGN_RE =
  /\b([A-Za-z0-9_.-]*(?:password|passwd|passphrase|pwd|api[_-]?key|apikey|secret|token|authorization|private[_-]?key|cookie)[A-Za-z0-9_.-]*)\s*([:=])\s*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;}\]]+))/gi;

const INLINE_BEARER_OR_KEY_RE =
  /\b(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:sk|pk|rk)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/g;

export const WIDGET_REDACTED_PLACEHOLDER = "[REDACTED]" as const;

export type SanitizedWidgetPromptResult =
  | { readonly ok: true; readonly text: string; readonly redactedFields: readonly string[] }
  | { readonly ok: false; readonly reason: string };

function redactInlineSecrets(text: string, redactedFields: Set<string>): string {
  let next = text.replace(INLINE_SECRET_ASSIGN_RE, (_full, key: string, sep: string) => {
    redactedFields.add(key);
    return `${key}${sep}${WIDGET_REDACTED_PLACEHOLDER}`;
  });
  next = next.replace(INLINE_BEARER_OR_KEY_RE, () => {
    redactedFields.add("secret_token");
    return WIDGET_REDACTED_PLACEHOLDER;
  });
  return next;
}

function redactStructuredValue(value: unknown, keyPath: string, redactedFields: Set<string>, depth = 0): unknown {
  if (depth > 6) return "[TRUNCATED]";
  if (keyPath && SENSITIVE_FIELD_KEY_RE.test(keyPath.split(".").at(-1) ?? keyPath)) {
    redactedFields.add(keyPath);
    return WIDGET_REDACTED_PLACEHOLDER;
  }
  if (typeof value === "string") {
    return redactInlineSecrets(value, redactedFields);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 64).map((entry, idx) => redactStructuredValue(entry, `${keyPath}[${idx}]`, redactedFields, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 64)) {
      const nextKey = keyPath ? `${keyPath}.${k}` : k;
      out[k] = redactStructuredValue(v, nextKey, redactedFields, depth + 1);
    }
    return out;
  }
  return value;
}

/**
 * Sanitizes and secret-redacts any prompt sent by a sandboxed micro-widget through `pocketSendPrompt`.
 * Host components MUST run this authoritatively before forwarding anything to the chat composer/agent.
 */
export function sanitizeWidgetPromptPayload(
  input: unknown,
  fields?: Record<string, unknown>,
): SanitizedWidgetPromptResult {
  const redactedFields = new Set<string>();
  let basePrompt = "";
  let extraFields: Record<string, unknown> | undefined = fields;

  if (typeof input === "string") {
    basePrompt = input;
  } else if (input && typeof input === "object" && !Array.isArray(input)) {
    const obj = input as Record<string, unknown>;
    if (typeof obj.prompt === "string") {
      basePrompt = obj.prompt;
      if (obj.fields && typeof obj.fields === "object" && !Array.isArray(obj.fields)) {
        extraFields = obj.fields as Record<string, unknown>;
      }
    } else if (typeof obj.text === "string") {
      basePrompt = obj.text;
      if (obj.fields && typeof obj.fields === "object" && !Array.isArray(obj.fields)) {
        extraFields = obj.fields as Record<string, unknown>;
      }
    } else {
      extraFields = obj;
    }
  } else {
    return { ok: false, reason: "invalid_prompt_type" };
  }

  const cleanedPrompt = redactInlineSecrets(
    basePrompt.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "").trim(),
    redactedFields,
  );

  let fieldsBlock = "";
  if (extraFields && Object.keys(extraFields).length > 0) {
    const safeFields = redactStructuredValue(extraFields, "", redactedFields) as Record<string, unknown>;
    fieldsBlock = JSON.stringify(safeFields);
  }

  const combined = [cleanedPrompt, fieldsBlock].filter(Boolean).join("\n");
  if (!combined.trim()) {
    return { ok: false, reason: "empty_prompt" };
  }

  const clipped =
    combined.length > CHAT_DELIVERABLE_LIMITS.maxPromptBridgeChars
      ? combined.slice(0, CHAT_DELIVERABLE_LIMITS.maxPromptBridgeChars)
      : combined;

  return {
    ok: true,
    text: clipped,
    redactedFields: [...redactedFields],
  };
}

export type ParsedWidgetBridgeMessage =
  | { readonly type: "resize"; readonly height: number }
  | { readonly type: "theme_applied"; readonly mode: "light" | "dark" }
  | { readonly type: "send_prompt"; readonly prompt: string; readonly fields?: Record<string, unknown> };

/** Strictly validates a `postMessage` payload from a sandboxed widget iframe against expected ID and nonce. */
export function parseWidgetBridgeMessage(
  data: unknown,
  expectedWidgetId: string,
  expectedNonce: string,
): ParsedWidgetBridgeMessage | null {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const o = data as Record<string, unknown>;
  if (
    o.namespace !== CHAT_DELIVERABLE_BRIDGE_NAMESPACE ||
    o.widgetId !== expectedWidgetId ||
    o.nonce !== expectedNonce
  ) {
    return null;
  }
  if (o.type === "resize") {
    const h = Number(o.height);
    if (!Number.isFinite(h) || h <= 0) return null;
    return { type: "resize", height: clampWidgetHeightPx(h) };
  }
  if (o.type === "theme_applied") {
    if (o.mode !== "light" && o.mode !== "dark") return null;
    return { type: "theme_applied", mode: o.mode };
  }
  if (o.type === "send_prompt") {
    const prompt = typeof o.prompt === "string" ? o.prompt : "";
    const fields =
      o.fields && typeof o.fields === "object" && !Array.isArray(o.fields)
        ? (o.fields as Record<string, unknown>)
        : undefined;
    if (!prompt.trim() && (!fields || Object.keys(fields).length === 0)) return null;
    return { type: "send_prompt", prompt, ...(fields ? { fields } : {}) };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Host Light/Dark theme CSS variables, Mobile `:hover` rewriter & srcdoc builder
// ---------------------------------------------------------------------------

export interface WidgetThemePalette {
  readonly page: string;
  readonly surface: string;
  readonly surface2: string;
  readonly surface3: string;
  readonly divider: string;
  readonly lineSoft: string;
  readonly linePink: string;
  readonly ink: string;
  readonly muted: string;
  readonly faint: string;
  readonly primary: string;
  readonly primaryHover: string;
  readonly onPrimary: string;
  readonly accentText: string;
  readonly accentSoft: string;
  readonly mintText: string;
  readonly mintSoft: string;
  readonly warnText: string;
  readonly warnSoft: string;
  readonly blushText: string;
  readonly blushSoft: string;
  readonly fontBody: string;
  readonly fontMono: string;
}

/** Default Atmamis Light palette injected into sandboxed micro-widgets when host tokens are unavailable. */
export const CHAT_WIDGET_THEME_LIGHT: WidgetThemePalette = {
  page: "#FFF9FB",
  surface: "#FFFFFF",
  surface2: "#FFF1F6",
  surface3: "#FFE4EE",
  divider: "#F3D7E2",
  lineSoft: "rgba(74, 59, 92, 0.08)",
  linePink: "rgba(238, 95, 142, 0.28)",
  ink: "#23192D",
  muted: "#645674",
  faint: "#8E809E",
  primary: "#EE5F8E",
  primaryHover: "#D94A79",
  onPrimary: "#FFFFFF",
  accentText: "#C73A69",
  accentSoft: "#FFE6F0",
  mintText: "#15803D",
  mintSoft: "#DCFCE7",
  warnText: "#A16207",
  warnSoft: "#FEF9C3",
  blushText: "#B91C1C",
  blushSoft: "#FEE2E2",
  fontBody: 'system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif',
  fontMono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

/** Default Atmamis Dark palette injected into sandboxed micro-widgets when host tokens are unavailable. */
export const CHAT_WIDGET_THEME_DARK: WidgetThemePalette = {
  page: "#121017",
  surface: "#1B1722",
  surface2: "#241F2E",
  surface3: "#2E273A",
  divider: "#382F46",
  lineSoft: "rgba(244, 240, 250, 0.1)",
  linePink: "rgba(255, 126, 168, 0.34)",
  ink: "#F6EFF9",
  muted: "#B8AAC7",
  faint: "#8A7C99",
  primary: "#FF7EA8",
  primaryHover: "#FF98BA",
  onPrimary: "#1B1016",
  accentText: "#FFA3C2",
  accentSoft: "#3A2030",
  mintText: "#7DDBC0",
  mintSoft: "#1B352F",
  warnText: "#FFD089",
  warnSoft: "#3B2D14",
  blushText: "#FFA3AF",
  blushSoft: "#402329",
  fontBody: 'system-ui, -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", sans-serif',
  fontMono: 'ui-monospace, "SF Mono", Menlo, Consolas, monospace',
};

function sanitizeCssValue(value: string, fallback: string): string {
  const clean = value.replace(/[;<>{}\r\n]/g, "").trim();
  return clean || fallback;
}

/** Builds the canonical CSS custom-property dictionary injected into a micro-widget document. */
export function buildWidgetThemeCssVars(
  mode: "light" | "dark",
  overrides?: Partial<WidgetThemePalette>,
): Record<string, string> {
  const base = mode === "dark" ? CHAT_WIDGET_THEME_DARK : CHAT_WIDGET_THEME_LIGHT;
  const pick = <K extends keyof WidgetThemePalette>(k: K): string =>
    sanitizeCssValue(overrides?.[k] ?? base[k], base[k]);

  const page = pick("page");
  const surface = pick("surface");
  const divider = pick("divider");
  const ink = pick("ink");
  const primary = pick("primary");

  return {
    "--page": page,
    "--surface": surface,
    "--surface-2": pick("surface2"),
    "--surface-3": pick("surface3"),
    "--divider": divider,
    "--line-soft": pick("lineSoft"),
    "--line-pink": pick("linePink"),
    "--ink": ink,
    "--muted": pick("muted"),
    "--faint": pick("faint"),
    "--primary": primary,
    "--primary-hover": pick("primaryHover"),
    "--on-primary": pick("onPrimary"),
    "--accent-text": pick("accentText"),
    "--accent-soft": pick("accentSoft"),
    "--mint-text": pick("mintText"),
    "--mint-soft": pick("mintSoft"),
    "--warn-text": pick("warnText"),
    "--warn-soft": pick("warnSoft"),
    "--blush-text": pick("blushText"),
    "--blush-soft": pick("blushSoft"),
    "--font-body": pick("fontBody"),
    "--font-mono": pick("fontMono"),
    "--r-sm": "12px",
    "--r-md": "16px",
    /* Short ergonomic aliases for widget authors. */
    "--bg": surface,
    "--fg": ink,
    "--border": divider,
    "--accent": primary,
  };
}

function stripCssCommentsAndStrings(input: string): string {
  let out = "";
  let inStr: string | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!;
    const next = input[i + 1];
    if (inStr) {
      if (ch === "\\") i += 1;
      else if (ch === inStr) inStr = null;
      out += " ";
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = input.indexOf("*/", i + 2);
      i = end < 0 ? input.length : end + 1;
      out += " ";
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      out += " ";
      continue;
    }
    out += ch;
  }
  return out;
}

/** Splits a CSS selector list by top-level commas while preserving `:is(...)`, `:where(...)`, `[attr="a,b"]`, and comments. */
function splitTopLevelSelectors(prelude: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let inStr: string | null = null;
  for (let i = 0; i < prelude.length; i++) {
    const ch = prelude[i]!;
    const next = prelude[i + 1];
    if (inStr) {
      if (ch === "\\") i += 1;
      else if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "/" && next === "*") {
      const end = prelude.indexOf("*/", i + 2);
      i = end < 0 ? prelude.length : end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (ch === "," && parenDepth === 0 && bracketDepth === 0) {
      const seg = prelude.slice(start, i).trim();
      if (seg) parts.push(seg);
      start = i + 1;
    }
  }
  const tail = prelude.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function selectorHasHoverPseudo(selector: string): boolean {
  const cleaned = stripCssCommentsAndStrings(selector);
  return /:hover(?![\w-])/i.test(cleaned);
}

/**
 * Rewrites CSS rules whose selector list includes `:hover` into `@media (hover: hover) { ... }`
 * so touch screens (iOS / Android) do not get stuck in sticky hover states after tapping.
 * Preserves complex functional selectors (`:is(.a, .b):hover`), attribute strings (`[data-tip="a:hover"]`),
 * comments containing `{`/`;`, and CSS nesting (`.btn { &:hover { ... } }`).
 */
export function rewriteHoverForTouchCss(css: string, insideHoverMedia = false): string {
  if (!css || !/:hover(?![\w-])/i.test(stripCssCommentsAndStrings(css))) return css;
  const out: string[] = [];
  let i = 0;
  const len = css.length;

  const findMatchingBrace = (openIdx: number): number => {
    let depth = 0;
    let inStr: string | null = null;
    for (let j = openIdx; j < len; j++) {
      const ch = css[j]!;
      const next = css[j + 1];
      if (inStr) {
        if (ch === "\\") j += 1;
        else if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === "/" && next === "*") {
        const endComment = css.indexOf("*/", j + 2);
        j = endComment < 0 ? len : endComment + 1;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) return j;
      }
    }
    return len - 1;
  };

  while (i < len) {
    if (/\s/.test(css[i]!)) {
      out.push(css[i]!);
      i += 1;
      continue;
    }
    if (css[i] === "/" && css[i + 1] === "*") {
      const end = css.indexOf("*/", i + 2);
      const stop = end < 0 ? len : end + 2;
      out.push(css.slice(i, stop));
      i = stop;
      continue;
    }

    let preludeEnd = i;
    let inStr: string | null = null;
    let parenDepth = 0;
    let bracketDepth = 0;
    while (preludeEnd < len) {
      const ch = css[preludeEnd]!;
      const next = css[preludeEnd + 1];
      if (inStr) {
        if (ch === "\\") preludeEnd += 1;
        else if (ch === inStr) inStr = null;
        preludeEnd += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        const endComment = css.indexOf("*/", preludeEnd + 2);
        preludeEnd = endComment < 0 ? len : endComment + 2;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        preludeEnd += 1;
        continue;
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
      else if (ch === "[") bracketDepth += 1;
      else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
      else if (parenDepth === 0 && bracketDepth === 0 && (ch === "{" || ch === ";")) break;
      preludeEnd += 1;
    }

    if (preludeEnd >= len) {
      out.push(css.slice(i));
      break;
    }
    if (css[preludeEnd] === ";") {
      out.push(css.slice(i, preludeEnd + 1));
      i = preludeEnd + 1;
      continue;
    }

    const prelude = css.slice(i, preludeEnd);
    const closeIdx = findMatchingBrace(preludeEnd);
    const rawBody = css.slice(preludeEnd + 1, closeIdx);
    const trimmedPrelude = stripCssCommentsAndStrings(prelude).trim();

    if (trimmedPrelude.startsWith("@")) {
      const isHoverMedia = /^@media\b/i.test(trimmedPrelude) && /\(\s*hover\s*:\s*hover\s*\)/i.test(trimmedPrelude);
      const isNestedGroup = /^@(?:media|supports|layer|container|document|scope)\b/i.test(trimmedPrelude);
      if (isNestedGroup) {
        const inner = rewriteHoverForTouchCss(rawBody, insideHoverMedia || isHoverMedia);
        out.push(`${prelude}{${inner}}`);
      } else {
        out.push(`${prelude}{${rawBody}}`);
      }
    } else {
      const bodyHasNestedBlocks = stripCssCommentsAndStrings(rawBody).includes("{");
      if (!insideHoverMedia && selectorHasHoverPseudo(prelude)) {
        const selectors = splitTopLevelSelectors(prelude);
        const hoverSelectors = selectors.filter((s) => selectorHasHoverPseudo(s));
        const nonHoverSelectors = selectors.filter((s) => !selectorHasHoverPseudo(s));
        const bodyForHover = bodyHasNestedBlocks ? rewriteHoverForTouchCss(rawBody, true) : rawBody;
        if (nonHoverSelectors.length > 0) {
          const bodyForNonHover = bodyHasNestedBlocks ? rewriteHoverForTouchCss(rawBody, false) : rawBody;
          out.push(`${nonHoverSelectors.join(", ")} {${bodyForNonHover}}\n`);
        }
        out.push(`@media (hover: hover) { ${hoverSelectors.join(", ")} {${bodyForHover}} }`);
      } else if (bodyHasNestedBlocks) {
        const inner = rewriteHoverForTouchCss(rawBody, insideHoverMedia);
        out.push(`${prelude}{${inner}}`);
      } else {
        out.push(`${prelude}{${rawBody}}`);
      }
    }
    i = closeIdx + 1;
  }

  return out.join("");
}

/** Rewrites `<style>` blocks inside an HTML snippet for touch-safe `:hover` behavior. */
export function rewriteHtmlHoverForTouch(html: string): string {
  return html.replace(/(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi, (_m, open: string, body: string, close: string) => {
    return `${open}${rewriteHoverForTouchCss(body)}${close}`;
  });
}

function escapeJsonForScriptTag(value: unknown): string {
  return JSON.stringify(value).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/&/g, "\\u0026");
}

export interface BuildSandboxedWidgetSrcdocOptions {
  readonly widgetId: string;
  readonly nonce: string;
  readonly html: string;
  readonly mode: "light" | "dark";
  readonly palette?: Partial<WidgetThemePalette>;
  readonly allowPromptBridge: boolean;
  readonly touchRewriteHover?: boolean;
  readonly minHeightPx?: number;
  readonly maxHeightPx?: number;
}

/**
 * Assembles the complete hardened `srcdoc` HTML document for an interactive micro-widget.
 * Designed strictly for `<iframe sandbox="allow-scripts">` (never `allow-same-origin`).
 */
export function buildSandboxedWidgetSrcdoc(opts: BuildSandboxedWidgetSrcdocOptions): string {
  const cssVars = buildWidgetThemeCssVars(opts.mode, opts.palette);
  const cssDecl = Object.entries(cssVars)
    .map(([k, v]) => `  ${k}: ${v};`)
    .join("\n");
  const minH = clampWidgetHeightPx(opts.minHeightPx ?? CHAT_DELIVERABLE_LIMITS.minWidgetHeightPx);
  const maxH = clampWidgetHeightPx(opts.maxHeightPx ?? CHAT_DELIVERABLE_LIMITS.maxWidgetHeightPx);
  const widgetHtml = opts.touchRewriteHover ? rewriteHtmlHoverForTouch(opts.html) : opts.html;

  const csp =
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'";

  const bridgeConfig = escapeJsonForScriptTag({
    namespace: CHAT_DELIVERABLE_BRIDGE_NAMESPACE,
    widgetId: opts.widgetId,
    nonce: opts.nonce,
    allowPromptBridge: Boolean(opts.allowPromptBridge),
    minHeightPx: minH,
    maxHeightPx: maxH,
  });

  const bootstrapScript = `(function(){
  var cfg = ${bridgeConfig};
  var lastHeight = 0;
  var raf = 0;
  function measureHeight() {
    var root = document.getElementById("atmamis-widget-root");
    var raw = root ? Math.ceil(root.getBoundingClientRect().height) : Math.ceil((document.documentElement && document.documentElement.scrollHeight) || (document.body && document.body.scrollHeight) || 0);
    var clamped = Math.min(cfg.maxHeightPx, Math.max(cfg.minHeightPx, raw || cfg.minHeightPx));
    if (clamped !== lastHeight) {
      lastHeight = clamped;
      try { window.parent.postMessage({ namespace: cfg.namespace, widgetId: cfg.widgetId, nonce: cfg.nonce, type: "resize", height: clamped }, "*"); } catch (_) {}
    }
  }
  function scheduleMeasure() {
    if (raf) return;
    raf = (window.requestAnimationFrame || function(fn){ return setTimeout(fn, 16); })(function(){ raf = 0; measureHeight(); });
  }
  Object.defineProperty(window, "pocketSendPrompt", {
    configurable: false,
    writable: false,
    value: function(promptOrPayload, fields) {
      if (!cfg.allowPromptBridge) return false;
      var prompt = "";
      var extra = fields;
      if (typeof promptOrPayload === "string") {
        prompt = promptOrPayload;
      } else if (promptOrPayload && typeof promptOrPayload === "object") {
        if (typeof promptOrPayload.prompt === "string") prompt = promptOrPayload.prompt;
        else if (typeof promptOrPayload.text === "string") prompt = promptOrPayload.text;
        if (promptOrPayload.fields && typeof promptOrPayload.fields === "object") extra = promptOrPayload.fields;
        else if (!prompt) extra = promptOrPayload;
      }
      try {
        window.parent.postMessage({ namespace: cfg.namespace, widgetId: cfg.widgetId, nonce: cfg.nonce, type: "send_prompt", prompt: prompt, fields: extra }, "*");
        return true;
      } catch (_) {
        return false;
      }
    }
  });
  window.addEventListener("message", function(ev) {
    var d = ev && ev.data;
    if (!d || typeof d !== "object" || d.namespace !== cfg.namespace || d.widgetId !== cfg.widgetId || d.nonce !== cfg.nonce) return;
    if (d.type === "theme_update" && d.cssVars && typeof d.cssVars === "object") {
      if (d.mode === "light" || d.mode === "dark") {
        document.documentElement.setAttribute("data-theme", d.mode);
        document.documentElement.style.colorScheme = d.mode;
      }
      var keys = Object.keys(d.cssVars);
      for (var i = 0; i < keys.length; i++) {
        var k = keys[i];
        if (k.indexOf("--") === 0 && typeof d.cssVars[k] === "string") {
          document.documentElement.style.setProperty(k, d.cssVars[k]);
        }
      }
      scheduleMeasure();
      if (d.mode === "light" || d.mode === "dark") {
        try { window.parent.postMessage({ namespace: cfg.namespace, widgetId: cfg.widgetId, nonce: cfg.nonce, type: "theme_applied", mode: d.mode }, "*"); } catch (_) {}
      }
    }
  });
  function attachObservers() {
    var target = document.getElementById("atmamis-widget-root") || document.body;
    if (typeof ResizeObserver !== "undefined" && target) {
      new ResizeObserver(scheduleMeasure).observe(target);
    }
    if (typeof MutationObserver !== "undefined" && document.body) {
      new MutationObserver(scheduleMeasure).observe(document.body, { childList: true, subtree: true, attributes: true });
    }
    scheduleMeasure();
  }
  window.addEventListener("load", scheduleMeasure);
  window.addEventListener("resize", scheduleMeasure);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", attachObservers, { once: true });
  } else {
    attachObservers();
  }
})();`;

  return [
    "<!doctype html>",
    `<html lang="zh-CN" data-theme="${opts.mode}">`,
    "<head>",
    '<meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${csp}">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    "<style>",
    `:root, :root[data-theme="${opts.mode}"] {`,
    `  color-scheme: ${opts.mode};`,
    cssDecl,
    "}",
    "*, *::before, *::after { box-sizing: border-box; }",
    "html, body { margin: 0; padding: 0; background: transparent; color: var(--ink); font-family: var(--font-body); font-size: 14px; line-height: 1.5; overflow-x: hidden; }",
    "#atmamis-widget-root { padding: 12px; width: 100%; overflow-wrap: anywhere; }",
    "img, svg, canvas, video { max-width: 100%; height: auto; }",
    "button, input, select, textarea { font: inherit; color: inherit; }",
    "</style>",
    `<script>${bootstrapScript}</script>`,
    "</head>",
    "<body>",
    `<div id="atmamis-widget-root">${widgetHtml}</div>`,
    "</body>",
    "</html>",
  ].join("\n");
}
