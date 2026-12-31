import { INPUT_TRANSITION_BUDGET_MS, settleBrowserInput } from "./portal/settleBrowserInput.ts";
import { AI_SPACE_IDLE_CLOSE_MS, AI_SPACE_IDLE_HIBERNATE_MS, IDLE_BACKGROUND_PAGE_REAP_MS, MAX_CONCURRENT_ACTIVE_AI_SPACES, MAX_PAGES_PER_BROWSER_SPACE, MAX_TOTAL_BROWSER_PAGES, disposeOrphanWorkProfilePoolsFromMap, enforceActiveAiSpaceConcurrencyCap, pickDisposableSpaceVictim, pickReusableBrowserSpace, runAiSpaceIdleGovernance, runBrowserSpaceGovernance, runManualIdleSpaceCleanup } from "./browserSpaceGovernance.ts";
import { HUMAN_VIEWPORT_FLUSH_GRACE_MS, HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS, needsViewportFlush, withBoundedViewportFlush } from "./portal/humanInputLane.ts";
import {
  computeSnapshotDiff,
  isRefTarget,
  liveTargetMatchesSignature,
  recordSnapshotRefState,
  repairActParamsWithLivePage,
  validateSnapshotReference,
} from "./aiBrowserSnapshotDiff.ts";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { tmpdir } from "node:os";
import { formatWithOptions } from "node:util";
import vm from "node:vm";
import type {
  BrowserCursorOverlay,
  BrowserFinishDisposition,
  BrowserLoadState,
  BrowserNetworkBodyResult,
  BrowserNetworkEntry,
  BrowserSavedStateReceipt,
  BrowserSpaceAuthState,
  BrowserSpaceOverviewEntry,
  BrowserSpaceOwnership,
  BrowserSpacePageSummary,
  BrowserSpaceSummary,
  BrowserTimelineEntry,
  LogLevel,
  PortalFramePayload,
  PortalInputAction,
  RpcMethods,
  RpcResult,
} from "@herdr-pocket/protocol";
import { stateDir } from "@herdr-pocket/update";
import { clipChars, redactLine, type LogBuffer } from "./logbuf.ts";
import {
  CDP_EVAL_AUXILIARY_TIMEOUT_MS,
  CDP_EVAL_DEFAULT_TIMEOUT_MS,
  CDP_LIGHTWEIGHT_FALLBACK_TIMEOUT_MS,
  CdpBrowserPool,
  CdpSession,
  clampMaxBodyBytes,
  findChromiumBinary,
  releaseAllHeldInputs,
  sanitizeNetworkUrl,
  type CdpPageEvent,
  type PopupTargetInfo,
} from "./portal/cdpBrowser.ts";
import {
  buildVisualEvidence,
  compareVisualEvidence,
  decodePngToRgba,
  detectContrastLandmarks,
  NORMALIZED_COORD_MAX,
  renderLandmarkTagsOnRgba,
  type VisualEvidence,
} from "./visualGrounding.ts";

/** Structured error thrown by versioned `scriptApi: "v2"` page actions so scripts fail fast instead of acting on the wrong page. */
export class BrowserActionError extends Error {
  readonly code: string;
  readonly op: string;
  readonly target?: string;
  readonly pageEpoch: number;
  readonly candidates?: Array<{ ref?: string; role: string; label: string; selectorHint?: string }>;
  readonly nonRetryable: boolean;

  constructor(opts: {
    code: string;
    message: string;
    op: string;
    target?: string;
    pageEpoch?: number;
    candidates?: Array<{ ref?: string; role: string; label: string; selectorHint?: string }>;
    nonRetryable?: boolean;
  }) {
    super(opts.message);
    this.name = "BrowserActionError";
    this.code = opts.code;
    this.op = opts.op;
    this.target = opts.target;
    this.pageEpoch = opts.pageEpoch ?? 0;
    this.candidates = opts.candidates?.slice(0, 6);
    this.nonRetryable = Boolean(opts.nonRetryable);
  }
}

const WORK_PROFILE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const MAX_TIMELINE_ENTRIES = 200;
const MAX_TIMELINE_NETWORK_SAMPLE = 8;
/** Bounded active browser space quota before LRU eviction of disposable idle AI spaces. */
export const MAX_ACTIVE_BROWSER_SPACES = 6;
/** Idle timeout after which ephemeral disposable AI spaces are automatically reaped (10 minutes). */
export const EPHEMERAL_IDLE_REAP_MS = AI_SPACE_IDLE_CLOSE_MS;
/** Idle timeout after which idle non-user AI spaces are automatically reaped (10 minutes). */
export const FINISHED_AGENT_IDLE_REAP_MS = AI_SPACE_IDLE_CLOSE_MS;
/** Periodic background idle-reaper sweep cadence (60 seconds, unref'd so process exits cleanly). */
export const BROWSER_IDLE_REAPER_INTERVAL_MS = 60_000;
const AUTH_HANDOFF_REASON_RE = /(?:login|log[\s-]*in|sign[\s-]*in|mfa|2fa|otp|captcha|auth|sso|登录|认证|验证|扫码|二次验证)/i;
/** Declarative batch step count bounds (1..32 actions in a single RPC). */
const BATCH_MIN_ACTIONS = 1;
export const MAX_BROWSER_BATCH_ACTIONS = 32;
/** Maximum per-step `repeat` expansion multiplier inside `op: "batch"`. */
const MAX_BATCH_STEP_REPEAT = 16;
/** Hard cap on total expanded sub-actions across one `op: "batch"` invocation. */
const MAX_BATCH_EXPANDED_ACTIONS = 64;
/** Maximum delay between repeated sub-step iterations inside `op: "batch"` (milliseconds). */
const MAX_BATCH_REPEAT_INTERVAL_MS = 5_000;
/** Total wall-clock budget for one `op: "batch"` call so heavy SPAs cannot stall a batch for 45s+. */
export const BATCH_TOTAL_TIME_BUDGET_MS = 25_000;
/** Default wait timeout when neither `durationMs`, `ms`, nor `timeoutMs` is supplied (milliseconds). */
const DEFAULT_WAIT_TIMEOUT_MS = 10_000;
/** Lower and upper bounds for `op: "wait"` durations and timeouts (milliseconds). */
const MIN_WAIT_MS = 16;
const MAX_WAIT_TIMEOUT_MS = 60_000;
const MAX_WAIT_SLEEP_MS = 15_000;
/** Default multi-key chord hold duration and upper bound for sustained holds (milliseconds). */
const DEFAULT_MULTI_KEY_HOLD_MS = 120;
const MAX_HOLD_INPUT_MS = 15_000;
/** Default JPEG quality for single-RPC post-chain `screenshotAfter` captures. */
const DEFAULT_POST_CHAIN_SCREENSHOT_QUALITY = 72;
/** Post-drag settle delay for standalone drags outside fast batch chains (milliseconds). */
const STANDALONE_DRAG_SETTLE_MS = 150;
/** Rapid non-navigating input ops eligible for fast-batch mode (skips redundant per-step auth-gate & capture). */
const FAST_BATCH_INPUT_OPS = new Set<string>([
  "press",
  "key_down",
  "key_up",
  "mouse_move",
  "mouse_down",
  "mouse_up",
  "drag",
  "wait",
  "scroll",
  "click",
  "dblclick",
  "hover",
]);
/** Batch ops that navigate or change document lifecycle and therefore invalidate cached auth-gate URL checks. */
const NAVIGATING_BATCH_OPS = new Set<string>(["open", "navigate", "back", "forward", "reload"]);
/** Mutating agent ops protected by `detectAuthGate()` before input dispatch. */
const AUTH_GATE_GUARDED_OPS = new Set<string>([
  "click",
  "dblclick",
  "drag",
  "press",
  "key_down",
  "key_up",
  "mouse_down",
  "mouse_up",
  "select",
]);
/** Numeric parameter keys that may arrive as numeric strings from LLM callers and must be coerced cleanly. */
const NUMERIC_BROWSER_STEP_KEYS = [
  "x",
  "y",
  "toX",
  "toY",
  "holdMs",
  "durationMs",
  "ms",
  "timeoutMs",
  "steps",
  "deltaX",
  "deltaY",
  "quality",
  "maxChars",
  "limit",
] as const;

function coerceFiniteNumber(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function coerceNumericStepFields(step: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...step };
  for (const key of NUMERIC_BROWSER_STEP_KEYS) {
    if (key in out) {
      const coerced = coerceFiniteNumber(out[key]);
      if (coerced !== undefined) {
        out[key] = coerced;
      } else {
        delete out[key];
      }
    }
  }
  return out;
}
/** Bounded per-page RGB555 evidence ring used by `visual_diff` baseline digest lookup. */
const MAX_STORED_VISUAL_EVIDENCE_PER_PAGE = 8;
/** Snapshot budget below which interactive `@eN` refs get a guaranteed 55% floor before readable prose. */
const TIGHT_SNAPSHOT_BUDGET_CHARS = 6_000;
const TIGHT_INTERACTIVE_BUDGET_RATIO = 0.55;
const ROOMY_INTERACTIVE_BUDGET_RATIO = 0.45;

/** Validates and normalizes a dedicated host-managed persistent work profile ID. */
export function sanitizeWorkProfileId(raw: string | undefined | null): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed || trimmed === "default" || trimmed === "ephemeral" || trimmed.startsWith("ephemeral:")) return null;
  if (trimmed.includes("..") || trimmed.includes("/") || trimmed.includes("\\")) return null;
  if (!WORK_PROFILE_ID_RE.test(trimmed)) return null;
  return trimmed;
}

export type AiBrowserLogFn = (
  level: LogLevel,
  kind: string,
  msg: string,
  data?: Record<string, unknown>,
) => void;

export interface AiBrowserEngineHooks {
  onSpaceChanged?: (space: BrowserSpaceSummary, session: CdpSession | null, agentKey?: string) => void;
  onSpaceClosed?: (spaceId: string) => void;
  onLog?: AiBrowserLogFn;
}

/**
 * Scrubs plaintext cookie values from error strings so secrets never leak into HTTP responses or logs.
 */
export function scrubCookieValuesFromText(
  text: string,
  cookies?: ReadonlyArray<{ value?: unknown }>,
): string {
  let out = text;
  if (Array.isArray(cookies)) {
    const seen = new Set<string>();
    for (const c of cookies) {
      if (typeof c?.value !== "string") continue;
      const val = c.value;
      if (val.length < 3 || seen.has(val)) continue;
      seen.add(val);
      if (out.includes(val)) {
        out = out.split(val).join("[REDACTED]");
      }
      try {
        const enc = encodeURIComponent(val);
        if (enc !== val && enc.length >= 3 && out.includes(enc)) {
          out = out.split(enc).join("[REDACTED]");
        }
      } catch {
        // ignore invalid surrogate sequences
      }
    }
  }
  out = out.replace(/("value"\s*:\s*")[^"]*(")/gi, "$1[REDACTED]$2");
  out = out.replace(/(\bvalue\s*=\s*)[^\s,;)}\]]+/gi, "$1[REDACTED]");
  return out;
}

function countDistinctCookieDomains(
  cookies?: ReadonlyArray<{ domain?: unknown; url?: unknown }>,
): number {
  if (!Array.isArray(cookies) || !cookies.length) return 0;
  const set = new Set<string>();
  for (const c of cookies) {
    if (typeof c?.domain === "string" && c.domain.trim()) {
      const host = c.domain.trim().replace(/^\.+/, "").toLowerCase();
      if (host) set.add(host);
    } else if (typeof c?.url === "string" && c.url.trim()) {
      try {
        const host = new URL(c.url.trim()).hostname.toLowerCase();
        if (host) set.add(host);
      } catch {
        // ignore invalid url
      }
    }
  }
  return set.size;
}

interface ManagedPage {
  label: string;
  pageId: string;
  portalKey: string;
  targetId: string;
  title: string;
  url: string;
  origin?: string;
  openedBy: "agent" | "user" | "popup";
  createdAt?: number;
  lastUsedAt?: number;
  snapshotId?: string;
  lastSnapshotLines?: string[];
  lastSnapshotOptions?: string;
  lastSnapshotGeneration?: number;
  liveRefIds?: Set<string>;
  liveRefSignatures?: Map<string, string>;
  refSignaturesBySeq?: Map<number, Map<string, string>>;
  snapshotSeq: number;
  referenceFloorSeq: number;
  documentGeneration: number;
  lastVisualEvidence?: VisualEvidence;
  visualEvidenceByDigest?: Map<string, VisualEvidence>;
  unsubNet?: () => void;
}

interface ManagedSpace {
  previewGeneration?: number;
  id: string;
  name: string;
  kind: "ai" | "user";
  ownership: BrowserSpaceOwnership;
  owner: "ai" | "user";
  pinned: boolean;
  hibernated: boolean;
  hibernatedAt?: number;
  lastUsedAt: number;
  /** True when the space entered `agentHandoff` and remained in a handoff-originated user interaction flow. */
  handoffOriginated?: boolean;
  statusText?: string;
  handoffReason?: string;
  activePage: string;
  browserContextId?: string;
  agentKey?: string;
  ownerAgentId?: string;
  createKey?: string;
  profileId: string;
  profileLabel: string;
  /** Pool backing this space (default shared pool or OS-isolated dedicated work profile pool). */
  pool: CdpBrowserPool;
  /** Host-tracked authentication/profile readiness state (`anonymous|opening|ready|needs_human|denied`). */
  authState: BrowserSpaceAuthState;
  /** True during private login/MFA handoff: pauses spectator frames & body/header recording. */
  authBlackout: boolean;
  /** Bounded action-correlated evidence timeline for diagnostics & spectator debugging. */
  timeline: BrowserTimelineEntry[];
  nextActionSeq: number;
  revision: number;
  lastPreviewDataUrl?: string;
  lastPreviewAt?: number;
  lastViewport?: { width: number; height: number; dpr?: number };
  pendingViewport?: { width: number; height: number; dpr?: number };
  portalId?: string;
  cursor?: BrowserCursorOverlay;
  headed?: boolean;
  createdAt: number;
  updatedAt: number;
  pages: ManagedPage[];
  nextPageNum: number;
}

// Additive options for the host bridge and the in-process script API.
type BrowserActParams = RpcMethods["browser.act"]["params"] & {
  extractText?: boolean;
  snapshotAfter?: boolean;
  screenshotAfter?: boolean;
  visualDiffAfter?: boolean;
  ms?: number;
  /** Internal fast-batch flags set only by `op: "batch"` on rapid non-navigating micro-steps. */
  __fastBatch?: boolean;
  __skipAuthGate?: boolean;
  __skipCapture?: boolean;
};
type SnapshotOptions = Pick<BrowserActParams, "scope" | "root" | "detail" | "diff" | "maxChars" | "extractText">;
type ScrollOptions = SnapshotOptions & { snapshotAfter?: boolean };
const DEFAULT_SNAPSHOT_CHARS = 16_000;
const MAX_SNAPSHOT_CHARS = 120_000; // Same ceiling as page.text().
// Two render opportunities at a throttled 1 Hz plus one for scheduling slack.
// This only bounds a suspended page. A live page completes on its own frames.
const SCROLL_FRAME_BUDGET_MS = 3_000;

interface SnapshotEvalResult {
  url: string;
  title: string;
  authGate: string | null;
  text: string;
  lines: string[];
  omittedCount?: number;
  belowFold?: number;
  viewportW: number;
  viewportH: number;
}

interface AmbiguousCandidate {
  ref?: string;
  role: string;
  label: string;
  selectorHint?: string;
}

interface ElementLocateResult {
  found: boolean;
  ambiguous?: boolean;
  count?: number;
  candidates?: AmbiguousCandidate[];
  intercepted?: boolean;
  interceptedBy?: string;
  x?: number;
  y?: number;
  box?: { x: number; y: number; width: number; height: number };
  viewportW?: number;
  viewportH?: number;
  label?: string;
  tag?: string;
  handoff?: string;
  error?: string;
  url?: string;
  title?: string;
}

interface FetchExtraOptions {
  credentials?: RequestCredentials;
  mode?: RequestMode;
  redirect?: RequestRedirect;
  cache?: RequestCache;
  referrer?: string;
  referrerPolicy?: ReferrerPolicy;
}

const WAIT_FOR_FUNCTION_OPT_KEYS = new Set(["timeout", "polling"]);

/**
 * Disambiguates 2-arg `waitForFunction(fn, { timeout, polling })` vs 3-arg
 * `waitForFunction(fn, arg, opts)` while preserving 100% compatibility with arbitrary `arg` values.
 */
export function resolveWaitForFunctionArgs(
  argOrOpts?: unknown,
  maybeOpts?: { timeout?: number; polling?: number | "raf" },
): { arg: unknown; opts: { timeout?: number; polling?: number | "raf" } | undefined } {
  if (
    maybeOpts === undefined &&
    argOrOpts !== null &&
    typeof argOrOpts === "object" &&
    !Array.isArray(argOrOpts)
  ) {
    const proto = Object.getPrototypeOf(argOrOpts);
    const isPlain = proto === Object.prototype || proto === null;
    if (isPlain) {
      const keys = Object.keys(argOrOpts as Record<string, unknown>);
      if (keys.length > 0 && keys.every((k) => WAIT_FOR_FUNCTION_OPT_KEYS.has(k))) {
        return {
          arg: undefined,
          opts: argOrOpts as { timeout?: number; polling?: number | "raf" },
        };
      }
    }
  }
  return { arg: argOrOpts, opts: maybeOpts };
}

const STRICT_READ_ONLY_OPS = new Set<RpcMethods["browser.act"]["params"]["op"]>([
  "spaces",
  "snapshot",
  "net_list",
  "net_body",
  "net_wait",
  "screenshot",
  "visual_tags",
  "visual_diff",
  "verify",
  "popout",
]);

/**
 * Auxiliary/passive ops that execute on a targeted page (under its write lock)
 * without silently stealing `sp.activePage` away from the user's current tab or
 * a newly opened `target="_blank"` popup.
 */
const PASSIVE_PAGE_OPS = new Set<RpcMethods["browser.act"]["params"]["op"]>([
  "cdp",
  "eval",
  "fetch",
  "import_cookies",
]);

function isReadOnlyBrowserAct(params: RpcMethods["browser.act"]["params"]): boolean {
  if (STRICT_READ_ONLY_OPS.has(params.op)) return true;
  if (params.op === "describe" || params.op === "timeline") return true;
  if (params.op === "tabs" && (params.tabAction ?? "list") === "list") return true;
  if (params.op === "wait" && params.waitKind === "human") return true;
  if (params.op === "eval" && params.readOnly === true) return true;
  return false;
}

function extractOrigin(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.origin;
    }
  } catch {
    // ignore non-http URLs (e.g. about:blank)
  }
  return undefined;
}

function extractHostname(url?: string): string {
  if (!url) return "";
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.hostname.toLowerCase();
    }
  } catch {
    // ignore non-http URLs
  }
  return "";
}

function makeEngineError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

/** In-page helper source (selectors, snapshot, select). Exported for tests. */
export function buildPageHelperBootstrap(): string {
  return `(function(){
    if (window.__hpCdpHelper && window.__hpCdpHelper.__v === 6 && window.__hpCdpHelper.__rev === 10 && window.__hpCdpHelper.readable) return window.__hpCdpHelper;
    var st = { refs: new Map(), next: 1 };

    function getTopRect(el) {
      var r = el.getBoundingClientRect();
      var left = r.left, top = r.top, right = r.right, bottom = r.bottom, width = r.width, height = r.height;
      try {
        var doc = el.ownerDocument;
        while (doc && doc !== document) {
          var frame = doc.defaultView && doc.defaultView.frameElement;
          if (!frame || !frame.getBoundingClientRect) break;
          var fr = frame.getBoundingClientRect();
          left += fr.left; right += fr.right;
          top += fr.top; bottom += fr.bottom;
          doc = frame.ownerDocument;
        }
      } catch (_) {}
      return { left: left, top: top, right: right, bottom: bottom, width: width, height: height };
    }

    function isVisible(el) {
      if (!el || !el.getBoundingClientRect) return false;
      var gcs = (el.ownerDocument && el.ownerDocument.defaultView && el.ownerDocument.defaultView.getComputedStyle) || getComputedStyle;
      var cs = gcs(el);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) return false;
      var r = el.getBoundingClientRect();
      return r.width >= 2 && r.height >= 2;
    }

    function inViewport(el) {
      var r = getTopRect(el);
      return r.bottom >= -20 && r.top <= (window.innerHeight + 80) && r.right >= -20 && r.left <= (window.innerWidth + 80);
    }

    function collectAllElements(root, selector, out, visited) {
      out = out || [];
      visited = visited || new Set();
      if (!root || !root.querySelectorAll || visited.has(root)) return out;
      visited.add(root);
      try {
        var matched = root.querySelectorAll(selector);
        for (var i = 0; i < matched.length; i++) out.push(matched[i]);
      } catch (_) {}
      var all = [];
      try {
        all = root.querySelectorAll('*');
      } catch (_) {}
      for (var j = 0; j < all.length; j++) {
        var child = all[j];
        if (!child) continue;
        if (child.shadowRoot) collectAllElements(child.shadowRoot, selector, out, visited);
        var ctag = child.tagName ? String(child.tagName).toLowerCase() : '';
        if (ctag === 'iframe' || ctag === 'frame') {
          try {
            var fdoc = child.contentDocument;
            if (fdoc) collectAllElements(fdoc, selector, out, visited);
          } catch (_) {
            // Cross-origin iframe SecurityError: skip cleanly
          }
        }
      }
      return out;
    }

    function elemLabel(el, maxLen) {
      if (!el) return '';
      var cap = typeof maxLen === 'number' && maxLen > 0 ? maxLen : 84;
      var labelledBy = el.getAttribute && el.getAttribute('aria-labelledby');
      var labelledText = '';
      if (labelledBy && el.ownerDocument) {
        var ids = String(labelledBy).trim().split(/\\s+/);
        var parts = [];
        for (var i = 0; i < ids.length; i++) {
          var refEl = el.ownerDocument.getElementById(ids[i]);
          if (refEl) {
            var rt = String(refEl.innerText || refEl.textContent || '').replace(/\\s+/g, ' ').trim();
            if (rt) parts.push(rt);
          }
        }
        labelledText = parts.join(' ');
      }
      var aria = el.getAttribute && (el.getAttribute('aria-label') || labelledText || el.getAttribute('placeholder') || el.getAttribute('title') || el.getAttribute('alt'));
      var svgTitle = '';
      if (!aria && el.querySelector) {
        try {
          var stEl = el.querySelector('svg title');
          if (stEl && stEl.textContent) svgTitle = String(stEl.textContent).replace(/\\s+/g, ' ').trim();
        } catch (_) {}
      }
      var assocLabel = '';
      if (!aria && !svgTitle && el.id && el.ownerDocument) {
        try {
          var lab = el.ownerDocument.querySelector('label[for=' + JSON.stringify(el.id) + ']');
          if (lab) assocLabel = String(lab.innerText || lab.textContent || '').replace(/\\s+/g, ' ').trim();
        } catch (_) {}
      }
      var password = (el.tagName || '').toLowerCase() === 'input' && (el.type || '').toLowerCase() === 'password';
      var txt = aria || svgTitle || assocLabel || (password ? '' : el.innerText || el.textContent || el.value || '');
      return String(txt).replace(/\\s+/g, ' ').trim().slice(0, cap);
    }

    function elemRole(el) {
      var explicit = el.getAttribute && el.getAttribute('role');
      if (explicit) return explicit;
      var t = (el.tagName || '').toLowerCase();
      if (t === 'a') return 'link';
      if (t === 'button' || (t === 'input' && /^(button|submit|reset)$/i.test(el.type || ''))) return 'button';
      if (t === 'textarea' || (t === 'input' && !/^(hidden|checkbox|radio|button|submit|reset|file)$/i.test(el.type || ''))) {
        return (el.type || '').toLowerCase() === 'password' ? 'password' : 'textbox';
      }
      if (t === 'select') return 'combobox';
      if (t === 'input') return el.type || 'input';
      if (/^h[1-6]$/.test(t)) return 'heading';
      if (t === 'img') return 'img';
      if (t === 'canvas') return 'canvas';
      if (t === 'p') return 'paragraph';
      if (t === 'main' || t === 'article' || t === 'dialog' || t === 'nav' || t === 'section') return t;
      return t;
    }

    var SENSITIVE_Q_RE = /^(?:token|access_token|id_token|refresh_token|auth|authorization|key|api_key|apikey|sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|code|secret|password|pwd|session|sid|ticket|jwt|cookie)$/i;

    function compactSafeHref(rawHref) {
      if (!rawHref) return '';
      var s = String(rawHref).trim();
      if (!s || /^javascript:/i.test(s) || /^data:/i.test(s)) return '';
      try {
        var u = new URL(s, location.href);
        var cleanParams = [];
        u.searchParams.forEach(function(v, k) {
          if (!SENSITIVE_Q_RE.test(k)) cleanParams.push(k + '=' + String(v).slice(0, 24));
        });
        var qs = cleanParams.length ? '?' + cleanParams.slice(0, 3).join('&') : '';
        var hash = u.hash && u.hash.length <= 32 ? u.hash : '';
        if (u.origin === location.origin) {
          return (u.pathname + qs + hash).slice(0, 96);
        }
        return (u.origin + u.pathname + qs).slice(0, 110);
      } catch (_) {
        return s.split('?')[0].slice(0, 96);
      }
    }

    function containerHeaderFor(el) {
      var cur = el && el.parentElement;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        var tag = (cur.tagName || '').toLowerCase();
        var role = (cur.getAttribute && cur.getAttribute('role')) || '';
        if (tag === 'dialog' || role === 'dialog') {
          var dName = elemLabel(cur, 48);
          return dName ? '[dialog: ' + dName + ']' : '[dialog]';
        }
        if (tag === 'nav' || role === 'navigation') {
          var nName = (cur.getAttribute && (cur.getAttribute('aria-label') || cur.getAttribute('title'))) || '';
          return nName ? '[nav: ' + String(nName).slice(0, 40) + ']' : '[nav]';
        }
        if (tag === 'section' || role === 'region') {
          var sName = (cur.getAttribute && (cur.getAttribute('aria-label') || cur.getAttribute('title'))) || '';
          if (!sName && cur.querySelector) {
            var hd = cur.querySelector(':scope > h1, :scope > h2, :scope > h3, :scope > header h1, :scope > header h2, :scope > header h3');
            if (hd) sName = String(hd.innerText || hd.textContent || '').replace(/\\s+/g, ' ').trim();
          }
          if (sName) return '[section: ' + String(sName).slice(0, 48) + ']';
        }
        cur = cur.parentElement;
      }
      return '';
    }

    function buildCompactLocator(el, role, lbl, safeHref) {
      var testId = el.getAttribute && (el.getAttribute('data-testid') || el.getAttribute('data-test-id'));
      if (testId) return 'loc=css:[data-testid=' + JSON.stringify(String(testId).slice(0, 48)) + ']';
      if (safeHref && role === 'link') return 'loc=href:' + safeHref;
      if (lbl && lbl !== '未命名按钮' && (role === 'button' || role === 'link' || role === 'tab' || role === 'menuitem')) {
        return 'loc=role:' + role + '[name=' + JSON.stringify(lbl.slice(0, 48)) + ']';
      }
      if (el.id) return 'loc=css:#' + String(el.id).slice(0, 48);
      return '';
    }

    function describeElement(node) {
      if (!node) return '(unknown)';
      var tag = (node.tagName || 'element').toLowerCase();
      var id = node.id ? '#' + String(node.id).trim() : '';
      var cls = '';
      if (typeof node.className === 'string' && node.className.trim()) {
        cls = '.' + node.className.trim().split(/\\s+/).slice(0, 2).join('.');
      }
      var lbl = elemLabel(node, 48);
      return tag + id + cls + (lbl ? ' (' + JSON.stringify(lbl) + ')' : '');
    }

    function sharedInteractiveAncestor(a, b) {
      if (!a || !b || typeof a.closest !== 'function' || typeof b.closest !== 'function') return false;
      var sel = 'label,button,a[href],[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="option"]';
      var ancA = a.closest(sel);
      if (ancA && (ancA === b || (typeof ancA.contains === 'function' && ancA.contains(b)))) return true;
      var ancB = b.closest(sel);
      if (ancB && (ancB === a || (typeof ancB.contains === 'function' && ancB.contains(a)))) return true;
      if (a.id && ancB && ancB.tagName && String(ancB.tagName).toLowerCase() === 'label' && ancB.getAttribute && ancB.getAttribute('for') === a.id) return true;
      if (b.id && ancA && ancA.tagName && String(ancA.tagName).toLowerCase() === 'label' && ancA.getAttribute && ancA.getAttribute('for') === b.id) return true;
      return false;
    }

    function hitTestElement(el, cx, cy) {
      if (!el || typeof document.elementFromPoint !== 'function') return null;
      var doc = el.ownerDocument;
      var topHit = document.elementFromPoint(cx, cy);
      if (doc && doc !== document) {
        try {
          var frame = doc.defaultView && doc.defaultView.frameElement;
          if (frame && topHit && topHit !== frame && !(typeof frame.contains === 'function' && frame.contains(topHit))) {
            return topHit;
          }
          if (typeof doc.elementFromPoint === 'function') {
            var lr = el.getBoundingClientRect();
            var innerHit = doc.elementFromPoint(Math.round(lr.left + lr.width / 2), Math.round(lr.top + lr.height / 2));
            if (innerHit && innerHit !== el && !(typeof el.contains === 'function' && el.contains(innerHit)) && !sharedInteractiveAncestor(el, innerHit)) {
              return innerHit;
            }
          }
        } catch (_) {}
        return null;
      }
      var hit = topHit;
      var guard = 0;
      while (hit && hit.shadowRoot && typeof hit.shadowRoot.elementFromPoint === 'function' && guard++ < 8) {
        var deeper = hit.shadowRoot.elementFromPoint(cx, cy);
        if (!deeper || deeper === hit) break;
        hit = deeper;
      }
      if (!hit) return null;
      if (hit === el) return null;
      if (typeof el.contains === 'function' && el.contains(hit)) return null;
      if (sharedInteractiveAncestor(el, hit)) return null;
      return hit;
    }

    function findRefForEl(el) {
      var hit;
      st.refs.forEach(function(v, k) {
        if (!hit && v === el) hit = k;
      });
      return hit;
    }

    function detectAuthGate() {
      var pw = document.querySelector('input[type="password"]');
      if (pw && isVisible(pw)) return '检测到密码输入框，请由用户手动输入登录凭证';
      var otp = document.querySelector('input[autocomplete="one-time-code"],input[name*="otp" i],input[name*="2fa" i],input[id*="captcha" i],input[name*="captcha" i]');
      if (otp && isVisible(otp)) return '检测到验证码或二次验证输入框，请由用户手动完成';
      var iframes = document.querySelectorAll('iframe[src]');
      for (var i = 0; i < iframes.length; i++) {
        var src = (iframes[i].getAttribute('src') || '').toLowerCase();
        if ((src.indexOf('captcha') >= 0 || src.indexOf('turnstile') >= 0 || src.indexOf('recaptcha') >= 0 || src.indexOf('hcaptcha') >= 0 || src.indexOf('geetest') >= 0) && isVisible(iframes[i])) {
          return '检测到人机验证组件，请由用户手动完成';
        }
      }
      return null;
    }

    function isSensitive(el) {
      if (!el) return null;
      var tag = (el.tagName || '').toLowerCase();
      if (tag === 'input') {
        var tp = (el.getAttribute('type') || '').toLowerCase();
        var hint = ((el.getAttribute('name') || '') + ' ' + (el.getAttribute('autocomplete') || '') + ' ' + (el.getAttribute('id') || '') + ' ' + (el.getAttribute('placeholder') || '')).toLowerCase();
        if (tp === 'password') return '检测到密码框，禁止自动填写，请由用户手动登录';
        if (/(one-time-code|captcha|otp|2fa|totp|passcode)/.test(hint)) return '检测到验证码或二次验证字段，请由用户手动完成';
      }
      var lbl = elemLabel(el).toLowerCase();
      if (lbl.indexOf('verify you are human') >= 0 || lbl.indexOf('i am not a robot') >= 0) {
        return '检测到人机校验控件，请由用户手动完成';
      }
      return null;
    }

    function resolveRef(raw) {
      var t = String(raw || '').trim();
      if (/^@e?\\d+$/i.test(t)) {
        var num = t.replace(/^@e?/i, '');
        var el = st.refs.get('@e' + num) || st.refs.get('@' + num);
        return el && el.isConnected ? el : null;
      }
      if (/^ref=\\d+$/i.test(t)) {
        var n2 = t.slice(4);
        var el2 = st.refs.get('@e' + n2) || st.refs.get('@' + n2);
        return el2 && el2.isConnected ? el2 : null;
      }
      return undefined;
    }

    function resolveSelectorDetail(raw, strictAmbiguity) {
      if (!raw) return { el: document.activeElement || null };
      var t = String(raw).trim();
      var refHit = resolveRef(t);
      if (refHit !== undefined) return { el: refHit };

      // Support trailing >> nth=N
      var nth = null;
      var nthMatch = /\\s*>>\\s*nth=(-?\\d+)\\s*$/i.exec(t);
      if (nthMatch) {
        nth = parseInt(nthMatch[1], 10);
        t = t.slice(0, nthMatch.index).trim();
      }
      var pickList = function(list) {
        var vis = list.filter(isVisible);
        var pool = vis.length ? vis : list;
        if (!pool.length) return { el: null };
        if (nth !== null) {
          var idx = nth < 0 ? pool.length + nth : nth;
          return { el: pool[idx] || null };
        }
        if (strictAmbiguity && pool.length > 1) {
          var candidates = pool.slice(0, 6).map(function(el, i) {
            var refKey = findRefForEl(el);
            var item = { role: elemRole(el), label: elemLabel(el), selectorHint: t + ' >> nth=' + i };
            if (refKey) item.ref = refKey;
            return item;
          });
          return {
            el: null,
            ambiguous: true,
            count: pool.length,
            candidates: candidates,
            error: '定位到 ' + pool.length + ' 个匹配元素，存在歧义，请改用 @eN ref 或 >> nth=N 明确指定',
          };
        }
        return { el: pool[0] };
      };

      if (t.startsWith('xpath=')) {
        var xp = t.slice(6);
        try {
          var snap = document.evaluate(xp, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null);
          var xs = [];
          for (var i = 0; i < snap.snapshotLength; i++) xs.push(snap.snapshotItem(i));
          return pickList(xs);
        } catch (_) { return { el: null }; }
      }

      if (t.startsWith('loc=href:')) {
        var wantHref = t.slice(9).trim();
        var links = collectAllElements(document, 'a[href]');
        return pickList(links.filter(function(a){ return (a.getAttribute('href') || '').indexOf(wantHref) >= 0 || (a.href || '').indexOf(wantHref) >= 0; }));
      }

      if (t.startsWith('loc=role:')) {
        var rm = /^loc=role:([a-z0-9_-]+)(?:\\[name(\\*?=)(['"])(.*?)\\3\\])?$/i.exec(t);
        if (rm) {
          var wantRole = rm[1].toLowerCase();
          var op = rm[2] || '';
          var wantName = (rm[4] || '').trim();
          var nodes = collectAllElements(document, 'a[href],button,input,textarea,select,[role],[tabindex],h1,h2,h3,h4');
          var matched = nodes.filter(function(n){
            if (elemRole(n).toLowerCase() !== wantRole) return false;
            if (!wantName) return true;
            var l = elemLabel(n);
            return op === '*=' ? l.toLowerCase().indexOf(wantName.toLowerCase()) >= 0 : l.toLowerCase() === wantName.toLowerCase();
          });
          return pickList(matched);
        }
      }

      if (t.startsWith('text=')) {
        var rawText = t.slice(5).trim();
        var exact = (rawText.startsWith('"') && rawText.endsWith('"')) || (rawText.startsWith("'") && rawText.endsWith("'"));
        var want = exact ? rawText.slice(1, -1) : rawText.toLowerCase();
        var cands = collectAllElements(document, 'a,button,[role="button"],[role="tab"],[role="link"],[role="menuitem"],[role="option"],label,li,span,div');
        var exactHits = [];
        var subHits = [];
        for (var k = 0; k < cands.length; k++) {
          var c = cands[k];
          if (!isVisible(c)) continue;
          var txt = elemLabel(c);
          if (!txt) continue;
          if (exact) {
            if (txt === want) exactHits.push(c);
          } else {
            var low = txt.toLowerCase();
            if (low === want) exactHits.push(c);
            else if (low.indexOf(want) >= 0) subHits.push(c);
          }
        }
        // Prefer innermost clickable match when nested divs also contain the text
        var choose = function(arr) {
          if (!arr.length) return { el: null };
          var interactive = arr.filter(function(el){
            var tg = el.tagName.toLowerCase();
            return tg === 'a' || tg === 'button' || el.getAttribute('role') === 'button' || el.getAttribute('role') === 'tab' || el.getAttribute('role') === 'link';
          });
          var src = interactive.length ? interactive : arr;
          // Drop wrapper ancestors that strictly contain another matching candidate
          var leaves = src.filter(function(el) {
            if (typeof el.contains !== 'function') return true;
            for (var m = 0; m < src.length; m++) {
              if (src[m] !== el && el.contains(src[m])) return false;
            }
            return true;
          });
          if (leaves.length) src = leaves;
          // Prefer deepest element (smallest bounding box)
          src.sort(function(a, b){
            var ra = a.getBoundingClientRect();
            var rb = b.getBoundingClientRect();
            return (ra.width * ra.height) - (rb.width * rb.height);
          });
          return pickList(src);
        };
        if (exactHits.length) return choose(exactHits);
        if (subHits.length) return choose(subHits);
        return { el: null };
      }

      var cssStr = t.startsWith('loc=css:') ? t.slice(8) : t.startsWith('css=') ? t.slice(4) : t;
      var hasTextMatch = /^(.*):has-text\\((['"])(.*?)\\2\\)$/.exec(cssStr);
      if (hasTextMatch) {
        var baseSel = hasTextMatch[1].trim() || '*';
        var htWant = hasTextMatch[3].toLowerCase();
        var baseNodes = collectAllElements(document, baseSel);
        return pickList(baseNodes.filter(function(n){ return elemLabel(n).toLowerCase().indexOf(htWant) >= 0; }));
      }
      var textIsMatch = /^(.*):text-is\\((['"])(.*?)\\2\\)$/.exec(cssStr);
      if (textIsMatch) {
        var baseSel2 = textIsMatch[1].trim() || '*';
        var tiWant = textIsMatch[3];
        var baseNodes2 = collectAllElements(document, baseSel2);
        return pickList(baseNodes2.filter(function(n){ return elemLabel(n) === tiWant; }));
      }

      var cssHits = collectAllElements(document, cssStr);
      return pickList(cssHits);
    }

    function resolveSelector(raw) {
      return resolveSelectorDetail(raw, false).el || null;
    }

    // Keep reading independent of the action index. Never use a whole container's innerText:
    // feeds mix post text, controls, private drafts and nested navigation in the same article.
    function readableBlocks(root, scope, budget) {
      var postSel = 'article,[role="article"],[data-testid="tweetText"]';
      var blockSel = 'h1,h2,h3,p,[role="paragraph"],blockquote,pre,td,li';
      var mainSel = 'main,[role="main"]';
      var ignored = 'nav,aside,menu,footer,script,style,noscript,template,form,textarea,input,select,button,[hidden],[inert],[aria-hidden="true"],[role="button"],[role="navigation"],[role="complementary"],[role="menu"],[role="toolbar"],[role="textbox"],[contenteditable]:not([contenteditable="false"])';
      var allSel = postSel + ',' + blockSel + ',' + mainSel;
      var nodes = collectAllElements(root, allSel);
      if (root && root.matches && root.matches(allSel)) nodes.unshift(root);
      var output = [], seen = new Set(), covered = new Set();
      // Bound work on virtualized feeds and deeply nested or pathological markup.
      var maxUnbroken = 480, visitsLeft = 12000, maxDepth = 48;
      var hidden = new WeakMap();
      function excluded(el) {
        if (hidden.has(el)) return hidden.get(el);
        var cs = getComputedStyle(el);
        var skip = el.matches(ignored) || cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0';
        hidden.set(el, skip);
        return skip;
      }
      function readable(el) {
        if (!el || !isVisible(el) || (scope === 'viewport' && !inViewport(el))) return false;
        var depth = 0;
        for (var cur = el; cur; cur = cur.parentElement) {
          if (++depth > maxDepth || covered.has(cur) || excluded(cur)) return false;
        }
        return true;
      }
      function textOf(el, limit, skip, unstructuredOnly) {
        if (!el || limit <= 0) return '';
        var result = '';
        function visit(node, depth) {
          if (node === skip || --visitsLeft < 0 || depth > maxDepth) return;
          if (node.nodeType === 3) {
            var part = (node.nodeValue || '').replace(/\\s+/g, ' ');
            if (!result || result.endsWith(' ')) part = part.trimStart();
            result += part.slice(0, limit - result.length);
            return;
          }
          if (node.nodeType !== 1 || excluded(node)) return;
          // A main landmark can mix plain divs with posts and paragraphs already processed.
          if (unstructuredOnly && depth && (node.matches(allSel) || (scope === 'viewport' && !inViewport(node)))) return;
          var separate = /^(?:P|DIV|BR|LI|BLOCKQUOTE|PRE|TD|H[1-6])$/.test(node.tagName);
          if (separate && result && !result.endsWith(' ')) result += ' ';
          var children = node.childNodes;
          for (var i = 0; children && i < children.length && result.length < limit && visitsLeft > 0; i++) {
            visit(children[i], depth + 1);
          }
          if (separate && result && !result.endsWith(' ')) result += ' ';
        }
        visit(el, 0);
        var text = result.trim().slice(0, limit).replace(/[\\uD800-\\uDBFF]$/, '');
        // Keep the independent limit for opaque, unbroken runs, not an entire multi-paragraph post.
        if (text.length <= maxUnbroken) return text;
        return text.replace(/[^\\s.!?。！？]+/g, function(run) {
          return run.length <= maxUnbroken ? run : run.slice(0, maxUnbroken).replace(/[\\uD800-\\uDBFF]$/, '');
        });
      }
      // Posts get first choice, prose comes next. Use main only as a fallback for unstructured pages.
      for (var pass = 0; pass < 3 && budget > 2 && visitsLeft > 0; pass++) {
        for (var i = 0; i < nodes.length && budget > 2 && visitsLeft > 0; i++) {
          var el = nodes[i];
          var kind = el.matches(postSel) ? 0 : el.matches(mainSel) ? 2 : 1;
          if (kind !== pass || !readable(el)) continue;
          var bodies = kind === 0 && el.querySelectorAll('[data-testid="tweetText"]');
          var body = bodies && bodies.length === 1 ? bodies[0] : el;
          if (body !== el && !readable(body)) continue;
          var by = kind === 0 && el.querySelector('[data-testid="User-Name"],[rel="author"],[itemprop="author"]');
          var author = by && readable(by) ? textOf(by, 80) : '';
          // The snapshot already reserves room for controls. Let long posts use the remaining prose budget.
          var prefix = '- ' + (author ? author + ' · ' : '');
          var text = textOf(body, budget - prefix.length - 1, by, kind === 2);
          if (!text) continue;
          covered.add(el);
          var line = prefix + text;
          if (seen.has(line)) continue;
          seen.add(line);
          output.push(line);
          budget -= line.length + 1;
        }
      }
      return output;
    }

    function snapshot(opts) {
      opts = opts || {};
      var rawScope = opts.scope || 'viewport';
      var scope = rawScope === 'only_within_viewport' ? 'viewport' : rawScope;
      var detail = opts.detail === 'locator' ? 'locator' : 'compact';
      var maxChars = Math.max(1, Math.min(${MAX_SNAPSHOT_CHARS}, Math.floor(Number(opts.maxChars)) || ${DEFAULT_SNAPSHOT_CHARS}));
      var rootEl = document;
      if (scope === 'subtree' && opts.root) {
        rootEl = resolveSelector(opts.root);
      }
      st.refs.clear();
      st.next = 1;
      var interactiveSel = 'a[href],button,input:not([type="hidden"]),textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="switch"],[role="menuitem"],[role="option"],[role="textbox"],[contenteditable="true"],canvas,h1,h2,h3,h4,h5,h6';
      var semanticSel = '[role="dialog"],dialog,main,article,p,img[alt]';
      var nodes = collectAllElements(rootEl, interactiveSel);
      var headerLimit = Math.max(1, Math.floor(maxChars / 6));
      var headerLines = [('Title: ' + (document.title || '(untitled)')).slice(0, headerLimit), ('URL: ' + location.href).slice(0, headerLimit)];
      var gate = detectAuthGate();
      if (gate) headerLines.push('Notice: [HANDOFF_RECOMMENDED] ' + gate);
      var headerUsed = headerLines.join('\\n').length;
      var heading = '[Readable Content]';
      var belowFold = 0;
      var omittedCount = 0;
      var maxItems = scope === 'full_page' ? 400 : 220;
      var seen = new Set();
      var lastContainer = '';
      var interactiveLines = [];
      var interactiveUsed = 0;
      var deferredInteractive = [];
      var emitNode = function(el, isSemantic, budgetCap, deferOverflow) {
        if (!el || seen.has(el)) return;
        if (!isVisible(el)) { seen.add(el); return; }
        if (scope === 'viewport' && !inViewport(el)) {
          seen.add(el);
          belowFold++;
          return;
        }
        if (st.next > maxItems) {
          seen.add(el);
          omittedCount++;
          return;
        }
        var tag = (el.tagName || '').toLowerCase();
        var role = elemRole(el);
        var lbl = isSemantic
          ? (tag === 'img'
              ? String((el.getAttribute && el.getAttribute('alt')) || '').replace(/\\s+/g, ' ').trim().slice(0, 120)
              : elemLabel(el, tag === 'p' ? 160 : 120))
          : elemLabel(el);
        if (isSemantic) {
          if (!lbl && role !== 'dialog' && tag !== 'dialog') { seen.add(el); return; }
        } else if (!lbl && tag !== 'input' && tag !== 'textarea' && tag !== 'select' && tag !== 'canvas') {
          if (tag === 'button' || role === 'button' || role === 'menuitem' || role === 'tab') {
            lbl = '未命名按钮';
          } else {
            seen.add(el);
            return;
          }
        }
        var containerHdr = containerHeaderFor(el);
        var key = '@e' + st.next;
        var r = getTopRect(el);
        var extra = '';
        var safeHref = tag === 'a' ? compactSafeHref(el.getAttribute && el.getAttribute('href')) : '';
        if (safeHref) extra += ' href=' + safeHref;
        if (tag === 'canvas') {
          extra += ' ' + Math.round(r.width) + 'x' + Math.round(r.height);
        }
        if (tag === 'input' && (el.type || '').toLowerCase() === 'password') extra += ' [password]';
        else if (typeof el.value === 'string' && el.value && tag !== 'button') extra += ' value=' + JSON.stringify(el.value.slice(0, 48));
        if (el.disabled) extra += ' [disabled]';
        if (el.getAttribute && (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current'))) extra += ' [active]';
        if (detail === 'locator') {
          var locStr = buildCompactLocator(el, role, lbl, safeHref);
          if (locStr) extra += ' ' + locStr;
        }
        var line = key + ' [' + role + '] ' + JSON.stringify(lbl) + extra + ' [' + Math.round(r.left + r.width / 2) + ',' + Math.round(r.top + r.height / 2) + ']';
        var includeHeader = containerHdr && containerHdr !== lastContainer;
        var leadingSep = interactiveLines.length > 0 ? 1 : 0;
        var cost = leadingSep + line.length + (includeHeader ? containerHdr.length + 1 : 0);
        if (interactiveUsed + cost > budgetCap) {
          if (deferOverflow) {
            deferredInteractive.push(el);
          } else {
            seen.add(el);
            omittedCount++;
          }
          return;
        }
        seen.add(el);
        interactiveUsed += cost;
        if (includeHeader) interactiveLines.push(containerHdr);
        lastContainer = containerHdr;
        st.refs.set(key, el);
        st.next++;
        interactiveLines.push(line);
      };
      var blocks = [];
      var availAfterHeader = Math.max(0, maxChars - headerUsed - 1);
      if (opts.extractText === false) {
        for (var i = 0; i < nodes.length; i++) {
          emitNode(nodes[i], false, availAfterHeader, false);
        }
        var legacySemNodes = collectAllElements(rootEl, semanticSel);
        for (var j = 0; j < legacySemNodes.length; j++) {
          emitNode(legacySemNodes[j], true, availAfterHeader, false);
        }
      } else {
        // Reserve at least 55% of tight budgets (<= 6000 chars) for interactive @eN elements BEFORE [Readable Content]
        // so clickable targets are never silently starved or truncated by long article prose.
        var interactiveFloor = maxChars <= ${TIGHT_SNAPSHOT_BUDGET_CHARS}
          ? Math.min(availAfterHeader, Math.floor(maxChars * ${TIGHT_INTERACTIVE_BUDGET_RATIO}))
          : Math.min(availAfterHeader, Math.floor(availAfterHeader * ${ROOMY_INTERACTIVE_BUDGET_RATIO}));
        for (var i1 = 0; i1 < nodes.length; i1++) {
          emitNode(nodes[i1], false, interactiveFloor, true);
        }
        var afterPass1Used = headerUsed + (interactiveLines.length ? 1 + interactiveUsed : 0);
        var readableRoom = Math.max(0, maxChars - afterPass1Used - 1 - heading.length - 2);
        blocks = readableRoom > 2 ? readableBlocks(rootEl, scope, readableRoom) : [];
        if (blocks.length) {
          semanticSel = '[role="dialog"],dialog,img[alt]';
        }
        var readableUsed = blocks.length ? (1 + heading.length + 1 + blocks.join('\\n').length + 1) : 0;
        var expandedInteractiveCap = Math.max(interactiveUsed, maxChars - headerUsed - 1 - readableUsed);
        for (var i2 = 0; i2 < deferredInteractive.length; i2++) {
          emitNode(deferredInteractive[i2], false, expandedInteractiveCap, false);
        }
        var semNodes = collectAllElements(rootEl, semanticSel);
        for (var j2 = 0; j2 < semNodes.length; j2++) {
          emitNode(semNodes[j2], true, expandedInteractiveCap, false);
        }
      }
      var lines = headerLines.concat(interactiveLines);
      if (blocks.length) {
        lines.push(heading, ...blocks);
      }
      var used = lines.join('\\n').length;
      var noticeSepAdded = false;
      function notice(line) {
        var extraSep = blocks.length && !noticeSepAdded ? 1 : 0;
        if (used + extraSep + line.length + 1 <= maxChars) {
          if (extraSep) { lines.push(''); used += 1; noticeSepAdded = true; }
          lines.push(line);
          used += line.length + 1;
        }
      }
      if (omittedCount > 0) notice('[omitted: ' + omittedCount + ' additional nodes — narrow with scope="subtree" + root or describe("@eN")]');
      if (belowFold > 0) notice('[more content below the viewport: ' + belowFold + ' nodes — scroll or use scope="full_page"]');
      var text = lines.join('\\n');
      if (text.length > maxChars) { text = text.slice(0, maxChars); lines = text.split('\\n'); }
      return {
        url: location.href,
        title: document.title || '',
        authGate: gate,
        text: text,
        lines: lines,
        omittedCount: omittedCount,
        belowFold: belowFold,
        viewportW: window.innerWidth || 1280,
        viewportH: window.innerHeight || 820,
      };
    }

    function describeTarget(target) {
      var res = resolveSelectorDetail(target, false);
      var el = res && res.el;
      if (!el) {
        return { found: false, ambiguous: Boolean(res && res.ambiguous), count: res && res.count || 0, error: (res && res.error) || '未找到目标元素' };
      }
      var tag = (el.tagName || '').toLowerCase();
      var role = elemRole(el);
      var lbl = elemLabel(el, 160) || ((tag === 'button' || role === 'button') ? '未命名按钮' : '');
      var r = getTopRect(el);
      var safeHref = tag === 'a' ? compactSafeHref(el.getAttribute && el.getAttribute('href')) : '';
      var locStr = buildCompactLocator(el, role, lbl, safeHref);
      var containerHdr = containerHeaderFor(el);
      var refKey = '';
      st.refs.forEach(function(v, k) { if (!refKey && v === el) refKey = k; });
      return {
        found: true,
        ref: refKey || undefined,
        tag: tag,
        role: role,
        name: lbl,
        href: safeHref || undefined,
        loc: locStr || undefined,
        container: containerHdr || undefined,
        disabled: Boolean(el.disabled),
        active: Boolean(el.getAttribute && (el.getAttribute('aria-selected') === 'true' || el.getAttribute('aria-current'))),
        rect: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        url: location.href,
      };
    }

    function locateForAction(target, checkSensitive, checkHitTest) {
      var res = resolveSelectorDetail(target, true);
      if (res.ambiguous) {
        return {
          found: false,
          ambiguous: true,
          count: res.count,
          candidates: res.candidates,
          error: res.error,
          url: location.href,
          title: document.title || '',
        };
      }
      var el = res.el;
      if (!el) return { found: false, error: '未找到目标元素：' + String(target || '') + '（请先运行 snapshot 刷新 @e ref）', url: location.href, title: document.title || '' };
      if (checkSensitive) {
        var gate = isSensitive(el);
        if (gate) return { found: true, handoff: gate, url: location.href, title: document.title || '' };
      }
      if (el.scrollIntoView) el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' });
      var r = getTopRect(el);
      var cx = Math.round(r.left + r.width / 2);
      var cy = Math.round(r.top + r.height / 2);
      if (checkHitTest) {
        var blocker = hitTestElement(el, cx, cy);
        if (blocker) {
          var blockerDesc = describeElement(blocker);
          return {
            found: true,
            intercepted: true,
            interceptedBy: blockerDesc,
            x: cx,
            y: cy,
            box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
            viewportW: window.innerWidth || 1280,
            viewportH: window.innerHeight || 820,
            label: elemLabel(el),
            tag: (el.tagName || '').toLowerCase(),
            error: '目标元素被 ' + blockerDesc + ' 遮挡，无法点击 [INTERCEPTED_BY_ELEMENT]',
            url: location.href,
            title: document.title || '',
          };
        }
      }
      return {
        found: true,
        x: cx,
        y: cy,
        box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        viewportW: window.innerWidth || 1280,
        viewportH: window.innerHeight || 820,
        label: elemLabel(el),
        tag: (el.tagName || '').toLowerCase(),
        url: location.href,
        title: document.title || '',
      };
    }

    function ensureInputCleared(target) {
      try {
        var el = target ? resolveSelector(target) : null;
        if (!el) el = document.activeElement || null;
        if (!el) return { needsClear: false };
        var tag = (el.tagName || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea') {
          var cur = typeof el.value === 'string' ? el.value : '';
          if (!cur.length) return { needsClear: false };
          if (typeof el.focus === 'function') el.focus();
          var selectedFull = false;
          try {
            if (typeof el.select === 'function') el.select();
            if (typeof el.setSelectionRange === 'function') el.setSelectionRange(0, cur.length);
            selectedFull = el.selectionStart === 0 && el.selectionEnd === cur.length;
          } catch (_) {}
          if (selectedFull) return { needsClear: true, kind: 'input' };
          try {
            var proto = tag === 'textarea'
              ? (typeof HTMLTextAreaElement !== 'undefined' && HTMLTextAreaElement.prototype)
              : (typeof HTMLInputElement !== 'undefined' && HTMLInputElement.prototype);
            var desc = proto && Object.getOwnPropertyDescriptor(proto, 'value');
            if (desc && typeof desc.set === 'function') desc.set.call(el, '');
            else el.value = '';
            if (typeof el.dispatchEvent === 'function' && typeof Event === 'function') {
              el.dispatchEvent(new Event('input', { bubbles: true }));
            }
          } catch (_) {}
          return { needsClear: false, clearedViaDom: true };
        }
        var ce = Boolean(el.isContentEditable) || (el.getAttribute && (el.getAttribute('contenteditable') === 'true' || el.getAttribute('contenteditable') === ''));
        if (ce) {
          var txt = String(el.textContent || '').replace(/\\u200b/g, '');
          if (!txt.length) return { needsClear: false };
          if (typeof el.focus === 'function') el.focus();
          var doc = el.ownerDocument || document;
          var win = (doc && doc.defaultView) || window;
          var sel = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
          if (sel && typeof sel.selectAllChildren === 'function') {
            sel.selectAllChildren(el);
            return { needsClear: true, kind: 'contenteditable' };
          }
          el.textContent = '';
          if (typeof el.dispatchEvent === 'function' && typeof Event === 'function') {
            el.dispatchEvent(new Event('input', { bubbles: true }));
          }
          return { needsClear: false, clearedViaDom: true };
        }
        return { needsClear: false };
      } catch (_) {
        return { needsClear: false };
      }
    }

    function selectGeo(el) {
      if (el && el.scrollIntoView) {
        try { el.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch (_) {}
      }
      var r = el && el.getBoundingClientRect ? el.getBoundingClientRect() : null;
      if (!r) return {};
      return {
        x: Math.round(r.left + r.width / 2),
        y: Math.round(r.top + r.height / 2),
        box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
        viewportW: window.innerWidth || 1280,
        viewportH: window.innerHeight || 820,
        label: elemLabel(el),
      };
    }

    function selectOptions(el, specs) {
      var opts = el.options || [];
      if (specs.length > 1 && !el.multiple) {
        return { ok: false, error: '这个下拉框不支持多选，只能传一个选项' };
      }
      var picks = [];
      for (var s = 0; s < specs.length; s++) {
        var sp = specs[s];
        var hit = -1;
        for (var i = 0; i < opts.length && hit < 0; i++) {
          var o = opts[i];
          var label = (o.label || o.text || '').trim();
          if (typeof sp === 'string') {
            if (o.value === sp || label === sp) hit = i;
          } else if (sp && typeof sp === 'object') {
            if (typeof sp.index === 'number' && sp.index === i) hit = i;
            else if (typeof sp.value === 'string' && o.value === sp.value) hit = i;
            else if (typeof sp.label === 'string' && label === sp.label.trim()) hit = i;
          }
        }
        if (hit < 0) return { ok: false, error: '未找到匹配选项：' + JSON.stringify(sp) };
        picks.push(hit);
      }
      var geo = selectGeo(el);
      for (var j = 0; j < opts.length; j++) opts[j].selected = picks.indexOf(j) >= 0;
      if (!picks.length && !el.multiple) el.selectedIndex = -1;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      var values = [];
      for (var k = 0; k < opts.length; k++) if (opts[k].selected) values.push(opts[k].value);
      return Object.assign({ ok: true, value: el.multiple ? JSON.stringify(values) : (values[0] || ''), values: values, url: location.href, title: document.title || '' }, geo);
    }

    function selectOption(target, val, specs) {
      var res = resolveSelectorDetail(target, true);
      if (res.ambiguous) {
        return {
          ok: false,
          ambiguous: true,
          count: res.count,
          candidates: res.candidates,
          error: res.error,
          url: location.href,
          title: document.title || '',
        };
      }
      var el = res.el;
      if (!el || (el.tagName || '').toLowerCase() !== 'select') {
        return { ok: false, error: '未找到下拉选择框：' + String(target || '') };
      }
      if (Array.isArray(specs)) return selectOptions(el, specs);
      var want = String(val ?? '');
      var opts = el.options || [];
      var matched = false;
      for (var i = 0; i < opts.length; i++) {
        if (opts[i].value === want || opts[i].text.trim() === want) {
          el.value = opts[i].value;
          matched = true;
          break;
        }
      }
      if (!matched && /^\\d+$/.test(want)) {
        var idx = parseInt(want, 10);
        if (opts[idx]) { el.selectedIndex = idx; matched = true; }
      }
      if (!matched) return { ok: false, error: '未找到匹配选项：' + want };
      var geo = selectGeo(el);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return Object.assign({ ok: true, value: el.value, url: location.href, title: document.title || '' }, geo);
    }

    // Page writes serialize wheels. Keep the original scroll chain while the list recycles rows.
    function beginScroll(x, y) {
      var chain = [];
      var el = document.elementFromPoint && document.elementFromPoint(x, y);
      var start = { chain: chain, x: window.scrollX || 0, y: window.scrollY || 0, hit: el, clientX: x, clientY: y };
      while (el) {
        if (el !== document.scrollingElement && (el.scrollHeight > el.clientHeight || el.scrollWidth > el.clientWidth)) {
          chain.push({ el: el, y: el.scrollTop, x: el.scrollLeft });
        }
        el = el.parentElement || (el.getRootNode && el.getRootNode().host);
      }
      if (st.scroll && st.scroll.detach) st.scroll.detach();
      if (chain.length && window.addEventListener) {
        var observed = function() { start.received = true; };
        window.addEventListener('wheel', observed, { passive: true, capture: true, once: true });
        start.detach = function() { window.removeEventListener('wheel', observed, true); };
      }
      st.scroll = start;
      return start.y;
    }

    function scrollMotion(start) {
      for (var item of start.chain) {
        if (!item.el.isConnected) continue;
        var y = item.el.scrollTop;
        if (y !== item.y || item.el.scrollLeft !== item.x) {
          return { beforeY: item.y, afterY: y, moved: true };
        }
      }
      var after = window.scrollY || 0;
      return { beforeY: start.y, afterY: after, moved: after !== start.y || (window.scrollX || 0) !== start.x };
    }

    function recoverNestedScroll(start, dx, dy) {
      // A surface resize can swallow an acknowledged wheel. Only recover an unchanged,
      // still-hit native scroller. An observed wheel (including preventDefault) belongs
      // to the page. Absolute offsets avoid compounding a partially delivered delta.
      if (start.received || !start.detach || document.elementFromPoint(start.clientX, start.clientY) !== start.hit ||
          /^(IFRAME|OBJECT|EMBED)$/.test(start.hit.tagName)) return;
      for (var item of start.chain) {
        if (!item.el.isConnected || !item.el.contains(start.hit)) continue;
        var css = window.getComputedStyle(item.el);
        var x = dx && item.el.scrollWidth > item.el.clientWidth && /^(auto|scroll|overlay)$/.test(css.overflowX);
        var y = dy && item.el.scrollHeight > item.el.clientHeight && /^(auto|scroll|overlay)$/.test(css.overflowY);
        if (!x && !y) continue;
        item.el.scrollTo({ left: item.x + (x ? dx : 0), top: item.y + (y ? dy : 0), behavior: 'instant' });
        return item.el.scrollTop !== item.y || item.el.scrollLeft !== item.x;
      }
    }

    function finishScroll(dx, dy) {
      var start = st.scroll;
      st.scroll = null;
      if (!start) return null;
      if (!window.requestAnimationFrame || (!dx && !dy)) {
        if (start.detach) start.detach();
        return scrollMotion(start);
      }
      // Input ACK may precede the wheel event. Let the compositor apply the wheel and
      // the page update its rows before reading the original chain. Never replay input.
      return new Promise(function(resolve) {
        function finish() {
          if (start.detach) start.detach();
          window.clearTimeout(timer);
          window.cancelAnimationFrame(frame);
          resolve(scrollMotion(start));
        }
        var timer = window.setTimeout(finish, ${SCROLL_FRAME_BUDGET_MS});
        var frame = window.requestAnimationFrame(function() {
          frame = window.requestAnimationFrame(function() {
            if (!scrollMotion(start).moved && recoverNestedScroll(start, dx, dy)) {
              frame = window.requestAnimationFrame(finish);
            } else finish();
          });
        });
      });
    }

    window.__hpCdpHelper = {
      __v: 6,
      __rev: 10,
      beginScroll: beginScroll,
      finishScroll: finishScroll,
      readable: true,
      snapshot: snapshot,
      describeTarget: describeTarget,
      locateForAction: locateForAction,
      ensureInputCleared: ensureInputCleared,
      selectOption: selectOption,
      detectAuthGate: detectAuthGate,
      resolveSelector: resolveSelector,
    };
    return window.__hpCdpHelper;
  })()`;
}

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

const MAX_PREVIEW_DATA_CHARS = 120_000;

export class AiBrowserEngine {
  private static readonly poolOptions = { preferHeadlessShell: true, persistentProfile: true, backingScale: 2 } as const;
  readonly pool: CdpBrowserPool;
  private spaces = new Map<string, ManagedSpace>();
  private activeSpaceId: string | null = null;
  private nextSpaceSeq = 1;
  private hooks: AiBrowserEngineHooks;
  private logFn: AiBrowserLogFn | null = null;
  private logBuffer: LogBuffer | null = null;
  private popupWaiters = new Map<
    string,
    Array<{
      resolve: (popup: { label: string; targetId: string; url: string }) => void;
      reject: (err: Error) => void;
    }>
  >();
  private recentPopupsBySpace = new Map<string, Array<{ label: string; targetId: string; url: string }>>();
  private pageWriteLocks = new Map<string, Promise<void>>();
  private creatingByKey = new Map<string, Promise<ManagedSpace>>();
  private attachingPopupTargets = new Set<string>();
  private unsubPopup: () => void;
  private unsubDestroyed: () => void;
  private readonly profileRoot: string;
  private readonly createIsolatedProfilePool?: (safeProfileId: string, profileDir: string) => CdpBrowserPool;
  private readonly supportsIsolatedWorkProfiles: boolean;
  private workProfilePools = new Map<string, { pool: CdpBrowserPool; unsubPopup: () => void; unsubDestroyed: () => void }>();
  private profileReadyBarriers = new Map<string, Promise<BrowserSpaceAuthState>>();
  private prewarmedClaimBySpace = new Map<string, CdpSession>();
  private activeSpaceOps = new Map<string, number>();
  private allocQueueTail: Promise<void> = Promise.resolve();
  private readonly maxActiveSpaces: number;
  private readonly maxActiveAiSpaces: number;
  private readonly maxPagesPerSpace: number;
  private readonly maxTotalPages: number;
  private readonly idleBackgroundPageReapMs: number;
  private readonly aiIdleHibernateMs: number;
  private readonly ephemeralIdleReapMs: number;
  private readonly finishedAgentIdleReapMs: number;
  private readonly now: () => number;
  private reaperTimer: ReturnType<typeof setInterval> | null = null;

  constructor(opts?: {
    pool?: CdpBrowserPool; profileRoot?: string;
    createIsolatedProfilePool?: (safeProfileId: string, profileDir: string) => CdpBrowserPool;
    hooks?: AiBrowserEngineHooks; onLog?: AiBrowserLogFn; logBuffer?: LogBuffer;
    maxActiveSpaces?: number; maxActiveAiSpaces?: number; maxPagesPerSpace?: number; maxTotalPages?: number;
    idleBackgroundPageReapMs?: number; aiIdleHibernateMs?: number; ephemeralIdleReapMs?: number; finishedAgentIdleReapMs?: number;
    reaperIntervalMs?: number; now?: () => number;
  }) {
    this.hooks = opts?.hooks ?? {}; this.logFn = opts?.onLog ?? null; this.logBuffer = opts?.logBuffer ?? null;
    this.profileRoot = opts?.profileRoot ?? join(stateDir(), "ai-browser");
    this.createIsolatedProfilePool = opts?.createIsolatedProfilePool;
    this.maxActiveSpaces = Math.max(1, Math.floor(opts?.maxActiveSpaces ?? MAX_ACTIVE_BROWSER_SPACES));
    this.maxActiveAiSpaces = Math.max(1, Math.floor(opts?.maxActiveAiSpaces ?? MAX_CONCURRENT_ACTIVE_AI_SPACES));
    this.maxPagesPerSpace = Math.max(1, Math.floor(opts?.maxPagesPerSpace ?? MAX_PAGES_PER_BROWSER_SPACE));
    this.maxTotalPages = Math.max(this.maxPagesPerSpace, Math.floor(opts?.maxTotalPages ?? MAX_TOTAL_BROWSER_PAGES));
    this.idleBackgroundPageReapMs = Math.max(0, opts?.idleBackgroundPageReapMs ?? IDLE_BACKGROUND_PAGE_REAP_MS);
    this.aiIdleHibernateMs = Math.max(0, opts?.aiIdleHibernateMs ?? AI_SPACE_IDLE_HIBERNATE_MS);
    this.ephemeralIdleReapMs = Math.max(0, opts?.ephemeralIdleReapMs ?? EPHEMERAL_IDLE_REAP_MS);
    this.finishedAgentIdleReapMs = Math.max(0, opts?.finishedAgentIdleReapMs ?? FINISHED_AGENT_IDLE_REAP_MS);
    this.now = opts?.now ?? (() => Date.now());
    // Allow dedicated OS-isolated persistent work profiles only when a real per-profile pool factory exists
    // (production default or explicit injected factory); single-pool mocks without a factory fail closed.
    this.supportsIsolatedWorkProfiles = !opts?.pool || Boolean(opts?.createIsolatedProfilePool);
    this.pool = opts?.pool ?? new CdpBrowserPool(this.profileRoot, AiBrowserEngine.poolOptions);
    this.unsubPopup = this.pool.onPopupCreated((info) => {
      void this.handlePopupTarget(info).catch(() => {});
    });
    this.unsubDestroyed = this.pool.onTargetDestroyed((targetId) => {
      this.handleTargetDestroyed(targetId);
    });
    const reaperIntervalMs = opts?.reaperIntervalMs ?? BROWSER_IDLE_REAPER_INTERVAL_MS;
    if (reaperIntervalMs > 0) {
      this.reaperTimer = setInterval(() => {
        try {
          this.reapIdleSpaces();
        } catch {
          // best-effort background reaper
        }
      }, reaperIntervalMs);
      this.reaperTimer.unref?.();
    }
  }

  private getOrCreateWorkProfilePool(safeProfileId: string): CdpBrowserPool {
    const existing = this.workProfilePools.get(safeProfileId);
    if (existing) return existing.pool;
    const profileSubdir = join("profiles", safeProfileId);
    const profileDir = join(this.profileRoot, profileSubdir);
    mkdirSync(profileDir, { recursive: true, mode: 0o700 });
    const pool = this.createIsolatedProfilePool
      ? this.createIsolatedProfilePool(safeProfileId, profileDir)
      : new CdpBrowserPool(this.profileRoot, { ...AiBrowserEngine.poolOptions, profileSubdir });
    const unsubPopup = pool.onPopupCreated((info) => {
      void this.handlePopupTarget(info).catch(() => {});
    });
    const unsubDestroyed = pool.onTargetDestroyed((targetId) => {
      this.handleTargetDestroyed(targetId);
    });
    this.workProfilePools.set(safeProfileId, { pool, unsubPopup, unsubDestroyed });
    return pool;
  }

  /**
   * Host-side single-flight readiness barrier for authenticated spaces:
   * - Never downgrades `auth: "required"` onto an anonymous/ephemeral space (`denied`).
   * - Returns `"needs_human"` when the space is currently waiting on private human auth handoff.
   * - Coalesces concurrent profile initialization so CLI/remote/desktop callers never race on profile startup.
   */
  private async ensureProfileReady(
    sp: ManagedSpace,
    authMode: "optional" | "required" = "optional",
  ): Promise<BrowserSpaceAuthState> {
    if (sp.browserContextId) {
      sp.authState = authMode === "required" ? "denied" : "anonymous";
      return sp.authState;
    }
    if (sp.authBlackout || sp.ownership === "agentHandoff") {
      sp.authState = "needs_human";
      return sp.authState;
    }
    const barrierKey = sp.profileId;
    const inflight = this.profileReadyBarriers.get(barrierKey);
    if (inflight) {
      const state = await inflight;
      sp.authState = state;
      return state;
    }
    sp.authState = "opening";
    const task = (async (): Promise<BrowserSpaceAuthState> => {
      try {
        if (typeof sp.pool.resolveBinaryInfo === "function") {
          await sp.pool.resolveBinaryInfo().catch(() => null);
        }
        return "ready";
      } catch {
        return "denied";
      }
    })().finally(() => {
      if (this.profileReadyBarriers.get(barrierKey) === task) {
        this.profileReadyBarriers.delete(barrierKey);
      }
    });
    this.profileReadyBarriers.set(barrierKey, task);
    const nextState = await task;
    sp.authState = nextState;
    return nextState;
  }

  private setSpaceAuthBlackout(sp: ManagedSpace, enabled: boolean): void {
    if (enabled) {
      sp.previewGeneration = (sp.previewGeneration ?? 0) + 1;
      sp.lastPreviewDataUrl = undefined;
      sp.lastPreviewAt = undefined;
    }
    sp.authBlackout = enabled;
    for (const pg of sp.pages) {
      const sess = sp.pool.get(pg.portalKey);
      if (sess && typeof sess.setAuthBlackout === "function") {
        sess.setAuthBlackout(enabled);
      }
    }
  }

  private recordTimelineEntry(
    sp: ManagedSpace,
    entry: Omit<BrowserTimelineEntry, "actionId">,
  ): BrowserTimelineEntry {
    const full: BrowserTimelineEntry = {
      actionId: `act-${++sp.nextActionSeq}`,
      ...entry,
    };
    sp.timeline.push(full);
    if (sp.timeline.length > MAX_TIMELINE_ENTRIES) {
      sp.timeline.splice(0, sp.timeline.length - MAX_TIMELINE_ENTRIES);
    }
    return full;
  }

  setHooks(hooks: AiBrowserEngineHooks): void {
    this.hooks = hooks;
  }

  setLogger(fn: AiBrowserLogFn | null, logBuffer?: LogBuffer | null): void {
    this.logFn = fn;
    if (logBuffer !== undefined) this.logBuffer = logBuffer;
  }

  hasOpenSpaces(): boolean {
    return this.spaces.size > 0;
  }

  hasLogger(): boolean {
    return Boolean(this.logFn || this.logBuffer || this.hooks.onLog);
  }

  private emitLog(level: LogLevel, kind: string, msg: string, data?: Record<string, unknown>): void {
    if (!this.hooks.onLog && !this.logFn && !this.logBuffer) return;
    const safeMsg = clipChars(redactLine(msg.replace(/\s+/g, " ").trim()), 400);
    let safeData: Record<string, unknown> | undefined;
    if (data) {
      const out: Record<string, unknown> = {};
      let count = 0;
      for (const [k, v] of Object.entries(data)) {
        if (v === undefined) continue;
        if (/(token|secret|password|authorization|cookie|apikey|api_key)/i.test(k)) {
          out[k] = "[REDACTED]";
        } else if (typeof v === "string") {
          out[k] = clipChars(redactLine(v), 240);
        } else {
          out[k] = v;
        }
        count += 1;
      }
      if (count > 0) safeData = out;
    }
    this.hooks.onLog?.(level, kind, safeMsg, safeData);
    this.logFn?.(level, kind, safeMsg, safeData);
    this.logBuffer?.push(level, kind, safeMsg, safeData);
  }

  private emitSpaceLifecycleLog(
    event: "created" | "finished" | "destroyed",
    sp: ManagedSpace,
    extra?: Record<string, unknown>,
  ): void {
    const reason = typeof extra?.reason === "string" && extra.reason ? ` (${extra.reason})` : "";
    this.emitLog("info", "browser.space.lifecycle", `space ${event} ${sp.id}${reason}`, {
      event,
      spaceId: sp.id,
      kind: sp.kind,
      ownership: sp.ownership,
      ...(sp.agentKey ? { agentKey: sp.agentKey } : {}),
      ...extra,
    });
  }

  private emitSpaceFinishLogs(
    sp: ManagedSpace,
    actor: "user" | "agent",
    keptPages: number,
    prevOwnership?: BrowserSpaceOwnership,
  ): void {
    this.emitSpaceLifecycleLog("finished", sp, { actor, keptPages });
    if (keptPages > 0 && prevOwnership && prevOwnership !== "user") {
      this.emitOwnershipTransitionLog("finished", sp, prevOwnership, "user", { actor });
    }
  }

  private finishSpaceAndTeardown(
    sp: ManagedSpace,
    actor: "user" | "agent",
    label: string,
    disposition: BrowserFinishDisposition | undefined,
    savedState: RpcResult<"browser.act">["savedState"] | undefined,
  ): RpcResult<"browser.act"> {
    if (actor === "user") this.closeSpacePages(sp, sp.pages);
    this.emitSpaceFinishLogs(sp, actor, 0);
    const reason =
      actor === "user"
        ? disposition === "save_and_close"
          ? "user_save_and_close"
          : "user_finish"
        : disposition === "save_and_close"
          ? "agent_save_and_close"
          : "agent_finish";
    this.teardownSpace(sp, reason);
    const note =
      actor === "user"
        ? savedState
          ? "已保存会话状态并关闭浏览器空间"
          : "已关闭浏览器空间"
        : savedState
          ? "已保存会话状态并关闭销毁本次 AI 浏览任务空间"
          : "已关闭并销毁本次 AI 浏览任务空间";
    return {
      ok: true,
      spaceId: sp.id,
      page: label,
      ownership: "user",
      revision: sp.revision,
      spaceDestroyed: true,
      ...(savedState ? { savedState } : {}),
      note,
    };
  }

  private emitOwnershipTransitionLog(
    event: "handoff" | "takeover" | "resume" | "finished",
    sp: ManagedSpace,
    from: BrowserSpaceOwnership,
    to: BrowserSpaceOwnership,
    extra?: Record<string, unknown>,
  ): void {
    this.emitLog("info", "browser.ownership.transition", `${event} ${sp.id} (${from} -> ${to})`, {
      event,
      spaceId: sp.id,
      from,
      to,
      ...(sp.agentKey ? { agentKey: sp.agentKey } : {}),
      ...extra,
    });
  }

  private clearSpaceCursors(sp: ManagedSpace): void {
    sp.cursor = undefined;
    for (const pg of sp.pages) {
      const pgSess = sp.pool.get(pg.portalKey);
      if (pgSess && typeof pgSess.setCursorOverlay === "function") {
        pgSess.setCursorOverlay(null);
      }
    }
  }

  private hasAnySessionCursor(sp: ManagedSpace): boolean {
    if (sp.cursor) return true;
    for (const pg of sp.pages) {
      const pgSess = sp.pool.get(pg.portalKey);
      if (pgSess && typeof pgSess.getCursorOverlay === "function" && pgSess.getCursorOverlay()) {
        return true;
      }
    }
    return false;
  }

  /**
   * Preserves the live virtual cursor position (or defaults to viewport center when first opened)
   * and refreshes its timestamp & label across `open`/`navigate`/`reload`/`back`/`forward`/non-pointer
   * ops while `sp.ownership === "agentWorking"`. Clears cursors immediately if ownership is no longer
   * `agentWorking`.
   */
  private refreshWorkingCursor(
    sp: ManagedSpace,
    curSess: CdpSession | undefined,
    opts: { op: string; label: string },
  ): void {
    if (sp.ownership !== "agentWorking") {
      this.clearSpaceCursors(sp);
      return;
    }
    const viewportW =
      (curSess && Number.isFinite(curSess.viewportW) && curSess.viewportW > 0 ? curSess.viewportW : undefined) ??
      (sp.cursor && Number.isFinite(sp.cursor.viewportW) && sp.cursor.viewportW > 0 ? sp.cursor.viewportW : undefined) ??
      sp.lastViewport?.width ??
      1280;
    const viewportH =
      (curSess && Number.isFinite(curSess.viewportH) && curSess.viewportH > 0 ? curSess.viewportH : undefined) ??
      (sp.cursor && Number.isFinite(sp.cursor.viewportH) && sp.cursor.viewportH > 0 ? sp.cursor.viewportH : undefined) ??
      sp.lastViewport?.height ??
      820;
    const prev = sp.cursor;
    const hasPrev = Boolean(prev && Number.isFinite(prev.x) && Number.isFinite(prev.y));
    const prevVw = prev && Number.isFinite(prev.viewportW) && prev.viewportW > 0 ? prev.viewportW : viewportW;
    const prevVh = prev && Number.isFinite(prev.viewportH) && prev.viewportH > 0 ? prev.viewportH : viewportH;
    const x = hasPrev
      ? Math.max(0, Math.min(viewportW, Math.round((prev!.x / prevVw) * viewportW)))
      : Math.round(viewportW / 2);
    const y = hasPrev
      ? Math.max(0, Math.min(viewportH, Math.round((prev!.y / prevVh) * viewportH)))
      : Math.round(viewportH / 2);
    const overlay: BrowserCursorOverlay = {
      x,
      y,
      viewportW,
      viewportH,
      label: opts.label,
      op: opts.op,
      at: Date.now(),
    };
    sp.cursor = overlay;
    if (curSess && typeof curSess.setCursorOverlay === "function") {
      curSess.setCursorOverlay(overlay);
    }
  }

  private recordCursorOverlay(
    sp: ManagedSpace,
    curSess: CdpSession,
    opts: {
      x: number;
      y: number;
      fromX?: number;
      fromY?: number;
      viewportW?: number;
      viewportH?: number;
      box?: { x: number; y: number; width: number; height: number };
      label: string;
      op: string;
    },
  ): BrowserCursorOverlay {
    const overlay: BrowserCursorOverlay = {
      x: Math.round(opts.x),
      y: Math.round(opts.y),
      ...(opts.fromX !== undefined && Number.isFinite(opts.fromX) ? { fromX: Math.round(opts.fromX) } : {}),
      ...(opts.fromY !== undefined && Number.isFinite(opts.fromY) ? { fromY: Math.round(opts.fromY) } : {}),
      viewportW: opts.viewportW ?? curSess.viewportW ?? 1280,
      viewportH: opts.viewportH ?? curSess.viewportH ?? 820,
      ...(opts.box ? { box: opts.box } : {}),
      label: opts.label,
      op: opts.op,
      at: Date.now(),
    };
    sp.cursor = overlay;
    sp.statusText = opts.label;
    if (typeof curSess.setCursorOverlay === "function") {
      curSess.setCursorOverlay(overlay);
    }
    this.emitSpaceChanged(sp);
    return overlay;
  }

  private async locateActiveElementGeo(
    sess: CdpSession,
  ): Promise<{
    x: number;
    y: number;
    box?: { x: number; y: number; width: number; height: number };
    viewportW?: number;
    viewportH?: number;
  } | null> {
    if (typeof sess.evalJson !== "function") return null;
    try {
      const res = await sess.evalJson<{
        found?: boolean;
        x?: number;
        y?: number;
        box?: { x: number; y: number; width: number; height: number };
        viewportW?: number;
        viewportH?: number;
      } | null>(
        `(function(){
          var el = document.activeElement;
          if (!el || el === document.body || el === document.documentElement || !el.getBoundingClientRect) return null;
          var r = el.getBoundingClientRect();
          if (!(r.width >= 2 && r.height >= 2)) return null;
          return {
            found: true,
            x: Math.round(r.left + r.width / 2),
            y: Math.round(r.top + r.height / 2),
            box: { x: Math.round(r.left), y: Math.round(r.top), width: Math.round(r.width), height: Math.round(r.height) },
            viewportW: window.innerWidth || 1280,
            viewportH: window.innerHeight || 820,
          };
        })()`,
      );
      if (res?.found && typeof res.x === "number" && typeof res.y === "number") {
        return {
          x: res.x,
          y: res.y,
          ...(res.box ? { box: res.box } : {}),
          ...(typeof res.viewportW === "number" ? { viewportW: res.viewportW } : {}),
          ...(typeof res.viewportH === "number" ? { viewportH: res.viewportH } : {}),
        };
      }
    } catch {
      // best effort only
    }
    return null;
  }

  private async withPageWriteLock<T>(spaceId: string, pageLabel: string, fn: () => Promise<T>): Promise<T> {
    const key = `${spaceId}:${pageLabel}`;
    const prev = this.pageWriteLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.then(
      () => current,
      () => current,
    );
    this.pageWriteLocks.set(key, tail);
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
      if (this.pageWriteLocks.get(key) === tail) {
        this.pageWriteLocks.delete(key);
      }
    }
  }

  private async withSpaceLocks<T>(spaceId: string, pageLabels: string[], fn: () => Promise<T>): Promise<T> {
    const prefix = `${spaceId}:`;
    const activeLabels: string[] = ["__tabs__", ...pageLabels];
    for (const k of this.pageWriteLocks.keys()) {
      if (k.startsWith(prefix)) activeLabels.push(k.slice(prefix.length));
    }
    const sorted = [...new Set(activeLabels)].sort();
    const acquire = (idx: number): Promise<T> => {
      if (idx >= sorted.length) return fn();
      return this.withPageWriteLock(spaceId, sorted[idx]!, () => acquire(idx + 1));
    };
    return acquire(0);
  }

  private async getOrCreateSpaceByKey(
    flightKey: string,
    findExisting: () => ManagedSpace | undefined,
    createNew: () => Promise<ManagedSpace>,
  ): Promise<{ sp: ManagedSpace; isNewSpace: boolean }> {
    const existing = findExisting();
    if (existing) return { sp: existing, isNewSpace: false };
    const inflight = this.creatingByKey.get(flightKey);
    if (inflight) {
      const sp = await inflight;
      return { sp, isNewSpace: false };
    }
    const pending = createNew().finally(() => {
      if (this.creatingByKey.get(flightKey) === pending) {
        this.creatingByKey.delete(flightKey);
      }
    });
    this.creatingByKey.set(flightKey, pending);
    const sp = await pending;
    return { sp, isNewSpace: true };
  }

  private observePageUrl(pg: ManagedPage, nextUrl?: string, nextTitle?: string): boolean {
    let changed = false;
    if (nextUrl && nextUrl !== pg.url) {
      pg.url = nextUrl;
      pg.origin = extractOrigin(nextUrl);
      pg.documentGeneration += 1;
      this.raiseReferenceFloor(pg);
      pg.lastSnapshotLines = undefined;
      changed = true;
    } else if (nextUrl && !pg.origin) {
      pg.origin = extractOrigin(nextUrl);
    }
    if (nextTitle) pg.title = nextTitle;
    return changed;
  }

  private raiseReferenceFloor(pg: ManagedPage): void {
    pg.referenceFloorSeq = pg.snapshotSeq + 1;
    pg.snapshotId = undefined;
    pg.liveRefIds = undefined;
    pg.liveRefSignatures = undefined;
    pg.refSignaturesBySeq = undefined;
  }

  private bumpPageGeneration(pg: ManagedPage, nextUrl?: string, nextTitle?: string): void {
    pg.documentGeneration += 1;
    this.raiseReferenceFloor(pg);
    pg.lastSnapshotLines = undefined;
    if (nextUrl) { pg.url = nextUrl; pg.origin = extractOrigin(nextUrl); }
    if (nextTitle) pg.title = nextTitle;
  }

  // All viewers and navigation callbacks share the former per-status capture budget.
  private static readonly previewConcurrency = 6;
  private readonly previewJobs = new Map<CdpSession, Promise<void>>();

  private captureThumbnailAsync(sp: ManagedSpace, sess: CdpSession, forStatus = false): Promise<void> | undefined {
    if (sp.authBlackout || sess.closed) return;
    // Skip unsolicited background Page.captureScreenshot when no live watcher is attached:
    // on headless Chromium, overlapping screenshot captures stall subsequent navigate/click CDP calls.
    if (!forStatus && typeof sess.hasActiveWatchers === "function" && !sess.hasActiveWatchers()) return;
    const pending = this.previewJobs.get(sess);
    if (pending) return pending;
    if (this.previewJobs.size >= AiBrowserEngine.previewConcurrency) return;
    const generation = sp.previewGeneration;
    const isCurrent = () => {
      const active = sp.pages.find(page => page.label === sp.activePage) ?? sp.pages[0];
      return !sess.closed && !sp.authBlackout && sp.previewGeneration === generation &&
        this.spaces.get(sp.id) === sp && active && sp.pool.get(active.portalKey) === sess;
    };
    const capture = async () => {
      if (typeof sess.captureThumbnail === "function") {
        const thumb = await sess.captureThumbnail(560, 54, forStatus ? 1_800 : 3_000).catch(() => null);
        if (!isCurrent()) return;
        if (thumb && thumb.length <= MAX_PREVIEW_DATA_CHARS + 64) {
          sp.lastPreviewDataUrl = thumb;
          sp.lastPreviewAt = Date.now();
          return;
        }
      }
      if (!forStatus && typeof sess.captureOnce === "function" && isCurrent()) {
        const frame = await sess.captureOnce(false).catch(() => null);
        if (isCurrent() && frame?.data && frame.data.length <= MAX_PREVIEW_DATA_CHARS) {
          sp.lastPreviewDataUrl = `data:${frame.mime || "image/jpeg"};base64,${frame.data}`;
          sp.lastPreviewAt = Date.now();
        }
      }
    };
    const job = capture().catch(() => {}).finally(() => { this.previewJobs.delete(sess); });
    this.previewJobs.set(sess, job);
    return job;
  }

  private hasActiveSpaceLock(spaceId: string): boolean {
    if ((this.activeSpaceOps.get(spaceId) ?? 0) > 0) return true;
    const prefix = `${spaceId}:`;
    for (const k of this.pageWriteLocks.keys()) {
      if (k.startsWith(prefix)) return true;
    }
    return false;
  }

  private enterSpaceOp(spaceId: string): void {
    this.activeSpaceOps.set(spaceId, (this.activeSpaceOps.get(spaceId) ?? 0) + 1);
  }

  private leaveSpaceOp(spaceId: string): void {
    const next = (this.activeSpaceOps.get(spaceId) ?? 1) - 1;
    if (next <= 0) this.activeSpaceOps.delete(spaceId);
    else this.activeSpaceOps.set(spaceId, next);
  }

  /** Never auto-reap pinned, human-owned, human-handoff, auth-blackout, actively watched, or locked spaces. */
  private isSpaceProtectedFromReap(sp: ManagedSpace): boolean {
    if (sp.pinned || sp.ownership === "user" || sp.ownership === "agentHandoff" || sp.authBlackout) return true;
    if (this.hasActiveSpaceLock(sp.id)) return true;
    return this.hasActiveStreamWatchers(sp);
  }

  private hibernateSpace(sp: ManagedSpace, reason: string): void {
    if (sp.hibernated) return;
    this.clearSpaceCursors(sp);
    this.closeSpacePages(sp, [...sp.pages]);
    sp.lastPreviewDataUrl = undefined; sp.lastPreviewAt = undefined;
    sp.hibernated = true; sp.hibernatedAt = this.now(); sp.statusText = "已休眠（已释放内存）";
    sp.revision += 1; sp.updatedAt = sp.hibernatedAt;
    this.emitLog("info", "browser.space.lifecycle", `space hibernated ${sp.id} (${reason})`, { spaceId: sp.id, reason });
    this.emitSpaceChanged(sp);
  }

  private hasActiveStreamWatchers(sp: ManagedSpace): boolean {
    for (const pg of sp.pages) {
      const sess = sp.pool.get(pg.portalKey);
      if (sess && typeof sess.hasActiveWatchers === "function" && sess.hasActiveWatchers()) {
        return true;
      }
    }
    return false;
  }

  private async withAllocationLock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.allocQueueTail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.allocQueueTail = prev.then(
      () => gate,
      () => gate,
    );
    await prev.catch(() => {});
    try {
      return await fn();
    } finally {
      release();
    }
  }

  /** Wait for at least one disposable (non-user, non-handoff, unwatched) in-flight AI space lock to release before quota eviction. */
  private async waitForAnyDisposableSpaceLockToSettle(): Promise<boolean> {
    const lockPromises: Promise<void>[] = [];
    for (const sp of this.spaces.values()) {
      if (sp.ownership === "user" || sp.ownership === "agentHandoff" || sp.authBlackout) continue;
      if (this.hasActiveStreamWatchers(sp)) continue;
      const prefix = `${sp.id}:`;
      for (const [k, p] of this.pageWriteLocks.entries()) {
        if (k.startsWith(prefix)) {
          lockPromises.push(p.catch(() => {}));
        }
      }
    }
    if (lockPromises.length === 0) return false;
    await Promise.race(lockPromises);
    return true;
  }

  /** Deterministic browser-space page & orphan-pool governance (`N-01`). */
  governPages(opts?: { keepSpaceId?: string; keepPageLabel?: string; nowMs?: number }): number {
    return runBrowserSpaceGovernance<ManagedPage, ManagedSpace>({
      spaces: this.spaces, workProfilePools: this.workProfilePools,
      policy: { maxPagesPerSpace: this.maxPagesPerSpace, maxTotalPages: this.maxTotalPages, idleBackgroundPageReapMs: this.idleBackgroundPageReapMs },
      cb: {
        isPageClosedOrMissing: (sp, pg) => { const s = sp.pool.get(pg.portalKey); return !s || Boolean(s.closed); },
        isPageWatched: (sp, pg) => { const s = sp.pool.get(pg.portalKey); return Boolean(s && typeof s.hasActiveWatchers === "function" && s.hasActiveWatchers()); },
        hasPageLock: (sid, lbl) => this.pageWriteLocks.has(`${sid}:${lbl}`),
      },
      closePages: (sp, pages) => this.closeSpacePages(sp, pages), emitSpaceChanged: (sp) => this.emitSpaceChanged(sp),
      nowMs: opts?.nowMs ?? this.now(), keepSpaceId: opts?.keepSpaceId, keepPageLabel: opts?.keepPageLabel,
    }).closedPages;
  }

  /** Reaps continuously idle AI spaces, auto-hibernates shorter-idle AI spaces, and governs pages/pools. */
  reapIdleSpaces(nowMs = this.now()): string[] {
    const { reapedIds } = runAiSpaceIdleGovernance({
      spaces: this.spaces.values(), nowMs,
      aiIdleHibernateMs: this.aiIdleHibernateMs, ephemeralIdleReapMs: this.ephemeralIdleReapMs, finishedAgentIdleReapMs: this.finishedAgentIdleReapMs,
      isProtected: (sp) => this.isSpaceProtectedFromReap(sp),
      hibernateSpace: (sp, reason) => this.hibernateSpace(sp, reason),
      closeAndTeardownSpace: (sp, reason) => { this.closeSpacePages(sp, sp.pages); this.teardownSpace(sp, reason); },
    });
    this.governPages({ nowMs });
    return reapedIds;
  }

  /** Enforces bounded active-space quota by evicting oldest disposable AI spaces (ephemeral first, LRU). */
  private evictDisposableSpacesForQuota(targetMax: number, excludeSpaceId?: string): string[] {
    const evicted: string[] = [];
    while (this.spaces.size > targetMax) {
      const victim = pickDisposableSpaceVictim(this.spaces.values(), (sp) => this.isSpaceProtectedFromReap(sp), excludeSpaceId);
      if (!victim) break;
      this.closeSpacePages(victim, victim.pages);
      this.teardownSpace(victim, "quota_lru_evict");
      evicted.push(victim.id);
    }
    return evicted;
  }

  listSpaceOverviews(nowMs = this.now()): BrowserSpaceOverviewEntry[] {
    return [...this.spaces.values()].map((sp) => {
      const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
      const activeSess = activePg ? sp.pool.get(activePg.portalKey) : undefined;
      const url = activeSess?.url || activePg?.url || "about:blank";
      const title = activeSess?.title || activePg?.title || url || sp.name;
      return {
        spaceId: sp.id, name: sp.name, domain: extractHostname(url), url, title,
        ownership: sp.ownership, owner: sp.owner,
        ...(sp.pinned ? { pinned: true } : {}),
        ...(sp.hibernated ? { hibernated: true, ...(sp.hibernatedAt ? { hibernatedAt: sp.hibernatedAt } : {}) } : {}),
        lastUsedAt: sp.lastUsedAt, profileMode: sp.browserContextId ? "ephemeral" : "persistent",
        profileId: sp.profileId, authState: sp.authState, pageCount: sp.pages.length,
        idleMs: Math.max(0, nowMs - sp.lastUsedAt), createdAt: sp.createdAt,
      };
    });
  }

  private async captureSavedStateReceipt(sp: ManagedSpace): Promise<BrowserSavedStateReceipt> {
    const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
    const activeSess = activePg ? sp.pool.get(activePg.portalKey) : undefined;
    const url = activeSess?.url || activePg?.url || "about:blank";
    const title = activeSess?.title || activePg?.title || url || sp.name;
    const cookiesPersisted = !sp.browserContextId;
    if (cookiesPersisted && activeSess && typeof activeSess.rawCdp === "function") {
      // Flush persistent profile cookies before target teardown (best-effort; never throws).
      await activeSess
        .rawCdp("Network.getCookies", url && url !== "about:blank" ? { urls: [url] } : {}, 3_000)
        .catch(() => null);
    }
    return {
      domain: extractHostname(url),
      url,
      title,
      profileId: sp.profileId,
      cookiesPersisted,
      savedAt: this.now(),
    };
  }

  private async allocateNewSpace(opts: {
    id?: string;
    name?: string;
    actor?: "agent" | "user";
    agentKey?: string;
    createKey?: string;
    profileMode?: "persistent" | "ephemeral";
    profileId?: string;
    auth?: "optional" | "required";
    background?: boolean;
  }): Promise<ManagedSpace> {
    return this.withAllocationLock(async () => {
      const targetBeforeAdd = Math.max(0, this.maxActiveSpaces - 1);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        this.reapIdleSpaces();
        this.evictDisposableSpacesForQuota(targetBeforeAdd);
        if (this.spaces.size <= targetBeforeAdd) break;
        const settled = await this.waitForAnyDisposableSpaceLockToSettle();
        if (!settled) break;
      }
      this.reapIdleSpaces();
      this.evictDisposableSpacesForQuota(targetBeforeAdd);
      if (this.spaces.size >= this.maxActiveSpaces) {
        throw makeEngineError(
          "SPACE_QUOTA_EXCEEDED",
          `活跃浏览器空间已达上限（${this.maxActiveSpaces}），且全部处于用户接管/登录交接/直播观看或执行保护中，请先关闭无用空间后重试`,
        );
      }
      const isUser = opts.actor === "user";
      const isEphemeral = opts.profileMode === "ephemeral";
      const rawProfileId = opts.profileId?.trim() || "";
      if (isEphemeral && opts.auth === "required") {
        throw makeEngineError(
          "AUTH_PROFILE_REQUIRED",
          "auth=required 需要持久工作 Profile，已拒绝在匿名临时隔离空间中继续导航 [AUTH_PROFILE_REQUIRED]",
        );
      }

      let targetPool: CdpBrowserPool = this.pool;
      let resolvedWorkProfileId: string | null = null;
      if (!isEphemeral && rawProfileId && rawProfileId !== "default") {
        if (!this.supportsIsolatedWorkProfiles) {
          throw new Error(
            "当前仅支持 default 持久 Profile 或 profileMode=ephemeral 临时隔离，暂不支持未隔离的自定义持久 Profile",
          );
        }
        const safeId = sanitizeWorkProfileId(rawProfileId);
        if (!safeId) {
          throw makeEngineError(
            "INVALID_PROFILE_ID",
            `无效的工作 Profile 标识 "${rawProfileId}"（仅允许小写字母、数字、点、横线与下划线）`,
          );
        }
        resolvedWorkProfileId = safeId;
        targetPool = this.getOrCreateWorkProfilePool(safeId);
      }

      const id = opts.id?.trim() || `ai-${this.nextSpaceSeq++}`;
      let browserContextId: string | undefined;
      let claimedStandby: CdpSession | null = null;
      if (isEphemeral) {
        // Fast path: claim a strictly unused pre-warmed anonymous BrowserContext+Target pair (never recycles dirty pages).
        const warm =
          typeof targetPool.claimEphemeralStandby === "function"
            ? targetPool.claimEphemeralStandby(`ai-${id}-p1`)
            : null;
        if (warm) {
          browserContextId = warm.browserContextId;
          claimedStandby = warm.session;
        } else {
          if (typeof targetPool.createBrowserContext !== "function") {
            throw new Error("无法创建独立的临时隔离上下文（BrowserContext），已拒绝降级到持久 Profile");
          }
          try {
            browserContextId = await targetPool.createBrowserContext();
          } catch {
            throw new Error("无法创建独立的临时隔离上下文（BrowserContext），已拒绝降级到持久 Profile");
          }
          if (!browserContextId) {
            throw new Error("无法创建独立的临时隔离上下文（BrowserContext），已拒绝降级到持久 Profile");
          }
        }
      }
      const profileId = isEphemeral
        ? `ephemeral:${id}`
        : resolvedWorkProfileId
          ? resolvedWorkProfileId
          : "default";
      const profileLabel = isEphemeral
        ? "临时隔离"
        : resolvedWorkProfileId
          ? `独立工作 Profile · ${resolvedWorkProfileId}`
          : "Pocket 持久";
      const now = this.now();
      const sp: ManagedSpace = {
        id,
        name:
          opts.name?.trim() ||
          (isUser ? `浏览空间 · ${id.replace(/^ai-/, "")}` : `AI 浏览 · ${id.replace(/^ai-/, "")}`),
        kind: isUser ? "user" : "ai",
        ownership: isUser ? "user" : "agentWorking",
        owner: isUser ? "user" : "ai",
        pinned: false,
        hibernated: false,
        lastUsedAt: now,
        activePage: "p1",
        ...(browserContextId ? { browserContextId } : {}),
        ...(opts.agentKey ? { agentKey: opts.agentKey, ownerAgentId: opts.agentKey } : {}),
        ...(opts.createKey ? { createKey: opts.createKey } : {}),
        profileId,
        profileLabel,
        pool: targetPool,
        authState: isEphemeral ? "anonymous" : "opening",
        authBlackout: false,
        timeline: [],
        nextActionSeq: 0,
        revision: 1,
        createdAt: now,
        updatedAt: now,
        pages: [],
        nextPageNum: 1,
      };
      if (claimedStandby) {
        this.prewarmedClaimBySpace.set(sp.id, claimedStandby);
      }
      if (!isEphemeral) {
        await this.ensureProfileReady(sp, opts.auth ?? "optional");
      }
      this.spaces.set(sp.id, sp);
      // Final synchronous bound check inside serialized allocation lock + concurrent active AI cap.
      this.evictDisposableSpacesForQuota(this.maxActiveSpaces, sp.id);
      if (!isUser) {
        enforceActiveAiSpaceConcurrencyCap({
          spaces: this.spaces.values(), maxActiveAiSpaces: this.maxActiveAiSpaces, excludeSpaceId: sp.id, requestingAgentKey: opts.agentKey,
          isProtected: (cand) => this.isSpaceProtectedFromReap(cand), hibernateSpace: (cand, reason) => this.hibernateSpace(cand, reason),
        });
      }
      if (!(opts.background && this.hasForegroundWorkingSpace(sp.id))) {
        this.activeSpaceId = sp.id;
      }
      this.emitSpaceLifecycleLog("created", sp, { profileId: sp.profileId, authState: sp.authState });
      return sp;
    });
  }

  private hasForegroundWorkingSpace(excludeId?: string): boolean {
    const cur = this.activeSpaceId ? this.spaces.get(this.activeSpaceId) : undefined;
    return Boolean(
      cur &&
        cur.id !== excludeId &&
        (cur.ownership === "agentWorking" || cur.ownership === "agentHandoff"),
    );
  }

  private checkExpectedRevision(
    sp: ManagedSpace,
    pageLabel: string,
    expectedRevision?: number,
    pg?: ManagedPage,
    sess?: CdpSession,
  ): RpcResult<"browser.act"> | null {
    if (expectedRevision !== undefined && expectedRevision !== sp.revision) {
      return {
        ok: false,
        code: "REVISION_CONFLICT",
        spaceId: sp.id,
        page: pg?.label ?? pageLabel,
        portalId: sp.portalId,
        url: sess?.url ?? pg?.url,
        title: sess?.title ?? pg?.title,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(pg ? { documentGeneration: pg.documentGeneration } : {}),
        note: `空间版本冲突（期望 revision=${expectedRevision}，当前 revision=${sp.revision}），请刷新状态后重试`,
      };
    }
    return null;
  }

  /** Bind at admission, before the first await. A missing key is not a request to release a lease. */
  private bindSpaceOwner(sp: ManagedSpace, key?: string): void {
    if (!key || sp.ownerAgentId) return;
    sp.ownerAgentId = key;
    sp.agentKey = key;
    sp.revision++;
    sp.updatedAt = Date.now();
    this.emitSpaceChanged(sp);
  }

  private checkLeaseConflict(
    sp: ManagedSpace,
    pageLabel: string,
    actor?: "agent" | "user",
    agentKey?: string,
    pg?: ManagedPage,
    sess?: CdpSession,
  ): RpcResult<"browser.act"> | null {
    if (actor === "user") return null;
    const reqAgent = agentKey?.trim() || undefined;
    if (
      sp.ownerAgentId &&
      (!reqAgent || reqAgent !== sp.ownerAgentId) &&
      (sp.ownership === "agentWorking" || sp.ownership === "agentHandoff")
    ) {
      return {
        ok: false,
        code: "SPACE_LEASE_CONFLICT",
        spaceId: sp.id,
        page: pg?.label ?? pageLabel,
        portalId: sp.portalId,
        url: sess?.url ?? pg?.url,
        title: sess?.title ?? pg?.title,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(pg ? { documentGeneration: pg.documentGeneration } : {}),
        note: `浏览器空间 ${sp.id} 正由其他 Agent（${sp.ownerAgentId}）占用，请携带对应 agentKey 或改用 explicitCreate / 独立 createKey 创建专用空间`,
      };
    }
    return null;
  }

  private async tryOwnerDelegatedResume(
    sp: ManagedSpace,
    label: string,
    reqAgentKey: string | undefined,
    sess?: CdpSession,
  ): Promise<{ resumed: true } | { resumed: false; err: RpcResult<"browser.act"> }> {
    const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
    const activeSess = sess ?? (activePg ? sp.pool.get(activePg.portalKey) : undefined);
    if (activeSess) {
      const liveGate = await activeSess
        .evalJson<string | null>(`(${buildPageHelperBootstrap()}).detectAuthGate()`)
        .catch(() => null);
      if (typeof liveGate === "string" && liveGate.trim()) {
        const reason = liveGate.trim();
        sp.ownership = "agentHandoff";
        sp.handoffOriginated = true;
        sp.handoffReason = reason;
        sp.authState = "needs_human";
        this.setSpaceAuthBlackout(sp, true);
        await this.flushPendingViewport(sp, activeSess);
        this.emitSpaceChanged(sp);
        return {
          resumed: false,
          err: {
            ok: false,
            code: "TAKEN_OVER",
            spaceId: sp.id,
            page: activePg?.label ?? label,
            portalId: sp.portalId,
            url: activeSess.url,
            title: activeSess.title,
            ownership: sp.ownership,
            authState: sp.authState,
            revision: sp.revision,
            ...(activePg ? { documentGeneration: activePg.documentGeneration } : {}),
            handoffReason: reason,
            note: `${reason}（检测到真实密码/验证码组件，仍需由用户手动完成）`,
          },
        };
      }
    }
    const prevOwnership = sp.ownership;
    sp.ownership = "agentWorking";
    sp.handoffOriginated = false;
    sp.handoffReason = undefined;
    if (sp.authBlackout) {
      this.setSpaceAuthBlackout(sp, false);
      sp.authState = sp.browserContextId ? "anonymous" : "ready";
    }
    this.bindSpaceOwner(sp, reqAgentKey);
    sp.statusText = "按主人指令继续操作";
    sp.revision += 1;
    sp.updatedAt = Date.now();
    this.recordTimelineEntry(sp, {
      op: "resume",
      page: sp.activePage,
      pageEpoch: activePg?.documentGeneration ?? 1,
      startedAt: Date.now(),
      durationMs: 0,
      ok: true,
      ownership: sp.ownership,
      networkCount: 0,
      networkFailedCount: 0,
      networkSample: [],
      consoleErrors: [],
    });
    this.emitOwnershipTransitionLog("resume", sp, prevOwnership, "agentWorking", {
      actor: "user",
      trigger: "owner_chat_resume",
    });
    this.emitSpaceChanged(sp);
    return { resumed: true };
  }

  private checkTakeoverFreeze(
    sp: ManagedSpace,
    pageLabel: string,
    actor?: "agent" | "user",
    pg?: ManagedPage,
    sess?: CdpSession,
  ): RpcResult<"browser.act"> | null {
    if (actor === "user") return null;
    if (sp.ownership !== "agentWorking") {
      return {
        ok: false,
        code: "TAKEN_OVER",
        spaceId: sp.id,
        page: pg?.label ?? pageLabel,
        portalId: sp.portalId,
        url: sess?.url ?? pg?.url,
        title: sess?.title ?? pg?.title,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(pg ? { documentGeneration: pg.documentGeneration } : {}),
        ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
        note:
          sp.ownership === "agentHandoff"
            ? "正在等待用户手动完成当前步骤，AI 已冻结写入操作，完成后请点击“已完成，交还 AI”"
            : "用户已接管该浏览空间，AI 已冻结自动操作",
      };
    }
    return null;
  }

  private checkFinishGuard(
    sp: ManagedSpace,
    label: string,
    isUserActor: boolean,
    actor?: "agent" | "user",
    reqAgentKey?: string,
  ): RpcResult<"browser.act"> | null {
    if (isUserActor) return null;
    const leaseErr = this.checkLeaseConflict(sp, label, actor, reqAgentKey);
    if (leaseErr) return leaseErr;
    if (sp.ownership !== "agentWorking") {
      return {
        ok: false,
        code: "TAKEN_OVER",
        spaceId: sp.id,
        page: label,
        portalId: sp.portalId,
        ownership: sp.ownership,
        revision: sp.revision,
        ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
        note: "用户正在操作该空间，AI 不能在接管或交接期间关闭页面",
      };
    }
    return null;
  }

  private closeSpacePages(sp: ManagedSpace, pages: ManagedPage[]): void {
    const prewarmed = this.prewarmedClaimBySpace.get(sp.id);
    if (prewarmed && pages === sp.pages) {
      this.prewarmedClaimBySpace.delete(sp.id);
      sp.pool.close(prewarmed.portalId);
    }
    for (const pg of pages) {
      const pgSess = sp.pool.get(pg.portalKey);
      if (pgSess && typeof pgSess.setCursorOverlay === "function") pgSess.setCursorOverlay(null);
      pg.unsubNet?.();
      sp.pool.close(pg.portalKey);
    }
    if (pages === sp.pages) {
      sp.pages = [];
    }
  }

  private rejectPopupWaiters(spaceId: string, reason: string): void {
    const waiters = this.popupWaiters.get(spaceId);
    this.popupWaiters.delete(spaceId);
    if (waiters?.length) {
      const err = makeEngineError("not_found", reason);
      for (const w of waiters) w.reject(err);
    }
  }

  private async flushPendingViewport(sp: ManagedSpace, sess?: CdpSession | null): Promise<boolean> {
    const pending = sp.pendingViewport;
    if (!pending) return false;
    sp.pendingViewport = undefined;
    sp.lastViewport = { ...pending };
    const targetSess = sess ?? this.getActiveSession(sp.id);
    if (!targetSess || targetSess.closed) return false;
    const synced = needsViewportFlush(pending, targetSess);
    const runResize = () =>
      typeof targetSess.setViewport === "function"
        ? targetSess.setViewport(pending.width, pending.height, pending.dpr ?? 1, { timeoutMs: HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS })
        : typeof targetSess.dispatchInput === "function"
          ? targetSess.dispatchInput({ type: "viewport", width: pending.width, height: pending.height, dpr: pending.dpr ?? 1 })
          : Promise.resolve();
    const outcome = await withBoundedViewportFlush(runResize, HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS + HUMAN_VIEWPORT_FLUSH_GRACE_MS);
    const applied = outcome.completed && !outcome.timedOut && !needsViewportFlush(pending, targetSess);
    if (synced && applied) {
      targetSess.markHumanInputViewportSynced?.();
      return true;
    }
    return false;
  }

  private async transitionToAuthGateHandoff(
    sp: ManagedSpace,
    sess: CdpSession | null | undefined,
    reason: string,
  ): Promise<void> {
    const prevOwnership = sp.ownership;
    sp.ownership = "agentHandoff";
    sp.handoffOriginated = true;
    sp.handoffReason = reason;
    sp.statusText = "需要你协助完成验证/登录";
    this.clearSpaceCursors(sp);
    if (typeof sess?.setCursorOverlay === "function") sess.setCursorOverlay(null);
    await this.flushPendingViewport(sp, sess);
    sp.revision += 1;
    sp.updatedAt = Date.now();
    this.emitOwnershipTransitionLog("handoff", sp, prevOwnership, "agentHandoff", { actor: "agent", trigger: "auth_gate", reason });
    this.emitSpaceChanged(sp);
  }

  private teardownSpace(sp: ManagedSpace, reason?: string): void {
    this.clearSpaceCursors(sp);
    this.setSpaceAuthBlackout(sp, false);
    const unusedClaim = this.prewarmedClaimBySpace.get(sp.id);
    if (unusedClaim) {
      this.prewarmedClaimBySpace.delete(sp.id);
      sp.pool.close(unusedClaim.portalId);
    }
    sp.lastPreviewDataUrl = undefined;
    sp.lastPreviewAt = undefined;
    sp.pendingViewport = undefined;
    sp.revision += 1;
    if (sp.browserContextId) {
      sp.pool.clearCookieDigestScope?.(sp.browserContextId);
      sp.pool.clearCookieDigestScope?.(`ephemeral:${sp.browserContextId}`);
      void sp.pool.disposeBrowserContext(sp.browserContextId);
    }
    this.spaces.delete(sp.id);
    this.recentPopupsBySpace.delete(sp.id);
    this.rejectPopupWaiters(sp.id, `浏览器空间 ${sp.id} 已关闭`);
    if (this.activeSpaceId === sp.id) this.activeSpaceId = this.spaces.keys().next().value ?? null;
    disposeOrphanWorkProfilePoolsFromMap(this.workProfilePools, this.spaces.values());
    this.emitSpaceLifecycleLog("destroyed", sp, reason ? { reason } : undefined);
    this.hooks.onSpaceClosed?.(sp.id);
  }

  private async checkStaleRef(
    sp: ManagedSpace,
    pg: ManagedPage,
    sess: CdpSession,
    params: RpcMethods["browser.act"]["params"],
  ): Promise<RpcResult<"browser.act"> | null> {
    if (sess.url && sess.url !== pg.url) this.observePageUrl(pg, sess.url, sess.title);
    const check = validateSnapshotReference(pg, params.snapshotId, params.target);
    let staleNote = check.stale ? check.reason : undefined;
    if (!staleNote && check.needsLiveDomVerify && check.normalizedRef && typeof sess.evalJson === "function") {
      const desc = await sess
        .evalJson<{ found?: boolean; role?: string; name?: string }>(`(${buildPageHelperBootstrap()}).describeTarget(${JSON.stringify(check.normalizedRef)})`, CDP_EVAL_AUXILIARY_TIMEOUT_MS)
        .catch(() => null);
      if (!liveTargetMatchesSignature(desc, check.expectedSignature)) staleNote = `引用 ${check.normalizedRef} 已脱离或偏离原目标元素，请先重新 snapshot 再操作`;
    }
    if (!staleNote) return null;
    return { ok: false, code: "STALE_REF", spaceId: sp.id, page: pg.label, portalId: sp.portalId, url: sess.url, title: sess.title, ownership: sp.ownership, revision: sp.revision, documentGeneration: pg.documentGeneration, note: staleNote };
  }

  private async applySpaceViewportToSession(
    sp: ManagedSpace,
    sess: CdpSession | null | undefined,
    openerSess?: CdpSession | null,
  ): Promise<void> {
    if (!sess || sess.closed) return;
    let vp = sp.lastViewport ?? sp.pendingViewport;
    if (!vp && openerSess && !openerSess.closed && openerSess.viewportW > 0 && openerSess.viewportH > 0) {
      vp = { width: openerSess.viewportW, height: openerSess.viewportH, dpr: openerSess.viewportDpr ?? 1 };
    }
    if (!vp || !Number.isFinite(vp.width) || !Number.isFinite(vp.height) || vp.width <= 0 || vp.height <= 0) {
      return;
    }
    if (sess.viewportW === vp.width && sess.viewportH === vp.height && sess.viewportDpr === (vp.dpr ?? 1)) return;
    if (typeof sess.setViewport === "function") {
      await sess.setViewport(vp.width, vp.height, vp.dpr ?? 1).catch(() => {});
    } else if (typeof sess.dispatchInput === "function") {
      await sess
        .dispatchInput({ type: "viewport", width: vp.width, height: vp.height, dpr: vp.dpr ?? 1 })
        .catch(() => {});
    }
  }

  private async handlePopupTarget(info: PopupTargetInfo): Promise<void> {
    let ownerSpace: ManagedSpace | undefined;
    for (const sp of this.spaces.values()) {
      if (info.openerId && sp.pages.some((p) => p.targetId === info.openerId)) {
        ownerSpace = sp;
        break;
      }
      if (info.browserContextId && sp.browserContextId === info.browserContextId) {
        ownerSpace = sp;
        break;
      }
    }
    if (!ownerSpace) return;
    if (ownerSpace.pages.some((p) => p.targetId === info.targetId)) return;
    if (this.attachingPopupTargets.has(info.targetId)) return;
    this.attachingPopupTargets.add(info.targetId);

    const openerPg =
      (info.openerId ? ownerSpace.pages.find((p) => p.targetId === info.openerId) : undefined) ??
      ownerSpace.pages.find((p) => p.label === ownerSpace!.activePage) ??
      ownerSpace.pages[0];
    const openerSess = openerPg ? ownerSpace.pool.get(openerPg.portalKey) ?? null : null;
    const popupInitialViewport =
      ownerSpace.lastViewport ??
      ownerSpace.pendingViewport ??
      (openerSess && openerSess.viewportW >= 320 && openerSess.viewportH >= 240
        ? { width: openerSess.viewportW, height: openerSess.viewportH, dpr: openerSess.viewportDpr ?? 1 }
        : undefined);

    const label = `p${ownerSpace.nextPageNum++}`;
    const portalKey = `ai-${ownerSpace.id}-${label}`;
    try {
      const attachOpts = popupInitialViewport ? { initialViewport: popupInitialViewport } : undefined;
      const sess =
        ownerSpace.pool === this.pool
          ? await this.pool.attachExistingTarget(
              portalKey,
              info.targetId,
              info.url,
              ownerSpace.browserContextId,
              attachOpts,
            )
          : await ownerSpace.pool.attachExistingTarget(
              portalKey,
              info.targetId,
              info.url,
              ownerSpace.browserContextId,
              attachOpts,
            );
      if (ownerSpace.pages.some((p) => p.targetId === info.targetId)) return;
      // Hold previous page's rendered frame during popup startup so clicking target="_blank" (e.g. Bilibili video)
      // never flashes 5-7 seconds of pure white while the new document loads.
      if (typeof sess.markTransitionStart === "function") {
        sess.markTransitionStart(Boolean(openerSess?.getLatestFrame?.()));
      }
      if (typeof ownerSpace.pool.activateTarget === "function") {
        await ownerSpace.pool.activateTarget(info.targetId);
      }
      if (typeof sess.bringToFront === "function") {
        await sess.bringToFront();
      }
      await this.applySpaceViewportToSession(ownerSpace, sess, openerSess);
      const pgUrl = sess.url || info.url || "about:blank";
      const pgNow = this.now();
      const pg: ManagedPage = {
        label, pageId: `${ownerSpace.id}:${label}:${info.targetId}`, portalKey, targetId: info.targetId,
        title: sess.title || info.title || info.url || "新标签页", url: pgUrl, origin: extractOrigin(pgUrl),
        openedBy: "popup", createdAt: pgNow, lastUsedAt: pgNow, snapshotSeq: 0, referenceFloorSeq: 0, documentGeneration: 1,
      };
      pg.unsubNet = sess.onNetworkChange(() => { ownerSpace!.updatedAt = this.now(); pg.lastUsedAt = ownerSpace!.updatedAt; this.emitSpaceChanged(ownerSpace!); });
      ownerSpace.pages.push(pg);
      ownerSpace.activePage = label;
      this.governPages({ keepSpaceId: ownerSpace.id, keepPageLabel: label, nowMs: pgNow });
      this.clearSpaceCursors(ownerSpace);
      ownerSpace.revision += 1;
      ownerSpace.updatedAt = Date.now();

      const popupMeta = { label, targetId: info.targetId, url: pg.url };
      const waiters = this.popupWaiters.get(ownerSpace.id);
      if (waiters?.length) {
        this.popupWaiters.delete(ownerSpace.id);
        for (const w of waiters) w.resolve(popupMeta);
      } else {
        const list = this.recentPopupsBySpace.get(ownerSpace.id) ?? [];
        list.push(popupMeta);
        this.recentPopupsBySpace.set(ownerSpace.id, list);
      }
      this.emitSpaceChanged(ownerSpace);
    } catch {
      // popup closed before attach
    } finally {
      this.attachingPopupTargets.delete(info.targetId);
    }
  }

  private handleTargetDestroyed(targetId: string): void {
    for (const sp of this.spaces.values()) {
      const idx = sp.pages.findIndex((p) => p.targetId === targetId);
      if (idx < 0) continue;
      const [removed] = sp.pages.splice(idx, 1);
      removed?.unsubNet?.();
      if (sp.pages.length === 0) {
        this.teardownSpace(sp, "target_destroyed");
        break;
      }
      if (sp.activePage === removed?.label) {
        sp.activePage = sp.pages[sp.pages.length - 1]?.label ?? "p1";
        this.clearSpaceCursors(sp);
        sp.lastPreviewDataUrl = undefined;
        sp.lastPreviewAt = undefined;
      }
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.emitSpaceChanged(sp);
      break;
    }
  }

  private summarizeSpace(sp: ManagedSpace, includePreviews = false): BrowserSpaceSummary {
    let totalNet = 0;
    const pages: BrowserSpacePageSummary[] = sp.pages.map((p) => {
      const sess = sp.pool.get(p.portalKey);
      if (sess?.url && sess.url !== p.url) {
        this.observePageUrl(p, sess.url, sess.title);
      }
      const netCount = sess?.getNetworkCount() ?? 0;
      totalNet += netCount;
      const url = sess?.url || p.url || "about:blank";
      const origin = p.origin ?? extractOrigin(url);
      return {
        label: p.label,
        pageId: p.pageId,
        title: sess?.title || p.title || url || "新标签页",
        url,
        ...(origin ? { origin } : {}),
        active: p.label === sp.activePage,
        targetId: p.targetId,
        portalId: sp.portalId,
        openedBy: p.openedBy,
        networkCount: netCount,
        canGoBack: sess?.canGoBack ?? false,
        canGoForward: sess?.canGoForward ?? false,
        ...(p.snapshotId ? { snapshotId: p.snapshotId } : {}),
        documentGeneration: p.documentGeneration,
      };
    });

    let previewDataUrl: string | undefined;
    if (includePreviews && !sp.authBlackout) {
      const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
      const activeSess = activePg ? sp.pool.get(activePg.portalKey) : undefined;
      const latestFrame = activeSess?.getLatestFrame?.() ?? null;
      if (latestFrame?.data && latestFrame.data.length <= MAX_PREVIEW_DATA_CHARS) {
        previewDataUrl = `data:${latestFrame.mime || "image/jpeg"};base64,${latestFrame.data}`;
        sp.lastPreviewDataUrl = previewDataUrl;
      } else if (sp.lastPreviewDataUrl && sp.lastPreviewDataUrl.length <= MAX_PREVIEW_DATA_CHARS + 64) {
        previewDataUrl = sp.lastPreviewDataUrl;
      }
    }

    return {
      id: sp.id,
      name: sp.name,
      kind: sp.kind,
      ownership: sp.ownership,
      owner: sp.owner,
      ...(sp.pinned ? { pinned: true } : {}),
      ...(sp.hibernated ? { hibernated: true, ...(sp.hibernatedAt ? { hibernatedAt: sp.hibernatedAt } : {}) } : {}),
      lastUsedAt: sp.lastUsedAt,
      ...(sp.statusText ? { statusText: sp.statusText } : {}),
      ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
      activePage: sp.activePage,
      ...(sp.portalId ? { portalId: sp.portalId } : {}),
      profileId: sp.profileId,
      profileLabel: sp.profileLabel,
      authState: sp.authState,
      ...(sp.authBlackout ? { authBlackout: true } : {}),
      ...(sp.ownerAgentId ? { ownerAgentId: sp.ownerAgentId } : {}),
      revision: sp.revision,
      ...(previewDataUrl ? { previewDataUrl } : {}),
      networkCount: totalNet,
      ...(sp.cursor ? { cursor: sp.cursor } : {}),
      ...(sp.headed ? { headed: true } : {}),
      createdAt: sp.createdAt,
      updatedAt: sp.updatedAt,
      pages,
    };
  }

  private emitSpaceChanged(sp: ManagedSpace): void {
    if (this.spaces.get(sp.id) !== sp) return;
    const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
    const sess = activePg ? sp.pool.get(activePg.portalKey) ?? null : null;
    this.hooks.onSpaceChanged?.(this.summarizeSpace(sp, false), sess, sp.ownerAgentId ?? sp.agentKey);
  }

  setSpacePortalId(spaceId: string, portalId: string): void {
    const sp = this.spaces.get(spaceId);
    if (sp) sp.portalId = portalId;
  }

  getActiveSession(spaceId: string, pageLabel?: string): CdpSession | null {
    const sp = this.spaces.get(spaceId);
    if (!sp) return null;
    const label = pageLabel?.trim() || sp.activePage;
    const pg = sp.pages.find((p) => p.label === label) ?? sp.pages[0];
    return pg ? sp.pool.get(pg.portalKey) ?? null : null;
  }

  async dispatchPortalInput(spaceId: string, input: PortalInputAction): Promise<{ url?: string; title?: string }> {
    const sess = this.getActiveSession(spaceId);
    if (!sess) throw new Error("浏览器页面未就绪");
    // Wheel input changes neither ownership nor page selection. CDP navigation
    // events independently report any URL or title changes caused by the page.
    if (input.type === "wheel") return sess.dispatchInput(input);
    const sp = this.spaces.get(spaceId);
    // Do not mutate page viewport while an AI agent is actively executing actions/snapshots;
    // record the latest stage viewport so takeover/handoff/auto-takeover flushes it immediately.
    if (input.type === "viewport" && sp?.ownership === "agentWorking") {
      if (Number.isFinite(input.width) && Number.isFinite(input.height) && input.width > 0 && input.height > 0) {
        sp.pendingViewport = {
          width: input.width,
          height: input.height,
          ...(typeof input.dpr === "number" && Number.isFinite(input.dpr) ? { dpr: input.dpr } : {}),
        };
      }
      return { url: sess.url, title: sess.title };
    }
    if (input.type === "viewport" && sp) {
      if (Number.isFinite(input.width) && Number.isFinite(input.height) && input.width > 0 && input.height > 0) {
        sp.lastViewport = {
          width: input.width,
          height: input.height,
          ...(typeof input.dpr === "number" && Number.isFinite(input.dpr) ? { dpr: input.dpr } : {}),
        };
      }
      sp.pendingViewport = undefined;
    }
    // High-frequency pointer/wheel/viewport events skip redundant space broadcasts; active clicks/keys
    // while the agent is working or waiting for handoff automatically transfer ownership to the user.
    let ownershipChanged = false;
    let transferredToUser = false;
    const isActiveHumanEdit =
      (input.type === "pointer" && (input.action === "down" || input.action === "click" || input.action === "dblclick")) ||
      input.type === "key" ||
      input.type === "text" ||
      input.type === "navigate";
    if (sp && isActiveHumanEdit && sp.ownership !== "user") {
      const prevOwnership = sp.ownership;
      sp.ownership = "user";
      // Preserve handoffOriginated when the user steps in to resolve an active agentHandoff;
      // clear it when the user actively takes over from agentWorking.
      sp.handoffOriginated = prevOwnership === "agentHandoff";
      sp.statusText = "你已接管";
      sp.handoffReason = undefined;
      sp.cursor = undefined;
      if (typeof sess.setCursorOverlay === "function") sess.setCursorOverlay(null);
      for (const pg of sp.pages) {
        const pgSess = sp.pool.get(pg.portalKey);
        if (pgSess && pgSess !== sess && typeof pgSess.setCursorOverlay === "function") {
          pgSess.setCursorOverlay(null);
        }
      }
      sp.revision += 1;
      ownershipChanged = true;
      transferredToUser = true;
      this.emitOwnershipTransitionLog("takeover", sp, prevOwnership, "user", { actor: "user", trigger: "portal_input" });
    } else if (sp && isActiveHumanEdit && (sp.cursor || this.hasAnySessionCursor(sp))) {
      sp.cursor = undefined;
      if (typeof sess.setCursorOverlay === "function") sess.setCursorOverlay(null);
      this.clearSpaceCursors(sp);
      ownershipChanged = true;
    }
    // Flush any deferred stage viewport strictly BEFORE dispatching human input so (nx, ny) maps 1:1.
    if (sp && (transferredToUser || sp.ownership !== "agentWorking") && sp.pendingViewport) {
      await this.flushPendingViewport(sp, sess);
    }
    const prevUrl = sess.url;
    const prevTitle = sess.title;
    let res: { url?: string; title?: string } | undefined;
    try {
      res = await sess.dispatchInput(input);
    } finally {
      if (sp) {
        const pg = sp.pages.find((p) => p.label === sp.activePage);
        const navChanged = Boolean((res?.url && res.url !== prevUrl) || (res?.title && res.title !== prevTitle));
        if (pg && navChanged) this.observePageUrl(pg, res?.url, res?.title);
        if (ownershipChanged || navChanged) {
          sp.updatedAt = Date.now();
          this.emitSpaceChanged(sp);
        }
      }
    }
    return res!;
  }

  private previewScanCursor = 0;

  async getStatus(opts?: { includePreviews?: boolean }): Promise<RpcResult<"browser.status">> {
    const includePreviews = opts?.includePreviews === true;
    const info = await this.pool.resolveBinaryInfo();
    if (includePreviews) {
      const now = Date.now();
      const refreshTasks: Array<Promise<void>> = [];
      const list = [...this.spaces.values()];
      const count = list.length;
      const start = count > 0 ? this.previewScanCursor % count : 0;
      for (let step = 0; step < count; step += 1) {
        const sp = list[(start + step) % count]!;
        if (sp.authBlackout) continue;
        const activePg = sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
        const activeSess = activePg ? sp.pool.get(activePg.portalKey) : undefined;
        if (!activeSess || activeSess.closed) continue;
        const latestFrame = activeSess.getLatestFrame?.() ?? null;
        const hasFreshSmallFrame = Boolean(
          latestFrame?.data &&
            latestFrame.data.length <= MAX_PREVIEW_DATA_CHARS &&
            now - latestFrame.at < 12_000,
        );
        const hasFreshThumb = Boolean(
          sp.lastPreviewDataUrl && sp.lastPreviewAt && now - sp.lastPreviewAt < 12_000,
        );
        if (hasFreshSmallFrame || hasFreshThumb) continue;
        if (typeof activeSess.captureThumbnail === "function") {
          const task = this.captureThumbnailAsync(sp, activeSess, true);
          if (task) refreshTasks.push(task);
        }
        if (refreshTasks.length >= AiBrowserEngine.previewConcurrency) {
          this.previewScanCursor = (start + step + 1) % Math.max(1, count);
          break;
        }
      }
      if (refreshTasks.length) {
        await Promise.all(refreshTasks);
      }
    }
    const spaces = [...this.spaces.values()].map((sp) => this.summarizeSpace(sp, includePreviews));
    return {
      enabled: true,
      backend: info.bin || spaces.length > 0 ? "cdp" : "none",
      spaces,
      ...(this.activeSpaceId ? { activeSpaceId: this.activeSpaceId } : {}),
      ...(info.bin ? { chromePath: info.bin } : {}),
      resident: true,
      platform: process.platform,
    };
  }

  private resolveSpace(spaceId?: string): ManagedSpace {
    const raw = spaceId?.trim();
    if (raw) {
      const hit = this.spaces.get(raw) ?? [...this.spaces.values()].find((s) => s.name === raw);
      if (hit) return hit;
      throw makeEngineError("not_found", `浏览器空间 ${raw} 不存在`);
    }

    if (this.activeSpaceId && this.spaces.has(this.activeSpaceId)) {
      return this.spaces.get(this.activeSpaceId)!;
    }
    const first = this.spaces.values().next().value;
    if (first) return first;

    throw makeEngineError("not_found", "当前没有活动的 AI 浏览器空间，请先调用 open 打开网页。");
  }

  private async ensurePage(
    sp: ManagedSpace,
    reqPage?: string,
    url = "about:blank",
    openedBy: "agent" | "user" | "popup" = "agent",
    opts?: { fastOpen?: boolean; viewport?: { width: number; height: number; dpr?: number } },
  ): Promise<{ page: ManagedPage; sess: CdpSession; created: boolean }> {
    const label = reqPage?.trim() || sp.activePage || "p1";
    const existing = sp.pages.find((p) => p.label === label);
    let wakeUrl = url;
    if (existing) {
      const sess = sp.pool.get(existing.portalKey);
      if (sess) {
        sp.activePage = existing.label;
        sp.hibernated = false; sp.hibernatedAt = undefined; sp.lastUsedAt = this.now();
        return { page: existing, sess, created: false };
      }
      if ((!wakeUrl || wakeUrl === "about:blank") && existing.url && existing.url !== "about:blank") wakeUrl = existing.url;
      existing.unsubNet?.();
      sp.pages = sp.pages.filter((p) => p.label !== label);
    }
    sp.hibernated = false; sp.hibernatedAt = undefined; sp.lastUsedAt = this.now();
    url = wakeUrl;

    const portalKey = `ai-${sp.id}-${label}`;
    const effectiveViewport = opts?.viewport ?? sp.lastViewport ?? sp.pendingViewport;
    let sess: CdpSession | undefined;
    let openedTargetId = "";
    let openedUrl = url;
    let openedTitle = url;

    const claimed = label === "p1" ? this.prewarmedClaimBySpace.get(sp.id) : undefined;
    if (claimed && !claimed.closed) {
      this.prewarmedClaimBySpace.delete(sp.id);
      sess = claimed;
      openedTargetId = claimed.targetId;
      if (effectiveViewport && typeof claimed.setViewport === "function") {
        await claimed.setViewport(effectiveViewport.width, effectiveViewport.height, effectiveViewport.dpr ?? 1).catch(() => {});
      }
      if (url && url !== "about:blank") {
        const nav = await claimed.navigateTo(url, 15_000, { fastOpen: opts?.fastOpen });
        openedUrl = nav.url || url;
        openedTitle = nav.title || openedUrl;
      }
    } else {
      const opened = await sp.pool.open(portalKey, url, {
        ...(sp.browserContextId ? { browserContextId: sp.browserContextId } : {}),
        spaceId: sp.id,
        ...(opts?.fastOpen ? { fastOpen: true } : {}),
        ...(effectiveViewport ? { viewport: effectiveViewport } : {}),
      });
      sess = sp.pool.get(portalKey);
      openedTargetId = opened.targetId;
      openedUrl = opened.url || url;
      openedTitle = opened.title || openedUrl;
    }
    // A portal can be destroyed while navigation is still awaiting its first response.
    // Only release the target we just opened, never a replacement using the same key.
    if (this.spaces.get(sp.id) !== sp) {
      if (sess && sess.targetId === openedTargetId && sp.pool.get(portalKey) === sess) sp.pool.close(portalKey);
      throw makeEngineError("not_found", `浏览器空间 ${sp.id} 已关闭`);
    }
    if (!sess) throw new Error("创建浏览器会话失败");
    if (sp.authBlackout && typeof sess.setAuthBlackout === "function") {
      sess.setAuthBlackout(true);
    }
    const numMatch = /^p(\d+)$/.exec(label);
    if (numMatch) sp.nextPageNum = Math.max(sp.nextPageNum, Number(numMatch[1]) + 1);
    else sp.nextPageNum = Math.max(sp.nextPageNum, sp.pages.length + 2);

    const pgNow = this.now();
    const pg: ManagedPage = {
      label, pageId: `${sp.id}:${label}:${openedTargetId}`, portalKey, targetId: openedTargetId,
      title: openedTitle, url: openedUrl, origin: extractOrigin(openedUrl), openedBy,
      createdAt: pgNow, lastUsedAt: pgNow, snapshotSeq: 0, referenceFloorSeq: 0, documentGeneration: 1,
    };
    pg.unsubNet = sess.onNetworkChange(() => { sp.updatedAt = this.now(); pg.lastUsedAt = sp.updatedAt; this.emitSpaceChanged(sp); });
    sp.pages.push(pg);
    sp.activePage = pg.label;
    this.governPages({ keepSpaceId: sp.id, keepPageLabel: pg.label, nowMs: pgNow });
    return { page: pg, sess, created: true };
  }

  private takeRecentPopups(spaceId: string): Array<{ label: string; targetId: string; url: string }> | undefined {
    const list = this.recentPopupsBySpace.get(spaceId);
    if (!list?.length) return undefined;
    this.recentPopupsBySpace.delete(spaceId);
    return list;
  }

  waitForPopup(spaceId: string, timeoutMs = 10_000): Promise<{ label: string; targetId: string; url: string }> {
    const existing = this.recentPopupsBySpace.get(spaceId);
    if (existing?.length) {
      const first = existing.shift()!;
      if (!existing.length) this.recentPopupsBySpace.delete(spaceId);
      return Promise.resolve(first);
    }
    if (!this.spaces.has(spaceId)) {
      return Promise.reject(makeEngineError("not_found", `浏览器空间 ${spaceId} 已关闭`));
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const removeWaiter = () => {
        const arr = this.popupWaiters.get(spaceId);
        if (!arr) return;
        const remaining = arr.filter((w) => w !== waiter);
        if (remaining.length > 0 && this.spaces.has(spaceId)) {
          this.popupWaiters.set(spaceId, remaining);
        } else {
          this.popupWaiters.delete(spaceId);
        }
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        removeWaiter();
        reject(new Error(`等待新标签弹窗超时（${timeoutMs}ms）`));
      }, timeoutMs);
      timer.unref?.();
      const waiter = {
        resolve: (p: { label: string; targetId: string; url: string }) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(p);
        },
        reject: (err: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        },
      };
      const arr = this.popupWaiters.get(spaceId) ?? [];
      arr.push(waiter);
      this.popupWaiters.set(spaceId, arr);
    });
  }

  async inspectNetwork(
    params: RpcMethods["browser.net"]["params"] & { method?: string; status?: number; hasPostData?: boolean },
  ): Promise<RpcResult<"browser.net"> & { totalBuffered?: number; truncated?: boolean }> {
    const sp = this.resolveSpace(params.spaceId);
    const label = params.page?.trim() || sp.activePage || "p1";
    const pg = sp.pages.find((p) => p.label === label) ?? sp.pages[0];
    const sess = pg ? sp.pool.get(pg.portalKey) : undefined;
    if (!pg || !sess) throw new Error(`页面 ${sp.id}/${label} 未打开`);

    if (params.action === "clear") {
      sess.clearNetwork();
      return { spaceId: sp.id, page: pg.label, requests: [], total: 0, totalBuffered: 0, truncated: false };
    }
    if (params.action === "body") {
      if (sp.authBlackout) {
        throw makeEngineError("AUTH_BLACKOUT", "私密登录/认证交接期间已暂停读取网络响应体");
      }
      if (!params.requestId) throw new Error("需要提供 requestId");
      if (params.saveAs !== undefined && (!params.saveAs.trim() || !isAbsolute(params.saveAs.trim()))) {
        throw new Error("net_body saveAs 必须是绝对路径");
      }
      const body = await sess.getNetworkBody(params.requestId, {
        ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
        ...(params.saveAs ? { saveAs: params.saveAs.trim() } : {}),
      });
      return { spaceId: sp.id, page: pg.label, body };
    }
    const listOpts = {
      filter: params.filter,
      resourceTypes: params.resourceTypes,
      method: params.method,
      status: params.status,
      hasPostData: params.hasPostData,
      limit: params.limit,
    };
    const metaList =
      typeof sess.listNetworkWithMeta === "function"
        ? sess.listNetworkWithMeta(listOpts)
        : (() => {
            const reqs = sess.listNetwork(listOpts);
            const tot = sess.getNetworkCount();
            return { requests: reqs, totalBuffered: tot, totalMatched: reqs.length, truncated: tot > reqs.length };
          })();
    const shouldRedactCookies = Boolean(
      sp.authBlackout || (sp.profileLabel && (sp.profileLabel.includes("登录态") || sp.profileLabel.includes("工作 Profile"))),
    );
    const redactHeaders = (hdrs?: Record<string, string>) => {
      if (!hdrs) return hdrs;
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(hdrs)) {
        out[k] = /^(?:cookie|set-cookie|authorization|proxy-authorization)$/i.test(k) ? "[redacted]" : v;
      }
      return out;
    };
    const requests = shouldRedactCookies
      ? metaList.requests.map((r) => ({
          ...r,
          ...(r.requestHeaders ? { requestHeaders: redactHeaders(r.requestHeaders) } : {}),
          ...(r.responseHeaders ? { responseHeaders: redactHeaders(r.responseHeaders) } : {}),
        }))
      : metaList.requests;
    return {
      spaceId: sp.id,
      page: pg.label,
      requests,
      total: sess.getNetworkCount(),
      totalBuffered: metaList.totalBuffered,
      truncated: metaList.truncated,
    };
  }

  private storePageVisualEvidence(pg: ManagedPage, ev: VisualEvidence): void {
    pg.lastVisualEvidence = ev;
    if (!pg.visualEvidenceByDigest) {
      pg.visualEvidenceByDigest = new Map();
    }
    pg.visualEvidenceByDigest.set(ev.digest, ev);
    while (pg.visualEvidenceByDigest.size > MAX_STORED_VISUAL_EVIDENCE_PER_PAGE) {
      const oldestKey = pg.visualEvidenceByDigest.keys().next().value;
      if (oldestKey === undefined) break;
      pg.visualEvidenceByDigest.delete(oldestKey);
    }
  }

  private async captureSnapshotForPage(
    sp: ManagedSpace,
    curPg: ManagedPage,
    curSess: CdpSession,
    params: Pick<BrowserActParams, "scope" | "root" | "detail" | "diff" | "maxChars" | "extractText">,
    opts?: { autoDiff?: boolean },
  ): Promise<RpcResult<"browser.act">> {
    const maxChars = Math.max(1, Math.min(MAX_SNAPSHOT_CHARS, Math.floor(Number(params.maxChars)) || DEFAULT_SNAPSHOT_CHARS));
    const snapOpts = JSON.stringify({
      scope: params.scope || "viewport",
      root: params.root,
      detail: params.detail || "compact",
      maxChars,
      extractText: params.extractText !== false,
    });
    const seq = ++curPg.snapshotSeq;
    const generation = curPg.documentGeneration;
    const prevSnapshotId = curPg.snapshotId;
    curPg.snapshotId = undefined;
    let res: SnapshotEvalResult;
    let degradedFallback = false;
    try {
      res = await curSess.evalJson<SnapshotEvalResult>(
        `(${buildPageHelperBootstrap()}).snapshot(${snapOpts})`,
        CDP_EVAL_DEFAULT_TIMEOUT_MS,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (
        /超时|timeout|CDP_CONCURRENCY_TIMEOUT/i.test(msg) &&
        typeof curSess.captureLightweightDomFallback === "function"
      ) {
        const fb = await curSess.captureLightweightDomFallback(CDP_LIGHTWEIGHT_FALLBACK_TIMEOUT_MS);
        res = {
          url: fb.url,
          title: fb.title,
          text: fb.text,
          lines: fb.lines,
          authGate: null,
          viewportW: curSess.viewportW,
          viewportH: curSess.viewportH,
        };
        degradedFallback = true;
      } else {
        throw err;
      }
    }
    if (
      curPg.snapshotSeq !== seq ||
      curPg.documentGeneration !== generation ||
      this.spaces.get(sp.id) !== sp ||
      sp.pool.get(curPg.portalKey) !== curSess
    ) {
      throw makeEngineError("STALE_REF", "快照已被新页面或更新的观察取代，请重新读取页面");
    }
    const observedUrl = res.url || curSess.url;
    this.observePageUrl(curPg, observedUrl, res.title || curSess.title);
    const sid = `s${seq}:g${curPg.documentGeneration}`;
    const diffRes = computeSnapshotDiff({
      prevLines: curPg.lastSnapshotLines,
      nextLines: res.lines,
      fullText: res.text,
      baselineSnapshotId: prevSnapshotId,
      diffFlag: params.diff,
      autoDiff: (opts?.autoDiff ?? true) && params.scope !== "full_page",
      optionsMatched: curPg.lastSnapshotOptions === snapOpts,
      generationMatched: curPg.lastSnapshotGeneration === curPg.documentGeneration,
    });
    curPg.snapshotId = sid;
    curPg.lastSnapshotLines = res.lines;
    curPg.lastSnapshotOptions = snapOpts;
    curPg.lastSnapshotGeneration = curPg.documentGeneration;
    recordSnapshotRefState(curPg, seq, res.lines);
    sp.updatedAt = Date.now();
    this.emitSpaceChanged(sp);
    return {
      ok: true,
      spaceId: sp.id,
      page: curPg.label,
      targetId: curPg.targetId,
      portalId: sp.portalId,
      url: curPg.url,
      title: curPg.title,
      ownership: sp.ownership,
      revision: sp.revision,
      documentGeneration: curPg.documentGeneration,
      snapshotId: sid,
      snapshot: diffRes.text.length <= maxChars ? diffRes.text : res.text,
      ...(typeof res.omittedCount === "number" ? { omittedCount: res.omittedCount } : {}),
      ...(degradedFallback ? { note: "页面主线程繁忙，已降级为轻量无障碍/DOM 摘要；如需视觉确认请使用 screenshot" } : {}),
      ...(curSess.getDialog() ? { dialog: curSess.getDialog()! } : {}),
    };
  }

  private async capturePostChainScreenshotBase64(
    curSess: CdpSession,
    params: BrowserActParams,
  ): Promise<string> {
    const shotFormat: "png" | "jpeg" = params.format === "png" ? "png" : "jpeg";
    const quality = coerceFiniteNumber(params.quality) ?? DEFAULT_POST_CHAIN_SCREENSHOT_QUALITY;
    if (typeof curSess.captureScreenshot === "function") {
      return curSess.captureScreenshot({
        format: shotFormat,
        ...(shotFormat === "jpeg" ? { quality } : {}),
        ...(params.fullPage !== undefined ? { fullPage: params.fullPage } : {}),
      });
    }
    return curSess.capturePng({
      ...(params.fullPage !== undefined ? { fullPage: params.fullPage } : {}),
    });
  }

  private async attachOptionalSnapshot(
    base: RpcResult<"browser.act">,
    sp: ManagedSpace,
    curPg: ManagedPage | undefined,
    curSess: CdpSession | undefined,
    params: BrowserActParams,
  ): Promise<RpcResult<"browser.act">> {
    if (!curPg || !curSess) return base;
    if (base.dialog || base.popups?.length || base.ownership === "agentHandoff") return base;
    let out = base;
    if (params.snapshotAfter === true) {
      try {
        const snap = await this.captureSnapshotForPage(sp, curPg, curSess, params, { autoDiff: false });
        out = {
          ...out,
          url: snap.url ?? out.url,
          title: snap.title ?? out.title,
          revision: snap.revision ?? out.revision,
          documentGeneration: snap.documentGeneration ?? out.documentGeneration,
          snapshotId: snap.snapshotId,
          snapshot: snap.snapshot,
          ...(snap.omittedCount !== undefined ? { omittedCount: snap.omittedCount } : {}),
        };
      } catch {
        // Never fail the action receipt if optional post-action snapshot errors.
      }
    }
    if (params.visualDiffAfter === true) {
      try {
        const rawPngB64 = await this.captureSessionPngBase64(curSess);
        const { rgba, width, height } = decodePngToRgba(Buffer.from(rawPngB64, "base64"));
        const evidence = buildVisualEvidence(rgba, width, height);
        const requestedDigest = params.baselineDigest?.trim() || undefined;
        const matchedBaseline = requestedDigest ? curPg.visualEvidenceByDigest?.get(requestedDigest) : undefined;
        const baseline = matchedBaseline ?? (!requestedDigest ? curPg.lastVisualEvidence : undefined);
        const visualDiff = compareVisualEvidence(baseline, evidence);
        this.storePageVisualEvidence(curPg, evidence);
        out = { ...out, visualDiff };
      } catch {
        // Best-effort post-action visual diff.
      }
    }
    if (params.screenshotAfter === true) {
      try {
        const screenshotBase64 = await this.capturePostChainScreenshotBase64(curSess, params);
        if (screenshotBase64) {
          out = { ...out, screenshotBase64 };
        }
      } catch {
        // Best-effort post-action screenshot.
      }
    }
    return out;
  }

  private async captureSessionPngBase64(curSess: CdpSession): Promise<string> {
    return typeof curSess.captureScreenshot === "function"
      ? await curSess.captureScreenshot({ format: "png" })
      : await curSess.capturePng();
  }

  async act(rawParams: BrowserActParams): Promise<RpcResult<"browser.act">> {
    const sp0 = rawParams.spaceId ? this.spaces.get(rawParams.spaceId.trim()) : this.activeSpaceId ? this.spaces.get(this.activeSpaceId) : undefined;
    const pg0 = sp0?.pages.find((p) => p.label === (rawParams.page || sp0.activePage)) ?? sp0?.pages[0];
    const params = repairActParamsWithLivePage(rawParams, sp0, pg0, sp0 && pg0 ? sp0.pool.get(pg0.portalKey) : undefined);
    const op = params.op;

    if (op === "batch") {
      const rawActions = Array.isArray(params.actions) ? params.actions : [];
      if (rawActions.length < BATCH_MIN_ACTIONS || rawActions.length > MAX_BROWSER_BATCH_ACTIONS) {
        throw makeEngineError(
          "bad_request",
          `batch 需要提供 ${BATCH_MIN_ACTIONS}..${MAX_BROWSER_BATCH_ACTIONS} 个子动作（收到 ${rawActions.length} 个）`,
        );
      }
      const stopOnError = params.stopOnError !== false;
      const reqAgentKey = params.agentKey?.trim() || undefined;
      const isUserActor = params.actor === "user";
      let currentSpaceId = params.spaceId?.trim() || undefined;
      let currentPage = params.page?.trim() || undefined;

      if (currentSpaceId && this.spaces.has(currentSpaceId)) {
        const preSp = this.spaces.get(currentSpaceId)!;
        const preLabel = currentPage || preSp.activePage || "p1";
        const revErr = this.checkExpectedRevision(preSp, preLabel, params.expectedRevision);
        if (revErr) return revErr;
        const leaseErr = this.checkLeaseConflict(preSp, preLabel, params.actor, reqAgentKey);
        if (leaseErr) return leaseErr;
        if (!isUserActor && preSp.ownership !== "agentWorking" && params.ownerDelegatedResume === true) {
          const delegated = await this.tryOwnerDelegatedResume(preSp, preLabel, reqAgentKey);
          if (!delegated.resumed) return delegated.err;
        }
        const freezeErr = this.checkTakeoverFreeze(preSp, preLabel, params.actor);
        if (freezeErr) return freezeErr;
      }

      // Expand per-step `repeat` & `intervalMs` safely within `MAX_BATCH_EXPANDED_ACTIONS`.
      const expandedSteps: Array<{ step: Record<string, unknown>; delayBeforeMs: number }> = [];
      for (const rawStep of rawActions) {
        if (expandedSteps.length >= MAX_BATCH_EXPANDED_ACTIONS) break;
        const stepObj =
          rawStep && typeof rawStep === "object" && !Array.isArray(rawStep)
            ? (rawStep as Record<string, unknown>)
            : {};
        const coercedStep = coerceNumericStepFields(stepObj);
        const rawRepeat = coerceFiniteNumber(stepObj.repeat);
        const requestedRepeat =
          rawRepeat !== undefined && rawRepeat > 1
            ? Math.min(MAX_BATCH_STEP_REPEAT, Math.floor(rawRepeat))
            : 1;
        const rawInterval = coerceFiniteNumber(stepObj.intervalMs);
        const intervalMs =
          rawInterval !== undefined && rawInterval > 0
            ? Math.min(MAX_BATCH_REPEAT_INTERVAL_MS, Math.round(rawInterval))
            : 0;
        const allowedRepeat = Math.min(requestedRepeat, MAX_BATCH_EXPANDED_ACTIONS - expandedSteps.length);
        for (let r = 0; r < allowedRepeat; r += 1) {
          expandedSteps.push({
            step: coercedStep,
            delayBeforeMs: r > 0 ? intervalMs : 0,
          });
        }
      }

      // If caller asks for `visualDiffAfter` on a page with no stored visual baseline yet, seed one pre-batch.
      if (params.visualDiffAfter === true && !params.baselineDigest && currentSpaceId && this.spaces.has(currentSpaceId)) {
        const preSp = this.spaces.get(currentSpaceId)!;
        const preLabel = currentPage || preSp.activePage || "p1";
        const prePg = preSp.pages.find((p) => p.label === preLabel);
        const preSess = prePg ? preSp.pool.get(prePg.portalKey) : undefined;
        if (prePg && preSess && !prePg.lastVisualEvidence) {
          try {
            const basePngB64 = await this.captureSessionPngBase64(preSess);
            const { rgba, width, height } = decodePngToRgba(Buffer.from(basePngB64, "base64"));
            this.storePageVisualEvidence(prePg, buildVisualEvidence(rgba, width, height));
          } catch {
            // Best-effort pre-batch visual baseline; post-batch visualDiff still runs.
          }
        }
      }

      const resolveBatchSession = (spaceId?: string, pageLabel?: string): CdpSession | undefined => {
        if (!spaceId) return undefined;
        const sp = this.spaces.get(spaceId);
        if (!sp) return undefined;
        const lbl = pageLabel || sp.activePage || "p1";
        const pg = sp.pages.find((p) => p.label === lbl) ?? sp.pages[0];
        return pg ? sp.pool.get(pg.portalKey) : undefined;
      };

      const batchResults: NonNullable<RpcResult<"browser.act">["batchResults"]> = [];
      let lastResult: RpcResult<"browser.act"> | null = null;
      const touchedSessions = new Set<CdpSession>();
      let authGateVerifiedUrl: string | null = null;
      let ranMutatingStep = false;
      let batchEndedCleanly = false;

      const batchStartedAt = Date.now();
      const batchBudgetMs =
        typeof params.timeoutMs === "number" && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0
          ? Math.max(1_000, Math.min(BATCH_TOTAL_TIME_BUDGET_MS, Math.round(params.timeoutMs)))
          : BATCH_TOTAL_TIME_BUDGET_MS;

      try {
        for (let i = 0; i < expandedSteps.length; i += 1) {
          if (i > 0 && Date.now() - batchStartedAt >= batchBudgetMs) {
            batchResults.push({
              index: i,
              op: String(expandedSteps[i]?.step?.op ?? "unknown"),
              ok: false,
              code: "BATCH_TIME_BUDGET_EXCEEDED",
              note: `批量操作耗时超过总预算（${batchBudgetMs}ms），已提前中止后续 ${expandedSteps.length - i} 步以避免页面长时间挂起`,
            });
            break;
          }
          const { step, delayBeforeMs } = expandedSteps[i]!;
          if (delayBeforeMs > 0) {
            await delay(delayBeforeMs);
          }
          const subOp = typeof step.op === "string" ? step.op.trim() : "";
          if (!subOp || subOp === "batch" || subOp === "import_cookies") {
            const badNote = !subOp
              ? `第 ${i + 1} 步缺少 op`
              : `batch 不允许嵌套执行 ${subOp}`;
            batchResults.push({ index: i, op: subOp || "invalid", ok: false, code: "bad_request", note: badNote });
            if (stopOnError) break;
            continue;
          }

          const stepSpaceId =
            typeof step.spaceId === "string" && step.spaceId.trim()
              ? step.spaceId.trim()
              : currentSpaceId;
          const stepPageLabel =
            typeof step.page === "string" && step.page.trim()
              ? step.page.trim()
              : currentPage;
          const stepSessBefore = resolveBatchSession(stepSpaceId, stepPageLabel);
          if (stepSessBefore) touchedSessions.add(stepSessBefore);
          const urlBefore = stepSessBefore?.url ?? "";
          const isFastInputOp = FAST_BATCH_INPUT_OPS.has(subOp);
          const canSkipAuthGate =
            !isUserActor &&
            isFastInputOp &&
            authGateVerifiedUrl !== null &&
            urlBefore === authGateVerifiedUrl;

          const subParams: BrowserActParams = {
            ...(step as Partial<BrowserActParams>),
            op: subOp as BrowserActParams["op"],
            ...(stepSpaceId ? { spaceId: stepSpaceId } : {}),
            ...(stepPageLabel ? { page: stepPageLabel } : {}),
            ...(step.coordSpace === undefined && params.coordSpace ? { coordSpace: params.coordSpace } : {}),
            actor: params.actor,
            ...(reqAgentKey ? { agentKey: reqAgentKey } : {}),
            ...(params.ownerDelegatedResume === true ? { ownerDelegatedResume: true } : {}),
            ...(params.privateAuth === true ? { privateAuth: true } : {}),
            ...(params.auth === "required" ? { auth: "required" as const } : {}),
            ...(step.label === undefined && params.label ? { label: params.label } : {}),
            ...(params.traceId ? { traceId: params.traceId } : {}),
            ...(params.goalId ? { goalId: params.goalId } : {}),
            snapshotAfter: step.snapshotAfter === true,
            screenshotAfter: step.screenshotAfter === true,
            visualDiffAfter: step.visualDiffAfter === true,
            ...(isFastInputOp ? { __fastBatch: true, __skipCapture: true } : {}),
            ...(canSkipAuthGate ? { __skipAuthGate: true } : {}),
          };

          let stepRes: RpcResult<"browser.act">;
          try {
            stepRes = await this.act(subParams);
          } catch (err) {
            const errCode = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "ACTION_FAILED";
            const errMsg = err instanceof Error ? err.message : String(err);
            stepRes = {
              ok: false,
              code: errCode,
              spaceId: currentSpaceId ?? "none",
              page: currentPage ?? "p1",
              ownership: lastResult?.ownership ?? "agentWorking",
              note: errMsg,
            };
          }
          lastResult = stepRes;
          if (stepRes.spaceId && stepRes.spaceId !== "none") currentSpaceId = stepRes.spaceId;
          if (stepRes.page) currentPage = stepRes.page;

          const stepSessAfter = resolveBatchSession(currentSpaceId, currentPage);
          if (stepSessAfter) touchedSessions.add(stepSessAfter);
          const urlAfter = stepSessAfter?.url ?? stepRes.url ?? "";

          if (!isReadOnlyBrowserAct(subParams)) {
            ranMutatingStep = true;
          }
          if (NAVIGATING_BATCH_OPS.has(subOp) || urlAfter !== urlBefore) {
            authGateVerifiedUrl = null;
          } else if (
            !canSkipAuthGate &&
            stepRes.ok &&
            stepRes.ownership !== "agentHandoff" &&
            AUTH_GATE_GUARDED_OPS.has(subOp)
          ) {
            authGateVerifiedUrl = urlAfter;
          }

          batchResults.push({
            index: i,
            op: subOp,
            ok: stepRes.ok,
            ...(stepRes.code ? { code: stepRes.code } : {}),
            ...(stepRes.note ? { note: stepRes.note } : {}),
            ...(stepRes.url ? { url: stepRes.url } : {}),
          });
          if (stepRes.ownership === "agentHandoff") {
            break;
          }
          if (!stepRes.ok && stopOnError) {
            break;
          }
        }

        // Run one final auth-gate verification at batch end when mutating agent actions completed cleanly.
        const hadStepFailure = batchResults.some((b) => !b.ok);
        if (
          !hadStepFailure &&
          !isUserActor &&
          ranMutatingStep &&
          currentSpaceId &&
          this.spaces.has(currentSpaceId) &&
          lastResult?.ownership !== "agentHandoff"
        ) {
          const endSp = this.spaces.get(currentSpaceId)!;
          const endLabel = currentPage || endSp.activePage || "p1";
          const endPg = endSp.pages.find((p) => p.label === endLabel);
          const endSess = endPg ? endSp.pool.get(endPg.portalKey) : undefined;
          if (endSess) touchedSessions.add(endSess);
          if (endPg && endSess && typeof endSess.evalJson === "function") {
            const endGateReason = await endSess
              .evalJson<string | null>(`(${buildPageHelperBootstrap()}).detectAuthGate()`, CDP_EVAL_AUXILIARY_TIMEOUT_MS)
              .catch(() => null);
            if (typeof endGateReason === "string" && endGateReason.trim()) {
              await this.transitionToAuthGateHandoff(endSp, endSess, endGateReason);
              lastResult = {
                ok: false,
                code: "AUTH_GATE_HANDOFF",
                spaceId: endSp.id,
                page: endPg.label,
                portalId: endSp.portalId,
                url: endSess.url,
                title: endSess.title,
                ownership: "agentHandoff",
                revision: endSp.revision,
                documentGeneration: endPg.documentGeneration,
                handoffReason: endGateReason,
                note: endGateReason,
              };
            }
          }
        }

        const firstFailedCheck = batchResults.find((b) => !b.ok);
        batchEndedCleanly =
          batchResults.length > 0 && !firstFailedCheck && lastResult?.ownership !== "agentHandoff";
      } finally {
        if (!batchEndedCleanly) {
          for (const sess of touchedSessions) {
            await releaseAllHeldInputs(sess).catch(() => {});
          }
        } else if (ranMutatingStep && !params.screenshotAfter) {
          for (const sess of touchedSessions) {
            if (sess.hasActiveWatchers?.()) {
              void sess.captureOnce(true).catch(() => {});
            }
          }
        }
      }

      const firstFailed = batchResults.find((b) => !b.ok);
      const allOk = batchResults.length > 0 && !firstFailed && lastResult?.ownership !== "agentHandoff";
      let snapRes: RpcResult<"browser.act"> | null = null;
      let diffRes: RpcResult<"browser.act"> | null = null;
      let postScreenshotBase64: string | undefined;

      if (currentSpaceId && this.spaces.has(currentSpaceId) && lastResult?.ownership !== "agentHandoff") {
        if (params.snapshotAfter === true) {
          try {
            snapRes = await this.act({
              op: "snapshot",
              spaceId: currentSpaceId,
              page: currentPage,
              actor: params.actor,
              ...(reqAgentKey ? { agentKey: reqAgentKey } : {}),
              scope: params.scope,
              root: params.root,
              detail: params.detail,
              diff: params.diff,
              maxChars: params.maxChars,
              extractText: params.extractText,
            });
          } catch {
            // Actions already executed; never fail the batch receipt if the final snapshot errors.
          }
        }
        if (params.visualDiffAfter === true) {
          try {
            diffRes = await this.act({
              op: "visual_diff",
              spaceId: currentSpaceId,
              page: currentPage,
              actor: params.actor,
              ...(reqAgentKey ? { agentKey: reqAgentKey } : {}),
              ...(params.baselineDigest ? { baselineDigest: params.baselineDigest } : {}),
              ...(params.x !== undefined && params.y !== undefined
                ? { x: params.x, y: params.y, ...(params.coordSpace ? { coordSpace: params.coordSpace } : {}) }
                : {}),
            });
          } catch {
            // Best-effort post-batch visual diff.
          }
        }
        if (params.screenshotAfter === true) {
          try {
            const finalSess = resolveBatchSession(currentSpaceId, currentPage);
            if (finalSess) {
              postScreenshotBase64 = await this.capturePostChainScreenshotBase64(finalSess, params);
            }
          } catch {
            // Best-effort post-batch screenshot.
          }
        }
      }

      const resolvedRevision = snapRes?.revision ?? diffRes?.revision ?? lastResult?.revision;
      const resolvedDocGen = snapRes?.documentGeneration ?? diffRes?.documentGeneration ?? lastResult?.documentGeneration;
      const resolvedSnapshot = snapRes?.snapshot ?? lastResult?.snapshot;
      const resolvedSnapshotId = snapRes?.snapshotId ?? lastResult?.snapshotId;
      const resolvedOmitted = snapRes?.omittedCount ?? lastResult?.omittedCount;
      const resolvedViewport = snapRes?.viewport ?? diffRes?.viewport ?? lastResult?.viewport;
      const resolvedDialog = snapRes?.dialog ?? lastResult?.dialog;
      const resolvedVisualDiff = diffRes?.visualDiff ?? lastResult?.visualDiff;
      const resolvedScreenshotBase64 = postScreenshotBase64 ?? lastResult?.screenshotBase64;
      return {
        ok: allOk,
        spaceId: snapRes?.spaceId ?? diffRes?.spaceId ?? currentSpaceId ?? "none",
        page: snapRes?.page ?? diffRes?.page ?? currentPage ?? "p1",
        ...(lastResult?.portalId ? { portalId: lastResult.portalId } : {}),
        ...(snapRes?.url ?? diffRes?.url ?? lastResult?.url ? { url: snapRes?.url ?? diffRes?.url ?? lastResult?.url } : {}),
        ...(snapRes?.title ?? diffRes?.title ?? lastResult?.title ? { title: snapRes?.title ?? diffRes?.title ?? lastResult?.title } : {}),
        ownership: lastResult?.ownership ?? "agentWorking",
        ...(resolvedRevision !== undefined ? { revision: resolvedRevision } : {}),
        ...(resolvedDocGen !== undefined ? { documentGeneration: resolvedDocGen } : {}),
        ...(lastResult?.handoffReason ? { handoffReason: lastResult.handoffReason } : {}),
        ...(allOk ? {} : { code: firstFailed?.code ?? lastResult?.code ?? "BATCH_STEP_FAILED" }),
        ...(lastResult?.verified !== undefined ? { verified: lastResult.verified } : {}),
        ...(resolvedVisualDiff ? { visualDiff: resolvedVisualDiff } : {}),
        ...(lastResult?.visualTags ? { visualTags: lastResult.visualTags } : {}),
        ...(resolvedScreenshotBase64 ? { screenshotBase64: resolvedScreenshotBase64 } : {}),
        ...(lastResult?.resolvedPoint ? { resolvedPoint: lastResult.resolvedPoint } : {}),
        ...(resolvedViewport ? { viewport: resolvedViewport } : {}),
        ...(resolvedDialog ? { dialog: resolvedDialog } : {}),
        ...(lastResult?.popups ? { popups: lastResult.popups } : {}),
        ...(resolvedSnapshot
          ? {
              snapshot: resolvedSnapshot,
              snapshotId: resolvedSnapshotId,
              ...(resolvedOmitted !== undefined ? { omittedCount: resolvedOmitted } : {}),
            }
          : {}),
        batchResults,
        note: allOk
          ? `批量执行完成（${batchResults.length}/${expandedSteps.length} 步成功）`
          : `批量执行在第 ${(firstFailed?.index ?? Math.max(0, batchResults.length - 1)) + 1} 步（${firstFailed?.op ?? "unknown"}）中止：${firstFailed?.note ?? lastResult?.note ?? firstFailed?.code ?? "失败"}`,
      };
    }

    if (op === "spaces") {
      this.reapIdleSpaces();
      const spaces = this.listSpaceOverviews();
      return {
        ok: true, spaceId: this.activeSpaceId ?? "none", page: "p1", ownership: "user", spaces,
        note: spaces.length > 0 ? `当前有 ${spaces.length} 个活跃浏览器空间（上限 ${this.maxActiveSpaces}）` : "当前没有活跃的 AI 浏览器空间",
      };
    }

    if (op === "clean_idle") {
      const nowMs = this.now();
      const { cleanedSpaceIds, skippedProtectedCount } = runManualIdleSpaceCleanup({
        spaces: this.spaces.values(), actor: params.actor, reqAgentKey: params.agentKey?.trim() || undefined,
        nowMs, agentIdleThresholdMs: this.aiIdleHibernateMs,
        isProtected: (cand) => this.isSpaceProtectedFromReap(cand),
        closeAndTeardownSpace: (cand, reason) => { this.closeSpacePages(cand, cand.pages); this.teardownSpace(cand, reason); },
      });
      this.governPages({ nowMs });
      return {
        ok: true, spaceId: this.activeSpaceId ?? "none", page: "p1", ownership: "user",
        cleanedSpaceIds, hibernatedSpaceIds: [], skippedProtectedCount,
        note: cleanedSpaceIds.length > 0
          ? `已清理 ${cleanedSpaceIds.length} 个闲置 AI 浏览器空间（保留 ${skippedProtectedCount} 个受保护空间）`
          : "当前没有可清理的闲置 AI 浏览器空间",
      };
    }

    if (op === "doctor") {
      const info = await this.pool.resolveBinaryInfo();
      const guiBin = await findChromiumBinary(process.platform, process.env, { headedOnly: true });
      return {
        ok: Boolean(info.bin), spaceId: this.activeSpaceId ?? "none", page: "p1", ownership: "user",
        doctor: {
          platform: process.platform, chromeBinary: info.bin, isHeadlessShell: info.isHeadlessShell,
          headedBinary: guiBin, profileDir: info.profileDir, activeSpaces: this.spaces.size,
          capabilities: [
            "cdp", "network_capture", "response_body", "multi_step_script", "batch", "visual_tags", "visual_diff",
            "popup_adoption", "shadow_dom", "snapshot_diff", "stale_ref_guard", "real_keyboard_mouse",
            "screenshot_png", "cookie_import", "headed_popout", "hibernate", "pin", "clean_idle",
          ],
        },
        note: info.bin ? `Chromium CDP 引擎就绪（${info.isHeadlessShell ? "无焦点 headless-shell" : "无头 Chromium"}）` : "未检测到 Chromium/Chrome/Edge",
      };
    }

    if (op === "open") {
      const url = params.url?.trim() || "about:blank";
      const isUserActor = params.actor === "user";
      const reqAgentKey = params.agentKey?.trim() || undefined;
      const createKey = params.createKey?.trim() || undefined;
      const reqSpaceId = params.spaceId?.trim() || undefined;

      let sp: ManagedSpace | undefined;
      let isNewSpace = false;

      const checkProfileMismatch = (target: ManagedSpace): RpcResult<"browser.act"> | null => {
        const wantMode = params.profileMode;
        const wantProfileId = params.profileId?.trim();
        const targetMode: "persistent" | "ephemeral" = target.browserContextId ? "ephemeral" : "persistent";
        if (wantMode && targetMode !== wantMode) {
          return {
            ok: false,
            code: "PROFILE_MISMATCH",
            spaceId: target.id,
            page: params.page?.trim() || target.activePage || "p1",
            portalId: target.portalId,
            ownership: target.ownership,
            revision: target.revision,
            profileId: target.profileId,
            profileLabel: target.profileLabel,
            note: `空间 ${target.id} 的隔离模式为 ${targetMode}，与请求的 ${wantMode} 不一致，已拒绝混用`,
          };
        }
        if (wantProfileId && target.profileId !== wantProfileId) {
          return {
            ok: false,
            code: "PROFILE_MISMATCH",
            spaceId: target.id,
            page: params.page?.trim() || target.activePage || "p1",
            portalId: target.portalId,
            ownership: target.ownership,
            revision: target.revision,
            profileId: target.profileId,
            profileLabel: target.profileLabel,
            note: `空间 ${target.id} 使用的 Profile 为 ${target.profileId}，与请求的 ${wantProfileId} 不一致，已拒绝混用`,
          };
        }
        return null;
      };

      if (createKey && !params.explicitCreate) {
        const flightKey = `create:${reqAgentKey ?? ""}\0${createKey}`;
        const createdOrFound = await this.getOrCreateSpaceByKey(
          flightKey,
          () =>
            [...this.spaces.values()].find(
              (s) =>
                s.createKey === createKey &&
                (reqAgentKey ? !s.ownerAgentId || s.ownerAgentId === reqAgentKey : !s.ownerAgentId),
            ),
          () =>
            this.allocateNewSpace({
              name: params.label?.trim() || "",
              actor: params.actor,
              agentKey: reqAgentKey,
              createKey,
              profileMode: params.profileMode,
              profileId: params.profileId,
              auth: params.auth,
            }),
        );
        sp = createdOrFound.sp;
        isNewSpace = createdOrFound.isNewSpace;
        if (!isNewSpace) {
          const mismatch = checkProfileMismatch(sp);
          if (mismatch) return mismatch;
        }
      } else if (reqSpaceId) {
        if (params.explicitCreate) {
          sp = await this.allocateNewSpace({
            name: params.label?.trim() || "",
            actor: params.actor,
            agentKey: reqAgentKey,
            profileMode: params.profileMode,
            profileId: params.profileId,
            auth: params.auth,
          });
          isNewSpace = true;
        } else {
          const createdOrFound = await this.getOrCreateSpaceByKey(
            `space:${reqSpaceId}`,
            () => this.spaces.get(reqSpaceId) ?? [...this.spaces.values()].find((s) => s.name === reqSpaceId),
            () =>
              this.allocateNewSpace({
                id: reqSpaceId,
                name: params.label?.trim() || reqSpaceId,
                actor: params.actor,
                agentKey: reqAgentKey,
                profileMode: params.profileMode,
                profileId: params.profileId,
                auth: params.auth,
              }),
          );
          sp = createdOrFound.sp;
          isNewSpace = createdOrFound.isNewSpace;
          if (!isNewSpace) {
            const mismatch = checkProfileMismatch(sp);
            if (mismatch) return mismatch;
          }
        }
      } else if (params.explicitCreate || params.background) {
        sp = await this.allocateNewSpace({
          name: params.label?.trim() || "",
          actor: params.actor,
          agentKey: reqAgentKey,
          profileMode: params.profileMode,
          profileId: params.profileId,
          auth: params.auth,
          background: params.background,
        });
        isNewSpace = true;
      } else {
        this.reapIdleSpaces();
        const picked = pickReusableBrowserSpace<ManagedPage, ManagedSpace>({
          spaces: this.spaces.values(), activeSpaceId: this.activeSpaceId, targetDomain: extractHostname(url),
          isUserActor, reqAgentKey, profileMode: params.profileMode, wantProfileId: params.profileId?.trim() || "", auth: params.auth,
          pageDomainOf: (s, p) => extractHostname(s.pool.get(p.portalKey)?.url || p.url),
        });
        if (picked) {
          sp = picked;
        } else {
          sp = await this.allocateNewSpace({ name: params.label?.trim() || "", actor: params.actor, agentKey: reqAgentKey, profileMode: params.profileMode, profileId: params.profileId, auth: params.auth });
          isNewSpace = true;
        }
      }

      if (params.auth === "required") {
        const authState = await this.ensureProfileReady(sp, "required");
        if (authState === "denied") {
          return {
            ok: false,
            code: "AUTH_PROFILE_REQUIRED",
            spaceId: sp.id,
            page: params.page?.trim() || sp.activePage || "p1",
            portalId: sp.portalId,
            ownership: sp.ownership,
            authState,
            revision: sp.revision,
            profileId: sp.profileId,
            profileLabel: sp.profileLabel,
            note: "auth=required 要求已就绪的持久工作 Profile，已拒绝降级匿名导航",
          };
        }
        if (authState === "needs_human") {
          return {
            ok: false,
            code: "AUTH_NEEDS_HUMAN",
            spaceId: sp.id,
            page: params.page?.trim() || sp.activePage || "p1",
            portalId: sp.portalId,
            ownership: sp.ownership,
            authState,
            revision: sp.revision,
            profileId: sp.profileId,
            profileLabel: sp.profileLabel,
            note: "该工作 Profile 正在等待人工完成登录/验证交接，请完成后再继续导航",
          };
        }
      }

      const targetLabel = params.page?.trim() || sp.activePage || "p1";

      if (!isNewSpace) {
        const revErr = this.checkExpectedRevision(sp, targetLabel, params.expectedRevision);
        if (revErr) return revErr;
        const leaseErr = this.checkLeaseConflict(sp, targetLabel, params.actor, reqAgentKey);
        if (leaseErr) return leaseErr;
        if (!isUserActor && sp.ownership !== "agentWorking" && params.ownerDelegatedResume === true) {
          const delegated = await this.tryOwnerDelegatedResume(sp, targetLabel, reqAgentKey);
          if (!delegated.resumed) return delegated.err;
        }
        const freezeErr = this.checkTakeoverFreeze(sp, targetLabel, params.actor);
        if (freezeErr) return freezeErr;
      }

      const spaceRef = sp;
      try {
        return await this.withPageWriteLock(spaceRef.id, targetLabel, async () => {
          if (!isNewSpace) {
            if (!this.spaces.has(spaceRef.id)) {
              throw makeEngineError("not_found", `浏览器空间 ${spaceRef.id} 不存在`);
            }
            const revErr = this.checkExpectedRevision(spaceRef, targetLabel, params.expectedRevision);
            if (revErr) return revErr;
            const leaseErr = this.checkLeaseConflict(spaceRef, targetLabel, params.actor, reqAgentKey);
            if (leaseErr) return leaseErr;
            const freezeErr = this.checkTakeoverFreeze(spaceRef, targetLabel, params.actor);
            if (freezeErr) return freezeErr;
            this.bindSpaceOwner(spaceRef, reqAgentKey);
          }

          const fastOpen = params.fastOpen === true;
          const reqVp =
            params.viewport &&
            Number.isFinite(params.viewport.width) &&
            Number.isFinite(params.viewport.height) &&
            params.viewport.width > 0 &&
            params.viewport.height > 0
              ? {
                  width: Math.round(params.viewport.width),
                  height: Math.round(params.viewport.height),
                  ...(Number.isFinite(params.viewport.dpr) ? { dpr: params.viewport.dpr } : {}),
                }
              : undefined;
          if (reqVp) {
            spaceRef.lastViewport = reqVp;
            spaceRef.pendingViewport = reqVp;
          }
          if (!isUserActor && spaceRef.ownership === "agentWorking") {
            this.refreshWorkingCursor(spaceRef, undefined, {
              op: "open",
              label: params.label || "正在打开页面",
            });
          } else {
            this.clearSpaceCursors(spaceRef);
          }
          const { page: pg, sess, created } = await this.ensurePage(
            spaceRef,
            params.page,
            url,
            isUserActor ? "user" : "agent",
            { fastOpen, ...(reqVp ? { viewport: reqVp } : {}) },
          );
          if (!created && pg.url !== url && url !== "about:blank") {
            const nav = await sess.navigateTo(url, params.timeoutMs ?? 15_000, { fastOpen });
            this.bumpPageGeneration(pg, nav.url, nav.title || nav.url);
          } else {
            if (!fastOpen) {
              await sess.refreshNavState();
            } else {
              void sess.refreshNavState().catch(() => {});
            }
            if (created) {
              pg.url = sess.url || pg.url;
              pg.origin = extractOrigin(pg.url);
              pg.title = sess.title || pg.title || pg.url;
            } else {
              this.observePageUrl(pg, sess.url, sess.title);
            }
          }

          if (!isNewSpace) {
            if (!isUserActor) {
              spaceRef.ownership = "agentWorking";
              spaceRef.handoffReason = undefined;
            }
            if (created) {
              spaceRef.revision += 1;
            }
          }

          spaceRef.statusText = params.label || `已打开 ${pg.title || pg.url}`;
          if (!isUserActor && spaceRef.ownership === "agentWorking") {
            this.refreshWorkingCursor(spaceRef, sess, {
              op: "open",
              label: spaceRef.statusText,
            });
          } else {
            this.clearSpaceCursors(spaceRef);
          }
          spaceRef.updatedAt = this.now();
          spaceRef.lastUsedAt = spaceRef.updatedAt;
          if (!(params.background && this.hasForegroundWorkingSpace(spaceRef.id))) {
            this.activeSpaceId = spaceRef.id;
          }
          this.captureThumbnailAsync(spaceRef, sess);
          this.emitSpaceChanged(spaceRef);
          return this.attachOptionalSnapshot(
            {
              ok: true,
              spaceId: spaceRef.id,
              page: pg.label,
              targetId: pg.targetId,
              portalId: spaceRef.portalId,
              url: pg.url,
              title: pg.title,
              ownership: spaceRef.ownership,
              revision: spaceRef.revision,
              documentGeneration: pg.documentGeneration,
              profileId: spaceRef.profileId,
              profileLabel: spaceRef.profileLabel,
              authState: spaceRef.authState,
            },
            spaceRef,
            pg,
            sess,
            params,
          );
        });
      } catch (err) {
        if (isNewSpace && spaceRef.pages.length === 0) {
          if (spaceRef.browserContextId) {
            spaceRef.pool.clearCookieDigestScope?.(spaceRef.browserContextId);
            spaceRef.pool.clearCookieDigestScope?.(`ephemeral:${spaceRef.browserContextId}`);
            void spaceRef.pool.disposeBrowserContext(spaceRef.browserContextId);
          }
          this.spaces.delete(spaceRef.id);
          this.recentPopupsBySpace.delete(spaceRef.id);
          this.popupWaiters.delete(spaceRef.id);
          if (this.activeSpaceId === spaceRef.id) {
            this.activeSpaceId = this.spaces.keys().next().value ?? null;
          }
          this.emitSpaceLifecycleLog("destroyed", spaceRef, { reason: "open_failed" });
        } else if (this.spaces.has(spaceRef.id) && this.hasAnySessionCursor(spaceRef)) {
          this.clearSpaceCursors(spaceRef);
          spaceRef.updatedAt = this.now();
          this.emitSpaceChanged(spaceRef);
        }
        throw err;
      }
    }

    if (op === "tabs" && (params.tabAction ?? "list") === "list" && !params.spaceId?.trim() && this.spaces.size === 0) {
      return {
        ok: true,
        spaceId: "",
        page: "",
        ownership: "user",
        revision: 0,
        tabs: [],
        note: "当前尚未打开 AI 浏览器空间",
      };
    }

    const sp = this.resolveSpace(params.spaceId);
    const label = params.page?.trim() || sp.activePage || "p1";
    const isUserActor = params.actor === "user";
    const reqAgentKey = params.agentKey?.trim() || undefined;

    const initialRevErr = this.checkExpectedRevision(sp, label, params.expectedRevision);
    if (initialRevErr) return initialRevErr;
    if (reqAgentKey && isReadOnlyBrowserAct(params)) {
      const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
      if (leaseErr) return leaseErr;
    }

    if (op === "pin") {
      const guardErr = this.checkFinishGuard(sp, label, isUserActor, params.actor, reqAgentKey);
      if (guardErr) return guardErr;
      const nextPinned = typeof params.pinned === "boolean" ? params.pinned : !sp.pinned;
      if (!isUserActor && sp.pinned && !nextPinned) {
        return { ok: false, code: "PIN_USER_ONLY", spaceId: sp.id, page: sp.activePage, ownership: sp.ownership, revision: sp.revision, pinned: true, hibernated: sp.hibernated, note: "已固定的空间仅支持用户手动取消固定" };
      }
      sp.pinned = nextPinned; sp.revision += 1; sp.updatedAt = this.now();
      this.emitSpaceChanged(sp);
      return { ok: true, spaceId: sp.id, page: sp.activePage, ownership: sp.ownership, revision: sp.revision, pinned: sp.pinned, hibernated: sp.hibernated, note: sp.pinned ? "已固定该浏览器空间，免受自动回收" : "已取消固定该浏览器空间" };
    }

    if (op === "hibernate") {
      const checkHibGuard = (): RpcResult<"browser.act"> | null => {
        if (sp.ownership === "agentHandoff" || sp.authBlackout) return { ok: false, code: "HANDOFF_PROTECTED", spaceId: sp.id, page: sp.activePage, ownership: sp.ownership, revision: sp.revision, hibernated: sp.hibernated, note: "等待人工验证的空间暂不可休眠" };
        if (isUserActor) return null;
        const baseErr = this.checkFinishGuard(sp, label, false, params.actor, reqAgentKey);
        if (baseErr) return baseErr;
        if (sp.pinned) return { ok: false, code: "PIN_PROTECTED", spaceId: sp.id, page: sp.activePage, ownership: sp.ownership, revision: sp.revision, pinned: true, hibernated: sp.hibernated, note: "已固定空间不可由 AI 休眠" };
        if (this.hasActiveStreamWatchers(sp)) return { ok: false, code: "WATCHER_PROTECTED", spaceId: sp.id, page: sp.activePage, ownership: sp.ownership, revision: sp.revision, hibernated: sp.hibernated, note: "有用户正在观看的空间不可由 AI 休眠" };
        return null;
      };
      const preHibErr = checkHibGuard();
      if (preHibErr) return preHibErr;
      this.enterSpaceOp(sp.id);
      try {
        return await this.withSpaceLocks(sp.id, sp.pages.map((p) => p.label), async () => {
          if (!this.spaces.has(sp.id)) throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
          const lockErr = this.checkExpectedRevision(sp, label, params.expectedRevision) ?? checkHibGuard();
          if (lockErr) return lockErr;
          this.hibernateSpace(sp, isUserActor ? "user_hibernate" : "agent_hibernate");
          return { ok: true, spaceId: sp.id, page: sp.activePage, ownership: sp.ownership, revision: sp.revision, pinned: sp.pinned, hibernated: true, hibernatedSpaceIds: [sp.id], note: "已休眠该浏览器空间并释放渲染内存，点击可随时恢复" };
        });
      } finally { this.leaveSpaceOp(sp.id); }
    }

    if (op === "finish") {
      const preErr = this.checkFinishGuard(sp, label, isUserActor, params.actor, reqAgentKey);
      if (preErr) return preErr;
      this.enterSpaceOp(sp.id);
      try {
        return await this.withSpaceLocks(sp.id, sp.pages.map((p) => p.label), async () => {
          if (!this.spaces.has(sp.id)) throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
          const revErr = this.checkExpectedRevision(sp, label, params.expectedRevision)
            ?? this.checkFinishGuard(sp, label, isUserActor, params.actor, reqAgentKey);
          if (revErr) return revErr;
          const disposition = params.disposition;
          const savedState = (params.saveState === true || disposition === "save_and_close") ? await this.captureSavedStateReceipt(sp) : undefined;
          if (isUserActor) return this.finishSpaceAndTeardown(sp, "user", label, disposition, savedState);
          const prevOwnership = sp.ownership;
          const keep = disposition === "destroy" || disposition === "save_and_close" ? new Set<string>() : disposition === "keep_for_user" ? new Set(params.keep?.length ? params.keep : [sp.activePage]) : new Set(params.keep ?? []);
          this.closeSpacePages(sp, sp.pages.filter((p) => p.openedBy !== "user" && !keep.has(p.label)));
          sp.pages = sp.pages.filter((p) => p.openedBy === "user" || keep.has(p.label));
          sp.cursor = undefined;
          if (sp.pages.length === 0) return this.finishSpaceAndTeardown(sp, "agent", label, disposition, savedState);
          sp.ownership = "user";
          sp.handoffOriginated = false;
          sp.ownerAgentId = undefined;
          sp.statusText = undefined;
          sp.handoffReason = undefined;
          for (const pg of sp.pages) { const s = sp.pool.get(pg.portalKey); if (s?.setCursorOverlay) s.setCursorOverlay(null); }
          sp.revision += 1;
          if (!sp.pages.some((p) => p.label === sp.activePage)) sp.activePage = sp.pages[0]!.label;
          await this.flushPendingViewport(sp);
          sp.updatedAt = this.now();
          this.emitSpaceFinishLogs(sp, "agent", sp.pages.length, prevOwnership);
          this.emitSpaceChanged(sp);
          return { ok: true, spaceId: sp.id, page: sp.activePage, ownership: "user", revision: sp.revision, spaceDestroyed: false, ...(savedState ? { savedState } : {}), note: "已结束本次 AI 浏览任务空间" };
        });
      } finally {
        this.leaveSpaceOp(sp.id);
      }
    }

    if (op === "handoff") {
      const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
      if (leaseErr) return leaseErr;
      if (!isUserActor && sp.ownership === "user") {
        const freezeErr = this.checkTakeoverFreeze(sp, label, params.actor);
        if (freezeErr) return freezeErr;
      }
      this.bindSpaceOwner(sp, reqAgentKey);
      const prevOwnership = sp.ownership;
      const reason = params.reason || "需要用户手动完成当前操作";
      const isPrivateAuthHandoff = Boolean(params.privateAuth || AUTH_HANDOFF_REASON_RE.test(reason));
      sp.ownership = "agentHandoff";
      sp.handoffOriginated = true;
      sp.handoffReason = reason;
      sp.statusText = isPrivateAuthHandoff ? "等待你完成私密登录/认证" : "等待你的操作";
      if (isPrivateAuthHandoff) {
        sp.authState = "needs_human";
        this.setSpaceAuthBlackout(sp, true);
      }
      this.clearSpaceCursors(sp);
      await this.flushPendingViewport(sp);
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.recordTimelineEntry(sp, {
        op: "handoff",
        page: sp.activePage,
        pageEpoch: sp.pages.find((p) => p.label === sp.activePage)?.documentGeneration ?? 1,
        startedAt: Date.now(),
        durationMs: 0,
        ok: true,
        ownership: sp.ownership,
        networkCount: 0,
        networkFailedCount: 0,
        networkSample: [],
        consoleErrors: [],
      });
      this.emitOwnershipTransitionLog("handoff", sp, prevOwnership, "agentHandoff", {
        actor: isUserActor ? "user" : "agent",
        reason: sp.handoffReason,
        privateAuth: isPrivateAuthHandoff,
      });
      this.emitSpaceChanged(sp);
      const curPg = sp.pages.find((p) => p.label === sp.activePage);
      return {
        ok: true,
        spaceId: sp.id,
        page: curPg?.label ?? label,
        portalId: sp.portalId,
        url: curPg?.url,
        title: curPg?.title,
        ownership: sp.ownership,
        authState: sp.authState,
        revision: sp.revision,
        ...(curPg ? { documentGeneration: curPg.documentGeneration } : {}),
        handoffReason: sp.handoffReason,
        note: sp.handoffReason,
      };
    }

    if (op === "takeover" && !isUserActor) {
      const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
      if (leaseErr) return leaseErr;
      return {
        ok: false,
        code: "USER_ONLY_OP",
        spaceId: sp.id,
        page: label,
        portalId: sp.portalId,
        ownership: sp.ownership,
        revision: sp.revision,
        note: "仅用户本人可发起接管（takeover）；Agent 如需人工协助请调用 handoff",
      };
    }

    if (op === "takeover") {
      const leaseErr = isUserActor ? null : this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
      if (leaseErr) return leaseErr;
      this.bindSpaceOwner(sp, reqAgentKey);
      const prev = sp.ownership;
      sp.ownership = "user";
      sp.handoffOriginated = prev === "agentHandoff";
      sp.handoffReason = undefined;
      sp.statusText = "已由你接管";
      sp.cursor = undefined;
      for (const pg of sp.pages) { const s = sp.pool.get(pg.portalKey); if (s?.setCursorOverlay) s.setCursorOverlay(null); }
      await this.flushPendingViewport(sp);
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.emitOwnershipTransitionLog("takeover", sp, prev, "user", { actor: isUserActor ? "user" : "agent" });
      this.emitSpaceChanged(sp);
      return { ok: true, spaceId: sp.id, page: label, portalId: sp.portalId, ownership: "user", revision: sp.revision, note: "已切换到用户手动接管模式" };
    }

    if (op === "resume") {
      const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
      if (leaseErr) return leaseErr;
      if ((sp.ownership === "user" || sp.ownership === "agentHandoff") && !isUserActor) {
        if (params.ownerDelegatedResume === true) {
          const delegated = await this.tryOwnerDelegatedResume(sp, label, reqAgentKey);
          if (!delegated.resumed) return delegated.err;
          const curPg = sp.pages.find((p) => p.label === label) ?? sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
          const curSess = curPg ? sp.pool.get(curPg.portalKey) : undefined;
          return this.attachOptionalSnapshot(
            {
              ok: true,
              spaceId: sp.id,
              page: curPg?.label ?? label,
              portalId: sp.portalId,
              ...(curPg?.url ? { url: curPg.url } : {}),
              ...(curPg?.title ? { title: curPg.title } : {}),
              ownership: "agentWorking",
              authState: sp.authState,
              revision: sp.revision,
              ...(curPg ? { documentGeneration: curPg.documentGeneration } : {}),
              note: "已按主人指令恢复 AI 操作权",
            },
            sp,
            curPg,
            curSess,
            params,
          );
        }
        return {
          ok: false,
          code: "TAKEN_OVER",
          spaceId: sp.id,
          page: label,
          portalId: sp.portalId,
          ownership: sp.ownership,
          revision: sp.revision,
          ...(sp.handoffReason ? { handoffReason: sp.handoffReason } : {}),
          note: "当前空间由用户接管或等待人工协助，仅可由用户主动交还控制权",
        };
      }
      const prevOwnership = sp.ownership;
      sp.ownership = "agentWorking";
      sp.handoffOriginated = false;
      sp.handoffReason = undefined;
      if (sp.authBlackout) {
        this.setSpaceAuthBlackout(sp, false);
        sp.authState = sp.browserContextId ? "anonymous" : "ready";
      }
      this.bindSpaceOwner(sp, reqAgentKey);
      sp.statusText = params.label || "已交还 AI 继续";
      sp.revision += 1;
      sp.updatedAt = Date.now();
      this.recordTimelineEntry(sp, {
        op: "resume",
        page: sp.activePage,
        pageEpoch: sp.pages.find((p) => p.label === sp.activePage)?.documentGeneration ?? 1,
        startedAt: Date.now(),
        durationMs: 0,
        ok: true,
        ownership: sp.ownership,
        networkCount: 0,
        networkFailedCount: 0,
        networkSample: [],
        consoleErrors: [],
      });
      this.emitOwnershipTransitionLog("resume", sp, prevOwnership, "agentWorking", { actor: isUserActor ? "user" : "agent" });
      this.emitSpaceChanged(sp);
      const resumedPg = sp.pages.find((p) => p.label === label) ?? sp.pages.find((p) => p.label === sp.activePage) ?? sp.pages[0];
      const resumedSess = resumedPg ? sp.pool.get(resumedPg.portalKey) : undefined;
      return this.attachOptionalSnapshot(
        {
          ok: true,
          spaceId: sp.id,
          page: resumedPg?.label ?? label,
          portalId: sp.portalId,
          ...(resumedPg?.url ? { url: resumedPg.url } : {}),
          ...(resumedPg?.title ? { title: resumedPg.title } : {}),
          ownership: "agentWorking",
          authState: sp.authState,
          revision: sp.revision,
          ...(resumedPg ? { documentGeneration: resumedPg.documentGeneration } : {}),
          note: "AI 已恢复操作权",
        },
        sp,
        resumedPg,
        resumedSess,
        params,
      );
    }

    if (op === "tabs") {
      const action = params.tabAction ?? "list";
      if (action === "list") {
        this.bindSpaceOwner(sp, reqAgentKey);
        return {
          ok: true,
          spaceId: sp.id,
          page: sp.activePage,
          portalId: sp.portalId,
          ownership: sp.ownership,
          revision: sp.revision,
          tabs: this.summarizeSpace(sp).pages,
        };
      }

      if (!isUserActor) {
        const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
        if (leaseErr) return leaseErr;
        const freezeErr = this.checkTakeoverFreeze(sp, label, params.actor);
        if (freezeErr) return freezeErr;
      }

      if (action === "close") {
        const want = params.page?.trim() || params.target?.trim() || sp.activePage;
        const preHit = sp.pages.find((p) => p.label === want || p.targetId === want);
        const closeLockLabel = preHit?.label ?? (want || sp.activePage || "p1");
        return this.withPageWriteLock(sp.id, closeLockLabel, async () => {
          if (!this.spaces.has(sp.id)) {
            throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
          }
          const revErr = this.checkExpectedRevision(sp, closeLockLabel, params.expectedRevision);
          if (revErr) return revErr;
          if (!isUserActor) {
            const leaseErr = this.checkLeaseConflict(sp, closeLockLabel, params.actor, reqAgentKey);
            if (leaseErr) return leaseErr;
            const freezeErr = this.checkTakeoverFreeze(sp, closeLockLabel, params.actor);
            if (freezeErr) return freezeErr;
          }
          const hit = sp.pages.find((p) => p.label === want || p.targetId === want);
          if (hit) {
            this.bindSpaceOwner(sp, reqAgentKey);
            const hitSess = sp.pool.get(hit.portalKey);
            if (hitSess && typeof hitSess.setCursorOverlay === "function") hitSess.setCursorOverlay(null);
            hit.unsubNet?.();
            sp.pool.close(hit.portalKey);
            sp.pages = sp.pages.filter((p) => p !== hit);
            if (sp.pages.length === 0) {
              this.teardownSpace(sp, "last_tab_closed");
              return {
                ok: true,
                spaceId: sp.id,
                page: hit.label,
                portalId: sp.portalId,
                ownership: sp.ownership,
                revision: sp.revision,
                tabs: [],
              };
            }
            if (sp.activePage === hit.label) {
              sp.activePage = sp.pages[sp.pages.length - 1]?.label ?? "p1";
              this.clearSpaceCursors(sp);
              sp.lastPreviewDataUrl = undefined;
              sp.lastPreviewAt = undefined;
            }
            sp.revision += 1;
            sp.updatedAt = Date.now();
            this.emitSpaceChanged(sp);
          }
          return {
            ok: true,
            spaceId: sp.id,
            page: sp.activePage,
            portalId: sp.portalId,
            ownership: sp.ownership,
            revision: sp.revision,
            tabs: this.summarizeSpace(sp).pages,
          };
        });
      }

      return this.withPageWriteLock(sp.id, "__tabs__", async () => {
        if (!this.spaces.has(sp.id)) {
          throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
        }
        const revErr = this.checkExpectedRevision(sp, label, params.expectedRevision);
        if (revErr) return revErr;
        if (!isUserActor) {
          const leaseErr = this.checkLeaseConflict(sp, label, params.actor, reqAgentKey);
          if (leaseErr) return leaseErr;
          const freezeErr = this.checkTakeoverFreeze(sp, label, params.actor);
          if (freezeErr) return freezeErr;
        }

        this.bindSpaceOwner(sp, reqAgentKey);
        try {
          if (action === "open") {
            const nextLabel = params.page?.trim() || `p${sp.nextPageNum++}`;
            const targetUrl = params.url?.trim() || "about:blank";
            if (!isUserActor && sp.ownership === "agentWorking") {
              this.refreshWorkingCursor(sp, undefined, { op: "open", label: params.label || "打开新页签" });
            } else {
              this.clearSpaceCursors(sp);
            }
            const { page: npg, sess } = await this.ensurePage(
              sp,
              nextLabel,
              targetUrl,
              isUserActor ? "user" : "agent",
            );
            if (typeof sp.pool.activateTarget === "function") {
              await sp.pool.activateTarget(npg.targetId);
            }
            if (typeof sess.bringToFront === "function") {
              await sess.bringToFront();
            }
            await this.applySpaceViewportToSession(sp, sess);
            if (!isUserActor && sp.ownership === "agentWorking") {
              sp.statusText = params.label || `已打开 ${npg.title || npg.url}`;
              this.refreshWorkingCursor(sp, sess, { op: "open", label: sp.statusText });
            } else {
              this.clearSpaceCursors(sp);
            }
            sp.revision += 1;
            sp.updatedAt = Date.now();
            this.captureThumbnailAsync(sp, sess);
            this.emitSpaceChanged(sp);
            return {
              ok: true,
              spaceId: sp.id,
              page: npg.label,
              targetId: npg.targetId,
              portalId: sp.portalId,
              url: npg.url,
              title: npg.title,
              ownership: sp.ownership,
              revision: sp.revision,
              documentGeneration: npg.documentGeneration,
              tabs: this.summarizeSpace(sp).pages,
            };
          }
          if (action === "switch") {
            const want = params.page?.trim() || params.target?.trim();
            const hit = sp.pages.find((p) => p.label === want || p.targetId === want);
            if (!hit) throw makeEngineError("not_found", `未找到页签：${want ?? ""}`);
            sp.activePage = hit.label;
            hit.lastUsedAt = this.now();
            const sess = sp.pool.get(hit.portalKey);
            if (!isUserActor && sp.ownership === "agentWorking") {
              sp.statusText = params.label || `切换页签 ${hit.label}`;
              this.refreshWorkingCursor(sp, sess, { op: "tabs", label: sp.statusText });
            } else {
              this.clearSpaceCursors(sp);
            }
            sp.revision += 1;
            sp.updatedAt = Date.now();
            if (sess) {
              if (typeof sp.pool.activateTarget === "function") {
                await sp.pool.activateTarget(hit.targetId);
              }
              if (typeof sess.bringToFront === "function") {
                await sess.bringToFront();
              }
              await this.applySpaceViewportToSession(sp, sess);
              this.captureThumbnailAsync(sp, sess);
            }
            this.emitSpaceChanged(sp);
            if (sess && typeof sess.captureOnce === "function") {
              void sess.captureOnce(true).catch(() => {});
            }
            return this.attachOptionalSnapshot(
              {
                ok: true,
                spaceId: sp.id,
                page: hit.label,
                targetId: hit.targetId,
                portalId: sp.portalId,
                url: sess?.url ?? hit.url,
                title: sess?.title ?? hit.title,
                ownership: sp.ownership,
                revision: sp.revision,
                documentGeneration: hit.documentGeneration,
                tabs: this.summarizeSpace(sp).pages,
              },
              sp,
              hit,
              sess,
              params,
            );
          }
          return {
            ok: true,
            spaceId: sp.id,
            page: sp.activePage,
            portalId: sp.portalId,
            ownership: sp.ownership,
            revision: sp.revision,
            tabs: this.summarizeSpace(sp).pages,
          };
        } catch (err) {
          if (this.spaces.has(sp.id) && this.hasAnySessionCursor(sp)) {
            this.clearSpaceCursors(sp);
            sp.updatedAt = Date.now();
            this.emitSpaceChanged(sp);
          }
          throw err;
        }
      });
    }

    const pg = sp.pages.find((p) => p.label === label) ?? sp.pages[0];
    const sess = pg ? sp.pool.get(pg.portalKey) : undefined;
    if (!pg || !sess) {
      throw makeEngineError("not_found", `页面 ${sp.id}/${label} 尚未打开，请先执行 open`);
    }

    const isReadOnly = isReadOnlyBrowserAct(params);

    if (!isReadOnly) {
      const leaseErr = this.checkLeaseConflict(sp, pg.label, params.actor, reqAgentKey, pg, sess);
      if (leaseErr) return leaseErr;
      if (!isUserActor && sp.ownership !== "agentWorking" && params.ownerDelegatedResume === true) {
        const delegated = await this.tryOwnerDelegatedResume(sp, pg.label, reqAgentKey, sess);
        if (!delegated.resumed) return delegated.err;
      }
      const freezeErr = this.checkTakeoverFreeze(sp, pg.label, params.actor, pg, sess);
      if (freezeErr) return freezeErr;
    }

    const runPageOp = async (curPg: ManagedPage, curSess: CdpSession): Promise<RpcResult<"browser.act">> => {
      if (op === "popout") {
        const pop = await sp.pool.popoutUrl(curSess.url);
        sp.headed = pop.launched;
        this.emitSpaceChanged(sp);
        return {
          ok: pop.launched,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          note: pop.note,
        };
      }

      if (op === "import_cookies") {
        if (!isUserActor) {
          throw makeEngineError("forbidden", "仅用户操作允许导入浏览器登录态 Cookie");
        }
        const rawCookies = Array.isArray(params.cookies) ? params.cookies : [];
        const cookieScopeKey = sp.browserContextId ? `ephemeral:${sp.browserContextId}` : `profile:${sp.profileId || "default"}`;
        const profileDigestMap =
          typeof sp.pool.getCookieDigestMap === "function"
            ? sp.pool.getCookieDigestMap(cookieScopeKey)
            : undefined;
        let setRes: number | { applied: number; rejected: number; domains?: number; unchanged?: number; chunks?: number };
        try {
          setRes = await curSess.setCookies(
            rawCookies,
            profileDigestMap ? { profileDigestMap } : {},
          );
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = scrubCookieValuesFromText(rawMsg, rawCookies);
          const code = (err as { code?: string })?.code;
          throw code ? makeEngineError(code, safeMsg) : new Error(safeMsg);
        }
        const appliedDelta = typeof setRes === "number" ? setRes : (setRes?.applied ?? 0);
        const rejected = typeof setRes === "number" ? 0 : (setRes?.rejected ?? 0);
        const unchanged = typeof setRes === "number" ? 0 : (setRes?.unchanged ?? 0);
        const applied = appliedDelta + unchanged;
        const chunks = typeof setRes === "number" ? (appliedDelta > 0 ? 1 : 0) : (setRes?.chunks ?? (appliedDelta > 0 ? 1 : 0));
        const domains =
          typeof setRes === "object" && setRes !== null && typeof setRes.domains === "number"
            ? setRes.domains
            : countDistinctCookieDomains(rawCookies);
        const srcLabel = params.sourceLabel?.trim();
        if (srcLabel && applied > 0) {
          sp.profileLabel = srcLabel.includes("登录态") ? srcLabel : `${srcLabel} 登录态`;
          sp.revision += 1;
          sp.updatedAt = Date.now();
          this.emitSpaceChanged(sp);
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          profileId: sp.profileId,
          profileLabel: sp.profileLabel,
          documentGeneration: curPg.documentGeneration,
          applied,
          appliedDelta,
          rejected,
          unchanged,
          chunks,
          domains,
          note:
            appliedDelta === 0 && unchanged > 0 && rejected === 0
              ? `Cookie 均无变化（已跳过 ${unchanged} 条重复写入）`
              : rejected > 0
                ? `已导入 ${applied} 条 Cookie（${domains} 个站点，跳过 ${rejected} 条无效项${unchanged > 0 ? `，未变化 ${unchanged} 条` : ""}）`
                : `已导入 ${applied} 条 Cookie（${domains} 个站点${unchanged > 0 ? `，未变化 ${unchanged} 条` : ""}）`,
        } as RpcResult<"browser.act"> & { applied: number; appliedDelta: number; rejected: number; unchanged: number; chunks: number; domains: number };
      }

      if (op === "navigate") {
        const targetUrl = params.url?.trim();
        if (!targetUrl) throw new Error("navigate 需要提供 url");
        if (sp.ownership === "agentWorking" && params.actor !== "user") {
          this.refreshWorkingCursor(sp, curSess, { op: "navigate", label: params.label || "正在导航" });
        } else {
          this.clearSpaceCursors(sp);
        }
        const fastNav = params.fastOpen === true;
        const nav = await curSess.navigateTo(targetUrl, params.timeoutMs ?? 15_000, { fastOpen: fastNav });
        this.bumpPageGeneration(curPg, nav.url, nav.title || nav.url);
        sp.statusText = params.label || `导航到 ${curPg.title || curPg.url}`;
        if (sp.ownership === "agentWorking" && params.actor !== "user") {
          this.refreshWorkingCursor(sp, curSess, { op: "navigate", label: sp.statusText });
        }
        sp.updatedAt = Date.now();
        if (!fastNav) this.captureThumbnailAsync(sp, curSess);
        this.emitSpaceChanged(sp);
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: curPg.label,
            targetId: curPg.targetId,
            portalId: sp.portalId,
            url: curPg.url,
            title: curPg.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      if (op === "reload") {
        if (sp.ownership === "agentWorking" && params.actor !== "user") {
          this.refreshWorkingCursor(sp, curSess, { op: "reload", label: params.label || "刷新页面" });
        } else {
          this.clearSpaceCursors(sp);
        }
        const fastNav = params.fastOpen === true;
        const nav = await curSess.reload(params.timeoutMs ?? 15_000, { fastOpen: fastNav });
        this.bumpPageGeneration(curPg, nav.url, nav.title || nav.url);
        sp.statusText = params.label || `刷新 ${curPg.title || curPg.url}`;
        if (sp.ownership === "agentWorking" && params.actor !== "user") {
          this.refreshWorkingCursor(sp, curSess, { op: "reload", label: sp.statusText });
        }
        sp.updatedAt = Date.now();
        if (!fastNav) this.captureThumbnailAsync(sp, curSess);
        this.emitSpaceChanged(sp);
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curPg.url,
            title: curPg.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      if (op === "back" || op === "forward") {
        const navLabel = params.label || (op === "back" ? "后退" : "前进");
        if (sp.ownership === "agentWorking" && params.actor !== "user") {
          this.refreshWorkingCursor(sp, curSess, { op, label: navLabel });
        } else {
          this.clearSpaceCursors(sp);
        }
        const fastNav = params.fastOpen === true;
        const nav = await curSess.goBackOrForward(op, 10_000, { fastOpen: fastNav });
        this.bumpPageGeneration(curPg, nav.url, nav.title || nav.url);
        sp.statusText = navLabel;
        if (sp.ownership === "agentWorking" && params.actor !== "user") {
          this.refreshWorkingCursor(sp, curSess, { op, label: navLabel });
        }
        sp.updatedAt = Date.now();
        if (!fastNav) this.captureThumbnailAsync(sp, curSess);
        this.emitSpaceChanged(sp);
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curPg.url,
            title: curPg.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      if (op === "net_list" || op === "net_clear" || op === "net_body") {
        const action = op === "net_clear" ? "clear" : op === "net_body" ? "body" : "list";
        const netRes = await this.inspectNetwork({
          spaceId: sp.id,
          page: curPg.label,
          action,
          requestId: params.requestId,
          filter: params.filter,
          resourceTypes: params.resourceTypes,
          method: params.method,
          status: params.status,
          hasPostData: params.hasPostData,
          limit: params.limit,
          ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
          ...(params.saveAs !== undefined ? { saveAs: params.saveAs } : {}),
        });
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          requests: netRes.requests,
          ...(netRes.totalBuffered !== undefined ? { totalBuffered: netRes.totalBuffered } : {}),
          ...(netRes.truncated !== undefined ? { truncated: netRes.truncated } : {}),
          networkBody: netRes.body,
        };
      }

      if (op === "net_wait") {
        const filter = params.filter?.trim() || params.url?.trim() || params.target?.trim() || "";
        if (!filter) throw new Error("net_wait 需要提供 URL 匹配词或通配符");
        const waited = await curSess.waitForResponse(filter, {
          includeBuffered: params.includeBuffered !== false,
          status: params.expect?.status,
          timeoutMs: params.timeoutMs ?? 12_000,
          includeBody: params.includeBody !== false,
        });
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          response: {
            ok: (waited.entry.status ?? 0) >= 200 && (waited.entry.status ?? 0) < 400,
            status: waited.entry.status ?? 0,
            statusText: waited.entry.statusText ?? "",
            url: waited.entry.url,
            headers: waited.entry.responseHeaders ?? {},
            body: waited.body?.body ?? "",
            fromCache: waited.entry.fromCache,
            requestId: waited.entry.requestId,
            ...(waited.body?.json !== undefined ? { json: waited.body.json } : {}),
          },
          networkBody: waited.body,
        };
      }

      if (op === "dialog") {
        await curSess.handleDialog(params.accept !== false, params.promptText);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
        };
      }

      if (op === "upload") {
        if (!params.target || !params.files?.length) throw new Error("upload 需要 target 和 files 绝对路径");
        const staleErr = await this.checkStaleRef(sp, curPg, curSess, params);
        if (staleErr) return staleErr;
        const target = params.target.trim();
        const loc =
          typeof curSess.evalJson === "function"
            ? await curSess
                .evalJson<ElementLocateResult>(
                  `(${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(target)}, false)`,
                )
                .catch(() => null)
            : null;
        let emittedUploadCursor = false;
        const uploadLabel = params.label || `上传文件 ${loc?.label || target}`.trim();
        if (
          loc?.found &&
          typeof loc.x === "number" &&
          typeof loc.y === "number" &&
          (loc.box ? loc.box.width > 0 || loc.box.height > 0 : loc.x > 0 || loc.y > 0)
        ) {
          this.recordCursorOverlay(sp, curSess, {
            x: loc.x,
            y: loc.y,
            viewportW: loc.viewportW ?? curSess.viewportW,
            viewportH: loc.viewportH ?? curSess.viewportH,
            ...(loc.box ? { box: loc.box } : {}),
            label: uploadLabel,
            op: "upload",
          });
          emittedUploadCursor = true;
        }
        const needsHelperResolve =
          isRefTarget(target) ||
          /^(?:text=|loc=|xpath=|css=)/i.test(target) ||
          /:(?:has-text|text-is)\(|>>\s*nth=/i.test(target);
        if (needsHelperResolve && typeof curSess.rawCdp === "function") {
          const evalRes = await curSess.rawCdp("Runtime.evaluate", {
            expression: `(${buildPageHelperBootstrap()}).resolveSelector(${JSON.stringify(target)})`,
            returnByValue: false,
          });
          const objectId = typeof evalRes?.result?.objectId === "string" ? evalRes.result.objectId : "";
          if (!objectId) {
            throw new Error(`未找到文件上传控件：${params.target}`);
          }
          try {
            const described = await curSess.rawCdp("DOM.describeNode", { objectId }).catch(() => null);
            const backendNodeId = Number(described?.node?.backendNodeId ?? 0);
            if (backendNodeId > 0) {
              await curSess.rawCdp("DOM.setFileInputFiles", { backendNodeId, files: params.files });
            } else {
              await curSess.rawCdp("DOM.getDocument", { depth: 0 }).catch(() => {});
              const requested = await curSess.rawCdp("DOM.requestNode", { objectId });
              const nodeId = Number(requested?.nodeId ?? 0);
              if (!nodeId) throw new Error(`未找到文件上传控件：${params.target}`);
              await curSess.rawCdp("DOM.setFileInputFiles", { nodeId, files: params.files });
            }
          } finally {
            void curSess.rawCdp("Runtime.releaseObject", { objectId }).catch(() => {});
          }
        } else {
          await curSess.setFileInputFiles(params.target, params.files);
        }
        if (!emittedUploadCursor) {
          const fx = sp.cursor?.x ?? Math.round((curSess.viewportW || 1280) / 2);
          const fy = sp.cursor?.y ?? Math.round((curSess.viewportH || 820) / 2);
          this.recordCursorOverlay(sp, curSess, {
            x: fx,
            y: fy,
            viewportW: curSess.viewportW,
            viewportH: curSess.viewportH,
            label: uploadLabel,
            op: "upload",
          });
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          ...(sp.cursor ? { cursor: sp.cursor } : {}),
        };
      }

      if (op === "screenshot") {
        let clip: { x: number; y: number; width: number; height: number; scale?: number } | undefined;
        if (params.clip) {
          const { x, y, width, height, scale } = params.clip;
          if (
            !Number.isFinite(x) ||
            !Number.isFinite(y) ||
            !Number.isFinite(width) ||
            !Number.isFinite(height) ||
            width <= 0 ||
            height <= 0
          ) {
            throw new Error("screenshot clip 需要有效的 x, y, width (>0), height (>0)");
          }
          clip = {
            x,
            y,
            width,
            height,
            ...(typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? { scale } : {}),
          };
        }
        const shotFormat: "png" | "jpeg" = params.format === "jpeg" ? "jpeg" : "png";
        const b64 =
          typeof curSess.captureScreenshot === "function"
            ? await curSess.captureScreenshot({
                format: shotFormat,
                ...(params.quality !== undefined ? { quality: params.quality } : {}),
                ...(params.fullPage !== undefined ? { fullPage: params.fullPage } : {}),
                ...(clip ? { clip } : {}),
              })
            : await curSess.capturePng({
                ...(params.fullPage !== undefined ? { fullPage: params.fullPage } : {}),
                ...(clip ? { clip } : {}),
              });
        let savedPath: string | undefined;
        if (params.path) {
          if (!isAbsolute(params.path)) throw new Error("screenshot path 必须是绝对路径");
          mkdirSync(dirname(params.path), { recursive: true });
          writeFileSync(params.path, Buffer.from(b64, "base64"));
          savedPath = params.path;
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          ...(savedPath ? { screenshotPath: savedPath } : { screenshotBase64: b64 }),
        };
      }

      if (op === "visual_tags") {
        const rawPngB64 = await this.captureSessionPngBase64(curSess);
        const { rgba, width, height } = decodePngToRgba(Buffer.from(rawPngB64, "base64"));
        const evidence = buildVisualEvidence(rgba, width, height);
        const prevEvidence =
          (params.baselineDigest ? curPg.visualEvidenceByDigest?.get(params.baselineDigest) : undefined) ??
          curPg.lastVisualEvidence;
        const visualDiff = compareVisualEvidence(prevEvidence, evidence);
        this.storePageVisualEvidence(curPg, evidence);
        const { tags, boxes } = detectContrastLandmarks(rgba, width, height);
        const rendered = renderLandmarkTagsOnRgba(rgba, width, height, tags, {
          outline: params.outline !== false,
          boxes,
        });
        let savedPath: string | undefined;
        if (params.path) {
          if (!isAbsolute(params.path)) throw new Error("visual_tags path 必须是绝对路径");
          mkdirSync(dirname(params.path), { recursive: true });
          writeFileSync(params.path, rendered.pngBuffer);
          savedPath = params.path;
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          visualTags: tags,
          visualDiff,
          ...(savedPath ? { screenshotPath: savedPath } : {}),
          screenshotBase64: rendered.pngBase64,
          note: `已标注 ${tags.length} 个视觉地标（0..1000 归一化坐标，outline=${params.outline !== false}）`,
        };
      }

      const resolveActionPoint = (
        rawXInput: unknown,
        rawYInput: unknown,
      ): { x: number; y: number; coordSpace: "css" | "norm1000"; outOfBounds: boolean } => {
        const rawX = coerceFiniteNumber(rawXInput);
        const rawY = coerceFiniteNumber(rawYInput);
        if (rawX === undefined || rawY === undefined) {
          throw makeEngineError("bad_request", `无效坐标 (${String(rawXInput)}, ${String(rawYInput)})：x 和 y 必须为有限数值`);
        }
        const vw = Math.max(1, Math.round(curSess.viewportW || 1280));
        const vh = Math.max(1, Math.round(curSess.viewportH || 720));
        if (params.coordSpace === "norm1000") {
          const clampedNx = Math.max(0, Math.min(NORMALIZED_COORD_MAX, rawX));
          const clampedNy = Math.max(0, Math.min(NORMALIZED_COORD_MAX, rawY));
          const px = Math.min(vw - 1, Math.max(0, Math.round((clampedNx / NORMALIZED_COORD_MAX) * vw)));
          const py = Math.min(vh - 1, Math.max(0, Math.round((clampedNy / NORMALIZED_COORD_MAX) * vh)));
          return {
            x: px,
            y: py,
            coordSpace: "norm1000",
            outOfBounds: rawX < 0 || rawX > NORMALIZED_COORD_MAX || rawY < 0 || rawY > NORMALIZED_COORD_MAX,
          };
        }
        const outOfBounds = rawX < 0 || rawY < 0 || rawX >= vw || rawY >= vh;
        return {
          x: Math.min(vw - 1, Math.max(0, Math.round(rawX))),
          y: Math.min(vh - 1, Math.max(0, Math.round(rawY))),
          coordSpace: "css",
          outOfBounds,
        };
      };

      if (op === "visual_diff") {
        const rawPngB64 = await this.captureSessionPngBase64(curSess);
        const { rgba, width, height } = decodePngToRgba(Buffer.from(rawPngB64, "base64"));
        const evidence = buildVisualEvidence(rgba, width, height);
        const requestedDigest = params.baselineDigest?.trim() || undefined;
        const matchedBaseline = requestedDigest ? curPg.visualEvidenceByDigest?.get(requestedDigest) : undefined;
        const baseline = matchedBaseline ?? (!requestedDigest ? curPg.lastVisualEvidence : undefined);
        let point0To1000: { x: number; y: number } | undefined;
        if (params.x !== undefined || params.y !== undefined) {
          if (params.x === undefined || params.y === undefined) {
            throw makeEngineError("bad_request", "visual_diff 指定目标点时需要同时提供 x 和 y 坐标");
          }
          const pt = resolveActionPoint(params.x, params.y);
          const vw = Math.max(1, Math.round(curSess.viewportW || 1280));
          const vh = Math.max(1, Math.round(curSess.viewportH || 720));
          point0To1000 =
            pt.coordSpace === "norm1000"
              ? {
                  x: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round(params.x))),
                  y: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round(params.y))),
                }
              : {
                  x: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round((pt.x / vw) * NORMALIZED_COORD_MAX))),
                  y: Math.max(0, Math.min(NORMALIZED_COORD_MAX, Math.round((pt.y / vh) * NORMALIZED_COORD_MAX))),
                };
        }
        let visualDiff = compareVisualEvidence(baseline, evidence, point0To1000);
        if (requestedDigest && !matchedBaseline) {
          const same = evidence.digest === requestedDigest;
          visualDiff = {
            changed: !same,
            relevant: !same,
            bodyChanged: !same,
            targetChanged: false,
            changedRatio: same ? 0 : 1,
            digest: evidence.digest,
            baselineDigest: requestedDigest,
          };
        }
        this.storePageVisualEvidence(curPg, evidence);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          visualDiff,
        };
      }

      if (op === "eval") {
        const expr = params.expression?.trim() || params.value?.trim();
        if (!expr) throw new Error("eval 需要提供 expression");
        const val = await curSess.evalJson(expr, params.timeoutMs ?? CDP_EVAL_DEFAULT_TIMEOUT_MS);
        if (!params.readOnly) {
          await curSess.refreshNavState();
          this.observePageUrl(curPg, curSess.url, curSess.title);
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          value: val,
        };
      }

      if (op === "fetch") {
        const targetUrl = params.url?.trim();
        if (!targetUrl) throw new Error("fetch 需要提供 url");
        const extraFetch = params as typeof params & FetchExtraOptions;
        const limit = clampMaxBodyBytes(params.maxBytes);
        const saveAsRaw = typeof params.saveAs === "string" ? params.saveAs.trim() : "";
        if (params.saveAs !== undefined && (!saveAsRaw || !isAbsolute(saveAsRaw))) {
          throw new Error("fetch saveAs 必须是绝对路径");
        }
        const fetchInit: Record<string, unknown> = {
          method: params.method || "GET",
          headers: params.headers || {},
          credentials: extraFetch.credentials ?? "include",
          ...(params.body !== undefined ? { body: params.body } : {}),
          ...(extraFetch.mode !== undefined ? { mode: extraFetch.mode } : {}),
          ...(extraFetch.redirect !== undefined ? { redirect: extraFetch.redirect } : {}),
          ...(extraFetch.cache !== undefined ? { cache: extraFetch.cache } : {}),
          ...(extraFetch.referrer !== undefined ? { referrer: extraFetch.referrer } : {}),
          ...(extraFetch.referrerPolicy !== undefined ? { referrerPolicy: extraFetch.referrerPolicy } : {}),
        };
        const timeoutMs = params.timeoutMs ?? (saveAsRaw ? 30_000 : 15_000);
        if (saveAsRaw) {
          const fetchArgs = JSON.stringify({ url: targetUrl, init: fetchInit, timeoutMs });
          const raw = await curSess.evalJson<{
            ok: boolean;
            status: number;
            statusText: string;
            url: string;
            headers: Record<string, string>;
            b64: string;
            bytes: number;
          }>(
            `(async function(cfg){
              var ctl = typeof AbortController === 'function' ? new AbortController() : null;
              var t = ctl ? setTimeout(function(){ ctl.abort(); }, Math.max(1000, Math.min(120000, cfg.timeoutMs || 30000))) : null;
              try {
                var init = Object.assign({}, cfg.init, ctl ? { signal: ctl.signal } : {});
                var r = await fetch(cfg.url, init);
                var hdrs = {};
                r.headers.forEach(function(v, k){ hdrs[k] = v; });
                var buf = new Uint8Array(await r.arrayBuffer());
                var bin = '';
                var CH = 0x8000;
                for (var i = 0; i < buf.length; i += CH) {
                  bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
                }
                return { ok: r.ok, status: r.status, statusText: r.statusText, url: r.url, headers: hdrs, b64: btoa(bin), bytes: buf.length };
              } finally {
                if (t) clearTimeout(t);
              }
            })(${fetchArgs})`,
            timeoutMs + 5_000,
          );
          mkdirSync(dirname(saveAsRaw), { recursive: true });
          const fullBuf = Buffer.from(raw?.b64 ?? "", "base64");
          writeFileSync(saveAsRaw, fullBuf);
          const fullText = fullBuf.toString("utf8");
          const truncated = fullText.length > limit;
          const body = truncated ? fullText.slice(0, limit) : fullText;
          let json: unknown = undefined;
          if (!truncated) {
            const trimmed = body.trim();
            if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
              try {
                json = JSON.parse(trimmed);
              } catch {
                // plain text or binary
              }
            }
          }
          return {
            ok: Boolean(raw?.ok),
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            response: {
              ok: Boolean(raw?.ok),
              status: raw?.status ?? 0,
              statusText: raw?.statusText ?? "",
              url: raw?.url ?? targetUrl,
              headers: raw?.headers ?? {},
              body,
              ...(truncated ? { truncated: true } : {}),
              savedPath: saveAsRaw,
              ...(json !== undefined ? { json } : {}),
            },
          };
        }
        const fetchArgs = JSON.stringify({
          url: targetUrl,
          init: fetchInit,
          maxChars: limit,
        });
        const res = await curSess.evalJson<{
          ok: boolean;
          status: number;
          statusText: string;
          url: string;
          headers: Record<string, string>;
          body: string;
          truncated?: boolean;
        }>(
          `(async function(cfg){
            var r = await fetch(cfg.url, cfg.init);
            var hdrs = {};
            r.headers.forEach(function(v, k){ hdrs[k] = v; });
            var txt = await r.text();
            var truncated = txt.length > cfg.maxChars;
            return {
              ok: r.ok,
              status: r.status,
              statusText: r.statusText,
              url: r.url,
              headers: hdrs,
              body: truncated ? txt.slice(0, cfg.maxChars) : txt,
              truncated: truncated
            };
          })(${fetchArgs})`,
          timeoutMs,
        );
        const rawBody = typeof res?.body === "string" ? res.body : "";
        const truncated = Boolean(res?.truncated) || rawBody.length > limit;
        const body = rawBody.length > limit ? rawBody.slice(0, limit) : rawBody;
        let json: unknown = undefined;
        if (!truncated) {
          const trimmed = body.trim();
          if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
            try {
              json = JSON.parse(trimmed);
            } catch {
              // plain text
            }
          }
        }
        return {
          ok: Boolean(res?.ok),
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          response: {
            ok: Boolean(res?.ok),
            status: res?.status ?? 0,
            statusText: res?.statusText ?? "",
            url: res?.url ?? targetUrl,
            headers: res?.headers ?? {},
            body,
            ...(truncated ? { truncated: true } : {}),
            ...(json !== undefined ? { json } : {}),
          },
        };
      }

      if (op === "cdp") {
        if (!params.cdpMethod?.trim()) throw new Error("cdp 需要提供 cdpMethod");
        const val = await curSess.rawCdp(params.cdpMethod.trim(), params.cdpParams ?? {}, params.timeoutMs ?? 15_000);
        this.raiseReferenceFloor(curPg);
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          value: val,
        };
      }

      const readSnapshot = (autoDiff = true): Promise<RpcResult<"browser.act">> =>
        this.captureSnapshotForPage(sp, curPg, curSess, params, { autoDiff });
      if (op === "snapshot") return readSnapshot(true);

      if (op === "describe") {
        const target = params.target?.trim();
        if (!target) throw new Error("describe 需要提供 target（如 @e7 或选择器）");
        const desc = await curSess.evalJson<Record<string, unknown>>(
          `(${buildPageHelperBootstrap()}).describeTarget(${JSON.stringify(target)})`,
        );
        return {
          ok: Boolean(desc?.found),
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          value: desc,
          ...(desc?.found ? {} : { code: desc?.ambiguous ? "AMBIGUOUS_TARGET" : "not_found", note: String(desc?.error || "未找到目标元素") }),
        };
      }

      if (op === "timeline") {
        const limit = Math.max(1, Math.min(MAX_TIMELINE_ENTRIES, params.limit ?? 50));
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          timeline: sp.timeline.slice(-limit),
        };
      }

      if (op === "wait") {
        const kind = params.waitKind ?? (params.filter ? "response" : params.url ? "url" : params.target ? "selector" : params.expression ? "function" : "timeout");
        const requestedWaitMs =
          coerceFiniteNumber(params.durationMs) ??
          coerceFiniteNumber(params.ms) ??
          coerceFiniteNumber(params.timeoutMs) ??
          DEFAULT_WAIT_TIMEOUT_MS;
        const timeoutMs = Math.max(MIN_WAIT_MS, Math.min(MAX_WAIT_TIMEOUT_MS, Math.round(requestedWaitMs)));
        if (kind === "timeout") {
          await delay(Math.min(timeoutMs, MAX_WAIT_SLEEP_MS));
        } else if (kind === "load") {
          const wantState: BrowserLoadState =
            params.loadState === "domcontentloaded" || params.loadState === "networkidle"
              ? params.loadState
              : "load";
          if (typeof curSess.waitForLoadState === "function") {
            await curSess.waitForLoadState(wantState, timeoutMs);
          } else {
            await curSess.waitForLoadSignal(timeoutMs);
          }
          await curSess.refreshNavState();
        } else if (kind === "response") {
          const filter = params.filter || params.url || params.target || "";
          return this.act({ ...params, op: "net_wait", filter, timeoutMs });
        } else if (kind === "url") {
          const want = params.url || params.filter || params.target || "";
          const deadline = Date.now() + timeoutMs;
          let matched = false;
          while (Date.now() < deadline && this.spaces.has(sp.id) && !curSess.closed) {
            await curSess.refreshNavState();
            if (curSess.url.toLowerCase().includes(want.toLowerCase())) {
              matched = true;
              break;
            }
            await delay(150);
          }
          if (!matched) throw new Error(`等待 URL 包含 "${want}" 超时（当前：${curSess.url}）`);
        } else if (kind === "selector") {
          const sel = params.target || "";
          const deadline = Date.now() + timeoutMs;
          let matched = false;
          while (Date.now() < deadline && this.spaces.has(sp.id) && !curSess.closed) {
            const hit = await curSess.evalJson<boolean>(
              `(function(){ var r = (${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(sel)}, false); return Boolean(r.found || r.ambiguous); })()`,
            );
            if (hit) {
              matched = true;
              break;
            }
            await delay(180);
          }
          if (!matched) throw new Error(`等待元素 "${sel}" 超时`);
        } else if (kind === "function") {
          const expr = params.expression || params.value || "false";
          const rawPolling = (params as { pollingMs?: number }).pollingMs;
          const pollMs =
            typeof rawPolling === "number" && Number.isFinite(rawPolling)
              ? Math.max(25, Math.min(5_000, Math.round(rawPolling)))
              : 200;
          const deadline = Date.now() + timeoutMs;
          let matched = false;
          while (Date.now() < deadline && this.spaces.has(sp.id) && !curSess.closed) {
            const ok = await curSess.evalJson<unknown>(expr).catch(() => false);
            if (ok) {
              matched = true;
              break;
            }
            await delay(pollMs);
          }
          if (!matched) throw new Error("等待页面条件函数成立超时");
        } else if (kind === "human") {
          const deadline = Date.now() + timeoutMs;
          let resolved = false;
          while (Date.now() < deadline && this.spaces.has(sp.id) && !curSess.closed) {
            const gate = await curSess.evalJson<string | null>(`(${buildPageHelperBootstrap()}).detectAuthGate()`).catch(() => null);
            const selOk = params.target
              ? await curSess
                  .evalJson<boolean>(
                    `(function(){ var r = (${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(params.target)}, false); return Boolean(r.found || r.ambiguous); })()`,
                  )
                  .catch(() => false)
              : true;
            if (!gate && selOk && sp.ownership === "agentWorking") {
              resolved = true;
              break;
            }
            await delay(400);
          }
          return {
            ok: resolved,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            note: resolved ? "用户已完成操作" : "等待用户操作超时",
          };
        }
        if (!(params.__fastBatch === true && kind === "timeout")) {
          await curSess.refreshNavState();
          this.observePageUrl(curPg, curSess.url, curSess.title);
        }
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      if (op === "verify") {
        const exp = params.expect ?? {};
        await curSess.refreshNavState();
        const pageState = await curSess.evalJson<{ url: string; title: string; bodyText: string; selectorFound: boolean }>(
          `(function(){
            var h = ${buildPageHelperBootstrap()};
            var selRes = ${exp.selector ? `h.locateForAction(${JSON.stringify(exp.selector)}, false)` : "{ found: true }"};
            return {
              url: location.href,
              title: document.title || '',
              bodyText: (document.body && document.body.innerText || '').slice(0, 32000),
              selectorFound: Boolean(selRes.found || selRes.ambiguous)
            };
          })()`,
        );
        this.observePageUrl(curPg, pageState.url, pageState.title);
        const failures: string[] = [];
        if (exp.urlIncludes && !pageState.url.toLowerCase().includes(exp.urlIncludes.toLowerCase())) {
          failures.push(`URL 未包含 "${exp.urlIncludes}"（实际：${pageState.url}）`);
        }
        if (exp.titleIncludes && !pageState.title.toLowerCase().includes(exp.titleIncludes.toLowerCase())) {
          failures.push(`标题未包含 "${exp.titleIncludes}"（实际：${pageState.title}）`);
        }
        if (exp.selector && !pageState.selectorFound) {
          failures.push(`未找到元素 "${exp.selector}"`);
        }
        if (exp.textIncludes && !pageState.bodyText.toLowerCase().includes(exp.textIncludes.toLowerCase())) {
          failures.push(`页面正文未包含 "${exp.textIncludes}"`);
        }
        if (exp.notTextIncludes && pageState.bodyText.toLowerCase().includes(exp.notTextIncludes.toLowerCase())) {
          failures.push(`页面正文仍包含 "${exp.notTextIncludes}"`);
        }
        if (exp.responseUrl) {
          const hit = curSess.listNetwork({ filter: exp.responseUrl, limit: 20 }).find((r) => (exp.status === undefined ? true : r.status === exp.status));
          if (!hit) failures.push(`未捕获到匹配的接口响应 "${exp.responseUrl}"`);
        }
        const satisfied = failures.length === 0;
        return {
          ok: satisfied,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: pageState.url,
          title: pageState.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          verified: {
            satisfied,
            reason: satisfied ? "所有预期条件已满足" : failures.join("；"),
            actual: { url: pageState.url, title: pageState.title },
          },
        };
      }

      // Stale-ref & document-generation guard when caller supplies snapshotId on a ref target
      const staleErr = await this.checkStaleRef(sp, curPg, curSess, params);
      if (staleErr) return staleErr;

      // Clear stale recent popups right before action so we only return popups spawned by THIS action
      this.recentPopupsBySpace.delete(sp.id);

      const dispatchInput = (dispatch: () => Promise<void>) =>
        settleBrowserInput(curSess, dispatch, async () => {
          if (this.recentPopupsBySpace.get(sp.id)?.length) return;
          // Explicit page.waitForEvent listeners and the action receipt share the same adoption.
          const popup = await this.waitForPopup(sp.id, INPUT_TRANSITION_BUDGET_MS).catch(() => null);
          if (popup && this.spaces.get(sp.id) === sp) {
            const recent = this.recentPopupsBySpace.get(sp.id) ?? [];
            this.recentPopupsBySpace.set(sp.id, [popup, ...recent]);
          }
        });

      const recordCursor = (
        x: number,
        y: number,
        viewportW: number,
        viewportH: number,
        actionLabel: string,
        box?: { x: number; y: number; width: number; height: number },
        extra?: { fromX?: number; fromY?: number; op?: string },
      ) => {
        this.recordCursorOverlay(sp, curSess, {
          x,
          y,
          ...(extra?.fromX !== undefined ? { fromX: extra.fromX } : {}),
          ...(extra?.fromY !== undefined ? { fromY: extra.fromY } : {}),
          viewportW,
          viewportH,
          ...(box ? { box } : {}),
          label: actionLabel,
          op: extra?.op ?? op,
        });
      };

      if (op === "scroll") {
        const dx = Number.isFinite(Number(params.deltaX)) ? Number(params.deltaX) : 0;
        // An explicit deltaY of 0 is a horizontal wheel, not "use the default".
        const dyRaw = Number(params.deltaY);
        const dy = params.deltaY === undefined || !Number.isFinite(dyRaw) ? 480 : dx === 0 && dyRaw === 0 ? 480 : dyRaw;
        // Wheel where the pointer is (mouse.wheel after mouse.move), else the viewport centre.
        const scrollPt =
          params.x !== undefined || params.y !== undefined
            ? resolveActionPoint(
                params.x !== undefined ? params.x : Math.round((curSess.viewportW || 1280) / 2),
                params.y !== undefined ? params.y : Math.round((curSess.viewportH || 720) / 2),
              )
            : { x: Math.round(curSess.viewportW / 2), y: Math.round(curSess.viewportH / 2), coordSpace: "css" as const, outOfBounds: false };
        const cx = scrollPt.x;
        const cy = scrollPt.y;
        const beforeY = await curSess
          .evalJson<number>(`(${buildPageHelperBootstrap()}).beginScroll(${cx},${cy})`, CDP_EVAL_AUXILIARY_TIMEOUT_MS)
          .catch(() => 0);
        recordCursor(cx, cy, curSess.viewportW, curSess.viewportH, params.label || (dy >= 0 ? "向下滚动页面" : "向上滚动页面"));
        let value: { beforeY: number; afterY: number; moved: boolean };
        let sent = false;
        try {
          await curSess.wheelAt(cx, cy, dx, dy);
          sent = true;
        } finally {
          value =
            (await curSess
              .evalJson<typeof value>(
                `window.__hpCdpHelper?.finishScroll(${sent ? `${dx},${dy}` : ""})`,
                CDP_EVAL_AUXILIARY_TIMEOUT_MS,
              )
              .catch(() => null)) ?? { beforeY, afterY: beforeY, moved: false };
        }
        // A forced surface capture can stall the next wheel even with no viewer.
        if (curSess.hasActiveWatchers?.()) void curSess.captureOnce(true).catch(() => {});
        const motion = { cursor: sp.cursor, value: { beforeY: value.beforeY, afterY: value.afterY, moved: value.moved } };
        if (params.snapshotAfter === true) {
          try {
            return { ...await readSnapshot(false), ...motion };
          } catch {
            // The wheel already ran. A read failure must never suggest repeating the input.
          }
        }
        return {
          ok: true,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: curSess.url,
          title: curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          ...motion,
          ...(params.snapshotAfter === true ? { note: "已发送滚动，后续快照不可用。请单独执行 snapshot 核实页面，无需重复滚动。" } : {}),
        };
      }

      // Enforce auth/login/captcha gate before ANY mutating agent action (including raw coordinate clicks/keys/drags).
      if (!isUserActor && !params.__skipAuthGate && AUTH_GATE_GUARDED_OPS.has(op) && typeof curSess.evalJson === "function") {
        const authGateReason = await curSess
          .evalJson<string | null>(`(${buildPageHelperBootstrap()}).detectAuthGate()`, CDP_EVAL_AUXILIARY_TIMEOUT_MS)
          .catch(() => null);
        if (typeof authGateReason === "string" && authGateReason.trim()) {
          await releaseAllHeldInputs(curSess).catch(() => {});
          await this.transitionToAuthGateHandoff(sp, curSess, authGateReason);
          return {
            ok: false,
            code: "AUTH_GATE_HANDOFF",
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: "agentHandoff",
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            handoffReason: authGateReason,
            note: authGateReason,
          };
        }
      }

      const actionButton: "left" | "right" | "middle" =
        params.button === "right" || params.button === "middle" ? params.button : "left";

      if (op === "key_down" || op === "key_up") {
        const key = params.key || "";
        if (!key) throw new Error(`${op} 需要提供 key`);
        const actionLabel = params.label || `${op === "key_down" ? "按住键" : "松开键"} ${key}`;
        sp.statusText = actionLabel;
        if (!params.__fastBatch) this.emitSpaceChanged(sp);
        if (params.__fastBatch) {
          await curSess.keyHalf(op === "key_down" ? "down" : "up", key);
        } else {
          await dispatchInput(() => curSess.keyHalf(op === "key_down" ? "down" : "up", key));
        }
        if (!params.__skipCapture) void curSess.captureOnce(true).catch(() => {});
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            viewport: { width: curSess.viewportW, height: curSess.viewportH },
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      if (op === "mouse_down" || op === "mouse_up" || op === "mouse_move") {
        if (params.x === undefined || params.y === undefined) {
          throw new Error(`${op} 需要提供 x 和 y 坐标`);
        }
        const pt = resolveActionPoint(params.x, params.y);
        const actionLabel = params.label || `${op} (${pt.x}, ${pt.y})`;
        recordCursor(pt.x, pt.y, curSess.viewportW, curSess.viewportH, actionLabel, undefined, { op });
        if (params.__fastBatch) {
          if (op === "mouse_move") {
            await curSess.hoverPoint(pt.x, pt.y);
          } else {
            await curSess.mouseButton(op === "mouse_down" ? "down" : "up", pt.x, pt.y, actionButton);
          }
        } else {
          await dispatchInput(() =>
            op === "mouse_move"
              ? curSess.hoverPoint(pt.x, pt.y)
              : curSess.mouseButton(op === "mouse_down" ? "down" : "up", pt.x, pt.y, actionButton),
          );
        }
        if (!params.__skipCapture) void curSess.captureOnce(true).catch(() => {});
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            cursor: sp.cursor,
            viewport: { width: curSess.viewportW, height: curSess.viewportH },
            resolvedPoint: { x: pt.x, y: pt.y, coordSpace: pt.coordSpace, ...(pt.outOfBounds ? { outOfBounds: true } : {}) },
            ...(pt.outOfBounds
              ? {
                  note: `坐标 (${params.x}, ${params.y}) 超出当前视口 ${curSess.viewportW}×${curSess.viewportH}；若你传入的是 0..1000 归一化坐标，请附带 coordSpace="norm1000"。`,
                }
              : {}),
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      if (op === "drag") {
        if (params.x !== undefined && params.y !== undefined && params.toX !== undefined && params.toY !== undefined) {
          const fromPt = resolveActionPoint(params.x, params.y);
          const toPt = resolveActionPoint(params.toX, params.toY);
          const dragSteps = coerceFiniteNumber(params.steps) ?? 8;
          const dragDurationMs = coerceFiniteNumber(params.durationMs);
          recordCursor(toPt.x, toPt.y, curSess.viewportW, curSess.viewportH, params.label || "拖拽元素", undefined, {
            fromX: fromPt.x,
            fromY: fromPt.y,
            op: "drag",
          });
          await curSess.dragPoints(fromPt.x, fromPt.y, toPt.x, toPt.y, dragSteps, {
            button: actionButton,
            ...(dragDurationMs !== undefined ? { durationMs: dragDurationMs } : {}),
          });
          if (!params.__fastBatch) await delay(STANDALONE_DRAG_SETTLE_MS);
          if (!params.__skipCapture) void curSess.captureOnce(true).catch(() => {});
          const oob = fromPt.outOfBounds || toPt.outOfBounds;
          return this.attachOptionalSnapshot(
            {
              ok: true,
              spaceId: sp.id,
              page: curPg.label,
              portalId: sp.portalId,
              url: curSess.url,
              title: curSess.title,
              ownership: sp.ownership,
              revision: sp.revision,
              documentGeneration: curPg.documentGeneration,
              cursor: sp.cursor,
              viewport: { width: curSess.viewportW, height: curSess.viewportH },
              resolvedPoint: { x: toPt.x, y: toPt.y, coordSpace: toPt.coordSpace, ...(oob ? { outOfBounds: true } : {}) },
              ...(oob
                ? {
                    note: `拖拽坐标超出当前视口 ${curSess.viewportW}×${curSess.viewportH}；若使用 0..1000 归一化坐标，请附带 coordSpace="norm1000"。`,
                  }
                : {}),
            },
            sp,
            curPg,
            curSess,
            params,
          );
        } else {
          throw new Error("drag 需要提供 x, y, toX, toY 坐标");
        }
      }

      if (op === "select") {
        const res = await curSess.evalJson<{
          ok: boolean;
          ambiguous?: boolean;
          count?: number;
          candidates?: AmbiguousCandidate[];
          value?: string;
          error?: string;
          url?: string;
          title?: string;
          x?: number;
          y?: number;
          box?: { x: number; y: number; width: number; height: number };
          viewportW?: number;
          viewportH?: number;
          label?: string;
        }>(
          `(${buildPageHelperBootstrap()}).selectOption(${JSON.stringify(params.target ?? "")}, ${JSON.stringify(params.value ?? "")}, ${JSON.stringify(params.selectOptions ?? null)})`,
        );
        if (res?.ambiguous) {
          return {
            ok: false,
            code: "AMBIGUOUS_TARGET",
            ambiguousCandidates: res.candidates,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: res.url ?? curSess.url,
            title: res.title ?? curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            note: res.error,
          };
        }
        if (!res?.ok) throw new Error(res?.error || "选择选项失败");
        if (typeof res.x === "number" && typeof res.y === "number") {
          recordCursor(
            res.x,
            res.y,
            res.viewportW ?? curSess.viewportW,
            res.viewportH ?? curSess.viewportH,
            params.label || `选择 ${res.label || params.target || ""}`.trim(),
            res.box,
            { op: "select" },
          );
        } else {
          const fallbackLoc =
            typeof curSess.evalJson === "function" && params.target
              ? await curSess
                  .evalJson<ElementLocateResult>(
                    `(${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(params.target)}, false)`,
                  )
                  .catch(() => null)
              : null;
          if (fallbackLoc?.found && typeof fallbackLoc.x === "number" && typeof fallbackLoc.y === "number") {
            recordCursor(
              fallbackLoc.x,
              fallbackLoc.y,
              fallbackLoc.viewportW ?? curSess.viewportW,
              fallbackLoc.viewportH ?? curSess.viewportH,
              params.label || `选择 ${fallbackLoc.label || params.target || ""}`.trim(),
              fallbackLoc.box,
              { op: "select" },
            );
          }
        }
        void curSess.captureOnce(true).catch(() => {});
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: curPg.label,
            portalId: sp.portalId,
            url: res.url ?? curSess.url,
            title: res.title ?? curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            ...(sp.cursor ? { cursor: sp.cursor } : {}),
            value: res.value,
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      if (op === "press" && !params.target) {
        const keyList = Array.isArray(params.keys) && params.keys.length > 0
          ? params.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
          : [];
        const key = params.key || keyList[0] || "Enter";
        const coercedHoldMs = coerceFiniteNumber(params.holdMs);
        const holdMs =
          coercedHoldMs !== undefined && coercedHoldMs > 0
            ? Math.min(MAX_HOLD_INPUT_MS, Math.round(coercedHoldMs))
            : 0;
        const actionLabel =
          params.label ||
          (holdMs > 0
            ? `长按 ${keyList.length ? keyList.join("+") : key} ${holdMs}ms`
            : `按键 ${keyList.length ? keyList.join("+") : key}`);
        if (params.__fastBatch && (holdMs > 0 || keyList.length > 1)) {
          sp.statusText = actionLabel;
          await curSess.holdKeys(keyList.length ? keyList : [key], holdMs || DEFAULT_MULTI_KEY_HOLD_MS);
        } else {
          const activeGeo = await this.locateActiveElementGeo(curSess);
          const cx = activeGeo?.x ?? sp.cursor?.x;
          const cy = activeGeo?.y ?? sp.cursor?.y;
          if (typeof cx === "number" && typeof cy === "number") {
            recordCursor(
              cx,
              cy,
              activeGeo?.viewportW ?? sp.cursor?.viewportW ?? curSess.viewportW,
              activeGeo?.viewportH ?? sp.cursor?.viewportH ?? curSess.viewportH,
              actionLabel,
              activeGeo?.box ?? sp.cursor?.box,
              { op: "press" },
            );
          } else {
            sp.statusText = actionLabel;
            if (!params.__fastBatch) this.emitSpaceChanged(sp);
          }
          await dispatchInput(() =>
            holdMs > 0 || keyList.length > 1
              ? curSess.holdKeys(keyList.length ? keyList : [key], holdMs || DEFAULT_MULTI_KEY_HOLD_MS)
              : curSess.pressKey(key),
          );
        }
        this.observePageUrl(curPg, curSess.url, curSess.title);
        if (!params.__skipCapture) void curSess.captureOnce(true).catch(() => {});
        const popups = this.takeRecentPopups(sp.id);
        if (!params.__fastBatch) this.emitSpaceChanged(sp);
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: popups?.[0]?.label ?? curPg.label,
            portalId: sp.portalId,
            url: curPg.url,
            title: curPg.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            viewport: { width: curSess.viewportW, height: curSess.viewportH },
            ...(sp.cursor ? { cursor: sp.cursor } : {}),
            ...(popups ? { popups } : {}),
            ...(curSess.getDialog() ? { dialog: curSess.getDialog()! } : {}),
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      // Coordinate click/hover shortcut when x & y provided without target
      if ((op === "click" || op === "dblclick" || op === "hover") && !params.target && params.x !== undefined && params.y !== undefined) {
        const pt = resolveActionPoint(params.x, params.y);
        const coercedHoldMs = coerceFiniteNumber(params.holdMs);
        const holdMs =
          coercedHoldMs !== undefined && coercedHoldMs > 0
            ? Math.min(MAX_HOLD_INPUT_MS, Math.round(coercedHoldMs))
            : undefined;
        const actionLabel = params.label || `${op} (${pt.x}, ${pt.y})`;
        recordCursor(pt.x, pt.y, curSess.viewportW, curSess.viewportH, actionLabel);
        await dispatchInput(() =>
          op === "hover"
            ? curSess.hoverPoint(pt.x, pt.y)
            : curSess.clickPoint(pt.x, pt.y, {
                button: actionButton,
                clickCount: op === "dblclick" ? 2 : 1,
                ...(holdMs ? { holdMs } : {}),
              }),
        );
        this.observePageUrl(curPg, curSess.url, curSess.title);
        if (!params.__skipCapture) void curSess.captureOnce(true).catch(() => {});
        const popups = this.takeRecentPopups(sp.id);
        const dialog = curSess.getDialog();
        const oobNote = pt.outOfBounds
          ? `坐标 (${params.x}, ${params.y}) 超出当前视口 ${curSess.viewportW}×${curSess.viewportH}；若你传入的是 0..1000 归一化坐标，请附带 coordSpace="norm1000"。`
          : undefined;
        return this.attachOptionalSnapshot(
          {
            ok: true,
            spaceId: sp.id,
            page: popups?.[0]?.label ?? curPg.label,
            portalId: sp.portalId,
            url: curSess.url,
            title: curSess.title,
            ownership: sp.ownership,
            revision: sp.revision,
            documentGeneration: curPg.documentGeneration,
            cursor: sp.cursor,
            viewport: { width: curSess.viewportW, height: curSess.viewportH },
            resolvedPoint: { x: pt.x, y: pt.y, coordSpace: pt.coordSpace, ...(pt.outOfBounds ? { outOfBounds: true } : {}) },
            ...(oobNote ? { note: oobNote } : {}),
            ...(popups ? { popups } : {}),
            ...(dialog ? { dialog } : {}),
          },
          sp,
          curPg,
          curSess,
          params,
        );
      }

      // Element-targeted real CDP interactions: click, dblclick, hover, fill, type, press
      const checkSens = op === "click" || op === "fill" || op === "type";
      const checkHitTest = (op === "click" || op === "dblclick") && params.force !== true;
      const loc = await curSess.evalJson<ElementLocateResult>(
        `(${buildPageHelperBootstrap()}).locateForAction(${JSON.stringify(params.target ?? "")}, ${checkSens}, ${checkHitTest})`,
      );
      if (loc?.ambiguous) {
        return {
          ok: false,
          code: "AMBIGUOUS_TARGET",
          ambiguousCandidates: loc.candidates,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: loc.url ?? curSess.url,
          title: loc.title ?? curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          note: loc.error,
        };
      }
      if (loc?.handoff) {
        await releaseAllHeldInputs(curSess).catch(() => {});
        await this.transitionToAuthGateHandoff(sp, curSess, loc.handoff);
        return {
          ok: false,
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: loc.url ?? curSess.url,
          title: loc.title ?? curSess.title,
          ownership: "agentHandoff",
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          handoffReason: loc.handoff,
          note: loc.handoff,
        };
      }
      if (loc?.intercepted) {
        return {
          ok: false,
          code: "INTERCEPTED_BY_ELEMENT",
          spaceId: sp.id,
          page: curPg.label,
          portalId: sp.portalId,
          url: loc.url ?? curSess.url,
          title: loc.title ?? curSess.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          note: loc.error || `目标元素被 ${loc.interceptedBy ?? "其他元素"} 遮挡，无法点击 [INTERCEPTED_BY_ELEMENT]`,
        };
      }
      if (!loc?.found || loc.x === undefined || loc.y === undefined) {
        throw new Error(loc?.error || `未找到目标元素：${params.target ?? ""}`);
      }

      const actionLabel =
        params.label ||
        (op === "fill" || op === "type"
          ? `输入 ${loc.label || params.target || ""}`.trim()
          : op === "press"
            ? `按键 ${params.key || "Enter"}`
            : `${op === "hover" ? "悬停" : op === "dblclick" ? "双击" : "点击"} ${loc.label || params.target || ""}`.trim());
      recordCursor(loc.x, loc.y, loc.viewportW ?? curSess.viewportW, loc.viewportH ?? curSess.viewportH, actionLabel, loc.box);

      const { x, y } = loc;
      const coercedElemHoldMs = coerceFiniteNumber(params.holdMs);
      const elemHoldMs =
        coercedElemHoldMs !== undefined && coercedElemHoldMs > 0
          ? Math.min(MAX_HOLD_INPUT_MS, Math.round(coercedElemHoldMs))
          : undefined;
      await dispatchInput(async () => {
        if (op === "hover") {
          await curSess.hoverPoint(x, y);
        } else if (op === "click" || op === "dblclick") {
          await curSess.clickPoint(x, y, {
            button: actionButton,
            clickCount: op === "dblclick" ? 2 : 1,
            ...(elemHoldMs ? { holdMs: elemHoldMs } : {}),
          });
        } else if (op === "fill" || op === "type") {
          await curSess.clickPoint(x, y, { clickCount: 1 });
          if (op === "fill") {
            await curSess.pressKey("ControlOrMeta+a");
            await curSess.pressKey("Backspace");
            // Fallback: if selectAll + Backspace did not clear existing text (e.g. non-standard editor or
            // focus quirk), select all via DOM `el.select()` / `Selection.selectAllChildren(el)` and clear
            // so replacement text NEVER concatenates into stale content.
            const clearRes = await curSess
              .evalJson<{ needsClear?: boolean }>(
                `(${buildPageHelperBootstrap()}).ensureInputCleared(${JSON.stringify(params.target ?? "")})`,
              )
              .catch(() => null);
            if (clearRes?.needsClear) {
              await curSess.pressKey("Backspace");
            }
          }
          if (params.value) {
            await curSess.insertText(params.value);
          }
        } else if (op === "press") {
          await curSess.clickPoint(x, y, { clickCount: 1 });
          const keyList =
            Array.isArray(params.keys) && params.keys.length > 0
              ? params.keys.filter((k): k is string => typeof k === "string" && k.trim().length > 0)
              : [];
          const key = params.key || keyList[0] || "Enter";
          if (elemHoldMs || keyList.length > 1) {
            await curSess.holdKeys(keyList.length ? keyList : [key], elemHoldMs || DEFAULT_MULTI_KEY_HOLD_MS);
          } else {
            await curSess.pressKey(key);
          }
        }
      });
      this.observePageUrl(curPg, curSess.url, curSess.title);
      curPg.snapshotId = undefined;
      sp.updatedAt = Date.now();
      if (!params.__skipCapture) this.captureThumbnailAsync(sp, curSess);
      const popups = this.takeRecentPopups(sp.id);
      const dialog = curSess.getDialog();
      if (!params.__fastBatch) this.emitSpaceChanged(sp);
      return this.attachOptionalSnapshot(
        {
          ok: true,
          spaceId: sp.id,
          page: popups?.[0]?.label ?? curPg.label,
          targetId: curPg.targetId,
          portalId: sp.portalId,
          url: curPg.url,
          title: curPg.title,
          ownership: sp.ownership,
          revision: sp.revision,
          documentGeneration: curPg.documentGeneration,
          cursor: sp.cursor,
          ...(popups ? { popups } : {}),
          ...(dialog ? { dialog } : {}),
        },
        sp,
        curPg,
        curSess,
        params,
      );
    };

    const shouldTrackTimeline =
      op !== "timeline" && op !== "net_list" && op !== "net_body" && op !== "net_clear" && op !== "describe";

    const runPageOpGuarded = async (curPg: ManagedPage, curSess: CdpSession): Promise<RpcResult<"browser.act">> => {
      this.bindSpaceOwner(sp, reqAgentKey);
      const actionT0 = Date.now();
      const beforeNetSeq = typeof curSess.getNetworkSeq === "function" ? curSess.getNetworkSeq() : 0;
      const beforeEvtSeq =
        typeof curSess.getPageEvents === "function" ? (curSess.getPageEvents({ limit: 1 }).at(-1)?.seq ?? 0) : 0;
      const emitTimeline = (ok: boolean, code?: string, error?: string) => {
        if (!shouldTrackTimeline || !this.spaces.has(sp.id)) return;
        const deltaNet =
          typeof curSess.getNetworkSinceSeq === "function" ? curSess.getNetworkSinceSeq(beforeNetSeq) : [];
        const netFailed = deltaNet.filter((r) => Boolean(r.failed) || (typeof r.status === "number" && r.status >= 400)).length;
        const consoleErrs =
          typeof curSess.getPageEvents === "function"
            ? curSess
                .getPageEvents({ sinceSeq: beforeEvtSeq, kinds: ["console", "pageerror"], limit: 10 })
                .filter((e) => e.kind === "pageerror" || e.level === "error")
                .map((e) => e.text.slice(0, 180))
            : [];
        this.recordTimelineEntry(sp, {
          op,
          page: curPg.label,
          pageEpoch: curPg.documentGeneration,
          startedAt: actionT0,
          durationMs: Math.max(0, Date.now() - actionT0),
          ok,
          ...(code ? { code } : {}),
          ...(error ? { error: error.slice(0, 200) } : {}),
          ...(params.target ? { target: params.target.slice(0, 120) } : {}),
          url: sanitizeNetworkUrl(curSess.url || curPg.url || ""),
          ...(typeof curSess.getFrameSeq === "function" ? { frameSeq: curSess.getFrameSeq() } : {}),
          ownership: sp.ownership,
          networkCount: deltaNet.length,
          networkFailedCount: netFailed,
          networkSample: deltaNet.slice(-MAX_TIMELINE_NETWORK_SAMPLE).map((r) => ({
            method: r.method,
            url: sanitizeNetworkUrl(r.url),
            ...(r.status !== undefined ? { status: r.status } : {}),
            ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
            ...(r.failed ? { failed: true } : {}),
            ...(r.resourceType ? { resourceType: r.resourceType } : {}),
          })),
          consoleErrors: consoleErrs,
        });
      };

      const prevCursorAt = sp.cursor?.at ?? 0;
      try {
        const res = await runPageOp(curPg, curSess);
        if (!res.viewport && curSess.viewportW > 0 && curSess.viewportH > 0) {
          res.viewport = { width: curSess.viewportW, height: curSess.viewportH };
        }
        if (
          sp.ownership === "agentWorking" &&
          params.actor !== "user" &&
          (!sp.cursor || sp.cursor.at === prevCursorAt)
        ) {
          this.refreshWorkingCursor(sp, curSess, {
            op,
            label: params.label || sp.statusText || "AI 操作中",
          });
          sp.updatedAt = Date.now();
          this.emitSpaceChanged(sp);
        }
        const elapsedMs = Math.max(0, Date.now() - actionT0);
        emitTimeline(res.ok, res.code, res.ok ? undefined : res.note);
        if (shouldTrackTimeline) {
          this.emitLog(res.ok ? "info" : "warn", "browser.act.exec", `browser.act(${op}) ${res.ok ? "ok" : res.code || "err"} ${elapsedMs}ms`, {
            ...(params.traceId ? { traceId: params.traceId } : {}),
            ...(params.goalId ? { goalId: params.goalId } : {}),
            spaceId: sp.id,
            page: curPg.label,
            op,
            ...(params.button ? { button: params.button } : {}),
            ...(params.holdMs ? { holdMs: params.holdMs } : {}),
            ...(params.coordSpace ? { coordSpace: params.coordSpace } : {}),
            viewportW: curSess.viewportW,
            viewportH: curSess.viewportH,
            ...(res.resolvedPoint
              ? {
                  resolvedX: res.resolvedPoint.x,
                  resolvedY: res.resolvedPoint.y,
                  ...(res.resolvedPoint.outOfBounds ? { outOfBounds: true } : {}),
                }
              : {}),
            ...(res.visualDiff
              ? {
                  visualDiffChanged: res.visualDiff.changed,
                  visualDiffRatio: res.visualDiff.changedRatio,
                  visualDiffRelevant: res.visualDiff.relevant,
                }
              : {}),
            ...(res.visualTags ? { landmarkCount: res.visualTags.length } : {}),
            ok: res.ok,
            ...(res.code ? { code: res.code } : {}),
            ms: elapsedMs,
          });
        }
        return res;
      } catch (err) {
        const elapsedMs = Math.max(0, Date.now() - actionT0);
        const errCode = (err as { code?: string })?.code;
        const errMsg = err instanceof Error ? err.message : String(err);
        emitTimeline(false, errCode, errMsg);
        if (shouldTrackTimeline) {
          this.emitLog("warn", "browser.act.exec", `browser.act(${op}) throw ${elapsedMs}ms: ${errMsg.slice(0, 180)}`, {
            ...(params.traceId ? { traceId: params.traceId } : {}),
            ...(params.goalId ? { goalId: params.goalId } : {}),
            spaceId: sp.id,
            page: curPg.label,
            op,
            viewportW: curSess.viewportW,
            viewportH: curSess.viewportH,
            ok: false,
            ...(errCode ? { code: errCode } : {}),
            ms: elapsedMs,
          });
        }
        if (sp.ownership !== "agentWorking") {
          if (this.hasAnySessionCursor(sp)) {
            this.clearSpaceCursors(sp);
            if (this.spaces.has(sp.id)) {
              sp.updatedAt = Date.now();
              this.emitSpaceChanged(sp);
            }
          }
        } else if (this.spaces.has(sp.id)) {
          this.refreshWorkingCursor(sp, curSess, {
            op,
            label: sp.statusText || "AI 操作中",
          });
          sp.updatedAt = Date.now();
          this.emitSpaceChanged(sp);
        }
        throw err;
      }
    };

    if (isReadOnly || op === "wait") {
      if (!isReadOnly) {
        const revErr = this.checkExpectedRevision(sp, pg.label, params.expectedRevision, pg, sess);
        if (revErr) return revErr;
      }
      return runPageOpGuarded(pg, sess);
    }

    return this.withPageWriteLock(sp.id, pg.label, async () => {
      if (!this.spaces.has(sp.id)) {
        throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
      }
      const curPg = sp.pages.find((p) => p.label === pg.label);
      const curSess = curPg ? sp.pool.get(curPg.portalKey) : undefined;
      if (!curPg || !curSess) {
        throw makeEngineError("not_found", `页面 ${sp.id}/${pg.label} 尚未打开，请先执行 open`);
      }
      const revErr = this.checkExpectedRevision(sp, curPg.label, params.expectedRevision, curPg, curSess);
      if (revErr) return revErr;
      const leaseErr = this.checkLeaseConflict(sp, curPg.label, params.actor, reqAgentKey, curPg, curSess);
      if (leaseErr) return leaseErr;
      const freezeErr = this.checkTakeoverFreeze(sp, curPg.label, params.actor, curPg, curSess);
      if (freezeErr) return freezeErr;

      if (!PASSIVE_PAGE_OPS.has(op)) {
        sp.activePage = curPg.label;
      }
      return runPageOpGuarded(curPg, curSess);
    });
  }

  /**
   * Executes a multi-step async JavaScript browser automation script in one invocation
   * with full Ego-compatible `taskSpace` / `page` / `network` / `cdp` helpers preloaded.
   */
  async runScript(params: RpcMethods["browser.run"]["params"]): Promise<RpcResult<"browser.run">> {
    const t0 = Date.now();
    const timeoutMs = Math.max(1000, Math.min(115_000, params.timeoutMs ?? 60_000));
    const scriptApi: "v1" | "v2" = params.scriptApi === "v2" ? "v2" : "v1";
    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];
    let lastSpaceId = params.spaceId;
    const touchedSpaceIds = new Set<string>();
    if (params.spaceId?.trim()) touchedSpaceIds.add(params.spaceId.trim());
    const scriptAgentKey = params.agentKey?.trim() || undefined;
    let leaseAborted = false;

    const assertStrictV2Result = (
      opName: string,
      target: string | undefined,
      r: RpcResult<"browser.act">,
    ): RpcResult<"browser.act"> => {
      if (r.ok) return r;
      if (scriptApi !== "v2") {
        // Legacy v1 preserves historical behavior: only throw INTERCEPTED_BY_ELEMENT on click/dblclick.
        if ((opName === "click" || opName === "dblclick") && r.code === "INTERCEPTED_BY_ELEMENT") {
          throw makeEngineError("INTERCEPTED_BY_ELEMENT", r.note || "INTERCEPTED_BY_ELEMENT");
        }
        return r;
      }
      const code = r.code || "ACTION_FAILED";
      const nonRetryable = code === "TAKEN_OVER" || code === "AGENT_HANDOFF_PENDING" || code === "AUTH_NEEDS_HUMAN" || code === "AUTH_PROFILE_REQUIRED";
      const candHint = r.ambiguousCandidates?.length
        ? `（候选 ${r.ambiguousCandidates.length} 项：${r.ambiguousCandidates
            .slice(0, 4)
            .map((c) => `${c.ref ?? c.selectorHint ?? c.role} ${JSON.stringify(c.label)}`)
            .join(", ")}）`
        : "";
      throw new BrowserActionError({
        code,
        op: opName,
        target,
        pageEpoch: r.documentGeneration ?? 0,
        candidates: r.ambiguousCandidates,
        nonRetryable,
        message: `${r.note || `${opName} 失败`}${candHint} [${code}]`,
      });
    };

    const clearTouchedScriptCursors = () => {
      for (const sid of touchedSpaceIds) {
        const tsp = this.spaces.get(sid);
        if (!tsp) continue;
        if (tsp.ownerAgentId && scriptAgentKey && tsp.ownerAgentId !== scriptAgentKey) continue;
        if (this.hasAnySessionCursor(tsp)) {
          this.clearSpaceCursors(tsp);
          tsp.updatedAt = Date.now();
          this.emitSpaceChanged(tsp);
        }
      }
    };

    const assertLeaseActive = () => {
      if (leaseAborted) {
        throw makeEngineError("LEASE_ABORTED", "浏览器脚本租约已中止（超时或已结束），拒绝继续操作页面");
      }
    };

    const formatConsole = (...args: unknown[]) =>
      formatWithOptions({ maxStringLength: Infinity, maxArrayLength: 1000, depth: 6 }, ...args);
    const fakeConsole = {
      log: (...args: unknown[]) => stdoutLines.push(formatConsole(...args)),
      info: (...args: unknown[]) => stdoutLines.push(formatConsole(...args)),
      warn: (...args: unknown[]) => stderrLines.push(formatConsole(...args)),
      error: (...args: unknown[]) => stderrLines.push(formatConsole(...args)),
    };

    // Round-scoped state: mouse positions per page, download temp dir, listeners to drop on exit.
    const mousePos = new Map<string, { x: number; y: number }>();
    const roundDisposers: Array<() => void> = [];
    let downloadDir: string | null = null;
    let downloadBehaviorSet = false;
    const helpOut = (topic?: string) => {
      stdoutLines.push(browserScriptHelp(topic));
    };

    const guardedSession = async <T>(spaceId: string, pageLabel: string, fn: (s: CdpSession) => Promise<T>): Promise<T> => {
      assertLeaseActive();
      const sp = this.spaces.get(spaceId);
      if (!sp) throw makeEngineError("not_found", `浏览器空间 ${spaceId} 不存在`);
      const fastLeaseErr = this.checkLeaseConflict(sp, pageLabel, "agent", params.agentKey);
      if (fastLeaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", fastLeaseErr.note || "SPACE_LEASE_CONFLICT");
      if (params.ownerDelegatedResume === true && sp.ownership !== "agentWorking") {
        const delegated = await this.tryOwnerDelegatedResume(sp, pageLabel, scriptAgentKey);
        if (!delegated.resumed) throw makeEngineError("TAKEN_OVER", delegated.err.note || "TAKEN_OVER");
      }
      const fastFreezeErr = this.checkTakeoverFreeze(sp, pageLabel, "agent");
      if (fastFreezeErr) throw makeEngineError("TAKEN_OVER", fastFreezeErr.note || "TAKEN_OVER");
      return this.withPageWriteLock(spaceId, pageLabel, async () => {
        assertLeaseActive();
        const curSp = this.spaces.get(spaceId);
        if (!curSp) throw makeEngineError("not_found", `浏览器空间 ${spaceId} 不存在`);
        const leaseErr = this.checkLeaseConflict(curSp, pageLabel, "agent", params.agentKey);
        if (leaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", leaseErr.note || "SPACE_LEASE_CONFLICT");
        if (params.ownerDelegatedResume === true && curSp.ownership !== "agentWorking") {
          const delegated = await this.tryOwnerDelegatedResume(curSp, pageLabel, scriptAgentKey);
          if (!delegated.resumed) throw makeEngineError("TAKEN_OVER", delegated.err.note || "TAKEN_OVER");
        }
        const freezeErr = this.checkTakeoverFreeze(curSp, pageLabel, "agent");
        if (freezeErr) throw makeEngineError("TAKEN_OVER", freezeErr.note || "TAKEN_OVER");
        touchedSpaceIds.add(spaceId);
        const s = this.getActiveSession(spaceId, pageLabel);
        if (!s) throw makeEngineError("not_found", "页面未打开");
        try {
          return await fn(s);
        } catch (err) {
          if (this.spaces.has(spaceId) && this.hasAnySessionCursor(curSp)) {
            this.clearSpaceCursors(curSp);
            curSp.updatedAt = Date.now();
            this.emitSpaceChanged(curSp);
          }
          throw err;
        }
      });
    };

    const requireAbsolute = (p: string, what: string): string => {
      if (typeof p !== "string" || !p.trim()) throw makeEngineError("bad_request", `${what} 需要一个绝对路径`);
      if (!isAbsolute(p)) throw makeEngineError("bad_request", `${what} 只接受绝对路径（收到相对路径：${p}）`);
      return p;
    };

    /** Waits for one CDP page event matching `pred`, bounded by `timeoutMs` and the round lease. */
    const waitPageEvent = <T>(s: CdpSession, timeoutMs: number, pick: (method: string, p: any) => T | undefined): Promise<T> =>
      new Promise<T>((resolve, reject) => {
        if (leaseAborted) {
          reject(makeEngineError("LEASE_ABORTED", "浏览器脚本租约已中止（超时或已结束），拒绝继续操作页面"));
          return;
        }
        let settled = false;
        let off = () => {};
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          off();
          reject(makeEngineError("timeout", `等待页面事件超时（${timeoutMs}ms）`));
        }, timeoutMs);
        timer.unref?.();
        off = s.onCdpEvent((method, p) => {
          if (settled) return;
          const hit = pick(method, p);
          if (hit === undefined) return;
          settled = true;
          clearTimeout(timer);
          off();
          resolve(hit);
        });
        roundDisposers.push(() => {
          clearTimeout(timer);
          off();
          if (!settled) {
            settled = true;
            reject(makeEngineError("LEASE_ABORTED", "浏览器脚本租约已中止（超时或已结束），拒绝继续操作页面"));
          }
        });
      });

    const ensureDownloadDir = async (sp: ManagedSpace): Promise<string> => {
      if (!downloadDir) downloadDir = mkdtempSync(join(tmpdir(), "hp-dl-"));
      if (!downloadBehaviorSet) {
        await sp.pool.browserCdp("Browser.setDownloadBehavior", {
          behavior: "allowAndName",
          downloadPath: downloadDir,
          eventsEnabled: true,
          ...(sp.browserContextId ? { browserContextId: sp.browserContextId } : {}),
        });
        downloadBehaviorSet = true;
        roundDisposers.push(() => {
          void sp.pool
            .browserCdp("Browser.setDownloadBehavior", {
              behavior: "default",
              ...(sp.browserContextId ? { browserContextId: sp.browserContextId } : {}),
            })
            .catch(() => {});
        });
      }
      return downloadDir;
    };

    const waitForDownload = async (spaceId: string, pageLabel: string, timeoutMs: number) => {
      assertLeaseActive();
      const sp = this.spaces.get(spaceId);
      if (!sp) throw makeEngineError("not_found", `浏览器空间 ${spaceId} 不存在`);
      const dir = await ensureDownloadDir(sp);
      const targetId = this.getActiveSession(spaceId, pageLabel)?.targetId;
      // Record progress from the start: a small file can finish in the same tick it begins.
      const finalStates = new Map<string, "completed" | "canceled">();
      const settleWaiters = new Set<() => void>();
      const offProgress = sp.pool.onBrowserEvent((method, p) => {
        if (method !== "Browser.downloadProgress" || typeof p?.guid !== "string") return;
        if (p.state === "completed" || p.state === "canceled") {
          finalStates.set(p.guid, p.state);
          for (const w of [...settleWaiters]) w();
        }
      });
      roundDisposers.push(offProgress);
      const begun = await new Promise<{ guid: string; url: string; suggestedFilename: string }>((resolve, reject) => {
        let settled = false;
        let off = () => {};
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          off();
          reject(makeEngineError("timeout", `等待下载开始超时（${timeoutMs}ms）`));
        }, timeoutMs);
        timer.unref?.();
        off = sp.pool.onBrowserEvent((method, p) => {
          if (settled || method !== "Browser.downloadWillBegin") return;
          if (targetId && typeof p?.frameId === "string" && p.frameId !== targetId && p.frameId.length === targetId.length) return;
          settled = true;
          clearTimeout(timer);
          off();
          resolve({ guid: String(p.guid), url: String(p.url ?? ""), suggestedFilename: String(p.suggestedFilename ?? "download") });
        });
        roundDisposers.push(() => {
          clearTimeout(timer);
          off();
          if (!settled) {
            settled = true;
            reject(makeEngineError("LEASE_ABORTED", "浏览器脚本租约已中止（超时或已结束），拒绝继续操作页面"));
          }
        });
      });
      const stateOf = (): "inProgress" | "completed" | "canceled" => finalStates.get(begun.guid) ?? "inProgress";
      const settled = (ms = 120_000) =>
        stateOf() !== "inProgress"
          ? Promise.resolve()
          : new Promise<void>((resolve, reject) => {
              let done = false;
              const waiter = () => {
                if (done || stateOf() === "inProgress") return;
                done = true;
                clearTimeout(t);
                settleWaiters.delete(waiter);
                resolve();
              };
              const t = setTimeout(() => {
                if (done) return;
                done = true;
                settleWaiters.delete(waiter);
                reject(makeEngineError("timeout", "等待下载完成超时"));
              }, ms);
              t.unref?.();
              settleWaiters.add(waiter);
              roundDisposers.push(() => {
                clearTimeout(t);
                settleWaiters.delete(waiter);
                if (!done) {
                  done = true;
                  reject(makeEngineError("LEASE_ABORTED", "浏览器脚本租约已中止（超时或已结束），拒绝继续操作页面"));
                }
              });
            });
      const filePath = join(dir, begun.guid);
      return tagFrozenVmHandle(
        {
          url: () => begun.url,
          suggestedFilename: () => begun.suggestedFilename,
          path: async () => {
            await settled();
            return stateOf() === "completed" ? filePath : null;
          },
          failure: async () => {
            await settled();
            return stateOf() === "completed" ? null : stateOf();
          },
          saveAs: async (dest: string) => {
            requireAbsolute(dest, "download.saveAs()");
            await settled();
            if (stateOf() !== "completed") throw makeEngineError("DOWNLOAD_FAILED", `下载未完成：${stateOf()}`);
            mkdirSync(dirname(dest), { recursive: true });
            copyFileSync(filePath, dest);
            return dest;
          },
          cancel: async () => {
            if (stateOf() !== "inProgress") return;
            await sp.pool
              .browserCdp("Browser.cancelDownload", {
                guid: begun.guid,
                ...(sp.browserContextId ? { browserContextId: sp.browserContextId } : {}),
              })
              .catch(() => {});
          },
          delete: async () => {
            await settled().catch(() => {});
            rmSync(filePath, { force: true });
          },
        },
        "download",
      );
    };

    const makePageHandle = (spaceId: string, pageLabel: string) => {
      const actOn = (op: RpcMethods["browser.act"]["params"]["op"], extra: Partial<BrowserActParams> = {}) => {
        assertLeaseActive();
        touchedSpaceIds.add(spaceId);
        return this.act({
          ...extra,
          op,
          spaceId,
          page: pageLabel,
          agentKey: params.agentKey,
          actor: "agent",
          ...(params.ownerDelegatedResume === true ? { ownerDelegatedResume: true } : {}),
        });
      };
      const tryActOn = async (
        op: RpcMethods["browser.act"]["params"]["op"],
        extra: Partial<RpcMethods["browser.act"]["params"]> = {},
      ): Promise<RpcResult<"browser.act">> => {
        try {
          return await actOn(op, extra);
        } catch (err) {
          const code = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : "ACTION_FAILED";
          if (code === "LEASE_ABORTED") throw err;
          const curSp = this.spaces.get(spaceId);
          return {
            ok: false,
            code,
            spaceId,
            page: pageLabel,
            ownership: curSp?.ownership ?? "agentWorking",
            ...(curSp ? { revision: curSp.revision } : {}),
            note: err instanceof Error ? err.message : String(err),
          };
        }
      };
      const getSess = () => this.getActiveSession(spaceId, pageLabel);

      const posKey = `${spaceId}\u0000${pageLabel}`;
      const setPos = (x: number, y: number) => mousePos.set(posKey, { x, y });
      const getPos = () => mousePos.get(posKey) ?? { x: 0, y: 0 };
      const guardedInsertText = (text: string, opName: "type" | "insertText") =>
        guardedSession(spaceId, pageLabel, async (s) => {
          const curSp = this.spaces.get(spaceId);
          if (curSp) {
            const activeGeo = await this.locateActiveElementGeo(s);
            const savedPos = mousePos.get(posKey);
            const cx = activeGeo?.x ?? curSp.cursor?.x ?? savedPos?.x;
            const cy = activeGeo?.y ?? curSp.cursor?.y ?? savedPos?.y;
            if (typeof cx === "number" && typeof cy === "number") {
              this.recordCursorOverlay(curSp, s, {
                x: cx,
                y: cy,
                viewportW: activeGeo?.viewportW ?? curSp.cursor?.viewportW ?? s.viewportW,
                viewportH: activeGeo?.viewportH ?? curSp.cursor?.viewportH ?? s.viewportH,
                ...(activeGeo?.box ? { box: activeGeo.box } : curSp.cursor?.box ? { box: curSp.cursor.box } : {}),
                label: "输入文本",
                op: opName,
              });
            }
          }
          return s.insertText(text);
        });

      /** Resolves a selector to its on-screen centre (scrolled into view) without acting on it. */
      const locateCenter = async (target: string): Promise<{ x: number; y: number }> => {
        assertLeaseActive();
        const s = getSess();
        if (!s) throw makeEngineError("not_found", "页面未打开");
        const res = await s.evalJson<{ found?: boolean; x?: number; y?: number; error?: string; ambiguous?: boolean }>(
          `(function(){ var h = (${buildPageHelperBootstrap()}); var r = h.locateForAction(${JSON.stringify(target)}, false);
            if (!r || !r.found) return r; return { found: true, x: r.x, y: r.y }; })()`,
        );
        if (!res?.found || typeof res.x !== "number" || typeof res.y !== "number") {
          throw makeEngineError(res?.ambiguous ? "AMBIGUOUS_TARGET" : "not_found", res?.error || `未找到目标元素：${target}`);
        }
        return { x: res.x, y: res.y };
      };

      const pickSnapshotOpts = (opts?: SnapshotOptions) => ({
        scope: opts?.scope,
        root: opts?.root,
        diff: opts?.diff,
        detail: opts?.detail,
        maxChars: opts?.maxChars,
        extractText: opts?.extractText,
      });
      const pickScrollOpts = (opts?: ScrollOptions) => opts?.snapshotAfter === true
        ? { ...pickSnapshotOpts(opts), snapshotAfter: true } : {};

      return tagFrozenVmHandle(
        {
          label: pageLabel,
          spaceId,
          get targetId() {
            return getSess()?.targetId ?? "";
          },
        url: async () => {
          const s = getSess();
          if (s) await s.refreshNavState();
          return s?.url ?? "";
        },
        title: async () => {
          const s = getSess();
          if (s) await s.refreshNavState();
          return s?.title ?? "";
        },
        info: async () => {
          const s = getSess();
          if (s) await s.refreshNavState();
          return {
            label: pageLabel,
            spaceId,
            targetId: s?.targetId ?? "",
            url: s?.url ?? "",
            title: s?.title ?? "",
            dialog: s?.getDialog() ?? null,
            networkCount: s?.getNetworkCount() ?? 0,
          };
        },
        goto: async (url: string, opts?: { timeout?: number }) =>
          actOn("navigate", { url, ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        reload: async (opts?: { timeout?: number }) =>
          actOn("reload", { ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        goBack: async () => actOn("back"),
        goForward: async () => actOn("forward"),
        snapshot: async (opts?: SnapshotOptions) => {
          const r = await actOn("snapshot", pickSnapshotOpts(opts));
          return r.snapshot ?? "";
        },
        snapshotFull: async (opts?: SnapshotOptions) => actOn("snapshot", pickSnapshotOpts(opts)),
        describe: async (target: string) => {
          const r = await actOn("describe", { target });
          return r.value;
        },
        text: async (selector?: string, opts?: { maxChars?: number }) => {
          const maxChars = Math.max(200, Math.min(120_000, Math.round(opts?.maxChars ?? 24_000)));
          const selJson = JSON.stringify(selector?.trim() || "");
          const r = await actOn("eval", {
            readOnly: true,
            expression: `(function(){
              var root = document.body || document.documentElement;
              var sel = ${selJson};
              if (sel) {
                var found = null;
                try { found = document.querySelector(sel); } catch (_) {}
                if (!found && window.__hpCdpHelper && typeof window.__hpCdpHelper.locateForAction === 'function') {
                  var loc = window.__hpCdpHelper.locateForAction(sel, false);
                  if (loc && loc.found && loc.ref && window.__hpCdpHelper.refs) {
                    found = window.__hpCdpHelper.refs.get(loc.ref) || null;
                  }
                }
                if (!found) return '';
                root = found;
              }
              if (!root) return '';
              var raw = String(root.innerText || root.textContent || '');
              var cleaned = raw.replace(/\\r\\n?/g, '\\n').replace(/[ \\t]+\\n/g, '\\n').replace(/\\n{3,}/g, '\\n\\n').trim();
              return cleaned.length > ${maxChars} ? cleaned.slice(0, ${maxChars}) + '\\n...[truncated]' : cleaned;
            })()`,
          });
          return typeof r.value === "string" ? r.value : "";
        },
        links: async (opts?: { root?: string; limit?: number; includeHash?: boolean }) => {
          const limit = Math.max(1, Math.min(500, Math.round(opts?.limit ?? 120)));
          const rootJson = JSON.stringify(opts?.root?.trim() || "");
          const includeHash = Boolean(opts?.includeHash);
          const r = await actOn("eval", {
            readOnly: true,
            expression: `(function(){
              var root = document;
              var rootSel = ${rootJson};
              if (rootSel) {
                try { root = document.querySelector(rootSel) || document; } catch (_) {}
              }
              var nodes = [];
              var walk = function(container){
                if (!container || !container.querySelectorAll) return;
                var list = container.querySelectorAll('a[href], [role="link"][href]');
                for (var i = 0; i < list.length; i++) nodes.push(list[i]);
                var all = container.querySelectorAll('*');
                for (var j = 0; j < all.length; j++) {
                  if (all[j].shadowRoot) walk(all[j].shadowRoot);
                }
              };
              walk(root);
              var seen = new Set();
              var out = [];
              for (var k = 0; k < nodes.length && out.length < ${limit}; k++) {
                var el = nodes[k];
                var cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
                var rect = el.getBoundingClientRect();
                if (rect.width < 2 || rect.height < 2) continue;
                var rawHref = (el.getAttribute('href') || '').trim();
                if (!rawHref || /^javascript:/i.test(rawHref)) continue;
                if (!${includeHash ? "true" : "false"} && rawHref.startsWith('#')) continue;
                var href = '';
                try { href = new URL(rawHref, location.href).toString(); } catch (_) { href = rawHref; }
                if (!href || seen.has(href)) continue;
                seen.add(href);
                var label = String(el.innerText || el.textContent || el.getAttribute('aria-label') || el.getAttribute('title') || '').replace(/\\s+/g, ' ').trim().slice(0, 140);
                out.push({ text: label, href: href });
              }
              return out;
            })()`,
          });
          const raw = Array.isArray(r.value) ? (r.value as Array<{ text?: unknown; href?: unknown }>) : [];
          return raw.map((item) => ({
            text: typeof item.text === "string" ? item.text : "",
            href: typeof item.href === "string" ? sanitizeNetworkUrl(item.href) : "",
          }));
        },
        forms: async (opts?: { root?: string; limit?: number }) => {
          const limit = Math.max(1, Math.min(200, Math.round(opts?.limit ?? 80)));
          const rootJson = JSON.stringify(opts?.root?.trim() || "");
          const r = await actOn("eval", {
            readOnly: true,
            expression: `(function(){
              var root = document;
              var rootSel = ${rootJson};
              if (rootSel) {
                try { root = document.querySelector(rootSel) || document; } catch (_) {}
              }
              var nodes = [];
              var walk = function(container){
                if (!container || !container.querySelectorAll) return;
                var list = container.querySelectorAll('input, textarea, select, [role="textbox"], [role="combobox"], [contenteditable="true"]');
                for (var i = 0; i < list.length; i++) nodes.push(list[i]);
                var all = container.querySelectorAll('*');
                for (var j = 0; j < all.length; j++) {
                  if (all[j].shadowRoot) walk(all[j].shadowRoot);
                }
              };
              walk(root);
              var out = [];
              for (var k = 0; k < nodes.length && out.length < ${limit}; k++) {
                var el = nodes[k];
                var tag = String(el.tagName || '').toLowerCase();
                var type = tag === 'input' ? String(el.getAttribute('type') || 'text').toLowerCase() : tag;
                if (type === 'hidden') continue;
                var cs = getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) === 0) continue;
                var rect = el.getBoundingClientRect();
                if (rect.width < 2 || rect.height < 2) continue;
                var label = String(el.getAttribute('aria-label') || '').trim();
                if (!label && el.labels && el.labels.length > 0) {
                  label = String(el.labels[0].innerText || el.labels[0].textContent || '').replace(/\\s+/g, ' ').trim();
                }
                if (!label && el.id) {
                  var forLbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
                  if (forLbl) label = String(forLbl.innerText || forLbl.textContent || '').replace(/\\s+/g, ' ').trim();
                }
                var isPwd = type === 'password';
                var rawVal = tag === 'select' || tag === 'input' || tag === 'textarea'
                  ? String(el.value ?? '')
                  : String(el.innerText || el.textContent || '');
                var val = isPwd ? (rawVal ? '[REDACTED]' : '') : rawVal.slice(0, 200);
                var entry = {
                  tag: tag,
                  type: type,
                  name: String(el.getAttribute('name') || ''),
                  id: String(el.id || ''),
                  label: label.slice(0, 120),
                  placeholder: String(el.getAttribute('placeholder') || '').slice(0, 120),
                  value: val,
                  disabled: Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true'),
                  required: Boolean(el.required || el.getAttribute('aria-required') === 'true'),
                };
                if (type === 'checkbox' || type === 'radio') entry.checked = Boolean(el.checked);
                if (tag === 'select' && el.options) {
                  entry.options = Array.from(el.options).slice(0, 30).map(function(o){
                    return { value: String(o.value || ''), label: String(o.text || '').trim(), selected: Boolean(o.selected) };
                  });
                }
                out.push(entry);
              }
              return out;
            })()`,
          });
          return Array.isArray(r.value) ? r.value : [];
        },
        timeline: async (opts?: { limit?: number }) => {
          const r = await actOn("timeline", { ...(opts?.limit !== undefined ? { limit: opts.limit } : {}) });
          return r.timeline ?? [];
        },
        screenshot: async (opts?: {
          path?: string;
          fullPage?: boolean;
          format?: "png" | "jpeg";
          quality?: number;
          clip?: { x: number; y: number; width: number; height: number; scale?: number };
        }) => {
          if (opts?.path !== undefined) requireAbsolute(opts.path, "page.screenshot({ path })");
          const ext = opts?.format === "jpeg" ? "jpg" : "png";
          const outPath = opts?.path ?? join(tmpdir(), `hp-shot-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`);
          const r = await actOn("screenshot", {
            path: outPath,
            ...(opts?.format ? { format: opts.format } : {}),
            ...(opts?.quality !== undefined ? { quality: opts.quality } : {}),
            ...(opts?.fullPage !== undefined ? { fullPage: opts.fullPage } : {}),
            ...(opts?.clip ? { clip: opts.clip } : {}),
          });
          return r.screenshotPath ?? outPath;
        },
        click: async (target: string, opts?: { label?: string; snapshotId?: string; force?: boolean }) => {
          const r = await actOn("click", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
            ...(opts?.force !== undefined ? { force: opts.force } : {}),
          });
          return assertStrictV2Result("click", target, r);
        },
        tryClick: async (target: string, opts?: { label?: string; snapshotId?: string; force?: boolean }) =>
          tryActOn("click", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
            ...(opts?.force !== undefined ? { force: opts.force } : {}),
          }),
        dblclick: async (target: string, opts?: { label?: string; snapshotId?: string; force?: boolean }) => {
          const r = await actOn("dblclick", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
            ...(opts?.force !== undefined ? { force: opts.force } : {}),
          });
          return assertStrictV2Result("dblclick", target, r);
        },
        tryDblclick: async (target: string, opts?: { label?: string; snapshotId?: string; force?: boolean }) =>
          tryActOn("dblclick", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
            ...(opts?.force !== undefined ? { force: opts.force } : {}),
          }),
        hover: async (target: string, opts?: { label?: string; snapshotId?: string }) => {
          const r = await actOn("hover", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          });
          return assertStrictV2Result("hover", target, r);
        },
        tryHover: async (target: string, opts?: { label?: string; snapshotId?: string }) =>
          tryActOn("hover", {
            target,
            ...(opts?.label ? { label: opts.label } : {}),
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          }),
        fill: async (target: string, value: string, opts?: { snapshotId?: string }) => {
          const r = await actOn("fill", {
            target,
            value,
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          });
          return assertStrictV2Result("fill", target, r);
        },
        tryFill: async (target: string, value: string, opts?: { snapshotId?: string }) =>
          tryActOn("fill", {
            target,
            value,
            ...(opts?.snapshotId ? { snapshotId: opts.snapshotId } : {}),
          }),
        type: async (target: string, value: string) => {
          const r = await actOn("type", { target, value });
          return assertStrictV2Result("type", target, r);
        },
        tryType: async (target: string, value: string) => tryActOn("type", { target, value }),
        selectOption: async (
          target: string,
          value: string | { label?: string; value?: string; index?: number } | Array<string | { label?: string; value?: string; index?: number }> | null,
        ) => {
          const list = value === null ? [] : Array.isArray(value) ? value : [value];
          const first = list[0];
          const legacy = typeof first === "string" ? first : (first?.value ?? first?.label ?? (first?.index !== undefined ? String(first.index) : ""));
          const r = await actOn("select", { target, value: legacy, selectOptions: list });
          return assertStrictV2Result("select", target, r);
        },
        trySelectOption: async (
          target: string,
          value: string | { label?: string; value?: string; index?: number } | Array<string | { label?: string; value?: string; index?: number }> | null,
        ) => {
          const list = value === null ? [] : Array.isArray(value) ? value : [value];
          const first = list[0];
          const legacy = typeof first === "string" ? first : (first?.value ?? first?.label ?? (first?.index !== undefined ? String(first.index) : ""));
          return tryActOn("select", { target, value: legacy, selectOptions: list });
        },
        focus: async (target: string) => {
          const r = await actOn("eval", {
            expression: `(function(){ var el = (${buildPageHelperBootstrap()}).resolveSelector(${JSON.stringify(target)}); if (!el) return { focused: false };
              var f = (el.matches && el.matches('input,textarea,select,button,a[href],[tabindex],[contenteditable="true"]')) ? el
                : (el.closest && el.closest('input,textarea,select,button,a[href],[tabindex],[contenteditable="true"]')) || (el.querySelector && el.querySelector('input,textarea,select,[contenteditable="true"]')) || el;
              if (f.scrollIntoView) { try { f.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'center' }); } catch (_) {} }
              f.focus();
              if (document.activeElement !== f) return { focused: false };
              var rect = f.getBoundingClientRect ? f.getBoundingClientRect() : null;
              return {
                focused: true,
                x: rect ? Math.round(rect.left + rect.width / 2) : undefined,
                y: rect ? Math.round(rect.top + rect.height / 2) : undefined,
                box: rect ? { x: Math.round(rect.left), y: Math.round(rect.top), width: Math.round(rect.width), height: Math.round(rect.height) } : undefined,
                viewportW: window.innerWidth || 1280,
                viewportH: window.innerHeight || 820,
              }; })()`,
          });
          const val = r.value as
            | boolean
            | {
                focused?: boolean;
                x?: number;
                y?: number;
                box?: { x: number; y: number; width: number; height: number };
                viewportW?: number;
                viewportH?: number;
              };
          const focused = val === true || (typeof val === "object" && val !== null && val.focused === true);
          if (!focused) throw makeEngineError("not_found", `无法聚焦目标元素：${target}`);
          const curSp = this.spaces.get(spaceId);
          const curSess = getSess();
          if (curSp && curSess && typeof val === "object" && val !== null && typeof val.x === "number" && typeof val.y === "number") {
            const overlay = this.recordCursorOverlay(curSp, curSess, {
              x: val.x,
              y: val.y,
              viewportW: val.viewportW ?? curSess.viewportW,
              viewportH: val.viewportH ?? curSess.viewportH,
              ...(val.box ? { box: val.box } : {}),
              label: `聚焦 ${target}`,
              op: "focus",
            });
            setPos(val.x, val.y);
            return { ...r, value: true, cursor: overlay };
          }
          return { ...r, value: true };
        },
        dragAndDrop: async (source: string, target: string, opts?: { label?: string }) => {
          const from = await locateCenter(source);
          const to = await locateCenter(target);
          const r = await actOn("drag", { x: from.x, y: from.y, toX: to.x, toY: to.y, ...(opts?.label ? { label: opts.label } : {}) });
          setPos(to.x, to.y);
          return r;
        },
        events: async (opts?: { since?: number; kinds?: CdpPageEvent["kind"][]; limit?: number }) =>
          getSess()?.getPageEvents({
            ...(opts?.since !== undefined ? { sinceSeq: opts.since } : {}),
            ...(opts?.kinds ? { kinds: opts.kinds } : {}),
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          }) ?? [],
        console: async (opts?: { since?: number; limit?: number }) =>
          getSess()?.getPageEvents({
            kinds: ["console", "pageerror"],
            ...(opts?.since !== undefined ? { sinceSeq: opts.since } : {}),
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
          }) ?? [],
        waitForFileChooser: async (opts?: { timeout?: number }) => {
          const timeoutMs = opts?.timeout ?? 10_000;
          const s0 = getSess();
          if (!s0) throw makeEngineError("not_found", "页面未打开");
          await guardedSession(spaceId, pageLabel, (s) => s.rawCdp("Page.setInterceptFileChooserDialog", { enabled: true }));
          const restore = () => void s0.rawCdp("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => {});
          roundDisposers.push(restore);
          let opened: { backendNodeId: number; mode: string };
          try {
            opened = await waitPageEvent(s0, timeoutMs, (m, p) =>
              m === "Page.fileChooserOpened" ? { backendNodeId: Number(p?.backendNodeId), mode: String(p?.mode ?? "selectSingle") } : undefined,
            );
          } finally {
            restore();
          }
          return tagFrozenVmHandle(
            {
              isMultiple: () => opened.mode === "selectMultiple",
              setFiles: async (files: string | string[]) => {
                const list = (Array.isArray(files) ? files : [files]).map((f) => requireAbsolute(f, "fileChooser.setFiles()"));
                for (const f of list) if (!existsSync(f)) throw makeEngineError("not_found", `文件不存在：${f}`);
                if (list.length > 1 && opened.mode !== "selectMultiple") throw makeEngineError("bad_request", "这个文件框只接受一个文件");
                await guardedSession(spaceId, pageLabel, (s) => s.rawCdp("DOM.setFileInputFiles", { files: list, backendNodeId: opened.backendNodeId }));
                await delay(60);
                const dialog = getSess()?.getDialog() ?? null;
                return { ok: true, files: list, ...(dialog ? { dialog } : {}) };
              },
            },
            "fileChooser",
          );
        },
        press: async (targetOrKey: string, maybeKey?: string) =>
          maybeKey !== undefined
            ? actOn("press", { target: targetOrKey, key: maybeKey })
            : actOn("press", { key: targetOrKey }),
        scroll: async (deltaY = 480, deltaX = 0, opts?: ScrollOptions) => actOn("scroll", { deltaY, deltaX, ...pickScrollOpts(opts) }),
        waitForURL: async (url: string, opts?: { timeout?: number }) =>
          actOn("wait", { waitKind: "url", url, ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}) }),
        waitForSelector: async (target: string, opts?: { timeout?: number; state?: "attached" | "visible" | "hidden" | "detached" }) => {
          const timeoutMs = opts?.timeout;
          if (scriptApi === "v1") return actOn("wait", { waitKind: "selector", target, timeoutMs });
          const state = opts?.state ?? "visible";
          if (!["attached", "visible", "hidden", "detached"].includes(state)) throw new Error("Unsupported selector state");
          // Locating an action target scrolls it into view. An observation must never move the viewport.
          const expression = `(() => {
            const el = (${buildPageHelperBootstrap()}).resolveSelector(${JSON.stringify(target)});
            const state = ${JSON.stringify(state)};
            if (!el?.isConnected) return state === 'hidden' || state === 'detached';
            if (state === 'attached' || state === 'detached') return state === 'attached';
            const { width, height } = el.getBoundingClientRect();
            const { visibility } = el.ownerDocument.defaultView.getComputedStyle(el);
            const visible = width > 0 && height > 0 && visibility !== 'hidden' && visibility !== 'collapse';
            return state === 'visible' ? visible : !visible;
          })()`;
          const result = await actOn("wait", { waitKind: "function", expression, timeoutMs });
          assertStrictV2Result("waitForSelector", target, result);
          return result;
        },
        waitForResponse: async (filter: string, opts?: { timeout?: number; includeBuffered?: boolean; status?: number; includeBody?: boolean }) => {
          const r = await actOn("net_wait", {
            filter,
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
            includeBuffered: opts?.includeBuffered ?? false,
            includeBody: opts?.includeBody ?? true,
            ...(opts?.status !== undefined ? { expect: { status: opts.status } } : {}),
          });
          return r.response;
        },
        waitForFunction: async (
          fnOrExpr: ScriptFnOrExpr,
          argOrOpts?: unknown,
          maybeOpts?: { timeout?: number; polling?: number | "raf" },
        ) => {
          const { arg, opts } = resolveWaitForFunctionArgs(argOrOpts, maybeOpts);
          const expression = serializeScriptFnOrExpr(fnOrExpr, arg);
          const pollingMs = typeof opts?.polling === "number" && Number.isFinite(opts.polling) ? opts.polling : undefined;
          const result = await actOn("wait", {
            waitKind: "function",
            expression,
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
            ...(pollingMs !== undefined ? ({ pollingMs } as Record<string, unknown>) : {}),
          });
          if (scriptApi === "v1") return result;
          assertStrictV2Result("waitForFunction", undefined, result);
          return true;
        },
        waitForLoadState: async (state?: BrowserLoadState, opts?: { timeout?: number }) => {
          const loadState: BrowserLoadState =
            state === "domcontentloaded" || state === "networkidle" ? state : "load";
          return actOn("wait", {
            waitKind: "load",
            loadState,
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
          });
        },
        waitForTimeout: async (ms: number) => delay(Math.min(ms, 15_000)),
        waitForEvent: async (event: "popup" | "dialog" | "download" | "console" | "pageerror", opts?: { timeout?: number }) => {
          assertLeaseActive();
          const timeoutMs = opts?.timeout ?? (event === "download" ? 30_000 : 12_000);
          if (event === "popup") {
            const pop = await this.waitForPopup(spaceId, timeoutMs);
            getSess()?.notePopup(pop.label, pop.url);
            return makePageHandle(spaceId, pop.label);
          }
          if (event === "download") return waitForDownload(spaceId, pageLabel, timeoutMs);
          const s = getSess();
          if (!s) throw makeEngineError("not_found", "页面未打开");
          if (event === "dialog") {
            const current = s.getDialog();
            if (current) return current;
            return waitPageEvent(s, timeoutMs, (m, p) =>
              m === "Page.javascriptDialogOpening"
                ? { type: String(p?.type ?? "alert"), message: String(p?.message ?? ""), ...(typeof p?.defaultPrompt === "string" ? { defaultPrompt: p.defaultPrompt } : {}) }
                : undefined,
            );
          }
          if (event === "console" || event === "pageerror") {
            const after = s.getPageEvents({ limit: 1 }).at(-1)?.seq ?? 0;
            return waitPageEvent(s, timeoutMs, () => s.getPageEvents({ sinceSeq: after, kinds: [event] })[0]);
          }
          throw makeEngineError("bad_request", `不支持的事件：${String(event)}（支持 popup|dialog|download|console|pageerror）`);
        },
        waitForHuman: async (opts?: { selector?: string; timeout?: number }) =>
          actOn("wait", {
            waitKind: "human",
            ...(opts?.selector ? { target: opts.selector } : {}),
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
          }),
        verify: async (expect: NonNullable<RpcMethods["browser.act"]["params"]["expect"]>) => {
          const r = await actOn("verify", { expect });
          return r.verified;
        },
        evaluate: async (fnOrExpr: ScriptFnOrExpr, arg?: unknown) => {
          const expression = serializeScriptFnOrExpr(fnOrExpr, arg);
          const r = await actOn("eval", { expression });
          if (!r.ok) {
            throw makeEngineError(r.code || "EVAL_FAILED", r.note || r.code || "页面脚本执行被拒绝");
          }
          return r.value;
        },
        fetch: async (
          url: string,
          opts?: {
            method?: string;
            headers?: Record<string, string>;
            body?: string;
            timeout?: number;
            saveAs?: string;
            maxBytes?: number;
            credentials?: RequestCredentials;
            mode?: RequestMode;
            redirect?: RequestRedirect;
            cache?: RequestCache;
            referrer?: string;
            referrerPolicy?: ReferrerPolicy;
          },
        ) => {
          if (opts?.saveAs !== undefined) {
            const dest = requireAbsolute(opts.saveAs, "page.fetch({ saveAs })");
            const timeoutMs = opts.timeout ?? 30_000;
            const fetchInit: Record<string, unknown> = {
              method: opts.method ?? "GET",
              headers: opts.headers ?? {},
              credentials: opts.credentials ?? "include",
              ...(opts.body !== undefined ? { body: opts.body } : {}),
              ...(opts.mode !== undefined ? { mode: opts.mode } : {}),
              ...(opts.redirect !== undefined ? { redirect: opts.redirect } : {}),
              ...(opts.cache !== undefined ? { cache: opts.cache } : {}),
              ...(opts.referrer !== undefined ? { referrer: opts.referrer } : {}),
              ...(opts.referrerPolicy !== undefined ? { referrerPolicy: opts.referrerPolicy } : {}),
            };
            const expr = `(async function(){
              var ctl = new AbortController(); var t = setTimeout(function(){ ctl.abort(); }, ${Math.max(1000, Math.min(120_000, timeoutMs))});
              try {
                var init = Object.assign(${JSON.stringify(fetchInit)}, { signal: ctl.signal });
                var res = await fetch(${JSON.stringify(url)}, init);
                var buf = new Uint8Array(await res.arrayBuffer()); var bin = ''; var CH = 0x8000;
                for (var i = 0; i < buf.length; i += CH) bin += String.fromCharCode.apply(null, buf.subarray(i, i + CH));
                var headers = {}; res.headers.forEach(function(v, k){ headers[k] = v; });
                return { ok: res.ok, status: res.status, statusText: res.statusText, url: res.url, headers: headers, b64: btoa(bin), bytes: buf.length };
              } finally { clearTimeout(t); }
            })()`;
            const out = await guardedSession(spaceId, pageLabel, (s) =>
              s.rawCdp("Runtime.evaluate", { expression: expr, awaitPromise: true, returnByValue: true }, timeoutMs + 5_000),
            );
            if (out?.exceptionDetails) throw makeEngineError("FETCH_FAILED", String(out.exceptionDetails.exception?.description ?? out.exceptionDetails.text ?? "fetch failed"));
            const v = out?.result?.value as { ok: boolean; status: number; statusText: string; url: string; headers: Record<string, string>; b64: string; bytes: number };
            mkdirSync(dirname(dest), { recursive: true });
            writeFileSync(dest, Buffer.from(v.b64, "base64"));
            return { ok: v.ok, status: v.status, statusText: v.statusText, url: v.url, headers: v.headers, path: dest, savedPath: dest, bytes: v.bytes };
          }
          const extraFetch: Partial<RpcMethods["browser.act"]["params"]> & FetchExtraOptions = {
            url,
            ...(opts?.method ? { method: opts.method } : {}),
            ...(opts?.headers ? { headers: opts.headers } : {}),
            ...(opts?.body !== undefined ? { body: opts.body } : {}),
            ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
            ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
            ...(opts?.credentials !== undefined ? { credentials: opts.credentials } : {}),
            ...(opts?.mode !== undefined ? { mode: opts.mode } : {}),
            ...(opts?.redirect !== undefined ? { redirect: opts.redirect } : {}),
            ...(opts?.cache !== undefined ? { cache: opts.cache } : {}),
            ...(opts?.referrer !== undefined ? { referrer: opts.referrer } : {}),
            ...(opts?.referrerPolicy !== undefined ? { referrerPolicy: opts.referrerPolicy } : {}),
          };
          const r = await actOn("fetch", extraFetch);
          return r.response;
        },
        cdp: async (cdpMethod: string, cdpParams: Record<string, unknown> = {}) => {
          const r = await actOn("cdp", { cdpMethod, cdpParams });
          return r.value;
        },
        acceptDialog: async (promptText?: string) => actOn("dialog", { accept: true, promptText }),
        dismissDialog: async () => actOn("dialog", { accept: false }),
        setInputFiles: async (target: string, files: string[]) => actOn("upload", { target, files }),
        close: async () => actOn("tabs", { tabAction: "close", page: pageLabel }),
        mouse: Object.freeze({
          click: async (x: number, y: number, opts?: { label?: string }) => {
            setPos(x, y);
            return actOn("click", { x, y, ...(opts?.label ? { label: opts.label } : {}) });
          },
          move: async (x: number, y: number, opts?: { label?: string }) => {
            setPos(x, y);
            return actOn("hover", { x, y, ...(opts?.label ? { label: opts.label } : {}) });
          },
          down: async (opts?: { button?: "left" | "right" | "middle" }) => {
            const { x, y } = getPos();
            await guardedSession(spaceId, pageLabel, (s) => s.mouseButton("down", x, y, opts?.button ?? "left"));
          },
          up: async (opts?: { button?: "left" | "right" | "middle" }) => {
            const { x, y } = getPos();
            await guardedSession(spaceId, pageLabel, (s) => s.mouseButton("up", x, y, opts?.button ?? "left"));
          },
          wheel: async (deltaX: number, deltaY: number, opts?: ScrollOptions & { label?: string }) => {
            const { x, y } = getPos();
            return actOn("scroll", { deltaX, deltaY, x, y, ...pickScrollOpts(opts), ...(opts?.label ? { label: opts.label } : {}) });
          },
          drag: async (x: number, y: number, toX: number, toY: number) => {
            setPos(toX, toY);
            return actOn("drag", { x, y, toX, toY });
          },
        }),
        keyboard: Object.freeze({
          press: async (key: string) => actOn("press", { key }),
          down: async (key: string) => guardedSession(spaceId, pageLabel, (s) => s.keyHalf("down", key)),
          up: async (key: string) => guardedSession(spaceId, pageLabel, (s) => s.keyHalf("up", key)),
          type: async (text: string) => guardedInsertText(text, "type"),
          insertText: async (text: string) => guardedInsertText(text, "insertText"),
          /**
           * Pastes into the focused element without touching the user's system clipboard: dispatches a
           * real \`paste\` ClipboardEvent carrying text/plain (+ text/html) so rich editors run their own
           * paste handlers; if the page does not handle it, the plain text is inserted.
           */
          paste: async (content: string | { text: string; html?: string }) => {
            const text = typeof content === "string" ? content : content.text;
            const html = typeof content === "string" ? undefined : content.html;
            const handled = await guardedSession(spaceId, pageLabel, async (s) => {
              const r = await s.evalJson<boolean>(`(function(){
                var el = document.activeElement || document.body; var dt;
                try { dt = new DataTransfer(); dt.setData('text/plain', ${JSON.stringify(text)}); ${html !== undefined ? `dt.setData('text/html', ${JSON.stringify(html)});` : ""} } catch (_) { return false; }
                var ev = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
                return !el.dispatchEvent(ev);
              })()`);
              if (!r) await s.insertText(text);
              return r;
            });
            return { ok: true, handledByPage: handled };
          },
        }),
        network: Object.freeze({
          list: async (opts?: {
            filter?: string;
            resourceTypes?: string[];
            method?: string;
            status?: number;
            hasPostData?: boolean;
            limit?: number;
          }) =>
            (
              await this.inspectNetwork({
                spaceId,
                page: pageLabel,
                action: "list",
                ...(opts?.filter ? { filter: opts.filter } : {}),
                ...(opts?.resourceTypes ? { resourceTypes: opts.resourceTypes } : {}),
                ...(opts?.method ? { method: opts.method } : {}),
                ...(opts?.status !== undefined ? { status: opts.status } : {}),
                ...(opts?.hasPostData !== undefined ? { hasPostData: opts.hasPostData } : {}),
                ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
              })
            ).requests ?? [],
          summary: async (opts?: {
            filter?: string;
            resourceTypes?: string[];
            method?: string;
            status?: number;
            hasPostData?: boolean;
            limit?: number;
          }) => {
            const r = await this.inspectNetwork({
              spaceId,
              page: pageLabel,
              action: "list",
              ...(opts?.filter ? { filter: opts.filter } : {}),
              ...(opts?.resourceTypes ? { resourceTypes: opts.resourceTypes } : {}),
              ...(opts?.method ? { method: opts.method } : {}),
              ...(opts?.status !== undefined ? { status: opts.status } : {}),
              ...(opts?.hasPostData !== undefined ? { hasPostData: opts.hasPostData } : {}),
              ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
            });
            return {
              requests: r.requests ?? [],
              totalBuffered: r.totalBuffered ?? r.total ?? 0,
              returned: r.requests?.length ?? 0,
              truncated: Boolean(r.truncated),
            };
          },
          body: async (requestId: string, opts?: { maxBytes?: number; saveAs?: string }) => {
            const saveAs = opts?.saveAs !== undefined ? requireAbsolute(opts.saveAs, "page.network.body({ saveAs })") : undefined;
            return (
              await this.inspectNetwork({
                spaceId,
                page: pageLabel,
                action: "body",
                requestId,
                ...(opts?.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
                ...(saveAs ? { saveAs } : {}),
              })
            ).body;
          },
          wait: async (filter: string, opts?: { timeout?: number; includeBuffered?: boolean; status?: number; includeBody?: boolean }) => {
            const r = await actOn("net_wait", {
              filter,
              ...(opts?.timeout !== undefined ? { timeoutMs: opts.timeout } : {}),
              ...(opts?.includeBuffered !== undefined ? { includeBuffered: opts.includeBuffered } : {}),
              ...(opts?.includeBody !== undefined ? { includeBody: opts.includeBody } : {}),
              ...(opts?.status !== undefined ? { expect: { status: opts.status } } : {}),
            });
            return r.response;
          },
          clear: async () => {
            await actOn("net_clear");
          },
        }),
        },
        "page",
        { label: pageLabel },
      );
    };

    const bindScriptSpace = (sp: ManagedSpace) => {
      assertLeaseActive();
      assertSpaceProfileCompatible(sp);
      const conflict = this.checkLeaseConflict(sp, sp.activePage || "p1", "agent", scriptAgentKey);
      if (conflict) throw makeEngineError("SPACE_LEASE_CONFLICT", conflict.note || "SPACE_LEASE_CONFLICT");
      this.bindSpaceOwner(sp, scriptAgentKey);
    };

    const makeSpaceHandle = (sp: ManagedSpace) => {
      bindScriptSpace(sp);
      lastSpaceId = sp.id;
      touchedSpaceIds.add(sp.id);
      return tagFrozenVmHandle(
        {
          spaceId: sp.id,
          name: sp.name,
          get ownership() {
            return sp.ownership;
          },
          page: (label = "p1") => makePageHandle(sp.id, label),
          pages: async () => sp.pages.map((p) => makePageHandle(sp.id, p.label)),
          tabs: async () =>
            this.summarizeSpace(sp, false).pages.map((t) => {
              const tabEntry = {
                ...t,
                page: t.label,
                openedBy: sp.pages.find((p) => p.label === t.label)?.openedBy ?? "user",
              };
              // Non-enumerable `evaluate` compatibility wrapper: keeps JSON serialization & deepEqual
              // identical while preventing `p.evaluate is not a function` when scripts iterate `tabs()`.
              Object.defineProperty(tabEntry, "evaluate", {
                enumerable: false,
                configurable: false,
                writable: false,
                value: (fnOrExpr: ScriptFnOrExpr, arg?: unknown) =>
                  makePageHandle(sp.id, t.label).evaluate(fnOrExpr, arg),
              });
              return tagFrozenVmHandle(tabEntry, "tab", { ...tabEntry });
            }),
          /** Compatibility wrapper delegating `space.evaluate(...)` to the space's active page (lease-checked). */
          evaluate: async (fnOrExpr: ScriptFnOrExpr, arg?: unknown) =>
            makePageHandle(sp.id, sp.activePage || sp.pages[0]?.label || "p1").evaluate(fnOrExpr, arg),
        /** The tab the user last focused in this space (adopt-free: every tab here is already labelled). */
        userPage: () => makePageHandle(sp.id, sp.activePage || sp.pages[0]?.label || "p1"),
        /**
         * Returns a handle for an existing tab by label, targetId or tab entry; `{ as }` renames its label.
         * A user-opened tab stays user-owned: \`finish()\` never closes it.
         */
        adopt: async (pageOrTarget: string | { label?: string; targetId?: string; page?: string }, opts?: { as?: string }) => {
          assertLeaseActive();
          const key =
            typeof pageOrTarget === "string" ? pageOrTarget : (pageOrTarget?.label ?? pageOrTarget?.page ?? pageOrTarget?.targetId ?? "");
          const pg = sp.pages.find((p) => p.label === key || p.targetId === key);
          if (!pg) throw makeEngineError("not_found", `这个空间里没有页签：${key}`);
          const want = opts?.as?.trim();
          if (want && want !== pg.label) {
            if (sp.pages.some((p) => p.label === want)) throw makeEngineError("bad_request", `页签名 ${want} 已被占用`);
            if (sp.activePage === pg.label) sp.activePage = want;
            pg.label = want;
            sp.revision += 1;
            sp.updatedAt = Date.now();
            this.emitSpaceChanged(sp);
          }
          return makePageHandle(sp.id, pg.label);
        },
        /** Hands a tab back to the user without closing it: \`finish()\` will keep it. */
        release: async (label: string) => {
          assertLeaseActive();
          const pg = sp.pages.find((p) => p.label === label);
          if (!pg) throw makeEngineError("not_found", `这个空间里没有页签：${label}`);
          if (pg.openedBy !== "user") {
            pg.openedBy = "user";
            sp.revision += 1;
            sp.updatedAt = Date.now();
            this.emitSpaceChanged(sp);
          }
          return { ok: true, label };
        },
        /**
         * Waits until the user hands control back (ownership returns to agentWorking). Never changes
         * ownership itself: only the user can resume a taken-over or handed-off space.
         */
        waitForControl: async (opts?: { timeout?: number }) => {
          const deadline = Date.now() + Math.max(500, Math.min(110_000, opts?.timeout ?? 60_000));
          for (;;) {
            assertLeaseActive();
            const cur = this.spaces.get(sp.id);
            if (!cur) throw makeEngineError("not_found", `浏览器空间 ${sp.id} 已关闭`);
            if (cur.ownership === "agentWorking") return { ok: true, ownership: cur.ownership };
            if (Date.now() >= deadline) {
              throw makeEngineError("TAKEN_OVER", `仍由用户控制（${cur.ownership}），请等待用户在界面点“交还 AI”后再继续 [TAKEN_OVER]`);
            }
            await delay(400);
          }
        },
        newPage: async (url = "about:blank") => {
          assertLeaseActive();
          const res = await this.act({
            op: "tabs",
            tabAction: "open",
            spaceId: sp.id,
            url,
            agentKey: params.agentKey,
            actor: "agent",
          });
          if (!res.ok) {
            throw makeEngineError(res.code || "TAB_OPEN_FAILED", res.note || "新建页签失败");
          }
          return makePageHandle(sp.id, res.page);
        },
        handOff: async (reason?: string, opts?: { privateAuth?: boolean }) => {
          assertLeaseActive();
          return this.act({
            op: "handoff",
            spaceId: sp.id,
            reason,
            ...(opts?.privateAuth !== undefined ? { privateAuth: opts.privateAuth } : {}),
            agentKey: params.agentKey,
            actor: "agent",
          });
        },
        timeline: async (opts?: { limit?: number }) => {
          assertLeaseActive();
          const r = await this.act({
            op: "timeline",
            spaceId: sp.id,
            ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
            agentKey: params.agentKey,
            actor: "agent",
          });
          return r.timeline ?? [];
        },
        get authState() {
          return sp.authState;
        },
        finish: async (opts?: { keep?: string[] }) => {
          assertLeaseActive();
          return this.act({ op: "finish", spaceId: sp.id, keep: opts?.keep ?? [], agentKey: params.agentKey, actor: "agent" });
        },
        cdp: async (method: string, cdpParams: Record<string, unknown> = {}) => {
          assertLeaseActive();
          const curSp = this.spaces.get(sp.id);
          if (!curSp) throw makeEngineError("not_found", `浏览器空间 ${sp.id} 不存在`);
          const leaseErr = this.checkLeaseConflict(curSp, curSp.activePage || "p1", "agent", params.agentKey);
          if (leaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", leaseErr.note || "SPACE_LEASE_CONFLICT");
          if (params.ownerDelegatedResume === true && curSp.ownership !== "agentWorking") {
            const delegated = await this.tryOwnerDelegatedResume(curSp, curSp.activePage || "p1", scriptAgentKey);
            if (!delegated.resumed) throw makeEngineError("TAKEN_OVER", delegated.err.note || "TAKEN_OVER");
          }
          const freezeErr = this.checkTakeoverFreeze(curSp, curSp.activePage || "p1", "agent");
          if (freezeErr) throw makeEngineError("TAKEN_OVER", freezeErr.note || "TAKEN_OVER");
          return curSp.pool.browserCdp(method, cdpParams);
        },
        },
        "space",
        { spaceId: sp.id, name: sp.name },
      );
    };

    const assertSpaceProfileCompatible = (sp: ManagedSpace): void => {
      const wantMode = params.profileMode;
      const wantProfileId = params.profileId?.trim();
      const targetMode: "persistent" | "ephemeral" = sp.browserContextId ? "ephemeral" : "persistent";
      if (wantMode && targetMode !== wantMode) {
        throw makeEngineError(
          "PROFILE_MISMATCH",
          `空间 ${sp.id} 的隔离模式为 ${targetMode}，与请求的 ${wantMode} 不一致，已拒绝混用 [PROFILE_MISMATCH]`,
        );
      }
      if (wantProfileId && sp.profileId !== wantProfileId) {
        throw makeEngineError(
          "PROFILE_MISMATCH",
          `空间 ${sp.id} 使用的 Profile 为 ${sp.profileId}，与请求的 ${wantProfileId} 不一致，已拒绝混用 [PROFILE_MISMATCH]`,
        );
      }
    };

    const createFreshDedicatedSpace = async (name: string) => {
      const reqAgentKey = params.agentKey?.trim() || undefined;
      const ck = params.createKey?.trim() || undefined;
      let sp: ManagedSpace;
      let isNewSpace = true;
      if (ck) {
        // Must share the exact same single-flight key namespace as `open({ createKey })`.
        const flightKey = `create:${reqAgentKey ?? ""}\0${ck}`;
        const res = await this.getOrCreateSpaceByKey(
          flightKey,
          () =>
            [...this.spaces.values()].find(
              (s) => s.createKey === ck && (reqAgentKey ? !s.ownerAgentId || s.ownerAgentId === reqAgentKey : !s.ownerAgentId),
            ),
          () =>
            this.allocateNewSpace({
              name,
              actor: "agent",
              agentKey: reqAgentKey,
              createKey: ck,
              profileMode: params.profileMode,
              profileId: params.profileId,
              auth: params.auth,
            }),
        );
        sp = res.sp;
        isNewSpace = res.isNewSpace;
        if (!isNewSpace) {
          bindScriptSpace(sp);
        }
      } else {
        sp = await this.allocateNewSpace({
          name,
          actor: "agent",
          agentKey: reqAgentKey,
          profileMode: params.profileMode,
          profileId: params.profileId,
          auth: params.auth,
        });
      }
      if (!sp.pages.length) {
        try {
          await this.ensurePage(sp, "p1", "about:blank", "agent");
        } catch (err) {
          if (isNewSpace && sp.pages.length === 0) {
            if (sp.browserContextId) {
              sp.pool.clearCookieDigestScope?.(sp.browserContextId);
              sp.pool.clearCookieDigestScope?.(`ephemeral:${sp.browserContextId}`);
              void sp.pool.disposeBrowserContext(sp.browserContextId);
            }
            this.spaces.delete(sp.id);
            this.recentPopupsBySpace.delete(sp.id);
            this.rejectPopupWaiters(sp.id, `浏览器空间 ${sp.id} 已关闭`);
            if (this.activeSpaceId === sp.id) this.activeSpaceId = this.spaces.keys().next().value ?? null;
            this.emitSpaceLifecycleLog("destroyed", sp, { reason: "open_failed" });
          }
          throw err;
        }
      }
      this.emitSpaceChanged(sp);
      return makeSpaceHandle(sp);
    };

    const taskSpace = async (nameOrId?: string) => {
      assertLeaseActive();
      const want = nameOrId?.trim();
      const reqAgentKey = params.agentKey?.trim() || undefined;
      if (want) {
        const existing = [...this.spaces.values()].find(
          (s) =>
            (s.id === want || s.name === want) &&
            (reqAgentKey ? !s.ownerAgentId || s.ownerAgentId === reqAgentKey : !s.ownerAgentId),
        );
        if (existing) {
          bindScriptSpace(existing);
          if (params.ownerDelegatedResume === true && existing.ownership !== "agentWorking") {
            const delegated = await this.tryOwnerDelegatedResume(existing, existing.activePage || "p1", reqAgentKey);
            if (!delegated.resumed) throw makeEngineError("TAKEN_OVER", delegated.err.note || "TAKEN_OVER");
          }
          if (!existing.pages.length) {
            await this.ensurePage(existing, "p1", "about:blank", "agent");
          }
          return makeSpaceHandle(existing);
        }
        return createFreshDedicatedSpace(want);
      }

      if (params.spaceId?.trim()) {
        const sp = this.resolveSpace(params.spaceId);
        bindScriptSpace(sp);
        if (params.ownerDelegatedResume === true && sp.ownership !== "agentWorking") {
          const delegated = await this.tryOwnerDelegatedResume(sp, sp.activePage || "p1", reqAgentKey);
          if (!delegated.resumed) throw makeEngineError("TAKEN_OVER", delegated.err.note || "TAKEN_OVER");
        }
        if (!sp.pages.length) {
          await this.ensurePage(sp, "p1", "about:blank", "agent");
        }
        return makeSpaceHandle(sp);
      }

      return createFreshDedicatedSpace("AI 浏览任务");
    };

    const listTaskSpaces = async () => [...this.spaces.values()].map((s) => this.summarizeSpace(s, false));
    const claimTaskSpace = async (id: string) => {
      assertLeaseActive();
      const sp = this.resolveSpace(id);
      assertSpaceProfileCompatible(sp);
      const reqAgentKey = params.agentKey?.trim() || undefined;
      const leaseErr = this.checkLeaseConflict(sp, sp.activePage || "p1", "agent", reqAgentKey);
      if (leaseErr) throw makeEngineError("SPACE_LEASE_CONFLICT", leaseErr.note || "SPACE_LEASE_CONFLICT");
      if (sp.ownership !== "agentWorking") {
        if (params.ownerDelegatedResume === true) {
          const delegated = await this.tryOwnerDelegatedResume(sp, sp.activePage || "p1", reqAgentKey);
          if (!delegated.resumed) throw makeEngineError("TAKEN_OVER", delegated.err.note || "TAKEN_OVER");
        } else {
          throw makeEngineError(
            "TAKEN_OVER",
            "当前空间由用户接管或等待人工协助，仅可由用户主动交还控制权 [TAKEN_OVER]",
          );
        }
      }
      this.bindSpaceOwner(sp, reqAgentKey);
      if (!sp.pages.length) {
        await this.ensurePage(sp, "p1", "about:blank", "agent");
      }
      return makeSpaceHandle(sp);
    };
    const takeOverTaskSpace = claimTaskSpace;

    // Safe frozen top-level `page` alias bound lazily to the script's space/active page.
    // Strictly obeys lease/takeover checks via `taskSpace()` + `makePageHandle()`, exposes only
    // allowlisted page operations, and is shadowed cleanly by user `const page = ...` inside block scope.
    let cachedDefaultPage: Promise<ReturnType<typeof makePageHandle>> | null = null;
    const resolveDefaultPage = (): Promise<ReturnType<typeof makePageHandle>> => {
      assertLeaseActive();
      if (!cachedDefaultPage) {
        const pending = (async () => {
          const spHandle = await taskSpace(params.spaceId?.trim() || undefined);
          return spHandle.userPage();
        })();
        pending.catch(() => {
          if (cachedDefaultPage === pending) cachedDefaultPage = null;
        });
        cachedDefaultPage = pending;
      }
      return cachedDefaultPage;
    };
    const defaultPageAlias = tagFrozenVmHandle(
      {
        get spaceId(): string | undefined {
          return lastSpaceId ?? params.spaceId?.trim() ?? undefined;
        },
        url: async () => (await resolveDefaultPage()).url(),
        title: async () => (await resolveDefaultPage()).title(),
        info: async () => (await resolveDefaultPage()).info(),
        goto: async (url: string, opts?: { timeout?: number }) => (await resolveDefaultPage()).goto(url, opts),
        reload: async (opts?: { timeout?: number }) => (await resolveDefaultPage()).reload(opts),
        goBack: async () => (await resolveDefaultPage()).goBack(),
        goForward: async () => (await resolveDefaultPage()).goForward(),
        snapshot: async (opts?: SnapshotOptions) => (await resolveDefaultPage()).snapshot(opts),
        snapshotFull: async (opts?: SnapshotOptions) => (await resolveDefaultPage()).snapshotFull(opts),
        describe: async (target: string) => (await resolveDefaultPage()).describe(target),
        text: async (selector?: string, opts?: { maxChars?: number }) => (await resolveDefaultPage()).text(selector, opts),
        links: async (opts?: { root?: string; limit?: number; includeHash?: boolean }) =>
          (await resolveDefaultPage()).links(opts),
        forms: async (opts?: { root?: string; limit?: number }) => (await resolveDefaultPage()).forms(opts),
        timeline: async (opts?: { limit?: number }) => (await resolveDefaultPage()).timeline(opts),
        screenshot: async (opts?: { path?: string; fullPage?: boolean; format?: "png" | "jpeg"; quality?: number }) =>
          (await resolveDefaultPage()).screenshot(opts),
        click: async (target: string, opts?: { label?: string }) => (await resolveDefaultPage()).click(target, opts),
        dblclick: async (target: string, opts?: { label?: string }) => (await resolveDefaultPage()).dblclick(target, opts),
        hover: async (target: string, opts?: { label?: string }) => (await resolveDefaultPage()).hover(target, opts),
        fill: async (target: string, value: string) => (await resolveDefaultPage()).fill(target, value),
        type: async (target: string, text: string) => (await resolveDefaultPage()).type(target, text),
        press: async (targetOrKey: string, maybeKey?: string) => (await resolveDefaultPage()).press(targetOrKey, maybeKey),
        focus: async (target: string) => (await resolveDefaultPage()).focus(target),
        selectOption: async (target: string, val: unknown) =>
          (await resolveDefaultPage()).selectOption(target, val as never),
        dragAndDrop: async (source: string, target: string, opts?: { label?: string }) =>
          (await resolveDefaultPage()).dragAndDrop(source, target, opts),
        setInputFiles: async (target: string, files: string[]) => (await resolveDefaultPage()).setInputFiles(target, files),
        tryClick: async (target: string, opts?: { label?: string }) => (await resolveDefaultPage()).tryClick(target, opts),
        tryDblclick: async (target: string, opts?: { label?: string }) => (await resolveDefaultPage()).tryDblclick(target, opts),
        tryHover: async (target: string, opts?: { label?: string }) => (await resolveDefaultPage()).tryHover(target, opts),
        tryFill: async (target: string, value: string) => (await resolveDefaultPage()).tryFill(target, value),
        tryType: async (target: string, text: string) => (await resolveDefaultPage()).tryType(target, text),
        trySelectOption: async (target: string, val: unknown) =>
          (await resolveDefaultPage()).trySelectOption(target, val as never),
        scroll: async (deltaY?: number, deltaX?: number, opts?: ScrollOptions) =>
          (await resolveDefaultPage()).scroll(deltaY, deltaX, opts),
        waitForURL: async (url: string, opts?: { timeout?: number }) => (await resolveDefaultPage()).waitForURL(url, opts),
        waitForSelector: async (
          target: string,
          opts?: { timeout?: number; state?: "attached" | "visible" | "hidden" | "detached" },
        ) => (await resolveDefaultPage()).waitForSelector(target, opts),
        waitForResponse: async (
          filter: string,
          opts?: { timeout?: number; includeBuffered?: boolean; status?: number; includeBody?: boolean },
        ) => (await resolveDefaultPage()).waitForResponse(filter, opts),
        waitForFunction: async (
          fnOrExpr: ScriptFnOrExpr,
          argOrOpts?: unknown,
          maybeOpts?: { timeout?: number; polling?: number | "raf" },
        ) => (await resolveDefaultPage()).waitForFunction(fnOrExpr, argOrOpts, maybeOpts),
        waitForLoadState: async (state?: BrowserLoadState, opts?: { timeout?: number }) =>
          (await resolveDefaultPage()).waitForLoadState(state, opts),
        waitForTimeout: async (ms: number) => (await resolveDefaultPage()).waitForTimeout(ms),
        waitForEvent: async (
          event: "popup" | "dialog" | "download" | "console" | "pageerror",
          opts?: { timeout?: number },
        ) => (await resolveDefaultPage()).waitForEvent(event, opts),
        waitForFileChooser: async (opts?: { timeout?: number }) => (await resolveDefaultPage()).waitForFileChooser(opts),
        waitForHuman: async (opts?: { selector?: string; timeout?: number }) =>
          (await resolveDefaultPage()).waitForHuman(opts),
        verify: async (expect: NonNullable<RpcMethods["browser.act"]["params"]["expect"]>) =>
          (await resolveDefaultPage()).verify(expect),
        evaluate: async (fnOrExpr: ScriptFnOrExpr, arg?: unknown) =>
          (await resolveDefaultPage()).evaluate(fnOrExpr, arg),
        fetch: async (url: string, opts?: Parameters<ReturnType<typeof makePageHandle>["fetch"]>[1]) =>
          (await resolveDefaultPage()).fetch(url, opts),
        cdp: async (cdpMethod: string, cdpParams: Record<string, unknown> = {}) =>
          (await resolveDefaultPage()).cdp(cdpMethod, cdpParams),
        acceptDialog: async (promptText?: string) => (await resolveDefaultPage()).acceptDialog(promptText),
        dismissDialog: async () => (await resolveDefaultPage()).dismissDialog(),
        events: async (opts?: { since?: number; kinds?: CdpPageEvent["kind"][]; limit?: number }) =>
          (await resolveDefaultPage()).events(opts),
        console: async (opts?: { since?: number; limit?: number }) => (await resolveDefaultPage()).console(opts),
        close: async () => (await resolveDefaultPage()).close(),
        mouse: Object.freeze({
          click: async (x: number, y: number, opts?: { label?: string }) =>
            (await resolveDefaultPage()).mouse.click(x, y, opts),
          move: async (x: number, y: number, opts?: { label?: string }) =>
            (await resolveDefaultPage()).mouse.move(x, y, opts),
          down: async (opts?: { button?: "left" | "right" | "middle" }) =>
            (await resolveDefaultPage()).mouse.down(opts),
          up: async (opts?: { button?: "left" | "right" | "middle" }) =>
            (await resolveDefaultPage()).mouse.up(opts),
          wheel: async (deltaX: number, deltaY: number, opts?: ScrollOptions & { label?: string }) =>
            (await resolveDefaultPage()).mouse.wheel(deltaX, deltaY, opts),
          drag: async (x: number, y: number, toX: number, toY: number) =>
            (await resolveDefaultPage()).mouse.drag(x, y, toX, toY),
        }),
        keyboard: Object.freeze({
          press: async (key: string) => (await resolveDefaultPage()).keyboard.press(key),
          down: async (key: string) => (await resolveDefaultPage()).keyboard.down(key),
          up: async (key: string) => (await resolveDefaultPage()).keyboard.up(key),
          type: async (text: string) => (await resolveDefaultPage()).keyboard.type(text),
          insertText: async (text: string) => (await resolveDefaultPage()).keyboard.insertText(text),
          paste: async (content: string | { text: string; html?: string }) =>
            (await resolveDefaultPage()).keyboard.paste(content),
        }),
        network: Object.freeze({
          list: async (opts?: Parameters<ReturnType<typeof makePageHandle>["network"]["list"]>[0]) =>
            (await resolveDefaultPage()).network.list(opts),
          summary: async (opts?: Parameters<ReturnType<typeof makePageHandle>["network"]["summary"]>[0]) =>
            (await resolveDefaultPage()).network.summary(opts),
          body: async (requestId: string, opts?: { maxBytes?: number; saveAs?: string }) =>
            (await resolveDefaultPage()).network.body(requestId, opts),
          wait: async (
            filter: string,
            opts?: { timeout?: number; includeBuffered?: boolean; status?: number; includeBody?: boolean },
          ) => (await resolveDefaultPage()).network.wait(filter, opts),
          clear: async () => (await resolveDefaultPage()).network.clear(),
        }),
      },
      "page",
    );

    let timedOut = false;
    let scriptFailed = false;
    try {
      if (params.spaceId?.trim() && scriptAgentKey) bindScriptSpace(this.resolveSpace(params.spaceId));
      const { result, timedOut: vmTimedOut } = await runIsolatedBrowserScript({
        script: params.script,
        timeoutMs,
        globals: {
          taskSpace,
          listTaskSpaces,
          claimTaskSpace,
          takeOverTaskSpace,
          console: fakeConsole,
          help: helpOut,
          page: defaultPageAlias,
        },
        onTimeout: () => {
          timedOut = true;
          leaseAborted = true;
          clearTouchedScriptCursors();
        },
      });
      if (vmTimedOut) timedOut = true;
      const sp = lastSpaceId ? this.spaces.get(lastSpaceId) : undefined;
      return {
        ok: true,
        stdout: stdoutLines.join("\n"),
        stderr: stderrLines.join("\n"),
        ...(result !== undefined ? { result } : {}),
        ...(lastSpaceId ? { spaceId: lastSpaceId } : {}),
        ...(sp?.portalId ? { portalId: sp.portalId } : {}),
        scriptApi,
        ...(sp?.authState ? { authState: sp.authState } : {}),
        durationMs: Date.now() - t0,
      };
    } catch (err) {
      scriptFailed = true;
      if ((err as { code?: unknown })?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        timedOut = true;
        leaseAborted = true;
      }
      clearTouchedScriptCursors();
      const sp = lastSpaceId ? this.spaces.get(lastSpaceId) : undefined;
      const errCode = typeof (err as { code?: unknown })?.code === "string" ? (err as { code: string }).code : undefined;
      return {
        ok: false,
        stdout: stdoutLines.join("\n"),
        stderr: stderrLines.join("\n"),
        ...(lastSpaceId ? { spaceId: lastSpaceId } : {}),
        ...(sp?.portalId ? { portalId: sp.portalId } : {}),
        scriptApi,
        ...(sp?.authState ? { authState: sp.authState } : {}),
        durationMs: Date.now() - t0,
        ...(timedOut ? { timedOut: true } : {}),
        ...(errCode ? { errorCode: errCode } : {}),
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      leaseAborted = true;
      if (scriptFailed || timedOut) {
        clearTouchedScriptCursors();
      }
      for (const d of roundDisposers.splice(0)) {
        try {
          d();
        } catch {
          // cleanup is best effort
        }
      }
      // Downloads are round-local: anything not saved with saveAs() is removed with the round.
      if (downloadDir) rmSync(downloadDir, { recursive: true, force: true });
    }
  }

  destroySpacesForAgent(agentKey: string, reason = "agent_unbound"): string[] {
    const clean = agentKey.trim(), closed: string[] = [];
    if (!clean) return closed;
    for (const sp of [...this.spaces.values()]) if ((sp.ownerAgentId === clean || sp.agentKey === clean) && !this.isSpaceProtectedFromReap(sp)) { this.closeSpacePages(sp, sp.pages); this.teardownSpace(sp, reason); closed.push(sp.id); }
    return closed;
  }

  destroySpace(spaceId: string, reason = "user_closed"): boolean {
    const sp = spaceId.trim() ? this.spaces.get(spaceId.trim()) : undefined;
    if (!sp) return false;
    this.closeSpacePages(sp, sp.pages); this.teardownSpace(sp, reason); return true;
  }

  shutdown(): void {
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }
    this.activeSpaceOps.clear();
    this.unsubPopup();
    this.unsubDestroyed();
    for (const sp of this.spaces.values()) {
      sp.cursor = undefined;
      for (const pg of sp.pages) {
        const pgSess = sp.pool.get(pg.portalKey);
        if (pgSess && typeof pgSess.setCursorOverlay === "function") pgSess.setCursorOverlay(null);
        pg.unsubNet?.();
      }
    }
    for (const spaceId of [...this.popupWaiters.keys()]) {
      this.rejectPopupWaiters(spaceId, "浏览器引擎已关闭");
    }
    this.spaces.clear();
    this.prewarmedClaimBySpace.clear();
    this.profileReadyBarriers.clear();
    this.pageWriteLocks.clear();
    this.creatingByKey.clear();
    this.activeSpaceId = null;
    this.pool.closeAll();
    for (const entry of this.workProfilePools.values()) {
      entry.unsubPopup();
      entry.unsubDestroyed();
      entry.pool.closeAll();
    }
    this.workProfilePools.clear();
  }
}

// ---------------------------------------------------------------------------
// Isolated `node:vm` Sandbox Membrane for `browser_run` Scripts (Zero Host Escape)
// ---------------------------------------------------------------------------

const VM_HANDLE_META = Symbol("hpVmHandleMeta");
const VM_FN_SOURCE_KEY = "__hpVmFnSource";
const VM_UNDEF_KEY = "__hpVmUndef";
/** Maximum object nesting depth when marshaling values across the `browser_run` VM boundary. */
const VM_MARSHAL_MAX_DEPTH = 64;
/** Maximum concurrent `setTimeout` timers permitted per single `browser_run` sandbox invocation. */
const VM_SANDBOX_MAX_TIMERS = 256;

type VmHandleKind = "space" | "page" | "tab" | "fileChooser" | "download";

interface VmHandleMeta {
  kind: VmHandleKind;
  staticProps?: Record<string, unknown>;
}

type ScriptFnOrExpr = string | ((arg?: unknown) => unknown) | { [VM_FN_SOURCE_KEY]?: string };

function serializeScriptFnOrExpr(fnOrExpr: ScriptFnOrExpr, arg: unknown): string {
  if (typeof fnOrExpr === "function") {
    return `(${fnOrExpr.toString()})(${JSON.stringify(arg)})`;
  }
  if (
    fnOrExpr &&
    typeof fnOrExpr === "object" &&
    typeof (fnOrExpr as Record<string, unknown>)[VM_FN_SOURCE_KEY] === "string"
  ) {
    return `(${(fnOrExpr as Record<string, string>)[VM_FN_SOURCE_KEY]})(${JSON.stringify(arg)})`;
  }
  return String(fnOrExpr);
}

function tagFrozenVmHandle<T extends object>(
  target: T,
  kind: VmHandleKind,
  staticProps?: Record<string, unknown>,
): Readonly<T> {
  Object.defineProperty(target, VM_HANDLE_META, {
    value: { kind, ...(staticProps ? { staticProps } : {}) } satisfies VmHandleMeta,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(target);
}

const VM_FALLBACK_ERR_JSON = '{"name":"Error","message":"沙箱桥接调用异常"}';
const VM_FALLBACK_SYNC_ERR_JSON = '{"ok":false,"error":{"name":"Error","message":"沙箱桥接调用异常"}}';
const VM_INVALID_SYNC_ARG_JSON = '{"ok":false,"error":{"name":"TypeError","message":"无效的沙箱同步调用参数"}}';
const VM_INVALID_PROP_ARG_JSON = '{"ok":false,"error":{"name":"TypeError","message":"无效的沙箱属性读取参数"}}';
const VM_INVALID_ASYNC_ARG_JSON = '{"name":"TypeError","message":"无效的沙箱异步调用参数"}';

function safeHostString(value: unknown, fallback: string): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return String(value);
  }
  try {
    return String(value);
  } catch {
    return fallback;
  }
}

function serializeHostErrorForVm(err: unknown): Record<string, unknown> {
  try {
    if (err && typeof err === "object") {
      const e = err as Record<string, unknown>;
      let name = "Error";
      let message = "Error";
      try {
        if (typeof e.name === "string" && e.name) name = e.name;
      } catch {
        // hostile getter
      }
      try {
        if (typeof e.message === "string") message = e.message;
        else message = safeHostString(err, "Error");
      } catch {
        message = "Error";
      }
      const out: Record<string, unknown> = { name, message };
      try {
        if (typeof e.code === "string") out.code = e.code;
        if (typeof e.op === "string") out.op = e.op;
        if (typeof e.target === "string") out.target = e.target;
        if (typeof e.pageEpoch === "number" && Number.isFinite(e.pageEpoch)) out.pageEpoch = e.pageEpoch;
        if (Array.isArray(e.candidates)) out.candidates = e.candidates;
        if (typeof e.nonRetryable === "boolean") out.nonRetryable = e.nonRetryable;
      } catch {
        // ignore hostile optional getters
      }
      return out;
    }
    return { name: "Error", message: safeHostString(err, "Error") };
  } catch {
    return { name: "Error", message: "Error" };
  }
}

function safeSerializeHostErrorJson(err: unknown): string {
  try {
    return JSON.stringify(serializeHostErrorForVm(err));
  } catch {
    return VM_FALLBACK_ERR_JSON;
  }
}

function safeSerializeSyncErrorJson(err: unknown): string {
  try {
    return JSON.stringify({ ok: false, error: serializeHostErrorForVm(err) });
  } catch {
    return VM_FALLBACK_SYNC_ERR_JSON;
  }
}

function decodeVmValueToHost(value: unknown, depth = 0): unknown {
  if (depth > VM_MARSHAL_MAX_DEPTH || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => decodeVmValueToHost(item, depth + 1));
  }
  const rec = value as Record<string, unknown>;
  if (rec[VM_UNDEF_KEY] === true && Object.keys(rec).length === 1) {
    return undefined;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    out[k] = decodeVmValueToHost(v, depth + 1);
  }
  return out;
}

const VM_BOOTSTRAP_SCRIPT = new vm.Script(
  `(function () {
    "use strict";
    // Capture ALL VM-realm primordials up front so user scripts overwriting globalThis.JSON /
    // Number / Promise / Object / Array / Prototype methods can NEVER tamper with the membrane.
    const _JSONStringify = JSON.stringify;
    const _JSONParse = JSON.parse;
    const _Number = Number;
    const _isFinite = Number.isFinite;
    const _String = String;
    const _ObjectCreate = Object.create;
    const _ObjectAssign = Object.assign;
    const _ObjectFreeze = Object.freeze;
    const _ObjectDefineProperty = Object.defineProperty;
    const _ObjectKeys = Object.keys;
    const _hasOwn = Object.prototype.hasOwnProperty;
    const _Array = Array;
    const _ArrayIsArray = Array.isArray;
    const _ArraySlice = Array.prototype.slice;
    const _Promise = Promise;
    const _PromiseResolve = Promise.resolve.bind(Promise);
    const _PromiseThen = Promise.prototype.then;
    const _Error = Error;
    const _TypeError = TypeError;
    const _FunctionToString = Function.prototype.toString;
    const _ReflectApply = Reflect.apply;
    const _Date = Date;
    const _DateToISOString = Date.prototype.toISOString;
    const _RegExp = RegExp;
    const _RegExpToString = RegExp.prototype.toString;
    const _Set = Set;
    const _SetHas = Set.prototype.has;
    const _SetAdd = Set.prototype.add;
    const _SetDelete = Set.prototype.delete;
    const _Map = Map;
    const _MapGet = Map.prototype.get;
    const _MapSet = Map.prototype.set;
    const _MapDelete = Map.prototype.delete;

    const bridge = globalThis.__hpVmBoot;
    delete globalThis.__hpVmBoot;
    const UNDEF_KEY = ${JSON.stringify(VM_UNDEF_KEY)};
    const FN_KEY = ${JSON.stringify(VM_FN_SOURCE_KEY)};
    const MAX_DEPTH = ${VM_MARSHAL_MAX_DEPTH};

    const safeVmString = (val, fallback) => {
      if (typeof val === "string") return val;
      if (typeof val === "number" || typeof val === "boolean" || val === null || val === undefined) {
        return _String(val);
      }
      try {
        return _String(val);
      } catch {
        return fallback;
      }
    };

    const makeVmError = (payload) => {
      const msg =
        payload && typeof payload === "object" && typeof payload.message === "string"
          ? payload.message
          : safeVmString(payload, "Error");
      const err = new _Error(msg);
      if (payload && typeof payload === "object") {
        if (typeof payload.name === "string" && payload.name) err.name = payload.name;
        if (typeof payload.code === "string") err.code = payload.code;
        if (typeof payload.op === "string") err.op = payload.op;
        if (typeof payload.target === "string") err.target = payload.target;
        if (typeof payload.pageEpoch === "number") err.pageEpoch = payload.pageEpoch;
        if (_ArrayIsArray(payload.candidates)) err.candidates = payload.candidates;
        if (typeof payload.nonRetryable === "boolean") err.nonRetryable = payload.nonRetryable;
      }
      return err;
    };

    const encodeVmError = (err) => {
      try {
        if (err && typeof err === "object") {
          let name = "Error";
          let message = "Error";
          let code;
          try {
            if (typeof err.name === "string" && err.name) name = err.name;
          } catch {}
          try {
            if (typeof err.message === "string") message = err.message;
            else message = safeVmString(err, "Error");
          } catch {
            message = "Error";
          }
          try {
            if (typeof err.code === "string") code = err.code;
          } catch {}
          const out = _ObjectCreate(null);
          out.name = name;
          out.message = message;
          if (code !== undefined) out.code = code;
          return out;
        }
        const out = _ObjectCreate(null);
        out.name = "Error";
        out.message = safeVmString(err, "Error");
        return out;
      } catch {
        const out = _ObjectCreate(null);
        out.name = "Error";
        out.message = "Error";
        return out;
      }
    };

    const vmEncode = (val, depth, seen) => {
      if (depth > MAX_DEPTH) return "[MaxDepth]";
      if (val === undefined) {
        const u = _ObjectCreate(null);
        u[UNDEF_KEY] = true;
        return u;
      }
      if (val === null || typeof val === "boolean" || typeof val === "string") return val;
      if (typeof val === "number") return _isFinite(val) ? val : _String(val);
      if (typeof val === "bigint") return _String(val);
      if (typeof val === "function") {
        const fnObj = _ObjectCreate(null);
        fnObj[FN_KEY] = _ReflectApply(_FunctionToString, val, []);
        return fnObj;
      }
      if (typeof val === "symbol") return safeVmString(val, "Symbol()");
      if (val instanceof _Date) {
        try {
          return _ReflectApply(_DateToISOString, val, []);
        } catch {
          return "Invalid Date";
        }
      }
      if (val instanceof _RegExp) {
        try {
          return _ReflectApply(_RegExpToString, val, []);
        } catch {
          return "/invalid/";
        }
      }
      if (val instanceof _Error) return encodeVmError(val);
      if (typeof val === "object") {
        if (_ReflectApply(_SetHas, seen, [val])) return "[Circular]";
        _ReflectApply(_SetAdd, seen, [val]);
        try {
          if (_ArrayIsArray(val)) {
            const arr = new _Array(val.length);
            for (let i = 0; i < val.length; i += 1) {
              arr[i] = vmEncode(val[i], depth + 1, seen);
            }
            return arr;
          }
          const out = _ObjectCreate(null);
          const keys = _ObjectKeys(val);
          for (let i = 0; i < keys.length; i += 1) {
            const k = keys[i];
            let v;
            try {
              v = val[k];
            } catch {
              continue;
            }
            if (v === undefined) continue;
            out[k] = vmEncode(v, depth + 1, seen);
          }
          return out;
        } finally {
          _ReflectApply(_SetDelete, seen, [val]);
        }
      }
      return safeVmString(val, "[Unknown]");
    };

    const vmEncodeArgs = (argsLike) => {
      const seen = new _Set();
      const out = new _Array(argsLike.length);
      for (let i = 0; i < argsLike.length; i += 1) {
        out[i] = vmEncode(argsLike[i], 0, seen);
      }
      return _JSONStringify(out);
    };

    const vmInvokeSync = (handleId, path, argsLike) => {
      const raw = bridge.invokeSync(handleId, path, vmEncodeArgs(argsLike));
      const parsed = _JSONParse(raw);
      if (!parsed.ok) throw makeVmError(parsed.error);
      return vmRevive(parsed.value);
    };

    const vmReadProp = (handleId, prop) => {
      const raw = bridge.readProp(handleId, prop);
      const parsed = _JSONParse(raw);
      if (!parsed.ok) throw makeVmError(parsed.error);
      return vmRevive(parsed.value);
    };

    const vmInvokeAsync = (handleId, path, argsLike) => {
      const argsJson = vmEncodeArgs(argsLike);
      return new _Promise((resolve, reject) => {
        bridge.invokeAsync(
          handleId,
          path,
          argsJson,
          (resRaw) => {
            try {
              resolve(vmRevive(_JSONParse(resRaw)));
            } catch (e) {
              reject(makeVmError(encodeVmError(e)));
            }
          },
          (errRaw) => {
            try {
              reject(makeVmError(_JSONParse(errRaw)));
            } catch {
              reject(makeVmError({ message: safeVmString(errRaw, "Error") }));
            }
          },
        );
      });
    };

    const asyncMethod = (handleId, path) =>
      async function () {
        return vmInvokeAsync(handleId, path, arguments);
      };

    const syncMethod = (handleId, path) =>
      function () {
        return vmInvokeSync(handleId, path, arguments);
      };

    const buildPageHandle = (id, staticProps) => {
      const mouse = _ObjectFreeze(
        _ObjectAssign(_ObjectCreate(null), {
          click: asyncMethod(id, "mouse.click"),
          move: asyncMethod(id, "mouse.move"),
          down: asyncMethod(id, "mouse.down"),
          up: asyncMethod(id, "mouse.up"),
          wheel: asyncMethod(id, "mouse.wheel"),
          drag: asyncMethod(id, "mouse.drag"),
        }),
      );
      const keyboard = _ObjectFreeze(
        _ObjectAssign(_ObjectCreate(null), {
          press: asyncMethod(id, "keyboard.press"),
          down: asyncMethod(id, "keyboard.down"),
          up: asyncMethod(id, "keyboard.up"),
          type: asyncMethod(id, "keyboard.type"),
          insertText: asyncMethod(id, "keyboard.insertText"),
          paste: asyncMethod(id, "keyboard.paste"),
        }),
      );
      const network = _ObjectFreeze(
        _ObjectAssign(_ObjectCreate(null), {
          list: asyncMethod(id, "network.list"),
          summary: asyncMethod(id, "network.summary"),
          body: asyncMethod(id, "network.body"),
          wait: asyncMethod(id, "network.wait"),
          clear: asyncMethod(id, "network.clear"),
        }),
      );
      const handle = _ObjectCreate(null);
      if (staticProps && typeof staticProps.label === "string") {
        _ObjectDefineProperty(handle, "label", { value: staticProps.label, enumerable: true });
        _ObjectDefineProperty(handle, "targetId", {
          enumerable: true,
          get() {
            return vmReadProp(id, "targetId");
          },
        });
      }
      _ObjectDefineProperty(handle, "spaceId", {
        enumerable: true,
        get() {
          return vmReadProp(id, "spaceId");
        },
      });
      const methods = [
        "url", "title", "info", "goto", "reload", "goBack", "goForward",
        "snapshot", "snapshotFull", "describe", "text", "links", "forms", "timeline", "screenshot",
        "click", "tryClick", "dblclick", "tryDblclick", "hover", "tryHover",
        "fill", "tryFill", "type", "tryType", "selectOption", "trySelectOption",
        "focus", "dragAndDrop", "setInputFiles", "press", "scroll",
        "waitForURL", "waitForSelector", "waitForResponse", "waitForFunction",
        "waitForLoadState", "waitForTimeout", "waitForEvent", "waitForFileChooser", "waitForHuman",
        "verify", "evaluate", "fetch", "cdp", "acceptDialog", "dismissDialog",
        "events", "console", "close",
      ];
      for (let i = 0; i < methods.length; i += 1) {
        const m = methods[i];
        handle[m] = asyncMethod(id, m);
      }
      handle.mouse = mouse;
      handle.keyboard = keyboard;
      handle.network = network;
      return _ObjectFreeze(handle);
    };

    const buildSpaceHandle = (id, staticProps) => {
      const handle = _ObjectCreate(null);
      if (staticProps) {
        if (typeof staticProps.spaceId === "string") handle.spaceId = staticProps.spaceId;
        if (typeof staticProps.name === "string") handle.name = staticProps.name;
      }
      _ObjectDefineProperty(handle, "ownership", {
        enumerable: true,
        get() {
          return vmReadProp(id, "ownership");
        },
      });
      _ObjectDefineProperty(handle, "authState", {
        enumerable: true,
        get() {
          return vmReadProp(id, "authState");
        },
      });
      handle.page = syncMethod(id, "page");
      handle.userPage = syncMethod(id, "userPage");
      const methods = [
        "pages", "tabs", "evaluate", "adopt", "release",
        "waitForControl", "newPage", "handOff", "timeline", "finish", "cdp",
      ];
      for (let i = 0; i < methods.length; i += 1) {
        const m = methods[i];
        handle[m] = asyncMethod(id, m);
      }
      return _ObjectFreeze(handle);
    };

    const buildTabHandle = (id, staticProps) => {
      const entry = _ObjectAssign({}, staticProps || {});
      _ObjectDefineProperty(entry, "evaluate", {
        enumerable: false,
        configurable: false,
        writable: false,
        value: asyncMethod(id, "evaluate"),
      });
      return _ObjectFreeze(entry);
    };

    const buildFileChooserHandle = (id) =>
      _ObjectFreeze(
        _ObjectAssign(_ObjectCreate(null), {
          isMultiple: syncMethod(id, "isMultiple"),
          setFiles: asyncMethod(id, "setFiles"),
        }),
      );

    const buildDownloadHandle = (id) =>
      _ObjectFreeze(
        _ObjectAssign(_ObjectCreate(null), {
          url: syncMethod(id, "url"),
          suggestedFilename: syncMethod(id, "suggestedFilename"),
          path: asyncMethod(id, "path"),
          failure: asyncMethod(id, "failure"),
          saveAs: asyncMethod(id, "saveAs"),
          cancel: asyncMethod(id, "cancel"),
          delete: asyncMethod(id, "delete"),
        }),
      );

    const vmRevive = (val) => {
      if (val === null || typeof val !== "object") return val;
      if (_ArrayIsArray(val)) {
        for (let i = 0; i < val.length; i += 1) val[i] = vmRevive(val[i]);
        return val;
      }
      if (
        _ReflectApply(_hasOwn, val, [UNDEF_KEY]) &&
        val[UNDEF_KEY] === true &&
        _ObjectKeys(val).length === 1
      ) {
        return undefined;
      }
      if (
        _ReflectApply(_hasOwn, val, ["__hpVmHandleId"]) &&
        _ReflectApply(_hasOwn, val, ["__hpVmHandleKind"]) &&
        typeof val.__hpVmHandleId === "number" &&
        typeof val.__hpVmHandleKind === "string"
      ) {
        const id = val.__hpVmHandleId;
        const kind = val.__hpVmHandleKind;
        const props = val.__hpVmStaticProps;
        if (kind === "page") return buildPageHandle(id, props);
        if (kind === "space") return buildSpaceHandle(id, props);
        if (kind === "tab") return buildTabHandle(id, props);
        if (kind === "fileChooser") return buildFileChooserHandle(id);
        if (kind === "download") return buildDownloadHandle(id);
      }
      const keys = _ObjectKeys(val);
      for (let i = 0; i < keys.length; i += 1) {
        const k = keys[i];
        val[k] = vmRevive(val[k]);
      }
      return val;
    };

    const timers = new _Map();
    let nextTimerId = 1;
    const setTimeoutVm = function setTimeout(fn, ms) {
      if (typeof fn !== "function") {
        throw new _TypeError("setTimeout callback must be a function");
      }
      // Coerce delay strictly inside VM realm using captured primordial _Number so a hostile
      // stateful object can NEVER reach hostBridge.scheduleTimer.
      const numericDelay = typeof ms === "number" ? ms : ms === undefined ? 0 : _Number(ms);
      const safeDelay = typeof numericDelay === "number" && _isFinite(numericDelay) && numericDelay > 0 ? numericDelay : 0;
      const extraArgs = _ReflectApply(_ArraySlice, arguments, [2]);
      const id = nextTimerId++;
      _ReflectApply(_MapSet, timers, [
        id,
        function () {
          _ReflectApply(fn, undefined, extraArgs);
        },
      ]);
      bridge.scheduleTimer(id, safeDelay, function () {
        const cb = _ReflectApply(_MapGet, timers, [id]);
        if (!cb) return;
        _ReflectApply(_MapDelete, timers, [id]);
        cb();
      });
      return id;
    };
    const clearTimeoutVm = function clearTimeout(id) {
      const numericId = typeof id === "number" ? id : _Number(id);
      if (typeof numericId !== "number" || !_isFinite(numericId)) return;
      _ReflectApply(_MapDelete, timers, [numericId]);
      bridge.cancelTimer(numericId);
    };
    const queueMicrotaskVm = function queueMicrotask(fn) {
      if (typeof fn !== "function") {
        throw new _TypeError("queueMicrotask callback must be a function");
      }
      _ReflectApply(_PromiseThen, _PromiseResolve(undefined), [fn]);
    };

    const consoleVm = _ObjectFreeze(
      _ObjectAssign(_ObjectCreate(null), {
        log: syncMethod(0, "console.log"),
        info: syncMethod(0, "console.info"),
        warn: syncMethod(0, "console.warn"),
        error: syncMethod(0, "console.error"),
      }),
    );

    const defGlobal = (name, value) => {
      _ObjectDefineProperty(globalThis, name, {
        value,
        writable: false,
        configurable: false,
        enumerable: true,
      });
    };

    defGlobal("taskSpace", asyncMethod(0, "taskSpace"));
    defGlobal("listTaskSpaces", asyncMethod(0, "listTaskSpaces"));
    defGlobal("claimTaskSpace", asyncMethod(0, "claimTaskSpace"));
    defGlobal("takeOverTaskSpace", asyncMethod(0, "takeOverTaskSpace"));
    defGlobal("help", syncMethod(0, "help"));
    defGlobal("console", consoleVm);
    defGlobal("page", buildPageHandle(1, undefined));
    defGlobal("setTimeout", setTimeoutVm);
    defGlobal("clearTimeout", clearTimeoutVm);
    defGlobal("queueMicrotask", queueMicrotaskVm);

    return function attachUserPromise(userPromise) {
      _ReflectApply(_PromiseThen, _PromiseResolve(userPromise), [
        (val) => {
          try {
            const seen = new _Set();
            const envelope = _ObjectCreate(null);
            envelope.hasResult = val !== undefined;
            envelope.value = val !== undefined ? vmEncode(val, 0, seen) : null;
            bridge.finishRun(true, _JSONStringify(envelope));
          } catch (encodeErr) {
            bridge.finishRun(false, _JSONStringify(encodeVmError(encodeErr)));
          }
        },
        (err) => {
          try {
            bridge.finishRun(false, _JSONStringify(encodeVmError(err)));
          } catch {
            bridge.finishRun(false, ${JSON.stringify(VM_FALLBACK_ERR_JSON)});
          }
        },
      ]);
    };
  })()`,
  { filename: "browser-run-bootstrap.js" },
);

async function runIsolatedBrowserScript(opts: {
  script: string;
  timeoutMs: number;
  globals: {
    taskSpace: (nameOrId?: string) => Promise<unknown>;
    listTaskSpaces: () => Promise<unknown>;
    claimTaskSpace: (id: string) => Promise<unknown>;
    takeOverTaskSpace: (id: string) => Promise<unknown>;
    console: {
      log: (...args: unknown[]) => void;
      info: (...args: unknown[]) => void;
      warn: (...args: unknown[]) => void;
      error: (...args: unknown[]) => void;
    };
    help: (topic?: string) => void;
    page: Readonly<object>;
  };
  onTimeout: () => void;
}): Promise<{ result: unknown; timedOut: boolean }> {
  const handles = new Map<number, unknown>();
  handles.set(0, opts.globals);
  handles.set(1, opts.globals.page);
  let nextHandleId = 2;

  const registerHandle = (obj: unknown): number => {
    const id = nextHandleId++;
    handles.set(id, obj);
    return id;
  };

  const encodeHostValue = (value: unknown, depth = 0, seen = new Set<unknown>()): unknown => {
    if (depth > VM_MARSHAL_MAX_DEPTH) return "[MaxDepth]";
    if (value === undefined) return { [VM_UNDEF_KEY]: true };
    if (value === null || typeof value === "boolean" || typeof value === "number" || typeof value === "string") {
      return value;
    }
    if (typeof value === "bigint") return String(value);
    if (typeof value === "object") {
      const meta = (value as Record<symbol, VmHandleMeta | undefined>)[VM_HANDLE_META];
      if (meta) {
        const handleId = registerHandle(value);
        return {
          __hpVmHandleId: handleId,
          __hpVmHandleKind: meta.kind,
          ...(meta.staticProps ? { __hpVmStaticProps: encodeHostValue(meta.staticProps, depth + 1, seen) } : {}),
        };
      }
      if (seen.has(value)) return "[Circular]";
      seen.add(value);
      try {
        if (Array.isArray(value)) {
          return value.map((item) => encodeHostValue(item, depth + 1, seen));
        }
        if (value instanceof Date) return value.toISOString();
        if (value instanceof Error) return serializeHostErrorForVm(value);
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if (v === undefined) continue;
          out[k] = encodeHostValue(v, depth + 1, seen);
        }
        return out;
      } finally {
        seen.delete(value);
      }
    }
    return undefined;
  };

  const resolveHandleMethod = (
    handleId: number,
    path: string,
  ): { receiver: unknown; fn: (...args: unknown[]) => unknown } => {
    const root = handles.get(handleId);
    if (!root || typeof root !== "object") {
      throw makeEngineError("SANDBOX_INVALID_HANDLE", `无效的沙箱句柄 #${handleId}`);
    }
    const parts = path.split(".");
    let cur: unknown = root;
    let receiver: unknown = root;
    for (const part of parts) {
      if (cur === null || (typeof cur !== "object" && typeof cur !== "function")) {
        throw makeEngineError("SANDBOX_INVALID_METHOD", `句柄方法不存在：${path}`);
      }
      receiver = cur;
      cur = (cur as Record<string, unknown>)[part];
    }
    if (typeof cur !== "function") {
      throw makeEngineError("SANDBOX_INVALID_METHOD", `句柄成员不可调用：${path}`);
    }
    return { receiver, fn: cur as (...args: unknown[]) => unknown };
  };

  const activeTimers = new Map<number, NodeJS.Timeout>();
  let disposed = false;
  let settled = false;
  let timedOut = false;
  let timeoutHandle: NodeJS.Timeout | undefined;
  let resolveRun!: (v: { result: unknown; timedOut: boolean }) => void;
  let rejectRun!: (e: unknown) => void;

  const runPromise = new Promise<{ result: unknown; timedOut: boolean }>((resolve, reject) => {
    resolveRun = resolve;
    rejectRun = reject;
  });

  const disposeSandbox = () => {
    disposed = true;
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
      timeoutHandle = undefined;
    }
    for (const timer of activeTimers.values()) {
      clearTimeout(timer);
    }
    activeTimers.clear();
  };

  // Strict fail-safe primitive membrane: every entry method validates primitive types BEFORE
  // touching any argument (never triggering host-side implicit toString/valueOf/Symbol.toPrimitive
  // on VM objects) and catches ALL errors internally so 0 host exceptions can ever cross into VM.
  const hostBridge = Object.freeze(
    Object.assign(Object.create(null), {
      invokeSync(handleId: unknown, path: unknown, argsJson: unknown): string {
        try {
          if (typeof handleId !== "number" || !Number.isInteger(handleId) || typeof path !== "string" || typeof argsJson !== "string") {
            return VM_INVALID_SYNC_ARG_JSON;
          }
          const { receiver, fn } = resolveHandleMethod(handleId, path);
          const decoded = decodeVmValueToHost(JSON.parse(argsJson));
          const args = Array.isArray(decoded) ? decoded : [];
          const res = fn.apply(receiver, args);
          return JSON.stringify({ ok: true, value: encodeHostValue(res) });
        } catch (err) {
          return safeSerializeSyncErrorJson(err);
        }
      },
      readProp(handleId: unknown, prop: unknown): string {
        try {
          if (typeof handleId !== "number" || !Number.isInteger(handleId) || typeof prop !== "string") {
            return VM_INVALID_PROP_ARG_JSON;
          }
          const target = handles.get(handleId);
          if (!target || typeof target !== "object") {
            throw makeEngineError("SANDBOX_INVALID_HANDLE", `无效的沙箱句柄 #${handleId}`);
          }
          const val = (target as Record<string, unknown>)[prop];
          return JSON.stringify({ ok: true, value: encodeHostValue(val) });
        } catch (err) {
          return safeSerializeSyncErrorJson(err);
        }
      },
      invokeAsync(
        handleId: unknown,
        path: unknown,
        argsJson: unknown,
        onResolve: unknown,
        onReject: unknown,
      ): void {
        const safeInvokeReject = (errJson: string) => {
          if (typeof onReject !== "function") return;
          try {
            (onReject as (raw: string) => void)(errJson);
          } catch {
            // sandbox already torn down or callback threw
          }
        };
        try {
          if (typeof onResolve !== "function" || typeof onReject !== "function") return;
          if (typeof handleId !== "number" || !Number.isInteger(handleId) || typeof path !== "string" || typeof argsJson !== "string") {
            safeInvokeReject(VM_INVALID_ASYNC_ARG_JSON);
            return;
          }
          let receiver: unknown;
          let fn: (...args: unknown[]) => unknown;
          let args: unknown[];
          try {
            const resolved = resolveHandleMethod(handleId, path);
            receiver = resolved.receiver;
            fn = resolved.fn;
            const decoded = decodeVmValueToHost(JSON.parse(argsJson));
            args = Array.isArray(decoded) ? decoded : [];
          } catch (err) {
            safeInvokeReject(safeSerializeHostErrorJson(err));
            return;
          }
          Promise.resolve()
            .then(() => fn.apply(receiver, args))
            .then(
              (val) => {
                if (disposed) return;
                let encodedJson: string;
                try {
                  encodedJson = JSON.stringify(encodeHostValue(val));
                } catch (encErr) {
                  safeInvokeReject(safeSerializeHostErrorJson(encErr));
                  return;
                }
                try {
                  (onResolve as (raw: string) => void)(encodedJson);
                } catch {
                  // sandbox already torn down
                }
              },
              (err) => {
                if (disposed) return;
                safeInvokeReject(safeSerializeHostErrorJson(err));
              },
            );
        } catch (err) {
          safeInvokeReject(safeSerializeHostErrorJson(err));
        }
      },
      scheduleTimer(id: unknown, delayMs: unknown, onFire: unknown): void {
        try {
          if (disposed || activeTimers.size >= VM_SANDBOX_MAX_TIMERS) return;
          if (typeof id !== "number" || !Number.isFinite(id) || typeof delayMs !== "number" || typeof onFire !== "function") {
            return;
          }
          const safeMs = Number.isFinite(delayMs) && delayMs > 0 ? Math.floor(delayMs) : 0;
          const clampedDelay = Math.max(0, Math.min(opts.timeoutMs + 5_000, safeMs));
          const handle = setTimeout(() => {
            activeTimers.delete(id);
            if (disposed) return;
            try {
              (onFire as () => void)();
            } catch {
              // isolated timer callback error must never crash host process
            }
          }, clampedDelay);
          handle.unref?.();
          activeTimers.set(id, handle);
        } catch {
          // never throw host exception across VM boundary
        }
      },
      cancelTimer(id: unknown): void {
        try {
          if (typeof id !== "number" || !Number.isFinite(id)) return;
          const handle = activeTimers.get(id);
          if (handle) {
            clearTimeout(handle);
            activeTimers.delete(id);
          }
        } catch {
          // never throw host exception across VM boundary
        }
      },
      finishRun(ok: unknown, payloadJson: unknown): void {
        try {
          if (settled) return;
          settled = true;
          disposeSandbox();
          if (typeof ok !== "boolean" || typeof payloadJson !== "string") {
            rejectRun(new Error("脚本返回值序列化无效"));
            return;
          }
          const parsed = JSON.parse(payloadJson) as Record<string, unknown>;
          if (ok) {
            const result = parsed.hasResult ? decodeVmValueToHost(parsed.value) : undefined;
            resolveRun({ result, timedOut });
          } else {
            const err = new Error(typeof parsed.message === "string" ? parsed.message : "脚本执行失败");
            if (typeof parsed.name === "string" && parsed.name) err.name = parsed.name;
            if (typeof parsed.code === "string") (err as Error & { code?: string }).code = parsed.code;
            rejectRun(err);
          }
        } catch (err) {
          rejectRun(err);
        }
      },
    }),
  );

  const sandbox = Object.create(null) as Record<string, unknown>;
  sandbox.__hpVmBoot = hostBridge;
  const ctx = vm.createContext(sandbox, {
    name: "herdr-pocket-browser-run",
    codeGeneration: { strings: false, wasm: false },
  });

  const attachUserPromise = VM_BOOTSTRAP_SCRIPT.runInContext(ctx) as (p: unknown) => void;

  // Compile user script directly inside an async function body WITHOUT an extra `{ ... }` block
  // so leading `"use strict";` directive prologues remain active while `const page = ...` cleanly
  // shadows global `page` defined on the VM global object.
  const userScript = new vm.Script(`(async function () {\n${opts.script}\n})()`, {
    filename: "browser-run-script.js",
  });

  timeoutHandle = setTimeout(() => {
    if (settled) return;
    settled = true;
    timedOut = true;
    opts.onTimeout();
    disposeSandbox();
    rejectRun(new Error(`浏览器脚本执行超时（${opts.timeoutMs}ms）`));
  }, opts.timeoutMs);
  timeoutHandle.unref?.();

  try {
    const userPromise = userScript.runInContext(ctx, { timeout: opts.timeoutMs });
    attachUserPromise(userPromise);
  } catch (err) {
    if (!settled) {
      settled = true;
      if ((err as { code?: unknown })?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") {
        timedOut = true;
        opts.onTimeout();
      }
      disposeSandbox();
      rejectRun(err);
    }
  }

  return runPromise;
}

const SCRIPT_HELP: Record<string, string> = {
  overview: [
    "herdr-pocket browser run: script API (Node.js ESM, async; not Playwright).",
    "Globals: taskSpace(nameOrId?), listTaskSpaces(), claimTaskSpace(id), takeOverTaskSpace(id), help(topic?), console.",
    "TaskSpace: spaceId, name, ownership, authState, page(label), userPage(), pages(), tabs(), newPage(url?), adopt(labelOrTargetId,{as?}), release(label), waitForControl({timeout}), handOff(reason?,{privateAuth?}), timeline({limit?}), finish({keep}), cdp(method,params).",
    "Page: url() title() info() snapshot(opts?) describe(target) text(selector?,{maxChars?}) links({root?,limit?,includeHash?}) forms({root?,limit?}) timeline({limit?}) screenshot({path?,fullPage?,format?,quality?})",
    "      goto(url,{timeout}) reload() goBack() goForward()",
    "      click/dblclick/hover(target,{label?}) tryClick/tryDblclick/tryHover/tryFill/tryType/trySelectOption (non-throwing in scriptApi v2)",
    "      fill(target,value) type(target,text) press([target,]key) focus(target)",
    "      selectOption(target, value|{value,label,index}|array|null) dragAndDrop(source,target,{label?}) setInputFiles(target,[abs])",
    "      waitForURL/waitForSelector/waitForLoadState('domcontentloaded'|'load'|'networkidle')/waitForFunction/waitForTimeout/waitForResponse(filter)/waitForHuman()",
    "      waitForEvent('popup'|'dialog'|'download'|'console'|'pageerror',{timeout}) waitForFileChooser({timeout})",
    "      acceptDialog(text?) dismissDialog() evaluate(fn,arg) fetch(url,{method,headers,body,timeout,saveAs}) cdp(method,params)",
    "      events({since,kinds,limit}) console({since,limit}) network.list/summary/body/wait/clear verify(expect) close()",
    "      mouse.click/move(x,y,{label?}) mouse.down/up({button?}) mouse.wheel(dx,dy,{label?}) mouse.drag(x,y,toX,toY)",
    "      keyboard.press(key) keyboard.down/up(key) keyboard.type/insertText(text) keyboard.paste(text|{text,html})",
    "Topics: help('selectors') help('extract') help('profiles') help('downloads') help('files') help('events') help('control') help('page.selectOption')",
  ].join("\n"),
  selectors:
    "Targets: @12 / @e12 / ref=12 (snapshot refs), text=foo (case-insensitive substring), text=\"Exact\" (exact), css=... or raw CSS (open shadow DOM searched), loc=css:..., loc=role:button[name='Save'] / [name*='sav'], loc=href:/path, xpath=//a, terminal :has-text(\"x\") / :text-is(\"x\"), suffix >> nth=N (N may be -1). Ambiguous matches fail with candidates; targets scroll into view automatically.",
  extract:
    "Fast read-only extractors (no active-tab steal): await page.text('main', { maxChars: 16000 }) -> clean visible text; await page.links({ root: 'nav', limit: 50 }) -> deduplicated [{ text, href }] with query secrets redacted; await page.forms() -> visible form fields with labels/options (password values redacted); await page.describe('@e3') -> full element geometry/ARIA/selector diagnostics.",
  profiles:
    "Dedicated persistent work profiles: pass --profile-id work (or --auth required) on open/run so login state is isolated on disk and never mixed with ephemeral spaces (PROFILE_MISMATCH). On login/2FA, call task.handOff('reason', { privateAuth: true }) to pause spectator frames & header/body capture during authentication.",
  downloads:
    "const dl = page.waitForEvent('download', { timeout: 30000 }); await page.click('text=Export'); const d = await dl;\nd.url() d.suggestedFilename() await d.path() await d.saveAs('/abs/out.csv') await d.failure() await d.cancel() await d.delete(). Files not saved are removed when the script ends.",
  files:
    "Existing input: await page.setInputFiles('input[type=file]', ['/abs/a.pdf']).\nInput created by a click: const fc = page.waitForFileChooser({ timeout: 10000 }); await page.click('text=Upload'); await (await fc).setFiles('/abs/a.pdf'). Paths must be absolute.",
  events:
    "page.console() -> console + uncaught page errors; page.events({ kinds: ['dialog','popup'] }); page.waitForEvent('console'|'pageerror'|'dialog'|'popup'); page.timeline({ limit: 30 }) -> action-correlated network/console evidence.",
  control:
    "Login / 2FA / CAPTCHA: await task.handOff('reason', { privateAuth: true }) and stop. Only the user can hand control back (button in the app). Next script: const task = await taskSpace(ID); await task.waitForControl({ timeout: 60000 }); const page = task.userPage();",
  "page.selectOption":
    "page.selectOption(target, 'October') matches value or label; { label: 'October' } / { value: '10' } / { index: 9 }; ['a','b'] for <select multiple>; null or [] clears.",
};

/** Text printed by `help(topic?)` inside `herdr-pocket browser run` scripts. */
export function browserScriptHelp(topic?: string): string {
  const key = topic?.trim();
  if (!key) return SCRIPT_HELP.overview!;
  const hit = SCRIPT_HELP[key] ?? SCRIPT_HELP[key.replace(/^page\./, "")];
  if (hit) return hit;
  const lines = SCRIPT_HELP.overview!.split("\n").filter((l) => l.toLowerCase().includes(key.replace(/^page\./, "").toLowerCase()));
  return lines.length ? lines.join("\n") : `No help for "${key}". ${SCRIPT_HELP.overview!.split("\n").at(-1)}`;
}

export const AI_BROWSER_SKILL_GUIDE = `[herdr-pocket:browser:skill] hrp plugin browser usage guide

# hrp plugin browser (alias: hrp browser / herdr-pocket browser)

Resident Chromium (CDP) browser on this host, visible live in Herdr Pocket desktop & mobile apps.
Inside \`run\` scripts call \`help()\` or \`help("downloads")\` (prints directly; do not wrap in \`console.log\`). One-command help: \`hrp plugin browser <cmd> --help\`.

## Practical AI Operation Rules
1. **Snapshot before click**: call \`snapshot\` on any unfamiliar page; act with \`@eN\` / \`@N\` refs; re-snapshot after navigation or DOM changes.
2. **Handoff on gates**: on login, 2FA, or CAPTCHA (\`[HANDOFF_RECOMMENDED]\`), call \`handoff\` / \`task.handOff("reason")\` and stop. Never guess credentials or bypass CAPTCHAs.
3. **Capture network over guessing**: use \`net list|body|wait\` or \`page.waitForResponse()\` / \`page.network.list/body\` to inspect API payloads directly.
4. **Clean finish**: close finished agent pages with \`finish\` (\`task.finish({ keep: [] })\`); pass \`--keep p1\` / \`{ keep: ["p1"] }\` only when handing a page to the user. Never close \`openedBy: "user"\` tabs; never call \`finish()\` on handoff or error.

## Run Multi-Step Scripts (Recommended)

\`\`\`bash
hrp plugin browser run <<'EOF'
const task = await taskSpace("inspect example page");
const page = task.page("p1");
await page.goto("https://example.com");
console.log({ taskSpaceId: task.spaceId, page: page.label });
console.log(await page.snapshot());
EOF
\`\`\`

When heredocs are unavailable: \`hrp plugin browser run -e '<code>'\` (\`browser nodejs\` is an alias).
Scripts run in hostd Node.js (not inside the page): \`window\`/\`document\` exist only inside \`page.evaluate()\`. Use absolute paths and literal inputs (no shell cwd/env). This is a compact custom API (not Playwright — no \`locator()\`, \`getByRole()\`, \`context()\`, \`expect()\`, or \`route()\`); fall back to \`page.evaluate()\` or \`page.cdp()\`.
Only pointer actions accept \`{ label }\` (3–6 word cursor caption): \`click\`, \`dblclick\`, \`hover\`, \`dragAndDrop\`, \`mouse.click\`, \`mouse.move\`, \`mouse.wheel\`.

## Spaces, Rounds & Pages
- One user goal = one TaskSpace: print \`task.spaceId\` and reuse it across rounds (\`listTaskSpaces()\`, \`taskSpace(ID)\`).
- Spaces/tabs persist across runs; JS variables do not. Start with \`p1\` and reuse \`goto()\` instead of opening extra tabs per URL.
- Tab API: \`task.page(label)\`, \`task.newPage(url?)\`, \`task.pages()\`, \`task.tabs()\` (\`label\`, \`targetId\`, \`url\`, \`active\`, \`openedBy\`), \`task.adopt(labelOrTargetId, { as? })\`, \`task.release(label)\` (survives \`finish\`). Times are in ms.

## Page API & Selectors
- Read text before requesting images. \`page.snapshot({ maxChars: 4000 })\` includes [Readable Content] alongside @eN targets. Set \`extractText: false\` for the legacy index. \`page.scroll(480, 0, { snapshotAfter: true })\` and \`page.mouse.wheel(0, 480, { snapshotAfter: true })\` return motion and a fresh snapshot together. If observation fails, retry only the snapshot.
- State & fast read-only extractors: \`url()\`, \`title()\`, \`info()\` (includes open JS \`dialog\`), \`snapshot()\`, \`describe(target)\`, \`text(selector?, { maxChars? })\`, \`links({ root?, limit? })\` (redacted query tokens), \`forms({ root?, limit? })\` (redacted passwords), \`timeline({ limit? })\`, \`screenshot({ path?, fullPage? })\`.
- Navigation & waits: \`goto()\`, \`reload()\`, \`goBack()\`, \`goForward()\`, \`waitForURL()\`, \`waitForSelector()\`, \`waitForLoadState("domcontentloaded" | "load" | "networkidle")\`, \`waitForFunction()\`, \`waitForTimeout()\`, \`waitForResponse(urlPart)\`, \`waitForEvent()\`, \`waitForFileChooser()\`, \`waitForHuman()\`.
- Actions (use \`--script-api v2\` for fail-fast \`BrowserActionError\` + non-throwing \`tryClick\`/\`tryFill\`/\`tryType\`/\`trySelectOption\`): \`click()\`, \`dblclick()\`, \`hover()\`, \`fill()\`, \`type()\`, \`press()\`, \`focus()\`, \`selectOption()\`, \`dragAndDrop()\`, \`setInputFiles()\`, \`acceptDialog(text?)\`, \`dismissDialog()\`.
- Low-level & protocol: \`mouse.click/move/down/up/wheel/drag\`, \`keyboard.press/down/up/type/insertText/paste\` (\`ControlOrMeta\` is portable; \`paste({ text, html })\` skips OS clipboard), \`evaluate(fn, arg)\`, \`fetch(url, { method, headers, body, timeout, saveAs })\`, \`cdp(method, params)\`, \`network.list/summary/body/wait/clear\`, \`events()\`, \`console({ since })\`, \`verify(expect)\`.
- Work profiles & private auth: pass \`--profile-id <id>\` / \`--auth required\` on \`open\`/\`run\` for persistent authenticated profiles; call \`task.handOff("reason", { privateAuth: true })\` on login/MFA gates to blackout spectator frames during authentication.
- Targets (auto-scroll into view; must match one element or fail with \`>> nth=\` candidates): \`@12\` / \`@e12\` / \`ref=12\`, \`text=Sign in\` (substring) / \`text="Sign in"\` (exact), \`loc=css:...\`, \`css=...\` / raw CSS (searches open shadow roots), \`loc=role:button[name='Save']\`, \`loc=role:link[name*="pricing"]\`, \`loc=href:/docs\`, \`xpath=//main//a\`, \`:has-text("...")\`, \`:text-is("...")\`, \`>> nth=N\` (\`-1\` = last).
- Snapshot options: default viewport (prints \`[more content below the viewport: ...]\` if clipped); use \`{ scope: "full_page" }\`, \`{ scope: "subtree", root: "@12" }\`, or \`{ diff: true }\`.
- \`selectOption(target, val)\`: matches value/label, accepts \`{ label }\` / \`{ value }\` / \`{ index }\`, array for multiple, \`null\`/\`[]\` to clear.

## Events, Files & User Control
- Arm waits before triggering clicks:
  \`const popupWait = page.waitForEvent("popup"); await page.click('a[target="_blank"]'); const p2 = await popupWait; await p2.waitForLoadState();\`
  (Click/press receipts also carry \`popups: [{ label, targetId }]\`.)
- Files & downloads (absolute paths only; unsaved temp files are removed when script ends):
  \`setInputFiles("input[type=file]", ["/abs/a.pdf"])\`;
  \`const fc = page.waitForFileChooser({ timeout: 10_000 }); await page.click("text=Upload"); await (await fc).setFiles("/abs/a.pdf");\`
  \`const dlWait = page.waitForEvent("download", { timeout: 30_000 }); await page.click("text=Export"); const dl = await dlWait; await dl.saveAs("/abs/out.csv");\` (\`dl.url()\`, \`dl.suggestedFilename()\`, \`dl.path()\`, \`dl.failure()\`, \`dl.cancel()\`, \`dl.delete()\`).
- User takeover / handoff: \`claimTaskSpace()\` / \`takeOverTaskSpace()\` refuse user-owned spaces; only the user hands control back ("交还 AI"). Resume with:
  \`const task = await taskSpace(ID); await task.waitForControl({ timeout: 60_000 }); const page = task.userPage(); console.log(await page.snapshot());\`

## Compact Recipes
1. **Login / 2FA / CAPTCHA**: \`goto\` → \`snapshot\` (\`[HANDOFF_RECOMMENDED]\`) → \`task.handOff("请登录")\` → after user returns: \`taskSpace(ID)\` → \`task.userPage()\` → \`snapshot()\`.
2. **Forms & downloads**: \`fill("@e4", "...")\` → \`selectOption(...)\` → \`setInputFiles\` / \`waitForFileChooser\` → arm \`waitForEvent("download")\` → click export → \`saveAs("/abs/...")\` → \`verify({ textIncludes: "Saved" })\`.
3. **Popups & API capture**: arm \`waitForEvent("popup")\` and \`waitForResponse("/api/...")\` before clicking; inspect \`network.list({ filter })\` & \`network.body(requestId)\`.
4. **Canvas / visual UI**: \`screenshot()\` → \`mouse.move/down/up/wheel\` & \`keyboard.down/press/paste\` → \`screenshot()\` to verify.
5. **QA regression**: \`goto\` → \`waitForLoadState()\` → \`snapshot({ diff: true })\` → \`console({ since })\` → \`network.list({ filter })\` → \`verify(...)\`.
6. **One-shot CLI**: \`hrp plugin browser open <url>\`, \`snapshot\`, \`click "@e3"\`, \`net list --filter /api/\`, \`download "text=Export" --save-as /abs/x.csv\`, \`cookies status\`, \`handoff --reason "..."\`, \`finish\`.

[herdr-pocket:browser:skill] end of guide`;
