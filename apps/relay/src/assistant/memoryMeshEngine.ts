import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";
import {
  ASSISTANT_MEMORY_LIMITS,
  type AssistantMemoryAuthority,
  type AssistantMemoryEdgeRelation,
  type AssistantMemoryTemporalKind,
  type AssistantMemoryTier,
  type AssistantMemoryValidity,
} from "@herdr-pocket/protocol";

export interface MemoryMeshNodeInput {
  id: string;
  fact: string;
  summary?: string;
  category?: string;
  tags: string[];
  temporalKind: AssistantMemoryTemporalKind;
  authority: AssistantMemoryAuthority;
  validity: AssistantMemoryValidity;
  confidence: number;
  pinned: boolean;
  updatedAt: number;
  lastRecalledAt?: number;
}

export interface MemoryMeshEdgeInput {
  id: string;
  sourceId: string;
  targetId: string;
  relation: AssistantMemoryEdgeRelation;
  weight: number;
}

export interface MemoryMeshQueryOptions {
  limit?: number;
  nowMs?: number;
  includeDormant?: boolean;
  includeDisputed?: boolean;
}

export interface MemoryMeshRawHit {
  id: string;
  score: number;
  lexicalScore: number;
  graphScore: number;
  recencyScore: number;
  hop: 0 | 1 | 2;
  viaNodeIds: string[];
  viaEdgeIds: string[];
  matchedTerms: string[];
}

export interface MemoryMeshAutoLinkSuggestion {
  targetId: string;
  relation: "related";
  weight: number;
  sharedTerms: string[];
}

export interface MemoryMeshAttentionState {
  attention: number;
  tier: AssistantMemoryTier;
}

// ---------------------------------------------------------------------------
// Documented Named Constants (1:1 mirror of crates/memory-mesh/src/lib.rs)
// ---------------------------------------------------------------------------

const EXPECTED_ABI_VERSION = 1;
const BM25_K1 = 1.2;
const BM25_B = 0.75;
const FIELD_BOOST_CATEGORY = 1.5;
const FIELD_BOOST_TAGS = 1.5;
const FIELD_BOOST_FACT = 1.0;
const FIELD_BOOST_SUMMARY = 0.85;
const CJK_BIGRAM_WEIGHT = 1.0;
const CJK_UNIGRAM_WEIGHT = 0.35;
const ASCII_TOKEN_WEIGHT = 1.0;
const SYNONYM_TERM_WEIGHT = 0.65;

const PPR_DAMPING = 0.85;
const PPR_MAX_ITERS = 16;
const PPR_CONVERGENCE_EPS = 1e-4;
const PPR_SEED_TOP_K = 12;

const ATTENTION_RECENCY_WEIGHT = 0.7;
const ATTENTION_LINK_WEIGHT = 0.3;
const ATTENTION_LINK_NORM_BASE = 9.0;
const TIER_HOT_MIN = 0.6;
const TIER_WARM_MIN = 0.25;
const TIER_COLD_MIN = 0.05;

const SCORE_WEIGHT_LEXICAL = 0.52;
const SCORE_WEIGHT_GRAPH = 0.3;
const SCORE_WEIGHT_RECENCY = 0.14;
const SCORE_PIN_BONUS = 0.04;
const CONFIDENCE_BASE_FACTOR = 0.85;
const CONFIDENCE_SPAN_FACTOR = 0.15;

const MAX_AUTO_LINKS_CAP = 16;
const MAX_MATCHED_TERMS = 8;
const MAX_SHARED_TERMS = 6;
const AUTO_LINK_MIN_SCORE_MULTI_STRONG = 0.055;
const AUTO_LINK_MIN_SCORE_SINGLE_STRONG = 0.12;
const AUTO_LINK_MIN_SCORE_UNIGRAM_ONLY = 0.15;
const AUTO_LINK_COSINE_GAIN = 2.0;
const AUTO_LINK_WEIGHT_MIN = 0.35;
const AUTO_LINK_WEIGHT_SPAN = 0.5;
const AUTO_LINK_WEIGHT_MAX = 0.85;
const CLUSTER_TOKEN_PREFIX = "\u0001c:";

const TEMPORAL_KIND_CODE: Record<AssistantMemoryTemporalKind, number> = {
  current_state: 0,
  recent_pattern: 1,
  commitment: 2,
  episodic: 3,
  stable_preference: 4,
  understanding: 5,
};

const AUTHORITY_CODE: Record<AssistantMemoryAuthority, number> = {
  owner: 0,
  assistant: 1,
  inferred: 2,
};

const AUTHORITY_MULT: Record<AssistantMemoryAuthority, number> = {
  owner: 1.08,
  assistant: 1.0,
  inferred: 0.94,
};

const VALIDITY_CODE: Record<AssistantMemoryValidity, number> = {
  current: 0,
  needs_review: 1,
  disputed: 2,
  historical: 3,
};

const VALIDITY_MULT: Record<AssistantMemoryValidity, number> = {
  current: 1.0,
  needs_review: 0.85,
  disputed: 0.6,
  historical: 0.45,
};

const EDGE_RELATION_CODE: Record<AssistantMemoryEdgeRelation, number> = {
  related: 0,
  support: 1,
  contradict: 2,
  supplement: 3,
  co_recalled: 4,
  supersedes: 5,
};

const EDGE_RELATION_MULT: Record<AssistantMemoryEdgeRelation, number> = {
  related: 1.0,
  support: 1.15,
  contradict: 0.35,
  supplement: 1.05,
  co_recalled: 0.9,
  supersedes: 0.45,
};

const TIER_FROM_CODE: readonly AssistantMemoryTier[] = ["hot", "warm", "cold", "dormant"] as const;

const CJK_STOPWORDS = new Set([
  "的", "了", "在", "是", "我", "有", "和", "就", "不", "人", "都", "一", "个", "上", "也",
  "很", "到", "说", "要", "去", "你", "会", "着", "没", "看", "好", "自", "这", "那", "吗",
  "呢", "吧", "啊", "哦", "嘛", "呀", "啦", "呗", "哈", "嗯", "把", "被", "让", "给", "从",
  "对", "与", "及", "或", "而", "但", "且",
]);

const ASCII_STOPWORDS = new Set([
  "the", "and", "for", "with", "this", "that", "from", "are", "was", "were", "is", "in", "on",
  "at", "to", "of", "an", "it", "be", "as", "by", "or", "not", "but", "if", "my", "your", "we",
  "they", "you",
]);

const SYNONYM_CLUSTERS: Readonly<Record<string, string>> = {
  熬夜: "sleep_fatigue",
  失眠: "sleep_fatigue",
  睡眠: "sleep_fatigue",
  通宵: "sleep_fatigue",
  困倦: "sleep_fatigue",
  疲惫: "sleep_fatigue",
  疲倦: "sleep_fatigue",
  好累: "sleep_fatigue",
  很累: "sleep_fatigue",
  sleep: "sleep_fatigue",
  insomnia: "sleep_fatigue",
  tired: "sleep_fatigue",
  fatigue: "sleep_fatigue",
  exhausted: "sleep_fatigue",
  sleepy: "sleep_fatigue",
  日程: "schedule",
  排期: "schedule",
  会议: "schedule",
  开会: "schedule",
  提醒: "schedule",
  待办: "schedule",
  截止: "schedule",
  闹钟: "schedule",
  schedule: "schedule",
  calendar: "schedule",
  meeting: "schedule",
  deadline: "schedule",
  reminder: "schedule",
  todo: "schedule",
  喜欢: "preference",
  偏好: "preference",
  习惯: "preference",
  讨厌: "preference",
  忌口: "preference",
  过敏: "preference",
  prefer: "preference",
  preference: "preference",
  favorite: "preference",
  habit: "preference",
  dislike: "preference",
  allergy: "preference",
  焦虑: "mood_stress",
  压力: "mood_stress",
  崩溃: "mood_stress",
  烦躁: "mood_stress",
  低落: "mood_stress",
  紧张: "mood_stress",
  anxious: "mood_stress",
  anxiety: "mood_stress",
  stress: "mood_stress",
  stressed: "mood_stress",
  burnout: "mood_stress",
  跑步: "health_fitness",
  健身: "health_fitness",
  运动: "health_fitness",
  锻炼: "health_fitness",
  减肥: "health_fitness",
  workout: "health_fitness",
  fitness: "health_fitness",
  running: "health_fitness",
  exercise: "health_fitness",
};

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

const SCORE_TIE_EPS = 1e-12;

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function cmpScoreDesc(a: number, b: number): number {
  if (Math.abs(a - b) <= SCORE_TIE_EPS) return 0;
  return b - a;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return v < lo ? lo : v > hi ? hi : v;
}

function sanitizeUnit(v: number, fallback: number): number {
  return Number.isFinite(v) ? clamp(v, 0, 1) : fallback;
}

function sanitizeTs(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

// ---------------------------------------------------------------------------
// Binary Wire Codec (matches crates/memory-mesh/src/lib.rs ABI_VERSION = 1)
// ---------------------------------------------------------------------------

class BinWriter {
  private buf: Uint8Array;
  private view: DataView;
  private pos = 0;

  constructor(initialCap = 4096) {
    this.buf = new Uint8Array(Math.max(256, initialCap));
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  private ensure(extra: number): void {
    const need = this.pos + extra;
    if (need <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < need) nextCap *= 2;
    const grown = new Uint8Array(nextCap);
    grown.set(this.buf.subarray(0, this.pos));
    this.buf = grown;
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  writeU8(v: number): void {
    this.ensure(1);
    this.buf[this.pos++] = v & 0xff;
  }

  writeU32(v: number): void {
    this.ensure(4);
    this.view.setUint32(this.pos, v >>> 0, true);
    this.pos += 4;
  }

  writeF64(v: number): void {
    this.ensure(8);
    this.view.setFloat64(this.pos, v, true);
    this.pos += 8;
  }

  writeString(s: string): void {
    if (!s) {
      this.writeU32(0);
      return;
    }
    const bytes = TEXT_ENCODER.encode(s);
    this.ensure(4 + bytes.byteLength);
    this.view.setUint32(this.pos, bytes.byteLength >>> 0, true);
    this.pos += 4;
    this.buf.set(bytes, this.pos);
    this.pos += bytes.byteLength;
  }

  writeNode(node: MemoryMeshNodeInput): void {
    this.writeString(node.id);
    this.writeString(node.fact);
    this.writeString(node.summary ?? "");
    this.writeString(node.category ?? "");
    const tags = Array.isArray(node.tags) ? node.tags : [];
    this.writeU32(tags.length);
    for (let i = 0; i < tags.length; i += 1) {
      this.writeString(tags[i] ?? "");
    }
    this.writeU8(TEMPORAL_KIND_CODE[node.temporalKind] ?? TEMPORAL_KIND_CODE.understanding);
    this.writeU8(AUTHORITY_CODE[node.authority] ?? AUTHORITY_CODE.inferred);
    this.writeU8(VALIDITY_CODE[node.validity] ?? VALIDITY_CODE.current);
    this.writeU8(node.pinned ? 1 : 0);
    this.writeF64(node.confidence);
    this.writeF64(node.updatedAt);
    const hasRecalled = typeof node.lastRecalledAt === "number" && Number.isFinite(node.lastRecalledAt);
    this.writeU8(hasRecalled ? 1 : 0);
    this.writeF64(hasRecalled ? (node.lastRecalledAt as number) : 0);
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.pos);
  }
}

class BinReader {
  private readonly bytes: Uint8Array;
  private readonly view: DataView;
  private pos = 0;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  readU8(): number {
    const v = this.bytes[this.pos]!;
    this.pos += 1;
    return v;
  }

  readU32(): number {
    const v = this.view.getUint32(this.pos, true);
    this.pos += 4;
    return v;
  }

  readF64(): number {
    const v = this.view.getFloat64(this.pos, true);
    this.pos += 8;
    return v;
  }

  readString(): string {
    const len = this.readU32();
    if (len === 0) return "";
    const out = TEXT_DECODER.decode(this.bytes.subarray(this.pos, this.pos + len));
    this.pos += len;
    return out;
  }

  readStringList(): string[] {
    const count = this.readU32();
    const out = new Array<string>(count);
    for (let i = 0; i < count; i += 1) {
      out[i] = this.readString();
    }
    return out;
  }
}

// ---------------------------------------------------------------------------
// WASM Loader & Per-Instance Wrapper (cached compiled WebAssembly.Module)
// ---------------------------------------------------------------------------

interface MemoryMeshWasmExports {
  memory: WebAssembly.Memory;
  abi_version: () => number;
  alloc: (len: number) => number;
  dealloc: (ptr: number, len: number) => void;
  sync_graph: (ptr: number, len: number) => number;
  search_graph: (ptr: number, len: number) => bigint;
  compute_attention: (nowMs: number) => bigint;
  suggest_links: (ptr: number, len: number) => bigint;
}

let wasmModuleAttempted = false;
let cachedWasmModule: WebAssembly.Module | null = null;

function loadCachedWasmModule(): WebAssembly.Module | null {
  if (wasmModuleAttempted) return cachedWasmModule;
  wasmModuleAttempted = true;
  try {
    if (typeof WebAssembly !== "object" || typeof WebAssembly.Module !== "function") {
      return null;
    }
    const wasmUrl = new URL("./wasm/memory-mesh.wasm.bin", import.meta.url);
    const bytes = readFileSync(wasmUrl);
    cachedWasmModule = new WebAssembly.Module(bytes);
    return cachedWasmModule;
  } catch {
    cachedWasmModule = null;
    return null;
  }
}

function instantiateWasm(): MemoryMeshWasmExports | null {
  const mod = loadCachedWasmModule();
  if (!mod) return null;
  try {
    const inst = new WebAssembly.Instance(mod, {});
    const ex = inst.exports as Record<string, unknown>;
    if (
      !(ex.memory instanceof WebAssembly.Memory) ||
      typeof ex.abi_version !== "function" ||
      typeof ex.alloc !== "function" ||
      typeof ex.dealloc !== "function" ||
      typeof ex.sync_graph !== "function" ||
      typeof ex.search_graph !== "function" ||
      typeof ex.compute_attention !== "function" ||
      typeof ex.suggest_links !== "function"
    ) {
      return null;
    }
    const typed = ex as unknown as MemoryMeshWasmExports;
    if ((typed.abi_version() >>> 0) !== EXPECTED_ABI_VERSION) {
      return null;
    }
    return typed;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Deterministic TypeScript Fallback Oracle (1:1 parity with Rust engine)
// ---------------------------------------------------------------------------

function isCjkIdeograph(cp: number): boolean {
  return (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf);
}

function isAsciiWordCode(cp: number): boolean {
  return (
    (cp >= 0x61 && cp <= 0x7a) ||
    (cp >= 0x41 && cp <= 0x5a) ||
    (cp >= 0x30 && cp <= 0x39) ||
    cp === 0x5f
  );
}

function tokenizeFieldInto(text: string, fieldBoost: number, out: Map<string, number>): void {
  if (!text || !Number.isFinite(fieldBoost) || fieldBoost <= 0) return;
  let asciiBuf = "";
  const cjkBuf: string[] = [];
  const clustersSeen = new Set<string>();

  const emit = (tok: string, baseW: number) => {
    const cluster = SYNONYM_CLUSTERS[tok];
    if (cluster && !clustersSeen.has(cluster)) {
      clustersSeen.add(cluster);
      const ctok = `${CLUSTER_TOKEN_PREFIX}${cluster}`;
      out.set(ctok, (out.get(ctok) ?? 0) + SYNONYM_TERM_WEIGHT * fieldBoost);
    }
    out.set(tok, (out.get(tok) ?? 0) + baseW * fieldBoost);
  };

  const flushAscii = () => {
    if (asciiBuf.length >= 2 && !ASCII_STOPWORDS.has(asciiBuf)) {
      emit(asciiBuf, ASCII_TOKEN_WEIGHT);
    }
    asciiBuf = "";
  };

  const flushCjk = () => {
    if (cjkBuf.length === 0) return;
    for (let i = 0; i + 1 < cjkBuf.length; i += 1) {
      const a = cjkBuf[i]!;
      const b = cjkBuf[i + 1]!;
      if (CJK_STOPWORDS.has(a) && CJK_STOPWORDS.has(b)) continue;
      emit(a + b, CJK_BIGRAM_WEIGHT);
    }
    for (let i = 0; i < cjkBuf.length; i += 1) {
      const ch = cjkBuf[i]!;
      if (!CJK_STOPWORDS.has(ch)) {
        emit(ch, CJK_UNIGRAM_WEIGHT);
      }
    }
    cjkBuf.length = 0;
  };

  for (const ch of text) {
    const cp = ch.codePointAt(0)!;
    if (isAsciiWordCode(cp)) {
      flushCjk();
      asciiBuf += ch.toLowerCase();
    } else if (isCjkIdeograph(cp)) {
      flushAscii();
      cjkBuf.push(ch);
    } else {
      flushAscii();
      flushCjk();
    }
  }
  flushAscii();
  flushCjk();
}

function tokenizeNode(node: MemoryMeshNodeInput): Map<string, number> {
  const tf = new Map<string, number>();
  if (node.category) tokenizeFieldInto(node.category, FIELD_BOOST_CATEGORY, tf);
  if (Array.isArray(node.tags)) {
    for (let i = 0; i < node.tags.length; i += 1) {
      const tag = node.tags[i];
      if (tag) tokenizeFieldInto(tag, FIELD_BOOST_TAGS, tf);
    }
  }
  tokenizeFieldInto(node.fact, FIELD_BOOST_FACT, tf);
  if (node.summary) tokenizeFieldInto(node.summary, FIELD_BOOST_SUMMARY, tf);
  return tf;
}

function tokenizeQuery(query: string): Map<string, number> {
  const tf = new Map<string, number>();
  tokenizeFieldInto(query, 1.0, tf);
  return tf;
}

interface TsIndexedNode {
  id: string;
  temporalKind: AssistantMemoryTemporalKind;
  authority: AssistantMemoryAuthority;
  validity: AssistantMemoryValidity;
  confidence: number;
  pinned: boolean;
  updatedAt: number;
  lastRecalledAt?: number;
  docLen: number;
  linkMass: number;
  idfVecNorm: number;
}

class TsMemoryMeshFallback {
  private nodes: TsIndexedNode[] = [];
  private edgeIds: string[] = [];
  private csrRowPtr: Int32Array = new Int32Array(1);
  private csrColIdx: Int32Array = new Int32Array(0);
  private csrNormW: Float64Array = new Float64Array(0);
  private csrRawW: Float64Array = new Float64Array(0);
  private csrEdgeIdx: Int32Array = new Int32Array(0);
  private vocab: string[] = [];
  private termToId = new Map<string, number>();
  private postings: Array<Array<[number, number]>> = [];
  private idf: Float64Array = new Float64Array(0);
  private linkIdf: Float64Array = new Float64Array(0);
  private avgDocLen = 1.0;

  sync(nodesIn: readonly MemoryMeshNodeInput[], edgesIn: readonly MemoryMeshEdgeInput[]): void {
    const dedupIdx = new Map<string, number>();
    const uniqueNodes: MemoryMeshNodeInput[] = [];
    for (let i = 0; i < nodesIn.length; i += 1) {
      const node = nodesIn[i]!;
      if (!node.id) continue;
      const existing = dedupIdx.get(node.id);
      if (existing !== undefined) {
        uniqueNodes[existing] = node;
      } else {
        dedupIdx.set(node.id, uniqueNodes.length);
        uniqueNodes.push(node);
      }
    }

    const n = uniqueNodes.length;
    const indexedNodes: TsIndexedNode[] = new Array(n);
    const vocab: string[] = [];
    const termToId = new Map<string, number>();
    const postings: Array<Array<[number, number]>> = [];
    const perDocTerms: Array<Array<[number, number]>> = new Array(n);
    let totalDocLen = 0;

    for (let docIdx = 0; docIdx < n; docIdx += 1) {
      const node = uniqueNodes[docIdx]!;
      const tfMap = tokenizeNode(node);
      const tfEntries = Array.from(tfMap.entries()).sort((a, b) => cmpStr(a[0], b[0]));
      let docLen = 0;
      const docTerms: Array<[number, number]> = [];
      for (let ti = 0; ti < tfEntries.length; ti += 1) {
        const [term, tf] = tfEntries[ti]!;
        if (!Number.isFinite(tf) || tf <= 0) continue;
        docLen += tf;
        let tid = termToId.get(term);
        if (tid === undefined) {
          tid = vocab.length;
          vocab.push(term);
          termToId.set(term, tid);
          postings.push([]);
        }
        postings[tid]!.push([docIdx, tf]);
        docTerms.push([tid, tf]);
      }
      totalDocLen += docLen;
      perDocTerms[docIdx] = docTerms;
      indexedNodes[docIdx] = {
        id: node.id,
        temporalKind: node.temporalKind,
        authority: node.authority,
        validity: node.validity,
        confidence: sanitizeUnit(node.confidence, 0.5),
        pinned: Boolean(node.pinned),
        updatedAt: sanitizeTs(node.updatedAt),
        lastRecalledAt:
          typeof node.lastRecalledAt === "number" && Number.isFinite(node.lastRecalledAt)
            ? node.lastRecalledAt
            : undefined,
        docLen,
        linkMass: 0,
        idfVecNorm: 0,
      };
    }

    const avgDocLen = n > 0 && totalDocLen > 0 ? totalDocLen / n : 1.0;
    const idf = new Float64Array(postings.length);
    const linkIdf = new Float64Array(postings.length);
    for (let tid = 0; tid < postings.length; tid += 1) {
      const df = postings[tid]!.length;
      idf[tid] = Math.max(0, Math.log(1 + (n - df + 0.5) / (df + 0.5)));
      linkIdf[tid] = 1 + Math.max(0, Math.log((n + 1) / (df + 1)));
    }

    for (let docIdx = 0; docIdx < n; docIdx += 1) {
      const docTerms = perDocTerms[docIdx]!;
      let sqSum = 0;
      for (let i = 0; i < docTerms.length; i += 1) {
        const [tid, tf] = docTerms[i]!;
        const w = tf * linkIdf[tid]!;
        sqSum += w * w;
      }
      indexedNodes[docIdx]!.idfVecNorm = Math.sqrt(sqSum);
    }

    const edgeIds: string[] = [];
    const adjMaps: Array<Map<number, { sumW: number; bestW: number; bestEdge: number }>> =
      Array.from({ length: n }, () => new Map());

    for (let i = 0; i < edgesIn.length; i += 1) {
      const edge = edgesIn[i]!;
      if (edge.sourceId === edge.targetId) continue;
      const u = dedupIdx.get(edge.sourceId);
      const v = dedupIdx.get(edge.targetId);
      if (u === undefined || v === undefined) continue;
      const baseW = sanitizeUnit(edge.weight, 0.5);
      if (baseW <= 0) continue;
      const effW = baseW * (EDGE_RELATION_MULT[edge.relation] ?? 1.0);
      if (!Number.isFinite(effW) || effW <= 0) continue;
      const eIdx = edgeIds.length;
      edgeIds.push(edge.id);

      indexedNodes[u]!.linkMass += effW;
      indexedNodes[v]!.linkMass += effW;

      for (const [a, b] of [
        [u, v],
        [v, u],
      ] as const) {
        const map = adjMaps[a]!;
        const cur = map.get(b);
        if (!cur) {
          map.set(b, { sumW: effW, bestW: effW, bestEdge: eIdx });
        } else {
          cur.sumW += effW;
          if (
            effW > cur.bestW ||
            (Math.abs(effW - cur.bestW) <= Number.EPSILON &&
              cmpStr(edgeIds[eIdx]!, edgeIds[cur.bestEdge]!) < 0)
          ) {
            cur.bestW = effW;
            cur.bestEdge = eIdx;
          }
        }
      }
    }

    let totalDirEdges = 0;
    for (let i = 0; i < n; i += 1) totalDirEdges += adjMaps[i]!.size;

    const csrRowPtr = new Int32Array(n + 1);
    const csrColIdx = new Int32Array(totalDirEdges);
    const csrNormW = new Float64Array(totalDirEdges);
    const csrRawW = new Float64Array(totalDirEdges);
    const csrEdgeIdx = new Int32Array(totalDirEdges);

    let cursor = 0;
    for (let u = 0; u < n; u += 1) {
      csrRowPtr[u] = cursor;
      const items = Array.from(adjMaps[u]!.entries()).sort((a, b) => a[0] - b[0]);
      let outSum = 0;
      for (let j = 0; j < items.length; j += 1) outSum += items[j]![1].sumW;
      for (let j = 0; j < items.length; j += 1) {
        const [nbr, info] = items[j]!;
        csrColIdx[cursor] = nbr;
        csrRawW[cursor] = info.sumW;
        csrNormW[cursor] = outSum > 0 ? info.sumW / outSum : 0;
        csrEdgeIdx[cursor] = info.bestEdge;
        cursor += 1;
      }
    }
    csrRowPtr[n] = cursor;

    this.nodes = indexedNodes;
    this.edgeIds = edgeIds;
    this.csrRowPtr = csrRowPtr;
    this.csrColIdx = csrColIdx;
    this.csrNormW = csrNormW;
    this.csrRawW = csrRawW;
    this.csrEdgeIdx = csrEdgeIdx;
    this.vocab = vocab;
    this.termToId = termToId;
    this.postings = postings;
    this.idf = idf;
    this.linkIdf = linkIdf;
    this.avgDocLen = avgDocLen;
  }

  private nodeRecency(node: TsIndexedNode, nowMs: number): number {
    const now = sanitizeTs(nowMs);
    const anchor =
      node.lastRecalledAt !== undefined && node.lastRecalledAt > node.updatedAt
        ? node.lastRecalledAt
        : node.updatedAt;
    const ageSec = Math.max(0, (now - anchor) / 1000);
    const halfLife =
      ASSISTANT_MEMORY_LIMITS.halfLifeSec[node.temporalKind] ??
      ASSISTANT_MEMORY_LIMITS.halfLifeSec.understanding;
    const decay = Math.pow(2, -(ageSec / halfLife));
    return Number.isFinite(decay) ? clamp(decay, 0, 1) : 0;
  }

  private nodeAttentionAndTier(
    node: TsIndexedNode,
    nowMs: number,
  ): { recency: number; attention: number; tier: AssistantMemoryTier } {
    const recency = this.nodeRecency(node, nowMs);
    const linkTerm = Math.log(1 + Math.max(0, node.linkMass)) / Math.log(ATTENTION_LINK_NORM_BASE);
    const attention = clamp(
      ATTENTION_RECENCY_WEIGHT * recency + ATTENTION_LINK_WEIGHT * linkTerm,
      0,
      1,
    );
    const tier: AssistantMemoryTier =
      node.pinned || attention >= TIER_HOT_MIN
        ? "hot"
        : attention >= TIER_WARM_MIN
          ? "warm"
          : attention >= TIER_COLD_MIN
            ? "cold"
            : "dormant";
    return { recency, attention, tier };
  }

  computeAttention(nowMs: number): Map<string, MemoryMeshAttentionState> {
    const out = new Map<string, MemoryMeshAttentionState>();
    for (let i = 0; i < this.nodes.length; i += 1) {
      const node = this.nodes[i]!;
      const { attention, tier } = this.nodeAttentionAndTier(node, nowMs);
      out.set(node.id, { attention, tier });
    }
    return out;
  }

  search(query: string, opts: MemoryMeshQueryOptions = {}): MemoryMeshRawHit[] {
    const n = this.nodes.length;
    if (n === 0) return [];
    const limit = clamp(
      Math.floor(opts.limit ?? ASSISTANT_MEMORY_LIMITS.defaultSearchLimit),
      1,
      ASSISTANT_MEMORY_LIMITS.maxSearchLimit,
    );
    const nowMs = opts.nowMs ?? Date.now();
    const includeDormant = Boolean(opts.includeDormant);
    const includeDisputed = Boolean(opts.includeDisputed);

    const qTerms = tokenizeQuery(query);
    if (qTerms.size === 0) {
      const scored: Array<{ score: number; hop: 0; updatedAt: number; hit: MemoryMeshRawHit }> = [];
      for (let i = 0; i < n; i += 1) {
        const node = this.nodes[i]!;
        if (!includeDisputed && node.validity === "disputed") continue;
        const { recency, attention, tier } = this.nodeAttentionAndTier(node, nowMs);
        if (!includeDormant && tier === "dormant") continue;
        const pinBonus = node.pinned ? SCORE_PIN_BONUS : 0;
        const epistemic =
          (VALIDITY_MULT[node.validity] ?? 1) *
          (AUTHORITY_MULT[node.authority] ?? 1) *
          (CONFIDENCE_BASE_FACTOR + CONFIDENCE_SPAN_FACTOR * node.confidence);
        const score = (attention + pinBonus) * epistemic;
        scored.push({
          score,
          hop: 0,
          updatedAt: node.updatedAt,
          hit: {
            id: node.id,
            score,
            lexicalScore: 0,
            graphScore: 0,
            recencyScore: recency,
            hop: 0,
            viaNodeIds: [],
            viaEdgeIds: [],
            matchedTerms: [],
          },
        });
      }
      scored.sort(
        (a, b) =>
          cmpScoreDesc(a.score, b.score) ||
          a.hop - b.hop ||
          b.updatedAt - a.updatedAt ||
          cmpStr(a.hit.id, b.hit.id),
      );
      return scored.slice(0, limit).map((s) => s.hit);
    }

    const rawBm25 = new Float64Array(n);
    const matchedSurface: Array<Array<[number, number]>> = Array.from({ length: n }, () => []);
    const matchedDocs: number[] = [];

    const sortedQ = Array.from(qTerms.entries()).sort((a, b) => cmpStr(a[0], b[0]));
    for (let qi = 0; qi < sortedQ.length; qi += 1) {
      const [term, qW] = sortedQ[qi]!;
      const tid = this.termToId.get(term);
      if (tid === undefined) continue;
      const idfVal = this.idf[tid]!;
      if (idfVal <= 0) continue;
      const isSurface = !term.startsWith(CLUSTER_TOKEN_PREFIX);
      const pl = this.postings[tid]!;
      for (let pi = 0; pi < pl.length; pi += 1) {
        const [docIdx, tf] = pl[pi]!;
        const docLen = this.nodes[docIdx]!.docLen;
        const denom = tf + BM25_K1 * (1 - BM25_B + BM25_B * (docLen / this.avgDocLen));
        if (denom <= 0) continue;
        const contrib = (qW * idfVal * (tf * (BM25_K1 + 1))) / denom;
        if (contrib <= 0) continue;
        if (rawBm25[docIdx] === 0) matchedDocs.push(docIdx);
        rawBm25[docIdx] = rawBm25[docIdx]! + contrib;
        if (isSurface) matchedSurface[docIdx]!.push([contrib, tid]);
      }
    }

    if (matchedDocs.length === 0) return [];
    let maxBm25 = 0;
    for (let i = 0; i < matchedDocs.length; i += 1) {
      const v = rawBm25[matchedDocs[i]!]!;
      if (v > maxBm25) maxBm25 = v;
    }
    if (maxBm25 <= 0) return [];

    const lexicalNorm = new Float64Array(n);
    for (let i = 0; i < matchedDocs.length; i += 1) {
      const d = matchedDocs[i]!;
      lexicalNorm[d] = clamp(rawBm25[d]! / maxBm25, 0, 1);
    }

    const seedCandidates = matchedDocs
      .slice()
      .sort(
        (a, b) =>
          cmpScoreDesc(rawBm25[a]!, rawBm25[b]!) || cmpStr(this.nodes[a]!.id, this.nodes[b]!.id),
      )
      .slice(0, PPR_SEED_TOP_K);

    let seedSum = 0;
    for (let i = 0; i < seedCandidates.length; i += 1) seedSum += rawBm25[seedCandidates[i]!]!;
    const p = new Float64Array(n);
    if (seedSum > 0) {
      for (let i = 0; i < seedCandidates.length; i += 1) {
        const d = seedCandidates[i]!;
        p[d] = rawBm25[d]! / seedSum;
      }
    }

    let r = new Float64Array(p);
    let next = new Float64Array(n);
    for (let iter = 0; iter < PPR_MAX_ITERS; iter += 1) {
      let danglingMass = 0;
      for (let i = 0; i < n; i += 1) {
        next[i] = (1 - PPR_DAMPING) * p[i]!;
        if (this.csrRowPtr[i] === this.csrRowPtr[i + 1]) {
          danglingMass += r[i]!;
        }
      }
      if (danglingMass > 0) {
        const dMass = PPR_DAMPING * danglingMass;
        for (let si = 0; si < seedCandidates.length; si += 1) {
          const s = seedCandidates[si]!;
          next[s] = next[s]! + dMass * p[s]!;
        }
      }
      for (let u = 0; u < n; u += 1) {
        const ru = r[u]!;
        if (ru === 0) continue;
        const start = this.csrRowPtr[u]!;
        const end = this.csrRowPtr[u + 1]!;
        const scaled = PPR_DAMPING * ru;
        for (let k = start; k < end; k += 1) {
          const v = this.csrColIdx[k]!;
          next[v] = next[v]! + scaled * this.csrNormW[k]!;
        }
      }
      let diff = 0;
      for (let i = 0; i < n; i += 1) diff += Math.abs(next[i]! - r[i]!);
      const tmp = r;
      r = next;
      next = tmp;
      if (diff < PPR_CONVERGENCE_EPS) break;
    }

    const prop = new Float64Array(n);
    let maxProp = 0;
    for (let i = 0; i < n; i += 1) {
      const v = Math.max(0, r[i]! - (1 - PPR_DAMPING) * p[i]!);
      prop[i] = v;
      if (v > maxProp) maxProp = v;
    }

    const isLexical = new Uint8Array(n);
    for (let i = 0; i < matchedDocs.length; i += 1) isLexical[matchedDocs[i]!] = 1;

    const hop1 = new Array<{ strength: number; u: number; e: number } | undefined>(n);
    const hop1Nodes: number[] = [];
    for (let si = 0; si < seedCandidates.length; si += 1) {
      const u = seedCandidates[si]!;
      const uLex = lexicalNorm[u]!;
      const start = this.csrRowPtr[u]!;
      const end = this.csrRowPtr[u + 1]!;
      for (let k = start; k < end; k += 1) {
        const v = this.csrColIdx[k]!;
        if (isLexical[v]) continue;
        const strength = uLex * this.csrRawW[k]!;
        const eIdx = this.csrEdgeIdx[k]!;
        const prev = hop1[v];
        if (!prev) {
          hop1[v] = { strength, u, e: eIdx };
          hop1Nodes.push(v);
        } else if (
          strength > prev.strength ||
          (Math.abs(strength - prev.strength) <= Number.EPSILON &&
            (cmpStr(this.nodes[u]!.id, this.nodes[prev.u]!.id) < 0 ||
              (u === prev.u && cmpStr(this.edgeIds[eIdx]!, this.edgeIds[prev.e]!) < 0)))
        ) {
          hop1[v] = { strength, u, e: eIdx };
        }
      }
    }
    hop1Nodes.sort((a, b) => a - b);

    const hop2 = new Array<
      { strength: number; u: number; v: number; e1: number; e2: number } | undefined
    >(n);
    const hop2Nodes: number[] = [];
    for (let hi = 0; hi < hop1Nodes.length; hi += 1) {
      const v = hop1Nodes[hi]!;
      const h1 = hop1[v];
      if (!h1) continue;
      const start = this.csrRowPtr[v]!;
      const end = this.csrRowPtr[v + 1]!;
      for (let k = start; k < end; k += 1) {
        const w = this.csrColIdx[k]!;
        if (isLexical[w] || hop1[w]) continue;
        const strength = h1.strength * this.csrRawW[k]!;
        const e2Idx = this.csrEdgeIdx[k]!;
        const prev = hop2[w];
        if (!prev) {
          hop2[w] = { strength, u: h1.u, v, e1: h1.e, e2: e2Idx };
          hop2Nodes.push(w);
        } else if (
          strength > prev.strength ||
          (Math.abs(strength - prev.strength) <= Number.EPSILON &&
            (cmpStr(this.nodes[h1.u]!.id, this.nodes[prev.u]!.id) ||
              cmpStr(this.nodes[v]!.id, this.nodes[prev.v]!.id) ||
              cmpStr(this.edgeIds[h1.e]!, this.edgeIds[prev.e1]!) ||
              cmpStr(this.edgeIds[e2Idx]!, this.edgeIds[prev.e2]!)) < 0)
        ) {
          hop2[w] = { strength, u: h1.u, v, e1: h1.e, e2: e2Idx };
        }
      }
    }

    const candidates = [...matchedDocs, ...hop1Nodes, ...hop2Nodes];
    const scored: Array<{ score: number; hop: 0 | 1 | 2; updatedAt: number; hit: MemoryMeshRawHit }> = [];

    for (let ci = 0; ci < candidates.length; ci += 1) {
      const idx = candidates[ci]!;
      const node = this.nodes[idx]!;
      if (!includeDisputed && node.validity === "disputed") continue;
      const { recency, tier } = this.nodeAttentionAndTier(node, nowMs);
      if (!includeDormant && tier === "dormant") continue;

      const lex = lexicalNorm[idx]!;
      const graph = maxProp > 0 ? clamp(prop[idx]! / maxProp, 0, 1) : 0;

      let hop: 0 | 1 | 2;
      let viaNodeIds: string[];
      let viaEdgeIds: string[];
      if (isLexical[idx]) {
        hop = 0;
        viaNodeIds = [];
        viaEdgeIds = [];
      } else if (hop1[idx]) {
        if (graph <= 0) continue;
        const h1 = hop1[idx]!;
        hop = 1;
        viaNodeIds = [this.nodes[h1.u]!.id];
        viaEdgeIds = [this.edgeIds[h1.e]!];
      } else if (hop2[idx]) {
        if (graph <= 0) continue;
        const h2 = hop2[idx]!;
        hop = 2;
        viaNodeIds = [this.nodes[h2.u]!.id, this.nodes[h2.v]!.id];
        viaEdgeIds = [this.edgeIds[h2.e1]!, this.edgeIds[h2.e2]!];
      } else {
        continue;
      }

      const pinBonus = node.pinned ? SCORE_PIN_BONUS : 0;
      const baseScore =
        SCORE_WEIGHT_LEXICAL * lex +
        SCORE_WEIGHT_GRAPH * graph +
        SCORE_WEIGHT_RECENCY * recency +
        pinBonus;
      const epistemic =
        (VALIDITY_MULT[node.validity] ?? 1) *
        (AUTHORITY_MULT[node.authority] ?? 1) *
        (CONFIDENCE_BASE_FACTOR + CONFIDENCE_SPAN_FACTOR * node.confidence);
      const finalScore = baseScore * epistemic;

      const termsForDoc = matchedSurface[idx]!.slice().sort(
        (a, b) => b[0] - a[0] || cmpStr(this.vocab[a[1]]!, this.vocab[b[1]]!),
      );
      const matchedTerms: string[] = [];
      const seenT = new Set<number>();
      for (let ti = 0; ti < termsForDoc.length; ti += 1) {
        const tid = termsForDoc[ti]![1];
        if (!seenT.has(tid)) {
          seenT.add(tid);
          matchedTerms.push(this.vocab[tid]!);
          if (matchedTerms.length >= MAX_MATCHED_TERMS) break;
        }
      }

      scored.push({
        score: finalScore,
        hop,
        updatedAt: node.updatedAt,
        hit: {
          id: node.id,
          score: finalScore,
          lexicalScore: lex,
          graphScore: graph,
          recencyScore: recency,
          hop,
          viaNodeIds,
          viaEdgeIds,
          matchedTerms,
        },
      });
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        a.hop - b.hop ||
        b.updatedAt - a.updatedAt ||
        cmpStr(a.hit.id, b.hit.id),
    );
    return scored.slice(0, limit).map((s) => s.hit);
  }

  suggestAutoLinks(
    candidate: MemoryMeshNodeInput,
    maxLinks: number = ASSISTANT_MEMORY_LIMITS.maxAutoLinksPerWrite,
  ): MemoryMeshAutoLinkSuggestion[] {
    const cap = clamp(Math.floor(maxLinks), 1, MAX_AUTO_LINKS_CAP);
    if (this.nodes.length === 0) return [];
    const candTf = tokenizeNode(candidate);
    if (candTf.size === 0) return [];

    const n = this.nodes.length;
    const unseenIdf = 1 + Math.max(0, Math.log((n + 1) / 2));
    const candTerms: Array<[number, number, boolean]> = [];
    let candSqNorm = 0;

    const sortedCand = Array.from(candTf.entries()).sort((a, b) => cmpStr(a[0], b[0]));
    for (let i = 0; i < sortedCand.length; i += 1) {
      const [term, tf] = sortedCand[i]!;
      const tid = this.termToId.get(term);
      if (tid !== undefined) {
        const idfVal = this.linkIdf[tid]!;
        if (idfVal <= 0) continue;
        const w = tf * idfVal;
        candSqNorm += w * w;
        candTerms.push([tid, w, !term.startsWith(CLUSTER_TOKEN_PREFIX)]);
      } else {
        const w = tf * unseenIdf;
        candSqNorm += w * w;
      }
    }
    const candNorm = Math.sqrt(candSqNorm);
    if (candNorm <= 0 || candTerms.length === 0) return [];

    const dotScores = new Map<number, number>();
    const sharedSurface = new Map<number, Array<[number, number]>>();
    const strongCounts = new Map<number, number>();
    const uniCounts = new Map<number, number>();

    for (let ci = 0; ci < candTerms.length; ci += 1) {
      const [tid, candW, isSurface] = candTerms[ci]!;
      const idfVal = this.linkIdf[tid]!;
      const termStr = this.vocab[tid]!;
      const isStrong = isSurface && Array.from(termStr).length >= 2;
      const pl = this.postings[tid]!;
      for (let pi = 0; pi < pl.length; pi += 1) {
        const [docIdx, docTf] = pl[pi]!;
        const doc = this.nodes[docIdx]!;
        if (doc.id === candidate.id || doc.validity === "historical") continue;
        const contrib = candW * (docTf * idfVal);
        dotScores.set(docIdx, (dotScores.get(docIdx) ?? 0) + contrib);
        if (isSurface) {
          let arr = sharedSurface.get(docIdx);
          if (!arr) {
            arr = [];
            sharedSurface.set(docIdx, arr);
          }
          arr.push([contrib, tid]);
          if (isStrong) {
            strongCounts.set(docIdx, (strongCounts.get(docIdx) ?? 0) + 1);
          } else {
            uniCounts.set(docIdx, (uniCounts.get(docIdx) ?? 0) + 1);
          }
        }
      }
    }

    const suggestions: MemoryMeshAutoLinkSuggestion[] = [];
    for (const [docIdx, dot] of dotScores) {
      const docNorm = this.nodes[docIdx]!.idfVecNorm;
      if (docNorm <= 0) continue;
      const cosine = clamp(dot / (candNorm * docNorm), 0, 1);
      const strongHits = strongCounts.get(docIdx) ?? 0;
      const uniHits = uniCounts.get(docIdx) ?? 0;
      const passes =
        (strongHits >= 2 && cosine >= AUTO_LINK_MIN_SCORE_MULTI_STRONG) ||
        (strongHits === 1 && cosine >= AUTO_LINK_MIN_SCORE_SINGLE_STRONG) ||
        (strongHits === 0 && uniHits >= 2 && cosine >= AUTO_LINK_MIN_SCORE_UNIGRAM_ONLY);
      if (!passes) continue;

      const scaled = clamp(cosine * AUTO_LINK_COSINE_GAIN, 0, 1);
      const weight = clamp(
        AUTO_LINK_WEIGHT_MIN + scaled * AUTO_LINK_WEIGHT_SPAN,
        AUTO_LINK_WEIGHT_MIN,
        AUTO_LINK_WEIGHT_MAX,
      );

      const terms = (sharedSurface.get(docIdx) ?? []).sort(
        (a, b) => b[0] - a[0] || cmpStr(this.vocab[a[1]]!, this.vocab[b[1]]!),
      );
      const sharedTerms: string[] = [];
      const seen = new Set<number>();
      for (let ti = 0; ti < terms.length; ti += 1) {
        const tid = terms[ti]![1];
        if (!seen.has(tid)) {
          seen.add(tid);
          sharedTerms.push(this.vocab[tid]!);
          if (sharedTerms.length >= MAX_SHARED_TERMS) break;
        }
      }

      suggestions.push({
        targetId: this.nodes[docIdx]!.id,
        relation: "related",
        weight,
        sharedTerms,
      });
    }

    suggestions.sort((a, b) => b.weight - a.weight || cmpStr(a.targetId, b.targetId));
    return suggestions.slice(0, cap);
  }
}

// ---------------------------------------------------------------------------
// Public MemoryMeshEngine (locked cross-worker contract)
// ---------------------------------------------------------------------------

export class MemoryMeshEngine {
  readonly backend: "rust-wasm" | "ts-fallback";
  indexBuildMs = 0;
  lastQueryMs = 0;

  private readonly wasm: MemoryMeshWasmExports | null;
  private readonly fallback: TsMemoryMeshFallback | null;

  constructor(opts?: { forceFallback?: boolean }) {
    const wasmInst = opts?.forceFallback ? null : instantiateWasm();
    if (wasmInst) {
      this.backend = "rust-wasm";
      this.wasm = wasmInst;
      this.fallback = null;
    } else {
      this.backend = "ts-fallback";
      this.wasm = null;
      this.fallback = new TsMemoryMeshFallback();
    }
  }

  private withWasmInput<T>(payload: Uint8Array, fn: (ptr: number, len: number) => T): T {
    const wasm = this.wasm!;
    const len = payload.byteLength;
    const ptr = len > 0 ? wasm.alloc(len) >>> 0 : 0;
    if (len > 0 && ptr === 0) {
      throw new Error("memory-mesh wasm alloc failed");
    }
    try {
      if (len > 0) {
        new Uint8Array(wasm.memory.buffer, ptr, len).set(payload);
      }
      return fn(ptr, len);
    } finally {
      if (len > 0 && ptr !== 0) {
        wasm.dealloc(ptr, len);
      }
    }
  }

  private decodePackedOutput<T>(packed: bigint, decode: (reader: BinReader) => T, empty: T): T {
    const wasm = this.wasm!;
    const ptr = Number((packed >> 32n) & 0xffffffffn);
    const len = Number(packed & 0xffffffffn);
    if (ptr === 0 || len === 0) return empty;
    try {
      const slice = new Uint8Array(wasm.memory.buffer, ptr, len).slice();
      return decode(new BinReader(slice));
    } finally {
      wasm.dealloc(ptr, len);
    }
  }

  sync(nodes: readonly MemoryMeshNodeInput[], edges: readonly MemoryMeshEdgeInput[]): void {
    const t0 = performance.now();
    if (this.wasm) {
      const estCap = 16 + nodes.length * 160 + edges.length * 48;
      const w = new BinWriter(estCap);
      w.writeU32(nodes.length);
      for (let i = 0; i < nodes.length; i += 1) {
        w.writeNode(nodes[i]!);
      }
      w.writeU32(edges.length);
      for (let i = 0; i < edges.length; i += 1) {
        const e = edges[i]!;
        w.writeString(e.id);
        w.writeString(e.sourceId);
        w.writeString(e.targetId);
        w.writeU8(EDGE_RELATION_CODE[e.relation] ?? EDGE_RELATION_CODE.related);
        w.writeF64(e.weight);
      }
      const rc = this.withWasmInput(w.finish(), (ptr, len) => this.wasm!.sync_graph(ptr, len));
      if (rc !== 0) {
        throw new Error(`memory-mesh wasm sync_graph failed (code ${rc})`);
      }
    } else {
      this.fallback!.sync(nodes, edges);
    }
    this.indexBuildMs = Math.round((performance.now() - t0) * 1000) / 1000;
  }

  search(query: string, opts?: MemoryMeshQueryOptions): MemoryMeshRawHit[] {
    const t0 = performance.now();
    let hits: MemoryMeshRawHit[];
    if (this.wasm) {
      const limit = clamp(
        Math.floor(opts?.limit ?? ASSISTANT_MEMORY_LIMITS.defaultSearchLimit),
        1,
        ASSISTANT_MEMORY_LIMITS.maxSearchLimit,
      );
      const nowMs = opts?.nowMs ?? Date.now();
      const flags = (opts?.includeDormant ? 0x01 : 0) | (opts?.includeDisputed ? 0x02 : 0);
      const w = new BinWriter(32 + query.length * 3);
      w.writeString(query);
      w.writeU32(limit);
      w.writeF64(nowMs);
      w.writeU8(flags);
      const packed = this.withWasmInput(w.finish(), (ptr, len) =>
        this.wasm!.search_graph(ptr, len),
      );
      hits = this.decodePackedOutput(
        packed,
        (r) => {
          const count = r.readU32();
          const out = new Array<MemoryMeshRawHit>(count);
          for (let i = 0; i < count; i += 1) {
            const id = r.readString();
            const score = r.readF64();
            const lexicalScore = r.readF64();
            const graphScore = r.readF64();
            const recencyScore = r.readF64();
            const hopRaw = r.readU8();
            const hop: 0 | 1 | 2 = hopRaw === 1 ? 1 : hopRaw === 2 ? 2 : 0;
            const viaNodeIds = r.readStringList();
            const viaEdgeIds = r.readStringList();
            const matchedTerms = r.readStringList();
            out[i] = {
              id,
              score,
              lexicalScore,
              graphScore,
              recencyScore,
              hop,
              viaNodeIds,
              viaEdgeIds,
              matchedTerms,
            };
          }
          return out;
        },
        [],
      );
    } else {
      hits = this.fallback!.search(query, opts);
    }
    this.lastQueryMs = Math.round((performance.now() - t0) * 1000) / 1000;
    return hits;
  }

  computeAttention(nowMs: number): Map<string, MemoryMeshAttentionState> {
    if (this.wasm) {
      const packed = this.wasm.compute_attention(nowMs);
      return this.decodePackedOutput(
        packed,
        (r) => {
          const count = r.readU32();
          const map = new Map<string, MemoryMeshAttentionState>();
          for (let i = 0; i < count; i += 1) {
            const id = r.readString();
            const attention = r.readF64();
            const tierCode = r.readU8();
            const tier = TIER_FROM_CODE[tierCode] ?? "dormant";
            map.set(id, { attention, tier });
          }
          return map;
        },
        new Map(),
      );
    }
    return this.fallback!.computeAttention(nowMs);
  }

  suggestAutoLinks(
    candidate: MemoryMeshNodeInput,
    maxLinks: number = ASSISTANT_MEMORY_LIMITS.maxAutoLinksPerWrite,
  ): MemoryMeshAutoLinkSuggestion[] {
    if (this.wasm) {
      const cap = clamp(Math.floor(maxLinks), 1, MAX_AUTO_LINKS_CAP);
      const w = new BinWriter(512);
      w.writeU32(cap);
      w.writeNode(candidate);
      const packed = this.withWasmInput(w.finish(), (ptr, len) =>
        this.wasm!.suggest_links(ptr, len),
      );
      return this.decodePackedOutput(
        packed,
        (r) => {
          const count = r.readU32();
          const out = new Array<MemoryMeshAutoLinkSuggestion>(count);
          for (let i = 0; i < count; i += 1) {
            const targetId = r.readString();
            const weight = r.readF64();
            const sharedTerms = r.readStringList();
            out[i] = { targetId, relation: "related", weight, sharedTerms };
          }
          return out;
        },
        [],
      );
    }
    return this.fallback!.suggestAutoLinks(candidate, maxLinks);
  }
}
