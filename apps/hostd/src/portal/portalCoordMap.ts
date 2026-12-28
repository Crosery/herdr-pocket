/**
 * Single-source-of-truth host display/window coordinate mapping, HiDPI scale resolution,
 * and live captured bounds tracking for remote desktop streaming.
 */
import type { RemoteWindowInfo } from "@herdr-pocket/protocol";

export interface PortalDisplayBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Default fallback logical bounds used only when OS display/window enumeration is unavailable. */
export const DEFAULT_PORTAL_FALLBACK_BOUNDS: Readonly<PortalDisplayBounds> = {
  x: 0,
  y: 0,
  width: 1280,
  height: 800,
};

/** Maximum age (ms) for live captured bounds to take priority over slower window-list caches. */
export const PORTAL_LIVE_BOUNDS_FRESH_MS = 15_000;

/** Maximum retained target entries in `PortalTargetBoundsTracker`. */
const PORTAL_BOUNDS_TRACKER_MAX_ENTRIES = 64;

/** Canonical HiDPI backing scale tiers supported across macOS Retina (2x/3x), Windows DPI, and Linux. */
const CANONICAL_DISPLAY_SCALES = [1, 1.25, 1.5, 1.75, 2, 2.5, 3] as const;

function normalizeZero(n: number): number {
  return n === 0 ? 0 : n;
}

/** Clamps a normalized coordinate strictly into `[0, 1]`, guarding against NaN/Infinity/-0. */
export function normalizePortalUnitCoord(n: number, fallback = 0.5): number {
  if (!Number.isFinite(n)) return fallback;
  return normalizeZero(Math.min(1, Math.max(0, n)));
}

/** Returns true when `bounds` represents a finite, non-empty logical display or window rect. */
export function isValidPortalBounds(bounds: Partial<PortalDisplayBounds> | null | undefined): bounds is PortalDisplayBounds {
  return Boolean(
    bounds &&
      typeof bounds.x === "number" &&
      typeof bounds.y === "number" &&
      typeof bounds.width === "number" &&
      typeof bounds.height === "number" &&
      Number.isFinite(bounds.x) &&
      Number.isFinite(bounds.y) &&
      Number.isFinite(bounds.width) &&
      Number.isFinite(bounds.height) &&
      bounds.width >= 1 &&
      bounds.height >= 1,
  );
}

/**
 * Maps normalized remote pointer coordinates `(nx, ny)` in `[0, 1]` into host logical display
 * coordinates inside `bounds`, supporting non-zero / negative multi-monitor origins `(x, y)`
 * and clamping the right/bottom edge to `[x, x + width - 1] × [y, y + height - 1]` so clicks at
 * `1.0` never spill onto an adjacent monitor.
 */
export function mapNormalizedToHostBounds(
  nx: number,
  ny: number,
  bounds?: Partial<PortalDisplayBounds> | null,
): { x: number; y: number } {
  const b = isValidPortalBounds(bounds) ? bounds : DEFAULT_PORTAL_FALLBACK_BOUNDS;
  const clampedNx = normalizePortalUnitCoord(nx);
  const clampedNy = normalizePortalUnitCoord(ny);
  const maxX = b.x + Math.max(0, Math.round(b.width) - 1);
  const maxY = b.y + Math.max(0, Math.round(b.height) - 1);
  const x = Math.min(maxX, Math.max(Math.round(b.x), Math.round(b.x + clampedNx * b.width)));
  const y = Math.min(maxY, Math.max(Math.round(b.y), Math.round(b.y + clampedNy * b.height)));
  return { x: normalizeZero(x), y: normalizeZero(y) };
}

/**
 * Inverse-maps a host logical display coordinate `(hostX, hostY)` into normalized `[0, 1]`
 * coordinates relative to `bounds` and reports whether the cursor lies inside `bounds`.
 */
export function mapHostPointToNormalized(
  hostX: number,
  hostY: number,
  bounds?: Partial<PortalDisplayBounds> | null,
): { nx: number; ny: number; inside: boolean } {
  const b = isValidPortalBounds(bounds) ? bounds : DEFAULT_PORTAL_FALLBACK_BOUNDS;
  if (!Number.isFinite(hostX) || !Number.isFinite(hostY)) {
    return { nx: 0.5, ny: 0.5, inside: false };
  }
  const inside =
    hostX >= b.x &&
    hostX <= b.x + b.width &&
    hostY >= b.y &&
    hostY <= b.y + b.height;
  return {
    nx: normalizePortalUnitCoord((hostX - b.x) / Math.max(1, b.width), 0.5),
    ny: normalizePortalUnitCoord((hostY - b.y) / Math.max(1, b.height), 0.5),
    inside,
  };
}

/**
 * Resolves the canonical HiDPI backing scale (`1`, `1.25`, `1.5`, `2`, `3`, etc.) from encoded
 * frame pixels vs authoritative logical bounds, preserving `prevScale` across minor downscales
 * when logical bounds stay unchanged.
 */
export function resolveDisplayScaleFromCapture(
  pixelWidth: number,
  logicalWidth: number,
  logicalHeight: number,
  prevLogicalW?: number,
  prevLogicalH?: number,
  prevScale?: number,
): number {
  const ratio = pixelWidth / Math.max(1, logicalWidth);
  if (Number.isFinite(ratio) && ratio >= 1.15) {
    let best: number = 1;
    let bestErr = Number.POSITIVE_INFINITY;
    for (const tier of CANONICAL_DISPLAY_SCALES) {
      const err = Math.abs(ratio - tier);
      if (err < bestErr) {
        bestErr = err;
        best = tier;
      }
    }
    if (bestErr <= 0.18) return best;
    return Math.min(3, Math.max(1, Math.round(ratio * 4) / 4));
  }
  if (
    prevScale &&
    Number.isFinite(prevScale) &&
    prevScale >= 1 &&
    Math.abs(logicalWidth - (prevLogicalW ?? 0)) <= 2 &&
    Math.abs(logicalHeight - (prevLogicalH ?? 0)) <= 2
  ) {
    return prevScale;
  }
  return 1;
}

/**
 * Bounded cache of the most recently captured live logical bounds per `windowId` (`screen:*`,
 * `display:*`, or OS window ID). Guarantees pointer injection stays locked 1:1 to the exact
 * display/window bounds of the frame currently visible to the user, even if `listWindows()`
 * fails or omits bounds.
 */
export class PortalTargetBoundsTracker {
  private readonly entries = new Map<string, { at: number; bounds: PortalDisplayBounds }>();

  record(targetId: string, bounds: Partial<PortalDisplayBounds> | null | undefined, nowMs = Date.now()): void {
    if (!targetId || !isValidPortalBounds(bounds)) return;
    const snapped: PortalDisplayBounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(1, Math.round(bounds.width)),
      height: Math.max(1, Math.round(bounds.height)),
    };
    this.entries.delete(targetId);
    while (this.entries.size >= PORTAL_BOUNDS_TRACKER_MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(targetId, { at: nowMs, bounds: snapped });
  }

  get(targetId: string, nowMs = Date.now(), maxAgeMs = PORTAL_LIVE_BOUNDS_FRESH_MS): PortalDisplayBounds | undefined {
    const entry = this.entries.get(targetId);
    if (!entry) return undefined;
    if (maxAgeMs > 0 && nowMs - entry.at > maxAgeMs) return undefined;
    return entry.bounds;
  }

  getAny(targetId: string): PortalDisplayBounds | undefined {
    return this.entries.get(targetId)?.bounds;
  }

  /**
   * Merges fresh live capture bounds onto a resolved `RemoteWindowInfo` (or synthesizes one when
   * window enumeration failed/omitted bounds) so input injection uses exact live geometry.
   */
  mergeIntoTarget(
    targetId: string,
    listed: RemoteWindowInfo | undefined,
    nowMs = Date.now(),
  ): RemoteWindowInfo | undefined {
    const live = this.get(targetId, nowMs);
    if (live) {
      if (listed) {
        return { ...listed, bounds: live };
      }
      const isScreen = targetId.startsWith("screen:") || targetId.startsWith("display:");
      return {
        id: targetId,
        appName: targetId.startsWith("display:") ? "macOS 虚拟桌面" : "远程桌面",
        title: targetId,
        isScreen,
        bounds: live,
      };
    }
    if (listed && isValidPortalBounds(listed.bounds)) {
      return listed;
    }
    const stale = this.getAny(targetId);
    if (stale) {
      return listed
        ? { ...listed, bounds: stale }
        : {
            id: targetId,
            appName: targetId.startsWith("display:") ? "macOS 虚拟桌面" : "远程桌面",
            title: targetId,
            isScreen: targetId.startsWith("screen:") || targetId.startsWith("display:"),
            bounds: stale,
          };
    }
    return listed;
  }

  delete(targetId: string): void {
    this.entries.delete(targetId);
  }

  clear(): void {
    this.entries.clear();
  }
}
