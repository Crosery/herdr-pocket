/**
 * Pure spatial geometry engine, exact equal-area `1/N` grid planner, ASCII 2D map
 * renderer, opaque `thread:` pointer codec, and T3Code-grade UTF-8 budgeted thread
 * transcript reader for `hrp where`, `hrp split`, `hrp tab rebalance`, and
 * `hrp agents read --view thread`.
 *
 * Pure module: zero filesystem, socket, or process side effects.
 */

import type { Agent, ConvEvent, HerdrDoc, HerdrDocNode, HerdrDocSpace, HerdrDocTab } from "@herdr-pocket/protocol";
import { redactLine } from "./logbuf.ts";
import { scanPeerEnvelopeSlices } from "./peerTimeline.ts";

// ---------------------------------------------------------------------------
// Named constants (zero bare magic numbers)
// ---------------------------------------------------------------------------

export const SPATIAL_ERROR_CODES = {
  GRID_SIZE_MISMATCH: "GRID_SIZE_MISMATCH",
  STALE_LAYOUT: "STALE_LAYOUT",
  UNBOUND_INSTANCE: "UNBOUND_INSTANCE",
  THREAD_VIEW_REQUIRED: "THREAD_VIEW_REQUIRED",
  UNREBALANCEABLE_LAYOUT: "UNREBALANCEABLE_LAYOUT",
  THREAD_SESSION_ROTATED: "THREAD_SESSION_ROTATED",
  THREAD_FORBIDDEN: "THREAD_FORBIDDEN",
  THREAD_UNAVAILABLE: "THREAD_UNAVAILABLE",
  UNKNOWN_HARNESS: "UNKNOWN_HARNESS",
} as const;

export type SpatialErrorCode = (typeof SPATIAL_ERROR_CODES)[keyof typeof SPATIAL_ERROR_CODES];

export const DEFAULT_NODE_WEIGHT = 1;
export const GEOMETRY_EPSILON = 1e-4;
export const AREA_MATCH_EPSILON = 1e-3;
export const MIN_GRID_DIM = 1;
export const MAX_GRID_DIM = 16;
export const MAX_SPLIT_PANES = 32;
export const ONE_PANE = 1;
export const TWO_PANES = 2;
export const THREE_PANES = 3;
export const FOUR_PANES = 4;
export const FIVE_PANES = 5;
export const SIX_PANES = 6;
export const INDEX_BASE_ONE = 1;
export const RECT_PRECISION_DIGITS = 6;

const ASCII_TWO_COL_WIDTH = 36;
const ASCII_THREE_COL_WIDTH = 60;
const ASCII_MIN_CANVAS_WIDTH = 36;
const ASCII_MAX_CANVAS_WIDTH = 96;
const ASCII_MIN_CELL_INNER_WIDTH = 15;
const ASCII_WIDTH_SNAP_MULTIPLE = 6;
const ASCII_BAND_STEP_ROWS = 3;
const ASCII_SINGLE_PANE_WIDTH = 30;
const ASCII_ELLIPSIS = "…";

export const THREAD_POINTER_PREFIX = "thread:";
export const THREAD_POINTER_VERSION = 1;
export const THREAD_READ_RESULT_MAX_BYTES = 30_000;
export const THREAD_READ_MIN_BYTES = 256;
export const THREAD_READ_DEFAULT_FETCH_LIMIT = 120;
export const THREAD_MSG_CURSOR_PREFIX = "msg:";
export const THREAD_EVENT_CURSOR_PREFIX = "ev:";
export const THREAD_TRUNCATION_SUFFIX = "…";

const HIGH_SURROGATE_MIN = 0xd800;
const HIGH_SURROGATE_MAX = 0xdbff;
const LOW_SURROGATE_MIN = 0xdc00;
const LOW_SURROGATE_MAX = 0xdfff;

const EXTRA_SECRET_PATTERNS: readonly RegExp[] = [
  /\b(?:ghp|gho|ghs|ghu)_[A-Za-z0-9]{16,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
  /\b(?:password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token)\s*[:=]\s*["']?[^\s"',;]{6,}["']?/gi,
];

// ---------------------------------------------------------------------------
// Structured self-correcting error
// ---------------------------------------------------------------------------

export class SpatialControlError extends Error {
  readonly code: SpatialErrorCode | string;
  readonly changed: boolean;
  readonly next?: string[];
  readonly details?: Record<string, unknown>;

  constructor(
    code: SpatialErrorCode | string,
    message: string,
    opts?: { changed?: boolean; next?: string[]; details?: Record<string, unknown> },
  ) {
    super(message);
    this.name = "SpatialControlError";
    this.code = code;
    this.changed = opts?.changed ?? false;
    this.next = opts?.next;
    this.details = opts?.details;
  }
}

// ---------------------------------------------------------------------------
// Grid specification & exact mathematical 1/N equal-area planner
// ---------------------------------------------------------------------------

export interface GridSpec {
  cols: number;
  rows: number;
}

export interface EqualAreaGridPlan {
  totalPanes: number;
  rowCounts: number[];
  rows: number;
  maxCols: number;
  explicit: boolean;
  gridLabel: string;
}

const GRID_SPEC_RE = /^(\d+)\s*[xX×]\s*(\d+)$/;

/** Parses `COLSxROWS` (e.g. `3x2` = 3 columns × 2 rows). Throws `SpatialControlError` on invalid syntax. */
export function parseGridSpec(raw: string): GridSpec {
  const trimmed = raw.trim();
  const match = GRID_SPEC_RE.exec(trimmed);
  if (!match) {
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
      `GRID_SIZE_MISMATCH: invalid --grid "${raw}" (expected COLSxROWS such as 3x2 for 3 columns and 2 rows). Nothing changed.`,
      { changed: false, next: ["hrp tab rebalance --dry-run"] },
    );
  }
  const cols = Number.parseInt(match[1]!, 10);
  const rows = Number.parseInt(match[2]!, 10);
  if (
    !Number.isInteger(cols) ||
    !Number.isInteger(rows) ||
    cols < MIN_GRID_DIM ||
    rows < MIN_GRID_DIM ||
    cols > MAX_GRID_DIM ||
    rows > MAX_GRID_DIM ||
    cols * rows > MAX_SPLIT_PANES
  ) {
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
      `GRID_SIZE_MISMATCH: --grid ${cols}x${rows} is outside allowed bounds (1..${MAX_GRID_DIM}, max ${MAX_SPLIT_PANES} panes). Nothing changed.`,
      { changed: false, next: ["hrp tab rebalance --dry-run"] },
    );
  }
  return { cols, rows };
}

/**
 * Computes an exact equal-area `1/N` row-count plan for `totalPanes`.
 *
 * When row `r` holds `k_r` leaves and receives vertical flex weight `k_r` (with total vertical
 * weight `sum(k_r) = N`), every leaf has exact normalized area `(k_r / N) * (1 / k_r) = 1 / N`
 * with zero empty holes.
 */
export function planEqualAreaGrid(totalPanes: number, explicitGrid?: GridSpec): EqualAreaGridPlan {
  if (!Number.isInteger(totalPanes) || totalPanes < ONE_PANE || totalPanes > MAX_SPLIT_PANES) {
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
      `GRID_SIZE_MISMATCH: pane count ${totalPanes} must be an integer between ${ONE_PANE} and ${MAX_SPLIT_PANES}. Nothing changed.`,
      { changed: false, next: ["hrp tab rebalance --dry-run"] },
    );
  }

  if (explicitGrid) {
    const needed = explicitGrid.cols * explicitGrid.rows;
    if (needed !== totalPanes) {
      throw new SpatialControlError(
        SPATIAL_ERROR_CODES.GRID_SIZE_MISMATCH,
        `GRID_SIZE_MISMATCH: ${totalPanes} pane${totalPanes === ONE_PANE ? "" : "s"} exist; ${explicitGrid.cols}x${explicitGrid.rows} needs ${needed}. Nothing changed.`,
        { changed: false, next: ["hrp tab rebalance --dry-run"] },
      );
    }
    const rowCounts = Array.from({ length: explicitGrid.rows }, () => explicitGrid.cols);
    return {
      totalPanes,
      rowCounts,
      rows: explicitGrid.rows,
      maxCols: explicitGrid.cols,
      explicit: true,
      gridLabel: `${explicitGrid.cols}x${explicitGrid.rows}`,
    };
  }

  let rowCounts: number[];
  if (totalPanes === ONE_PANE) {
    rowCounts = [ONE_PANE];
  } else if (totalPanes === TWO_PANES) {
    rowCounts = [TWO_PANES];
  } else if (totalPanes === THREE_PANES) {
    rowCounts = [THREE_PANES];
  } else if (totalPanes === FOUR_PANES) {
    rowCounts = [TWO_PANES, TWO_PANES];
  } else if (totalPanes === FIVE_PANES) {
    rowCounts = [THREE_PANES, TWO_PANES];
  } else if (totalPanes === SIX_PANES) {
    rowCounts = [THREE_PANES, THREE_PANES];
  } else {
    const cols = Math.ceil(Math.sqrt(totalPanes));
    const rows = Math.ceil(totalPanes / cols);
    const basePerRow = Math.floor(totalPanes / rows);
    const extraRows = totalPanes % rows;
    rowCounts = Array.from({ length: rows }, (_, idx) => (idx < extraRows ? basePerRow + ONE_PANE : basePerRow));
  }

  const maxCols = Math.max(...rowCounts);
  const uniform = rowCounts.every((c) => c === rowCounts[0]);
  const gridLabel = uniform ? `${maxCols}x${rowCounts.length}` : rowCounts.join("+");
  return {
    totalPanes,
    rowCounts,
    rows: rowCounts.length,
    maxCols,
    explicit: false,
    gridLabel,
  };
}

// ---------------------------------------------------------------------------
// Opaque `thread:` pointer codec
// ---------------------------------------------------------------------------

export interface ThreadPointerPayload {
  v: typeof THREAD_POINTER_VERSION;
  deviceId: string;
  agentKey: string;
  sessionKey: string;
}

export function isThreadPointer(raw: string | undefined | null): raw is string {
  return typeof raw === "string" && raw.startsWith(THREAD_POINTER_PREFIX) && raw.length > THREAD_POINTER_PREFIX.length;
}

export function encodeThreadPointer(input: { deviceId: string; agentKey: string; sessionKey: string }): string {
  const payload: ThreadPointerPayload = {
    v: THREAD_POINTER_VERSION,
    deviceId: input.deviceId,
    agentKey: input.agentKey,
    sessionKey: input.sessionKey,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  return `${THREAD_POINTER_PREFIX}${encoded}`;
}

export function decodeThreadPointer(pointer: string): ThreadPointerPayload {
  if (!isThreadPointer(pointer)) {
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED,
      `THREAD_VIEW_REQUIRED: "${pointer}" is not a valid thread pointer.`,
      { changed: false, next: ["hrp where --json"] },
    );
  }
  const body = pointer.slice(THREAD_POINTER_PREFIX.length);
  if (!/^[A-Za-z0-9_-]+$/.test(body)) {
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED,
      "THREAD_VIEW_REQUIRED: malformed thread pointer encoding.",
      { changed: false, next: ["hrp where --json"] },
    );
  }
  try {
    const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<ThreadPointerPayload>;
    if (
      !parsed ||
      typeof parsed !== "object" ||
      parsed.v !== THREAD_POINTER_VERSION ||
      typeof parsed.deviceId !== "string" ||
      !parsed.deviceId.trim() ||
      typeof parsed.agentKey !== "string" ||
      !parsed.agentKey.trim() ||
      typeof parsed.sessionKey !== "string" ||
      !parsed.sessionKey.trim()
    ) {
      throw new Error("invalid fields");
    }
    return {
      v: THREAD_POINTER_VERSION,
      deviceId: parsed.deviceId,
      agentKey: parsed.agentKey,
      sessionKey: parsed.sessionKey,
    };
  } catch {
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.THREAD_VIEW_REQUIRED,
      "THREAD_VIEW_REQUIRED: malformed thread pointer payload.",
      { changed: false, next: ["hrp where --json"] },
    );
  }
}

// ---------------------------------------------------------------------------
// HerdrDoc spatial inspection & ASCII 2D grid renderer
// ---------------------------------------------------------------------------

export type SpatialGeometryKind = "normalized" | "unknown";
export type SpatialOrderKind = "row-major" | "tree";
export type SelfVisibilityKind = "visible" | "stack-inactive" | "hidden" | "unmapped";

export interface SpatialPaneInfo {
  index: number;
  paneId: string;
  label: string;
  positionText: string;
  rect: [number, number, number, number] | null;
  areaFraction: string | null;
  row?: number;
  col?: number;
  rowCols?: number;
  totalRows?: number;
  terminalId: string | null;
  target: string | null;
  kind: "agent" | "shell" | "mod" | "unknown";
  harness?: string;
  title?: string;
  isSelf: boolean;
  inStack?: boolean;
  stackId?: string;
  stackSize?: number;
  threadPointer?: string;
}

export interface SpatialTabLayout {
  deviceId: string;
  spaceId: string;
  spaceName: string;
  tabId: string;
  tabName: string;
  revision: number;
  selfPaneId: string | null;
  selfVisibility: SelfVisibilityKind;
  selfStackId?: string;
  visiblePaneCount: number;
  stackedInactiveCount: number;
  hiddenPaneCount: number;
  geometry: SpatialGeometryKind;
  order: SpatialOrderKind;
  rebalanceable: boolean;
  unrebalanceableReason?: string;
  panes: SpatialPaneInfo[];
  summary: string;
  ascii: string;
}

export interface BoundTabLocation {
  spaceIndex: number;
  tabIndex: number;
  space: HerdrDocSpace;
  tab: HerdrDocTab;
  selfPaneId: string;
  selfVisibility: Exclude<SelfVisibilityKind, "unmapped">;
  selfStackId?: string;
}

function roundRectVal(n: number): number {
  const factor = 10 ** RECT_PRECISION_DIGITS;
  return Math.round(n * factor) / factor;
}

function nodeTerminalId(node: HerdrDocNode): string | null {
  if (node.type !== "block" || !node.content || typeof node.content !== "object") return null;
  const rec = node.content as Record<string, unknown>;
  if (typeof rec.terminal === "string" && rec.terminal.trim()) return rec.terminal.trim();
  if (typeof rec.terminalId === "string" && rec.terminalId.trim()) return rec.terminalId.trim();
  return null;
}

function isModBlockNode(node: HerdrDocNode): boolean {
  if (node.type !== "block" || !node.content || typeof node.content !== "object") return false;
  const rec = node.content as Record<string, unknown>;
  return typeof rec.mod === "string" && rec.mod.trim().length > 0 && !nodeTerminalId(node);
}

function hasFixedPxSize(node: HerdrDocNode): boolean {
  return Boolean(
    node.size &&
      typeof node.size === "object" &&
      "px" in node.size &&
      typeof (node.size as { px?: unknown }).px === "number",
  );
}

function nodeWeight(node: HerdrDocNode): number {
  if (
    node.size &&
    typeof node.size === "object" &&
    "weight" in node.size &&
    typeof (node.size as { weight?: unknown }).weight === "number" &&
    Number.isFinite((node.size as { weight: number }).weight) &&
    (node.size as { weight: number }).weight > 0
  ) {
    return (node.size as { weight: number }).weight;
  }
  return DEFAULT_NODE_WEIGHT;
}

function countBlocksInSubtree(node: HerdrDocNode): number {
  if (node.type === "block") return ONE_PANE;
  let total = 0;
  for (const child of node.children ?? []) {
    total += countBlocksInSubtree(child);
  }
  return total;
}

/**
 * Finds the exact Tab containing `selfLocalId` in `HerdrDoc`.
 * NEVER consults desktop foreground/active space or tab markers!
 */
export function findBoundTabInHerdrDoc(doc: HerdrDoc, selfLocalId: string): BoundTabLocation | null {
  if (!doc || !Array.isArray(doc.spaces) || !selfLocalId) return null;

  const findInNode = (
    node: HerdrDocNode,
    ancHidden: boolean,
    ancStackInactive: boolean,
    ancStackId?: string,
  ): { paneId: string; visibility: Exclude<SelfVisibilityKind, "unmapped">; stackId?: string } | null => {
    const hidden = ancHidden || node.hidden === true;
    if (node.type === "block") {
      if (nodeTerminalId(node) === selfLocalId) {
        const visibility: Exclude<SelfVisibilityKind, "unmapped"> = hidden
          ? "hidden"
          : ancStackInactive
            ? "stack-inactive"
            : "visible";
        return { paneId: node.id, visibility, ...(ancStackId ? { stackId: ancStackId } : {}) };
      }
      return null;
    }

    const children = node.children ?? [];
    if (node.type === "stack") {
      const nonHidden = children.filter((c) => c.hidden !== true);
      const activeChild = (node.active ? nonHidden.find((c) => c.id === node.active) : undefined) ?? nonHidden[0];
      for (const child of children) {
        const isInactive = child !== activeChild;
        const hit = findInNode(child, hidden, ancStackInactive || isInactive, ancStackId ?? node.id);
        if (hit) return hit;
      }
      return null;
    }

    for (const child of children) {
      const hit = findInNode(child, hidden, ancStackInactive, ancStackId);
      if (hit) return hit;
    }
    return null;
  };

  for (let si = 0; si < doc.spaces.length; si += 1) {
    const space = doc.spaces[si]!;
    if (!space || space.machine) continue;
    const tabs = Array.isArray(space.tabs) ? space.tabs : [];
    for (let ti = 0; ti < tabs.length; ti += 1) {
      const tab = tabs[ti]!;
      if (!tab?.root) continue;
      const hit = findInNode(tab.root, false, false);
      if (hit) {
        return {
          spaceIndex: si,
          tabIndex: ti,
          space,
          tab,
          selfPaneId: hit.paneId,
          selfVisibility: hit.visibility,
          ...(hit.stackId ? { selfStackId: hit.stackId } : {}),
        };
      }
    }
  }
  return null;
}

/** Formats a normalized area fraction cleanly (e.g. `1/2`, `1/3`, `1/5`, `1/6`, or `25%`). */
export function formatAreaFraction(area: number): string {
  if (!Number.isFinite(area) || area <= 0) return "0";
  if (Math.abs(area - ONE_PANE) < AREA_MATCH_EPSILON) return "1/1";
  const inv = ONE_PANE / area;
  const roundedInv = Math.round(inv);
  if (roundedInv >= TWO_PANES && roundedInv <= MAX_SPLIT_PANES && Math.abs(area - ONE_PANE / roundedInv) < AREA_MATCH_EPSILON) {
    return `1/${roundedInv}`;
  }
  for (let denom = TWO_PANES; denom <= MAX_GRID_DIM; denom += 1) {
    const num = Math.round(area * denom);
    if (num >= ONE_PANE && num < denom && Math.abs(area - num / denom) < AREA_MATCH_EPSILON) {
      return `${num}/${denom}`;
    }
  }
  return `${Math.round(area * 100)}%`;
}

function checkRebalanceableTree(root: HerdrDocNode): { ok: boolean; reason?: string } {
  const walk = (node: HerdrDocNode): string | null => {
    if (!node || typeof node !== "object") return "missing layout node";
    if (node.hidden === true) return `hidden node "${node.id}" cannot be safely rebalanced`;
    if (hasFixedPxSize(node)) return `fixed-px node "${node.id}" cannot be safely rebalanced`;
    if (node.type === "block") {
      if (isModBlockNode(node)) return `plugin/mod block "${node.id}" cannot be safely rebalanced`;
      if (!nodeTerminalId(node)) return `non-terminal block "${node.id}" cannot be safely rebalanced`;
      return null;
    }
    if (node.type === "stack") {
      for (const child of node.children ?? []) {
        const err = walk(child);
        if (err) return err;
      }
      return null;
    }
    if (node.type === "row" || node.type === "column") {
      for (const child of node.children ?? []) {
        const err = walk(child);
        if (err) return err;
      }
      return null;
    }
    return `unsupported layout node type "${String((node as { type?: unknown }).type)}"`;
  };

  const err = walk(root);
  return err ? { ok: false, reason: err } : { ok: true };
}

function hasAnyFixedPxInTab(node: HerdrDocNode): boolean {
  if (node.hidden === true) return false;
  if (hasFixedPxSize(node)) return true;
  if (node.type === "stack") {
    const nonHidden = (node.children ?? []).filter((c) => c.hidden !== true);
    const active = (node.active ? nonHidden.find((c) => c.id === node.active) : undefined) ?? nonHidden[0];
    return active ? hasAnyFixedPxInTab(active) : false;
  }
  for (const child of node.children ?? []) {
    if (hasAnyFixedPxInTab(child)) return true;
  }
  return false;
}

interface RawVisiblePane {
  paneId: string;
  terminalId: string | null;
  isMod: boolean;
  rect: [number, number, number, number] | null;
  inStack?: boolean;
  stackId?: string;
  stackSize?: number;
}

function assignSpatialLabels(
  panes: SpatialPaneInfo[],
  geometry: SpatialGeometryKind,
): void {
  const total = panes.length;
  if (total === 0) return;

  if (geometry !== "normalized") {
    for (let i = 0; i < panes.length; i += 1) {
      const p = panes[i]!;
      p.index = i + INDEX_BASE_ONE;
      p.label = `pane ${p.index}`;
      p.positionText = `pane ${p.index} of ${total} (tree order)`;
    }
    return;
  }

  // Group into row bands by top-edge y coordinate (within GEOMETRY_EPSILON).
  const rowBands: number[] = [];
  for (const p of panes) {
    const y = p.rect![1];
    if (!rowBands.some((ry) => Math.abs(ry - y) <= GEOMETRY_EPSILON)) {
      rowBands.push(y);
    }
  }
  rowBands.sort((a, b) => a - b);

  const byRow = new Map<number, SpatialPaneInfo[]>();
  for (const p of panes) {
    const y = p.rect![1];
    const rowIdx = rowBands.findIndex((ry) => Math.abs(ry - y) <= GEOMETRY_EPSILON);
    const r = Math.max(0, rowIdx);
    const list = byRow.get(r) ?? [];
    list.push(p);
    byRow.set(r, list);
  }
  for (const list of byRow.values()) {
    list.sort((a, b) => a.rect![0] - b.rect![0]);
  }

  const totalRows = rowBands.length;
  for (let i = 0; i < panes.length; i += 1) {
    const p = panes[i]!;
    p.index = i + INDEX_BASE_ONE;
    const [x, y, w, h] = p.rect!;
    const area = w * h;
    p.areaFraction = formatAreaFraction(area);

    const rowIdx = Math.max(0, rowBands.findIndex((ry) => Math.abs(ry - y) <= GEOMETRY_EPSILON));
    const rowList = byRow.get(rowIdx) ?? [p];
    const colIdx = Math.max(0, rowList.indexOf(p));
    const rowCols = rowList.length;

    p.row = rowIdx + INDEX_BASE_ONE;
    p.col = colIdx + INDEX_BASE_ONE;
    p.rowCols = rowCols;
    p.totalRows = totalRows;

    if (total === ONE_PANE) {
      p.label = "full";
      p.positionText = "full tab (1/1)";
    } else if (totalRows === ONE_PANE && total === TWO_PANES) {
      p.label = colIdx === 0 ? "left" : "right";
      p.positionText = colIdx === 0 ? "left half" : "right half";
    } else if (totalRows === TWO_PANES && rowCols === ONE_PANE && total === TWO_PANES) {
      p.label = rowIdx === 0 ? "top" : "bottom";
      p.positionText = rowIdx === 0 ? "top half" : "bottom half";
    } else if (totalRows === ONE_PANE && total === THREE_PANES) {
      p.label = colIdx === 0 ? "left" : colIdx === 1 ? "center" : "right";
      p.positionText = `${p.label} third (${p.col}/${total})`;
    } else if (totalRows === THREE_PANES && total === THREE_PANES && rowCols === ONE_PANE) {
      p.label = rowIdx === 0 ? "top" : rowIdx === 1 ? "middle" : "bottom";
      p.positionText = `${p.label} third (${p.row}/${total})`;
    } else if (total === FOUR_PANES && totalRows === TWO_PANES && rowCols === TWO_PANES) {
      const vWord = rowIdx === 0 ? "top" : "bottom";
      const hWord = colIdx === 0 ? "left" : "right";
      p.label = `${vWord}-${hWord}`;
      p.positionText = `${p.label} (row ${p.row}, col ${p.col} / ${total} panes)`;
    } else {
      p.label = `r${p.row}c${p.col}`;
      p.positionText = `row ${p.row}, col ${p.col} / ${total} panes`;
    }
    void x;
  }
}

function clipAsciiText(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  if (maxLen === ONE_PANE) return ASCII_ELLIPSIS;
  return `${text.slice(0, maxLen - ONE_PANE)}${ASCII_ELLIPSIS}`;
}

/**
 * Renders an exact 2D ASCII diagram for any normalized rectilinear tab partition,
 * or a non-proportional tree-order list when `geometry === "unknown"`.
 */
export function renderSpatialAsciiMap(layout: Pick<
  SpatialTabLayout,
  | "spaceId"
  | "spaceName"
  | "tabId"
  | "tabName"
  | "selfPaneId"
  | "selfVisibility"
  | "selfStackId"
  | "visiblePaneCount"
  | "stackedInactiveCount"
  | "geometry"
  | "panes"
>): { summary: string; ascii: string } {
  const spaceDisplay = layout.spaceName && layout.spaceName !== layout.spaceId ? `${layout.spaceId} (${layout.spaceName})` : layout.spaceId;
  const tabDisplay = layout.tabName && layout.tabName !== layout.tabId ? `${layout.tabId} (${layout.tabName})` : layout.tabId;
  const paneCountPart =
    layout.stackedInactiveCount > 0
      ? `${layout.visiblePaneCount} visible pane${layout.visiblePaneCount === ONE_PANE ? "" : "s"} (${layout.stackedInactiveCount} stacked inactive)`
      : `${layout.visiblePaneCount} visible pane${layout.visiblePaneCount === ONE_PANE ? "" : "s"}`;

  const selfPane = layout.panes.find((p) => p.isSelf);
  let youPart: string;
  if (layout.selfVisibility === "stack-inactive") {
    youPart = `you: ${layout.selfPaneId ?? "unknown"} (stack-inactive${layout.selfStackId ? ` in ${layout.selfStackId}` : ""})`;
  } else if (layout.selfVisibility === "hidden") {
    youPart = `you: ${layout.selfPaneId ?? "unknown"} (hidden)`;
  } else if (selfPane) {
    youPart =
      layout.geometry === "normalized"
        ? `you: ${selfPane.paneId}, ${selfPane.positionText}`
        : `you: ${selfPane.paneId} (geometry unknown)`;
  } else {
    youPart = `you: ${layout.selfPaneId ?? "unmapped"}`;
  }

  const summary =
    layout.geometry === "unknown"
      ? `space ${spaceDisplay} / tab ${tabDisplay} | ${paneCountPart} | geometry: unknown | ${youPart}`
      : `space ${spaceDisplay} / tab ${tabDisplay} | ${paneCountPart} | ${youPart}`;

  if (layout.panes.length === 0) {
    return { summary, ascii: "(no visible panes)" };
  }

  if (layout.geometry !== "normalized" || layout.panes.some((p) => p.rect === null)) {
    const lines = ["[tree order; exact proportions unknown]"];
    for (const p of layout.panes) {
      const youMark = p.isSelf ? " *YOU" : "";
      const meta = [p.terminalId, p.harness ?? (p.kind === "mod" ? "mod" : p.kind === "shell" ? "shell" : undefined)]
        .filter(Boolean)
        .join(", ");
      lines.push(`  ${p.index}. ${p.paneId}${youMark}${meta ? `  (${meta})` : ""}`);
    }
    return { summary, ascii: lines.join("\n") };
  }

  // Compute unique Y coordinates to map bands onto discrete character rows.
  const yCoords: number[] = [];
  for (const p of layout.panes) {
    const [, y, , h] = p.rect!;
    for (const v of [y, y + h]) {
      if (!yCoords.some((c) => Math.abs(c - v) <= GEOMETRY_EPSILON)) yCoords.push(v);
    }
  }
  yCoords.sort((a, b) => a - b);
  const yToRow = (val: number): number => {
    const idx = yCoords.findIndex((c) => Math.abs(c - val) <= GEOMETRY_EPSILON);
    return Math.max(0, idx) * ASCII_BAND_STEP_ROWS;
  };
  const totalHeight = Math.max(ASCII_BAND_STEP_ROWS, (yCoords.length - ONE_PANE) * ASCII_BAND_STEP_ROWS);

  // Pick crisp canvas width so every pane fits readable text and halves/thirds align cleanly.
  let minNeededWidth = ASCII_MIN_CANVAS_WIDTH;
  if (layout.panes.length === ONE_PANE) {
    minNeededWidth = ASCII_SINGLE_PANE_WIDTH;
  } else {
    const minPaneW = Math.min(...layout.panes.map((p) => p.rect![2]));
    const estimated = Math.ceil((ASCII_MIN_CELL_INNER_WIDTH + ONE_PANE) / Math.max(minPaneW, GEOMETRY_EPSILON));
    if (layout.panes.length === TWO_PANES && yCoords.length === TWO_PANES) {
      minNeededWidth = ASCII_TWO_COL_WIDTH;
    } else if (estimated <= ASCII_THREE_COL_WIDTH && layout.panes.some((p) => Math.abs(p.rect![2] - ONE_PANE / THREE_PANES) < AREA_MATCH_EPSILON)) {
      minNeededWidth = ASCII_THREE_COL_WIDTH;
    } else {
      minNeededWidth = Math.min(ASCII_MAX_CANVAS_WIDTH, Math.max(ASCII_MIN_CANVAS_WIDTH, estimated));
      const snapped = Math.ceil(minNeededWidth / ASCII_WIDTH_SNAP_MULTIPLE) * ASCII_WIDTH_SNAP_MULTIPLE;
      minNeededWidth = Math.min(ASCII_MAX_CANVAS_WIDTH, snapped);
    }
  }
  const totalWidth = minNeededWidth;

  const grid: string[][] = Array.from({ length: totalHeight + ONE_PANE }, () =>
    Array.from({ length: totalWidth + ONE_PANE }, () => " "),
  );

  const putBorder = (r: number, c: number, ch: "+" | "-" | "|"): void => {
    if (r < 0 || r > totalHeight || c < 0 || c > totalWidth) return;
    const cur = grid[r]![c]!;
    if (cur === " " || cur === ch) {
      grid[r]![c] = ch;
    } else {
      grid[r]![c] = "+";
    }
  };

  for (const p of layout.panes) {
    const [x, y, w, h] = p.rect!;
    const x1 = Math.round(x * totalWidth);
    const x2 = Math.round((x + w) * totalWidth);
    const y1 = yToRow(y);
    const y2 = yToRow(y + h);

    putBorder(y1, x1, "+");
    putBorder(y1, x2, "+");
    putBorder(y2, x1, "+");
    putBorder(y2, x2, "+");
    for (let c = x1 + ONE_PANE; c < x2; c += 1) {
      putBorder(y1, c, "-");
      putBorder(y2, c, "-");
    }
    for (let r = y1 + ONE_PANE; r < y2; r += 1) {
      putBorder(r, x1, "|");
      putBorder(r, x2, "|");
    }

    const innerWidth = Math.max(0, x2 - x1 - THREE_PANES);
    const line1Raw = `${p.index} ${p.paneId}${p.isSelf ? " *YOU" : ""}`;
    const line2Raw = `${p.label}  ${p.areaFraction ?? ""}${p.harness && !p.isSelf ? ` ${p.harness}` : ""}`.trim();
    const line1 = clipAsciiText(line1Raw, innerWidth);
    const line2 = clipAsciiText(line2Raw, innerWidth);

    const writeText = (rowIdx: number, text: string): void => {
      if (rowIdx <= y1 || rowIdx >= y2) return;
      for (let i = 0; i < text.length && x1 + TWO_PANES + i < x2; i += 1) {
        grid[rowIdx]![x1 + TWO_PANES + i] = text[i]!;
      }
    };
    writeText(y1 + ONE_PANE, line1);
    writeText(y1 + TWO_PANES, line2);
  }

  return {
    summary,
    ascii: grid.map((row) => row.join("").trimEnd()).join("\n"),
  };
}

/**
 * Computes full spatial coordinates, stack/hidden visibility, rebalanceability,
 * summary, and ASCII map for the Tab containing `selfLocalId` inside `HerdrDoc`.
 */
export function inspectHerdrDocSpatialLayout(
  doc: HerdrDoc,
  opts: {
    deviceId: string;
    revision: number;
    selfLocalId: string;
    selfAgentKey?: string;
    agentByLocalId: ReadonlyMap<string, Agent>;
  },
): SpatialTabLayout | null {
  const bound = findBoundTabInHerdrDoc(doc, opts.selfLocalId);
  if (!bound) return null;

  return inspectHerdrTabLayout({
    deviceId: opts.deviceId,
    spaceId: bound.space.id,
    spaceName: bound.space.name || bound.space.id,
    tabId: bound.tab.id,
    tabName: bound.tab.name || bound.tab.id,
    revision: opts.revision,
    root: bound.tab.root,
    selfLocalId: opts.selfLocalId,
    selfPaneId: bound.selfPaneId,
    selfVisibility: bound.selfVisibility,
    selfStackId: bound.selfStackId,
    agentByLocalId: opts.agentByLocalId,
  });
}

export function inspectHerdrTabLayout(opts: {
  deviceId: string;
  spaceId: string;
  spaceName: string;
  tabId: string;
  tabName: string;
  revision: number;
  root: HerdrDocNode;
  selfLocalId: string;
  selfPaneId: string | null;
  selfVisibility: SelfVisibilityKind;
  selfStackId?: string;
  agentByLocalId: ReadonlyMap<string, Agent>;
}): SpatialTabLayout {
  const unknownGeometry = hasAnyFixedPxInTab(opts.root);
  const geometry: SpatialGeometryKind = unknownGeometry ? "unknown" : "normalized";
  const order: SpatialOrderKind = geometry === "normalized" ? "row-major" : "tree";
  const rawVisible: RawVisiblePane[] = [];
  let stackedInactiveCount = 0;
  let hiddenPaneCount = 0;

  const walk = (
    node: HerdrDocNode,
    rect: [number, number, number, number] | null,
    stackCtx?: { stackId: string; stackSize: number },
  ): void => {
    if (node.hidden === true) {
      hiddenPaneCount += countBlocksInSubtree(node);
      return;
    }

    if (node.type === "block") {
      rawVisible.push({
        paneId: node.id,
        terminalId: nodeTerminalId(node),
        isMod: isModBlockNode(node),
        rect: rect ? [roundRectVal(rect[0]), roundRectVal(rect[1]), roundRectVal(rect[2]), roundRectVal(rect[3])] : null,
        ...(stackCtx ? { inStack: true, stackId: stackCtx.stackId, stackSize: stackCtx.stackSize } : {}),
      });
      return;
    }

    const children = node.children ?? [];
    const visibleChildren: HerdrDocNode[] = [];
    for (const child of children) {
      if (child.hidden === true) {
        hiddenPaneCount += countBlocksInSubtree(child);
      } else {
        visibleChildren.push(child);
      }
    }
    if (visibleChildren.length === 0) return;

    if (node.type === "stack") {
      const activeChild =
        (node.active ? visibleChildren.find((c) => c.id === node.active) : undefined) ?? visibleChildren[0]!;
      stackedInactiveCount += Math.max(0, visibleChildren.length - ONE_PANE);
      walk(activeChild, rect, { stackId: node.id, stackSize: visibleChildren.length });
      return;
    }

    if (node.type === "row" || node.type === "column") {
      const isRow = node.type === "row";
      const totalWeight = visibleChildren.reduce((acc, c) => acc + nodeWeight(c), 0) || visibleChildren.length;
      let cursor = 0;
      for (const child of visibleChildren) {
        const fraction = nodeWeight(child) / totalWeight;
        let childRect: [number, number, number, number] | null = null;
        if (rect && geometry === "normalized") {
          const [rx, ry, rw, rh] = rect;
          childRect = isRow
            ? [rx + cursor * rw, ry, fraction * rw, rh]
            : [rx, ry + cursor * rh, rw, fraction * rh];
        }
        walk(child, childRect, stackCtx);
        cursor += fraction;
      }
    }
  };

  walk(opts.root, geometry === "normalized" ? [0, 0, ONE_PANE, ONE_PANE] : null);

  if (geometry === "normalized") {
    rawVisible.sort((a, b) => {
      const dy = a.rect![1] - b.rect![1];
      if (Math.abs(dy) > GEOMETRY_EPSILON) return dy;
      return a.rect![0] - b.rect![0];
    });
  }

  const panes: SpatialPaneInfo[] = rawVisible.map((raw, idx) => {
    const agent = raw.terminalId ? opts.agentByLocalId.get(raw.terminalId) : undefined;
    const isAiAgent = Boolean(agent && !agent.isShell && !agent.exitedToShell);
    const kind: SpatialPaneInfo["kind"] = raw.isMod
      ? "mod"
      : isAiAgent
        ? "agent"
        : raw.terminalId
          ? "shell"
          : "unknown";
    // Never mark a visible active stack page as `*YOU` when caller is on an inactive stack page!
    const isSelf =
      opts.selfVisibility === "visible" &&
      ((opts.selfPaneId !== null && raw.paneId === opts.selfPaneId) ||
        (opts.selfPaneId === null && raw.terminalId === opts.selfLocalId));
    const threadPointer =
      isAiAgent && agent?.sessionKey
        ? encodeThreadPointer({ deviceId: agent.deviceId, agentKey: agent.key, sessionKey: agent.sessionKey })
        : undefined;
    return {
      index: idx + INDEX_BASE_ONE,
      paneId: raw.paneId,
      label: "",
      positionText: "",
      rect: raw.rect,
      areaFraction: null,
      terminalId: raw.terminalId,
      target: isAiAgent && agent ? agent.key : null,
      kind,
      ...(agent?.harness ? { harness: agent.harness } : {}),
      ...(agent?.name ?? agent?.title ? { title: agent.name ?? agent.title } : {}),
      isSelf,
      ...(raw.inStack ? { inStack: true, stackId: raw.stackId, stackSize: raw.stackSize } : {}),
      ...(threadPointer ? { threadPointer } : {}),
    };
  });

  assignSpatialLabels(panes, geometry);
  const reb = checkRebalanceableTree(opts.root);

  const partial = {
    deviceId: opts.deviceId,
    spaceId: opts.spaceId,
    spaceName: opts.spaceName,
    tabId: opts.tabId,
    tabName: opts.tabName,
    revision: opts.revision,
    selfPaneId: opts.selfPaneId,
    selfVisibility: opts.selfVisibility,
    ...(opts.selfStackId ? { selfStackId: opts.selfStackId } : {}),
    visiblePaneCount: panes.length,
    stackedInactiveCount,
    hiddenPaneCount,
    geometry,
    order,
    rebalanceable: reb.ok,
    ...(reb.reason ? { unrebalanceableReason: reb.reason } : {}),
    panes,
  };

  const { summary, ascii } = renderSpatialAsciiMap(partial);
  return { ...partial, summary, ascii };
}

// ---------------------------------------------------------------------------
// HerdrDoc faithful equal-area tree builder (`rebalanceHerdrTabRoot`)
// ---------------------------------------------------------------------------

export function collectHerdrDocIds(node: HerdrDocNode | undefined | null, used = new Set<string>()): Set<string> {
  if (!node || typeof node !== "object") return used;
  if (typeof node.id === "string" && node.id) used.add(node.id);
  for (const child of node.children ?? []) collectHerdrDocIds(child, used);
  return used;
}

export function freshNodeId(prefix: "p" | "s", used: Set<string>): string {
  let n = ONE_PANE;
  while (used.has(`${prefix}${n}`)) n += ONE_PANE;
  const id = `${prefix}${n}`;
  used.add(id);
  return id;
}

interface OrderedUnit {
  node: HerdrDocNode;
  rect: [number, number, number, number];
}

/**
 * Extracts atomic visible rebalanceable units (terminal `block`s and complete `stack` nodes)
 * in row-major visual order, failing closed on any fixed-`px`, plugin `mod`, or `hidden` node.
 */
export function extractRebalanceableTabUnits(root: HerdrDocNode): HerdrDocNode[] {
  const reb = checkRebalanceableTree(root);
  if (!reb.ok) {
    throw new SpatialControlError(
      SPATIAL_ERROR_CODES.UNREBALANCEABLE_LAYOUT,
      `UNREBALANCEABLE_LAYOUT: ${reb.reason ?? "tab contains non-rebalanceable nodes"}. Nothing changed.`,
      { changed: false, next: ["hrp where --json"] },
    );
  }

  const units: OrderedUnit[] = [];
  const walk = (node: HerdrDocNode, rect: [number, number, number, number]): void => {
    if (node.type === "block" || node.type === "stack") {
      units.push({ node, rect });
      return;
    }
    const children = node.children ?? [];
    if (children.length === 0) return;
    const isRow = node.type === "row";
    const totalWeight = children.reduce((acc, c) => acc + nodeWeight(c), 0) || children.length;
    let cursor = 0;
    for (const child of children) {
      const frac = nodeWeight(child) / totalWeight;
      const childRect: [number, number, number, number] = isRow
        ? [rect[0] + cursor * rect[2], rect[1], frac * rect[2], rect[3]]
        : [rect[0], rect[1] + cursor * rect[3], rect[2], frac * rect[3]];
      walk(child, childRect);
      cursor += frac;
    }
  };

  walk(root, [0, 0, ONE_PANE, ONE_PANE]);

  units.sort((a, b) => {
    const dy = a.rect[1] - b.rect[1];
    if (Math.abs(dy) > GEOMETRY_EPSILON) return dy;
    return a.rect[0] - b.rect[0];
  });

  return units.map((u) => u.node);
}

function withNormalizedUnitWeight(node: HerdrDocNode, weight = DEFAULT_NODE_WEIGHT): HerdrDocNode {
  const clone: HerdrDocNode = { ...node };
  if (Math.abs(weight - DEFAULT_NODE_WEIGHT) < GEOMETRY_EPSILON) {
    clone.size = { weight: DEFAULT_NODE_WEIGHT };
  } else {
    clone.size = { weight };
  }
  return clone;
}

/**
 * Rebuilds a `HerdrDocTab`'s `root` into an exact mathematical equal-area `1/N` grid,
 * preserving every existing pane ID, terminal binding, stack member, and order, plus
 * optional newly appended panes.
 */
export function rebalanceHerdrTabRoot(
  root: HerdrDocNode,
  opts?: {
    appendPanes?: ReadonlyArray<{ paneId: string; terminalId: string }>;
    grid?: GridSpec;
    usedIds?: Set<string>;
  },
): {
  root: HerdrDocNode;
  plan: EqualAreaGridPlan;
  existingPaneIds: string[];
  createdPaneIds: string[];
  alreadyBalanced: boolean;
} {
  const existingUnits = extractRebalanceableTabUnits(root);
  const existingPaneIds = existingUnits.map((u) => u.id);
  const usedIds = new Set<string>(opts?.usedIds ?? []);
  collectHerdrDocIds(root, usedIds);

  const appendedNodes: HerdrDocNode[] = [];
  const createdPaneIds: string[] = [];
  for (const item of opts?.appendPanes ?? []) {
    const paneId = item.paneId && !usedIds.has(item.paneId) ? (usedIds.add(item.paneId), item.paneId) : freshNodeId("p", usedIds);
    createdPaneIds.push(paneId);
    appendedNodes.push({
      id: paneId,
      type: "block",
      size: { weight: DEFAULT_NODE_WEIGHT },
      content: { terminal: item.terminalId },
    });
  }

  const allUnits = [...existingUnits, ...appendedNodes];
  const plan = planEqualAreaGrid(allUnits.length, opts?.grid);

  const nextRoot = buildEqualAreaHerdrTree(allUnits, plan, usedIds);

  // Detect true no-op when zero panes were added and existing rects already match target rects exactly.
  let alreadyBalanced = false;
  if (appendedNodes.length === 0) {
    const emptyAgents = new Map<string, Agent>();
    const beforeLayout = inspectHerdrTabLayout({
      deviceId: "cmp",
      spaceId: "cmp",
      spaceName: "cmp",
      tabId: "cmp",
      tabName: "cmp",
      revision: 0,
      root,
      selfLocalId: "",
      selfPaneId: null,
      selfVisibility: "unmapped",
      agentByLocalId: emptyAgents,
    });
    const afterLayout = inspectHerdrTabLayout({
      deviceId: "cmp",
      spaceId: "cmp",
      spaceName: "cmp",
      tabId: "cmp",
      tabName: "cmp",
      revision: 0,
      root: nextRoot,
      selfLocalId: "",
      selfPaneId: null,
      selfVisibility: "unmapped",
      agentByLocalId: emptyAgents,
    });
    if (
      beforeLayout.geometry === "normalized" &&
      afterLayout.geometry === "normalized" &&
      beforeLayout.panes.length === afterLayout.panes.length
    ) {
      alreadyBalanced = beforeLayout.panes.every((bp, i) => {
        const ap = afterLayout.panes[i]!;
        if (bp.paneId !== ap.paneId || !bp.rect || !ap.rect) return false;
        return (
          Math.abs(bp.rect[0] - ap.rect[0]) <= AREA_MATCH_EPSILON &&
          Math.abs(bp.rect[1] - ap.rect[1]) <= AREA_MATCH_EPSILON &&
          Math.abs(bp.rect[2] - ap.rect[2]) <= AREA_MATCH_EPSILON &&
          Math.abs(bp.rect[3] - ap.rect[3]) <= AREA_MATCH_EPSILON
        );
      });
    }
  }

  return {
    root: alreadyBalanced ? root : nextRoot,
    plan,
    existingPaneIds,
    createdPaneIds,
    alreadyBalanced,
  };
}

function buildEqualAreaHerdrTree(
  units: readonly HerdrDocNode[],
  plan: EqualAreaGridPlan,
  usedIds: Set<string>,
): HerdrDocNode {
  if (units.length === ONE_PANE) {
    return withNormalizedUnitWeight(units[0]!, DEFAULT_NODE_WEIGHT);
  }

  if (plan.rows === ONE_PANE) {
    return {
      id: freshNodeId("s", usedIds),
      type: "row",
      size: { weight: DEFAULT_NODE_WEIGHT },
      children: units.map((u) => withNormalizedUnitWeight(u, DEFAULT_NODE_WEIGHT)),
    };
  }

  // Single column of N rows (e.g. --grid 1x3)
  if (plan.rowCounts.every((c) => c === ONE_PANE)) {
    return {
      id: freshNodeId("s", usedIds),
      type: "column",
      size: { weight: DEFAULT_NODE_WEIGHT },
      children: units.map((u) => withNormalizedUnitWeight(u, DEFAULT_NODE_WEIGHT)),
    };
  }

  const allRowsEqual = plan.rowCounts.every((c) => c === plan.rowCounts[0]);
  const rowNodes: HerdrDocNode[] = [];
  let offset = 0;
  for (const rowCount of plan.rowCounts) {
    const slice = units.slice(offset, offset + rowCount);
    offset += rowCount;
    const rowWeight = allRowsEqual ? DEFAULT_NODE_WEIGHT : rowCount;
    if (slice.length === ONE_PANE) {
      rowNodes.push(withNormalizedUnitWeight(slice[0]!, rowWeight));
    } else {
      rowNodes.push({
        id: freshNodeId("s", usedIds),
        type: "row",
        size: { weight: rowWeight },
        children: slice.map((u) => withNormalizedUnitWeight(u, DEFAULT_NODE_WEIGHT)),
      });
    }
  }

  return {
    id: freshNodeId("s", usedIds),
    type: "column",
    size: { weight: DEFAULT_NODE_WEIGHT },
    children: rowNodes,
  };
}

// ---------------------------------------------------------------------------
// T3Code-grade 30,000 UTF-8 byte thread transcript budgeter
// ---------------------------------------------------------------------------

export interface ThreadReadEvent {
  eventId: string;
  role: "user" | "assistant" | "system" | "tool";
  kind: string;
  sender: string;
  ts: number;
  text: string;
  truncated?: boolean;
  pos?: string;
}

export interface ThreadSessionRef {
  deviceId: string;
  agentKey: string;
  sessionKey: string;
  harness: string;
  title?: string;
  threadPointer: string;
}

export interface ThreadReadResult {
  sessionRef: ThreadSessionRef;
  events: ThreadReadEvent[];
  truncated: boolean;
  nextBefore: string | null;
  bytesUsed: number;
  maxBytes: number;
}

/** Redacts bearer tokens, API keys, and inline secret assignments without altering benign prose. */
export function sanitizeThreadText(raw: string): string {
  let out = redactLine(raw);
  for (const re of EXTRA_SECRET_PATTERNS) {
    out = out.replace(re, "[redacted]");
  }
  return out;
}

/**
 * Truncates `text` strictly on valid Unicode codepoint (non-surrogate-splitting) boundaries
 * so its UTF-8 byte length is `<= maxUtf8Bytes`.
 * When `fromEnd` is true, keeps the tail slice (newest part of an oversized message) and returns
 * the exact UTF-16 start offset `sliceStart` so callers can page backward into earlier chunks.
 */
export function clipUtf8CodepointSafe(
  text: string,
  maxUtf8Bytes: number,
  opts?: { fromEnd?: boolean; suffix?: string },
): { text: string; truncated: boolean; sliceStart: number; sliceEnd: number } {
  if (maxUtf8Bytes <= 0) {
    return { text: "", truncated: text.length > 0, sliceStart: text.length, sliceEnd: text.length };
  }
  if (Buffer.byteLength(text, "utf8") <= maxUtf8Bytes) {
    return { text, truncated: false, sliceStart: 0, sliceEnd: text.length };
  }

  const marker = opts?.suffix ?? THREAD_TRUNCATION_SUFFIX;
  const markerBytes = Buffer.byteLength(marker, "utf8");
  const contentBudget = Math.max(0, maxUtf8Bytes - markerBytes);

  if (opts?.fromEnd) {
    // Keep the newest tail within `contentBudget` UTF-8 bytes, respecting surrogate pairs.
    let lo = 0;
    let hi = text.length;
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / TWO_PANES);
      const start = alignCodepointForward(text, mid);
      const bytes = Buffer.byteLength(text.slice(start), "utf8");
      if (bytes <= contentBudget) {
        hi = mid;
      } else {
        lo = mid + ONE_PANE;
      }
    }
    let sliceStart = alignCodepointForward(text, lo);
    while (sliceStart < text.length && Buffer.byteLength(text.slice(sliceStart), "utf8") > contentBudget) {
      sliceStart = alignCodepointForward(text, sliceStart + ONE_PANE);
    }
    const body = text.slice(sliceStart);
    const out = contentBudget > 0 ? `${marker}${body}` : "";
    return { text: out, truncated: true, sliceStart, sliceEnd: text.length };
  }

  // Keep the leading prefix within `contentBudget` UTF-8 bytes, respecting surrogate pairs.
  let lo = 0;
  let hi = text.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / TWO_PANES);
    const end = alignCodepointBackward(text, mid);
    const bytes = Buffer.byteLength(text.slice(0, end), "utf8");
    if (bytes <= contentBudget) {
      lo = mid;
    } else {
      hi = mid - ONE_PANE;
    }
  }
  let sliceEnd = alignCodepointBackward(text, lo);
  while (sliceEnd > 0 && Buffer.byteLength(text.slice(0, sliceEnd), "utf8") > contentBudget) {
    sliceEnd = alignCodepointBackward(text, sliceEnd - ONE_PANE);
  }
  const out = contentBudget > 0 ? `${text.slice(0, sliceEnd)}${marker}` : "";
  return { text: out, truncated: true, sliceStart: 0, sliceEnd };
}

function alignCodepointForward(s: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= s.length) return s.length;
  const code = s.charCodeAt(index);
  if (code >= LOW_SURROGATE_MIN && code <= LOW_SURROGATE_MAX) {
    return Math.min(s.length, index + ONE_PANE);
  }
  return index;
}

function alignCodepointBackward(s: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= s.length) return s.length;
  const prevCode = s.charCodeAt(index - ONE_PANE);
  if (prevCode >= HIGH_SURROGATE_MIN && prevCode <= HIGH_SURROGATE_MAX) {
    return index - ONE_PANE;
  }
  return index;
}

export interface ParsedThreadCursor {
  kind: "raw" | "event" | "message";
  raw: string;
  eventId?: string;
  charOffset?: number;
}

export function parseThreadCursor(cursor: string | undefined): ParsedThreadCursor | null {
  const trimmed = cursor?.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith(THREAD_MSG_CURSOR_PREFIX)) {
    const rest = trimmed.slice(THREAD_MSG_CURSOR_PREFIX.length);
    const lastColon = rest.lastIndexOf(":");
    if (lastColon > 0) {
      const eventId = rest.slice(0, lastColon);
      const offset = Number.parseInt(rest.slice(lastColon + ONE_PANE), 10);
      if (eventId && Number.isInteger(offset) && offset >= 0) {
        return { kind: "message", raw: trimmed, eventId, charOffset: offset };
      }
    }
  }
  if (trimmed.startsWith(THREAD_EVENT_CURSOR_PREFIX)) {
    const eventId = trimmed.slice(THREAD_EVENT_CURSOR_PREFIX.length);
    if (eventId) return { kind: "event", raw: trimmed, eventId };
  }
  return { kind: "raw", raw: trimmed };
}

function tryParsePeerEnvelope(text: string): { from: string; text: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return null;
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    if (obj.type === "peer_message" && typeof obj.from === "string" && typeof obj.text === "string") {
      return { from: obj.from, text: obj.text };
    }
  } catch {
    // not a peer envelope
  }
  return null;
}

function projectPublicThreadEvents(
  ev: ConvEvent,
  assistantSender: string,
): ThreadReadEvent[] {
  // Never output partial in-flight streams, hidden reasoning, usage ticks, or turn markers.
  if (ev.partial === true) return [];
  if (ev.kind === "reasoning" || ev.kind === "usage" || ev.kind === "turn_start" || ev.kind === "turn_end") {
    return [];
  }
  if (ev.kind === "user_message") {
    if (ev.synthetic) return [];
    const slices = scanPeerEnvelopeSlices(ev.text);
    if (slices.length > 0) {
      type Seg = { sender: string; text: string; isUser: boolean };
      const segs: Seg[] = [];
      let cursor = 0;
      for (const hit of slices) {
        const before = sanitizeThreadText(ev.text.slice(cursor, hit.start)).trim();
        if (before) segs.push({ sender: "user", text: before, isUser: true });
        const peerText = sanitizeThreadText(hit.parsed.text).trim();
        if (peerText) segs.push({ sender: hit.parsed.from, text: peerText, isUser: false });
        cursor = hit.end;
      }
      const after = sanitizeThreadText(ev.text.slice(cursor)).trim();
      if (after) segs.push({ sender: "user", text: after, isUser: true });
      if (segs.length === 0) return [];
      const hasUser = segs.some((s) => s.isUser);
      let primaryAssigned = false;
      let derivedIdx = 0;
      return segs.map((seg) => {
        const usePrimary = seg.isUser ? !primaryAssigned : !hasUser && !primaryAssigned;
        if (usePrimary) primaryAssigned = true;
        else derivedIdx += 1;
        return {
          eventId: usePrimary ? ev.id : `${ev.id}#${derivedIdx}`,
          role: "user" as const,
          kind: ev.kind,
          sender: seg.sender,
          ts: ev.ts,
          text: seg.text,
          ...(ev.pos ? { pos: ev.pos } : {}),
        };
      });
    }
    const peer = tryParsePeerEnvelope(ev.text);
    const text = sanitizeThreadText(peer ? peer.text : ev.text).trim();
    if (!text) return [];
    return [
      {
        eventId: ev.id,
        role: "user",
        kind: ev.kind,
        sender: peer ? peer.from : "user",
        ts: ev.ts,
        text,
        ...(ev.pos ? { pos: ev.pos } : {}),
      },
    ];
  }
  if (ev.kind === "assistant_message") {
    const text = sanitizeThreadText(ev.text).trim();
    if (!text) return [];
    return [
      {
        eventId: ev.id,
        role: "assistant",
        kind: ev.kind,
        sender: assistantSender,
        ts: ev.ts,
        text,
        ...(ev.pos ? { pos: ev.pos } : {}),
      },
    ];
  }
  if (ev.kind === "tool_call") {
    // Strip ALL private tool inputs; keep only the public tool name summary.
    return [
      {
        eventId: ev.id,
        role: "tool",
        kind: ev.kind,
        sender: assistantSender,
        ts: ev.ts,
        text: `[tool_call: ${ev.name}]`,
        ...(ev.pos ? { pos: ev.pos } : {}),
      },
    ];
  }
  if (ev.kind === "tool_result") {
    const text = sanitizeThreadText(ev.output ?? "").trim();
    if (!text) return [];
    return [
      {
        eventId: ev.id,
        role: "tool",
        kind: ev.kind,
        sender: ev.name ? `tool:${ev.name}` : "tool",
        ts: ev.ts,
        text,
        ...(ev.pos ? { pos: ev.pos } : {}),
      },
    ];
  }
  if (ev.kind === "system") {
    if (ev.subtype === "peer" && ev.peer) {
      const text = sanitizeThreadText(ev.text).trim();
      if (!text) return [];
      return [
        {
          eventId: ev.id,
          role: "user",
          kind: ev.kind,
          sender: ev.peer.sender.agent,
          ts: ev.ts,
          text,
          ...(ev.pos ? { pos: ev.pos } : {}),
        },
      ];
    }
    const allowedSubtypes = new Set(["compact", "model_switch", "command_output", "command_error"]);
    if (!ev.subtype || !allowedSubtypes.has(ev.subtype)) return [];
    const text = sanitizeThreadText(ev.summary || ev.text).trim();
    if (!text) return [];
    return [
      {
        eventId: ev.id,
        role: "system",
        kind: ev.kind,
        sender: "system",
        ts: ev.ts,
        text,
        ...(ev.pos ? { pos: ev.pos } : {}),
      },
    ];
  }
  return [];
}

function measureSerializedBytes(obj: unknown): number {
  return Buffer.byteLength(JSON.stringify(obj), "utf8");
}

/**
 * Formats and strictly budgets public conversation events to `<= min(maxBytes, 30_000)` UTF-8
 * serialized bytes, returning the newest completed messages in chronological order with
 * deterministic pagination cursors (`nextBefore`) and codepoint-safe truncation.
 */
export function formatBudgetedThreadEvents(opts: {
  sessionRef: ThreadSessionRef;
  rawEvents: readonly ConvEvent[];
  hasMoreUpstream?: boolean;
  upstreamNextBefore?: string | null;
  maxBytes?: number;
  before?: string;
}): ThreadReadResult {
  const effectiveMaxBytes =
    opts.maxBytes !== undefined && Number.isFinite(opts.maxBytes)
      ? Math.min(THREAD_READ_RESULT_MAX_BYTES, Math.max(THREAD_READ_MIN_BYTES, Math.floor(opts.maxBytes)))
      : THREAD_READ_RESULT_MAX_BYTES;

  const assistantSender = opts.sessionRef.title?.trim()
    ? `${opts.sessionRef.title.trim()} (${opts.sessionRef.agentKey})`
    : opts.sessionRef.agentKey;

  const projected: ThreadReadEvent[] = [];
  for (const ev of opts.rawEvents) {
    const items = projectPublicThreadEvents(ev, assistantSender);
    if (items.length > 0) projected.push(...items);
  }

  // Apply explicit cursor slicing when paging backward (supports both `ev:<id>` and `msg:<id>:<offset>`).
  const parsedCursor = parseThreadCursor(opts.before);
  let candidates = projected;
  if (parsedCursor?.kind === "event" && parsedCursor.eventId) {
    const idx = candidates.findIndex((e) => e.eventId === parsedCursor.eventId);
    if (idx >= 0) {
      candidates = candidates.slice(0, idx);
    }
  } else if (parsedCursor?.kind === "message" && parsedCursor.eventId && parsedCursor.charOffset !== undefined) {
    const idx = candidates.findIndex((e) => e.eventId === parsedCursor.eventId);
    if (idx >= 0) {
      const targetEv = candidates[idx]!;
      if (parsedCursor.charOffset <= 0) {
        candidates = candidates.slice(0, idx);
      } else {
        const slicedText = targetEv.text.slice(0, alignCodepointBackward(targetEv.text, parsedCursor.charOffset));
        candidates = [
          ...candidates.slice(0, idx),
          ...(slicedText ? [{ ...targetEv, text: slicedText, truncated: true }] : []),
        ];
      }
    }
  }

  const buildEnvelope = (
    events: ThreadReadEvent[],
    truncated: boolean,
    nextBefore: string | null,
    bytesPlaceholder = effectiveMaxBytes,
  ): ThreadReadResult => ({
    sessionRef: opts.sessionRef,
    events,
    truncated,
    nextBefore,
    bytesUsed: bytesPlaceholder,
    maxBytes: effectiveMaxBytes,
  });

  const selectedReversed: ThreadReadEvent[] = [];
  let droppedOlder = false;
  let nextBefore: string | null = null;

  for (let i = candidates.length - ONE_PANE; i >= 0; i -= 1) {
    const item = candidates[i]!;
    const trialEvents = [item, ...selectedReversed.slice().reverse()];
    const hasOlderInCandidates = i > 0;
    const trialTruncated = hasOlderInCandidates || Boolean(opts.hasMoreUpstream);
    const trialCursor = hasOlderInCandidates
      ? `${THREAD_EVENT_CURSOR_PREFIX}${item.eventId}`
      : opts.hasMoreUpstream
        ? (opts.upstreamNextBefore ?? `${THREAD_EVENT_CURSOR_PREFIX}${item.eventId}`)
        : null;
    const trialBytes = measureSerializedBytes(buildEnvelope(trialEvents, trialTruncated, trialCursor));
    if (trialBytes <= effectiveMaxBytes) {
      selectedReversed.push(item);
      continue;
    }

    // Current event does not fit whole.
    if (selectedReversed.length === 0) {
      // Single newest message is oversized -> truncate strictly on valid UTF-8 codepoint boundary!
      const cursorEstimate = `${THREAD_MSG_CURSOR_PREFIX}${item.eventId}:${item.text.length}`;
      const emptyItem: ThreadReadEvent = { ...item, text: "", truncated: true };
      const overheadBytes = measureSerializedBytes(buildEnvelope([emptyItem], true, cursorEstimate));
      const availableTextBytes = Math.max(0, effectiveMaxBytes - overheadBytes);

      // Account for JSON escaping overhead (quotes/newlines/backslashes) via shrinking pass.
      let textBudget = availableTextBytes;
      let clipped = clipUtf8CodepointSafe(item.text, textBudget, { fromEnd: true });
      let candidateEv: ThreadReadEvent = { ...item, text: clipped.text, truncated: true };
      let msgCursor =
        clipped.sliceStart > 0
          ? `${THREAD_MSG_CURSOR_PREFIX}${item.eventId}:${clipped.sliceStart}`
          : i > 0
            ? `${THREAD_EVENT_CURSOR_PREFIX}${item.eventId}`
            : opts.hasMoreUpstream
              ? (opts.upstreamNextBefore ?? `${THREAD_EVENT_CURSOR_PREFIX}${item.eventId}`)
              : null;

      while (
        textBudget > 0 &&
        measureSerializedBytes(buildEnvelope([candidateEv], true, msgCursor)) > effectiveMaxBytes
      ) {
        const overshoot = measureSerializedBytes(buildEnvelope([candidateEv], true, msgCursor)) - effectiveMaxBytes;
        textBudget = Math.max(0, textBudget - Math.max(overshoot, ONE_PANE));
        clipped = clipUtf8CodepointSafe(item.text, textBudget, { fromEnd: true });
        candidateEv = { ...item, text: clipped.text, truncated: true };
        msgCursor =
          clipped.sliceStart > 0
            ? `${THREAD_MSG_CURSOR_PREFIX}${item.eventId}:${clipped.sliceStart}`
            : i > 0
              ? `${THREAD_EVENT_CURSOR_PREFIX}${item.eventId}`
              : opts.hasMoreUpstream
                ? (opts.upstreamNextBefore ?? `${THREAD_EVENT_CURSOR_PREFIX}${item.eventId}`)
                : null;
      }

      if (measureSerializedBytes(buildEnvelope([candidateEv], true, msgCursor)) <= effectiveMaxBytes) {
        selectedReversed.push(candidateEv);
        droppedOlder = true;
        nextBefore = msgCursor;
      } else {
        droppedOlder = true;
        nextBefore = i > 0 ? `${THREAD_EVENT_CURSOR_PREFIX}${item.eventId}` : (opts.upstreamNextBefore ?? null);
      }
    } else {
      droppedOlder = true;
      const earliestIncluded = selectedReversed[selectedReversed.length - ONE_PANE]!;
      nextBefore = `${THREAD_EVENT_CURSOR_PREFIX}${earliestIncluded.eventId}`;
    }
    break;
  }

  const finalEvents = selectedReversed.reverse();
  const truncated = droppedOlder || Boolean(opts.hasMoreUpstream);
  if (!droppedOlder && opts.hasMoreUpstream && nextBefore === null) {
    nextBefore =
      opts.upstreamNextBefore ??
      (finalEvents.length > 0 ? `${THREAD_EVENT_CURSOR_PREFIX}${finalEvents[0]!.eventId}` : null);
  }

  // Finalize exact `bytesUsed` so serialized JSON size equals `bytesUsed` and NEVER exceeds `effectiveMaxBytes`.
  const result = buildEnvelope(finalEvents, truncated, nextBefore, 0);
  let measured = measureSerializedBytes(result);
  result.bytesUsed = measured;
  const stabilized = measureSerializedBytes(result);
  if (stabilized !== measured) {
    result.bytesUsed = stabilized;
    measured = measureSerializedBytes(result);
    if (measured !== result.bytesUsed) result.bytesUsed = measured;
  }

  return result;
}
