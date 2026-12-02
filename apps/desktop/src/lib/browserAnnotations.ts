/**
 * Pure TypeScript core for built-in browser element grabbing, DOM design-feedback
 * annotations, numbered pin marker syncing, viewport anchoring, Markdown/agent
 * serialization, and Grab/Annotate mode state transitions.
 *
 * Zero React or DOM globals required at import time.
 */

export const ANNOTATION_LIMITS = {
  textSnippetMaxLength: 200,
  nearbyTextEntryMaxLength: 200,
  nearbyTextMaxEntries: 10,
  htmlSnippetMaxLength: 4096,
  ancestorPathMaxEntries: 10,
  nearbyElementsMaxEntries: 6,
  nearbyElementMaxLength: 160,
  selectorMaxLength: 700,
  pathMaxLength: 900,
  cssClassesMaxLength: 500,
  selectedTextMaxLength: 500,
  sourceFileMaxLength: 500,
  reactComponentsMaxLength: 500,
  annotationCommentMaxLength: 2000,
  annotationsMaxPerPage: 20,
  markersMaxPerPage: 50,
  screenshotMaxBytes: 2_097_152,
  imagePathsMaxEntries: 20,
  imagePathMaxLength: 2048,
} as const;

export const ANNOTATION_INTENTS = ["change", "question"] as const;
export type AnnotationIntent = (typeof ANNOTATION_INTENTS)[number];

export const ANNOTATION_VIEWPORT_BRIDGE_PREFIX = "__pocket_annotation_viewport__:";

export interface AnnotationRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ElementGrabScreenshot {
  dataUrl: string;
  width: number;
  height: number;
}

export interface ElementGrabPayload {
  page: {
    sanitizedUrl: string;
    title: string;
    viewportWidth: number;
    viewportHeight: number;
    scrollX: number;
    scrollY: number;
    capturedAt: string;
  };
  target: {
    tagName: string;
    selector: string;
    elementPath: string;
    fullPath: string;
    cssClasses: string;
    textSnippet: string;
    selectedText: string;
    htmlSnippet: string;
    sourceFile: string;
    reactComponents: string;
    nearbyElements: string[];
    isFixed: boolean;
    attributes: Record<string, string>;
    accessibility: {
      role: string;
      accessibleName: string;
    };
    rectViewport: AnnotationRect;
    rectPage: AnnotationRect;
    computedStyles: Record<string, string | undefined>;
  };
  nearbyText: string[];
  ancestorPath: string[];
  screenshot: ElementGrabScreenshot | null;
}

export interface BrowserAnnotation {
  id: string;
  browserPageId: string;
  comment: string;
  intent: AnnotationIntent;
  createdAt: string;
  payload: ElementGrabPayload;
  imagePaths: string[];
}

export interface AnnotationStoreState {
  byPageId: Record<string, BrowserAnnotation[]>;
}

export interface AddAnnotationInput {
  id: string;
  browserPageId: string;
  comment: string;
  intent: AnnotationIntent;
  createdAt: string;
  payload: ElementGrabPayload;
  imagePaths?: string[];
}

export interface AddAnnotationResult {
  state: AnnotationStoreState;
  ok: boolean;
  reason?: "limit-reached" | "empty-comment";
  annotation?: BrowserAnnotation;
}

export interface AnnotationUpdatePatch {
  comment?: string;
  intent?: AnnotationIntent;
  imagePaths?: string[];
}

export interface OverlayViewportSnapshot {
  scrollX: number;
  scrollY: number;
  viewportWidth?: number;
  target?: AnnotationRect;
}

export interface OverlayViewportState extends OverlayViewportSnapshot {
  version: number;
}

export type AnnotationAnchorSide = "bottom" | "top" | "right" | "left";

export interface AnnotationAnchor {
  x: number;
  y: number;
  side: AnnotationAnchorSide;
}

export interface AnnotationPinMarker {
  id: string;
  index: number;
  badge: number;
  isFixed: boolean;
  rectPage: AnnotationRect;
  rectViewport: AnnotationRect;
}

export interface AnnotationMarkerBridgePayload {
  enabled: boolean;
  emitViewport: boolean;
  markers: AnnotationPinMarker[];
  selectionId?: string;
  token: string;
}

export interface GrabModeState {
  status: "idle" | "armed" | "confirming" | "error";
  intent: "copy" | "annotate";
  pendingAnnotation: ElementGrabPayload | null;
  selectedPayload: ElementGrabPayload | null;
  contextMenuOpen: boolean;
  error: string | null;
}

export type GrabModeAction =
  | { type: "toggle"; intent: "copy" | "annotate" }
  | { type: "picked"; payload: ElementGrabPayload; viaContextMenu?: boolean }
  | { type: "shortcut"; key: "c" | "s" | "Escape"; hoveredPayload?: ElementGrabPayload | null }
  | { type: "commit-annotation" }
  | { type: "cancel-annotation" }
  | { type: "error"; message: string }
  | { type: "reset" };

export interface GrabModeTransition {
  state: GrabModeState;
  effect:
    | "none"
    | "copy-context"
    | "copy-screenshot"
    | "open-annotation-popover"
    | "open-context-menu"
    | "disarm";
  effectPayload?: ElementGrabPayload | null;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

const ALLOWED_ATTRIBUTES = new Set([
  "id",
  "class",
  "name",
  "type",
  "role",
  "href",
  "src",
  "alt",
  "title",
  "placeholder",
  "for",
  "action",
  "method",
]);

const URL_ATTRIBUTES = new Set(["href", "src", "action"]);

const SENSITIVE_VALUE_SUBSTRINGS = [
  "access_token",
  "auth_token",
  "api_key",
  "apikey",
  "client_secret",
  "oauth_state",
  "x-amz-",
  "session_id",
  "sessionid",
  "csrf",
  "secret",
  "password",
  "passwd",
  "authorization",
  "token",
] as const;

const VIEWPORT_BRIDGE_TOKEN_RE = /^[a-zA-Z0-9_-]{16,80}$/;
const PNG_DATA_URL_PREFIX = "data:image/png;base64,";
const BASE64_BODY_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const DEFAULT_POPOVER_HEIGHT = 240;
const DEFAULT_POPOVER_WIDTH = 352;
const POPOVER_CLEARANCE_PX = 22;
const ANCHOR_EDGE_CLAMP_PX = 12;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function finiteNumber(value: unknown, min?: number): number {
  const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
  return min !== undefined ? Math.max(min, n) : n;
}

function boundString(value: unknown, maxLength: number): string {
  if (typeof value !== "string") return "";
  return value.length > maxLength ? value.slice(0, maxLength) : value;
}

function boundStringArray(value: unknown, maxEntries: number, maxEntryLength: number): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (out.length >= maxEntries) break;
    if (typeof item !== "string") continue;
    out.push(item.length > maxEntryLength ? item.slice(0, maxEntryLength) : item);
  }
  return out;
}

function sanitizeRect(raw: unknown): AnnotationRect {
  if (!isRecord(raw)) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  return {
    x: finiteNumber(raw.x),
    y: finiteNumber(raw.y),
    width: finiteNumber(raw.width, 0),
    height: finiteNumber(raw.height, 0),
  };
}

function containsSensitiveValue(value: string): boolean {
  const lower = value.toLowerCase();
  for (const needle of SENSITIVE_VALUE_SUBSTRINGS) {
    if (lower.includes(needle)) return true;
  }
  return false;
}

function sanitizeAttributes(raw: unknown): Record<string, string> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string> = {};
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (typeof rawVal !== "string") continue;
    const key = rawKey.trim().toLowerCase();
    if (!key) continue;
    if (!ALLOWED_ATTRIBUTES.has(key) && !key.startsWith("aria-")) continue;

    if (containsSensitiveValue(rawVal)) {
      out[key] = "[redacted]";
      continue;
    }

    if (URL_ATTRIBUTES.has(key)) {
      out[key] = sanitizeAnnotationUrl(rawVal);
      continue;
    }

    out[key] = boundString(rawVal, ANNOTATION_LIMITS.cssClassesMaxLength);
  }
  return out;
}

function sanitizeComputedStyles(raw: unknown): Record<string, string | undefined> {
  if (!isRecord(raw)) return {};
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") continue;
    const key = k.trim();
    if (!key) continue;
    out[key] = boundString(v, 200);
  }
  return out;
}

function sanitizeScreenshot(raw: unknown): ElementGrabScreenshot | null {
  if (!isRecord(raw)) return null;
  const dataUrl = raw.dataUrl;
  if (typeof dataUrl !== "string" || !dataUrl.startsWith(PNG_DATA_URL_PREFIX)) {
    return null;
  }
  const b64 = dataUrl.slice(PNG_DATA_URL_PREFIX.length);
  if (!b64 || !BASE64_BODY_RE.test(b64)) {
    return null;
  }
  const padding = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  const decodedBytes = Math.floor((b64.length * 3) / 4) - padding;
  if (decodedBytes <= 0 || decodedBytes > ANNOTATION_LIMITS.screenshotMaxBytes) {
    return null;
  }
  return {
    dataUrl,
    width: finiteNumber(raw.width, 0),
    height: finiteNumber(raw.height, 0),
  };
}

function parseOptionalTargetRect(raw: unknown): AnnotationRect | undefined {
  if (!isRecord(raw)) return undefined;
  const { x, y, width, height } = raw;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width < 0 ||
    height < 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

function rectsEqual(a: AnnotationRect | undefined, b: AnnotationRect | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

function longestBacktickRun(text: string): number {
  let maxRun = 0;
  for (const m of text.matchAll(/`+/g)) {
    if (m[0].length > maxRun) {
      maxRun = m[0].length;
    }
  }
  return maxRun;
}

function formatInlineCode(value: string): string {
  const fence = "`".repeat(longestBacktickRun(value) + 1);
  if (value.startsWith("`") || value.endsWith("`")) {
    return `${fence} ${value} ${fence}`;
  }
  return `${fence}${value}${fence}`;
}

function formatCodeFence(code: string, lang: string): string {
  const fence = "`".repeat(Math.max(4, longestBacktickRun(code) + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}

function normalizeInlineWhitespace(value: string): string {
  return value.trim().replace(/\s+/g, " ");
}

function urlPathLabel(sanitizedUrl: string): string {
  if (!sanitizedUrl) return "/";
  if (sanitizedUrl === "about:blank") return "about:blank";
  try {
    const parsed = new URL(sanitizedUrl);
    return parsed.pathname || "/";
  } catch {
    return sanitizedUrl;
  }
}

function toStylePropertyName(key: string): string {
  if (key === "backgroundColor" || key === "background-color") {
    return "background";
  }
  return key.replace(/[A-Z]/g, (ch) => `-${ch.toLowerCase()}`);
}

function formatDiagnosticComputedStyles(styles: Record<string, string | undefined>): string[] {
  const lines: string[] = [];
  for (const [rawKey, rawVal] of Object.entries(styles)) {
    if (typeof rawVal !== "string") continue;
    const val = rawVal.trim();
    if (!val) continue;
    const lowerVal = val.toLowerCase();
    if (lowerVal === "auto" || lowerVal === "normal") continue;

    const prop = toStylePropertyName(rawKey.trim());
    if (!prop) continue;
    if (prop === "position" && lowerVal === "static") continue;
    if (prop === "display" && lowerVal === "inline") continue;
    if (
      prop === "background" &&
      (lowerVal === "rgba(0, 0, 0, 0)" || lowerVal === "rgba(0,0,0,0)" || lowerVal === "transparent")
    ) {
      continue;
    }

    lines.push(`- ${prop}: ${val}`);
  }
  return lines;
}

function formatAnnotationHeadingTarget(payload: ElementGrabPayload): string {
  const parts: string[] = [];
  const reactComponents = normalizeInlineWhitespace(payload.target.reactComponents);
  if (reactComponents) parts.push(reactComponents);

  const tagName = normalizeInlineWhitespace(payload.target.tagName);
  if (tagName) parts.push(tagName);

  const label = normalizeInlineWhitespace(
    payload.target.accessibility.accessibleName || payload.target.textSnippet,
  );
  if (label) parts.push(`"${label}"`);

  return parts.join(" ") || "element";
}

// ---------------------------------------------------------------------------
// 1. Payload Sanitization
// ---------------------------------------------------------------------------

export function sanitizeAnnotationUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  if (trimmed === "about:blank") return "about:blank";

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return "";
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "file:") {
    return "";
  }

  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

export function sanitizeElementGrabPayload(raw: unknown): ElementGrabPayload | null {
  if (!isRecord(raw) || !isRecord(raw.page) || !isRecord(raw.target)) {
    return null;
  }

  const page = raw.page;
  const target = raw.target;
  const acc = isRecord(target.accessibility) ? target.accessibility : {};

  const rawPageUrl =
    typeof page.sanitizedUrl === "string"
      ? page.sanitizedUrl
      : typeof page.url === "string"
        ? page.url
        : "";

  return {
    page: {
      sanitizedUrl: sanitizeAnnotationUrl(rawPageUrl),
      title: boundString(page.title, 300),
      viewportWidth: finiteNumber(page.viewportWidth, 0),
      viewportHeight: finiteNumber(page.viewportHeight, 0),
      scrollX: finiteNumber(page.scrollX),
      scrollY: finiteNumber(page.scrollY),
      capturedAt: boundString(page.capturedAt, 100),
    },
    target: {
      tagName: boundString(target.tagName, 64).trim().toLowerCase(),
      selector: boundString(target.selector, ANNOTATION_LIMITS.selectorMaxLength),
      elementPath: boundString(target.elementPath, ANNOTATION_LIMITS.pathMaxLength),
      fullPath: boundString(target.fullPath, ANNOTATION_LIMITS.pathMaxLength),
      cssClasses: boundString(target.cssClasses, ANNOTATION_LIMITS.cssClassesMaxLength),
      textSnippet: boundString(target.textSnippet, ANNOTATION_LIMITS.textSnippetMaxLength),
      selectedText: boundString(target.selectedText, ANNOTATION_LIMITS.selectedTextMaxLength),
      htmlSnippet: boundString(target.htmlSnippet, ANNOTATION_LIMITS.htmlSnippetMaxLength),
      sourceFile: boundString(target.sourceFile, ANNOTATION_LIMITS.sourceFileMaxLength),
      reactComponents: boundString(target.reactComponents, ANNOTATION_LIMITS.reactComponentsMaxLength),
      nearbyElements: boundStringArray(
        target.nearbyElements,
        ANNOTATION_LIMITS.nearbyElementsMaxEntries,
        ANNOTATION_LIMITS.nearbyElementMaxLength,
      ),
      isFixed: Boolean(target.isFixed),
      attributes: sanitizeAttributes(target.attributes),
      accessibility: {
        role: boundString(acc.role, 100),
        accessibleName: boundString(acc.accessibleName, 300),
      },
      rectViewport: sanitizeRect(target.rectViewport),
      rectPage: sanitizeRect(target.rectPage),
      computedStyles: sanitizeComputedStyles(target.computedStyles),
    },
    nearbyText: boundStringArray(
      raw.nearbyText,
      ANNOTATION_LIMITS.nearbyTextMaxEntries,
      ANNOTATION_LIMITS.nearbyTextEntryMaxLength,
    ),
    ancestorPath: boundStringArray(
      raw.ancestorPath,
      ANNOTATION_LIMITS.ancestorPathMaxEntries,
      ANNOTATION_LIMITS.pathMaxLength,
    ),
    screenshot: sanitizeScreenshot(raw.screenshot),
  };
}

// ---------------------------------------------------------------------------
// 2. Per-Page Annotation Store
// ---------------------------------------------------------------------------

export function createAnnotationStoreState(): AnnotationStoreState {
  return { byPageId: {} };
}

export function getPageAnnotations(
  state: AnnotationStoreState,
  browserPageId: string,
): BrowserAnnotation[] {
  return state.byPageId[browserPageId] ?? [];
}

export function isPageAnnotationLimitReached(
  state: AnnotationStoreState,
  browserPageId: string,
): boolean {
  return getPageAnnotations(state, browserPageId).length >= ANNOTATION_LIMITS.annotationsMaxPerPage;
}

export function addPageAnnotation(
  state: AnnotationStoreState,
  input: AddAnnotationInput,
): AddAnnotationResult {
  const trimmedComment = typeof input.comment === "string" ? input.comment.trim() : "";
  if (!trimmedComment) {
    return { state, ok: false, reason: "empty-comment" };
  }

  const existing = state.byPageId[input.browserPageId] ?? [];
  if (existing.length >= ANNOTATION_LIMITS.annotationsMaxPerPage) {
    return { state, ok: false, reason: "limit-reached" };
  }

  const comment = trimmedComment.slice(0, ANNOTATION_LIMITS.annotationCommentMaxLength);
  const intent: AnnotationIntent = input.intent === "question" ? "question" : "change";
  const payloadWithoutScreenshot: ElementGrabPayload = {
    ...input.payload,
    screenshot: null,
  };
  const imagePaths = boundStringArray(
    input.imagePaths,
    ANNOTATION_LIMITS.imagePathsMaxEntries,
    ANNOTATION_LIMITS.imagePathMaxLength,
  );

  const annotation: BrowserAnnotation = {
    id: input.id,
    browserPageId: input.browserPageId,
    comment,
    intent,
    createdAt: input.createdAt,
    payload: payloadWithoutScreenshot,
    imagePaths,
  };

  return {
    state: {
      byPageId: {
        ...state.byPageId,
        [input.browserPageId]: [...existing, annotation],
      },
    },
    ok: true,
    annotation,
  };
}

export function updatePageAnnotation(
  state: AnnotationStoreState,
  browserPageId: string,
  annotationId: string,
  patch: AnnotationUpdatePatch,
): AnnotationStoreState {
  const existing = state.byPageId[browserPageId];
  if (!existing) return state;

  const idx = existing.findIndex((item) => item.id === annotationId);
  if (idx === -1) return state;

  const current = existing[idx]!;
  let nextComment = current.comment;
  if (typeof patch.comment === "string") {
    const trimmed = patch.comment.trim();
    if (trimmed) {
      nextComment = trimmed.slice(0, ANNOTATION_LIMITS.annotationCommentMaxLength);
    }
  }

  const nextIntent: AnnotationIntent =
    patch.intent === "change" || patch.intent === "question" ? patch.intent : current.intent;
  const nextImagePaths =
    patch.imagePaths !== undefined
      ? boundStringArray(
          patch.imagePaths,
          ANNOTATION_LIMITS.imagePathsMaxEntries,
          ANNOTATION_LIMITS.imagePathMaxLength,
        )
      : [...current.imagePaths];

  const updated: BrowserAnnotation = {
    ...current,
    comment: nextComment,
    intent: nextIntent,
    imagePaths: nextImagePaths,
  };

  const nextList = existing.slice();
  nextList[idx] = updated;

  return {
    byPageId: {
      ...state.byPageId,
      [browserPageId]: nextList,
    },
  };
}

export function deletePageAnnotation(
  state: AnnotationStoreState,
  browserPageId: string,
  annotationId: string,
): AnnotationStoreState {
  const existing = state.byPageId[browserPageId];
  if (!existing) return state;
  const nextList = existing.filter((item) => item.id !== annotationId);
  if (nextList.length === existing.length) return state;

  return {
    byPageId: {
      ...state.byPageId,
      [browserPageId]: nextList,
    },
  };
}

export function clearPageAnnotations(
  state: AnnotationStoreState,
  browserPageId: string,
): AnnotationStoreState {
  if (!(browserPageId in state.byPageId)) return state;
  const nextByPageId = { ...state.byPageId };
  delete nextByPageId[browserPageId];
  return { byPageId: nextByPageId };
}

export function removeDeliveredAnnotations(
  state: AnnotationStoreState,
  browserPageId: string,
  deliveredIds: readonly string[],
): AnnotationStoreState {
  const existing = state.byPageId[browserPageId];
  if (!existing || deliveredIds.length === 0) return state;
  const deliveredSet = new Set(deliveredIds);
  const nextList = existing.filter((item) => !deliveredSet.has(item.id));
  if (nextList.length === existing.length) return state;

  return {
    byPageId: {
      ...state.byPageId,
      [browserPageId]: nextList,
    },
  };
}

// ---------------------------------------------------------------------------
// 3. Viewport Anchoring & Bridge Parsing
// ---------------------------------------------------------------------------

export function isValidViewportBridgeToken(token: unknown): boolean {
  return typeof token === "string" && VIEWPORT_BRIDGE_TOKEN_RE.test(token);
}

export function parseAnnotationViewportMessage(
  message: unknown,
  expectedToken: string,
): OverlayViewportSnapshot | null {
  if (typeof message !== "string" || !isValidViewportBridgeToken(expectedToken)) {
    return null;
  }

  const expectedPrefix = `${ANNOTATION_VIEWPORT_BRIDGE_PREFIX}${expectedToken}:`;
  if (!message.startsWith(expectedPrefix)) {
    return null;
  }

  const body = message.slice(expectedPrefix.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }

  if (!isRecord(parsed)) return null;
  const { scrollX, scrollY } = parsed;
  if (
    typeof scrollX !== "number" ||
    typeof scrollY !== "number" ||
    !Number.isFinite(scrollX) ||
    !Number.isFinite(scrollY)
  ) {
    return null;
  }

  const snapshot: OverlayViewportSnapshot = { scrollX, scrollY };

  if (
    typeof parsed.viewportWidth === "number" &&
    Number.isFinite(parsed.viewportWidth) &&
    parsed.viewportWidth > 0
  ) {
    snapshot.viewportWidth = parsed.viewportWidth;
  }

  const target = parseOptionalTargetRect(parsed.target);
  if (target !== undefined) {
    snapshot.target = target;
  }

  return snapshot;
}

export function mergeOverlayViewportState(
  prev: OverlayViewportState,
  next: OverlayViewportSnapshot,
): OverlayViewportState {
  const unchanged =
    prev.version > 0 &&
    prev.scrollX === next.scrollX &&
    prev.scrollY === next.scrollY &&
    prev.viewportWidth === next.viewportWidth &&
    rectsEqual(prev.target, next.target);

  if (unchanged) {
    return prev;
  }

  const merged: OverlayViewportState = {
    scrollX: next.scrollX,
    scrollY: next.scrollY,
    version: prev.version === 0 ? 1 : prev.version + 1,
  };
  if (next.viewportWidth !== undefined) {
    merged.viewportWidth = next.viewportWidth;
  }
  if (next.target !== undefined) {
    merged.target = { ...next.target };
  }
  return merged;
}

export function resolveTargetViewportRect(
  payload: ElementGrabPayload,
  viewport: OverlayViewportState,
): AnnotationRect {
  if (viewport.target) {
    return { ...viewport.target };
  }
  if (payload.target.isFixed) {
    return { ...payload.target.rectViewport };
  }

  const scrollX = viewport.version > 0 ? viewport.scrollX : payload.page.scrollX;
  const scrollY = viewport.version > 0 ? viewport.scrollY : payload.page.scrollY;

  return {
    x: payload.target.rectPage.x - scrollX,
    y: payload.target.rectPage.y - scrollY,
    width: payload.target.rectPage.width,
    height: payload.target.rectPage.height,
  };
}

export function resolveAnnotationAnchor(args: {
  payload: ElementGrabPayload;
  containerRect: AnnotationRect;
  webviewRect: AnnotationRect;
  viewport: OverlayViewportState;
  popoverHeight?: number | null;
  popoverWidth?: number | null;
}): AnnotationAnchor {
  const { payload, containerRect, webviewRect, viewport, popoverHeight, popoverWidth } = args;
  const targetRect = resolveTargetViewportRect(payload, viewport);

  const effectiveViewportWidth =
    typeof viewport.viewportWidth === "number" &&
    Number.isFinite(viewport.viewportWidth) &&
    viewport.viewportWidth > 0
      ? viewport.viewportWidth
      : payload.page.viewportWidth > 0
        ? payload.page.viewportWidth
        : webviewRect.width > 0
          ? webviewRect.width
          : 1;

  const scale =
    webviewRect.width > 0 && effectiveViewportWidth > 0
      ? webviewRect.width / effectiveViewportWidth
      : 1;

  const offsetX = webviewRect.x - containerRect.x;
  const offsetY = webviewRect.y - containerRect.y;

  const left = offsetX + targetRect.x * scale;
  const top = offsetY + targetRect.y * scale;
  const width = targetRect.width * scale;
  const height = targetRect.height * scale;
  const right = left + width;
  const bottom = top + height;

  const popH =
    typeof popoverHeight === "number" && Number.isFinite(popoverHeight) && popoverHeight > 0
      ? popoverHeight
      : DEFAULT_POPOVER_HEIGHT;
  const popW =
    typeof popoverWidth === "number" && Number.isFinite(popoverWidth) && popoverWidth > 0
      ? popoverWidth
      : DEFAULT_POPOVER_WIDTH;

  const spaceBottom = containerRect.height - bottom;
  const spaceTop = top;
  const spaceRight = containerRect.width - right;
  const spaceLeft = left;

  let side: AnnotationAnchorSide;
  if (spaceBottom >= popH + POPOVER_CLEARANCE_PX) {
    side = "bottom";
  } else if (spaceTop >= popH + POPOVER_CLEARANCE_PX) {
    side = "top";
  } else if (spaceRight >= popW + POPOVER_CLEARANCE_PX) {
    side = "right";
  } else if (spaceLeft >= popW + POPOVER_CLEARANCE_PX) {
    side = "left";
  } else {
    side = spaceBottom >= spaceTop ? "bottom" : "top";
  }

  let rawX: number;
  let rawY: number;
  if (side === "bottom") {
    rawX = left + width / 2;
    rawY = bottom;
  } else if (side === "top") {
    rawX = left + width / 2;
    rawY = top;
  } else if (side === "right") {
    rawX = right;
    rawY = top + height / 2;
  } else {
    rawX = left;
    rawY = top + height / 2;
  }

  const maxX = Math.max(ANCHOR_EDGE_CLAMP_PX, containerRect.width - ANCHOR_EDGE_CLAMP_PX);
  const maxY = Math.max(ANCHOR_EDGE_CLAMP_PX, containerRect.height - ANCHOR_EDGE_CLAMP_PX);

  return {
    x: Math.min(maxX, Math.max(ANCHOR_EDGE_CLAMP_PX, rawX)),
    y: Math.min(maxY, Math.max(ANCHOR_EDGE_CLAMP_PX, rawY)),
    side,
  };
}

// ---------------------------------------------------------------------------
// 4. Numbered Pin Marker Sync
// ---------------------------------------------------------------------------

export function urlsMatchIgnoringQueryAndHash(a: string, b: string): boolean {
  const sa = sanitizeAnnotationUrl(a);
  const sb = sanitizeAnnotationUrl(b);
  return Boolean(sa && sb && sa === sb);
}

export function buildAnnotationPinMarkers(
  annotations: readonly BrowserAnnotation[],
  currentDocumentUrl: string | null,
): AnnotationPinMarker[] {
  if (!currentDocumentUrl) return [];
  const currentSanitized = sanitizeAnnotationUrl(currentDocumentUrl);
  if (!currentSanitized) return [];

  const markers: AnnotationPinMarker[] = [];
  for (const ann of annotations) {
    if (markers.length >= ANNOTATION_LIMITS.markersMaxPerPage) break;
    if (!urlsMatchIgnoringQueryAndHash(ann.payload.page.sanitizedUrl, currentSanitized)) {
      continue;
    }
    const index = markers.length;
    markers.push({
      id: ann.id,
      index,
      badge: index + 1,
      isFixed: ann.payload.target.isFixed,
      rectPage: { ...ann.payload.target.rectPage },
      rectViewport: { ...ann.payload.target.rectViewport },
    });
  }
  return markers;
}

export function buildAnnotationMarkerBridgePayload(args: {
  annotations: readonly BrowserAnnotation[];
  currentDocumentUrl: string | null;
  pendingPayload: ElementGrabPayload | null;
  surfaceActive: boolean;
  token: string;
}): AnnotationMarkerBridgePayload {
  const { annotations, currentDocumentUrl, pendingPayload, surfaceActive, token } = args;
  const markers = surfaceActive
    ? buildAnnotationPinMarkers(annotations, currentDocumentUrl)
    : [];
  const emitViewport = pendingPayload !== null;
  const enabled = Boolean(surfaceActive && (emitViewport || markers.length > 0));
  const selectionId = pendingPayload?.page.capturedAt;

  return {
    enabled,
    emitViewport,
    markers,
    ...(selectionId !== undefined ? { selectionId } : {}),
    token,
  };
}

// ---------------------------------------------------------------------------
// 5. Markdown & Grab Context Serializers + Grab Mode State Machine
// ---------------------------------------------------------------------------

export function formatAnnotationsMarkdown(
  annotations: readonly BrowserAnnotation[],
  options?: { includeDiagnostics?: boolean },
): string {
  if (annotations.length === 0) return "";
  const includeDiagnostics = Boolean(options?.includeDiagnostics);

  const grouped = new Map<string, BrowserAnnotation[]>();
  for (const ann of annotations) {
    const key = ann.payload.page.sanitizedUrl || "";
    const bucket = grouped.get(key);
    if (bucket) {
      bucket.push(ann);
    } else {
      grouped.set(key, [ann]);
    }
  }

  const lines: string[] = [];
  if (grouped.size > 1) {
    lines.push("## Design Feedback across pages", "");
  }

  let seq = 0;
  for (const [pageUrl, pageItems] of grouped.entries()) {
    lines.push(`## Design Feedback: ${urlPathLabel(pageUrl)}`);
    if (pageUrl) {
      lines.push(`**URL:** ${pageUrl}`);
    }
    lines.push("");

    for (const ann of pageItems) {
      seq += 1;
      const { payload } = ann;
      const { page, target } = payload;

      lines.push(`### ${seq}. ${formatAnnotationHeadingTarget(payload)}`);
      lines.push(`**Intent:** ${ann.intent}`);
      if (target.selector) {
        lines.push(`**Selector:** ${formatInlineCode(target.selector)}`);
      }
      if (target.sourceFile) {
        lines.push(`**Source:** ${target.sourceFile}`);
      }
      const selectedText = normalizeInlineWhitespace(target.selectedText);
      const textSnippet = normalizeInlineWhitespace(target.textSnippet);
      if (selectedText) {
        lines.push(`**Selected text:** "${selectedText}"`);
      } else if (textSnippet) {
        lines.push(`**Text:** "${textSnippet}"`);
      }
      lines.push(`**Feedback:** ${normalizeInlineWhitespace(ann.comment)}`);

      if (ann.imagePaths.length > 0) {
        lines.push("**Images (open these files):**");
        for (const imgPath of ann.imagePaths) {
          lines.push(`- ${imgPath}`);
        }
      }

      if (includeDiagnostics) {
        lines.push(`**Browser tab id:** ${ann.browserPageId}`);
        lines.push(
          `**Viewport:** ${Math.round(page.viewportWidth)}x${Math.round(page.viewportHeight)}`,
        );
        if (target.elementPath) {
          lines.push(`**Location:** ${formatInlineCode(target.elementPath)}`);
        }
        if (target.reactComponents) {
          lines.push(`**React:** ${target.reactComponents}`);
        }
        const rv = target.rectViewport;
        lines.push(
          `**Bounds:** x=${Math.round(rv.x)}, y=${Math.round(rv.y)}, ${Math.round(rv.width)}x${Math.round(rv.height)}`,
        );
        if (target.cssClasses) {
          lines.push(`**Classes:** ${formatInlineCode(target.cssClasses)}`);
        }
        if (payload.nearbyText.length > 0) {
          lines.push("**Nearby text:**");
          for (const t of payload.nearbyText) {
            lines.push(`- ${t}`);
          }
        }
        if (target.nearbyElements.length > 0) {
          lines.push("**Nearby elements:**");
          for (const el of target.nearbyElements) {
            lines.push(`- ${el}`);
          }
        }
        const styleLines = formatDiagnosticComputedStyles(target.computedStyles);
        if (styleLines.length > 0) {
          lines.push("**Computed styles:**");
          lines.push(...styleLines);
        }
        if (target.fullPath) {
          lines.push(`**Full DOM path:** ${formatInlineCode(target.fullPath)}`);
        }
        if (target.htmlSnippet) {
          lines.push("**HTML:**");
          lines.push(formatCodeFence(target.htmlSnippet, "html"));
        }
      }

      lines.push("");
    }
  }

  return lines.join("\n").trimEnd();
}

export function formatGrabContext(payload: ElementGrabPayload): string {
  const { page, target } = payload;
  const lines: string[] = [];

  lines.push(`Attached browser context from ${page.sanitizedUrl || "about:blank"}`);
  lines.push("Selected element:");
  lines.push(target.tagName || "element");

  const accessibleName = normalizeInlineWhitespace(target.accessibility.accessibleName);
  if (accessibleName) {
    lines.push(`Accessible name: "${accessibleName}"`);
  }
  const role = normalizeInlineWhitespace(target.accessibility.role);
  if (role) {
    lines.push(`Role: ${role}`);
  }
  if (target.selector) {
    lines.push(`Selector: ${target.selector}`);
  }
  if (target.sourceFile) {
    lines.push(`Source: ${target.sourceFile}`);
  }
  if (target.reactComponents) {
    lines.push(`React: ${target.reactComponents}`);
  }
  lines.push(
    `Dimensions: ${Math.round(target.rectViewport.width)}x${Math.round(target.rectViewport.height)}`,
  );

  const text = normalizeInlineWhitespace(target.selectedText || target.textSnippet);
  if (text) {
    lines.push(`Text content: "${text}"`);
  }
  if (payload.nearbyText.length > 0) {
    lines.push(`Nearby context: ${payload.nearbyText.join(" | ")}`);
  }

  const styleLines = formatDiagnosticComputedStyles(target.computedStyles);
  if (styleLines.length > 0) {
    lines.push("Computed styles:");
    lines.push(...styleLines);
  }

  if (target.htmlSnippet) {
    lines.push("HTML:");
    lines.push(target.htmlSnippet);
  }

  if (payload.ancestorPath.length > 0) {
    lines.push(`Ancestor path: ${payload.ancestorPath.join(" > ")}`);
  }
  if (target.fullPath) {
    lines.push(`Full DOM path: ${target.fullPath}`);
  }

  return lines.join("\n");
}

export function createGrabModeState(): GrabModeState {
  return {
    status: "idle",
    intent: "copy",
    pendingAnnotation: null,
    selectedPayload: null,
    contextMenuOpen: false,
    error: null,
  };
}

export function transitionGrabMode(
  state: GrabModeState,
  action: GrabModeAction,
): GrabModeTransition {
  switch (action.type) {
    case "reset": {
      const wasActive = state.status !== "idle";
      return {
        state: createGrabModeState(),
        effect: wasActive ? "disarm" : "none",
      };
    }

    case "error": {
      return {
        state: {
          ...state,
          status: "error",
          pendingAnnotation: null,
          contextMenuOpen: false,
          error: action.message,
        },
        effect: "none",
      };
    }

    case "toggle": {
      if (state.status !== "idle" && state.intent === action.intent) {
        return {
          state: {
            status: "idle",
            intent: action.intent,
            pendingAnnotation: null,
            selectedPayload: null,
            contextMenuOpen: false,
            error: null,
          },
          effect: "disarm",
        };
      }
      return {
        state: {
          status: "armed",
          intent: action.intent,
          pendingAnnotation: null,
          selectedPayload: null,
          contextMenuOpen: false,
          error: null,
        },
        effect: "none",
      };
    }

    case "picked": {
      if (state.intent === "annotate") {
        return {
          state: {
            ...state,
            status: "confirming",
            pendingAnnotation: action.payload,
            selectedPayload: action.payload,
            contextMenuOpen: false,
            error: null,
          },
          effect: "open-annotation-popover",
          effectPayload: action.payload,
        };
      }

      if (action.viaContextMenu) {
        return {
          state: {
            ...state,
            status: "confirming",
            selectedPayload: action.payload,
            contextMenuOpen: true,
            error: null,
          },
          effect: "open-context-menu",
          effectPayload: action.payload,
        };
      }

      return {
        state: {
          ...state,
          status: "confirming",
          selectedPayload: action.payload,
          contextMenuOpen: false,
          error: null,
        },
        effect: "copy-context",
        effectPayload: action.payload,
      };
    }

    case "shortcut": {
      if (action.key === "Escape") {
        if (state.pendingAnnotation !== null) {
          return {
            state: {
              ...state,
              status: "armed",
              pendingAnnotation: null,
              contextMenuOpen: false,
              error: null,
            },
            effect: "none",
          };
        }
        if (state.contextMenuOpen) {
          return {
            state: {
              ...state,
              status: "armed",
              contextMenuOpen: false,
              error: null,
            },
            effect: "none",
          };
        }
        if (state.status !== "idle") {
          return {
            state: {
              ...createGrabModeState(),
              intent: state.intent,
            },
            effect: "disarm",
          };
        }
        return { state, effect: "none" };
      }

      // C / S shortcuts only fire in copy intent (never in annotate intent)
      if (state.status === "idle" || state.intent !== "copy") {
        return { state, effect: "none" };
      }

      const targetPayload = action.hoveredPayload ?? state.selectedPayload;
      if (!targetPayload) {
        return { state, effect: "none" };
      }

      if (action.key === "c") {
        return {
          state: {
            ...state,
            status: "confirming",
            selectedPayload: targetPayload,
            contextMenuOpen: false,
            error: null,
          },
          effect: "copy-context",
          effectPayload: targetPayload,
        };
      }

      if (action.key === "s") {
        return {
          state: {
            ...state,
            status: "confirming",
            selectedPayload: targetPayload,
            contextMenuOpen: false,
            error: null,
          },
          effect: "copy-screenshot",
          effectPayload: targetPayload,
        };
      }

      return { state, effect: "none" };
    }

    case "commit-annotation":
    case "cancel-annotation": {
      return {
        state: {
          ...state,
          status: "armed",
          pendingAnnotation: null,
          contextMenuOpen: false,
          error: null,
        },
        effect: "none",
      };
    }
  }
}
