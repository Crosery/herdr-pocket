import {
  classifyMemoryHitBucket,
  compareMemoryNodesBySort,
  computeMemoryMeshHitSummary,
  computeMemoryNodeHitRatePct,
  computeMemoryUtilizationRatePct,
  formatMemoryHitRateBadge,
  formatMemoryUsagePair,
  normalizeMemoryHitCount,
  type AssistantMemoryAuthority,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeOrigin,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryHitBucket,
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
  normalizeMemoryHitCount,
};

export type MemoryBadgeTone = "pink" | "lav" | "mint" | "sky" | "blush" | "warn" | "neutral";
export type MemorySortKey = AssistantMemorySortKey;
export type MemoryHitBucket = AssistantMemoryHitBucket;
export type MemoryFilterKey =
  | "all"
  | "high_hit"
  | "needs_verification"
  | "never_recalled"
  | "unhit"
  | "hot"
  | "warm"
  | "dormant"
  | "pinned"
  | "needs_review"
  | "from_agent"
  | "from_task";

export const MEMORY_SORT_OPTIONS: ReadonlyArray<{ value: MemorySortKey; label: string }> = [
  { value: "default", label: "综合排序" },
  { value: "hit_rate_desc", label: "命中率高优先" },
  { value: "useful_desc", label: "采用次数高优先" },
  { value: "recall_desc", label: "召回次数高优先" },
  { value: "updated_desc", label: "最近更新" },
];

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

export type MemoryPortraitLensId = "persona" | "work" | "comms" | "tasks";

export interface MemoryPortraitLensMeta {
  id: MemoryPortraitLensId;
  label: string;
  description: string;
}

export const MEMORY_PORTRAIT_LENSES: readonly MemoryPortraitLensMeta[] = [
  { id: "persona", label: "性格与兴趣", description: "个人习惯、生活品味与关注方向" },
  { id: "work", label: "工作方式与规则", description: "项目约定、发版与编码纪律" },
  { id: "comms", label: "沟通与协作", description: "汇报偏好、回复节奏与沟通边界" },
  { id: "tasks", label: "在推任务与动态", description: "定时任务、进行中事项与阶段动态" },
];

export const MAX_VISIBLE_DIR_CATEGORIES = 6;
const MAX_PORTRAIT_TRAIT_CHIPS = 4;
const MAX_PORTRAIT_CHIP_CHARS = 14;
const MAX_DYNAMIC_APPLIES_TO_CHARS = 16;
const MIN_DYNAMIC_APPLIES_TO_COUNT = 2;

const TASK_CATEGORY_RE = /^(?:任务|日程|待办|动态|进度|排期|定时|提醒|计划|里程碑)$/i;
const COMMS_CATEGORY_RE = /^(?:沟通|表达|社交|回复|汇报|对外|群聊|人际|联系人|客户)$/i;
const WORK_CATEGORY_RE = /^(?:工作|规则|规范|发布|发版|项目|工程|代码|测试|架构|开发|安全|红线|部署|约定|协作|技术)$/i;
const PERSONA_CATEGORY_RE = /^(?:偏好|作息|日常|兴趣|生活|性格|饮食|习惯|爱好|娱乐|健康|旅行)$/i;

const COMMS_KEYWORD_RE =
  /沟通|回复风格|汇报|周报|飞书|群聊|私聊|互动卡片|禁扰|语气|称呼|对接|客户|同事|邮件|先给结论|摘要|同步进展/i;
const WORK_KEYWORD_RE =
  /规则|红线|规范|发布|发版|预发布|beta|测试|回归|门禁|代码|架构|仓库|分支|部署|上线|构建|打包|权限|安全|终端|接口|数据库|commit|git|release|\bci\b|\bpr\b/i;
const TASK_PROGRESS_KEYWORD_RE = /正在推进|目前在|待跟进|排期|里程碑|阶段进展|进行中|今日|本周/i;

const GENERIC_DIRECTORY_CATEGORIES = new Set([
  "",
  "记忆",
  "偏好",
  "作息",
  "日常",
  "项目",
  "约定",
  "协作",
  "工作",
  "规则",
  "沟通",
  "任务",
  "动态",
  "性格与兴趣",
  "工作方式与规则",
  "沟通与协作",
  "在推任务与动态",
]);

/**
 * Classifies a memory node into one of 4 human-readable personal portrait lenses,
 * separating enduring traits/rules/communication habits from transient tasks & progress updates.
 */
export function classifyMemoryPortraitLens(node: AssistantMemoryNode): MemoryPortraitLensId {
  const cat = (node.category ?? "").trim();
  const tagText = (node.tags ?? []).join(" ");
  const titleAndScope = `${node.summary ?? ""} ${node.appliesTo ?? ""}`;
  const combined = `${cat} ${tagText} ${titleAndScope} ${node.fact ?? ""}`;

  const hasTaskSource =
    Boolean(node.linkedTaskIds && node.linkedTaskIds.length > 0) ||
    Boolean(node.sources?.some((s) => s.kind === "calendar_task"));
  if (hasTaskSource || TASK_CATEGORY_RE.test(cat)) {
    return "tasks";
  }

  if (COMMS_CATEGORY_RE.test(cat)) {
    return "comms";
  }
  if (cat === "协作" && COMMS_KEYWORD_RE.test(combined)) {
    return "comms";
  }
  if (!PERSONA_CATEGORY_RE.test(cat) && COMMS_KEYWORD_RE.test(`${tagText} ${titleAndScope}`)) {
    return "comms";
  }

  if (WORK_CATEGORY_RE.test(cat)) {
    return "work";
  }
  if (node.temporalKind === "commitment" && WORK_KEYWORD_RE.test(combined)) {
    return "work";
  }
  if (!PERSONA_CATEGORY_RE.test(cat) && WORK_KEYWORD_RE.test(`${tagText} ${node.summary ?? ""}`)) {
    return "work";
  }

  if (
    !PERSONA_CATEGORY_RE.test(cat) &&
    (node.temporalKind === "episodic" ||
      (node.temporalKind === "current_state" && !node.pinned) ||
      TASK_PROGRESS_KEYWORD_RE.test(combined))
  ) {
    return "tasks";
  }

  return "persona";
}

/**
 * Strips raw Markdown formatting noise (`**bold**`, `__bold__`, `# heading`, inline backticks,
 * fenced code markers, links, list prefixes) so memory titles and excerpts read as clean human prose.
 */
export function stripMemoryMarkdownNoise(text: string): string {
  if (!text) return "";
  let out = text.replace(/\r\n?/g, "\n");
  // Unwrap fenced code blocks while keeping inner content
  out = out.replace(/```[^\n`]*\n([\s\S]*?)```/g, "$1");
  out = out.replace(/```/g, "");
  // Images & links -> readable label
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Headings, blockquotes, and list prefixes at line starts
  out = out.replace(/^[ \t]*#{1,6}[ \t]+/gm, "");
  out = out.replace(/^[ \t]*>[ \t]?/gm, "");
  out = out.replace(/^[ \t]*(?:[-*+]|\d+\.)[ \t]+/gm, "");
  // Inline code, bold, italic, strikethrough (preserving snake_case identifiers)
  out = out.replace(/`([^`\n]+)`/g, "$1");
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])__([^_\n]+)__(?![A-Za-z0-9_])/g, "$1");
  out = out.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
  out = out.replace(/(?<![A-Za-z0-9_])_([^_\n]+)_(?![A-Za-z0-9_])/g, "$1");
  out = out.replace(/~~([^~\n]+)~~/g, "$1");
  // Normalize whitespace into clean single-spaced prose
  out = out.replace(/[ \t]*\n+[ \t]*/g, " ").replace(/[ \t]{2,}/g, " ");
  return out.trim();
}

/** Plain human-readable source label for drawer memory cards. */
export function formatHumanMemorySourceLabel(node: AssistantMemoryNode): string {
  const src = primaryMemorySource(node);
  if (src?.kind === "agent_turn") {
    const detail = src.spaceName || src.agentTitle || src.harness;
    return detail ? `从 Agent 提炼 · ${detail}` : "从 Agent 提炼";
  }
  if (src?.kind === "calendar_task" || (node.linkedTaskIds && node.linkedTaskIds.length > 0)) {
    return "定时任务";
  }
  if (src?.kind === "manual" || (!src && node.authority === "owner")) {
    return "你亲自交代";
  }
  if (node.authority === "owner" && (src?.kind === "chat" || src?.kind === "voice")) {
    return "你亲自交代";
  }
  return "对话中记住";
}

function clipPortraitPhrase(raw: string, maxChars: number): string {
  const clean = stripMemoryMarkdownNoise(raw).replace(/[。！？；，、,.!?;:]+$/g, "").trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  return `${chars.slice(0, maxChars - 1).join("")}…`;
}

export interface AssistantPortraitSummary {
  headline: string;
  chips: string[];
  durableCount: number;
  activeLensCount: number;
}

/**
 * Synthesizes a concise, jargon-free 1-sentence portrait summary ("它眼中的你")
 * plus up to 4 trait chips from pinned/durable persona, work, and comms memories.
 */
export function buildAssistantPortraitSummary(nodes: readonly AssistantMemoryNode[]): AssistantPortraitSummary {
  if (nodes.length === 0) {
    return {
      headline: "还没有认识你的记录，聊几次或手动添加后，这里会渐渐拼出它眼中的你。",
      chips: [],
      durableCount: 0,
      activeLensCount: 0,
    };
  }

  const activeLenses = new Set<MemoryPortraitLensId>();
  const enduring: AssistantMemoryNode[] = [];
  for (const node of nodes) {
    const lens = classifyMemoryPortraitLens(node);
    activeLenses.add(lens);
    if (node.validity === "historical" || node.validity === "disputed") continue;
    if (lens === "persona" || lens === "work" || lens === "comms") {
      enduring.push(node);
    }
  }

  const ranked = [...enduring].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const ownerA = a.authority === "owner" ? 1 : 0;
    const ownerB = b.authority === "owner" ? 1 : 0;
    if (ownerA !== ownerB) return ownerB - ownerA;
    return compareMemoryNodesCanonically(a, b);
  });

  const chips: string[] = [];
  const seenChip = new Set<string>();
  for (const node of ranked) {
    const candidate = clipPortraitPhrase(node.summary || node.fact, MAX_PORTRAIT_CHIP_CHARS);
    if (!candidate) continue;
    const key = candidate.toLowerCase();
    if (seenChip.has(key)) continue;
    seenChip.add(key);
    chips.push(candidate);
    if (chips.length >= MAX_PORTRAIT_TRAIT_CHIPS) break;
  }

  let headline: string;
  if (chips.length >= 2) {
    headline = `记住你看重「${chips[0]}」和「${chips[1]}」等习惯，对话与协作时会顺着你的节奏来。`;
  } else if (chips.length === 1) {
    headline = `记住你「${chips[0]}」，会在日常对话和安排里自然配合你的习惯。`;
  } else {
    headline = `目前整理了 ${nodes.length} 条近期任务与动态，多聊几次后会逐步记住你的长期习惯。`;
  }

  return {
    headline,
    chips,
    durableCount: ranked.length,
    activeLensCount: activeLenses.size,
  };
}

export interface MemoryDirectoryCategory {
  id: string;
  kind: "lens" | "topic";
  lensId?: MemoryPortraitLensId;
  label: string;
  description: string;
  nodes: AssistantMemoryNode[];
  count: number;
  preview: string;
  pinnedCount: number;
  latestUpdatedAt: number;
  testId: string;
}

/**
 * Builds a scalable 2-level directory of memory categories:
 * 1) Non-empty core personal portrait dimensions (`persona`, `work`, `comms`, `tasks`), plus
 * 2) Dynamic topic/project/person clusters extracted from custom categories, workspace names,
 *    and repeated short `appliesTo` scopes when memories accumulate.
 */
export function buildMemoryDirectoryCategories(
  nodes: readonly AssistantMemoryNode[],
): MemoryDirectoryCategory[] {
  if (nodes.length === 0) return [];

  const lensBuckets = new Map<MemoryPortraitLensId, AssistantMemoryNode[]>();
  const topicBuckets = new Map<string, { label: string; nodes: AssistantMemoryNode[]; seenIds: Set<string> }>();
  const appliesToCounts = new Map<string, { label: string; nodes: AssistantMemoryNode[] }>();

  const addTopicNode = (rawLabel: string, node: AssistantMemoryNode) => {
    const label = rawLabel.trim();
    if (!label || GENERIC_DIRECTORY_CATEGORIES.has(label)) return;
    const key = label.toLowerCase();
    let bucket = topicBuckets.get(key);
    if (!bucket) {
      bucket = { label, nodes: [], seenIds: new Set<string>() };
      topicBuckets.set(key, bucket);
    }
    if (!bucket.seenIds.has(node.id)) {
      bucket.seenIds.add(node.id);
      bucket.nodes.push(node);
    }
  };

  for (const node of nodes) {
    const lens = classifyMemoryPortraitLens(node);
    const list = lensBuckets.get(lens) ?? [];
    list.push(node);
    lensBuckets.set(lens, list);

    const customCat = (node.category ?? "").trim();
    if (customCat && !GENERIC_DIRECTORY_CATEGORIES.has(customCat)) {
      addTopicNode(customCat, node);
    }

    for (const src of node.sources ?? []) {
      if (src.kind === "agent_turn" && src.spaceName?.trim()) {
        addTopicNode(src.spaceName.trim(), node);
      }
    }

    const scope = (node.appliesTo ?? "").trim();
    if (
      scope &&
      !GENERIC_DIRECTORY_CATEGORIES.has(scope) &&
      Array.from(scope).length <= MAX_DYNAMIC_APPLIES_TO_CHARS &&
      (!customCat || GENERIC_DIRECTORY_CATEGORIES.has(customCat))
    ) {
      const sk = scope.toLowerCase();
      const entry = appliesToCounts.get(sk) ?? { label: scope, nodes: [] };
      entry.nodes.push(node);
      appliesToCounts.set(sk, entry);
    }
  }

  for (const entry of appliesToCounts.values()) {
    if (entry.nodes.length >= MIN_DYNAMIC_APPLIES_TO_COUNT) {
      for (const node of entry.nodes) {
        addTopicNode(entry.label, node);
      }
    }
  }

  const out: MemoryDirectoryCategory[] = [];

  for (const meta of MEMORY_PORTRAIT_LENSES) {
    const bucket = lensBuckets.get(meta.id);
    if (!bucket || bucket.length === 0) continue;
    const sorted = [...bucket].sort(compareMemoryNodesCanonically);
    const top = sorted[0]!;
    const preview = stripMemoryMarkdownNoise(top.summary || top.fact);
    let pinnedCount = 0;
    let latestUpdatedAt = 0;
    for (const n of sorted) {
      if (n.pinned) pinnedCount += 1;
      if (n.updatedAt > latestUpdatedAt) latestUpdatedAt = n.updatedAt;
    }
    out.push({
      id: `lens:${meta.id}`,
      kind: "lens",
      lensId: meta.id,
      label: meta.label,
      description: meta.description,
      nodes: sorted,
      count: sorted.length,
      preview,
      pinnedCount,
      latestUpdatedAt,
      testId: `memory-lens-${meta.id}`,
    });
  }

  const dynamicEntries: MemoryDirectoryCategory[] = [];
  for (const [key, bucket] of topicBuckets.entries()) {
    const sorted = [...bucket.nodes].sort(compareMemoryNodesCanonically);
    const top = sorted[0]!;
    const preview = stripMemoryMarkdownNoise(top.summary || top.fact);
    let pinnedCount = 0;
    let latestUpdatedAt = 0;
    for (const n of sorted) {
      if (n.pinned) pinnedCount += 1;
      if (n.updatedAt > latestUpdatedAt) latestUpdatedAt = n.updatedAt;
    }
    dynamicEntries.push({
      id: `topic:${key}`,
      kind: "topic",
      label: bucket.label,
      description: "专题与项目归类",
      nodes: sorted,
      count: sorted.length,
      preview,
      pinnedCount,
      latestUpdatedAt,
      testId: "",
    });
  }

  dynamicEntries.sort(
    (a, b) =>
      b.pinnedCount - a.pinnedCount ||
      b.count - a.count ||
      b.latestUpdatedAt - a.latestUpdatedAt ||
      a.label.localeCompare(b.label, "zh-CN"),
  );

  dynamicEntries.forEach((entry, idx) => {
    entry.testId = `memory-lens-topic-${idx}`;
    out.push(entry);
  });

  return out;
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
    case "high_hit":
      return nodes.filter((n) => classifyMemoryHitBucket(n) === "high_hit");
    case "needs_verification":
      return nodes.filter((n) => classifyMemoryHitBucket(n) === "needs_verification");
    case "never_recalled":
      return nodes.filter((n) => classifyMemoryHitBucket(n) === "never_recalled");
    case "unhit":
      return nodes.filter((n) => normalizeMemoryHitCount(n.usefulCount) === 0);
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

export function sortMemoryNodes(
  nodes: readonly AssistantMemoryNode[],
  sort: MemorySortKey,
): AssistantMemoryNode[] {
  return [...nodes].sort((a, b) => compareMemoryNodesBySort(a, b, sort));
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
