/**
 * Memory V2 Policy Engine:
 * Synthesizes production-proven mechanisms from modern AI agent memory research:
 * 1. Adaptive Write-Time Admission Control — rejects ephemeral operational/CI/status noise before storage.
 * 2. Mem0-style Write-Time Reconciliation (ADD / UPDATE / NOOP) — deduplicates paraphrases & supersedes stale facts in place.
 * 3. Letta / MemGPT Tiered Core Memory Blocks — structures durable memories into always-in-context semantic blocks vs on-demand archival memory.
 * 4. Reciprocal Rank Fusion (RRF) — blends lexical BM25 rank, HippoRAG PPR graph rank, recency, authority & real utility.
 * 5. Sleep-Time Reflection Signal Gate & Structured Op Parser — enables zero-latency asynchronous background memory distillation from real user chats.
 */
import type {
  AssistantMemoryAuthority,
  AssistantMemoryCreateInput,
  AssistantMemoryNode,
  AssistantMemorySearchHit,
  AssistantMemoryTemporalKind,
} from "@herdr-pocket/protocol";

export type CoreMemoryBlockId = "preferences" | "rules" | "projects";

export type MemoryAdmissionOrigin = "manual" | "chat" | "voice" | "agent_turn" | "calendar_task" | "reflection";

export interface MemoryAdmissionDecision {
  admit: boolean;
  score: number;
  reason: string;
}

export interface MemoryReconcileDecision {
  action: "ADD" | "UPDATE" | "NOOP";
  targetId?: string;
  similarity: number;
  reason: string;
}

export interface SleepTimeReflectionOp {
  op: "ADD" | "UPDATE" | "DELETE" | "NOOP";
  targetId?: string;
  fact?: string;
  summary?: string;
  category?: string;
  temporalKind?: AssistantMemoryTemporalKind;
  topicKey?: string;
  pinned?: boolean;
  reason?: string;
}

// ---------------------------------------------------------------------------
// Documented Named Constants (zero ad-hoc magic numbers)
// ---------------------------------------------------------------------------

/** Minimum meaningful non-whitespace characters for automated memory admission. */
const MIN_AUTOMATED_FACT_MEANINGFUL_CHARS = 6;
/** Standard Reciprocal Rank Fusion smoothing constant (Cormack et al., SIGIR 2009). */
const RRF_K = 60;
const RRF_WEIGHT_LEXICAL = 1.0;
const RRF_WEIGHT_GRAPH = 0.85;
const RRF_WEIGHT_RECENCY = 0.35;
/** Max utility rank bonus (read-time only; NEVER mutates epistemic confidence). */
const MAX_UTILITY_RANK_BONUS = 0.25;
const UTILITY_RANK_BONUS_STEP = 0.05;

/** Similarity thresholds for Mem0-style ADD / UPDATE / NOOP semantic reconciliation. */
export const RECONCILE_NOOP_JACCARD_MIN = 0.78;
export const RECONCILE_NOOP_CONTAINMENT_MIN = 0.86;
export const RECONCILE_UPDATE_JACCARD_MIN = 0.48;
export const RECONCILE_UPDATE_CONTAINMENT_MIN = 0.68;
export const RECONCILE_UPDATE_MIN_SHARED_TOKENS = 2;

/** Minimum admission score required for inferred automated captures. */
const ADMISSION_MIN_SCORE_INFERRED = 0.55;

const TYPE_ADMISSION_PRIOR: Record<AssistantMemoryTemporalKind, number> = {
  stable_preference: 0.95,
  commitment: 0.9,
  understanding: 0.84,
  recent_pattern: 0.72,
  episodic: 0.34,
  current_state: 0.28,
};

const CORE_PREFERENCE_CATEGORIES = new Set(["偏好", "习惯", "作息", "沟通", "称呼", "生活", "健康", "日常偏好"]);
const CORE_RULE_CATEGORIES = new Set(["规则", "约定", "发布", "安全", "红线", "规范", "工作流", "原则", "约束"]);
const CORE_PROJECT_CATEGORIES = new Set(["项目", "架构", "技术", "任务", "人脉", "工具", "设备", "环境", "团队"]);

const CJK_STOPWORDS = new Set([
  "的", "了", "在", "是", "我", "有", "和", "就", "人", "都", "一", "个", "上", "也",
  "很", "到", "说", "要", "去", "你", "会", "着", "看", "好", "自", "这", "那", "吗",
  "呢", "吧", "啊", "哦", "嘛", "呀", "啦", "呗", "哈", "嗯", "把", "被", "让", "给", "从",
  "对", "与", "及", "或", "而", "但", "且", "之", "为", "以", "其", "中", "里", "还", "再",
]);

const ASCII_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "are", "was", "were", "is", "in", "on",
  "at", "to", "of", "an", "it", "be", "as", "by", "or", "but", "if", "my", "your", "we",
  "they", "you", "has", "have", "had", "will", "can", "just", "now", "all",
]);

/** Pure greeting / filler utterances that never contain durable memory. */
const PURE_FILLER_RE = /^(?:你好|您好|嗨|哈喽|早|早安|晚安|好的|好滴|好哒|收到|谢谢|感谢|没事|不用|继续|嗯+|哦+|ok|okay|hi|hello|thanks|go\s+on|continue)[!！。.~～?？\s]*$/i;

/** Ephemeral operational/telemetry noise patterns that belong in notices/logs, NOT long-term memory. */
const EPHEMERAL_NOISE_PATTERNS: readonly RegExp[] = [
  /(?:CI|流水线|构建|编译|打包|单测|回归测试|测试)\s*(?:和|与|及)?\s*(?:发布|流水线|构建)?.*(?:通过|全绿|还在跑|已过|挂掉|失败|未显示|未看到|跑完)/i,
  /(?:完整输出|核验记录|测试输出|工具输出).*(?:未显示|未看到|暂不能|无法独立确认)/,
  /(?:最初交接内容|上下文).*(?:截断|无法确认全貌)/,
  /(?:还在跑|暂时不用管|正在发版|尚未推送|当时离线|尚未升级|进度正常|已重启|已提交修复|等待.*回执)/,
  /(?:报告|汇报).*(?:通过|完成|改好|重推|修复|合成|合并|交付)/,
  /\bv\d+\.\d+\.\d+(?:-[a-z0-9.]+)?\b.*(?:发布|发版|上线|升级|测试版)/i,
  /(?:额度|token|余额).*(?:耗尽|冷却|重置|剩余\s*\d+%)/i,
  /(?:合成|生成|交付).*(?:MP4|视频|截图|报告).*(?:通过|完成|复检)/i,
];

/** Signals indicating genuinely durable user preference, rule, commitment, or mental model. */
const DURABLE_SIGNAL_RE =
  /(?:喜欢|习惯|偏好|讨厌|忌讳|忌口|过敏|不要|严禁|禁止|必须|永远|铁律|红线|规范|规则|原则|约定|承诺|称呼|叫我|作息|每天|每周|定时|默认只|优先|以后(?:都|每次|一律)?|记住|别再|架构|唯一数据库|负责人|负责|飞书群|常用)/;

/** Signals that a real user chat utterance is worth an async Sleep-Time reflection pass. */
const REFLECTION_TRIGGER_RE =
  /(?:记住|以后(?:都|每次|一律)?|我(?:喜欢|习惯|偏好|讨厌|希望|想要|要求|平时|每天|每周|一般|通常|叫|负责|在用|用的是)|叫我|不要(?:再|给|把)|别(?:再|给我|把)|严禁|必须|默认|红线|铁律|原则|规范|规则|约定|改口|其实我|换成了|搬到|改成|晨报|晚报|作息|提醒我)/;

const CJK_RUN_RE = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const ASCII_TOKEN_RE = /[a-z0-9][a-z0-9_.:/-]{1,}/gi;
const DISTINCTIVE_NUM_RE = /(?:#\d+|v\d+(?:\.\d+)+|slot[-_]?\d+|第\s*\d+\s*[轮条步个]|task-[a-z0-9_-]+|(?<![a-z0-9_.-])\d+(?::\d+)*(?![a-z0-9_.-]))/gi;
const NEGATION_POLARITY_RE =
  /(?:不要|别再|别|禁止|严禁|不能|不可|不行|不用|不喜|不吃|不喝|不是|没有|从未|永不|绝不|不|没)|\b(?:not|never|don['’]?t|do\s+not|avoid|forbid|forbidden|prohibit|no\s+longer)\b/iu;

/** Detects whether a fact expresses a negative/prohibitive polarity so opposite rules never merge or suppress each other. */
export function detectNegationPolarity(text: string): boolean {
  return NEGATION_POLARITY_RE.test(text);
}

export function extractSemanticTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();

  for (const m of lower.matchAll(ASCII_TOKEN_RE)) {
    const tok = m[0];
    if (tok.length >= 2 && !ASCII_STOPWORDS.has(tok)) {
      tokens.add(tok);
    }
  }

  for (const m of text.matchAll(CJK_RUN_RE)) {
    const chars = [...m[0]].filter((c) => !CJK_STOPWORDS.has(c));
    if (chars.length === 1) {
      tokens.add(chars[0]!);
    } else {
      for (let i = 0; i < chars.length - 1; i += 1) {
        tokens.add(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  return tokens;
}

export function extractDistinctiveIdentifiers(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.toLowerCase().matchAll(DISTINCTIVE_NUM_RE)) {
    out.add(m[0].replace(/\s+/g, ""));
  }
  return out;
}

export function computeSemanticOverlap(a: string, b: string): {
  jaccard: number;
  containment: number;
  sharedCount: number;
  conflictingIdentifiers: boolean;
} {
  if (detectNegationPolarity(a) !== detectNegationPolarity(b)) {
    return { jaccard: 0, containment: 0, sharedCount: 0, conflictingIdentifiers: true };
  }
  const idsA = extractDistinctiveIdentifiers(a);
  const idsB = extractDistinctiveIdentifiers(b);
  if (idsA.size > 0 && idsB.size > 0) {
    let anySharedId = false;
    for (const id of idsA) {
      if (idsB.has(id)) {
        anySharedId = true;
        break;
      }
    }
    if (!anySharedId) {
      return { jaccard: 0, containment: 0, sharedCount: 0, conflictingIdentifiers: true };
    }
  }

  const tokA = extractSemanticTokens(a);
  const tokB = extractSemanticTokens(b);
  if (tokA.size === 0 || tokB.size === 0) {
    return { jaccard: 0, containment: 0, sharedCount: 0, conflictingIdentifiers: false };
  }
  let shared = 0;
  for (const t of tokA) {
    if (tokB.has(t)) shared += 1;
  }
  const union = tokA.size + tokB.size - shared;
  const minSize = Math.min(tokA.size, tokB.size);
  return {
    jaccard: union > 0 ? shared / union : 0,
    containment: minSize > 0 ? shared / minSize : 0,
    sharedCount: shared,
    conflictingIdentifiers: false,
  };
}

/**
 * Adaptive Write-Time Admission Control:
 * Blocks ephemeral status/CI/build noise from entering long-term memory while admitting
 * genuine user preferences, rules, commitments, mental models, and explicit task milestones.
 */
export function evaluateMemoryAdmission(
  input: Pick<AssistantMemoryCreateInput, "fact" | "category" | "temporalKind" | "authority" | "pinned" | "topicKey" | "linkedTaskIds">,
  opts: { origin: MemoryAdmissionOrigin; hasExplicitTopicKey?: boolean } = { origin: "manual" },
): MemoryAdmissionDecision {
  const fact = (input.fact ?? "").trim();
  if (!fact) return { admit: false, score: 0, reason: "empty_fact" };

  // Manual UI saves, owner-authority rules, and pinned memories are always respected.
  if (opts.origin === "manual" || input.authority === "owner" || input.pinned === true) {
    return { admit: true, score: 1, reason: "owner_or_pinned" };
  }

  if (PURE_FILLER_RE.test(fact)) {
    return { admit: false, score: 0.05, reason: "pure_filler" };
  }

  const meaningfulLen = fact.replace(/[\s\p{P}\p{S}]+/gu, "").length;
  if (meaningfulLen < MIN_AUTOMATED_FACT_MEANINGFUL_CHARS && opts.origin !== "chat" && opts.origin !== "voice") {
    return { admit: false, score: 0.1, reason: "too_short" };
  }

  // Direct chat/voice tool calls (`remember_about_user`) are deliberate user-facing actions.
  if (opts.origin === "chat" || opts.origin === "voice") {
    return { admit: true, score: 0.9, reason: "direct_chat_memory" };
  }

  const kind: AssistantMemoryTemporalKind = input.temporalKind ?? "current_state";
  let score = TYPE_ADMISSION_PRIOR[kind] ?? 0.35;
  const hasDurableSignal = DURABLE_SIGNAL_RE.test(fact);
  const matchesEphemeralNoise = EPHEMERAL_NOISE_PATTERNS.some((re) => re.test(fact));
  const hasExplicitTopic = opts.hasExplicitTopicKey ?? Boolean(input.topicKey && !input.topicKey.startsWith("agent:"));
  const hasTaskBinding = Boolean(input.linkedTaskIds && input.linkedTaskIds.length > 0);

  if (hasDurableSignal) score += 0.32;
  if (hasExplicitTopic && hasTaskBinding) score += 0.32;
  else if (hasExplicitTopic) score += 0.24;

  // Hard noise rejection for inferred operational chatter without durable user/project rule signal.
  if (matchesEphemeralNoise && !hasDurableSignal) {
    score -= 0.55;
  }

  // Agent-turn snapshots that are purely episodic/current_state without durable signal OR explicit topicKey are noise.
  if (
    opts.origin === "agent_turn" &&
    (kind === "episodic" || kind === "current_state") &&
    !hasDurableSignal &&
    !hasExplicitTopic
  ) {
    return { admit: false, score: Math.max(0, Math.min(1, score)), reason: "ephemeral_agent_status" };
  }

  const clamped = Math.max(0, Math.min(1, Number(score.toFixed(3))));
  if (clamped < ADMISSION_MIN_SCORE_INFERRED) {
    return {
      admit: false,
      score: clamped,
      reason: matchesEphemeralNoise ? "ephemeral_operational_noise" : "below_admission_threshold",
    };
  }
  return { admit: true, score: clamped, reason: hasDurableSignal ? "durable_signal" : "structured_milestone" };
}

/**
 * Mem0-style deterministic semantic reconciliation (`ADD / UPDATE / NOOP`) against existing active nodes.
 */
export function decideSemanticReconciliation(
  candidate: { fact: string; category?: string; topicKey?: string; authority: AssistantMemoryAuthority },
  existingActive: readonly Pick<AssistantMemoryNode, "id" | "fact" | "category" | "topicKey" | "authority" | "pinned" | "validity">[],
): MemoryReconcileDecision {
  const normFact = candidate.fact.trim().toLowerCase();
  const candCat = (candidate.category ?? "").trim().toLowerCase();

  let bestNode: (typeof existingActive)[number] | null = null;
  let bestOverlap = { jaccard: 0, containment: 0, sharedCount: 0, conflictingIdentifiers: false };

  for (const node of existingActive) {
    if (node.validity === "historical") continue;
    if (candidate.topicKey && node.topicKey === candidate.topicKey) {
      if (node.fact.trim().toLowerCase() === normFact) {
        return { action: "NOOP", targetId: node.id, similarity: 1, reason: "exact_topic_duplicate" };
      }
      if (candidate.authority === "inferred" && (node.authority === "owner" || node.pinned)) {
        continue;
      }
      return { action: "UPDATE", targetId: node.id, similarity: 1, reason: "canonical_topic_evolution" };
    }
    if (node.fact.trim().toLowerCase() === normFact) {
      return { action: "NOOP", targetId: node.id, similarity: 1, reason: "exact_fact_duplicate" };
    }
    const overlap = computeSemanticOverlap(candidate.fact, node.fact);
    if (overlap.conflictingIdentifiers) continue;
    if (overlap.jaccard > bestOverlap.jaccard || (overlap.jaccard === bestOverlap.jaccard && overlap.containment > bestOverlap.containment)) {
      bestOverlap = overlap;
      bestNode = node;
    }
  }

  if (!bestNode) {
    return { action: "ADD", similarity: 0, reason: "novel_fact" };
  }

  // RFC A3: inferred auto-writes NEVER overwrite owner or pinned memories.
  const targetProtected = candidate.authority === "inferred" && (bestNode.authority === "owner" || bestNode.pinned);

  if (
    bestOverlap.jaccard >= RECONCILE_NOOP_JACCARD_MIN ||
    (bestOverlap.containment >= RECONCILE_NOOP_CONTAINMENT_MIN && bestOverlap.sharedCount >= RECONCILE_UPDATE_MIN_SHARED_TOKENS)
  ) {
    return {
      action: "NOOP",
      targetId: bestNode.id,
      similarity: Number(Math.max(bestOverlap.jaccard, bestOverlap.containment).toFixed(3)),
      reason: "semantic_near_duplicate",
    };
  }

  const nodeCat = (bestNode.category ?? "").trim().toLowerCase();
  const sameCategory = Boolean(candCat && nodeCat && candCat === nodeCat);
  if (
    !targetProtected &&
    bestOverlap.sharedCount >= RECONCILE_UPDATE_MIN_SHARED_TOKENS &&
    (bestOverlap.jaccard >= RECONCILE_UPDATE_JACCARD_MIN || (sameCategory && bestOverlap.containment >= RECONCILE_UPDATE_CONTAINMENT_MIN))
  ) {
    return {
      action: "UPDATE",
      targetId: bestNode.id,
      similarity: Number(Math.max(bestOverlap.jaccard, bestOverlap.containment).toFixed(3)),
      reason: "semantic_fact_refinement",
    };
  }

  return {
    action: "ADD",
    similarity: Number(bestOverlap.jaccard.toFixed(3)),
    reason: "distinct_fact",
  };
}

/**
 * Letta / MemGPT Core Memory Block classifier:
 * Returns which always-in-context Core Memory Block a node belongs to, or `null` if it belongs
 * strictly in on-demand Archival Memory.
 */
export function classifyCoreMemoryBlock(
  node: Pick<AssistantMemoryNode, "validity" | "pinned" | "authority" | "temporalKind" | "category" | "memoryStatus" | "memoryKind">,
): CoreMemoryBlockId | null {
  if (node.validity === "historical" || node.validity === "disputed" || (node.memoryStatus && node.memoryStatus !== "active")) return null;
  if (node.memoryKind === "rule") return "rules";
  if (node.memoryKind === "profile") return "preferences";

  const isCoreEligible =
    node.pinned ||
    node.authority === "owner" ||
    node.temporalKind === "stable_preference" ||
    node.temporalKind === "commitment" ||
    (node.temporalKind === "understanding" && node.authority !== "inferred");

  if (!isCoreEligible) return null;

  const cat = (node.category ?? "").trim();
  if (node.temporalKind === "commitment" || CORE_RULE_CATEGORIES.has(cat)) {
    return "rules";
  }
  if (node.temporalKind === "stable_preference" || CORE_PREFERENCE_CATEGORIES.has(cat)) {
    return "preferences";
  }
  if (node.temporalKind === "understanding" || CORE_PROJECT_CATEGORIES.has(cat)) {
    return "projects";
  }
  return "preferences";
}

export const CORE_MEMORY_BLOCK_LABELS: Record<CoreMemoryBlockId, string> = {
  preferences: "核心偏好与习惯",
  rules: "长期规则与约定",
  projects: "项目认知与工作上下文",
};

/**
 * Reciprocal Rank Fusion (RRF) reranker over precision-filtered associative hits.
 * Read-time ranking only — never mutates node confidence or sourceCount (RFC A1).
 */
export function rerankHitsWithRRF(hits: readonly AssistantMemorySearchHit[]): AssistantMemorySearchHit[] {
  if (hits.length <= 1) return [...hits];

  const byLex = [...hits].sort((a, b) => b.lexicalScore - a.lexicalScore || b.score - a.score);
  const byGraph = [...hits].sort((a, b) => b.graphScore - a.graphScore || b.score - a.score);
  const byRecency = [...hits].sort((a, b) => b.recencyScore - a.recencyScore || b.score - a.score);

  const lexRank = new Map<string, number>();
  const graphRank = new Map<string, number>();
  const recencyRank = new Map<string, number>();
  byLex.forEach((h, i) => lexRank.set(h.node.id, i + 1));
  byGraph.forEach((h, i) => graphRank.set(h.node.id, i + 1));
  byRecency.forEach((h, i) => recencyRank.set(h.node.id, i + 1));

  const scored = hits.map((h) => {
    const rLex = h.lexicalScore > 0 ? RRF_WEIGHT_LEXICAL / (RRF_K + (lexRank.get(h.node.id) ?? hits.length)) : 0;
    const rGraph = h.graphScore > 0 ? RRF_WEIGHT_GRAPH / (RRF_K + (graphRank.get(h.node.id) ?? hits.length)) : 0;
    const rRec = RRF_WEIGHT_RECENCY / (RRF_K + (recencyRank.get(h.node.id) ?? hits.length));
    const authMult = h.node.authority === "owner" ? 1.15 : h.node.authority === "assistant" ? 1.05 : 0.95;
    // Silent compliance is a bounded ranking signal, not an observable reply hit or new evidence.
    const utility = (h.node.usefulCount ?? 0) + (h.node.silentExposureCount ?? 0);
    const utilMult = 1 + Math.min(MAX_UTILITY_RANK_BONUS, utility * UTILITY_RANK_BONUS_STEP);
    const rrf = (rLex + rGraph + rRec) * authMult * utilMult;
    return { hit: h, rrf };
  });

  scored.sort((a, b) => b.rrf - a.rrf || b.hit.score - a.hit.score || a.hit.node.id.localeCompare(b.hit.node.id));
  return scored.map((s) => s.hit);
}

/**
 * Zero-cost deterministic trigger for asynchronous Sleep-Time post-chat reflection.
 * Returns false for greetings, short confirmations, and routine status checks (0 LLM tokens spent).
 */
export function hasDurableReflectionSignal(userText: string): boolean {
  const clean = userText.trim();
  if (!clean || PURE_FILLER_RE.test(clean)) return false;
  if (clean.replace(/[\s\p{P}\p{S}]+/gu, "").length < 8) return false;
  return REFLECTION_TRIGGER_RE.test(clean);
}

const TEMPORAL_KIND_ALIASES: Readonly<Record<string, AssistantMemoryTemporalKind>> = {
  current_state: "current_state", current: "current_state", state: "current_state", status: "current_state",
  temporary: "current_state", transient: "current_state", short_term: "current_state", shortterm: "current_state", working: "current_state", now: "current_state",
  recent_pattern: "recent_pattern", recent: "recent_pattern", pattern: "recent_pattern", trend: "recent_pattern", recurring: "recent_pattern",
  stable_preference: "stable_preference", durable: "stable_preference", permanent: "stable_preference",
  long_term: "stable_preference", longterm: "stable_preference", persistent: "stable_preference",
  preference: "stable_preference", fact: "stable_preference", rule: "stable_preference", stable: "stable_preference",
  identity: "stable_preference", profile: "stable_preference", habit: "stable_preference",
  episodic: "episodic", episode: "episodic", event: "episodic", experience: "episodic", log: "episodic", incident: "episodic", history: "episodic",
  commitment: "commitment", promise: "commitment", todo: "commitment", task: "commitment", plan: "commitment", goal: "commitment", deadline: "commitment", reminder: "commitment",
  understanding: "understanding", knowledge: "understanding", insight: "understanding", concept: "understanding", context: "understanding", background: "understanding", domain: "understanding", note: "understanding",
};

/** Normalizes canonical and common model-hallucinated `temporalKind` aliases (e.g. `durable`/`permanent`/`long-term`). */
export function normalizeMemoryTemporalKind(raw: unknown): AssistantMemoryTemporalKind | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return key ? TEMPORAL_KIND_ALIASES[key] : undefined;
}

const VALID_REFLECTION_KINDS = new Set<AssistantMemoryTemporalKind>([
  "stable_preference",
  "commitment",
  "understanding",
  "recent_pattern",
  "episodic",
  "current_state",
]);

/**
 * Parses strict JSON ops returned by the asynchronous Sleep-Time reflector (`ADD / UPDATE / DELETE / NOOP`).
 * Tolerates markdown code fences, rejects malformed entries, and caps output at 3 operations per turn.
 */
export function parseSleepTimeReflectionOps(rawText: string): SleepTimeReflectionOp[] {
  const stripped = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  if (!stripped) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch {
    const start = stripped.indexOf("{");
    const end = stripped.lastIndexOf("}");
    if (start < 0 || end <= start) return [];
    try {
      parsed = JSON.parse(stripped.slice(start, end + 1));
    } catch {
      return [];
    }
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { ops?: unknown }).ops)
      ? (parsed as { ops: unknown[] }).ops
      : [];

  const ops: SleepTimeReflectionOp[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const r = item as Record<string, unknown>;
    const rawOp = typeof r.op === "string" ? r.op.trim().toUpperCase() : "";
    if (rawOp !== "ADD" && rawOp !== "UPDATE" && rawOp !== "DELETE" && rawOp !== "NOOP") continue;
    if (rawOp === "NOOP") continue;

    const targetId = typeof r.targetId === "string" ? r.targetId.trim() : typeof r.target_id === "string" ? r.target_id.trim() : undefined;
    const fact = typeof r.fact === "string" ? r.fact.trim() : undefined;
    const summary = typeof r.summary === "string" ? r.summary.trim() : undefined;
    const category = typeof r.category === "string" ? r.category.trim() : undefined;
    const rawKind = typeof r.temporalKind === "string" ? r.temporalKind.trim() : typeof r.temporal_kind === "string" ? r.temporal_kind.trim() : undefined;
    const temporalKind = normalizeMemoryTemporalKind(rawKind);
    const topicKey = typeof r.topicKey === "string" ? r.topicKey.trim() : typeof r.topic_key === "string" ? r.topic_key.trim() : undefined;
    const reason = typeof r.reason === "string" ? r.reason.trim() : undefined;
    const pinned = r.pinned === true;

    if (rawOp === "ADD" && !fact) continue;
    if (rawOp === "UPDATE" && (!targetId || !fact)) continue;
    if (rawOp === "DELETE" && !targetId) continue;

    ops.push({
      op: rawOp,
      ...(targetId ? { targetId } : {}),
      ...(fact ? { fact } : {}),
      ...(summary ? { summary } : {}),
      ...(category ? { category } : {}),
      ...(temporalKind ? { temporalKind } : {}),
      ...(topicKey ? { topicKey } : {}),
      ...(pinned ? { pinned } : {}),
      ...(reason ? { reason } : {}),
    });
    if (ops.length >= 3) break;
  }
  return ops;
}
