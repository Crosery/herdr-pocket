/**
 * Pure deterministic `surfaceId` contract helpers for Heavy HTML isolated previews.
 * Must mirror `apps/desktop/src-tauri/src/browser.rs::label_for` (`<= 32` ASCII `[A-Za-z0-9:_-]`).
 */
export const BROWSER_SURFACE_ID_MAX_LEN = 32;
export const BROWSER_SURFACE_ID_RE = /^[A-Za-z0-9:_-]{1,32}$/;

export function isValidBrowserSurfaceId(id: string): boolean {
  return id.length > 0 && id.length <= BROWSER_SURFACE_ID_MAX_LEN && BROWSER_SURFACE_ID_RE.test(id);
}

/** Deterministic 64-bit FNV-1a (two independent 32-bit lanes) encoded as 16 lowercase hex chars. */
function fnv1a64Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    h1 ^= b;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= b ^ ((i & 0xff) * 31);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * Formats a compact, collision-resistant surface ID for heavy HTML isolated previews
 * strictly within Rust `browser.rs::label_for` bounds (`<= 28` chars, `[a-z0-9:_-]`).
 */
export function formatIsolatedHtmlSurfaceId(
  instanceId: number | string,
  deviceId: string | undefined,
  filePath: string,
): string {
  const cleanInstance =
    String(instanceId)
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, "")
      .slice(0, 8) || "0";
  const hash12 = fnv1a64Hex(`${deviceId || "local"}\0${filePath}`).slice(0, 12);
  return `html:${cleanInstance}:${hash12}`;
}

/**
 * Defensively normalizes any caller-supplied surface ID to satisfy Rust `browser.rs::label_for`.
 * Valid short IDs (e.g., `"html-preview-1"`) pass through untouched for existing test & caller compat;
 * overlong or path-containing IDs hash deterministically into `html:n:<16hex>` (23 chars).
 */
export function normalizeBrowserSurfaceId(rawId: string): string {
  if (isValidBrowserSurfaceId(rawId)) return rawId;
  return `html:n:${fnv1a64Hex(rawId)}`;
}

/**
 * Pure visibility predicate ensuring native child WebViews NEVER occlude higher-layer modals,
 * popovers, background tabs, or hidden windows, while allowing previews hosted inside a topmost
 * modal (such as `PortalViewerModal`, `baseOverlayDepth = 1`) to render normally until a nested
 * dialog or menu opens above them (`overlaysOpen > baseOverlayDepth`).
 */
export function resolveIsolatedHtmlVisibility(opts: {
  active: boolean;
  hidden: boolean;
  overlaysOpen: number;
  baseOverlayDepth?: number;
}): boolean {
  const baseDepth =
    typeof opts.baseOverlayDepth === "number" && opts.baseOverlayDepth > 0
      ? opts.baseOverlayDepth
      : 0;
  return Boolean(opts.active && !opts.hidden && opts.overlaysOpen <= baseDepth);
}
