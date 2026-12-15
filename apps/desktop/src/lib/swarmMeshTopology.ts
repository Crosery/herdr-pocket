import type { SubSession, SwarmHiveWorkerSummary } from "@herdr-pocket/protocol";
import {
  SWARM_BROADCAST_TARGET,
  SWARM_QUEEN_KEY,
  type SwarmMessageSignal,
} from "./swarmMessageSignals";

export type SwarmMeshActivity = "active-peer" | "recent-peer" | "queen-active" | "idle";

export type SwarmPeerEdgeReason =
  | "mention"
  | "spawn"
  | "role-collab"
  | "active-cluster"
  | "hive-ring"
  | "hive-chord";

export type SwarmRoleCluster =
  | "author"
  | "verifier"
  | "architect"
  | "monitor"
  | "liaison"
  | "scout"
  | "visual"
  | "general";

export interface SwarmPeerSignal {
  fromKey?: string;
  fromName?: string;
  toKey?: string;
  toName?: string;
  text?: string;
  active?: boolean;
}

export interface SwarmMeshLabelInfo {
  displayName: string;
  graphLabel: string;
  isGenericFallback: boolean;
}

export interface SwarmMeshDimensions {
  width: number;
  height: number;
  queenX: number;
  queenY: number;
  rx: number;
  ry: number;
}

export interface SwarmMeshNode {
  worker: SwarmHiveWorkerSummary;
  sub?: SubSession;
  index: number;
  x: number;
  y: number;
  angle: number;
  labelX: number;
  labelY: number;
  labelAnchor: "start" | "middle" | "end";
  labelPlacement: "above" | "below" | "left" | "right";
  labelEstimatedHalfWidth: number;
  cluster: SwarmRoleCluster;
  displayName: string;
  graphLabel: string;
  bobDurationSec: number;
  bobDelaySec: number;
}

export interface SwarmMeshQueenEdge {
  id: string;
  workerKey: string;
  activity: "queen-active" | "idle";
  pathD: string;
  hasSpark: boolean;
  sparkDurationSec: number;
  sparkDelaySec: number;
}

export interface SwarmMeshPeerEdge {
  id: string;
  fromKey: string;
  toKey: string;
  activity: "active-peer" | "recent-peer" | "idle";
  reason: SwarmPeerEdgeReason;
  weight: number;
  bidirectional: boolean;
  isRingEdge: boolean;
  pathD: string;
  hasSpark: boolean;
  sparkDurationSec: number;
  sparkDelaySec: number;
  sparkReverse: boolean;
}

export interface SwarmMeshMessagePulse {
  /** Immutable key (`board-seq-170:__queen__->desktop-polish`, etc.) so CSS flight never restarts mid-cycle. */
  id: string;
  /** Sender node key (`"__queen__"` or `worker.key`). */
  fromKey: string;
  /** Receiver node key (`"__queen__"` or `worker.key`). */
  toKey: string;
  direction: "queen-to-bee" | "bee-to-queen" | "bee-to-bee";
  /** Curved Bezier path oriented strictly from sender `(fromX, fromY)` TO receiver `(toX, toY)`. */
  pathD: string;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  ts: number;
  kind: string;
  durationSec: number;
  delaySec: number;
  text?: string;
}

export interface SwarmMeshTopology extends SwarmMeshDimensions {
  nodes: SwarmMeshNode[];
  queenEdges: SwarmMeshQueenEdge[];
  peerEdges: SwarmMeshPeerEdge[];
  messagePulses: SwarmMeshMessagePulse[];
  connectedPeersByKey: ReadonlyMap<string, ReadonlySet<string>>;
  activePeerEdgeCount: number;
  totalPeerEdgeCount: number;
}

// ---------------------------------------------------------------------------
// Semantic layout, clearance, and animation-pacing constants (zero magic numbers)
// ---------------------------------------------------------------------------

export const SWARM_MESH_VIEWBOX_WIDTH = 500;
export const SWARM_MESH_VIEWBOX_HEIGHT_COMPACT = 264;
export const SWARM_MESH_VIEWBOX_HEIGHT_WIDE = 336;
export const SWARM_MESH_WIDE_THRESHOLD = 6;
export const SWARM_MESH_RADIUS_X_COMPACT = 134;
export const SWARM_MESH_RADIUS_X_WIDE = 150;
export const SWARM_MESH_RADIUS_Y_COMPACT = 74;
export const SWARM_MESH_RADIUS_Y_WIDE = 106;

export const SWARM_MESH_QUEEN_CLEARANCE_RADIUS = 46;
export const SWARM_MESH_WORKER_RING_RADIUS = 17.5;
export const SWARM_MESH_LABEL_ABOVE_THRESHOLD_Y = 30;
export const SWARM_MESH_LABEL_OFFSET_ABOVE = 24;
export const SWARM_MESH_LABEL_OFFSET_BELOW = 28;
export const SWARM_MESH_LABEL_SIDE_OFFSET_X = 21;
export const SWARM_MESH_LABEL_DIAGONAL_Y_SHIFT_UP = -6;
export const SWARM_MESH_LABEL_DIAGONAL_Y_SHIFT_DOWN = 12;
export const SWARM_MESH_LABEL_SIDE_BASELINE_Y = 3;
export const SWARM_MESH_LABEL_TOP_BOTTOM_SIN_THRESHOLD = 0.82;
export const SWARM_MESH_LABEL_DIAGONAL_SIN_THRESHOLD = 0.45;
export const SWARM_MESH_LABEL_EDGE_MARGIN_X = 8;
export const SWARM_MESH_LABEL_MIN_Y = 18;
export const SWARM_MESH_LABEL_BOTTOM_MARGIN_Y = 14;
export const SWARM_MESH_LABEL_TEXT_HEIGHT_PX = 12;
export const SWARM_MESH_LABEL_CJK_CHAR_PX = 9.0;
export const SWARM_MESH_LABEL_ASCII_CHAR_PX = 5.4;
export const SWARM_MESH_LABEL_PILL_PAD_X = 4;

const SWARM_MESH_CHORD_INWARD_PULL = 0.26;
const SWARM_MESH_ADJACENT_OUTWARD_BOW = 0.08;
const SWARM_MESH_QUEEN_SPOKE_BOW = 0.075;
const SWARM_MESH_PAIR_ARC_OFFSET = 58;
const SWARM_MESH_VIEWBOX_CURVE_MARGIN = 16;

const SWARM_MESH_INTERIOR_CHORD_BUDGET_COMPACT = 5;
const SWARM_MESH_INTERIOR_CHORD_BUDGET_WIDE = 8;
const SWARM_MESH_MIN_EXPLICIT_TOKEN_LEN = 3;
export const SWARM_MESH_MAX_VISIBLE_PULSES = 16;
const SWARM_MESH_MAX_BROADCAST_TARGETS = 8;

const SWARM_PULSE_BASE_DUR_SEC = 1.38;
const SWARM_PULSE_DUR_STEP_SEC = 0.11;
const SWARM_PULSE_DUR_VARIATION_MOD = 5;
const SWARM_PULSE_BROADCAST_STAGGER_SEC = 0.14;
const SWARM_BEE_BOB_BASE_DUR_SEC = 3.1;
const SWARM_BEE_BOB_DUR_STEP_SEC = 0.24;
const SWARM_BEE_BOB_DUR_VARIATION_MOD = 4;
const SWARM_BEE_BOB_PHASE_STEP_SEC = 0.43;
const SWARM_BEE_BOB_PHASE_MOD = 7;

const GENERIC_ROSTER_TOKENS = new Set([
  "self",
  "agent",
  "subagent",
  "worker",
  "task",
  "default",
  "unnamed",
  "bee",
  "bot",
  "helper",
  "工蜂",
  "子会话",
]);

const HANDOFF_SIGNAL_RE =
  /(?:@|handoff|hand-off|report\s+to|notify|sync\s+with|verify|audit|review|联调|对接|交付|移交|通知|配合|协同|->|↔|⇄)/i;

const ROLE_CLUSTER_PATTERNS: ReadonlyArray<{ cluster: SwarmRoleCluster; re: RegExp }> = [
  { cluster: "monitor", re: /(?:monitor|watchdog|whip|patrol|guard|巡检)/i },
  { cluster: "verifier", re: /(?:verify|verifier|audit|qa|test|check|review|质检|审核|测试)/i },
  { cluster: "architect", re: /(?:arch|anchor|design|spec|plan|project-m|manager|coord|架构|规划)/i },
  { cluster: "liaison", re: /(?:webhook|watcher|sync|relay|ops|deploy|liaison|联络)/i },
  { cluster: "scout", re: /(?:research|explore|reader|survey|scout|侦察|调研|探索)/i },
  { cluster: "visual", re: /(?:image|media|visual|video|gen|视觉|生图)/i },
  { cluster: "author", re: /(?:dev|code|coder|build|builder|fix|impl|polish|ui|ux|graph|perf|calendar|编码|执行|工蜂)/i },
];

/**
 * Canonical cross-role Swarm peer collaboration affinities (higher = tighter real-world联调).
 */
const ROLE_COLLAB_WEIGHTS: Readonly<Record<string, number>> = Object.freeze({
  "author:verifier": 82,
  "architect:author": 74,
  "architect:verifier": 70,
  "monitor:verifier": 68,
  "liaison:monitor": 66,
  "architect:liaison": 64,
  "author:monitor": 62,
  "author:scout": 60,
  "architect:scout": 58,
  "author:visual": 62,
  "verifier:visual": 58,
  "liaison:verifier": 56,
  "liaison:author": 54,
});

function canonicalClusterPairKey(a: SwarmRoleCluster, b: SwarmRoleCluster): string {
  return a <= b ? `${a}:${b}` : `${b}:${a}`;
}

function canonicalWorkerPairKey(keyA: string, keyB: string): string {
  return keyA <= keyB ? `${keyA}::${keyB}` : `${keyB}::${keyA}`;
}

/**
 * Deterministic 32-bit FNV-1a string hash for stable animation timing and curve polarity.
 * Ensures timing/geometry depend ONLY on immutable worker/edge/pulse IDs — never array index.
 */
export function stableSwarmHash(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Deterministic stable seat comparator so bees NEVER jump/teleport around the hive ring
 * when `status`, `updatedAt`, `steps`, or `costUsd` mutate in `overview.workers`.
 */
export function compareStableWorkerSeat(
  a: Pick<SwarmHiveWorkerSummary, "key">,
  b: Pick<SwarmHiveWorkerSummary, "key">,
  subByKey: ReadonlyMap<string, Pick<SubSession, "startedAt">>,
): number {
  const startA = subByKey.get(a.key)?.startedAt;
  const startB = subByKey.get(b.key)?.startedAt;
  const validA = typeof startA === "number" && Number.isFinite(startA) && startA > 0;
  const validB = typeof startB === "number" && Number.isFinite(startB) && startB > 0;
  if (validA && validB && startA !== startB) {
    return startA - startB;
  }
  return a.key.localeCompare(b.key);
}

function isLiveStatus(status: SwarmHiveWorkerSummary["status"]): boolean {
  return status === "working";
}

function isEngagedStatus(status: SwarmHiveWorkerSummary["status"]): boolean {
  return status === "working" || status === "waiting" || status === "approval" || status === "review";
}

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function roundCoord(val: number): number {
  return Math.round(val * 10) / 10;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeToken(raw: string): string {
  return raw
    .trim()
    .replace(/^@+/, "")
    .replace(/^["'“”‘’`]+|["'“”‘’`]+$/g, "")
    .trim()
    .toLowerCase();
}

export function computeSwarmMeshDimensions(workerCount: number): SwarmMeshDimensions {
  const isWide = workerCount > SWARM_MESH_WIDE_THRESHOLD;
  const width = SWARM_MESH_VIEWBOX_WIDTH;
  const height = isWide ? SWARM_MESH_VIEWBOX_HEIGHT_WIDE : SWARM_MESH_VIEWBOX_HEIGHT_COMPACT;
  const rx = isWide ? SWARM_MESH_RADIUS_X_WIDE : SWARM_MESH_RADIUS_X_COMPACT;
  const ry = isWide ? SWARM_MESH_RADIUS_Y_WIDE : SWARM_MESH_RADIUS_Y_COMPACT;
  return {
    width,
    height,
    queenX: width / 2,
    queenY: height / 2,
    rx,
    ry,
  };
}

export function classifySwarmRoleCluster(
  worker: Pick<SwarmHiveWorkerSummary, "rosterName" | "roleLabel" | "headline">,
  sub?: Pick<SubSession, "role" | "title" | "preview">,
): SwarmRoleCluster {
  const primary = `${worker.rosterName} ${sub?.role ?? ""} ${worker.roleLabel}`.trim();
  for (const rule of ROLE_CLUSTER_PATTERNS) {
    if (rule.re.test(primary)) return rule.cluster;
  }
  const secondary = `${sub?.title ?? ""} ${worker.headline} ${sub?.preview ?? ""}`.trim();
  for (const rule of ROLE_CLUSTER_PATTERNS) {
    if (rule.re.test(secondary)) return rule.cluster;
  }
  return "general";
}

export function estimateSvgLabelHalfWidth(label: string): number {
  let widthPx = 0;
  for (const ch of label) {
    widthPx += ch.charCodeAt(0) > 0x7f ? SWARM_MESH_LABEL_CJK_CHAR_PX : SWARM_MESH_LABEL_ASCII_CHAR_PX;
  }
  return Math.ceil(widthPx * 0.5 + SWARM_MESH_LABEL_PILL_PAD_X);
}

export interface SwarmLabelRect {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

/**
 * Computes the estimated SVG bounding box of a node's label taking `labelAnchor` into account.
 */
export function computeSwarmLabelRect(
  node: Pick<SwarmMeshNode, "labelX" | "labelY" | "labelAnchor" | "labelEstimatedHalfWidth">,
): SwarmLabelRect {
  const fullWidth = node.labelEstimatedHalfWidth * 2;
  let left: number;
  let right: number;
  if (node.labelAnchor === "start") {
    left = node.labelX;
    right = node.labelX + fullWidth;
  } else if (node.labelAnchor === "end") {
    left = node.labelX - fullWidth;
    right = node.labelX;
  } else {
    left = node.labelX - node.labelEstimatedHalfWidth;
    right = node.labelX + node.labelEstimatedHalfWidth;
  }
  return {
    left,
    right,
    top: node.labelY - SWARM_MESH_LABEL_TEXT_HEIGHT_PX + 2,
    bottom: node.labelY + 2,
  };
}

/**
 * Deterministic motion gating for zero background CPU burn.
 * Returns true ONLY when active bees are working (or live real message pulses are flying)
 * AND the window is visible, focused, and motion is allowed.
 */
export function shouldAnimateSwarmMesh(input: {
  workingCount: number;
  prefersReducedMotion: boolean;
  documentHidden: boolean;
  windowFocused: boolean;
  hasMessagePulses?: boolean;
}): boolean {
  if (input.workingCount <= 0 && !input.hasMessagePulses) return false;
  if (input.prefersReducedMotion) return false;
  if (input.documentHidden) return false;
  if (!input.windowFocused) return false;
  return true;
}

function computeQueenSpokeControlPoint(
  queenX: number,
  queenY: number,
  workerX: number,
  workerY: number,
  seed: number,
): { cx: number; cy: number } {
  const dx = workerX - queenX;
  const dy = workerY - queenY;
  const len = Math.hypot(dx, dy) || 1;
  const perpX = -dy / len;
  const perpY = dx / len;
  const sign = seed % 2 === 0 ? 1 : -1;
  const bow = len * SWARM_MESH_QUEEN_SPOKE_BOW * sign;
  return {
    cx: roundCoord((queenX + workerX) * 0.5 + perpX * bow),
    cy: roundCoord((queenY + workerY) * 0.5 + perpY * bow),
  };
}

/**
 * Computes a gentle organic quadratic Bezier spoke between the central Queen and a Worker node.
 * When `reverse` is true, returns the EXACT same curve oriented Worker -> Queen for directional packets.
 */
export function computeQueenSpokePath(
  queenX: number,
  queenY: number,
  workerX: number,
  workerY: number,
  seed: number,
  reverse = false,
): string {
  const { cx, cy } = computeQueenSpokeControlPoint(queenX, queenY, workerX, workerY, seed);
  if (reverse) {
    return `M ${roundCoord(workerX)} ${roundCoord(workerY)} Q ${cx} ${cy} ${roundCoord(queenX)} ${roundCoord(queenY)}`;
  }
  return `M ${roundCoord(queenX)} ${roundCoord(queenY)} Q ${cx} ${cy} ${roundCoord(workerX)} ${roundCoord(workerY)}`;
}

/**
 * Shortest distance from point P to segment AB.
 */
function pointToSegmentDistance(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq <= 0.0001) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  const projX = ax + t * dx;
  const projY = ay + t * dy;
  return Math.hypot(px - projX, py - projY);
}

function computePeerChordControlPoint(
  a: { x: number; y: number },
  b: { x: number; y: number },
  dims: Pick<SwarmMeshDimensions, "queenX" | "queenY" | "width" | "height">,
  opts: { isAdjacentRing: boolean; totalNodes: number; chordSlot: number },
): { ctrlX: number; ctrlY: number } {
  const { queenX, queenY, width, height } = dims;
  const midX = (a.x + b.x) * 0.5;
  const midY = (a.y + b.y) * 0.5;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const dist = Math.hypot(dx, dy) || 1;
  const perpX = -dy / dist;
  const perpY = dx / dist;

  let ctrlX: number;
  let ctrlY: number;

  if (opts.totalNodes === 2) {
    const sign = opts.chordSlot % 2 === 0 ? 1 : -1;
    ctrlX = midX + perpX * SWARM_MESH_PAIR_ARC_OFFSET * sign;
    ctrlY = midY + perpY * SWARM_MESH_PAIR_ARC_OFFSET * sign;
  } else if (opts.isAdjacentRing) {
    // Bow gently outward away from the Queen to echo an organic honeycomb ring
    const outX = midX - queenX;
    const outY = midY - queenY;
    const outLen = Math.hypot(outX, outY) || 1;
    const push = dist * SWARM_MESH_ADJACENT_OUTWARD_BOW;
    ctrlX = midX + (outX / outLen) * push;
    ctrlY = midY + (outY / outLen) * push;
  } else {
    const segDistToQueen = pointToSegmentDistance(queenX, queenY, a.x, a.y, b.x, b.y);
    if (segDistToQueen < SWARM_MESH_QUEEN_CLEARANCE_RADIUS) {
      // Opposite or near-diameter chord: gracefully route AROUND the central Queen
      const bendSign = opts.chordSlot % 2 === 0 ? 1 : -1;
      const neededClearance = SWARM_MESH_QUEEN_CLEARANCE_RADIUS * 1.45 + (opts.chordSlot % 3) * 10;
      ctrlX = midX + perpX * neededClearance * bendSign;
      ctrlY = midY + perpY * neededClearance * bendSign;
    } else {
      // Non-diameter cross-hive chord: gentle inward chord-diagram curve
      ctrlX = midX + (queenX - midX) * SWARM_MESH_CHORD_INWARD_PULL;
      ctrlY = midY + (queenY - midY) * SWARM_MESH_CHORD_INWARD_PULL;
      // Ensure curve midpoint still clears the Queen cleanly
      const curveMidX = 0.25 * a.x + 0.5 * ctrlX + 0.25 * b.x;
      const curveMidY = 0.25 * a.y + 0.5 * ctrlY + 0.25 * b.y;
      const curveDist = Math.hypot(curveMidX - queenX, curveMidY - queenY);
      if (curveDist < SWARM_MESH_QUEEN_CLEARANCE_RADIUS) {
        const pushOut = (SWARM_MESH_QUEEN_CLEARANCE_RADIUS - curveDist) * 1.8;
        const ox = curveMidX - queenX;
        const oy = curveMidY - queenY;
        const oLen = Math.hypot(ox, oy) || 1;
        ctrlX += (ox / oLen) * pushOut;
        ctrlY += (oy / oLen) * pushOut;
      }
    }
  }

  ctrlX = clamp(ctrlX, SWARM_MESH_VIEWBOX_CURVE_MARGIN, width - SWARM_MESH_VIEWBOX_CURVE_MARGIN);
  ctrlY = clamp(ctrlY, SWARM_MESH_VIEWBOX_CURVE_MARGIN, height - SWARM_MESH_VIEWBOX_CURVE_MARGIN);

  return { ctrlX: roundCoord(ctrlX), ctrlY: roundCoord(ctrlY) };
}

/**
 * Computes a graceful quadratic Bezier chord connecting two Worker bees (`from -> to`).
 * When `canonicalReverse` is true, control point is computed in canonical `(b, a)` order so
 * forward `A -> B` and reverse `B -> A` pulses ride strictly along the exact same curve.
 */
export function computePeerChordPath(
  a: { x: number; y: number },
  b: { x: number; y: number },
  dims: Pick<SwarmMeshDimensions, "queenX" | "queenY" | "width" | "height">,
  opts: { isAdjacentRing: boolean; totalNodes: number; chordSlot: number; canonicalReverse?: boolean },
): string {
  const { ctrlX, ctrlY } = opts.canonicalReverse
    ? computePeerChordControlPoint(b, a, dims, opts)
    : computePeerChordControlPoint(a, b, dims, opts);
  return `M ${roundCoord(a.x)} ${roundCoord(a.y)} Q ${ctrlX} ${ctrlY} ${roundCoord(b.x)} ${roundCoord(b.y)}`;
}

interface RawPeerCandidate {
  fromKey: string;
  toKey: string;
  reason: SwarmPeerEdgeReason;
  weight: number;
  bidirectional: boolean;
  explicitActive?: boolean;
}

function collectWorkerSearchTokens(
  worker: SwarmHiveWorkerSummary,
  sub?: SubSession,
  labelInfo?: SwarmMeshLabelInfo,
): string[] {
  const out = new Set<string>();
  const add = (raw?: string) => {
    if (!raw) return;
    const norm = normalizeToken(raw);
    if (norm.length < SWARM_MESH_MIN_EXPLICIT_TOKEN_LEN) return;
    if (GENERIC_ROSTER_TOKENS.has(norm)) return;
    out.add(norm);
  };
  add(worker.rosterName);
  add(sub?.role);
  if (labelInfo && !labelInfo.isGenericFallback) {
    add(labelInfo.displayName);
  }
  return [...out];
}

function textMentionsToken(haystackLower: string, token: string): boolean {
  if (!haystackLower || !token) return false;
  if (haystackLower.includes(`@${token}`)) return true;
  if (/^[a-z0-9_-]+$/.test(token)) {
    const re = new RegExp(`(?:^|[^a-z0-9_-])${escapeRegExp(token)}(?:$|[^a-z0-9_-])`, "i");
    return re.test(haystackLower);
  }
  return haystackLower.includes(token);
}

/**
 * Extracts truthful Bee <-> Bee peer collaboration candidates across 4 layers:
 * 1. Explicit `@peer` mentions, worker-name references, and external peer/board signals.
 * 2. Direct worker-to-worker spawn linkage (`sub.parent === other.key`).
 * 3. Cross-role collaboration affinities (`author <-> verifier`, `architect <-> author`, `monitor <-> verifier`, etc.).
 * 4. Same-cluster active collaboration & bounded organic hive mesh chords so the hive is always a true mesh.
 */
export function extractSwarmPeerCandidates(
  nodes: readonly Pick<SwarmMeshNode, "worker" | "sub" | "index" | "cluster" | "displayName">[],
  resolvedNames?: ReadonlyMap<string, SwarmMeshLabelInfo>,
  peerSignals?: readonly SwarmPeerSignal[],
): RawPeerCandidate[] {
  const n = nodes.length;
  if (n < 2) return [];

  const byKey = new Map(nodes.map((node) => [node.worker.key, node]));
  const tokensByKey = new Map<string, string[]>();
  const keyByToken = new Map<string, string>();
  for (const node of nodes) {
    const tokens = collectWorkerSearchTokens(node.worker, node.sub, resolvedNames?.get(node.worker.key));
    tokensByKey.set(node.worker.key, tokens);
    for (const token of tokens) {
      if (!keyByToken.has(token)) keyByToken.set(token, node.worker.key);
    }
  }

  const bestByPair = new Map<string, RawPeerCandidate>();
  const register = (cand: RawPeerCandidate) => {
    if (cand.fromKey === cand.toKey) return;
    if (!byKey.has(cand.fromKey) || !byKey.has(cand.toKey)) return;
    const pairKey = canonicalWorkerPairKey(cand.fromKey, cand.toKey);
    const existing = bestByPair.get(pairKey);
    if (!existing) {
      bestByPair.set(pairKey, cand);
      return;
    }
    const mergedBidirectional =
      existing.bidirectional || cand.bidirectional || existing.fromKey !== cand.fromKey;
    if (cand.weight > existing.weight) {
      bestByPair.set(pairKey, {
        ...cand,
        bidirectional: mergedBidirectional,
        explicitActive: existing.explicitActive || cand.explicitActive,
      });
    } else if (mergedBidirectional !== existing.bidirectional || (cand.explicitActive && !existing.explicitActive)) {
      bestByPair.set(pairKey, {
        ...existing,
        bidirectional: mergedBidirectional,
        explicitActive: existing.explicitActive || cand.explicitActive,
      });
    }
  };

  // Tier 1a: Explicit external peer/board signals (when provided)
  if (peerSignals && peerSignals.length > 0) {
    for (const sig of peerSignals) {
      const fromKey =
        (sig.fromKey && byKey.has(sig.fromKey) ? sig.fromKey : undefined) ??
        (sig.fromName ? keyByToken.get(normalizeToken(sig.fromName)) : undefined);
      const directToKey =
        (sig.toKey && byKey.has(sig.toKey) ? sig.toKey : undefined) ??
        (sig.toName ? keyByToken.get(normalizeToken(sig.toName)) : undefined);
      if (fromKey && directToKey && fromKey !== directToKey) {
        register({
          fromKey,
          toKey: directToKey,
          reason: "mention",
          weight: 100,
          bidirectional: false,
          explicitActive: sig.active,
        });
      }
      if (fromKey && sig.text) {
        const lower = sig.text.toLowerCase();
        for (const target of nodes) {
          if (target.worker.key === fromKey) continue;
          const targetTokens = tokensByKey.get(target.worker.key) ?? [];
          if (targetTokens.some((tok) => textMentionsToken(lower, tok))) {
            register({
              fromKey,
              toKey: target.worker.key,
              reason: "mention",
              weight: 99,
              bidirectional: false,
              explicitActive: sig.active,
            });
          }
        }
      }
    }
  }

  // Tier 1b: Explicit @mentions / peer references inside each worker's preview, title, or headline
  for (const src of nodes) {
    const corpus = `${src.sub?.preview ?? ""} ${src.sub?.title ?? ""} ${src.worker.headline ?? ""}`.trim();
    const lower = corpus.toLowerCase();
    const hasHandoffCue = HANDOFF_SIGNAL_RE.test(corpus);
    if (lower) {
      for (const dst of nodes) {
        if (dst.worker.key === src.worker.key) continue;
        const dstTokens = tokensByKey.get(dst.worker.key) ?? [];
        if (dstTokens.some((tok) => textMentionsToken(lower, tok))) {
          register({
            fromKey: src.worker.key,
            toKey: dst.worker.key,
            reason: "mention",
            weight: hasHandoffCue ? 98 : 95,
            bidirectional: false,
          });
        }
      }
    }
    // Direct worker-to-worker spawn edge
    if (src.sub?.parent && byKey.has(src.sub.parent)) {
      register({
        fromKey: src.sub.parent,
        toKey: src.worker.key,
        reason: "spawn",
        weight: 97,
        bidirectional: false,
      });
    }
  }

  // Tier 2: Cross-role collaboration pairs & same-cluster active peer sync
  for (let i = 0; i < n; i += 1) {
    const a = nodes[i]!;
    for (let j = i + 1; j < n; j += 1) {
      const b = nodes[j]!;
      const bothWorking = isLiveStatus(a.worker.status) && isLiveStatus(b.worker.status);
      const anyWorking = isLiveStatus(a.worker.status) || isLiveStatus(b.worker.status);
      const pairAffinity = ROLE_COLLAB_WEIGHTS[canonicalClusterPairKey(a.cluster, b.cluster)] ?? 0;

      if (pairAffinity > 0) {
        const liveBonus = bothWorking ? 12 : anyWorking ? 5 : -8;
        register({
          fromKey: a.worker.key,
          toKey: b.worker.key,
          reason: "role-collab",
          weight: pairAffinity + liveBonus,
          bidirectional: true,
        });
      } else if (a.cluster !== "general" && a.cluster === b.cluster && (bothWorking || anyWorking)) {
        // Same specialty peers collaborating in parallel (e.g. codex-dev-audit <-> codex-qa-audit or monitor <-> watchdog)
        register({
          fromKey: a.worker.key,
          toKey: b.worker.key,
          reason: "active-cluster",
          weight: bothWorking ? 64 : 46,
          bidirectional: true,
        });
      }
    }
  }

  // Tier 3: Structural outer hive ring & organic cross-hive mesh chords (guarantees a true web for n >= 2)
  if (n === 2) {
    register({
      fromKey: nodes[0]!.worker.key,
      toKey: nodes[1]!.worker.key,
      reason: "hive-chord",
      weight: 45,
      bidirectional: true,
    });
  } else {
    // Perimeter ring threads linking adjacent bees around the hive
    for (let i = 0; i < n; i += 1) {
      const a = nodes[i]!;
      const b = nodes[(i + 1) % n]!;
      const bothWorking = isLiveStatus(a.worker.status) && isLiveStatus(b.worker.status);
      register({
        fromKey: a.worker.key,
        toKey: b.worker.key,
        reason: "hive-ring",
        weight: bothWorking ? 42 : 24,
        bidirectional: true,
      });
    }

    // Cross-hive interior skip-2 chords for active/cooperating bees so even generic-named hives form a rich mesh
    if (n >= 4) {
      const stride = n >= 8 ? 3 : 2;
      for (let i = 0; i < n; i += 2) {
        const a = nodes[i]!;
        const b = nodes[(i + stride) % n]!;
        const bothWorking = isLiveStatus(a.worker.status) && isLiveStatus(b.worker.status);
        const anyWorking = isLiveStatus(a.worker.status) || isLiveStatus(b.worker.status);
        register({
          fromKey: a.worker.key,
          toKey: b.worker.key,
          reason: "hive-chord",
          weight: bothWorking ? 52 : anyWorking ? 36 : 20,
          bidirectional: true,
        });
      }
    }
  }

  return [...bestByPair.values()];
}

export interface BuildSwarmMeshInput {
  workers: readonly SwarmHiveWorkerSummary[];
  subByKey: ReadonlyMap<string, SubSession>;
  resolvedNames?: ReadonlyMap<string, SwarmMeshLabelInfo>;
  peerSignals?: readonly SwarmPeerSignal[];
  /** Real directional message transmissions parsed from Coordinator/Board/Subagent `ConvEvent[]`. */
  messageSignals?: readonly SwarmMessageSignal[];
  dimensions?: SwarmMeshDimensions;
}

/**
 * Builds the complete, geometry-verified Peer-to-Peer Swarm Hive Mesh Topology:
 * - Deterministic stable ring seat ordering (zero node/curve teleportation on status or updatedAt changes).
 * - Hash-anchored curve polarity and timing (zero CSS animation resets when siblings change).
 * - Zero label clipping across 1..14+ bees (clamped horizontal & vertical bounds).
 * - Real message-driven directional pulses (`A -> B`, zero fake idle or role-collab sparks).
 */
export function buildSwarmMeshTopology(input: BuildSwarmMeshInput): SwarmMeshTopology {
  const { workers, subByKey, resolvedNames, peerSignals, messageSignals, dimensions } = input;
  const seatedWorkers = [...workers].sort((a, b) => compareStableWorkerSeat(a, b, subByKey));
  const n = seatedWorkers.length;
  const dims = dimensions ?? computeSwarmMeshDimensions(n);

  const nodes: SwarmMeshNode[] = seatedWorkers.map((worker, index) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * index) / Math.max(1, n);
    const x = dims.queenX + Math.cos(angle) * dims.rx;
    const y = dims.queenY + Math.sin(angle) * dims.ry;
    const sub = subByKey.get(worker.key);
    const labelInfo = resolvedNames?.get(worker.key);
    const displayName = labelInfo?.displayName || worker.rosterName;
    const graphLabel = labelInfo?.graphLabel || displayName;
    const labelEstimatedHalfWidth = estimateSvgLabelHalfWidth(graphLabel);
    const keyHash = stableSwarmHash(worker.key);

    const cosA = Math.cos(angle);
    const sinA = Math.sin(angle);
    const estWidth = labelEstimatedHalfWidth * 2;

    let labelAnchor: "start" | "middle" | "end";
    let labelPlacement: "above" | "below" | "left" | "right";
    let rawLabelX: number;
    let rawLabelY: number;

    if (n <= 4 || sinA <= -SWARM_MESH_LABEL_TOP_BOTTOM_SIN_THRESHOLD) {
      if (sinA <= 0) {
        labelAnchor = "middle";
        labelPlacement = "above";
        rawLabelX = x;
        rawLabelY = y - SWARM_MESH_LABEL_OFFSET_ABOVE;
      } else {
        labelAnchor = "middle";
        labelPlacement = "below";
        rawLabelX = x;
        rawLabelY = y + SWARM_MESH_LABEL_OFFSET_BELOW;
      }
    } else if (sinA >= SWARM_MESH_LABEL_TOP_BOTTOM_SIN_THRESHOLD) {
      labelAnchor = "middle";
      labelPlacement = "below";
      rawLabelX = x;
      rawLabelY = y + SWARM_MESH_LABEL_OFFSET_BELOW;
    } else if (cosA >= 0) {
      // Right hemisphere: radiate label cleanly outward to the right of the bee ring
      labelAnchor = "start";
      labelPlacement = "right";
      rawLabelX = x + SWARM_MESH_LABEL_SIDE_OFFSET_X;
      rawLabelY =
        sinA <= -SWARM_MESH_LABEL_DIAGONAL_SIN_THRESHOLD
          ? y + SWARM_MESH_LABEL_DIAGONAL_Y_SHIFT_UP
          : sinA >= SWARM_MESH_LABEL_DIAGONAL_SIN_THRESHOLD
            ? y + SWARM_MESH_LABEL_DIAGONAL_Y_SHIFT_DOWN
            : y + SWARM_MESH_LABEL_SIDE_BASELINE_Y;
    } else {
      // Left hemisphere: radiate label cleanly outward to the left of the bee ring
      labelAnchor = "end";
      labelPlacement = "left";
      rawLabelX = x - SWARM_MESH_LABEL_SIDE_OFFSET_X;
      rawLabelY =
        sinA <= -SWARM_MESH_LABEL_DIAGONAL_SIN_THRESHOLD
          ? y + SWARM_MESH_LABEL_DIAGONAL_Y_SHIFT_UP
          : sinA >= SWARM_MESH_LABEL_DIAGONAL_SIN_THRESHOLD
            ? y + SWARM_MESH_LABEL_DIAGONAL_Y_SHIFT_DOWN
            : y + SWARM_MESH_LABEL_SIDE_BASELINE_Y;
    }

    const labelY = clamp(rawLabelY, SWARM_MESH_LABEL_MIN_Y, dims.height - SWARM_MESH_LABEL_BOTTOM_MARGIN_Y);
    const labelX =
      labelAnchor === "start"
        ? clamp(rawLabelX, SWARM_MESH_LABEL_EDGE_MARGIN_X, Math.max(SWARM_MESH_LABEL_EDGE_MARGIN_X, dims.width - SWARM_MESH_LABEL_EDGE_MARGIN_X - estWidth))
        : labelAnchor === "end"
          ? clamp(rawLabelX, Math.min(dims.width - SWARM_MESH_LABEL_EDGE_MARGIN_X, SWARM_MESH_LABEL_EDGE_MARGIN_X + estWidth), dims.width - SWARM_MESH_LABEL_EDGE_MARGIN_X)
          : clamp(
              rawLabelX,
              SWARM_MESH_LABEL_EDGE_MARGIN_X + labelEstimatedHalfWidth,
              dims.width - SWARM_MESH_LABEL_EDGE_MARGIN_X - labelEstimatedHalfWidth,
            );

    return {
      worker,
      sub,
      index,
      x: roundCoord(x),
      y: roundCoord(y),
      angle,
      labelX: roundCoord(labelX),
      labelY: roundCoord(labelY),
      labelAnchor,
      labelPlacement,
      labelEstimatedHalfWidth,
      cluster: classifySwarmRoleCluster(worker, sub),
      displayName,
      graphLabel,
      bobDurationSec: roundCoord(
        SWARM_BEE_BOB_BASE_DUR_SEC + (keyHash % SWARM_BEE_BOB_DUR_VARIATION_MOD) * SWARM_BEE_BOB_DUR_STEP_SEC,
      ),
      bobDelaySec: roundCoord((keyHash % SWARM_BEE_BOB_PHASE_MOD) * SWARM_BEE_BOB_PHASE_STEP_SEC),
    };
  });

  const nodeByKey = new Map(nodes.map((node) => [node.worker.key, node]));
  const nodeByParentCall = new Map<string, SwarmMeshNode>();
  const nodesByToken = new Map<string, SwarmMeshNode[]>();
  const allTokensByNodeKey = new Map<string, string[]>();

  for (const node of nodes) {
    if (node.sub?.parentCall) {
      nodeByParentCall.set(node.sub.parentCall, node);
    }
    const tokens = collectWorkerSearchTokens(node.worker, node.sub, resolvedNames?.get(node.worker.key));
    allTokensByNodeKey.set(node.worker.key, tokens);
    for (const tok of tokens) {
      const list = nodesByToken.get(tok);
      if (list) list.push(node);
      else nodesByToken.set(tok, [node]);
    }
  }

  const isAdjacentOnRing = (aIdx: number, bIdx: number): boolean => {
    if (n <= 2) return false;
    const diff = Math.abs(aIdx - bIdx);
    return diff === 1 || diff === n - 1;
  };

  const resolveWorkerNodes = (rawHandle: string, parentCallId?: string): SwarmMeshNode[] => {
    if (parentCallId && nodeByParentCall.has(parentCallId)) {
      return [nodeByParentCall.get(parentCallId)!];
    }
    if (nodeByKey.has(rawHandle)) {
      return [nodeByKey.get(rawHandle)!];
    }
    const norm = normalizeToken(rawHandle);
    if (!norm) return [];
    const exact = nodesByToken.get(norm);
    if (exact && exact.length > 0) return exact;
    // Match numbered swarm group prefix (e.g. `@worker` -> `worker-1`, `worker-2`)
    const prefixHits: SwarmMeshNode[] = [];
    for (const node of nodes) {
      const toks = allTokensByNodeKey.get(node.worker.key) ?? [];
      if (toks.some((t) => t.startsWith(`${norm}-`))) {
        prefixHits.push(node);
      }
    }
    return prefixHits;
  };

  const computeDirectedPeerPath = (fromNode: SwarmMeshNode, toNode: SwarmMeshNode): string => {
    const pairKey = canonicalWorkerPairKey(fromNode.worker.key, toNode.worker.key);
    const pairSeed = stableSwarmHash(pairKey);
    const canonicalReverse = fromNode.worker.key > toNode.worker.key;
    return computePeerChordPath(fromNode, toNode, dims, {
      isAdjacentRing: isAdjacentOnRing(fromNode.index, toNode.index),
      totalNodes: n,
      chordSlot: pairSeed,
      canonicalReverse,
    });
  };

  // Resolve REAL directional message pulses (A -> B) — ZERO fake idle / role-collab traffic!
  const pulseById = new Map<string, SwarmMeshMessagePulse>();
  const queenPulseKeys = new Set<string>();
  const peerPulsePairs = new Set<string>();
  const extraRealPeerSignals: SwarmPeerSignal[] = [];

  const pushPulse = (
    id: string,
    fromKey: string,
    toKey: string,
    ts: number,
    kind: string,
    broadcastSlot: number,
    text?: string,
  ) => {
    if (fromKey === toKey || pulseById.has(id)) return;
    const hash = stableSwarmHash(id);
    const durationSec = roundCoord(
      SWARM_PULSE_BASE_DUR_SEC + (hash % SWARM_PULSE_DUR_VARIATION_MOD) * SWARM_PULSE_DUR_STEP_SEC,
    );
    const delaySec = roundCoord(Math.max(0, broadcastSlot) * SWARM_PULSE_BROADCAST_STAGGER_SEC);

    if (fromKey === SWARM_QUEEN_KEY) {
      const dst = nodeByKey.get(toKey);
      if (!dst) return;
      const spokeSeed = stableSwarmHash(dst.worker.key);
      pulseById.set(id, {
        id,
        fromKey: SWARM_QUEEN_KEY,
        toKey: dst.worker.key,
        direction: "queen-to-bee",
        pathD: computeQueenSpokePath(dims.queenX, dims.queenY, dst.x, dst.y, spokeSeed, false),
        fromX: dims.queenX,
        fromY: dims.queenY,
        toX: dst.x,
        toY: dst.y,
        ts,
        kind,
        durationSec,
        delaySec,
        text,
      });
      queenPulseKeys.add(dst.worker.key);
      return;
    }

    if (toKey === SWARM_QUEEN_KEY) {
      const src = nodeByKey.get(fromKey);
      if (!src) return;
      const spokeSeed = stableSwarmHash(src.worker.key);
      pulseById.set(id, {
        id,
        fromKey: src.worker.key,
        toKey: SWARM_QUEEN_KEY,
        direction: "bee-to-queen",
        pathD: computeQueenSpokePath(dims.queenX, dims.queenY, src.x, src.y, spokeSeed, true),
        fromX: src.x,
        fromY: src.y,
        toX: dims.queenX,
        toY: dims.queenY,
        ts,
        kind,
        durationSec,
        delaySec,
        text,
      });
      queenPulseKeys.add(src.worker.key);
      return;
    }

    const src = nodeByKey.get(fromKey);
    const dst = nodeByKey.get(toKey);
    if (!src || !dst) return;
    const pairKey = canonicalWorkerPairKey(src.worker.key, dst.worker.key);
    pulseById.set(id, {
      id,
      fromKey: src.worker.key,
      toKey: dst.worker.key,
      direction: "bee-to-bee",
      pathD: computeDirectedPeerPath(src, dst),
      fromX: src.x,
      fromY: src.y,
      toX: dst.x,
      toY: dst.y,
      ts,
      kind,
      durationSec,
      delaySec,
      text,
    });
    peerPulsePairs.add(pairKey);
    extraRealPeerSignals.push({
      fromKey: src.worker.key,
      toKey: dst.worker.key,
      text,
      active: true,
    });
  };

  // Source 1: Real Coordinator / Board / Subagent ConvEvent message transmissions
  if (messageSignals && messageSignals.length > 0) {
    const workingNodes = nodes.filter((nd) => isLiveStatus(nd.worker.status));
    const broadcastPool = (workingNodes.length > 0 ? workingNodes : nodes).slice(0, SWARM_MESH_MAX_BROADCAST_TARGETS);

    for (const sig of messageSignals) {
      const fromIsQueen = sig.from === SWARM_QUEEN_KEY;
      const fromNodes = fromIsQueen ? [] : resolveWorkerNodes(sig.from);
      const senderKey = fromIsQueen ? SWARM_QUEEN_KEY : fromNodes[0]?.worker.key;
      if (!senderKey) continue;

      if (sig.to === SWARM_BROADCAST_TARGET) {
        let slot = sig.broadcastSlot;
        for (const targetNode of broadcastPool) {
          if (targetNode.worker.key === senderKey) continue;
          pushPulse(
            `${sig.id}#${targetNode.worker.key}`,
            senderKey,
            targetNode.worker.key,
            sig.ts,
            sig.kind,
            slot,
            sig.text,
          );
          slot += 1;
        }
        continue;
      }

      if (sig.to === SWARM_QUEEN_KEY) {
        pushPulse(sig.id, senderKey, SWARM_QUEEN_KEY, sig.ts, sig.kind, sig.broadcastSlot, sig.text);
        continue;
      }

      const toNodes = resolveWorkerNodes(sig.to, sig.parentCallId);
      toNodes.forEach((targetNode, i) => {
        if (targetNode.worker.key === senderKey) return;
        const pid = toNodes.length > 1 ? `${sig.id}#${targetNode.worker.key}` : sig.id;
        pushPulse(pid, senderKey, targetNode.worker.key, sig.ts, sig.kind, sig.broadcastSlot + i, sig.text);
      });
    }
  }

  // Source 2: Explicit active peerSignals passed by callers
  if (peerSignals && peerSignals.length > 0) {
    for (const sig of peerSignals) {
      if (!sig.active) continue;
      const fromNodes = sig.fromKey
        ? nodeByKey.has(sig.fromKey)
          ? [nodeByKey.get(sig.fromKey)!]
          : []
        : sig.fromName
          ? resolveWorkerNodes(sig.fromName)
          : [];
      const toNodes = sig.toKey
        ? nodeByKey.has(sig.toKey)
          ? [nodeByKey.get(sig.toKey)!]
          : []
        : sig.toName
          ? resolveWorkerNodes(sig.toName)
          : [];
      const src = fromNodes[0];
      const dst = toNodes[0];
      if (!src || !dst || src.worker.key === dst.worker.key) continue;
      const pid = `peer-sig:${src.worker.key}->${dst.worker.key}:${stableSwarmHash(sig.text ?? "")}`;
      pushPulse(pid, src.worker.key, dst.worker.key, 0, "peer_signal", 0, sig.text);
    }
  }

  const allPulses = [...pulseById.values()];
  const messagePulses =
    allPulses.length > SWARM_MESH_MAX_VISIBLE_PULSES
      ? allPulses.slice(-SWARM_MESH_MAX_VISIBLE_PULSES)
      : allPulses;

  // Keep spark flags strictly aligned to rendered real message pulses
  const activeQueenPulseKeys = new Set<string>();
  const activePeerPulsePairs = new Set<string>();
  for (const p of messagePulses) {
    if (p.direction === "queen-to-bee") activeQueenPulseKeys.add(p.toKey);
    else if (p.direction === "bee-to-queen") activeQueenPulseKeys.add(p.fromKey);
    else activePeerPulsePairs.add(canonicalWorkerPairKey(p.fromKey, p.toKey));
  }

  // Queen <-> Worker curved orchestration spokes (curve bow strictly hash-anchored, never index-dependent)
  const queenEdges: SwarmMeshQueenEdge[] = nodes.map((node) => {
    const isWorking = isLiveStatus(node.worker.status);
    const spokeSeed = stableSwarmHash(node.worker.key);
    const hasRealPulse = activeQueenPulseKeys.has(node.worker.key);
    return {
      id: `queen-${node.worker.key}`,
      workerKey: node.worker.key,
      activity: isWorking || hasRealPulse ? "queen-active" : "idle",
      pathD: computeQueenSpokePath(dims.queenX, dims.queenY, node.x, node.y, spokeSeed, false),
      hasSpark: hasRealPulse,
      sparkDurationSec: roundCoord(
        SWARM_PULSE_BASE_DUR_SEC + (spokeSeed % SWARM_PULSE_DUR_VARIATION_MOD) * SWARM_PULSE_DUR_STEP_SEC,
      ),
      sparkDelaySec: 0,
    };
  });

  // Bee <-> Bee peer chords with clean ring vs. interior cross-chord anti-spaghetti budgeting
  const mergedPeerSignals =
    extraRealPeerSignals.length > 0
      ? [...(peerSignals ?? []), ...extraRealPeerSignals]
      : peerSignals;
  const candidates = extractSwarmPeerCandidates(nodes, resolvedNames, mergedPeerSignals);
  const interiorBudget =
    n > SWARM_MESH_WIDE_THRESHOLD ? SWARM_MESH_INTERIOR_CHORD_BUDGET_WIDE : SWARM_MESH_INTERIOR_CHORD_BUDGET_COMPACT;

  // Partition strictly by geometry: adjacent perimeter ring chords vs. cross-hive interior chords
  const interiorCandidates = candidates
    .filter((c) => {
      const a = nodeByKey.get(c.fromKey)!;
      const b = nodeByKey.get(c.toKey)!;
      return !isAdjacentOnRing(a.index, b.index);
    })
    .sort((a, b) => b.weight - a.weight || canonicalWorkerPairKey(a.fromKey, a.toKey).localeCompare(canonicalWorkerPairKey(b.fromKey, b.toKey)));

  const ringCandidates = candidates
    .filter((c) => {
      const a = nodeByKey.get(c.fromKey)!;
      const b = nodeByKey.get(c.toKey)!;
      return isAdjacentOnRing(a.index, b.index);
    })
    .sort((a, b) => b.weight - a.weight || canonicalWorkerPairKey(a.fromKey, a.toKey).localeCompare(canonicalWorkerPairKey(b.fromKey, b.toKey)));

  // Select top cross-hive interior chords (explicit mentions/spawns always included; role/mesh chords capped cleanly)
  const selectedInterior: RawPeerCandidate[] = [];
  const interiorDegree = new Map<string, number>();
  const maxInteriorDegree = n <= 5 ? 3 : 2;

  for (const cand of interiorCandidates) {
    const isExplicit = cand.reason === "mention" || cand.reason === "spawn";
    if (!isExplicit && selectedInterior.length >= interiorBudget) break;
    const degA = interiorDegree.get(cand.fromKey) ?? 0;
    const degB = interiorDegree.get(cand.toKey) ?? 0;
    if (!isExplicit && (degA >= maxInteriorDegree || degB >= maxInteriorDegree)) continue;
    selectedInterior.push(cand);
    interiorDegree.set(cand.fromKey, degA + 1);
    interiorDegree.set(cand.toKey, degB + 1);
  }

  // Combine interior cross-hive chords + perimeter ring chords (zero duplicates because partitions are disjoint)
  const selectedAll: RawPeerCandidate[] = [...selectedInterior, ...ringCandidates];

  const peerEdges: SwarmMeshPeerEdge[] = selectedAll.map((cand) => {
    const a = nodeByKey.get(cand.fromKey)!;
    const b = nodeByKey.get(cand.toKey)!;
    const pairKey = canonicalWorkerPairKey(cand.fromKey, cand.toKey);
    const pairSeed = stableSwarmHash(pairKey);
    const isRingEdge = isAdjacentOnRing(a.index, b.index);
    const bothWorking = isLiveStatus(a.worker.status) && isLiveStatus(b.worker.status);
    const anyWorking = isLiveStatus(a.worker.status) || isLiveStatus(b.worker.status);
    const bothEngaged = isEngagedStatus(a.worker.status) && isEngagedStatus(b.worker.status);
    const hasRealPulse = activePeerPulsePairs.has(pairKey);

    let activity: "active-peer" | "recent-peer" | "idle";
    if (
      hasRealPulse ||
      cand.explicitActive ||
      (anyWorking && (cand.reason === "mention" || cand.reason === "spawn"))
    ) {
      activity = "active-peer";
    } else if (
      (bothWorking && cand.reason !== "hive-ring") ||
      (bothEngaged && cand.reason === "role-collab") ||
      cand.reason === "mention" ||
      cand.reason === "spawn"
    ) {
      activity = "recent-peer";
    } else {
      activity = "idle";
    }

    const pathD = computeDirectedPeerPath(a, b);

    return {
      id: `peer-${pairKey}`,
      fromKey: cand.fromKey,
      toKey: cand.toKey,
      activity,
      reason: cand.reason,
      weight: cand.weight,
      bidirectional: cand.bidirectional,
      isRingEdge,
      pathD,
      hasSpark: hasRealPulse,
      sparkDurationSec: roundCoord(
        SWARM_PULSE_BASE_DUR_SEC + (pairSeed % SWARM_PULSE_DUR_VARIATION_MOD) * SWARM_PULSE_DUR_STEP_SEC,
      ),
      sparkDelaySec: 0,
      sparkReverse: false,
    };
  });

  // Sort peer edges for clean SVG z-order: idle background threads first, active-peer glowing arcs on top
  const activityOrder: Record<SwarmMeshPeerEdge["activity"], number> = {
    idle: 0,
    "recent-peer": 1,
    "active-peer": 2,
  };
  peerEdges.sort((a, b) => activityOrder[a.activity] - activityOrder[b.activity] || a.weight - b.weight || a.id.localeCompare(b.id));

  const connectedPeersByKey = new Map<string, Set<string>>();
  for (const node of nodes) {
    connectedPeersByKey.set(node.worker.key, new Set<string>());
  }
  for (const edge of peerEdges) {
    connectedPeersByKey.get(edge.fromKey)?.add(edge.toKey);
    connectedPeersByKey.get(edge.toKey)?.add(edge.fromKey);
  }

  const activePeerEdgeCount = peerEdges.filter((e) => e.activity === "active-peer").length;

  return {
    ...dims,
    nodes,
    queenEdges,
    peerEdges,
    messagePulses,
    connectedPeersByKey,
    activePeerEdgeCount,
    totalPeerEdgeCount: peerEdges.length,
  };
}
