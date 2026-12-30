/**
 * Pure domain helpers, labels, and named constants for Mobile Personal Assistant
 * Cloud Associative Mesh Memory Explorer (`/assistant-config/memories`).
 *
 * Kept strictly free of React Native runtime imports so every helper is directly
 * unit-testable in Node.
 */
import {
  ASSISTANT_MEMORY_LIMITS,
  classifyMemoryHitBucket,
  compareMemoryNodesBySort,
  computeMemoryMeshHitSummary,
  computeMemoryNodeHitRatePct,
  computeMemoryUtilizationRatePct,
  formatMemoryHitRateBadge,
  formatMemoryUsagePair,
  isMemoryNodeActive,
  matchesMemoryHitFilter,
  normalizeMemoryHitCount,
  type AssistantMemoryAuthority,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryHitSummary,
  type AssistantMemoryMeshStats,
  type AssistantMemoryNode,
  type AssistantMemorySortKey,
  type AssistantMemorySource,
  type AssistantMemorySourceKind,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryTier,
  type AssistantMemoryValidity,
} from "@herdr-pocket/protocol";

export {
  classifyMemoryHitBucket,
  compareMemoryNodesBySort,
  computeMemoryMeshHitSummary,
  computeMemoryNodeHitRatePct,
  computeMemoryUtilizationRatePct,
  formatMemoryHitRateBadge,
  formatMemoryUsagePair,
  isMemoryNodeActive,
  matchesMemoryHitFilter,
  normalizeMemoryHitCount,
};

/** Debounce interval before issuing live `POST /v1/assistant/memories/search` queries. */
export const MEMORY_SEARCH_DEBOUNCE_MS = 220;
/** Default page limit when loading the cloud memory mesh list on mobile. */
export const MEMORY_DEFAULT_FETCH_LIMIT = 120;
/** Default ranked hit cap for live mobile associative search. */
export const MEMORY_SEARCH_DEFAULT_LIMIT = 24;
/** Percentage scaling base for normalized [0, 1] scores. */
export const MEMORY_PERCENT_SCALE = 100;
/** Epistemic confidence threshold considered high-confidence evidence. */
export const MEMORY_CONFIDENCE_HIGH_THRESHOLD = 0.75;
/** Epistemic confidence threshold below which evidence is considered tentative. */
export const MEMORY_CONFIDENCE_LOW_THRESHOLD = 0.45;
/** Attention score threshold for `hot` tier (matches Rust/Relay Ebbinghaus tiers). */
export const MEMORY_TIER_HOT_THRESHOLD = 0.6;
/** Attention score threshold for `warm` tier. */
export const MEMORY_TIER_WARM_THRESHOLD = 0.25;
/** Attention score threshold for `cold` tier; below this is `dormant`. */
export const MEMORY_TIER_COLD_THRESHOLD = 0.05;

export type MemoryFilterKey =
  | "all"
  | "high_hit"
  | "needs_verification"
  | "never_recalled"
  | "unhit"
  | "hot"
  | "pinned"
  | "review";

export type MemorySortKey = AssistantMemorySortKey;

export const MEMORY_FILTER_CHIPS: readonly { key: MemoryFilterKey; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "high_hit", label: "高命中" },
  { key: "needs_verification", label: "待验证" },
  { key: "never_recalled", label: "尚未召回" },
  { key: "unhit", label: "未命中" },
  { key: "hot", label: "活跃" },
  { key: "pinned", label: "已钉选" },
  { key: "review", label: "待复核" },
] as const;

export const MEMORY_SORT_CHIPS: readonly { key: MemorySortKey; label: string }[] = [
  { key: "default", label: "综合" },
  { key: "hit_rate_desc", label: "命中率高" },
  { key: "useful_desc", label: "按采用" },
  { key: "recall_desc", label: "按召回" },
  { key: "updated_desc", label: "最近更新" },
] as const;

export const MEMORY_TEMPORAL_KINDS: readonly AssistantMemoryTemporalKind[] = [
  "stable_preference",
  "current_state",
  "recent_pattern",
  "commitment",
  "episodic",
  "understanding",
] as const;

export const MEMORY_TEMPORAL_KIND_LABELS: Readonly<Record<AssistantMemoryTemporalKind, string>> = {
  stable_preference: "长期偏好",
  current_state: "当前状态",
  recent_pattern: "近期规律",
  commitment: "承诺约定",
  episodic: "过往经历",
  understanding: "深度理解",
};

export const MEMORY_TIER_LABELS: Readonly<Record<AssistantMemoryTier, string>> = {
  hot: "活跃",
  warm: "温热",
  cold: "微凉",
  dormant: "沉睡",
};

export const MEMORY_VALIDITY_LABELS: Readonly<Record<AssistantMemoryValidity, string>> = {
  current: "有效",
  needs_review: "待复核",
  disputed: "有冲突",
  historical: "历史",
};

export const MEMORY_SOURCE_KIND_LABELS: Readonly<Record<AssistantMemorySourceKind, string>> = {
  chat: "对话",
  voice: "语音",
  agent_turn: "Agent",
  calendar_task: "日历任务",
  notice: "通知卡片",
  manual: "手动",
};

/** Returns the most recent structured source attached to a memory node, if any. */
export function primaryMemorySource(node: AssistantMemoryNode): AssistantMemorySource | null {
  return node.sources && node.sources.length > 0 ? node.sources[0]! : null;
}

/** Formats a compact provenance label for list rows and detail chips. */
export function formatMemorySourceLabel(src: AssistantMemorySource): string {
  const base = MEMORY_SOURCE_KIND_LABELS[src.kind] ?? src.kind;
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

/** Formats a brief source tag for the single quiet meta line on mobile memory rows. */
export function formatMemoryNodeSourceBrief(node: AssistantMemoryNode): string | null {
  const src = primaryMemorySource(node);
  if (src) return formatMemorySourceLabel(src);
  if (node.linkedTaskIds && node.linkedTaskIds.length > 0) return "关联任务";
  return null;
}

export const MEMORY_AUTHORITY_LABELS: Readonly<Record<AssistantMemoryAuthority, string>> = {
  owner: "主人明确",
  assistant: "助理记录",
  inferred: "规律推断",
};

export const MEMORY_EDGE_RELATIONS: readonly AssistantMemoryEdgeRelation[] = [
  "related",
  "support",
  "supplement",
  "contradict",
  "supersedes",
  "co_recalled",
] as const;

export const MEMORY_MANUAL_EDGE_RELATIONS: readonly AssistantMemoryEdgeRelation[] = [
  "related",
  "support",
  "supplement",
  "contradict",
  "supersedes",
] as const;

export const MEMORY_EDGE_RELATION_LABELS: Readonly<Record<AssistantMemoryEdgeRelation, string>> = {
  related: "关联",
  support: "印证",
  contradict: "冲突",
  supplement: "补充",
  co_recalled: "共现",
  supersedes: "演进替代",
};

export interface MemoryNeighborLink {
  edge: AssistantMemoryEdge;
  neighbor: AssistantMemoryNode;
  direction: "out" | "in";
  relationLabel: string;
}

/** Formats hop distance from Rust HippoRAG PPR search results. */
export function formatMemoryHopLabel(hop: 0 | 1 | 2): string {
  if (hop === 0) return "直连";
  if (hop === 1) return "1跳联想";
  return "2跳联想";
}

/** Clamps a normalized [0, 1] metric to an integer percentage 0..100. */
export function formatMemoryScorePercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.round(Math.max(0, Math.min(1, value)) * MEMORY_PERCENT_SCALE);
}

/** Formats the top Cloud DB stats banner line. */
export function formatMemoryStatsBanner(stats: AssistantMemoryMeshStats): string {
  const engineLabel = stats.engine === "rust-wasm" ? "Rust 引擎" : "TS 回退";
  const ms = Number.isFinite(stats.lastQueryMs) ? stats.lastQueryMs : 0;
  const formattedMs = ms >= 10 ? ms.toFixed(1) : ms.toFixed(2);
  return `${stats.totalNodes} 条记忆 · ${stats.totalEdges} 条关联 · ${engineLabel} ${formattedMs} ms`;
}

/** Concise one-line subtitle for the `记忆网` row in Mobile Settings. */
export function formatMemorySettingsLine(stats: AssistantMemoryMeshStats | null, error: string | null): string {
  if (stats) {
    const reviewCount = (stats.byValidity.needs_review ?? 0) + (stats.byValidity.disputed ?? 0);
    const base = `${stats.totalNodes} 条云端记忆 · ${stats.totalEdges} 条关联`;
    return reviewCount > 0 ? `${base} · ${reviewCount} 条待复核` : base;
  }
  return error ?? "正在读取…";
}

/** Computes total `needs_review + disputed` count from stats or node list. */
export function countReviewMemories(stats: AssistantMemoryMeshStats | null, nodes: readonly AssistantMemoryNode[]): number {
  if (stats) {
    return (stats.byValidity.needs_review ?? 0) + (stats.byValidity.disputed ?? 0);
  }
  let count = 0;
  for (const n of nodes) {
    if (n.validity === "needs_review" || n.validity === "disputed") count += 1;
  }
  return count;
}

/** Resolves complete hit-rate summary from server stats with exact active-node client fallback. */
export function resolveMobileMemoryHitSummary(
  stats: AssistantMemoryMeshStats | null,
  nodes: readonly AssistantMemoryNode[],
): AssistantMemoryHitSummary {
  const computed = computeMemoryMeshHitSummary(nodes);
  if (
    !stats ||
    typeof stats.activeNodes !== "number" ||
    typeof stats.highHitNodes !== "number" ||
    typeof stats.needsVerificationNodes !== "number" ||
    typeof stats.neverRecalledNodes !== "number" ||
    typeof stats.unhitNodes !== "number"
  ) {
    return computed;
  }
  const totalNodes = stats.totalNodes ?? computed.totalNodes;
  const activeNodes = stats.activeNodes;
  const recalledNodes = stats.recalledNodes ?? computed.recalledNodes;
  const neverRecalledNodes = stats.neverRecalledNodes;
  const usefulNodes = stats.usefulNodes ?? computed.usefulNodes;
  const unhitNodes = stats.unhitNodes;
  const highHitNodes = stats.highHitNodes;
  const needsVerificationNodes = stats.needsVerificationNodes;
  const totalRecalls = stats.totalRecalls ?? stats.totalRecallHits ?? computed.totalRecalls;
  const totalUseful = stats.totalUseful ?? stats.totalUsefulHits ?? computed.totalUseful;
  const utilizationRatePct =
    stats.utilizationRatePct ?? computeMemoryUtilizationRatePct(totalUseful, totalRecalls);
  const recalledRatePct = stats.recalledRatePct ?? computed.recalledRatePct;
  const effectiveUtilizationPct = stats.effectiveUtilizationPct ?? computed.effectiveUtilizationPct;
  return {
    totalNodes,
    activeNodes,
    recalledNodes,
    neverRecalledNodes,
    usefulNodes,
    unhitNodes,
    highHitNodes,
    needsVerificationNodes,
    totalRecalls,
    totalUseful,
    utilizationRatePct,
    recalledRatePct,
    effectiveUtilizationPct,
  };
}

/** Filters and deterministically ranks memory nodes for mobile browsing. */
export function filterMemoryNodes(
  nodes: readonly AssistantMemoryNode[],
  filter: MemoryFilterKey,
  sort: MemorySortKey = "default",
): AssistantMemoryNode[] {
  const filtered = nodes.filter((node) => {
    if (
      filter === "high_hit" ||
      filter === "needs_verification" ||
      filter === "never_recalled" ||
      filter === "unhit"
    ) {
      return matchesMemoryHitFilter(node, filter);
    }
    if (filter === "hot") return node.tier === "hot";
    if (filter === "pinned") return node.pinned;
    if (filter === "review") return node.validity === "needs_review" || node.validity === "disputed";
    return true;
  });
  if (sort !== "default") {
    return filtered.slice().sort((a, b) => compareMemoryNodesBySort(a, b, sort));
  }
  return filtered.slice().sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const attnDiff = b.attention - a.attention;
    if (Math.abs(attnDiff) > 0.001) return attnDiff;
    return b.updatedAt - a.updatedAt || a.id.localeCompare(b.id);
  });
}

/** Resolves all connected neighbor memories for a node, ordered by edge weight & recency. */
export function resolveMemoryNeighbors(
  nodeId: string,
  nodes: readonly AssistantMemoryNode[],
  edges: readonly AssistantMemoryEdge[],
): MemoryNeighborLink[] {
  const byId = new Map<string, AssistantMemoryNode>();
  for (const n of nodes) byId.set(n.id, n);

  const out: MemoryNeighborLink[] = [];
  for (const edge of edges) {
    if (edge.sourceId !== nodeId && edge.targetId !== nodeId) continue;
    const direction: "out" | "in" = edge.sourceId === nodeId ? "out" : "in";
    const otherId = direction === "out" ? edge.targetId : edge.sourceId;
    if (otherId === nodeId) continue;
    const neighbor = byId.get(otherId);
    if (!neighbor) continue;
    out.push({
      edge,
      neighbor,
      direction,
      relationLabel: MEMORY_EDGE_RELATION_LABELS[edge.relation] ?? edge.relation,
    });
  }

  out.sort((a, b) => b.edge.weight - a.edge.weight || b.edge.updatedAt - a.edge.updatedAt || a.edge.id.localeCompare(b.edge.id));
  return out;
}

/** Counts direct associative edges attached to each memory node id. */
export function buildNeighborCountMap(edges: readonly AssistantMemoryEdge[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const edge of edges) {
    if (edge.sourceId === edge.targetId) continue;
    counts.set(edge.sourceId, (counts.get(edge.sourceId) ?? 0) + 1);
    counts.set(edge.targetId, (counts.get(edge.targetId) ?? 0) + 1);
  }
  return counts;
}

/** Parses comma/space/hash-separated tag input into protocol-bounded unique tags. */
export function parseTagInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const piece of raw.split(/[,，、;\s]+/)) {
    const clean = piece.replace(/^#+/, "").trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxTagChars);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= ASSISTANT_MEMORY_LIMITS.maxTagsPerNode) break;
  }
  return out;
}

/** Maps a tier enum cleanly from attention + pinned state (for demo/offline parity). */
export function classifyMemoryTier(attention: number, pinned: boolean): AssistantMemoryTier {
  if (pinned || attention >= MEMORY_TIER_HOT_THRESHOLD) return "hot";
  if (attention >= MEMORY_TIER_WARM_THRESHOLD) return "warm";
  if (attention >= MEMORY_TIER_COLD_THRESHOLD) return "cold";
  return "dormant";
}

/** Formats honest header title & assistant-ownership banner when `/assistant-config/memories` is opened from a Memo seat. */
export function formatMemoryLandingScopeBanner(params?: {
  fromMemo?: string;
  assistantId?: string;
  assistantName?: string;
}): { title: string; banner: string | null } {
  const aid = params?.assistantId?.trim() || "";
  const name = params?.assistantName?.trim() || "";
  if (params?.fromMemo !== "1" && !aid) return { title: "记忆网", banner: null };
  if (!aid || aid === "main") {
    return {
      title: "助理记忆",
      banner: `当前归属：主助理${name ? `「${name}」` : ""}云端记忆（未开启参考的私密备忘不会出现在此处）`,
    };
  }
  return {
    title: "助理记忆",
    banner: `当前查看：云端助理记忆（返回将回到「${name || aid}」的备忘录，专项私有备忘仅存于该助理备忘录内）`,
  };
}
