import type { FrameGeometry, LogicalRect } from "./coordinateSpace.ts";
import { imageRectToGlobalLogical } from "./coordinateSpace.ts";
import type { DesktopAxNode } from "./candidateRanker.ts";

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47] as const;

export function isPngBytes(buf: Buffer): boolean {
  return (
    buf.length >= PNG_SIG.length &&
    buf[0] === PNG_SIG[0] &&
    buf[1] === PNG_SIG[1] &&
    buf[2] === PNG_SIG[2] &&
    buf[3] === PNG_SIG[3]
  );
}

/** Sniffs real pixel dimensions from PNG or JPEG buffers (OpenCU v0.9.5 returns JPEG by default). */
export function sniffImageDimensions(buf: Buffer): { width: number; height: number } | null {
  if (isPngBytes(buf) && buf.byteLength >= 24) {
    const w = buf.readUInt32BE(16);
    const h = buf.readUInt32BE(20);
    if (w > 0 && h > 0 && w < 16_384 && h < 16_384) return { width: w, height: h };
  }
  if (buf.byteLength >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.byteLength) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1]!;
      if (marker === 0xd9 || marker === 0xda) break;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
        const h = buf.readUInt16BE(i + 5);
        const w = buf.readUInt16BE(i + 7);
        if (w > 0 && h > 0 && w < 16_384 && h < 16_384) return { width: w, height: h };
      }
      i += 2 + len;
    }
  }
  return null;
}

export function extractRectFromMeta(raw: unknown): LogicalRect | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const x = typeof r.x === "number" && Number.isFinite(r.x) ? r.x : 0;
  const y = typeof r.y === "number" && Number.isFinite(r.y) ? r.y : 0;
  const width = typeof r.width === "number" && Number.isFinite(r.width) ? r.width : 0;
  const height = typeof r.height === "number" && Number.isFinite(r.height) ? r.height : 0;
  if (width <= 0 || height <= 0) return null;
  return { x, y, width, height };
}

export function parseMetaElementsToAxNodes(
  meta: Record<string, unknown> | undefined,
  geometry: FrameGeometry,
): DesktopAxNode[] {
  if (!meta || !Array.isArray(meta["opencu/elements"])) return [];
  const rawList = meta["opencu/elements"] as Array<Record<string, unknown>>;
  const elemSpace =
    typeof meta["opencu/elementsCoordSpace"] === "string"
      ? meta["opencu/elementsCoordSpace"]
      : "global_logical";
  const out: DesktopAxNode[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rawBounds =
      extractRectFromMeta(item.bounds) ??
      extractRectFromMeta(item.rect) ??
      (typeof item.x === "number" &&
      typeof item.y === "number" &&
      typeof item.width === "number" &&
      typeof item.height === "number"
        ? { x: item.x, y: item.y, width: item.width, height: item.height }
        : null);
    if (!rawBounds) continue;
    let bounds: LogicalRect;
    if (elemSpace === "image_px") {
      bounds = imageRectToGlobalLogical(geometry, rawBounds);
    } else if (elemSpace === "window_logical") {
      bounds = {
        x: geometry.logicalBounds.x + rawBounds.x,
        y: geometry.logicalBounds.y + rawBounds.y,
        width: rawBounds.width,
        height: rawBounds.height,
      };
    } else {
      bounds = rawBounds;
    }
    const role = typeof item.role === "string" && item.role.trim() ? item.role.trim() : "AXButton";
    const label =
      (typeof item.label === "string" && item.label.trim()) ||
      (typeof item.title === "string" && item.title.trim()) ||
      (typeof item.text === "string" && item.text.trim()) ||
      role;
    out.push({
      ...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
      role,
      label,
      ...(typeof item.value === "string" ? { value: item.value } : {}),
      bounds,
      enabled: item.enabled !== false,
      focused: item.focused === true,
      inActiveModal: item.inActiveModal === true,
      isSensitive: item.isSensitive === true || /^AXSecureTextField$/i.test(role),
      isDestructive: item.isDestructive === true,
      inFrontmostWindow: true,
      actions: Array.isArray(item.actions)
        ? item.actions.filter((a): a is string => typeof a === "string")
        : ["AXPress"],
    });
  }
  return out;
}

export function formatOpenCuKeyChord(
  key: string,
  modifiers: readonly string[] | undefined,
  normalizeMod: (m: string) => "Meta" | "Control" | "Alt" | "Shift",
): string {
  const cleanKey = key.trim() || "Return";
  if (!modifiers || modifiers.length === 0) return cleanKey;
  const mappedMods = modifiers.map((m) => {
    const norm = normalizeMod(m);
    if (norm === "Meta") return "super";
    if (norm === "Control") return "ctrl";
    if (norm === "Alt") return "alt";
    return "shift";
  });
  return [...mappedMods, cleanKey].join("+");
}

/**
 * Determines whether an OpenCU session is operating in a non-focus-stealing mode
 * (`agent-desktop` virtual display, or macOS `background` when `nonFocusStealing` is active).
 */
export function shouldSkipPhysicalForegroundFocusEnforcement(opts: {
  sessionPlatform?: string;
  sessionMode?: string;
  nonFocusStealing?: boolean;
  hasExplicitFocusProbe?: boolean;
}): boolean {
  if (opts.hasExplicitFocusProbe) return false;
  if (opts.sessionMode === "agent-desktop") return true;
  if (opts.nonFocusStealing && opts.sessionPlatform === "macos" && opts.sessionMode === "background") {
    return true;
  }
  return false;
}
