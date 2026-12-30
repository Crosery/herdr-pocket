import type { Agent, AgentSearchHit, Device } from "@herdr-pocket/protocol";
import { listCachedSessionEvents } from "../lib/sessionEventsCache";
import { rpcCall } from "../lib/relay";
import { STATUS_LABEL, agentSpace, agentTitle, getAgentByKeyIndex } from "../lib/store";
import { GROUP_RANK, lastChange, listGroup, type ListGroup } from "../shell/agentInfo";
import {
  CACHE_SEARCH_CONFIG,
  PALETTE_SEARCH_TIMINGS,
  SNIPPET_CONFIG,
  extractMatchedSnippet,
  fzfScoreMultiToken,
  highlightPositionsForQuery,
  parsePaletteQuery,
  searchCachedConversations,
  type CachedSessionSearchEntry,
  type FuzzyField,
  type ParsedQueryToken,
} from "../shell/fuzzySearch";
import {
  PALETTE_DEDUP_CONFIG,
  shouldTriggerDeepSearch,
} from "../shell/paletteAgents";

/**
 * Strict display priority for HarmonyOS / Mobile H5 smart search:
 * 1. Workspace / space name (`space`)
 * 2. Agent title (`title`)
 * 3. Message / conversation content (`message`)
 */
export const MOBILE_SEARCH_TIER_ORDER = ["space", "title", "message"] as const;
export type MobileSearchTier = (typeof MOBILE_SEARCH_TIER_ORDER)[number];

export const MOBILE_SEARCH_LIMITS = {
  MAX_SPACE_HITS: 24,
  MAX_TITLE_HITS: 40,
  MAX_MESSAGE_HITS: 30,
  PER_HOST_RPC_LIMIT: 24,
  PREVIEW_SNIPPET_MAX_CHARS: SNIPPET_CONFIG.DEFAULT_MAX_CHARS,
  SNIPPET_DEDUP_MIN_OVERLAP: PALETTE_DEDUP_CONFIG.MIN_SNIPPET_OVERLAP_CHARS,
  SNIPPET_DEDUP_PREFIX_CHARS: PALETTE_DEDUP_CONFIG.SNIPPET_KEY_PREFIX_CHARS,
  REMOTE_HIT_ID_SNIPPET_CHARS: 24,
} as const;

export const MOBILE_SEARCH_TIMINGS = {
  DEEP_SEARCH_DEBOUNCE_MS: PALETTE_SEARCH_TIMINGS.DEEP_SEARCH_DEBOUNCE_MS,
  DEEP_SEARCH_TIMEOUT_MS: 8_000,
} as const;

export const MOBILE_SEARCH_WEIGHTS = {
  SPACE_NAME: 1.8,
  SPACE_HOST_SECONDARY: 0.7,
  TITLE_PRIMARY: 2.0,
  TITLE_SPACE: 1.0,
  TITLE_HOST: 0.9,
  TITLE_PATH: 0.9,
  TITLE_HARNESS: 0.85,
  TITLE_META: 0.8,
  PREVIEW_SCORE_PER_TOKEN: 42,
} as const;

export type MobileMessageSource = "cache" | "live" | "uniflo";

const SOURCE_PRIORITY: Record<MobileMessageSource, number> = {
  cache: 3,
  live: 2,
  uniflo: 1,
};

export interface MobileSpaceSearchHit {
  tier: "space";
  id: string;
  deviceId: string;
  deviceName: string;
  online: boolean;
  spaceName: string;
  namePositions: number[];
  count: number;
  counts: {
    blocked: number;
    working: number;
    done: number;
  };
  latestTs: number;
  score: number;
}

export interface MobileTitleSearchHit {
  tier: "title";
  id: string;
  agent: Agent;
  deviceId: string;
  deviceName: string;
  online: boolean;
  group: ListGroup;
  title: string;
  titlePositions: number[];
  spaceName: string | null;
  spacePositions: number[];
  /** True when the query matched the agent's primary title directly (ranked above metadata-only matches). */
  matchedTitle: boolean;
  /** True when every non-filter query token matched the primary title directly. */
  matchedTitleFull: boolean;
  score: number;
}

export interface MobileMessageSearchHit extends AgentSearchHit {
  tier: "message";
  id: string;
  deviceName: string;
  harness: string;
  title: string;
  titlePositions: number[];
  spaceName: string | null;
  cwd?: string;
  snippetPositions: number[];
  ts?: number;
  score: number;
  source: MobileMessageSource;
  /** True when synthesized from `agent.preview` before full session events are cached. */
  isPreview?: boolean;
}

export type MobileSearchSection =
  | { tier: "space"; label: "空间"; hits: MobileSpaceSearchHit[] }
  | { tier: "title"; label: "标题"; hits: MobileTitleSearchHit[] }
  | { tier: "message"; label: "消息内容"; hits: MobileMessageSearchHit[] };

export interface MobileSmartSearchResults {
  query: string;
  tierOrder: typeof MOBILE_SEARCH_TIER_ORDER;
  spaces: MobileSpaceSearchHit[];
  titles: MobileTitleSearchHit[];
  messages: MobileMessageSearchHit[];
  totalCount: number;
  sections: MobileSearchSection[];
}

export interface MobileRemoteSearchResult {
  hits: MobileMessageSearchHit[];
  partial: boolean;
  engine?: string;
}

function normalizeSnippetDedupKey(snippet: string): string {
  return snippet
    .replace(/…/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, MOBILE_SEARCH_LIMITS.SNIPPET_DEDUP_PREFIX_CHARS);
}

function snippetsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === b) return true;
  const minLen = Math.min(a.length, b.length);
  if (minLen < MOBILE_SEARCH_LIMITS.SNIPPET_DEDUP_MIN_OVERLAP) return false;
  return a.includes(b) || b.includes(a);
}

function mergeTwoMessageHits(existing: MobileMessageSearchHit, incoming: MobileMessageSearchHit): MobileMessageSearchHit {
  const existingRank = SOURCE_PRIORITY[existing.source];
  const incomingRank = SOURCE_PRIORITY[incoming.source];

  // Prefer full session event hits over synthesized agent.preview hits when both match the same turn.
  const preferIncoming =
    (existing.isPreview && !incoming.isPreview) ||
    (!(!existing.isPreview && incoming.isPreview) &&
      (incomingRank > existingRank ||
        (incomingRank === existingRank && incoming.score > existing.score)));

  const primary = preferIncoming ? incoming : existing;
  const secondary = preferIncoming ? existing : incoming;

  const snippet =
    primary.snippet.length >= secondary.snippet.length || !secondary.snippet
      ? primary.snippet
      : secondary.snippet;
  const snippetPositions =
    snippet === primary.snippet ? primary.snippetPositions : secondary.snippetPositions;

  return {
    ...primary,
    agentKey: primary.agentKey || secondary.agentKey,
    eventId: primary.eventId || secondary.eventId,
    eventKind: primary.eventKind || secondary.eventKind,
    spaceName: primary.spaceName ?? secondary.spaceName,
    cwd: primary.cwd || secondary.cwd,
    title: primary.title || secondary.title,
    titlePositions: primary.titlePositions.length > 0 ? primary.titlePositions : secondary.titlePositions,
    snippet,
    snippetPositions,
    snippetOrigin: snippet === primary.snippet ? primary.snippetOrigin : secondary.snippetOrigin,
    ts: Math.max(primary.ts ?? 0, secondary.ts ?? 0) || undefined,
    score: Math.max(primary.score, secondary.score),
    isPreview: Boolean(primary.isPreview && secondary.isPreview),
  };
}

/**
 * Merges and deduplicates message hits across synchronous cache/preview search and
 * async remote host `palette.search` (`live_rg` / `uniflo`).
 * Dedup priority: `cache` > `live` (`live_rg`) > `uniflo`, preserving richest metadata.
 */
export function mergeMobileMessageHits(
  cacheHits: readonly MobileMessageSearchHit[],
  remoteHits: readonly MobileMessageSearchHit[],
  maxHits: number = MOBILE_SEARCH_LIMITS.MAX_MESSAGE_HITS,
): MobileMessageSearchHit[] {
  const merged: MobileMessageSearchHit[] = [];
  const normByIndex: string[] = [];
  const byEventKey = new Map<string, number>();

  const ingest = (hit: MobileMessageSearchHit) => {
    const sessionKey = hit.sessionKey.trim();
    const agentKey = hit.agentKey?.trim() ?? "";
    const eventId = hit.eventId?.trim() ?? "";
    const evKey = sessionKey && eventId ? `${hit.deviceId}\u0000${sessionKey}\u0000${eventId}` : "";
    const normSnippet = normalizeSnippetDedupKey(hit.snippet);

    if (evKey) {
      const existingIdx = byEventKey.get(evKey);
      if (existingIdx !== undefined) {
        merged[existingIdx] = mergeTwoMessageHits(merged[existingIdx]!, hit);
        normByIndex[existingIdx] = normalizeSnippetDedupKey(merged[existingIdx]!.snippet);
        return;
      }
    }

    for (let i = 0; i < merged.length; i++) {
      const prev = merged[i]!;
      if (prev.deviceId !== hit.deviceId || (eventId && prev.eventId)) continue;
      const sameSession = Boolean(sessionKey && prev.sessionKey.trim() === sessionKey);
      const sameAgentPreview = Boolean(
        agentKey &&
          prev.agentKey?.trim() === agentKey &&
          (prev.isPreview || hit.isPreview),
      );
      if (!sameSession && !sameAgentPreview) continue;
      if (snippetsOverlap(normByIndex[i]!, normSnippet)) {
        merged[i] = mergeTwoMessageHits(prev, hit);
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

  merged.sort(
    (a, b) =>
      b.score - a.score ||
      SOURCE_PRIORITY[b.source] - SOURCE_PRIORITY[a.source] ||
      (b.ts ?? 0) - (a.ts ?? 0) ||
      a.id.localeCompare(b.id),
  );
  return merged.slice(0, Math.max(0, maxHits));
}

function extractContentTokens(parsed: readonly ParsedQueryToken[]): {
  hostFilters: string[];
  agentFilters: string[];
  pathFilters: string[];
  contentTokens: string[];
} {
  const hostFilters: string[] = [];
  const agentFilters: string[] = [];
  const pathFilters: string[] = [];
  const contentTokens: string[] = [];
  for (let i = 0; i < parsed.length; i++) {
    const tok = parsed[i]!;
    if (!tok.pattern) continue;
    if (tok.filter === "host") hostFilters.push(tok.pattern);
    else if (tok.filter === "agent") agentFilters.push(tok.pattern);
    else if (tok.filter === "path") pathFilters.push(tok.pattern);
    else contentTokens.push(tok.pattern);
  }
  return { hostFilters, agentFilters, pathFilters, contentTokens };
}

/**
 * Synchronous (<2ms) message search over:
 * 1) In-memory cached ChatUI conversation events (reusing Desktop's `searchCachedConversations`), and
 * 2) Live `agent.preview` snippets as an immediate fallback for agents not yet opened in ChatUI.
 */
export function searchCachedMobileConversations(
  query: string,
  cachedEntries: ReadonlyArray<CachedSessionSearchEntry>,
  previewAgents: ReadonlyArray<Agent>,
  devices: Record<string, Device>,
  limit: number = MOBILE_SEARCH_LIMITS.MAX_MESSAGE_HITS,
): MobileMessageSearchHit[] {
  const trimmed = query.trim();
  if (!trimmed || limit <= 0) return [];

  const parsed = parsePaletteQuery(trimmed);
  if (parsed.length === 0) return [];

  const fromCache = searchCachedConversations(trimmed, cachedEntries, limit).map(
    (hit): MobileMessageSearchHit => ({
      tier: "message",
      id: hit.id,
      agentKey: hit.agentKey,
      deviceId: hit.deviceId,
      deviceName: hit.deviceLabel,
      sessionKey: hit.sessionKey,
      harness: hit.harness,
      title: hit.title,
      titlePositions: highlightPositionsForQuery(hit.title, trimmed),
      spaceName: hit.spaceName ?? null,
      cwd: hit.cwd,
      eventId: hit.eventId,
      eventKind: hit.eventKind,
      snippet: hit.snippet,
      snippetPositions: hit.snippetPositions,
      snippetOrigin: hit.snippetOrigin,
      ts: hit.ts,
      score: hit.score,
      source: "cache",
    }),
  );

  const { hostFilters, agentFilters, pathFilters, contentTokens } = extractContentTokens(parsed);
  if (contentTokens.length === 0 || previewAgents.length === 0) {
    return fromCache.slice(0, limit);
  }

  const contentQuery = contentTokens.join(" ");
  const previewHits: MobileMessageSearchHit[] = [];

  for (let i = 0; i < previewAgents.length; i++) {
    const a = previewAgents[i]!;
    const preview = typeof a.preview === "string" ? a.preview.trim() : "";
    if (!preview) continue;

    const deviceName = devices[a.deviceId]?.name?.trim() || a.deviceId;
    const title = agentTitle(a);
    const spaceName = agentSpace(a) ?? null;

    if (
      hostFilters.length > 0 &&
      !hostFilters.every((f) => fzfScoreMultiToken(f, [{ text: deviceName, weight: 1 }]) !== null)
    ) {
      continue;
    }
    if (
      agentFilters.length > 0 &&
      !agentFilters.every(
        (f) =>
          fzfScoreMultiToken(f, [
            { text: title, weight: 1 },
            { text: a.harness, weight: 1 },
            ...(spaceName ? [{ text: spaceName, weight: 1 }] : []),
          ]) !== null,
      )
    ) {
      continue;
    }
    if (
      pathFilters.length > 0 &&
      !pathFilters.every((f) => (a.cwd ? fzfScoreMultiToken(f, [{ text: a.cwd, weight: 1 }]) !== null : false))
    ) {
      continue;
    }

    let allTokensMatched = true;
    for (let ti = 0; ti < contentTokens.length; ti++) {
      const pos = highlightPositionsForQuery(preview, contentTokens[ti]!, { proseMode: true });
      if (pos.length === 0) {
        allTokensMatched = false;
        break;
      }
    }
    if (!allTokensMatched) continue;

    const extracted = extractMatchedSnippet(
      preview,
      contentQuery,
      MOBILE_SEARCH_LIMITS.PREVIEW_SNIPPET_MAX_CHARS,
    );
    if (!extracted) continue;

    previewHits.push({
      tier: "message",
      id: `preview:${a.key}`,
      agentKey: a.key,
      deviceId: a.deviceId,
      deviceName,
      sessionKey: a.sessionKey || a.key,
      harness: a.harness,
      title,
      titlePositions: highlightPositionsForQuery(title, trimmed),
      spaceName,
      cwd: a.cwd,
      eventKind: "assistant_message",
      snippet: extracted.snippet,
      snippetPositions: extracted.positions,
      ts: lastChange(a),
      score: Math.round(
        contentTokens.length *
          MOBILE_SEARCH_WEIGHTS.PREVIEW_SCORE_PER_TOKEN *
          CACHE_SEARCH_CONFIG.EVENT_KIND_WEIGHT.assistant_message,
      ),
      source: "cache",
      isPreview: true,
    });
  }

  return mergeMobileMessageHits(fromCache, previewHits, limit);
}

/**
 * Builds cached session search entries from Desktop/H5's live `sessionEventsCache`,
 * optionally filtered to a specific host when `hostFilter` is active.
 */
export function buildMobileCachedSessionEntries(
  agentsMap: Record<string, Agent[]>,
  devices: Record<string, Device>,
  hostFilter: string | null = null,
): CachedSessionSearchEntry[] {
  const cached = listCachedSessionEvents();
  if (cached.length === 0) return [];
  const byAgentKey = getAgentByKeyIndex(agentsMap);
  const out: CachedSessionSearchEntry[] = [];

  for (let i = 0; i < cached.length; i++) {
    const c = cached[i]!;
    const a = byAgentKey.get(c.agentKey);
    const deviceId = a?.deviceId ?? c.agentKey.split("/")[0] ?? "";
    if (hostFilter && deviceId !== hostFilter) continue;
    const deviceLabel = devices[deviceId]?.name?.trim() || deviceId || "远程";
    out.push({
      agentKey: c.agentKey,
      sessionKey: c.sessionKey,
      deviceId,
      deviceLabel,
      isLocal: false,
      harness: a?.harness || "agent",
      title: a ? agentTitle(a) : c.sessionKey,
      spaceName: a ? agentSpace(a) : null,
      cwd: a?.cwd,
      events: c.events,
    });
  }
  return out;
}

function matchSpacesTier(
  query: string,
  parsed: readonly ParsedQueryToken[],
  agents: readonly Agent[],
  devices: Record<string, Device>,
): MobileSpaceSearchHit[] {
  const buckets = new Map<
    string,
    {
      deviceId: string;
      deviceName: string;
      online: boolean;
      spaceName: string;
      count: number;
      counts: { blocked: number; working: number; done: number };
      latestTs: number;
    }
  >();

  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    const sp = agentSpace(a);
    if (!sp) continue;
    const id = `${a.deviceId}\u0000${sp}`;
    let b = buckets.get(id);
    if (!b) {
      const dev = devices[a.deviceId];
      b = {
        deviceId: a.deviceId,
        deviceName: dev?.name?.trim() || a.deviceId,
        online: Boolean(dev?.online),
        spaceName: sp,
        count: 0,
        counts: { blocked: 0, working: 0, done: 0 },
        latestTs: 0,
      };
      buckets.set(id, b);
    }
    b.count += 1;
    const grp = listGroup(a, devices);
    if (grp === "blocked") b.counts.blocked += 1;
    else if (grp === "working") b.counts.working += 1;
    else if (grp === "done") b.counts.done += 1;
    const ts = lastChange(a);
    if (ts > b.latestTs) b.latestTs = ts;
  }

  const hits: MobileSpaceSearchHit[] = [];
  for (const [id, b] of buckets) {
    const fields: FuzzyField[] = [
      { text: b.spaceName, weight: MOBILE_SEARCH_WEIGHTS.SPACE_NAME, tag: "agent" },
      { text: b.deviceName, weight: MOBILE_SEARCH_WEIGHTS.SPACE_HOST_SECONDARY, tag: "host" },
    ];
    const match = fzfScoreMultiToken(parsed, fields);
    if (!match) continue;
    const namePositions = match.positionsByField.get(0) ?? [];
    if (namePositions.length === 0) continue;

    hits.push({
      tier: "space",
      id,
      deviceId: b.deviceId,
      deviceName: b.deviceName,
      online: b.online,
      spaceName: b.spaceName,
      namePositions:
        namePositions.length > 0 ? namePositions : highlightPositionsForQuery(b.spaceName, query),
      count: b.count,
      counts: b.counts,
      latestTs: b.latestTs,
      score: match.score,
    });
  }

  hits.sort(
    (a, b) =>
      b.score - a.score ||
      b.counts.blocked - a.counts.blocked ||
      b.counts.working - a.counts.working ||
      b.latestTs - a.latestTs ||
      a.spaceName.localeCompare(b.spaceName, "zh-CN"),
  );
  return hits.slice(0, MOBILE_SEARCH_LIMITS.MAX_SPACE_HITS);
}

function matchTitlesTier(
  parsed: readonly ParsedQueryToken[],
  agents: readonly Agent[],
  devices: Record<string, Device>,
): MobileTitleSearchHit[] {
  const hits: MobileTitleSearchHit[] = [];
  const nonFilterTokens = parsed.filter((t) => !t.filter && t.pattern.length > 0);
  const hasOnlyPlainTokens = parsed.every((t) => !t.filter);

  for (let i = 0; i < agents.length; i++) {
    const a = agents[i]!;
    const title = agentTitle(a);
    const spaceName = agentSpace(a) ?? null;
    const dev = devices[a.deviceId];
    const deviceName = dev?.name?.trim() || a.deviceId;
    const group = listGroup(a, devices);
    const extraMeta = [
      a.where,
      a.model,
      a.thinkingLevel,
      group === "offline" ? "离线" : a.errored ? "出错了" : STATUS_LABEL[group],
      a.isShell ? "shell 终端" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const fields: FuzzyField[] = [
      { text: title, weight: MOBILE_SEARCH_WEIGHTS.TITLE_PRIMARY, tag: "title" },
      { text: spaceName ?? "", weight: MOBILE_SEARCH_WEIGHTS.TITLE_SPACE, tag: "agent" },
      { text: deviceName, weight: MOBILE_SEARCH_WEIGHTS.TITLE_HOST, tag: "host" },
      { text: a.cwd ?? "", weight: MOBILE_SEARCH_WEIGHTS.TITLE_PATH, tag: "path" },
      { text: a.harness ?? "", weight: MOBILE_SEARCH_WEIGHTS.TITLE_HARNESS, tag: "agent" },
      { text: extraMeta, weight: MOBILE_SEARCH_WEIGHTS.TITLE_META, tag: "meta" },
    ];

    const combined = fzfScoreMultiToken(parsed, fields);
    if (!combined) continue;

    const titleOnlyMatch =
      nonFilterTokens.length > 0
        ? fzfScoreMultiToken(nonFilterTokens, [fields[0]!])
        : null;

    const titlePositions =
      titleOnlyMatch?.positionsByField.get(0) ??
      combined.positionsByField.get(0) ??
      [];
    const spacePositions = combined.positionsByField.get(1) ?? [];
    const matchedTitleFull = Boolean(hasOnlyPlainTokens && titleOnlyMatch && titlePositions.length > 0);
    const matchedTitle = titlePositions.length > 0;
    const score = Math.max(combined.score, titleOnlyMatch?.score ?? 0);

    hits.push({
      tier: "title",
      id: `title:${a.key}`,
      agent: a,
      deviceId: a.deviceId,
      deviceName,
      online: Boolean(dev?.online),
      group,
      title,
      titlePositions,
      spaceName,
      spacePositions,
      matchedTitle,
      matchedTitleFull,
      score,
    });
  }

  hits.sort((a, b) => {
    const aRank = a.matchedTitleFull ? 0 : a.matchedTitle ? 1 : 2;
    const bRank = b.matchedTitleFull ? 0 : b.matchedTitle ? 1 : 2;
    return (
      aRank - bRank ||
      b.score - a.score ||
      GROUP_RANK[a.group] - GROUP_RANK[b.group] ||
      lastChange(b.agent) - lastChange(a.agent) ||
      a.agent.key.localeCompare(b.agent.key)
    );
  });

  return hits.slice(0, MOBILE_SEARCH_LIMITS.MAX_TITLE_HITS);
}

/**
 * Builds the strictly prioritized 3-tier mobile search results:
 *   Tier 1: `spaces` (`空间`)
 *   Tier 2: `titles` (`标题`) — direct title matches always precede metadata-only matches
 *   Tier 3: `messages` (`消息内容`) — cached sessions + previews merged with async remote `palette.search`
 */
export function buildMobileSmartSearchResults(input: {
  query: string;
  agents: readonly Agent[];
  devices: Record<string, Device>;
  cachedHits?: readonly MobileMessageSearchHit[];
  remoteHits?: readonly MobileMessageSearchHit[];
}): MobileSmartSearchResults {
  const trimmed = input.query.trim();
  if (!trimmed) {
    return {
      query: "",
      tierOrder: MOBILE_SEARCH_TIER_ORDER,
      spaces: [],
      titles: [],
      messages: [],
      totalCount: 0,
      sections: [],
    };
  }

  const parsed = parsePaletteQuery(trimmed);
  if (parsed.length === 0) {
    return {
      query: trimmed,
      tierOrder: MOBILE_SEARCH_TIER_ORDER,
      spaces: [],
      titles: [],
      messages: [],
      totalCount: 0,
      sections: [],
    };
  }

  const spaces = matchSpacesTier(trimmed, parsed, input.agents, input.devices);
  const titles = matchTitlesTier(parsed, input.agents, input.devices);
  const messages = mergeMobileMessageHits(
    input.cachedHits ?? [],
    input.remoteHits ?? [],
    MOBILE_SEARCH_LIMITS.MAX_MESSAGE_HITS,
  );

  const sections: MobileSearchSection[] = [];
  if (spaces.length > 0) sections.push({ tier: "space", label: "空间", hits: spaces });
  if (titles.length > 0) sections.push({ tier: "title", label: "标题", hits: titles });
  if (messages.length > 0) sections.push({ tier: "message", label: "消息内容", hits: messages });

  return {
    query: trimmed,
    tierOrder: MOBILE_SEARCH_TIER_ORDER,
    spaces,
    titles,
    messages,
    totalCount: spaces.length + titles.length + messages.length,
    sections,
  };
}

/**
 * Returns true when `query` meets the threshold to dispatch async `palette.search`
 * (`>= 1` CJK character or `>= 2` ASCII characters, aligned with Desktop Palette).
 */
export function shouldTriggerMobileDeepSearch(query: string): boolean {
  return shouldTriggerDeepSearch(query, "all");
}

export type MobileDeepSearchFetcher = (
  query: string,
  signal: AbortSignal,
) => Promise<MobileRemoteSearchResult>;

export interface MobileDeepSearchControllerCallbacks {
  onLoadingChange: (loading: boolean) => void;
  onResult: (query: string, result: MobileRemoteSearchResult) => void;
}

export interface MobileDeepSearchController {
  schedule: (query: string, fetcher: MobileDeepSearchFetcher) => void;
  cancel: () => void;
  getGeneration: () => number;
}

/**
 * Generation-fenced, debounced, abortable remote search controller for mobile.
 * Guarantees out-of-order or aborted `palette.search` replies can NEVER clobber newer keystrokes.
 */
export function createMobileDeepSearchController(
  callbacks: MobileDeepSearchControllerCallbacks,
  debounceMs: number = MOBILE_SEARCH_TIMINGS.DEEP_SEARCH_DEBOUNCE_MS,
): MobileDeepSearchController {
  let generation = 0;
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
    generation += 1;
    clearPending();
    callbacks.onLoadingChange(false);
  };

  const schedule = (query: string, fetcher: MobileDeepSearchFetcher) => {
    const trimmed = query.trim();
    if (!shouldTriggerMobileDeepSearch(trimmed)) {
      cancel();
      return;
    }

    const myGen = ++generation;
    clearPending();
    callbacks.onLoadingChange(true);

    const runRequest = () => {
      timer = null;
      if (myGen !== generation) return;
      const controller = new AbortController();
      activeAbort = controller;

      let reqPromise: Promise<MobileRemoteSearchResult>;
      try {
        reqPromise = Promise.resolve(fetcher(trimmed, controller.signal));
      } catch (err) {
        reqPromise = Promise.reject(err);
      }

      void reqPromise
        .then((res) => {
          if (myGen !== generation || controller.signal.aborted) return;
          if (activeAbort === controller) activeAbort = null;
          callbacks.onLoadingChange(false);
          callbacks.onResult(trimmed, {
            hits: Array.isArray(res?.hits) ? res.hits : [],
            partial: Boolean(res?.partial),
            engine: res?.engine,
          });
        })
        .catch(() => {
          if (myGen !== generation || controller.signal.aborted) return;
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
    getGeneration: () => generation,
  };
}

/**
 * Parallel fan-out to online host daemons via `palette.search` (`scope: "content"`).
 * Automatically scopes to `hostFilter` when a single computer is selected.
 */
export async function searchMobileRemoteHosts(
  query: string,
  opts: {
    agentsMap: Record<string, Agent[]>;
    devices: Record<string, Device>;
    hostFilter?: string | null;
    signal: AbortSignal;
    rpcInvoker?: typeof rpcCall;
  },
): Promise<MobileRemoteSearchResult> {
  const trimmed = query.trim();
  if (!trimmed || opts.signal.aborted) {
    return { hits: [], partial: false };
  }

  const onlineHostIds = Object.values(opts.devices)
    .filter((d) => d.kind === "host" && d.online && (!opts.hostFilter || d.id === opts.hostFilter))
    .map((d) => d.id);

  if (onlineHostIds.length === 0) {
    return { hits: [], partial: false, engine: "offline" };
  }

  const invoke = opts.rpcInvoker ?? rpcCall;
  const byAgentKey = getAgentByKeyIndex(opts.agentsMap);
  const allHits: MobileMessageSearchHit[] = [];
  const engines = new Set<string>();
  let partial = false;

  await Promise.all(
    onlineHostIds.map(async (hostId) => {
      if (opts.signal.aborted) return;
      try {
        const res = await invoke(
          hostId,
          "palette.search",
          {
            q: trimmed,
            scope: "content",
            limit: MOBILE_SEARCH_LIMITS.PER_HOST_RPC_LIMIT,
          },
          MOBILE_SEARCH_TIMINGS.DEEP_SEARCH_TIMEOUT_MS,
        );
        if (opts.signal.aborted) return;
        if (res.engine && res.engine !== "empty" && res.engine !== "none") {
          engines.add(res.engine);
        }
        const deviceName = opts.devices[hostId]?.name?.trim() || hostId;

        for (const ch of res.contentHits ?? []) {
          const target = ch.agentKey ? byAgentKey.get(ch.agentKey) : undefined;
          const title = ch.title || (target ? agentTitle(target) : ch.sessionKey);
          const snippet = typeof ch.snippet === "string" ? ch.snippet : "";
          allHits.push({
            tier: "message",
            id: `remote:${hostId}:${ch.sessionKey}:${ch.eventId ?? snippet.slice(0, MOBILE_SEARCH_LIMITS.REMOTE_HIT_ID_SNIPPET_CHARS)}`,
            agentKey: ch.agentKey,
            deviceId: hostId,
            deviceName,
            sessionKey: ch.sessionKey,
            harness: ch.harness || target?.harness || "agent",
            title,
            titlePositions: highlightPositionsForQuery(title, trimmed),
            spaceName: target ? (agentSpace(target) ?? null) : null,
            cwd: ch.cwd || target?.cwd,
            eventId: ch.eventId,
            eventKind: ch.eventKind,
            snippet,
            snippetPositions: highlightPositionsForQuery(snippet, trimmed, { proseMode: true, allowedFilters: ["chat"] }),
            ts: ch.ts,
            score: ch.score,
            source: ch.source === "live_rg" ? "live" : "uniflo",
          });
        }
      } catch {
        partial = true;
      }
    }),
  );

  allHits.sort((a, b) => b.score - a.score || (b.ts ?? 0) - (a.ts ?? 0) || a.id.localeCompare(b.id));

  return {
    hits: allHits.slice(0, MOBILE_SEARCH_LIMITS.MAX_MESSAGE_HITS),
    partial,
    engine: engines.size > 0 ? [...engines].join("+") : undefined,
  };
}
