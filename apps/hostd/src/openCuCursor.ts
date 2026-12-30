import type { BrowserCursorOverlay, ComputerUseMode, ComputerUsePlatform } from "@herdr-pocket/protocol";

export interface CuElementBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CuOcrBoxEntry {
  text: string;
  box: CuElementBox;
}

export interface OpenCuCursorSessionState {
  platform: ComputerUsePlatform;
  mode: ComputerUseMode;
  cursor?: BrowserCursorOverlay;
  statusText?: string;
  lastObservedImageDims?: { width: number; height: number };
  androidScreenshotDims?: { width: number; height: number };
  windowBounds?: CuElementBox;
  lastWindowBounds?: CuElementBox;
  displayBounds?: CuElementBox;
  lastFrame?: { width: number; height: number };
  androidScreen?: { width: number; height: number; imageWidth?: number; imageHeight?: number };
  androidElements?: ReadonlyMap<number, CuElementBox>;
  ocrBoxes?: readonly CuOcrBoxEntry[];
}

export interface OpenCuCursorNormalizeInput {
  x: number;
  y: number;
  fromX?: number;
  fromY?: number;
  originX?: number;
  originY?: number;
  refWidth: number;
  refHeight: number;
  box?: CuElementBox;
  op: string;
  label?: string;
  at?: number;
}

const RECENT_RIPPLE_PROTECT_MS = 600;
const CHAIN_TRAIL_MAX_AGE_MS = 4_000;
const CHAIN_TRAIL_MIN_DELTA_NORM = 6;
const RIPPLE_OPS = new Set(["click", "dblclick", "drag", "swipe", "tap", "long_press"]);
const PASSIVE_NON_COORD_TOOLS = new Set(["get_app_state", "get_screen_state", "observe", "list_apps", "wait", "agent_desktop"]);

function clampNorm1000(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1000, Math.round(v)));
}

function parseOcrBoxLike(raw: unknown): CuElementBox | null {
  if (!raw || typeof raw !== "object") return null;
  if (Array.isArray(raw) && raw.length >= 4) {
    const [a, b, c, d] = raw.map(Number);
    if ([a, b, c, d].every(Number.isFinite)) {
      if (c! > a! && d! > b!) return { x: a!, y: b!, width: c! - a!, height: d! - b! };
      if (c! > 0 && d! > 0) return { x: a!, y: b!, width: c!, height: d! };
    }
    return null;
  }
  const o = raw as Record<string, unknown>;
  const left = Number(o.left);
  const top = Number(o.top);
  const right = Number(o.right);
  const bottom = Number(o.bottom);
  if ([left, top, right, bottom].every(Number.isFinite) && right > left && bottom > top) {
    return { x: left, y: top, width: right - left, height: bottom - top };
  }
  const x = Number(o.x);
  const y = Number(o.y);
  const width = Number(o.width ?? o.w);
  const height = Number(o.height ?? o.h);
  if ([x, y, width, height].every(Number.isFinite) && width > 0 && height > 0) {
    return { x, y, width, height };
  }
  return null;
}

/** Extracts text+bounding-box entries from `_meta["opencu/ocr"]` for `ocrTarget` cursor placement. */
export function extractOcrTargetBoxes(meta: Record<string, unknown> | undefined): CuOcrBoxEntry[] {
  if (!meta || typeof meta !== "object") return [];
  const raw = meta["opencu/ocr"];
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).items)
      ? ((raw as Record<string, unknown>).items as unknown[])
      : raw && typeof raw === "object" && Array.isArray((raw as Record<string, unknown>).lines)
        ? ((raw as Record<string, unknown>).lines as unknown[])
        : [];
  const out: CuOcrBoxEntry[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const text = typeof o.text === "string" ? o.text.trim() : typeof o.label === "string" ? o.label.trim() : "";
    if (!text) continue;
    const box = parseOcrBoxLike(o.bounds ?? o.rect ?? o.bbox ?? o.box ?? o.frame ?? o);
    if (box) out.push({ text, box });
  }
  return out;
}

export function resolveOpenCuCursorOp(tool: string, args?: Record<string, unknown>): string {
  const lower = tool.trim().toLowerCase();
  if (lower === "double_click" || lower === "dblclick") return "dblclick";
  if (lower === "click") {
    const count = Number(args?.click_count ?? args?.clickCount ?? args?.clicks ?? 1);
    if (Number.isFinite(count) && count >= 2) return "dblclick";
  }
  return tool;
}

/**
 * Projects a window-local screenshot coordinate into the full macOS `agent-desktop` virtual display
 * coordinate system when both `windowBounds` and `displayBounds` are known.
 */
export function projectWindowPointToDisplay(opts: {
  x: number;
  y: number;
  imgWidth: number;
  imgHeight: number;
  windowBounds: CuElementBox;
  displayBounds: CuElementBox;
}): { x: number; y: number } {
  const ratioX = opts.x / Math.max(1, opts.imgWidth);
  const ratioY = opts.y / Math.max(1, opts.imgHeight);
  const globalX = opts.windowBounds.x + ratioX * opts.windowBounds.width;
  const globalY = opts.windowBounds.y + ratioY * opts.windowBounds.height;
  return {
    x: globalX - opts.displayBounds.x,
    y: globalY - opts.displayBounds.y,
  };
}

function resolveRefFrame(s: OpenCuCursorSessionState): {
  refW?: number;
  refH?: number;
  projectToDisplay: boolean;
  winBounds?: CuElementBox;
  dispBounds?: CuElementBox;
  imgW?: number;
  imgH?: number;
} {
  const winBounds = s.windowBounds ?? s.lastWindowBounds;
  const dispBounds = s.displayBounds;
  const imgW = s.lastObservedImageDims?.width ?? s.androidScreenshotDims?.width;
  const imgH = s.lastObservedImageDims?.height ?? s.androidScreenshotDims?.height;
  const isAgentDesktop = s.platform === "macos" && s.mode === "agent-desktop";

  if (
    isAgentDesktop &&
    dispBounds &&
    dispBounds.width > 0 &&
    dispBounds.height > 0 &&
    winBounds &&
    winBounds.width > 0 &&
    winBounds.height > 0 &&
    imgW &&
    imgW > 0 &&
    imgH &&
    imgH > 0
  ) {
    return {
      refW: dispBounds.width,
      refH: dispBounds.height,
      projectToDisplay: true,
      winBounds,
      dispBounds,
      imgW,
      imgH,
    };
  }

  const refW =
    imgW ??
    (isAgentDesktop ? dispBounds?.width : undefined) ??
    winBounds?.width ??
    s.lastFrame?.width ??
    dispBounds?.width ??
    s.androidScreen?.imageWidth ??
    s.androidScreen?.width;
  const refH =
    imgH ??
    (isAgentDesktop ? dispBounds?.height : undefined) ??
    winBounds?.height ??
    s.lastFrame?.height ??
    dispBounds?.height ??
    s.androidScreen?.imageHeight ??
    s.androidScreen?.height;

  return { refW, refH, projectToDisplay: false };
}

function attachPriorTrail(
  next: BrowserCursorOverlay,
  prev: BrowserCursorOverlay | undefined,
  now: number,
): BrowserCursorOverlay {
  if (next.fromX !== undefined && next.fromY !== undefined) return next;
  if (!prev) return next;
  if (now - prev.at > CHAIN_TRAIL_MAX_AGE_MS) return next;
  const dist = Math.hypot(next.x - prev.x, next.y - prev.y);
  if (dist < CHAIN_TRAIL_MIN_DELTA_NORM) return next;
  return { ...next, fromX: prev.x, fromY: prev.y };
}

interface ExtractedActionStep {
  op: string;
  x?: number;
  y?: number;
  fromX?: number;
  fromY?: number;
  ocrTarget?: string;
  elementIndex?: number;
  labelTool: string;
  labelArgs: Record<string, unknown>;
}

function finiteCoord(v: unknown): number | undefined {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^-?\d+(?:\.\d+)?$/.test(v.trim())) {
    const n = Number(v.trim());
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function parsePointLike(raw: unknown): { x: number; y: number } | undefined {
  if (!raw) return undefined;
  if (Array.isArray(raw) && raw.length >= 2) {
    const x = finiteCoord(raw[0]);
    const y = finiteCoord(raw[1]);
    if (x !== undefined && y !== undefined) return { x, y };
    return undefined;
  }
  if (typeof raw === "object") {
    const o = raw as Record<string, unknown>;
    const x = finiteCoord(o.x ?? o.left);
    const y = finiteCoord(o.y ?? o.top);
    if (x !== undefined && y !== undefined) return { x, y };
  }
  return undefined;
}

function extractStepCoords(
  tool: string,
  args: Record<string, unknown>,
): ExtractedActionStep | null {
  const lower = tool.trim().toLowerCase();
  if (lower === "run_actions" && Array.isArray(args.actions)) {
    let firstPt: { x: number; y: number } | undefined;
    let lastStep: ExtractedActionStep | null = null;
    for (const raw of args.actions) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
      const step = raw as Record<string, unknown>;
      const method = String(step.method ?? step.action ?? step.op ?? step.type ?? "").trim();
      if (!method) continue;
      const extracted = extractStepCoords(method, step);
      if (!extracted) continue;
      if (!firstPt) {
        if (typeof extracted.fromX === "number" && typeof extracted.fromY === "number") {
          firstPt = { x: extracted.fromX, y: extracted.fromY };
        } else if (typeof extracted.x === "number" && typeof extracted.y === "number") {
          firstPt = { x: extracted.x, y: extracted.y };
        }
      }
      lastStep = extracted;
    }
    if (lastStep && firstPt && lastStep.fromX === undefined && lastStep.fromY === undefined) {
      if (
        typeof lastStep.x === "number" &&
        typeof lastStep.y === "number" &&
        (firstPt.x !== lastStep.x || firstPt.y !== lastStep.y)
      ) {
        lastStep.fromX = firstPt.x;
        lastStep.fromY = firstPt.y;
      }
    }
    return lastStep;
  }

  const op = resolveOpenCuCursorOp(tool, args);
  const toX = finiteCoord(args.to_x ?? args.end_x ?? args.endX);
  const toY = finiteCoord(args.to_y ?? args.end_y ?? args.endY);
  const endPt = toX !== undefined && toY !== undefined ? { x: toX, y: toY } : parsePointLike(args.to ?? args.end);
  if (endPt) {
    const fx = finiteCoord(args.from_x ?? args.start_x ?? args.startX ?? args.x);
    const fy = finiteCoord(args.from_y ?? args.start_y ?? args.startY ?? args.y);
    const startPt = fx !== undefined && fy !== undefined ? { x: fx, y: fy } : parsePointLike(args.from ?? args.start ?? args.point);
    return { op, x: endPt.x, y: endPt.y, ...(startPt ? { fromX: startPt.x, fromY: startPt.y } : {}), labelTool: tool, labelArgs: args };
  }
  const directX = finiteCoord(args.x);
  const directY = finiteCoord(args.y);
  const pt =
    directX !== undefined && directY !== undefined
      ? { x: directX, y: directY }
      : parsePointLike(args.point ?? args.position ?? args.coordinate ?? args.coordinates ?? args.target);
  if (pt) {
    return { op, x: pt.x, y: pt.y, labelTool: tool, labelArgs: args };
  }
  const elemIdx = Number(args.element_index ?? args.index);
  if (Number.isInteger(elemIdx)) {
    return { op, elementIndex: elemIdx, labelTool: tool, labelArgs: args };
  }
  const ocrRaw = args.ocrTarget;
  const ocrText =
    typeof ocrRaw === "string"
      ? ocrRaw.trim()
      : ocrRaw && typeof ocrRaw === "object" && typeof (ocrRaw as { text?: unknown }).text === "string"
        ? (ocrRaw as { text: string }).text.trim()
        : "";
  if (ocrText) {
    return { op, ocrTarget: ocrText, labelTool: tool, labelArgs: args };
  }
  return null;
}

/**
 * Pure cursor synthesis for pre-action visual telemetry (`ComputerUseEngine.synthesizePreActionCursor`).
 * Fixes:
 * - `run_actions` step coordinate extraction
 * - `click_count >= 2` -> `dblclick`
 * - `drag` accepting both `from_x/from_y` and `x/y`
 * - Chaining `fromX/fromY` from prior cursor for smooth inter-action trajectories
 * - Clearing stale `fromX/fromY/box` on non-coordinate actions & protecting recent click ripples
 * - `_meta["opencu/ocr"]` box lookup for `ocrTarget`
 * - `agent-desktop` window-local -> display-global coordinate projection
 */
export function synthesizeOpenCuPreActionCursor(opts: {
  session: OpenCuCursorSessionState;
  tool: string;
  args: Record<string, unknown>;
  sanitizeLabel: (tool: string, args?: Record<string, unknown>) => string;
  normalizeCursor: (input: OpenCuCursorNormalizeInput) => BrowserCursorOverlay | undefined;
  synthesizeAndroidElement: (elemIdx: number, tool: string, args: Record<string, unknown>) => BrowserCursorOverlay | undefined;
  now?: number;
}): { cursor?: BrowserCursorOverlay; statusText: string } {
  const { session: s, tool, args, sanitizeLabel, normalizeCursor, synthesizeAndroidElement } = opts;
  const now = opts.now ?? Date.now();
  const baseLabel = sanitizeLabel(tool, args);
  const extracted = extractStepCoords(tool, args);
  const effectiveLabel = extracted ? sanitizeLabel(extracted.labelTool, extracted.labelArgs) : baseLabel;
  const ref = resolveRefFrame(s);

  if (extracted && typeof extracted.x === "number" && typeof extracted.y === "number") {
    if (typeof ref.refW === "number" && ref.refW > 0 && typeof ref.refH === "number" && ref.refH > 0) {
      const toPt = ref.projectToDisplay
        ? projectWindowPointToDisplay({
            x: extracted.x,
            y: extracted.y,
            imgWidth: ref.imgW!,
            imgHeight: ref.imgH!,
            windowBounds: ref.winBounds!,
            displayBounds: ref.dispBounds!,
          })
        : { x: extracted.x, y: extracted.y };
      const fromPt =
        typeof extracted.fromX === "number" && typeof extracted.fromY === "number"
          ? ref.projectToDisplay
            ? projectWindowPointToDisplay({
                x: extracted.fromX,
                y: extracted.fromY,
                imgWidth: ref.imgW!,
                imgHeight: ref.imgH!,
                windowBounds: ref.winBounds!,
                displayBounds: ref.dispBounds!,
              })
            : { x: extracted.fromX, y: extracted.fromY }
          : undefined;

      const built = normalizeCursor({
        x: toPt.x,
        y: toPt.y,
        ...(fromPt ? { fromX: fromPt.x, fromY: fromPt.y } : {}),
        refWidth: ref.refW,
        refHeight: ref.refH,
        op: extracted.op,
        label: effectiveLabel,
        at: now,
      });
      if (built) {
        return { cursor: attachPriorTrail(built, s.cursor, now), statusText: effectiveLabel };
      }
    }
    // Geometry unknown: never fabricate coordinates; keep existing cursor position cleanly without stale trail.
    if (s.cursor) {
      return {
        cursor: {
          x: s.cursor.x,
          y: s.cursor.y,
          viewportW: s.cursor.viewportW,
          viewportH: s.cursor.viewportH,
          op: extracted.op,
          label: effectiveLabel,
          at: now,
        },
        statusText: effectiveLabel,
      };
    }
    return { cursor: undefined, statusText: effectiveLabel };
  }

  // Indexed element actions (`_meta["opencu/elements"]`)
  if (extracted && extracted.elementIndex !== undefined && s.androidElements?.has(extracted.elementIndex)) {
    const built = synthesizeAndroidElement(extracted.elementIndex, extracted.op, extracted.labelArgs);
    if (built) {
      return { cursor: attachPriorTrail(built, s.cursor, now), statusText: effectiveLabel };
    }
  }

  // OCR target clicks (`_meta["opencu/ocr"]`)
  if (extracted?.ocrTarget && s.ocrBoxes && s.ocrBoxes.length > 0 && ref.refW && ref.refH) {
    const needle = extracted.ocrTarget.toLowerCase();
    const hit =
      s.ocrBoxes.find((entry) => entry.text.toLowerCase() === needle) ??
      s.ocrBoxes.find((entry) => entry.text.toLowerCase().includes(needle));
    if (hit) {
      const cx = hit.box.x + hit.box.width / 2;
      const cy = hit.box.y + hit.box.height / 2;
      const pt = ref.projectToDisplay
        ? projectWindowPointToDisplay({
            x: cx,
            y: cy,
            imgWidth: ref.imgW!,
            imgHeight: ref.imgH!,
            windowBounds: ref.winBounds!,
            displayBounds: ref.dispBounds!,
          })
        : { x: cx, y: cy };
      const built = normalizeCursor({
        x: pt.x,
        y: pt.y,
        ...(ref.projectToDisplay ? {} : { box: hit.box }),
        refWidth: ref.refW,
        refHeight: ref.refH,
        op: extracted.op,
        label: effectiveLabel,
        at: now,
      });
      if (built) {
        return { cursor: attachPriorTrail(built, s.cursor, now), statusText: effectiveLabel };
      }
    }
  }

  // Non-coordinate actions (`type_text`, `paste`, `press_key`, `get_app_state`, `wait`, etc.):
  // Clear stale `fromX/fromY/box` so old drag trails never replay, and protect fresh click ripples on passive reads.
  if (s.cursor) {
    const lowerTool = tool.trim().toLowerCase();
    const isPassive = PASSIVE_NON_COORD_TOOLS.has(lowerTool);
    const recentRipple =
      isPassive &&
      RIPPLE_OPS.has((s.cursor.op ?? "").toLowerCase()) &&
      now - s.cursor.at < RECENT_RIPPLE_PROTECT_MS;
    if (recentRipple) {
      return {
        cursor: {
          x: s.cursor.x,
          y: s.cursor.y,
          viewportW: s.cursor.viewportW,
          viewportH: s.cursor.viewportH,
          op: s.cursor.op,
          label: s.cursor.label,
          at: s.cursor.at,
        },
        statusText: baseLabel,
      };
    }
    return {
      cursor: {
        x: s.cursor.x,
        y: s.cursor.y,
        viewportW: s.cursor.viewportW,
        viewportH: s.cursor.viewportH,
        op: resolveOpenCuCursorOp(tool, args),
        label: baseLabel,
        at: now,
      },
      statusText: baseLabel,
    };
  }

  return { cursor: undefined, statusText: baseLabel };
}

/**
 * Updates an existing cursor on an `action_done` companion event that lacks coordinates.
 * Normalizes `op` to `"move"` and strips `fromX/fromY/box` so a completed click never replays
 * a duplicate second ripple with a fresh timestamp.
 */
export function buildActionDoneCursor(
  prev: BrowserCursorOverlay,
  label: string | undefined,
  now = Date.now(),
): BrowserCursorOverlay {
  return {
    x: prev.x,
    y: prev.y,
    viewportW: prev.viewportW,
    viewportH: prev.viewportH,
    op: "move",
    label: label || prev.label,
    at: now,
  };
}
