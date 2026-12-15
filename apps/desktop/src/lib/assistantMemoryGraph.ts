import type {
  AssistantMemoryAuthority,
  AssistantMemoryEdge,
  AssistantMemoryEdgeOrigin,
  AssistantMemoryEdgeRelation,
  AssistantMemoryMeshStats,
  AssistantMemoryNode,
  AssistantMemorySource,
  AssistantMemorySourceKind,
  AssistantMemoryTemporalKind,
  AssistantMemoryTier,
  AssistantMemoryValidity,
} from "@herdr-pocket/protocol";

export type MemoryBadgeTone = "pink" | "lav" | "mint" | "sky" | "blush" | "warn" | "neutral";
export type MemoryFilterKey =
  | "all"
  | "hot"
  | "warm"
  | "dormant"
  | "pinned"
  | "needs_review"
  | "from_agent"
  | "from_task";

export const SOURCE_KIND_LABELS: Record<AssistantMemorySourceKind, string> = {
  chat: "对话",
  voice: "语音",
  agent_turn: "Agent",
  calendar_task: "日历任务",
  notice: "通知卡片",
  manual: "手动",
};

export function primaryMemorySource(node: AssistantMemoryNode): AssistantMemorySource | null {
  return node.sources && node.sources.length > 0 ? node.sources[0]! : null;
}

export function formatMemorySourceLabel(src: AssistantMemorySource): string {
  const base = SOURCE_KIND_LABELS[src.kind] ?? src.kind;
  if (src.kind === "agent_turn") {
    const detail = src.spaceName || src.agentTitle || src.harness;
    return detail ? `${base} · ${detail}` : base;
  }
  if (src.kind === "calendar_task") {
    const detail = src.taskTitle || src.taskId;
    return detail ? `${base} · ${detail}` : base;
  }
  return base;
}

export function formatMemoryNodeSourceBrief(node: AssistantMemoryNode): string | null {
  const src = primaryMemorySource(node);
  if (src) return formatMemorySourceLabel(src);
  if (node.linkedTaskIds && node.linkedTaskIds.length > 0) return "关联任务";
  return null;
}

export const MEMORY_FILTER_OPTIONS: ReadonlyArray<{ id: MemoryFilterKey; label: string }> = [
  { id: "all", label: "全部" },
  { id: "hot", label: "活跃" },
  { id: "warm", label: "温热" },
  { id: "dormant", label: "沉睡" },
  { id: "pinned", label: "已钉选" },
  { id: "needs_review", label: "待复核" },
];

export const TEMPORAL_KIND_LABELS: Record<AssistantMemoryTemporalKind, string> = {
  current_state: "当前状态",
  recent_pattern: "近期习惯",
  stable_preference: "长期偏好",
  episodic: "阶段经历",
  commitment: "约定承诺",
  understanding: "默契理解",
};

export const TEMPORAL_KIND_OPTIONS: ReadonlyArray<{ value: AssistantMemoryTemporalKind; label: string }> = [
  { value: "stable_preference", label: "长期偏好" },
  { value: "current_state", label: "当前状态" },
  { value: "commitment", label: "约定承诺" },
  { value: "recent_pattern", label: "近期习惯" },
  { value: "understanding", label: "默契理解" },
  { value: "episodic", label: "阶段经历" },
];

export const AUTHORITY_LABELS: Record<AssistantMemoryAuthority, string> = {
  owner: "主人明确",
  assistant: "助理记录",
  inferred: "推断",
};

export const AUTHORITY_TONES: Record<AssistantMemoryAuthority, MemoryBadgeTone> = {
  owner: "lav",
  assistant: "sky",
  inferred: "neutral",
};

export const VALIDITY_LABELS: Record<AssistantMemoryValidity, string> = {
  current: "有效",
  needs_review: "待复核",
  disputed: "有冲突",
  historical: "历史",
};

export const VALIDITY_TONES: Record<AssistantMemoryValidity, MemoryBadgeTone> = {
  current: "mint",
  needs_review: "warn",
  disputed: "blush",
  historical: "neutral",
};

export const VALIDITY_OPTIONS: ReadonlyArray<{ value: AssistantMemoryValidity; label: string }> = [
  { value: "current", label: "有效" },
  { value: "needs_review", label: "待复核" },
  { value: "disputed", label: "有冲突" },
  { value: "historical", label: "历史" },
];

export const TIER_LABELS: Record<AssistantMemoryTier, string> = {
  hot: "活跃",
  warm: "温热",
  cold: "较冷",
  dormant: "沉睡",
};

export const TIER_TONES: Record<AssistantMemoryTier, MemoryBadgeTone> = {
  hot: "lav",
  warm: "sky",
  cold: "neutral",
  dormant: "neutral",
};

export const EDGE_RELATION_LABELS: Record<AssistantMemoryEdgeRelation, string> = {
  related: "关联",
  support: "印证",
  contradict: "冲突",
  supplement: "补充",
  co_recalled: "共现",
  supersedes: "取代",
};

export const EDGE_RELATION_OPTIONS: ReadonlyArray<{ value: AssistantMemoryEdgeRelation; label: string }> = [
  { value: "related", label: "关联" },
  { value: "support", label: "印证" },
  { value: "supplement", label: "补充" },
  { value: "contradict", label: "冲突" },
  { value: "co_recalled", label: "共现" },
  { value: "supersedes", label: "取代" },
];

export const EDGE_ORIGIN_LABELS: Record<AssistantMemoryEdgeOrigin, string> = {
  owner: "手动建立",
  assistant: "助理关联",
  auto: "共现自动",
};

export const MEMORY_CATEGORY_PRESETS: ReadonlyArray<string> = [
  "偏好",
  "项目",
  "作息",
  "约定",
  "协作",
  "日常",
];

// Deterministic SVG layout constants (named to avoid scattered magic numbers).
export const LAYOUT_CANVAS_WIDTH = 680;
export const LAYOUT_CANVAS_HEIGHT = 248;
export const LAYOUT_PADDING_X = 56;
export const LAYOUT_PADDING_Y = 34;
export const LAYOUT_NODE_RADIUS_MIN = 7.5;
export const LAYOUT_NODE_RADIUS_MAX = 14.5;
export const LAYOUT_PINNED_HALO_OFFSET = 4.5;
export const LAYOUT_RELAX_ITERATIONS = 56;
export const LAYOUT_MIN_NODE_GAP_X = 112;
export const LAYOUT_MIN_NODE_GAP_Y = 48;
export const LAYOUT_REPULSION_STRENGTH = 2400;
export const LAYOUT_SPRING_REST_LENGTH = 148;
export const LAYOUT_SPRING_STRENGTH = 0.024;
export const LAYOUT_CENTER_GRAVITY_X = 0.006;
export const LAYOUT_CENTER_GRAVITY_Y = 0.014;
export const LAYOUT_MAX_STEP_DELTA = 18;
export const LAYOUT_CURVE_OFFSET_PX = 16;
export const LAYOUT_LABEL_MAX_CHARS = 10;

const GOLDEN_ANGLE_RAD = Math.PI * (3 - Math.sqrt(5));
const TIER_RING_RATIO: Record<AssistantMemoryTier, number> = {
  hot: 0.44,
  warm: 0.72,
  cold: 0.86,
  dormant: 0.94,
};

export interface MeshLayoutNode {
  id: string;
  node: AssistantMemoryNode;
  x: number;
  y: number;
  radius: number;
  shortLabel: string;
  degree: number;
}

export interface MeshLayoutEdge {
  id: string;
  edge: AssistantMemoryEdge;
  sourceId: string;
  targetId: string;
  path: string;
  midX: number;
  midY: number;
}

export interface MeshLayoutResult {
  width: number;
  height: number;
  nodes: MeshLayoutNode[];
  edges: MeshLayoutEdge[];
  nodeById: Map<string, MeshLayoutNode>;
}

export interface MeshLayoutOptions {
  width?: number;
  height?: number;
}

export interface MeshNeighborhood {
  directIds: Set<string>;
  secondHopIds: Set<string>;
  directEdgeIds: Set<string>;
  secondHopEdgeIds: Set<string>;
}

export function formatHopLabel(hop: number): string {
  if (hop <= 0) return "直连";
  if (hop === 1) return "1跳联想";
  return `${hop}跳联想`;
}

export function formatEngineLabel(stats: AssistantMemoryMeshStats | null | undefined): string {
  const isRust = stats?.engine === "rust-wasm";
  const prefix = isRust ? "Rust 引擎" : "TS 引擎";
  if (typeof stats?.lastQueryMs === "number" && Number.isFinite(stats.lastQueryMs)) {
    return `${prefix} · ${stats.lastQueryMs.toFixed(2)} ms`;
  }
  return prefix;
}

export function formatMemoryPercent(value: number): string {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0));
  return `${Math.round(clamped * 100)}%`;
}

export function formatMemoryTimestamp(ts: number | undefined, nowMs = Date.now()): string {
  if (!ts || !Number.isFinite(ts)) return "尚未记录";
  const deltaSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (deltaSec < 60) return "刚刚";
  const deltaMin = Math.floor(deltaSec / 60);
  if (deltaMin < 60) return `${deltaMin} 分钟前`;
  const deltaHours = Math.floor(deltaMin / 60);
  if (deltaHours < 24) return `${deltaHours} 小时前`;
  const deltaDays = Math.floor(deltaHours / 24);
  if (deltaDays < 30) return `${deltaDays} 天前`;
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${d.getFullYear()}-${mm}-${dd}`;
}

export function formatShortNodeLabel(node: AssistantMemoryNode): string {
  const raw = (node.summary || node.fact || node.category || node.id).trim();
  if (raw.length <= LAYOUT_LABEL_MAX_CHARS) return raw;
  return `${raw.slice(0, LAYOUT_LABEL_MAX_CHARS - 1)}…`;
}

export function filterMemoryNodes(
  nodes: readonly AssistantMemoryNode[],
  filter: MemoryFilterKey,
): AssistantMemoryNode[] {
  switch (filter) {
    case "hot":
      return nodes.filter((n) => n.tier === "hot");
    case "warm":
      return nodes.filter((n) => n.tier === "warm");
    case "dormant":
      return nodes.filter((n) => n.tier === "dormant" || n.tier === "cold");
    case "pinned":
      return nodes.filter((n) => n.pinned);
    case "needs_review":
      return nodes.filter((n) => n.validity === "needs_review" || n.validity === "disputed");
    case "from_agent":
      return nodes.filter((n) => Boolean(n.sources?.some((s) => s.kind === "agent_turn")));
    case "from_task":
      return nodes.filter(
        (n) => Boolean(n.linkedTaskIds?.length) || Boolean(n.sources?.some((s) => s.kind === "calendar_task")),
      );
    default:
      return [...nodes];
  }
}

export function compareMemoryNodesCanonically(a: AssistantMemoryNode, b: AssistantMemoryNode): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  const attDiff = b.attention - a.attention;
  if (Math.abs(attDiff) > 1e-6) return attDiff;
  const confDiff = b.confidence - a.confidence;
  if (Math.abs(confDiff) > 1e-6) return confDiff;
  return a.id.localeCompare(b.id);
}

function stableHashFraction(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return ((h >>> 0) % 10_000) / 10_000;
}

function clampCoord(val: number, minVal: number, maxVal: number): number {
  if (!Number.isFinite(val)) return (minVal + maxVal) / 2;
  return Math.max(minVal, Math.min(maxVal, val));
}

export function computeMemoryMeshLayout(
  nodes: readonly AssistantMemoryNode[],
  edges: readonly AssistantMemoryEdge[],
  opts: MeshLayoutOptions = {},
): MeshLayoutResult {
  const width = opts.width ?? LAYOUT_CANVAS_WIDTH;
  const height = opts.height ?? LAYOUT_CANVAS_HEIGHT;
  const cx = width / 2;
  const cy = height / 2;
  const rxMax = Math.max(40, width / 2 - LAYOUT_PADDING_X);
  const ryMax = Math.max(32, height / 2 - LAYOUT_PADDING_Y);

  const sortedNodes = [...nodes].sort(compareMemoryNodesCanonically);
  const idSet = new Set(sortedNodes.map((n) => n.id));
  const activeEdges = [...edges]
    .filter((e) => idSet.has(e.sourceId) && idSet.has(e.targetId) && e.sourceId !== e.targetId)
    .sort((a, b) => a.id.localeCompare(b.id));

  const degreeMap = new Map<string, number>();
  for (const e of activeEdges) {
    degreeMap.set(e.sourceId, (degreeMap.get(e.sourceId) ?? 0) + 1);
    degreeMap.set(e.targetId, (degreeMap.get(e.targetId) ?? 0) + 1);
  }

  interface MutablePos {
    id: string;
    node: AssistantMemoryNode;
    x: number;
    y: number;
    radius: number;
    degree: number;
  }

  const posList: MutablePos[] = sortedNodes.map((node, index) => {
    const att = Math.max(0, Math.min(1, Number.isFinite(node.attention) ? node.attention : 0.4));
    const radius =
      LAYOUT_NODE_RADIUS_MIN +
      att * (LAYOUT_NODE_RADIUS_MAX - LAYOUT_NODE_RADIUS_MIN) +
      (node.pinned ? 1.5 : 0);

    if (sortedNodes.length === 1) {
      return { id: node.id, node, x: cx, y: cy, radius, degree: degreeMap.get(node.id) ?? 0 };
    }

    const baseRatio = node.pinned ? 0.24 : TIER_RING_RATIO[node.tier] ?? 0.65;
    const jitter = (stableHashFraction(node.id) - 0.5) * 0.14;
    const ringRatio = Math.max(0.18, Math.min(0.95, baseRatio + jitter));
    const angle = index * GOLDEN_ANGLE_RAD + stableHashFraction(`${node.id}:ang`) * 0.35;

    return {
      id: node.id,
      node,
      x: clampCoord(cx + Math.cos(angle) * rxMax * ringRatio, LAYOUT_PADDING_X, width - LAYOUT_PADDING_X),
      y: clampCoord(cy + Math.sin(angle) * ryMax * ringRatio, LAYOUT_PADDING_Y, height - LAYOUT_PADDING_Y),
      radius,
      degree: degreeMap.get(node.id) ?? 0,
    };
  });

  const posIndexById = new Map<string, number>();
  posList.forEach((p, idx) => posIndexById.set(p.id, idx));

  const count = posList.length;
  if (count > 1) {
    const dx = new Float64Array(count);
    const dy = new Float64Array(count);

    for (let iter = 0; iter < LAYOUT_RELAX_ITERATIONS; iter++) {
      dx.fill(0);
      dy.fill(0);

      for (let i = 0; i < count; i++) {
        const a = posList[i]!;
        for (let j = i + 1; j < count; j++) {
          const b = posList[j]!;
          let vx = a.x - b.x;
          let vy = a.y - b.y;
          let distSq = vx * vx + vy * vy;
          if (distSq < 0.01) {
            const seedAngle = (i + 1) * GOLDEN_ANGLE_RAD;
            vx = Math.cos(seedAngle);
            vy = Math.sin(seedAngle);
            distSq = 1;
          }
          const dist = Math.sqrt(distSq);
          const repulse = LAYOUT_REPULSION_STRENGTH / Math.max(distSq, 180);
          let fx = (vx / dist) * repulse * 1.45;
          let fy = (vy / dist) * repulse * 0.85;
          // Anisotropic label-aware bounding-box separation so Chinese node labels stay crisp
          const minDx = LAYOUT_MIN_NODE_GAP_X + a.radius + b.radius;
          const minDy = LAYOUT_MIN_NODE_GAP_Y + a.radius + b.radius;
          const absDx = Math.abs(vx);
          const absDy = Math.abs(vy);
          if (absDx < minDx && absDy < minDy) {
            const pushX = (minDx - absDx) * 0.24 * (vx >= 0 ? 1 : -1);
            const pushY = (minDy - absDy) * 0.32 * (vy >= 0 ? 1 : -1);
            fx += pushX;
            fy += pushY;
          }
          dx[i] = dx[i]! + fx;
          dy[i] = dy[i]! + fy;
          dx[j] = dx[j]! - fx;
          dy[j] = dy[j]! - fy;
        }
      }

      for (const edge of activeEdges) {
        const iA = posIndexById.get(edge.sourceId);
        const iB = posIndexById.get(edge.targetId);
        if (iA === undefined || iB === undefined) continue;
        const a = posList[iA]!;
        const b = posList[iB]!;
        const vx = b.x - a.x;
        const vy = b.y - a.y;
        const dist = Math.max(1, Math.hypot(vx, vy));
        const desired =
          edge.relation === "contradict"
            ? LAYOUT_SPRING_REST_LENGTH * 1.25
            : LAYOUT_SPRING_REST_LENGTH;
        const pull = (dist - desired) * LAYOUT_SPRING_STRENGTH * (0.65 + edge.weight * 0.55);
        const fx = (vx / dist) * pull;
        const fy = (vy / dist) * pull;
        dx[iA] = dx[iA]! + fx;
        dy[iA] = dy[iA]! + fy;
        dx[iB] = dx[iB]! - fx;
        dy[iB] = dy[iB]! - fy;
      }

      const cooling = 1 - iter / (LAYOUT_RELAX_ITERATIONS + 10);
      for (let i = 0; i < count; i++) {
        const p = posList[i]!;
        const gravBoost = p.node.pinned ? 1.6 : 1;
        dx[i] = dx[i]! + (cx - p.x) * LAYOUT_CENTER_GRAVITY_X * gravBoost;
        dy[i] = dy[i]! + (cy - p.y) * LAYOUT_CENTER_GRAVITY_Y * gravBoost;

        const stepLen = Math.hypot(dx[i]!, dy[i]!);
        const limit = LAYOUT_MAX_STEP_DELTA * cooling;
        const scale = stepLen > limit && stepLen > 0 ? limit / stepLen : cooling;
        p.x = clampCoord(p.x + dx[i]! * scale, LAYOUT_PADDING_X, width - LAYOUT_PADDING_X);
        p.y = clampCoord(p.y + dy[i]! * scale, LAYOUT_PADDING_Y, height - LAYOUT_PADDING_Y);
      }
    }
  }

  const nodeById = new Map<string, MeshLayoutNode>();
  const layoutNodes: MeshLayoutNode[] = posList.map((p) => {
    const out: MeshLayoutNode = {
      id: p.id,
      node: p.node,
      x: Math.round(p.x * 10) / 10,
      y: Math.round(p.y * 10) / 10,
      radius: Math.round(p.radius * 10) / 10,
      shortLabel: formatShortNodeLabel(p.node),
      degree: p.degree,
    };
    nodeById.set(out.id, out);
    return out;
  });

  const pairSeen = new Map<string, number>();
  const layoutEdges: MeshLayoutEdge[] = [];
  for (const edge of activeEdges) {
    const from = nodeById.get(edge.sourceId);
    const to = nodeById.get(edge.targetId);
    if (!from || !to) continue;
    const pairKey =
      edge.sourceId < edge.targetId
        ? `${edge.sourceId}::${edge.targetId}`
        : `${edge.targetId}::${edge.sourceId}`;
    const pairIndex = pairSeen.get(pairKey) ?? 0;
    pairSeen.set(pairKey, pairIndex + 1);

    const mx = (from.x + to.x) / 2;
    const my = (from.y + to.y) / 2;
    const vx = to.x - from.x;
    const vy = to.y - from.y;
    const len = Math.max(1, Math.hypot(vx, vy));
    const nx = -vy / len;
    const ny = vx / len;
    const sign = (pairIndex % 2 === 0 ? 1 : -1) * (stableHashFraction(edge.id) >= 0.5 ? 1 : -1);
    const bend = LAYOUT_CURVE_OFFSET_PX * (0.55 + Math.min(2, pairIndex) * 0.55) * sign;
    const ctrlX = Math.round((mx + nx * bend) * 10) / 10;
    const ctrlY = Math.round((my + ny * bend) * 10) / 10;
    const midX = Math.round((0.25 * from.x + 0.5 * ctrlX + 0.25 * to.x) * 10) / 10;
    const midY = Math.round((0.25 * from.y + 0.5 * ctrlY + 0.25 * to.y) * 10) / 10;

    layoutEdges.push({
      id: edge.id,
      edge,
      sourceId: edge.sourceId,
      targetId: edge.targetId,
      path: `M ${from.x} ${from.y} Q ${ctrlX} ${ctrlY} ${to.x} ${to.y}`,
      midX,
      midY,
    });
  }

  return { width, height, nodes: layoutNodes, edges: layoutEdges, nodeById };
}

export function computeMeshNeighborhood(
  selectedId: string | null,
  edges: readonly AssistantMemoryEdge[],
): MeshNeighborhood {
  const directIds = new Set<string>();
  const secondHopIds = new Set<string>();
  const directEdgeIds = new Set<string>();
  const secondHopEdgeIds = new Set<string>();
  if (!selectedId) return { directIds, secondHopIds, directEdgeIds, secondHopEdgeIds };

  for (const e of edges) {
    if (e.sourceId === selectedId) {
      directIds.add(e.targetId);
      directEdgeIds.add(e.id);
    } else if (e.targetId === selectedId) {
      directIds.add(e.sourceId);
      directEdgeIds.add(e.id);
    }
  }

  for (const e of edges) {
    if (directEdgeIds.has(e.id)) continue;
    const sourceIsDirect = directIds.has(e.sourceId);
    const targetIsDirect = directIds.has(e.targetId);
    if (sourceIsDirect && e.targetId !== selectedId && !directIds.has(e.targetId)) {
      secondHopIds.add(e.targetId);
      secondHopEdgeIds.add(e.id);
    } else if (targetIsDirect && e.sourceId !== selectedId && !directIds.has(e.sourceId)) {
      secondHopIds.add(e.sourceId);
      secondHopEdgeIds.add(e.id);
    }
  }

  return { directIds, secondHopIds, directEdgeIds, secondHopEdgeIds };
}
