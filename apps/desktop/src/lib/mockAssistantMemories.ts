import {
  ASSISTANT_MEMORY_LIMITS,
  computeMemoryMeshHitSummary,
  type AssistantMemoryCreateInput,
  type AssistantMemoryEdge,
  type AssistantMemoryEdgeInput,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryListResponse,
  type AssistantMemoryMeshStats,
  type AssistantMemoryNode,
  type AssistantMemoryPatchInput,
  type AssistantMemorySearchHit,
  type AssistantMemorySearchResponse,
  type AssistantMemoryTier,
  type AssistantMemoryValidity,
  type AssistantState,
} from "@herdr-pocket/protocol";

const MIN_MS = 60_000;
const HOUR_MS = 60 * MIN_MS;
const DAY_MS = 24 * HOUR_MS;

const DEMO_DEFAULT_INDEX_BUILD_MS = 0.64;
const DEMO_DEFAULT_QUERY_MS = 0.38;
const MOCK_HOP_DECAY_1 = 0.62;
const MOCK_HOP_DECAY_2 = 0.34;
const MOCK_CONTRADICT_EDGE_FACTOR = 0.48;
const MOCK_LEXICAL_WEIGHT = 0.54;
const MOCK_GRAPH_WEIGHT = 0.34;
const MOCK_RECENCY_WEIGHT = 0.12;

function buildInitialDemoMemoryMesh(baseNow: number): {
  nodes: AssistantMemoryNode[];
  edges: AssistantMemoryEdge[];
} {
  const nodes: AssistantMemoryNode[] = [
    {
      id: "mem-01",
      fact: "下午三点以后不喝含咖啡因饮品，改喝温白开或无因焙茶，避免影响夜间睡眠。",
      summary: "下午三点后不碰咖啡因",
      category: "偏好",
      tags: ["咖啡因", "饮品", "睡眠", "作息"],
      temporalKind: "stable_preference",
      tier: "hot",
      pinned: true,
      version: 2,
      attention: 0.91,
      confidence: 0.95,
      sourceCount: 5,
      authority: "owner",
      validity: "current",
      recallCount: 14,
      usefulCount: 11,
      createdAt: baseNow - 45 * DAY_MS,
      updatedAt: baseNow - 2 * DAY_MS,
      lastRecalledAt: baseNow - 3 * HOUR_MS,
      lastUsedAt: baseNow - 4 * HOUR_MS,
      sourceQuote: "以后下午三点后别提醒我喝咖啡了，改喝温水或者无因焙茶就行。",
      appliesTo: "日常作息与饮品建议",
      evolution: [
        {
          version: 1,
          previousFact: "下午容易犯困，常点冰美式提神",
          reason: "主人发现下午摄入咖啡因会明显推迟夜间入睡时间",
          at: baseNow - 45 * DAY_MS,
        },
      ],
    },
    {
      id: "mem-02",
      fact: "Herdr Pocket 正在推进云端网状记忆与多端一致性体验，桌面端与移动端共享同一套云端记忆库与关联图谱。",
      summary: "Pocket 云端网状记忆主线",
      category: "项目",
      tags: ["Pocket", "网状记忆", "多端同步", "云端"],
      temporalKind: "current_state",
      tier: "hot",
      pinned: true,
      version: 1,
      attention: 0.94,
      confidence: 0.94,
      sourceCount: 5,
      authority: "owner",
      validity: "current",
      recallCount: 18,
      usefulCount: 15,
      createdAt: baseNow - 14 * DAY_MS,
      updatedAt: baseNow - 1 * HOUR_MS,
      lastRecalledAt: baseNow - 18 * MIN_MS,
      lastUsedAt: baseNow - 22 * MIN_MS,
      sourceQuote: "记忆要存在云端统一维护，桌面端和手机端看到的是同一张网。",
      appliesTo: "Herdr Pocket 研发协同",
      topicKey: "space:herdr-pocket:memory-mesh",
      sources: [
        {
          kind: "agent_turn",
          spaceName: "herdr手机端",
          agentKey: "demo-mac/hc:pocket-dev",
          agentTitle: "云端网状记忆主线",
          harness: "omp",
          excerpt: "完成云端加密网状记忆与多端实时同步",
          at: baseNow - 1 * HOUR_MS,
        },
      ],
      linkedTaskIds: ["demo-task-memory-mesh"],
    },
    {
      id: "mem-03",
      fact: "常规迭代默认只发 Beta 预发布通道，不主动打扰正式版用户；只有在主人明确指令时才发布正式版本。",
      summary: "默认先发 Beta 预发布",
      category: "协作",
      tags: ["发布", "Beta", "预发布", "版本策略"],
      temporalKind: "stable_preference",
      tier: "hot",
      pinned: true,
      version: 2,
      attention: 0.89,
      confidence: 0.97,
      sourceCount: 6,
      authority: "owner",
      validity: "current",
      recallCount: 16,
      usefulCount: 14,
      createdAt: baseNow - 28 * DAY_MS,
      updatedAt: baseNow - 3 * DAY_MS,
      lastRecalledAt: baseNow - 5 * HOUR_MS,
      lastUsedAt: baseNow - 5 * HOUR_MS,
      sourceQuote: "没明确说发正式版的时候，默认只发测试预发布版。",
      appliesTo: "版本打包与 Release 流程",
      sources: [
        {
          kind: "chat",
          excerpt: "没明确说发正式版的时候，默认只发测试预发布版。",
          at: baseNow - 3 * DAY_MS,
        },
      ],
      evolution: [
        {
          version: 1,
          previousFact: "每次修复完直接发布正式版给全部用户",
          reason: "避免频繁弹出正式版更新提示打断正常使用",
          at: baseNow - 28 * DAY_MS,
        },
      ],
    },
    {
      id: "mem-04",
      fact: "界面设计坚持克制的极简黑白编排与统一 Pocket 控件规范，禁用表情符号和原生丑陋表单控件。",
      summary: "极简黑白编排与统一控件",
      category: "偏好",
      tags: ["设计", "极简", "控件规范", "无表情"],
      temporalKind: "stable_preference",
      tier: "hot",
      pinned: false,
      version: 1,
      attention: 0.84,
      confidence: 0.92,
      sourceCount: 4,
      authority: "owner",
      validity: "current",
      recallCount: 11,
      usefulCount: 9,
      createdAt: baseNow - 34 * DAY_MS,
      updatedAt: baseNow - 4 * DAY_MS,
      lastRecalledAt: baseNow - 2 * HOUR_MS,
      lastUsedAt: baseNow - 3 * HOUR_MS,
      appliesTo: "桌面端与移动端 UI 评审",
    },
    {
      id: "mem-05",
      fact: "每次定位并修复缺陷后，必须把复现步骤沉淀为永久自动化回归测试，且不得擅自修改既有受保护测试。",
      summary: "缺陷沉淀永久回归测试",
      category: "约定",
      tags: ["测试", "回归", "质量门禁", "代码规范"],
      temporalKind: "commitment",
      tier: "hot",
      pinned: false,
      version: 1,
      attention: 0.86,
      confidence: 0.96,
      sourceCount: 5,
      authority: "owner",
      validity: "current",
      recallCount: 13,
      usefulCount: 10,
      createdAt: baseNow - 30 * DAY_MS,
      updatedAt: baseNow - 1 * DAY_MS,
      lastRecalledAt: baseNow - 4 * HOUR_MS,
      lastUsedAt: baseNow - 6 * HOUR_MS,
      appliesTo: "所有代码修复与提测门禁",
    },
    {
      id: "mem-06",
      fact: "上午 9:30 到 12:00 习惯专注深度编码，非紧急提醒和任务汇总延后到午休前统一告知。",
      summary: "上午 9:30–12:00 深度编码",
      category: "作息",
      tags: ["深度工作", "上午", "作息", "免打扰"],
      temporalKind: "recent_pattern",
      tier: "warm",
      pinned: false,
      version: 1,
      attention: 0.69,
      confidence: 0.84,
      sourceCount: 3,
      authority: "owner",
      validity: "current",
      recallCount: 8,
      usefulCount: 5,
      createdAt: baseNow - 21 * DAY_MS,
      updatedAt: baseNow - 5 * DAY_MS,
      lastRecalledAt: baseNow - 22 * HOUR_MS,
      lastUsedAt: baseNow - 1 * DAY_MS,
      appliesTo: "提醒节奏与日程协调",
    },
    {
      id: "mem-07",
      fact: "曾根据一次临时对齐记录推断上午 10:30 适合安排语音同步讨论。",
      summary: "上午 10:30 语音同步（冲突）",
      category: "作息",
      tags: ["日程", "同步", "冲突", "上午"],
      temporalKind: "understanding",
      tier: "warm",
      pinned: false,
      version: 1,
      attention: 0.56,
      confidence: 0.34,
      sourceCount: 1,
      authority: "inferred",
      validity: "disputed",
      recallCount: 4,
      usefulCount: 0,
      createdAt: baseNow - 19 * DAY_MS,
      updatedAt: baseNow - 5 * DAY_MS,
      lastRecalledAt: baseNow - 36 * HOUR_MS,
      falsifiedBy: "与「上午 9:30–12:00 深度编码免打扰」直接冲突，常规同步应安排在下午。",
    },
    {
      id: "mem-08",
      fact: "最近一周晚上 23:30 后仍在查看构建与发布日志，可在 23:00 轻声提醒收尾休息。",
      summary: "23:00 夜间收尾提醒候选",
      category: "作息",
      tags: ["睡眠", "夜间", "构建", "提醒"],
      temporalKind: "recent_pattern",
      tier: "warm",
      pinned: false,
      version: 1,
      attention: 0.63,
      confidence: 0.58,
      sourceCount: 2,
      authority: "assistant",
      validity: "needs_review",
      recallCount: 9,
      usefulCount: 2,
      createdAt: baseNow - 9 * DAY_MS,
      updatedAt: baseNow - 14 * HOUR_MS,
      lastRecalledAt: baseNow - 12 * HOUR_MS,
      lastUsedAt: baseNow - 2 * DAY_MS,
      appliesTo: "夜间作息关怀（待确认是否开启）",
    },
    {
      id: "mem-09",
      fact: "每周五下午 17:00 前梳理本周各台电脑上的交付与测试摘要，先给结论再列证据。",
      summary: "周五 17:00 交付摘要约定",
      category: "约定",
      tags: ["周报", "交付", "摘要", "精简"],
      temporalKind: "commitment",
      tier: "warm",
      pinned: false,
      version: 1,
      attention: 0.65,
      confidence: 0.88,
      sourceCount: 3,
      authority: "owner",
      validity: "current",
      recallCount: 7,
      usefulCount: 5,
      createdAt: baseNow - 25 * DAY_MS,
      updatedAt: baseNow - 6 * DAY_MS,
      lastRecalledAt: baseNow - 2 * DAY_MS,
      lastUsedAt: baseNow - 2 * DAY_MS,
      appliesTo: "每周复盘与汇报",
    },
    {
      id: "mem-10",
      fact: "多端打包习惯先跑通桌面与核心单测，再打 Android arm64 安装包并在模拟器做原地升级冒烟。",
      summary: "多端构建与模拟器冒烟顺序",
      category: "项目",
      tags: ["Android", "构建", "发布", "模拟器"],
      temporalKind: "understanding",
      tier: "cold",
      pinned: false,
      version: 1,
      attention: 0.42,
      confidence: 0.85,
      sourceCount: 3,
      authority: "assistant",
      validity: "current",
      recallCount: 3,
      usefulCount: 1,
      createdAt: baseNow - 32 * DAY_MS,
      updatedAt: baseNow - 10 * DAY_MS,
      lastRecalledAt: baseNow - 9 * DAY_MS,
      lastUsedAt: baseNow - 9 * DAY_MS,
      appliesTo: "发版前验证流水线",
    },
    {
      id: "mem-11",
      fact: "冬天在杭州出差时试过浅烘手冲咖啡，更喜欢带花果香、酸度柔和的豆子，适合上午品尝。",
      summary: "偏爱浅烘花果香手冲咖啡",
      category: "日常",
      tags: ["咖啡", "手冲", "风味", "上午"],
      temporalKind: "episodic",
      tier: "dormant",
      pinned: false,
      version: 1,
      attention: 0.24,
      confidence: 0.73,
      sourceCount: 1,
      authority: "assistant",
      validity: "current",
      recallCount: 0,
      usefulCount: 0,
      createdAt: baseNow - 72 * DAY_MS,
      updatedAt: baseNow - 50 * DAY_MS,
      appliesTo: "日常闲聊与饮品推荐",
    },
    {
      id: "mem-12",
      fact: "早期同步研发进展曾习惯写大段纯文字，现已改为结论置顶、结构化要点与图形化表达。",
      summary: "旧长段落同步习惯（历史）",
      category: "协作",
      tags: ["沟通", "精简", "历史", "汇报"],
      temporalKind: "episodic",
      tier: "dormant",
      pinned: false,
      version: 1,
      attention: 0.19,
      confidence: 0.79,
      sourceCount: 2,
      authority: "assistant",
      validity: "historical",
      recallCount: 2,
      usefulCount: 0,
      createdAt: baseNow - 68 * DAY_MS,
      updatedAt: baseNow - 24 * DAY_MS,
      lastRecalledAt: baseNow - 35 * DAY_MS,
    },
  ];

  const makeEdge = (
    id: string,
    sourceId: string,
    targetId: string,
    relation: AssistantMemoryEdgeRelation,
    weight: number,
    origin: "auto" | "assistant" | "owner",
    reason: string,
    ageDays: number,
  ): AssistantMemoryEdge => {
    const ts = baseNow - ageDays * DAY_MS;
    return { id, sourceId, targetId, relation, weight, origin, reason, createdAt: ts, updatedAt: ts };
  };

  const edges: AssistantMemoryEdge[] = [
    makeEdge("edge-01", "mem-01", "mem-08", "support", 0.86, "assistant", "下午控咖啡因与夜间早收尾都指向保护睡眠质量", 9),
    makeEdge("edge-02", "mem-01", "mem-11", "supplement", 0.76, "assistant", "上午适合浅烘花果香咖啡，下午三点后换无因饮品", 42),
    makeEdge("edge-03", "mem-08", "mem-06", "related", 0.79, "assistant", "夜间早点收尾有助于保持次日上午深度编码专注度", 8),
    makeEdge("edge-04", "mem-06", "mem-07", "contradict", 0.92, "assistant", "深度编码免打扰时段与上午 10:30 同步讨论直接冲突", 5),
    makeEdge("edge-05", "mem-02", "mem-03", "related", 0.88, "owner", "Pocket 新特性迭代默认走 Beta 预发布通道验证", 14),
    makeEdge("edge-06", "mem-02", "mem-04", "support", 0.85, "assistant", "网状记忆工作台严格遵循极简黑白编排与统一控件规范", 12),
    makeEdge("edge-07", "mem-02", "mem-05", "co_recalled", 0.82, "auto", "推进主线迭代时高频同时唤起回归测试与门禁要求", 10),
    makeEdge("edge-08", "mem-03", "mem-05", "support", 0.89, "owner", "发版前必须先满足永久回归测试与只读门禁", 26),
    makeEdge("edge-09", "mem-03", "mem-10", "supplement", 0.81, "assistant", "预发布流程补充了多端构建与模拟器冒烟验证顺序", 20),
    makeEdge("edge-10", "mem-05", "mem-10", "co_recalled", 0.77, "auto", "自动化测试门禁与多端打包验证在交付阶段经常共现", 18),
    makeEdge("edge-11", "mem-04", "mem-12", "supersedes", 0.79, "assistant", "克制结构化表达与卡片展示取代了早期纯文字长段落", 24),
    makeEdge("edge-12", "mem-09", "mem-12", "supplement", 0.72, "assistant", "周五交付摘要延续结论优先、精简可读的汇报方式", 22),
    makeEdge("edge-13", "mem-09", "mem-06", "related", 0.71, "assistant", "例行摘要与复盘统一安排在非深度编码时段", 20),
    makeEdge("edge-14", "mem-09", "mem-02", "co_recalled", 0.69, "auto", "每周交付摘要高频围绕当前 Pocket 核心进展展开", 11),
    makeEdge("edge-15", "mem-06", "mem-01", "co_recalled", 0.67, "auto", "上午专注编码与下午饮品节律经常在作息规划中一起想起", 16),
    makeEdge("edge-16", "mem-10", "mem-02", "related", 0.78, "assistant", "桌面与移动端冒烟验证直接保障 Pocket 多端体验", 13),
  ];

  return { nodes, edges };
}

let demoMeshRevision = 1;
let demoMeshLastQueryMs = DEMO_DEFAULT_QUERY_MS;
let demoMeshSeq = 100;
let demoMesh = buildInitialDemoMemoryMesh(Date.now());

function cloneNode(n: AssistantMemoryNode): AssistantMemoryNode {
  return {
    ...n,
    tags: [...n.tags],
    ...(n.sources ? { sources: n.sources.map((s) => ({ ...s })) } : {}),
    ...(n.linkedTaskIds ? { linkedTaskIds: [...n.linkedTaskIds] } : {}),
    ...(n.evolution ? { evolution: n.evolution.map((e) => ({ ...e })) } : {}),
  };
}

function cloneEdge(e: AssistantMemoryEdge): AssistantMemoryEdge {
  return { ...e };
}

function computeStats(): AssistantMemoryMeshStats {
  const byTier: Record<AssistantMemoryTier, number> = { hot: 0, warm: 0, cold: 0, dormant: 0 };
  const byValidity: Record<AssistantMemoryValidity, number> = {
    current: 0,
    needs_review: 0,
    disputed: 0,
    historical: 0,
  };
  let pinnedCount = 0;
  let durableNodes = 0;
  let transientNodes = 0;
  let coreNodes = 0;
  let archivalNodes = 0;
  for (const n of demoMesh.nodes) {
    byTier[n.tier] += 1;
    byValidity[n.validity] += 1;
    if (n.pinned) pinnedCount += 1;
    const isDurable =
      n.pinned ||
      n.authority === "owner" ||
      n.temporalKind === "stable_preference" ||
      n.temporalKind === "commitment" ||
      n.temporalKind === "understanding";
    if (n.validity !== "historical") {
      if (isDurable) {
        durableNodes += 1;
        coreNodes += 1;
      } else {
        archivalNodes += 1;
      }
      const isTransient =
        !n.pinned &&
        n.authority === "inferred" &&
        (n.temporalKind === "episodic" || n.temporalKind === "current_state") &&
        Boolean(n.sources?.some((s) => s.kind === "agent_turn"));
      if (isTransient) transientNodes += 1;
    }
  }
  const hitSummary = computeMemoryMeshHitSummary(demoMesh.nodes);
  return {
    totalNodes: hitSummary.totalNodes,
    totalEdges: demoMesh.edges.length,
    byTier,
    byValidity,
    pinnedCount,
    revision: demoMeshRevision,
    engine: "rust-wasm",
    indexBuildMs: DEMO_DEFAULT_INDEX_BUILD_MS,
    lastQueryMs: demoMeshLastQueryMs,
    recalledNodes: hitSummary.recalledNodes,
    neverRecalledNodes: hitSummary.neverRecalledNodes,
    durableNodes,
    transientNodes,
    totalRecallHits: hitSummary.totalRecalls,
    recalledRatePct: hitSummary.recalledRatePct,
    coreNodes,
    archivalNodes,
    usefulNodes: hitSummary.usefulNodes,
    totalUsefulHits: hitSummary.totalUseful,
    effectiveUtilizationPct: hitSummary.effectiveUtilizationPct,
    activeNodes: hitSummary.activeNodes,
    totalRecalls: hitSummary.totalRecalls,
    totalUseful: hitSummary.totalUseful,
    utilizationRatePct: hitSummary.utilizationRatePct,
    highHitNodes: hitSummary.highHitNodes,
    needsVerificationNodes: hitSummary.needsVerificationNodes,
    unhitNodes: hitSummary.unhitNodes,
  };
}

export function getDemoMemorySummary(): NonNullable<AssistantState["memorySummary"]> {
  const s = computeStats();
  return {
    totalNodes: s.totalNodes,
    totalEdges: s.totalEdges,
    hotCount: s.byTier.hot,
    pinnedCount: s.pinnedCount,
    revision: s.revision,
  };
}

function tokenizeForSearch(input: string): string[] {
  const normalized = input.toLowerCase().trim();
  if (!normalized) return [];
  const terms = new Set<string>();
  const latinTokens = normalized.match(/[a-z0-9._-]+/g) ?? [];
  for (const t of latinTokens) {
    if (t.length >= 2) terms.add(t);
  }
  const cjkRuns = normalized.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      terms.add(run);
      continue;
    }
    terms.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      terms.add(run.slice(i, i + 2));
    }
  }
  if (terms.size === 0) terms.add(normalized);
  return [...terms];
}

function computeLexicalMatch(
  node: AssistantMemoryNode,
  rawQuery: string,
  terms: readonly string[],
): { score: number; matchedTerms: string[] } {
  if (!rawQuery.trim()) return { score: 0, matchedTerms: [] };
  const q = rawQuery.toLowerCase().trim();
  const haystack = [
    node.fact,
    node.summary ?? "",
    node.category ?? "",
    node.tags.join(" "),
    node.appliesTo ?? "",
    node.sourceQuote ?? "",
  ]
    .join(" ")
    .toLowerCase();

  const matchedTerms: string[] = [];
  let score = 0;
  if (haystack.includes(q)) {
    score += 0.72;
  }
  for (const term of terms) {
    if (haystack.includes(term)) matchedTerms.push(term);
  }
  if (terms.length > 0 && matchedTerms.length > 0) {
    score += (matchedTerms.length / terms.length) * 0.58;
  }
  if (node.tags.some((t) => t.toLowerCase().includes(q)) || (node.summary ?? "").toLowerCase().includes(q)) {
    score += 0.2;
  }
  return { score: Math.min(1, Number(score.toFixed(4))), matchedTerms };
}

function computeRecencyScore(node: AssistantMemoryNode, nowMs: number): number {
  const refTs = node.lastRecalledAt ?? node.updatedAt;
  const ageDays = Math.max(0, (nowMs - refTs) / DAY_MS);
  return Number((1 / (1 + ageDays / 14)).toFixed(4));
}

function inferTierFromAttention(attention: number, pinned: boolean): AssistantMemoryTier {
  if (pinned || attention >= 0.72) return "hot";
  if (attention >= 0.48) return "warm";
  if (attention >= 0.28) return "cold";
  return "dormant";
}

export const mockAssistantMemoriesApi = {
  reset(): void {
    demoMeshRevision = 1;
    demoMeshLastQueryMs = DEMO_DEFAULT_QUERY_MS;
    demoMeshSeq = 100;
    demoMesh = buildInitialDemoMemoryMesh(Date.now());
  },

  list(params?: { q?: string; tier?: AssistantMemoryTier; category?: string; limit?: number }): AssistantMemoryListResponse {
    let nodes = demoMesh.nodes.map(cloneNode);
    if (params?.tier) nodes = nodes.filter((n) => n.tier === params.tier);
    if (params?.category) nodes = nodes.filter((n) => n.category === params.category);
    let hits: AssistantMemorySearchHit[] | undefined;
    if (params?.q && params.q.trim()) {
      const searchRes = mockAssistantMemoriesApi.search({
        query: params.q,
        limit: params.limit ?? ASSISTANT_MEMORY_LIMITS.defaultSearchLimit,
        includeDormant: true,
        includeDisputed: true,
      });
      hits = searchRes.hits;
      const hitIds = new Set(hits.map((h) => h.node.id));
      nodes = nodes.filter((n) => hitIds.has(n.id));
    } else if (params?.limit && params.limit > 0) {
      nodes = nodes.slice(0, params.limit);
    }
    const idSet = new Set(nodes.map((n) => n.id));
    const edges = demoMesh.edges.filter((e) => idSet.has(e.sourceId) && idSet.has(e.targetId)).map(cloneEdge);
    return {
      nodes,
      edges,
      ...(hits ? { hits } : {}),
      stats: computeStats(),
    };
  },

  search(body: {
    query: string;
    limit?: number;
    includeDormant?: boolean;
    includeDisputed?: boolean;
  }): AssistantMemorySearchResponse {
    const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
    const query = body.query.trim();
    const limit = Math.max(
      1,
      Math.min(ASSISTANT_MEMORY_LIMITS.maxSearchLimit, body.limit ?? ASSISTANT_MEMORY_LIMITS.defaultSearchLimit),
    );
    const includeDormant = body.includeDormant !== false;
    const includeDisputed = body.includeDisputed !== false;
    const nowMs = Date.now();

    const eligibleNodes = demoMesh.nodes.filter((n) => {
      if (!includeDormant && n.tier === "dormant") return false;
      if (!includeDisputed && n.validity === "disputed") return false;
      return true;
    });
    const nodeById = new Map(eligibleNodes.map((n) => [n.id, n]));
    const terms = tokenizeForSearch(query);

    interface Candidate {
      node: AssistantMemoryNode;
      hop: 0 | 1 | 2;
      lexicalScore: number;
      graphScore: number;
      recencyScore: number;
      viaNodeIds: string[];
      viaEdgeIds: string[];
      matchedTerms: string[];
    }

    const candidates = new Map<string, Candidate>();

    // 0-hop lexical seeds
    for (const node of eligibleNodes) {
      const { score: lexicalScore, matchedTerms } = computeLexicalMatch(node, query, terms);
      if (lexicalScore > 0) {
        candidates.set(node.id, {
          node,
          hop: 0,
          lexicalScore,
          graphScore: 0,
          recencyScore: computeRecencyScore(node, nowMs),
          viaNodeIds: [],
          viaEdgeIds: [],
          matchedTerms,
        });
      }
    }

    const adj = new Map<string, Array<{ targetId: string; edge: AssistantMemoryEdge }>>();
    for (const edge of demoMesh.edges) {
      if (!nodeById.has(edge.sourceId) || !nodeById.has(edge.targetId)) continue;
      if (!adj.has(edge.sourceId)) adj.set(edge.sourceId, []);
      if (!adj.has(edge.targetId)) adj.set(edge.targetId, []);
      adj.get(edge.sourceId)!.push({ targetId: edge.targetId, edge });
      adj.get(edge.targetId)!.push({ targetId: edge.sourceId, edge });
    }

    // 1-hop associative spread
    const hop0Seeds = [...candidates.values()];
    for (const seed of hop0Seeds) {
      for (const { targetId, edge } of adj.get(seed.node.id) ?? []) {
        const target = nodeById.get(targetId);
        if (!target) continue;
        const relationFactor = edge.relation === "contradict" ? MOCK_CONTRADICT_EDGE_FACTOR : 1;
        const spread = Number((seed.lexicalScore * edge.weight * MOCK_HOP_DECAY_1 * relationFactor).toFixed(4));
        if (spread <= 0.05) continue;
        const existing = candidates.get(targetId);
        if (!existing) {
          candidates.set(targetId, {
            node: target,
            hop: 1,
            lexicalScore: 0,
            graphScore: spread,
            recencyScore: computeRecencyScore(target, nowMs),
            viaNodeIds: [seed.node.id],
            viaEdgeIds: [edge.id],
            matchedTerms: [],
          });
        } else if (existing.hop > 0 && spread > existing.graphScore) {
          existing.hop = 1;
          existing.graphScore = spread;
          existing.viaNodeIds = [seed.node.id];
          existing.viaEdgeIds = [edge.id];
        } else if (existing.hop === 0) {
          existing.graphScore = Math.max(existing.graphScore, Number((spread * 0.5).toFixed(4)));
        }
      }
    }

    // 2-hop associative leap
    const hop1Frontier = [...candidates.values()].filter((c) => c.hop === 1);
    for (const mid of hop1Frontier) {
      for (const { targetId, edge } of adj.get(mid.node.id) ?? []) {
        const target = nodeById.get(targetId);
        if (!target) continue;
        const relationFactor = edge.relation === "contradict" ? MOCK_CONTRADICT_EDGE_FACTOR : 1;
        const spread = Number((mid.graphScore * edge.weight * MOCK_HOP_DECAY_2 * relationFactor).toFixed(4));
        if (spread <= 0.04) continue;
        const existing = candidates.get(targetId);
        if (!existing) {
          candidates.set(targetId, {
            node: target,
            hop: 2,
            lexicalScore: 0,
            graphScore: spread,
            recencyScore: computeRecencyScore(target, nowMs),
            viaNodeIds: [...mid.viaNodeIds, mid.node.id],
            viaEdgeIds: [...mid.viaEdgeIds, edge.id],
            matchedTerms: [],
          });
        } else if (existing.hop === 2 && spread > existing.graphScore) {
          existing.graphScore = spread;
          existing.viaNodeIds = [...mid.viaNodeIds, mid.node.id];
          existing.viaEdgeIds = [...mid.viaEdgeIds, edge.id];
        }
      }
    }

    const hits: AssistantMemorySearchHit[] = [...candidates.values()]
      .map((c) => {
        const score = Number(
          (
            c.lexicalScore * MOCK_LEXICAL_WEIGHT +
            c.graphScore * MOCK_GRAPH_WEIGHT +
            c.recencyScore * MOCK_RECENCY_WEIGHT +
            c.node.attention * 0.12 +
            (c.node.pinned ? 0.06 : 0)
          ).toFixed(4),
        );
        return {
          node: cloneNode(c.node),
          score,
          lexicalScore: c.lexicalScore,
          graphScore: c.graphScore,
          recencyScore: c.recencyScore,
          hop: c.hop,
          viaNodeIds: [...c.viaNodeIds],
          viaEdgeIds: [...c.viaEdgeIds],
          matchedTerms: [...c.matchedTerms],
        };
      })
      .sort((a, b) => (a.hop !== b.hop && Math.abs(b.score - a.score) < 0.02 ? a.hop - b.hop : b.score - a.score))
      .slice(0, limit);

    const hitIdSet = new Set(hits.map((h) => h.node.id));
    const edges = demoMesh.edges
      .filter((e) => hitIdSet.has(e.sourceId) && hitIdSet.has(e.targetId))
      .map(cloneEdge);

    const elapsed = (typeof performance !== "undefined" ? performance.now() : Date.now()) - t0;
    demoMeshLastQueryMs = Number(Math.max(0.18, Math.min(2.4, elapsed || DEMO_DEFAULT_QUERY_MS)).toFixed(2));

    return {
      query,
      hits,
      edges,
      stats: computeStats(),
    };
  },

  create(input: AssistantMemoryCreateInput): {
    node: AssistantMemoryNode;
    edges: AssistantMemoryEdge[];
    stats: AssistantMemoryMeshStats;
  } {
    const fact = input.fact.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxFactChars);
    if (!fact) throw new Error("记忆内容不能为空");
    const nowMs = Date.now();
    const id = `mem-custom-${++demoMeshSeq}`;
    const pinned = Boolean(input.pinned);
    const attention = pinned ? 0.9 : 0.74;
    const authority = input.authority ?? "owner";
    const confidence = Math.max(
      0.1,
      Math.min(1, input.confidence ?? (authority === "owner" ? 0.95 : authority === "assistant" ? 0.78 : 0.55)),
    );
    const cleanTags = (input.tags ?? [])
      .map((t) => t.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxTagChars))
      .filter(Boolean)
      .slice(0, ASSISTANT_MEMORY_LIMITS.maxTagsPerNode);

    const node: AssistantMemoryNode = {
      id,
      fact,
      ...(input.summary?.trim() ? { summary: input.summary.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxSummaryChars) } : {}),
      category: (input.category?.trim() || "偏好").slice(0, ASSISTANT_MEMORY_LIMITS.maxCategoryChars),
      tags: cleanTags,
      temporalKind: input.temporalKind ?? "stable_preference",
      tier: inferTierFromAttention(attention, pinned),
      pinned,
      version: 1,
      attention,
      confidence,
      sourceCount: 1,
      authority,
      validity: "current",
      recallCount: 0,
      usefulCount: 0,
      createdAt: nowMs,
      updatedAt: nowMs,
      ...(input.sourceQuote?.trim() ? { sourceQuote: input.sourceQuote.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxQuoteChars) } : {}),
      ...(input.appliesTo?.trim() ? { appliesTo: input.appliesTo.trim() } : {}),
      ...(input.falsifiedBy?.trim() ? { falsifiedBy: input.falsifiedBy.trim() } : {}),
    };
    demoMesh.nodes = [node, ...demoMesh.nodes];

    const createdEdges: AssistantMemoryEdge[] = [];
    for (const link of input.linkTo ?? []) {
      if (!demoMesh.nodes.some((n) => n.id === link.targetId) || link.targetId === id) continue;
      const edge: AssistantMemoryEdge = {
        id: `edge-custom-${++demoMeshSeq}`,
        sourceId: id,
        targetId: link.targetId,
        relation: link.relation ?? "related",
        weight: Math.max(0.1, Math.min(1, link.weight ?? 0.78)),
        origin: "owner",
        ...(link.reason?.trim() ? { reason: link.reason.trim() } : {}),
        createdAt: nowMs,
        updatedAt: nowMs,
      };
      demoMesh.edges.push(edge);
      createdEdges.push(cloneEdge(edge));
    }

    demoMeshRevision += 1;
    return {
      node: cloneNode(node),
      edges: createdEdges,
      stats: computeStats(),
    };
  },

  update(
    id: string,
    patch: AssistantMemoryPatchInput,
  ): {
    node: AssistantMemoryNode;
    edges: AssistantMemoryEdge[];
    stats: AssistantMemoryMeshStats;
  } {
    const idx = demoMesh.nodes.findIndex((n) => n.id === id);
    if (idx < 0) throw new Error("未找到对应记忆");
    const cur = demoMesh.nodes[idx]!;
    const nowMs = Date.now();
    const nextFact =
      patch.fact !== undefined
        ? patch.fact.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxFactChars) || cur.fact
        : cur.fact;
    const nextEvolution = [...(cur.evolution ?? [])];
    let nextVersion = cur.version;
    if (patch.fact !== undefined && nextFact !== cur.fact) {
      nextEvolution.push({
        version: cur.version,
        previousFact: cur.fact,
        ...(patch.evolutionReason?.trim() ? { reason: patch.evolutionReason.trim() } : { reason: "主人手动更新记忆" }),
        at: nowMs,
      });
      nextVersion = cur.version + 1;
    }
    const nextPinned = patch.pinned !== undefined ? patch.pinned : cur.pinned;
    const nextAttention = nextPinned ? Math.max(cur.attention, 0.85) : cur.attention;
    const nextNode: AssistantMemoryNode = {
      ...cur,
      fact: nextFact,
      version: nextVersion,
      summary:
        patch.summary !== undefined
          ? patch.summary.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxSummaryChars) || undefined
          : cur.summary,
      category:
        patch.category === null
          ? undefined
          : patch.category !== undefined
            ? patch.category.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxCategoryChars) || cur.category
            : cur.category,
      tags:
        patch.tags !== undefined
          ? patch.tags
              .map((t) => t.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxTagChars))
              .filter(Boolean)
              .slice(0, ASSISTANT_MEMORY_LIMITS.maxTagsPerNode)
          : cur.tags,
      temporalKind: patch.temporalKind ?? cur.temporalKind,
      pinned: nextPinned,
      attention: nextAttention,
      tier: inferTierFromAttention(nextAttention, nextPinned),
      confidence: patch.confidence !== undefined ? Math.max(0.1, Math.min(1, patch.confidence)) : cur.confidence,
      validity: patch.validity ?? cur.validity,
      sourceQuote:
        patch.sourceQuote === null
          ? undefined
          : patch.sourceQuote !== undefined
            ? patch.sourceQuote.trim().slice(0, ASSISTANT_MEMORY_LIMITS.maxQuoteChars) || undefined
            : cur.sourceQuote,
      appliesTo:
        patch.appliesTo === null
          ? undefined
          : patch.appliesTo !== undefined
            ? patch.appliesTo.trim() || undefined
            : cur.appliesTo,
      falsifiedBy:
        patch.falsifiedBy === null
          ? undefined
          : patch.falsifiedBy !== undefined
            ? patch.falsifiedBy.trim() || undefined
            : cur.falsifiedBy,
      updatedAt: nowMs,
      ...(nextEvolution.length > 0 ? { evolution: nextEvolution.slice(-ASSISTANT_MEMORY_LIMITS.maxEvolutionEntries) } : {}),
    };
    demoMesh.nodes[idx] = nextNode;
    demoMeshRevision += 1;
    const linked = demoMesh.edges.filter((e) => e.sourceId === id || e.targetId === id).map(cloneEdge);
    return {
      node: cloneNode(nextNode),
      edges: linked,
      stats: computeStats(),
    };
  },

  remove(id: string): { ok: true; removedId: string; stats: AssistantMemoryMeshStats } {
    demoMesh.nodes = demoMesh.nodes.filter((n) => n.id !== id);
    demoMesh.edges = demoMesh.edges.filter((e) => e.sourceId !== id && e.targetId !== id);
    demoMeshRevision += 1;
    return { ok: true, removedId: id, stats: computeStats() };
  },

  createEdge(input: AssistantMemoryEdgeInput): {
    edge: AssistantMemoryEdge;
    stats: AssistantMemoryMeshStats;
  } {
    if (input.sourceId === input.targetId) throw new Error("不能将记忆与自身建立关联");
    if (!demoMesh.nodes.some((n) => n.id === input.sourceId) || !demoMesh.nodes.some((n) => n.id === input.targetId)) {
      throw new Error("关联的目标记忆不存在");
    }
    const nowMs = Date.now();
    const relation: AssistantMemoryEdgeRelation = input.relation ?? "related";
    const existing = demoMesh.edges.find(
      (e) =>
        ((e.sourceId === input.sourceId && e.targetId === input.targetId) ||
          (e.sourceId === input.targetId && e.targetId === input.sourceId)) &&
        e.relation === relation,
    );
    if (existing) {
      existing.weight = Math.max(0.1, Math.min(1, input.weight ?? existing.weight));
      if (input.reason !== undefined) existing.reason = input.reason.trim() || undefined;
      existing.updatedAt = nowMs;
      demoMeshRevision += 1;
      return { edge: cloneEdge(existing), stats: computeStats() };
    }
    const edge: AssistantMemoryEdge = {
      id: `edge-custom-${++demoMeshSeq}`,
      sourceId: input.sourceId,
      targetId: input.targetId,
      relation,
      weight: Math.max(0.1, Math.min(1, input.weight ?? 0.78)),
      origin: input.origin ?? "owner",
      ...(input.reason?.trim() ? { reason: input.reason.trim() } : {}),
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    demoMesh.edges.push(edge);
    demoMeshRevision += 1;
    return { edge: cloneEdge(edge), stats: computeStats() };
  },

  removeEdge(id: string): { ok: true; removedId: string; stats: AssistantMemoryMeshStats } {
    demoMesh.edges = demoMesh.edges.filter((e) => e.id !== id);
    demoMeshRevision += 1;
    return { ok: true, removedId: id, stats: computeStats() };
  },
};
