/**
 * Rung 0 Native Desktop AX / DOM Candidate Pruner & Top-23 Re-Ranker.
 *
 * Implements the 5-step deterministic pruning pipeline:
 * 1. Surface scope takeover: active modal / sheet / dialog / popover / menu gets +10 priority.
 * 2. Hard-budget BFS traversal (`maxDepth=12`, `maxVisited=600`, `wallBudgetMs=35ms`),
 *    discarding hidden, tiny (<4x4pt), and clipped off-screen nodes.
 * 3. Electron / webview noise reduction: hoists `AXStaticText` / `AXImage` labels onto
 *    clickable ancestor (`AXButton`/`AXLink`/`AXRow`/`AXMenuItem`/`AXTab`), cutting 60-75% nodes.
 * 4. Spatial + semantic deduplication by `(role, normText, round(cx/8), round(cy/8))`,
 *    retaining the element with `AXPress`.
 * 5. Deterministic scoring -> strict Top-23 slice (`+ none = 24`, avoiding 26-option knockout) ->
 *    visual reading-order sort `(Math.floor(cy / 24), cx)` numbered `@d1..@d23` (or `@e1..@e23`).
 */
import { performance } from "node:perf_hooks";
import {
  ACTION_CHAIN_AX_DEDUP_GRID_PT,
  ACTION_CHAIN_AX_MAX_DEPTH,
  ACTION_CHAIN_AX_MAX_VISITED,
  ACTION_CHAIN_AX_MIN_DIM_PT,
  ACTION_CHAIN_AX_ROW_BUCKET_PT,
  ACTION_CHAIN_AX_WALL_BUDGET_MS,
  ACTION_CHAIN_MAX_CANDIDATES,
} from "@herdr-pocket/protocol";
import { rectCenter, rectIntersectionArea, type LogicalRect } from "./coordinateSpace.ts";

// Centralized scoring weights (zero scattered magic numbers).
const SCORE_ACTIVE_MODAL_OR_MENU = 10;
const SCORE_FOCUSED = 8;
const SCORE_EDITABLE_INPUT = 7;
const SCORE_KEYWORD_HIT = 6;
const SCORE_DEFAULT_OR_PRIMARY = 3;
const SCORE_HAS_DIRECT_ACTION = 2;
const SCORE_VIEWPORT_CENTER = 1;
const SCORE_WINDOW_CHROME_PENALTY = -4;
const SCORE_BACKGROUND_WINDOW_PENALTY = -6;
const SCORE_DISABLED_PENALTY = -12;

const MAX_HOISTED_LABEL_CHARS = 96;
const VIEWPORT_CENTER_MARGIN_RATIO = 0.15;

const MODAL_CONTAINER_ROLES = new Set([
  "AXSheet",
  "AXDialog",
  "AXPopover",
  "AXMenu",
  "dialog",
  "alertdialog",
  "menu",
  "popover",
  "sheet",
]);

const EDITABLE_ROLES = new Set([
  "AXTextField",
  "AXTextArea",
  "AXComboBox",
  "AXSearchField",
  "AXSecureTextField",
  "textbox",
  "searchbox",
  "combobox",
  "password",
]);

const CLICKABLE_PARENT_ROLES = new Set([
  "AXButton",
  "AXLink",
  "AXRow",
  "AXMenuItem",
  "AXTab",
  "AXRadioButton",
  "AXCheckBox",
  "AXPopUpButton",
  "button",
  "link",
  "tab",
  "menuitem",
  "option",
]);

const HOISTABLE_LEAF_ROLES = new Set([
  "AXStaticText",
  "AXImage",
  "text",
  "img",
  "span",
  "generic",
]);

const DIRECT_ACTION_NAMES = new Set(["AXPress", "AXConfirm", "AXShowMenu", "click", "press"]);
const WINDOW_CHROME_RE = /^(?:close|minimize|zoom|full\s*screen|关闭|最小化|最大化|全屏)$/i;
const GOAL_CLOSE_MENTION_RE = /(?:关闭|最小化|最大化|全屏|退出|close|minimize|maximize|quit|dismiss)/i;

export interface DesktopAxNode {
  id?: string;
  role: string;
  subrole?: string;
  title?: string;
  label?: string;
  value?: string;
  description?: string;
  bounds: LogicalRect;
  actions?: string[];
  hidden?: boolean;
  enabled?: boolean;
  focused?: boolean;
  isDefault?: boolean;
  isPrimary?: boolean;
  isSensitive?: boolean;
  isDestructive?: boolean;
  inActiveModal?: boolean;
  inFrontmostWindow?: boolean;
  windowId?: string;
  appName?: string;
  children?: DesktopAxNode[];
}

export interface RankedUiCandidate {
  /** Assigned compact decision ref (`@d1..@d23` for desktop, `@e1..@e23` for browser). */
  ref: string;
  /** Original raw element ID or backend identifier (if present). */
  rawId?: string;
  role: string;
  label: string;
  value?: string;
  bounds: LogicalRect;
  center: { x: number; y: number };
  score: number;
  focused: boolean;
  inActiveModal: boolean;
  isSensitive: boolean;
  isDestructive: boolean;
  hasDirectAction: boolean;
  source: "ax" | "dom" | "auto_som" | "coarse_grid";
}

export interface PruneAndRankResult {
  candidates: RankedUiCandidate[];
  visitedCount: number;
  hoistedLeafCount: number;
  dedupedCount: number;
  droppedCount: number;
  hasActiveModal: boolean;
  budgetExceeded: boolean;
  elapsedMs: number;
}

export interface PruneAndRankOptions {
  goalText: string;
  clipRect: LogicalRect;
  refPrefix?: "@d" | "@e";
  maxCandidates?: number;
  maxDepth?: number;
  maxVisited?: number;
  wallBudgetMs?: number;
  includeMenuBar?: boolean;
}

/**
 * Extracts normalized search tokens (CJK 2+ char phrases & ASCII words >= 2 chars)
 * from the goal text for deterministic keyword relevance scoring.
 */
export function extractGoalTokens(goalText: string): string[] {
  const clean = goalText.trim().toLowerCase();
  if (!clean) return [];
  const tokens = new Set<string>();
  for (const m of clean.matchAll(/[a-z0-9][a-z0-9._-]{1,31}/g)) {
    tokens.add(m[0]);
  }
  for (const m of clean.matchAll(/[\u4e00-\u9fff]{2,12}/g)) {
    const seg = m[0];
    tokens.add(seg);
    // Also index 2-char bigrams for CJK substring matching (e.g. "导出设置" matches "导出").
    if (seg.length > 2) {
      for (let i = 0; i <= seg.length - 2; i += 1) {
        tokens.add(seg.slice(i, i + 2));
      }
    }
  }
  return [...tokens];
}

function normalizeLabelText(node: DesktopAxNode): string {
  const parts = [node.label, node.title, node.description, node.role === "AXStaticText" ? node.value : undefined]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.replace(/\s+/g, " ").trim());
  const deduped: string[] = [];
  for (const p of parts) {
    if (!deduped.some((existing) => existing.toLowerCase() === p.toLowerCase())) {
      deduped.push(p);
    }
  }
  return deduped.join(" ").slice(0, MAX_HOISTED_LABEL_CHARS);
}

function hasDirectAction(node: DesktopAxNode): boolean {
  if (Array.isArray(node.actions) && node.actions.some((a) => DIRECT_ACTION_NAMES.has(a))) {
    return true;
  }
  return CLICKABLE_PARENT_ROLES.has(node.role) || EDITABLE_ROLES.has(node.role);
}

function isInteractiveCandidate(node: DesktopAxNode): boolean {
  if (EDITABLE_ROLES.has(node.role)) return true;
  if (CLICKABLE_PARENT_ROLES.has(node.role)) return true;
  if (Array.isArray(node.actions) && node.actions.some((a) => DIRECT_ACTION_NAMES.has(a))) return true;
  return false;
}

function isWindowChromeControl(node: DesktopAxNode, label: string, clipRect: LogicalRect): boolean {
  if (node.subrole && /^AX(?:Close|Minimize|FullScreen|Zoom)Button$/i.test(node.subrole)) return true;
  const nearTopLeft =
    node.bounds.x - clipRect.x <= 88 &&
    node.bounds.y - clipRect.y <= 36 &&
    node.bounds.width <= 24 &&
    node.bounds.height <= 24;
  return nearTopLeft && WINDOW_CHROME_RE.test(label);
}

function isInsideViewportCenter(bounds: LogicalRect, clipRect: LogicalRect): boolean {
  const c = rectCenter(bounds);
  const mx = clipRect.width * VIEWPORT_CENTER_MARGIN_RATIO;
  const my = clipRect.height * VIEWPORT_CENTER_MARGIN_RATIO;
  return (
    c.x >= clipRect.x + mx &&
    c.x <= clipRect.x + clipRect.width - mx &&
    c.y >= clipRect.y + my &&
    c.y <= clipRect.y + clipRect.height - my
  );
}

function countKeywordHits(label: string, tokens: string[]): number {
  if (!label || tokens.length === 0) return 0;
  const low = label.toLowerCase();
  let hits = 0;
  for (const tok of tokens) {
    if (low.includes(tok)) hits += 1;
    if (hits >= 3) break;
  }
  return hits;
}

interface InternalWorkNode {
  node: DesktopAxNode;
  depth: number;
  inModal: boolean;
  clickableAncestor?: InternalFlattenedNode;
}

interface InternalFlattenedNode {
  node: DesktopAxNode;
  label: string;
  inModal: boolean;
  directAction: boolean;
}

/**
 * Prunes an arbitrary AX / UI tree (or flat node list) under strict depth/visit/time budgets,
 * hoists child text onto clickable parents, deduplicates overlapping wrappers, scores by
 * desktop priority, caps strictly to `<= 23`, and restores visual reading order.
 */
export function pruneAndRankDesktopCandidates(
  roots: readonly DesktopAxNode[],
  opts: PruneAndRankOptions,
): PruneAndRankResult {
  const started = performance.now();
  const maxCandidates = Math.min(ACTION_CHAIN_MAX_CANDIDATES, Math.max(1, opts.maxCandidates ?? ACTION_CHAIN_MAX_CANDIDATES));
  const maxDepth = Math.max(1, opts.maxDepth ?? ACTION_CHAIN_AX_MAX_DEPTH);
  const maxVisited = Math.max(1, opts.maxVisited ?? ACTION_CHAIN_AX_MAX_VISITED);
  const wallBudgetMs = Math.max(1, opts.wallBudgetMs ?? ACTION_CHAIN_AX_WALL_BUDGET_MS);
  const refPrefix = opts.refPrefix ?? "@d";
  const goalTokens = extractGoalTokens(opts.goalText);
  const goalMentionsClose = GOAL_CLOSE_MENTION_RE.test(opts.goalText);

  // BFS queue with modal roots prioritized first so modal takeover happens even under tight budgets!
  const modalRoots: InternalWorkNode[] = [];
  const normalRoots: InternalWorkNode[] = [];
  let hasActiveModal = false;

  for (const root of roots) {
    const isModal = Boolean(root.inActiveModal || MODAL_CONTAINER_ROLES.has(root.role));
    if (isModal) hasActiveModal = true;
    const item: InternalWorkNode = { node: root, depth: 0, inModal: isModal };
    if (isModal) modalRoots.push(item);
    else normalRoots.push(item);
  }

  const queue: InternalWorkNode[] = [...modalRoots, ...normalRoots];
  let head = 0;
  let visitedCount = 0;
  let hoistedLeafCount = 0;
  let droppedCount = 0;
  let budgetExceeded = false;
  const collected: InternalFlattenedNode[] = [];

  while (head < queue.length) {
    if (visitedCount >= maxVisited || performance.now() - started >= wallBudgetMs) {
      budgetExceeded = true;
      break;
    }
    const item = queue[head++]!;
    const { node, depth } = item;

    // Skip hidden nodes & non-requested menu bars without burning active visit budget.
    if (node.hidden === true) {
      droppedCount += 1;
      continue;
    }
    if (node.role === "AXMenuBar" && !opts.includeMenuBar) {
      droppedCount += 1;
      continue;
    }

    visitedCount += 1;

    const inModal = item.inModal || Boolean(node.inActiveModal || MODAL_CONTAINER_ROLES.has(node.role));
    if (inModal) hasActiveModal = true;

    const bounds = node.bounds;
    const isContainer = Array.isArray(node.children) && node.children.length > 0;
    const tooSmall = !bounds || bounds.width < ACTION_CHAIN_AX_MIN_DIM_PT || bounds.height < ACTION_CHAIN_AX_MIN_DIM_PT;
    const offscreen = !tooSmall && rectIntersectionArea(bounds, opts.clipRect) <= 0;

    // Electron leaf hoisting: if AXStaticText/AXImage has no AXPress and sits inside a clickable parent,
    // hoist its text onto that clickable parent and discard this leaf!
    const directAct = hasDirectAction(node);
    if (
      item.clickableAncestor &&
      HOISTABLE_LEAF_ROLES.has(node.role) &&
      !directAct
    ) {
      const leafText = normalizeLabelText(node);
      if (leafText) {
        const cur = item.clickableAncestor.label;
        if (!cur) {
          item.clickableAncestor.label = leafText;
        } else if (!cur.toLowerCase().includes(leafText.toLowerCase())) {
          item.clickableAncestor.label = `${cur} ${leafText}`.slice(0, MAX_HOISTED_LABEL_CHARS);
        }
      }
      hoistedLeafCount += 1;
      continue;
    }

    let nextClickableAncestor = item.clickableAncestor;
    if (!tooSmall && !offscreen && isInteractiveCandidate(node)) {
      const entry: InternalFlattenedNode = {
        node,
        label: normalizeLabelText(node),
        inModal,
        directAction: directAct,
      };
      collected.push(entry);
      if (CLICKABLE_PARENT_ROLES.has(node.role)) {
        nextClickableAncestor = entry;
      }
    } else if (tooSmall || offscreen) {
      droppedCount += 1;
      // Still descend into large containers whose own bounding box wasn't reported accurately (0x0 AXGroup wrapper)
      if (!isContainer || offscreen) continue;
    }

    if (isContainer && depth < maxDepth) {
      for (const child of node.children!) {
        if (child.hidden === true) {
          droppedCount += 1;
          continue;
        }
        // Eagerly hoist direct AXStaticText/AXImage leaves onto their clickable parent inline so
        // 400+ sibling chat rows never starve a buried button's own label under maxVisited=600!
        if (
          nextClickableAncestor &&
          HOISTABLE_LEAF_ROLES.has(child.role) &&
          !hasDirectAction(child) &&
          (!child.children || child.children.length === 0)
        ) {
          const leafText = normalizeLabelText(child);
          if (leafText) {
            const cur = nextClickableAncestor.label;
            if (!cur) {
              nextClickableAncestor.label = leafText;
            } else if (!cur.toLowerCase().includes(leafText.toLowerCase())) {
              nextClickableAncestor.label = `${cur} ${leafText}`.slice(0, MAX_HOISTED_LABEL_CHARS);
            }
          }
          hoistedLeafCount += 1;
          continue;
        }

        const childModal = inModal || Boolean(child.inActiveModal || MODAL_CONTAINER_ROLES.has(child.role));
        const childItem: InternalWorkNode = {
          node: child,
          depth: depth + 1,
          inModal: childModal,
          clickableAncestor: nextClickableAncestor,
        };
        if (childModal && !inModal) {
          // Prioritize newly encountered modal subtrees ahead of background siblings!
          queue.splice(head, 0, childItem);
        } else {
          queue.push(childItem);
        }
      }
    }
  }

  // Step 4: Spatial + semantic deduplication `(role, normText, round(cx/8), round(cy/8))`
  // Also folds Electron double-wrapped containers (AXGroup + AXButton at same coordinates), preferring AXPress.
  const dedupMap = new Map<string, InternalFlattenedNode>();
  let dedupedCount = 0;

  for (const item of collected) {
    if (item.node.enabled === false && !item.node.focused) {
      droppedCount += 1;
      continue;
    }
    const center = rectCenter(item.node.bounds);
    const gx = Math.round(center.x / ACTION_CHAIN_AX_DEDUP_GRID_PT);
    const gy = Math.round(center.y / ACTION_CHAIN_AX_DEDUP_GRID_PT);
    const normText = item.label.toLowerCase().replace(/\s+/g, " ").trim();
    const semanticKey = normText
      ? `${normText}@${gx},${gy}`
      : `${item.node.role}@${gx},${gy}`;

    const existing = dedupMap.get(semanticKey);
    if (!existing) {
      dedupMap.set(semanticKey, item);
      continue;
    }
    dedupedCount += 1;
    // Prefer the node that carries an explicit direct action (AXPress) or richer label / modal flag.
    const preferNew =
      (item.directAction && !existing.directAction) ||
      (item.inModal && !existing.inModal) ||
      (item.label.length > existing.label.length && item.directAction === existing.directAction);
    if (preferNew) {
      dedupMap.set(semanticKey, item);
    }
  }

  // Step 5: Deterministic Round-5 priority scoring
  const scored: Array<{ item: InternalFlattenedNode; score: number; center: { x: number; y: number } }> = [];
  for (const item of dedupMap.values()) {
    const { node, label, inModal, directAction } = item;
    let score = 0;
    if (inModal) score += SCORE_ACTIVE_MODAL_OR_MENU;
    if (node.focused) score += SCORE_FOCUSED;
    if (EDITABLE_ROLES.has(node.role)) score += SCORE_EDITABLE_INPUT;
    score += countKeywordHits(label, goalTokens) * SCORE_KEYWORD_HIT;
    if (node.isDefault || node.isPrimary) score += SCORE_DEFAULT_OR_PRIMARY;
    if (directAction) score += SCORE_HAS_DIRECT_ACTION;
    if (isWindowChromeControl(node, label, opts.clipRect) && !goalMentionsClose) {
      score += SCORE_WINDOW_CHROME_PENALTY;
    }
    if (node.inFrontmostWindow === false && !inModal) {
      score += SCORE_BACKGROUND_WINDOW_PENALTY;
    }
    if (node.enabled === false) {
      score += SCORE_DISABLED_PENALTY;
    }
    if (isInsideViewportCenter(node.bounds, opts.clipRect)) {
      score += SCORE_VIEWPORT_CENTER;
    }
    // When an active modal/sheet is present, suppress non-modal background controls cleanly.
    if (hasActiveModal && !inModal) {
      score -= SCORE_ACTIVE_MODAL_OR_MENU;
    }

    scored.push({ item, score, center: rectCenter(node.bounds) });
  }

  // Sort by descending score, deterministic tie-break by reading order.
  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    const rowA = Math.floor(a.center.y / ACTION_CHAIN_AX_ROW_BUCKET_PT);
    const rowB = Math.floor(b.center.y / ACTION_CHAIN_AX_ROW_BUCKET_PT);
    if (rowA !== rowB) return rowA - rowB;
    return a.center.x - b.center.x;
  });

  // Strict Top-23 slice (+ `none` = 24, avoiding 26-option knockout cliff!).
  const top = scored.slice(0, maxCandidates);

  // Restore visual reading order `(Math.floor(cy / 24), cx)` while ALWAYS keeping active modal/sheet/menu
  // controls strictly ahead of background window controls so modal buttons always land in Top-5 (@d1..).
  top.sort((a, b) => {
    if (a.item.inModal !== b.item.inModal) return a.item.inModal ? -1 : 1;
    const rowA = Math.floor(a.center.y / ACTION_CHAIN_AX_ROW_BUCKET_PT);
    const rowB = Math.floor(b.center.y / ACTION_CHAIN_AX_ROW_BUCKET_PT);
    if (rowA !== rowB) return rowA - rowB;
    return a.center.x - b.center.x;
  });

  const candidates: RankedUiCandidate[] = top.map((entry, idx) => {
    const { node, label, inModal, directAction } = entry.item;
    const isSensitive = Boolean(node.isSensitive || /^AXSecureTextField$|^password$/i.test(node.role));
    return {
      ref: `${refPrefix}${idx + 1}`,
      ...(node.id ? { rawId: node.id } : {}),
      role: node.role,
      label: label || node.role,
      ...(typeof node.value === "string" && !isSensitive ? { value: node.value.slice(0, 80) } : {}),
      bounds: node.bounds,
      center: entry.center,
      score: entry.score,
      focused: Boolean(node.focused),
      inActiveModal: inModal,
      isSensitive,
      isDestructive: Boolean(node.isDestructive),
      hasDirectAction: directAction,
      source: refPrefix === "@e" ? "dom" : "ax",
    };
  });

  return {
    candidates,
    visitedCount,
    hoistedLeafCount,
    dedupedCount,
    droppedCount,
    hasActiveModal,
    budgetExceeded,
    elapsedMs: performance.now() - started,
  };
}

/**
 * Parses compact OpenCU `get_app_state` text lines (e.g.
 * `e12 [AXButton] "Export PNG" (x=420, y=180, w=105, h=30)` or
 * `@e12 [button] "Save" @ (100,200 80x28)`) into `DesktopAxNode[]`.
 */
export function parseOpenCuAppStateText(text: string, fallbackBounds: LogicalRect): DesktopAxNode[] {
  if (!text) return [];
  const out: DesktopAxNode[] = [];
  const lines = text.split(/\r?\n/);
  const lineRe =
    /^\s*(?:[-*]\s*)?(?:@?([a-zA-Z0-9_:-]+)\s+)?\[([A-Za-z0-9_:-]+)\]\s*(?:"([^"]*)"|'([^']*)'|([^(@\n]+?))?\s*(?:@?\s*\(\s*(?:x=)?(-?\d+(?:\.\d+)?)\s*,\s*(?:y=)?(-?\d+(?:\.\d+)?)(?:\s*(?:,|\s+)\s*(?:w=)?(\d+(?:\.\d+)?)\s*(?:,|x|\s+)\s*(?:h=)?(\d+(?:\.\d+)?))?\s*\))?/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = lineRe.exec(line);
    if (!m) continue;
    const rawId = m[1];
    const role = m[2]!;
    const label = (m[3] ?? m[4] ?? m[5] ?? "").trim();
    const x = m[6] !== undefined ? Number(m[6]) : fallbackBounds.x + 20;
    const y = m[7] !== undefined ? Number(m[7]) : fallbackBounds.y + 20 + out.length * 24;
    const w = m[8] !== undefined ? Number(m[8]) : 80;
    const h = m[9] !== undefined ? Number(m[9]) : 26;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(w) || !Number.isFinite(h)) continue;
    out.push({
      id: rawId,
      role,
      label: label || role,
      bounds: { x, y, width: Math.max(1, w), height: Math.max(1, h) },
      enabled: !/\bdisabled\b/i.test(line),
      focused: /\bfocused\b/i.test(line),
      inActiveModal: /\b(?:modal|sheet|dialog|alert)\b/i.test(line),
      isDefault: /\b(?:default|primary)\b/i.test(line),
      actions: ["AXPress"],
    });
  }
  return out;
}
