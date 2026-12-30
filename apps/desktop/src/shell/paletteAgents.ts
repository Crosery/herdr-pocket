import type { Agent, Device } from "@herdr-pocket/protocol";
import { GROUP_RANK, homeFolder, lastChange, listGroup, shortAgo, type ListGroup } from "./agentInfo";
import {
  fzfScoreMultiToken,
  hasCjkChars,
  isCjkCharCode,
  PALETTE_SEARCH_TIMINGS,
  parsePaletteQuery,
  type FuzzyField,
} from "./fuzzySearch";
import { formatSidebarAgentRow } from "./sidebarAgentRow";
import { formatCompactDeviceBadge, type CompactDeviceBadge } from "./sidebarTopology";

/** Palette group titles per live status, in the sidebar's order. */
export const PALETTE_STATUS_GROUP: Record<ListGroup, string> = {
  blocked: "待处理",
  working: "运行中",
  done: "已完成",
  idle: "空闲",
  offline: "离线",
};

export const PALETTE_TAB_GROUP = "标签";
export const PALETTE_CONTENT_GROUP = "会话内容";
export const PALETTE_FILE_GROUP = "工作区文件";

export const PALETTE_FIELD_WEIGHTS = {
  LABEL: 1.6,
  HINT: 1.25,
  SPACE: 1.2,
  PATH: 1.15,
  HARNESS: 1.1,
  HOST: 1.05,
  STATUS: 1.0,
  TERMS: 0.95,
  META: 0.9,
} as const;

export const PALETTE_INDEX_LIMITS = {
  MAX_TODOS: 16,
  MAX_PROCESSES: 16,
  MAX_PORTS: 12,
  MAX_ITEM_CHARS: 120,
} as const;

export const PALETTE_DEDUP_CONFIG = {
  DEFAULT_MAX_CONTENT_HITS: 30,
  DEFAULT_MAX_FILE_HITS: 30,
  MIN_SNIPPET_OVERLAP_CHARS: 18,
  SNIPPET_KEY_PREFIX_CHARS: 96,
} as const;

/** Maximum ranked rows returned by `rankPaletteItems` so 10k+ agent workspaces stay sub-frame per keystroke. */
export const MAX_PALETTE_RESULTS = 200;

export type PaletteSearchScope = "all" | "agent" | "content" | "files";
export type PaletteDeepSearchScope = "all" | "content" | "files";

/** What an Agent row of the palette shows, matching the left sidebar list. */
export interface PaletteAgentMeta {
  agentKey: string;
  harness: string;
  isShell: boolean;
  status: ListGroup;
  statusLabel: string;
  title: string;
  ageLabel: string;
  device: CompactDeviceBadge;
  spaceName: string | null;
  /** `第N页` when the agent sits in a known workspace page. */
  pageLabel: string | null;
  /** Short folder tail (`~/w/app` → `w/app`) for shells, or when the title alone is ambiguous. */
  cwdTail: string | null;
}

export interface PaletteAgentEntry {
  id: string;
  group: string;
  meta: PaletteAgentMeta;
  /** Everything the query can match: title, space, host, vendor, cwd, status, model, thinking, todos, processes. */
  terms: string;
}

export interface PaletteContentHit {
  id: string;
  agentKey?: string;
  deviceId: string;
  deviceLabel: string;
  isLocal: boolean;
  sessionKey: string;
  harness: string;
  title: string;
  spaceName?: string | null;
  cwd?: string;
  eventId?: string;
  eventKind?: string;
  snippet: string;
  ts?: number;
  score: number;
  source: "cache" | "live" | "uniflo";
  run: () => void;
}

export interface PaletteFileHit {
  id: string;
  deviceId: string;
  deviceLabel: string;
  isLocal: boolean;
  agentKey?: string;
  path: string;
  relPath: string;
  cwd?: string;
  score: number;
  run: () => void;
}

export interface PaletteDeepSearchResult {
  contentHits: PaletteContentHit[];
  fileHits: PaletteFileHit[];
  elapsedMs?: number;
  engine?: string;
  partial?: boolean;
}

interface AgentRuntimeTodoLike {
  text?: unknown;
  content?: unknown;
  title?: unknown;
  subject?: unknown;
  label?: unknown;
}

interface AgentRuntimeProcessLike {
  name?: unknown;
  command?: unknown;
  cmd?: unknown;
  title?: unknown;
}

type AgentWithOptionalRuntime = Omit<Agent, "runtime"> & {
  runtime?: {
    todoList?: {
      items?: ReadonlyArray<string | AgentRuntimeTodoLike>;
    };
    processes?: ReadonlyArray<string | AgentRuntimeProcessLike>;
  };
};

function clipTerm(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const cleaned = value.replace(/\s+/g, " ").trim();
  if (!cleaned) return null;
  return cleaned.length > PALETTE_INDEX_LIMITS.MAX_ITEM_CHARS
    ? cleaned.slice(0, PALETTE_INDEX_LIMITS.MAX_ITEM_CHARS)
    : cleaned;
}

function extractRuntimeTerms(a: Agent): string[] {
  const out: string[] = [];
  const runtime = (a as AgentWithOptionalRuntime).runtime;
  const todos = runtime?.todoList?.items;
  if (Array.isArray(todos)) {
    const cap = Math.min(todos.length, PALETTE_INDEX_LIMITS.MAX_TODOS);
    for (let i = 0; i < cap; i++) {
      const item = todos[i];
      if (typeof item === "string") {
        const t = clipTerm(item);
        if (t) out.push(t);
      } else if (item && typeof item === "object") {
        const t =
          clipTerm(item.text) ??
          clipTerm(item.content) ??
          clipTerm(item.title) ??
          clipTerm(item.subject) ??
          clipTerm(item.label);
        if (t) out.push(t);
      }
    }
  }
  const procs = runtime?.processes;
  if (Array.isArray(procs)) {
    const cap = Math.min(procs.length, PALETTE_INDEX_LIMITS.MAX_PROCESSES);
    for (let i = 0; i < cap; i++) {
      const proc = procs[i];
      if (typeof proc === "string") {
        const p = clipTerm(proc);
        if (p) out.push(p);
      } else if (proc && typeof proc === "object") {
        const name = clipTerm(proc.name) ?? clipTerm(proc.title);
        const cmd = clipTerm(proc.command) ?? clipTerm(proc.cmd);
        if (name) out.push(name);
        if (cmd && cmd !== name) out.push(cmd);
      }
    }
  }
  if (Array.isArray(a.listeningPorts)) {
    const cap = Math.min(a.listeningPorts.length, PALETTE_INDEX_LIMITS.MAX_PORTS);
    for (let i = 0; i < cap; i++) {
      const lp = a.listeningPorts[i]!;
      const pname = clipTerm(lp.processName);
      if (pname) out.push(pname);
      const ptitle = clipTerm(lp.title);
      if (ptitle) out.push(ptitle);
      if (typeof lp.port === "number" && lp.port > 0) out.push(`:${lp.port}`);
    }
  }
  return out;
}

/** Last `segments` parts of a folder path, home written as `~`. */
export function cwdTail(cwd: string | undefined | null, segments = 2): string | null {
  const p = homeFolder(cwd ?? "").replace(/[\\/]+$/, "");
  if (!p) return null;
  if (p === "~") return "~";
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return p.startsWith("/") ? "/" : null;
  return parts.slice(-segments).join("/");
}

/**
 * Builds the palette's Agent rows: sorted blocked → working → done → idle → offline, newest change
 * first inside a group, with the same title, age, computer chip and page badge as the sidebar.
 */
export function buildPaletteAgentEntries(
  agents: readonly Agent[],
  devices: Record<string, Device>,
  opts: { localHostId?: string | null; now?: number; pageNumberOf?: (a: Agent) => number | null } = {},
): PaletteAgentEntry[] {
  const now = opts.now ?? Date.now();
  const sorted = [...agents].sort(
    (x, y) => GROUP_RANK[listGroup(x, devices)] - GROUP_RANK[listGroup(y, devices)] || lastChange(y) - lastChange(x),
  );
  // Titles that repeat (several `zsh`) get their cwd tail so they stay distinguishable.
  const titleCount = new Map<string, number>();
  const rows = sorted.map((a) => {
    const { primary, secondary } = formatSidebarAgentRow(a, { showMachine: false });
    titleCount.set(primary, (titleCount.get(primary) ?? 0) + 1);
    return { a, primary, space: secondary };
  });
  return rows.map(({ a, primary, space }) => {
    const status = listGroup(a, devices);
    const statusLabel = PALETTE_STATUS_GROUP[status];
    const device = formatCompactDeviceBadge(a.deviceId, devices, opts.localHostId);
    const page = opts.pageNumberOf?.(a) ?? null;
    const tail = a.isShell || (titleCount.get(primary) ?? 0) > 1 ? cwdTail(a.cwd) : null;
    const meta: PaletteAgentMeta = {
      agentKey: a.key,
      harness: a.harness,
      isShell: Boolean(a.isShell),
      status,
      statusLabel,
      title: primary,
      ageLabel: shortAgo(lastChange(a), now),
      device,
      spaceName: space,
      pageLabel: page !== null && page > 0 ? `第${page}页` : null,
      cwdTail: tail,
    };
    const terms = [
      primary,
      space,
      device.label,
      device.fullLabel,
      devices[a.deviceId]?.name,
      a.harness,
      a.isShell ? "shell 终端" : null,
      a.cwd,
      homeFolder(a.cwd),
      statusLabel,
      status === "blocked" ? "需要你" : null,
      meta.pageLabel,
      clipTerm(a.model),
      clipTerm(a.thinkingLevel),
      ...extractRuntimeTerms(a),
    ]
      .filter((v): v is string => Boolean(v))
      .join(" ");
    return { id: `agent:${a.key}`, group: statusLabel, meta, terms };
  });
}

/** Lower-cased words of a query; every word must match (`本机 zsh`, `运行中 codex`). */
export function paletteQueryWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function paletteMatches(haystack: string, words: readonly string[]): boolean {
  if (!words.length) return true;
  const h = haystack.toLowerCase();
  return words.every((w) => h.includes(w));
}

export interface FilterablePaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  terms?: string;
  kind?: "agent" | "tab" | "command";
  agent?: PaletteAgentMeta;
}

export interface RankedPaletteItem<T extends FilterablePaletteItem> {
  item: T;
  score: number;
  labelPositions: number[];
  hintPositions: number[];
  spacePositions: number[];
  cwdPositions: number[];
}

const FIXED_FIELD_INDEX = {
  LABEL: 0,
  HINT: 1,
  SPACE: 2,
  CWD: 3,
} as const;

function looksLikePathToken(token: string): boolean {
  return token.includes("/") || token.includes("\\") || token.startsWith("~");
}

function buildItemFields(item: FilterablePaletteItem): FuzzyField[] {
  const hasStructuredAgent = Boolean(item.agent);
  const isTab = item.kind === "tab";
  const labelTag = hasStructuredAgent ? "agent" : isTab ? "title" : undefined;
  const hintTag = hasStructuredAgent || isTab ? "path" : undefined;

  const fields: FuzzyField[] = [
    { text: item.label, weight: PALETTE_FIELD_WEIGHTS.LABEL, tag: labelTag },
    { text: item.hint ?? "", weight: PALETTE_FIELD_WEIGHTS.HINT, tag: hintTag },
    { text: item.agent?.spaceName ?? "", weight: PALETTE_FIELD_WEIGHTS.SPACE, tag: hasStructuredAgent ? "agent" : undefined },
    { text: item.agent?.cwdTail ?? "", weight: PALETTE_FIELD_WEIGHTS.PATH, tag: hasStructuredAgent ? "path" : undefined },
  ];

  const seen = new Set<string>();
  if (item.label) seen.add(item.label);
  if (item.hint) seen.add(item.hint);

  if (item.agent) {
    if (item.agent.spaceName) seen.add(item.agent.spaceName);
    if (item.agent.cwdTail) seen.add(item.agent.cwdTail);

    if (item.agent.device.label) {
      fields.push({ text: item.agent.device.label, weight: PALETTE_FIELD_WEIGHTS.HOST, tag: "host" });
      seen.add(item.agent.device.label);
    }
    if (item.agent.device.fullLabel && !seen.has(item.agent.device.fullLabel)) {
      fields.push({ text: item.agent.device.fullLabel, weight: PALETTE_FIELD_WEIGHTS.HOST, tag: "host" });
      seen.add(item.agent.device.fullLabel);
    }
    if (item.agent.harness && !seen.has(item.agent.harness)) {
      fields.push({ text: item.agent.harness, weight: PALETTE_FIELD_WEIGHTS.HARNESS, tag: "agent" });
      seen.add(item.agent.harness);
    }
    if (item.agent.statusLabel && !seen.has(item.agent.statusLabel)) {
      fields.push({ text: item.agent.statusLabel, weight: PALETTE_FIELD_WEIGHTS.STATUS, tag: "agent" });
      seen.add(item.agent.statusLabel);
    }
    if (item.agent.pageLabel && !seen.has(item.agent.pageLabel)) {
      fields.push({ text: item.agent.pageLabel, weight: PALETTE_FIELD_WEIGHTS.META, tag: "agent" });
      seen.add(item.agent.pageLabel);
    }
  }

  if (item.terms) {
    const parts = item.terms.trim().split(/\s+/);
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (!part || seen.has(part)) continue;
      seen.add(part);
      const isPath = looksLikePathToken(part);
      fields.push({
        text: part,
        weight: isPath ? PALETTE_FIELD_WEIGHTS.PATH : PALETTE_FIELD_WEIGHTS.TERMS,
        tag: hasStructuredAgent ? (isPath ? "path" : "agent") : undefined,
      });
    }
  }

  return fields;
}

const ASCII_LOWER_A = 97;
const ASCII_LOWER_Z = 122;
const ALL_ASCII_LETTERS_MASK = (1 << 26) - 1;
const MAX_PINYIN_BIT_CACHE = 4_096;

const PINYIN_INITIAL_BOUNDARIES: ReadonlyArray<readonly [number, string]> = [
  [1 << 0, "阿"], // a
  [1 << 1, "八"], // b
  [1 << 2, "嚓"], // c
  [1 << 3, "哒"], // d
  [1 << 4, "妸"], // e
  [1 << 5, "发"], // f
  [1 << 6, "旮"], // g
  [1 << 7, "哈"], // h
  [1 << 9, "讥"], // j
  [1 << 10, "咔"], // k
  [1 << 11, "垃"], // l
  [1 << 12, "妈"], // m
  [1 << 13, "拿"], // n
  [1 << 14, "喔"], // o
  [1 << 15, "妑"], // p
  [1 << 16, "七"], // q
  [1 << 17, "呥"], // r
  [1 << 18, "撒"], // s
  [1 << 19, "他"], // t
  [1 << 22, "屲"], // w
  [1 << 23, "夕"], // x
  [1 << 24, "丫"], // y
  [1 << 25, "帀"], // z
];

let palettePinyinCollator: Intl.Collator | null | undefined;
const pinyinBitCache = new Map<number, number>();

function getPalettePinyinCollator(): Intl.Collator | null {
  if (palettePinyinCollator !== undefined) return palettePinyinCollator;
  try {
    const collator = new Intl.Collator("zh-Hans-CN-u-co-pinyin");
    if (
      collator.compare("阿", "八") < 0 &&
      collator.compare("八", "嚓") < 0 &&
      collator.compare("夕", "丫") < 0
    ) {
      palettePinyinCollator = collator;
    } else {
      palettePinyinCollator = null;
    }
  } catch {
    palettePinyinCollator = null;
  }
  return palettePinyinCollator;
}

function cjkPinyinInitialBit(code: number): number {
  const cached = pinyinBitCache.get(code);
  if (cached !== undefined) return cached;
  const collator = getPalettePinyinCollator();
  if (!collator) return ALL_ASCII_LETTERS_MASK;
  const ch = String.fromCharCode(code);
  let bit = 0;
  if (collator.compare(ch, PINYIN_INITIAL_BOUNDARIES[0]![1]) >= 0) {
    let lo = 0;
    let hi = PINYIN_INITIAL_BOUNDARIES.length - 1;
    let best = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (collator.compare(ch, PINYIN_INITIAL_BOUNDARIES[mid]![1]) >= 0) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    bit = PINYIN_INITIAL_BOUNDARIES[best]![0];
  }
  if (pinyinBitCache.size >= MAX_PINYIN_BIT_CACHE) {
    pinyinBitCache.clear();
  }
  pinyinBitCache.set(code, bit);
  return bit;
}

interface CachedPaletteItemIndex {
  label: string;
  hint: string | undefined;
  terms: string | undefined;
  kind: FilterablePaletteItem["kind"];
  agent: PaletteAgentMeta | undefined;
  fields: FuzzyField[];
  combinedLower: string;
  asciiLetterMask: number;
  hasCjk: boolean;
  maxFieldLen: number;
  maxCjkFieldLen: number;
}

interface CachedPalettePoolIndex {
  length: number;
  firstItem: FilterablePaletteItem | undefined;
  lastItem: FilterablePaletteItem | undefined;
  allEntries: CachedPaletteItemIndex[];
  jumpItems: FilterablePaletteItem[];
  jumpEntries: CachedPaletteItemIndex[];
}

const paletteItemIndexCache = new WeakMap<FilterablePaletteItem, CachedPaletteItemIndex>();
const palettePoolIndexCache = new WeakMap<readonly FilterablePaletteItem[], CachedPalettePoolIndex>();

function getOrBuildItemIndex(item: FilterablePaletteItem): CachedPaletteItemIndex {
  const cached = paletteItemIndexCache.get(item);
  if (
    cached &&
    cached.label === item.label &&
    cached.hint === item.hint &&
    cached.terms === item.terms &&
    cached.kind === item.kind &&
    cached.agent === item.agent
  ) {
    return cached;
  }

  const fields = buildItemFields(item);
  let asciiLetterMask = 0;
  let hasCjk = false;
  let maxFieldLen = 0;
  let maxCjkFieldLen = 0;
  const lowerParts: string[] = [];

  for (let i = 0; i < fields.length; i++) {
    const text = fields[i]!.text;
    const len = text.length;
    if (len === 0) continue;
    if (len > maxFieldLen) maxFieldLen = len;
    const lower = text.toLowerCase();
    lowerParts.push(lower);
    let fieldHasCjk = false;
    for (let j = 0; j < lower.length; j++) {
      const code = lower.charCodeAt(j);
      if (code >= ASCII_LOWER_A && code <= ASCII_LOWER_Z) {
        asciiLetterMask |= 1 << (code - ASCII_LOWER_A);
      } else if (isCjkCharCode(code)) {
        fieldHasCjk = true;
        asciiLetterMask |= cjkPinyinInitialBit(code);
      }
    }
    if (fieldHasCjk) {
      hasCjk = true;
      if (len > maxCjkFieldLen) maxCjkFieldLen = len;
    }
  }

  const built: CachedPaletteItemIndex = {
    label: item.label,
    hint: item.hint,
    terms: item.terms,
    kind: item.kind,
    agent: item.agent,
    fields,
    combinedLower: lowerParts.join("\u0000"),
    asciiLetterMask,
    hasCjk,
    maxFieldLen,
    maxCjkFieldLen,
  };
  paletteItemIndexCache.set(item, built);
  return built;
}

function getOrBuildPoolIndex<T extends FilterablePaletteItem>(items: readonly T[]): CachedPalettePoolIndex {
  const firstItem = items[0];
  const lastItem = items.length > 0 ? items[items.length - 1] : undefined;
  const cached = palettePoolIndexCache.get(items);
  if (
    cached &&
    cached.length === items.length &&
    cached.firstItem === firstItem &&
    cached.lastItem === lastItem
  ) {
    return cached;
  }
  const allEntries = new Array<CachedPaletteItemIndex>(items.length);
  const jumpItems: FilterablePaletteItem[] = [];
  const jumpEntries: CachedPaletteItemIndex[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const entry = getOrBuildItemIndex(item);
    allEntries[i] = entry;
    if (item.kind === "agent" || item.kind === "tab") {
      jumpItems.push(item);
      jumpEntries.push(entry);
    }
  }
  const built: CachedPalettePoolIndex = {
    length: items.length,
    firstItem,
    lastItem,
    allEntries,
    jumpItems,
    jumpEntries,
  };
  palettePoolIndexCache.set(items, built);
  return built;
}

interface CompiledQueryTokenCheck {
  pLower: string;
  len: number;
  letterMask: number;
  pureAsciiLetters: boolean;
  firstChar: string;
  canFastFilter: boolean;
}

function compileQueryTokenChecks(tokens: readonly { pattern: string }[]): CompiledQueryTokenCheck[] {
  const checks: CompiledQueryTokenCheck[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const pattern = tokens[i]!.pattern;
    if (pattern.length === 0) continue;
    const pLower = pattern.toLowerCase();
    // Skip fast pre-filter on rare Unicode length-expanding lowercase (e.g. Turkish dotted capital İ).
    const canFastFilter = pLower.length === pattern.length;
    let letterMask = 0;
    let pureAsciiLetters = true;
    for (let j = 0; j < pLower.length; j++) {
      const code = pLower.charCodeAt(j);
      if (code >= ASCII_LOWER_A && code <= ASCII_LOWER_Z) {
        letterMask |= 1 << (code - ASCII_LOWER_A);
      } else {
        pureAsciiLetters = false;
      }
    }
    checks.push({
      pLower,
      len: pLower.length,
      letterMask,
      pureAsciiLetters,
      firstChar: pLower[0]!,
      canFastFilter,
    });
  }
  return checks;
}

function isSubsequenceInCombined(combinedLower: string, check: CompiledQueryTokenCheck): boolean {
  let pos = combinedLower.indexOf(check.firstChar);
  if (pos === -1) return false;
  const pLower = check.pLower;
  const m = check.len;
  if (m === 1) return true;
  const n = combinedLower.length;
  let pi = 1;
  let targetCode = pLower.charCodeAt(1);
  for (let ti = pos + 1; ti < n; ti++) {
    if (combinedLower.charCodeAt(ti) === targetCode) {
      pi += 1;
      if (pi === m) return true;
      targetCode = pLower.charCodeAt(pi);
    }
  }
  return false;
}

function passesItemPreFilter(entry: CachedPaletteItemIndex, checks: readonly CompiledQueryTokenCheck[]): boolean {
  for (let i = 0; i < checks.length; i++) {
    const check = checks[i]!;
    if (!check.canFastFilter) continue;
    if (check.len > entry.maxFieldLen) return false;
    if ((entry.asciiLetterMask & check.letterMask) !== check.letterMask) return false;
    if (!check.pureAsciiLetters || !entry.hasCjk || check.len > entry.maxCjkFieldLen) {
      if (!isSubsequenceInCombined(entry.combinedLower, check)) return false;
    }
  }
  return true;
}

interface HeapScoredItem<T extends FilterablePaletteItem> extends RankedPaletteItem<T> {
  originalIdx: number;
}

/** Returns true when `a` is strictly worse than `b` (min-heap root holds the worst retained top-K entry). */
function isWorseScored<T extends FilterablePaletteItem>(a: HeapScoredItem<T>, b: HeapScoredItem<T>): boolean {
  return a.score < b.score || (a.score === b.score && a.originalIdx > b.originalIdx);
}

function heapPush<T extends FilterablePaletteItem>(heap: HeapScoredItem<T>[], node: HeapScoredItem<T>): void {
  let idx = heap.length;
  heap.push(node);
  while (idx > 0) {
    const parent = (idx - 1) >> 1;
    if (!isWorseScored(node, heap[parent]!)) break;
    heap[idx] = heap[parent]!;
    idx = parent;
  }
  heap[idx] = node;
}

function heapReplaceRoot<T extends FilterablePaletteItem>(heap: HeapScoredItem<T>[], node: HeapScoredItem<T>): void {
  const len = heap.length;
  let idx = 0;
  while (true) {
    const left = (idx << 1) + 1;
    if (left >= len) break;
    const right = left + 1;
    let worstChild = left;
    if (right < len && isWorseScored(heap[right]!, heap[left]!)) {
      worstChild = right;
    }
    if (!isWorseScored(heap[worstChild]!, node)) break;
    heap[idx] = heap[worstChild]!;
    idx = worstChild;
  }
  heap[idx] = node;
}

/**
 * Ranks and filters palette rows with fzf-v2 multi-token scoring and highlight positions.
 * Empty queries preserve sidebar status-group order (and recent commands first in `command` mode).
 */
export function rankPaletteItems<T extends FilterablePaletteItem>(
  items: readonly T[],
  mode: "command" | "jump",
  query: string,
  recent: readonly string[] = [],
  limit = MAX_PALETTE_RESULTS,
): RankedPaletteItem<T>[] {
  const maxResults = Math.max(0, limit);
  if (maxResults === 0) return [];
  const trimmed = query.trim();

  if (!trimmed) {
    if (mode === "jump") {
      const out: RankedPaletteItem<T>[] = [];
      for (let i = 0; i < items.length && out.length < maxResults; i++) {
        const item = items[i]!;
        if (item.kind !== "agent" && item.kind !== "tab") continue;
        out.push({
          item,
          score: 0,
          labelPositions: [],
          hintPositions: [],
          spacePositions: [],
          cwdPositions: [],
        });
      }
      return out;
    }
    const out: RankedPaletteItem<T>[] = [];
    if (recent.length > 0) {
      const wanted = new Set(recent);
      const foundById = new Map<string, T>();
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        if (wanted.has(item.id) && item.kind !== "agent" && !foundById.has(item.id)) {
          foundById.set(item.id, item);
          if (foundById.size === wanted.size) break;
        }
      }
      for (let i = 0; i < recent.length && out.length < maxResults; i++) {
        const hit = foundById.get(recent[i]!);
        if (!hit) continue;
        out.push({
          item: { ...hit, group: "最近", id: `recent:${hit.id}` },
          score: 0,
          labelPositions: [],
          hintPositions: [],
          spacePositions: [],
          cwdPositions: [],
        });
      }
    }
    for (let i = 0; i < items.length && out.length < maxResults; i++) {
      out.push({
        item: items[i]!,
        score: 0,
        labelPositions: [],
        hintPositions: [],
        spacePositions: [],
        cwdPositions: [],
      });
    }
    return out;
  }

  const poolIndex = getOrBuildPoolIndex(items);
  const poolItems = (mode === "jump" ? poolIndex.jumpItems : items) as readonly T[];
  const poolEntries = mode === "jump" ? poolIndex.jumpEntries : poolIndex.allEntries;
  const parsedTokens = parsePaletteQuery(trimmed);
  const tokenChecks = compileQueryTokenChecks(parsedTokens);

  const bounded = Number.isFinite(maxResults) && maxResults < poolItems.length;
  const heap: HeapScoredItem<T>[] = [];

  for (let idx = 0; idx < poolItems.length; idx++) {
    const entry = poolEntries[idx]!;
    if (!passesItemPreFilter(entry, tokenChecks)) continue;
    const match = fzfScoreMultiToken(parsedTokens, entry.fields);
    if (!match) continue;
    // Since `idx` increases monotonically, a candidate at capacity can only displace root with a strictly higher score.
    if (bounded && heap.length >= maxResults && match.score <= heap[0]!.score) {
      continue;
    }
    const candidate: HeapScoredItem<T> = {
      item: poolItems[idx]!,
      score: match.score,
      labelPositions: match.positionsByField.get(FIXED_FIELD_INDEX.LABEL) ?? [],
      hintPositions: match.positionsByField.get(FIXED_FIELD_INDEX.HINT) ?? [],
      spacePositions: match.positionsByField.get(FIXED_FIELD_INDEX.SPACE) ?? [],
      cwdPositions: match.positionsByField.get(FIXED_FIELD_INDEX.CWD) ?? [],
      originalIdx: idx,
    };
    if (!bounded) {
      heap.push(candidate);
    } else if (heap.length < maxResults) {
      heapPush(heap, candidate);
    } else {
      heapReplaceRoot(heap, candidate);
    }
  }

  heap.sort((a, b) => b.score - a.score || a.originalIdx - b.originalIdx);
  const out = new Array<RankedPaletteItem<T>>(heap.length);
  for (let i = 0; i < heap.length; i++) {
    const r = heap[i]!;
    out[i] = {
      item: r.item,
      score: r.score,
      labelPositions: r.labelPositions,
      hintPositions: r.hintPositions,
      spacePositions: r.spacePositions,
      cwdPositions: r.cwdPositions,
    };
  }
  return out;
}

/**
 * Rows the palette shows. `jump` keeps Agents (status groups) and open tabs only; `command` shows
 * everything, with recently run commands first when the query is empty.
 */
export function filterPaletteItems<T extends FilterablePaletteItem>(
  items: readonly T[],
  mode: "command" | "jump",
  query: string,
  recent: readonly string[] = [],
): T[] {
  return rankPaletteItems(items, mode, query, recent).map((r) => r.item);
}

// ---------------------------------------------------------------------------
// Deep search merge, deduplication, trigger threshold, & selection stability
// ---------------------------------------------------------------------------

function normalizeSnippetDedupKey(snippet: string): string {
  return snippet
    .replace(/^[….\s]+|[….\s]+$/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function snippetsOverlap(aNorm: string, bNorm: string): boolean {
  if (!aNorm || !bNorm) return false;
  if (aNorm === bNorm) return true;
  const shorter = aNorm.length <= bNorm.length ? aNorm : bNorm;
  const longer = aNorm.length <= bNorm.length ? bNorm : aNorm;
  if (shorter.length < PALETTE_DEDUP_CONFIG.MIN_SNIPPET_OVERLAP_CHARS) return false;
  const probe = shorter.slice(0, PALETTE_DEDUP_CONFIG.SNIPPET_KEY_PREFIX_CHARS);
  return longer.includes(probe);
}

function mergeTwoContentHits(existing: PaletteContentHit, incoming: PaletteContentHit): PaletteContentHit {
  // Preserve `existing.id` so active keyboard selection stays anchored when async hits merge into cache hits.
  const preferIncomingSnippet = incoming.snippet.length > existing.snippet.length && incoming.score >= existing.score;
  return {
    ...existing,
    agentKey: existing.agentKey ?? incoming.agentKey,
    spaceName: existing.spaceName ?? incoming.spaceName,
    cwd: existing.cwd ?? incoming.cwd,
    eventId: existing.eventId ?? incoming.eventId,
    eventKind: existing.eventKind ?? incoming.eventKind,
    snippet: preferIncomingSnippet ? incoming.snippet : existing.snippet,
    ts: existing.ts ?? incoming.ts,
    score: Math.max(existing.score, incoming.score),
    source: existing.source === "live" || incoming.source === "live" ? "live" : existing.source,
    run: !existing.eventId && incoming.eventId ? incoming.run : existing.run,
  };
}

/**
 * Deduplicates and merges synchronous cache hits with async hostd/Uniflo deep search hits
 * by `(sessionKey + eventId)` or overlapping normalized `(sessionKey + snippet)`.
 */
export function mergeContentHits(
  cacheHits: readonly PaletteContentHit[],
  remoteHits: readonly PaletteContentHit[],
  maxHits = PALETTE_DEDUP_CONFIG.DEFAULT_MAX_CONTENT_HITS,
): PaletteContentHit[] {
  const merged: PaletteContentHit[] = [];
  const normByIndex: string[] = [];
  const byEventKey = new Map<string, number>();

  const ingest = (hit: PaletteContentHit) => {
    const sessionKey = hit.sessionKey.trim();
    const eventId = hit.eventId?.trim() ?? "";
    const evKey = sessionKey && eventId ? `${hit.deviceId}\u0000${sessionKey}\u0000${eventId}` : "";
    const normSnippet = normalizeSnippetDedupKey(hit.snippet);

    if (evKey) {
      const existingIdx = byEventKey.get(evKey);
      if (existingIdx !== undefined) {
        merged[existingIdx] = mergeTwoContentHits(merged[existingIdx]!, hit);
        normByIndex[existingIdx] = normalizeSnippetDedupKey(merged[existingIdx]!.snippet);
        return;
      }
    }

    // Secondary dedup: same session + identical/overlapping normalized snippet text
    for (let i = 0; i < merged.length; i++) {
      if (merged[i]!.deviceId !== hit.deviceId || merged[i]!.sessionKey.trim() !== sessionKey || (eventId && merged[i]!.eventId)) continue;
      if (snippetsOverlap(normByIndex[i]!, normSnippet)) {
        merged[i] = mergeTwoContentHits(merged[i]!, hit);
        normByIndex[i] = normalizeSnippetDedupKey(merged[i]!.snippet);
        if (evKey && !byEventKey.has(evKey)) byEventKey.set(evKey, i);
        return;
      }
    }

    const nextIdx = merged.length;
    merged.push(hit);
    normByIndex.push(normSnippet);
    if (evKey) byEventKey.set(evKey, nextIdx);
  };

  for (let i = 0; i < cacheHits.length; i++) ingest(cacheHits[i]!);
  for (let i = 0; i < remoteHits.length; i++) ingest(remoteHits[i]!);

  merged.sort((a, b) => b.score - a.score || (b.ts ?? 0) - (a.ts ?? 0) || a.id.localeCompare(b.id));
  return merged.slice(0, Math.max(0, maxHits));
}

/** Returns true when `query` meets the threshold to fire async host deep search for `scope`. */
export function shouldTriggerDeepSearch(query: string, scope: PaletteSearchScope): boolean {
  if (scope === "agent") return false;
  const trimmed = query.trim();
  if (!trimmed) return false;
  if (scope === "content" || scope === "files") {
    return trimmed.length >= PALETTE_SEARCH_TIMINGS.MIN_DEEP_SEARCH_CJK_CHARS;
  }
  if (hasCjkChars(trimmed)) {
    return trimmed.length >= PALETTE_SEARCH_TIMINGS.MIN_DEEP_SEARCH_CJK_CHARS;
  }
  return trimmed.length >= PALETTE_SEARCH_TIMINGS.MIN_DEEP_SEARCH_ASCII_CHARS;
}

/**
 * Resolves the active row index without jumping when async deep-search rows merge in:
 * if the user navigated to a specific `activeId`, keep that exact item selected at its new index.
 */
export function resolveStableSelectionIndex(
  rowIds: readonly string[],
  prevIndex: number,
  activeId: string | null,
): number {
  if (rowIds.length === 0) return 0;
  if (activeId) {
    const found = rowIds.indexOf(activeId);
    if (found >= 0) return found;
  }
  return Math.max(0, Math.min(prevIndex, rowIds.length - 1));
}

export type DeepSearchFetcher = (
  query: string,
  opts: { scope: PaletteDeepSearchScope; signal: AbortSignal },
) => Promise<PaletteDeepSearchResult>;

export interface DeepSearchControllerCallbacks {
  onLoadingChange: (loading: boolean) => void;
  onResult: (query: string, result: PaletteDeepSearchResult) => void;
}

export interface DeepSearchController {
  schedule: (query: string, scope: PaletteSearchScope, fetcher: DeepSearchFetcher) => void;
  cancel: () => void;
  getSeq: () => number;
}

/**
 * Race-safe debounced deep-search controller: combines an `AbortController` with a
 * monotonic sequence counter so aborted or out-of-order responses can NEVER overwrite
 * newer keystrokes.
 */
export function createDeepSearchController(
  callbacks: DeepSearchControllerCallbacks,
  debounceMs = PALETTE_SEARCH_TIMINGS.DEEP_SEARCH_DEBOUNCE_MS,
): DeepSearchController {
  let seq = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activeAbort: AbortController | null = null;

  const clearPending = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (activeAbort) {
      activeAbort.abort();
      activeAbort = null;
    }
  };

  const cancel = () => {
    seq += 1;
    clearPending();
    callbacks.onLoadingChange(false);
  };

  const schedule = (query: string, scope: PaletteSearchScope, fetcher: DeepSearchFetcher) => {
    const trimmed = query.trim();
    if (!shouldTriggerDeepSearch(trimmed, scope)) {
      cancel();
      return;
    }

    const mySeq = ++seq;
    clearPending();
    callbacks.onLoadingChange(true);

    const deepScope: PaletteDeepSearchScope =
      scope === "content" || scope === "files" ? scope : "all";

    const runRequest = () => {
      timer = null;
      if (mySeq !== seq) return;
      const controller = new AbortController();
      activeAbort = controller;

      let reqPromise: Promise<PaletteDeepSearchResult>;
      try {
        reqPromise = Promise.resolve(fetcher(trimmed, { scope: deepScope, signal: controller.signal }));
      } catch (err) {
        reqPromise = Promise.reject(err);
      }

      void reqPromise
        .then((res) => {
          if (mySeq !== seq || controller.signal.aborted) return;
          if (activeAbort === controller) activeAbort = null;
          callbacks.onLoadingChange(false);
          callbacks.onResult(trimmed, {
            contentHits: Array.isArray(res?.contentHits) ? res.contentHits : [],
            fileHits: Array.isArray(res?.fileHits) ? res.fileHits : [],
            elapsedMs: res?.elapsedMs,
            engine: res?.engine,
            partial: res?.partial,
          });
        })
        .catch(() => {
          if (mySeq !== seq || controller.signal.aborted) return;
          if (activeAbort === controller) activeAbort = null;
          callbacks.onLoadingChange(false);
        });
    };

    if (debounceMs <= 0) {
      runRequest();
    } else {
      timer = setTimeout(runRequest, debounceMs);
    }
  };

  return {
    schedule,
    cancel,
    getSeq: () => seq,
  };
}
