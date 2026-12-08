import type { Agent, Device } from "@herdr-pocket/protocol";
import { GROUP_RANK, homeFolder, lastChange, listGroup, shortAgo, type ListGroup } from "./agentInfo";
import {
  fzfScoreMultiToken,
  hasCjkChars,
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

/**
 * Ranks and filters palette rows with fzf-v2 multi-token scoring and highlight positions.
 * Empty queries preserve sidebar status-group order (and recent commands first in `command` mode).
 */
export function rankPaletteItems<T extends FilterablePaletteItem>(
  items: readonly T[],
  mode: "command" | "jump",
  query: string,
  recent: readonly string[] = [],
): RankedPaletteItem<T>[] {
  const pool = mode === "jump" ? items.filter((i) => i.kind === "agent" || i.kind === "tab") : [...items];
  const trimmed = query.trim();

  if (!trimmed) {
    if (mode === "jump") {
      return pool.map((item) => ({
        item,
        score: 0,
        labelPositions: [],
        hintPositions: [],
        spacePositions: [],
        cwdPositions: [],
      }));
    }
    const byId = new Map(items.map((i) => [i.id, i]));
    const head = recent
      .map((id) => byId.get(id))
      .filter((i): i is T => Boolean(i) && i!.kind !== "agent")
      .map((i) => ({ ...i, group: "最近", id: `recent:${i.id}` }));
    return [...head, ...pool].map((item) => ({
      item,
      score: 0,
      labelPositions: [],
      hintPositions: [],
      spacePositions: [],
      cwdPositions: [],
    }));
  }

  const parsedTokens = parsePaletteQuery(trimmed);
  const scored: Array<RankedPaletteItem<T> & { originalIdx: number }> = [];
  for (let idx = 0; idx < pool.length; idx++) {
    const item = pool[idx]!;
    const match = fzfScoreMultiToken(parsedTokens, buildItemFields(item));
    if (!match) continue;
    scored.push({
      item,
      score: match.score,
      labelPositions: match.positionsByField.get(FIXED_FIELD_INDEX.LABEL) ?? [],
      hintPositions: match.positionsByField.get(FIXED_FIELD_INDEX.HINT) ?? [],
      spacePositions: match.positionsByField.get(FIXED_FIELD_INDEX.SPACE) ?? [],
      cwdPositions: match.positionsByField.get(FIXED_FIELD_INDEX.CWD) ?? [],
      originalIdx: idx,
    });
  }

  scored.sort((a, b) => b.score - a.score || a.originalIdx - b.originalIdx);
  return scored.map(({ item, score, labelPositions, hintPositions, spacePositions, cwdPositions }) => ({
    item,
    score,
    labelPositions,
    hintPositions,
    spacePositions,
    cwdPositions,
  }));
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
    run: existing.run,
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
    const evKey = sessionKey && eventId ? `${sessionKey}\u0000${eventId}` : "";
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
      if (merged[i]!.sessionKey.trim() !== sessionKey) continue;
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
