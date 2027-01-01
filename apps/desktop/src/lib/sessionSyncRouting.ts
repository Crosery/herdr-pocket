/**
 * Desktop session-sync resilience, WAN P2P -> Relay zero-tolerance failover, and
 * cursor-based delta/snapshot catch-up / A/B late-frame guards.
 *
 * Pure TypeScript module (`<= 800` lines) shared by `directRouting.ts` and `relay.ts`
 * so both remain strictly below their file-size ratchet ceilings and unit tests can
 * exercise every invariant deterministically.
 */
import {
  buildSessionDeltaAnchorFromMeta,
  computeConvEventFingerprint,
  type ConvEvent,
  type RpcMethod,
  type SessionDeltaMetaEntry,
  type SessionEventsDeltaParams,
} from "@herdr-pocket/protocol";

/** Fast exponential retry delays (ms) for binding newly opened unbound agent sessions (`1s -> 2s -> 4s -> 8s`). */
export const FAST_SESSION_BIND_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
/** Ratio over Relay RTT at which a WAN P2P link immediately yields control/session reads and streams to Relay. */
export const DIRECT_VS_RELAY_RTT_MULTIPLIER = 3;
/** Minimum RTT floor (ms) before triggering `directRtt > relayRtt * 3` failover so sub-15ms LAN jitter never flaps. */
export const DIRECT_VS_RELAY_RTT_MIN_FLOOR_MS = 45;
/** Tight direct timeout ceiling (ms) for session/doc control reads over WAN P2P when Relay is online. */
export const DIRECT_SESSION_RPC_FAST_TIMEOUT_MS = 1_800;
/** Cooldown (ms) during which a host's degraded WAN P2P link stays bypassed in favor of Relay for session/control traffic. */
export const DIRECT_SESSION_FAILOVER_COOLDOWN_MS = 45_000;
/** Minimum hidden/background duration (ms) before visibility wake triggers a session delta catch-up. */
export const SESSION_STREAM_CATCHUP_WAKE_MIN_GAP_MS = 1_500;
/** Maximum per-host direct-preference entries retained in memory. */
export const MAX_DIRECT_PREFERENCE_ENTRIES = 128;
/** Maximum active session stream cursors tracked in memory (bounded for multi-tab memory hygiene). */
export const MAX_SESSION_CURSOR_TRACKERS = 64;
/** Default catch-up page limit fetched on transport switch / reconnect / visibility wake. */
export const SESSION_STREAM_CATCHUP_LIMIT = 120;

const DIRECT_CONTROL_SESSION_METHODS: ReadonlySet<string> = new Set([
  "session.events",
  "session.children",
  "herdr.doc.get",
  "agents.list",
]);

/** Computes bounded fast exponential retry delay (ms) for unbound session discovery (`1s -> 2s -> 4s -> 8s`). */
export function computeFastSessionBindRetryDelayMs(attempt: number): number {
  const idx = Math.max(0, Math.min(FAST_SESSION_BIND_RETRY_DELAYS_MS.length - 1, Math.floor(attempt)));
  return FAST_SESSION_BIND_RETRY_DELAYS_MS[idx]!;
}

/** True when a live non-shell agent's `session` stream getting `not_found` should fast-retry binding (`1s -> 2s -> 4s -> 8s`). */
export function shouldScheduleDesktopFastBindRetry(
  agent: { isShell?: boolean; exitedToShell?: boolean; dormant?: boolean } | undefined,
  attempt: number,
): boolean {
  if (!agent || agent.isShell || agent.exitedToShell || agent.dormant) return false;
  return attempt >= 0 && attempt < FAST_SESSION_BIND_RETRY_DELAYS_MS.length;
}

/** True for WAN P2P links (`webrtc` or `native-udp-p2p`); never matches local loopback (`127.0.0.1`) or LAN TCP. */
export function isWanP2pDirectLink(linkKind?: string | null, transportKind?: "ws" | "webrtc"): boolean {
  return transportKind === "webrtc" || linkKind === "native-udp-p2p";
}

/** True when a WAN P2P link's RTT is significantly worse than an online Relay (`directRtt > max(45ms, relayRtt * 3)`). */
export function isDirectRttWorseThanRelay(
  directRttMs: number | null | undefined,
  relayRttMs: number | null | undefined,
): boolean {
  if (typeof directRttMs !== "number" || !Number.isFinite(directRttMs) || directRttMs <= 0) return false;
  if (typeof relayRttMs !== "number" || !Number.isFinite(relayRttMs) || relayRttMs <= 0) return false;
  return directRttMs > Math.max(DIRECT_VS_RELAY_RTT_MIN_FLOOR_MS, relayRttMs * DIRECT_VS_RELAY_RTT_MULTIPLIER);
}

/** Tightens WAN P2P timeout for session/doc reads when Relay is open so degraded links fail over fast instead of waiting 3000ms. */
export function resolveSessionControlDirectTimeoutMs(opts: {
  linkKind?: string | null;
  transportKind?: "ws" | "webrtc";
  method: RpcMethod;
  baseTimeoutMs: number;
  relayReady: boolean;
}): number {
  if (!opts.relayReady || !isWanP2pDirectLink(opts.linkKind, opts.transportKind)) return opts.baseTimeoutMs;
  if (!DIRECT_CONTROL_SESSION_METHODS.has(opts.method)) return opts.baseTimeoutMs;
  return Math.min(opts.baseTimeoutMs, DIRECT_SESSION_RPC_FAST_TIMEOUT_MS);
}

/** True when a first non-throttled timeout over WAN P2P should immediately fail control/session traffic over to Relay. */
export function shouldTriggerInstantSessionFailoverOnTimeout(opts: {
  linkKind?: string | null;
  transportKind?: "ws" | "webrtc";
  method: RpcMethod;
  relayReady: boolean;
  timerThrottled: boolean;
}): boolean {
  if (!opts.relayReady || opts.timerThrottled) return false;
  if (!isWanP2pDirectLink(opts.linkKind, opts.transportKind)) return false;
  return DIRECT_CONTROL_SESSION_METHODS.has(opts.method);
}

/**
 * Tracks per-host WAN P2P links that timed out on session/doc control reads or exceeded `Relay RTT * 3`,
 * routing subsequent session/control RPCs and non-portal streams directly over Relay without repeated 3000ms stalls.
 */
export class DirectRelayPreferenceTracker {
  private readonly entries = new Map<string, { linkId: number | string; until: number; reason: string }>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  markPreferRelay(
    hostId: string,
    linkId: number | string,
    reason: string,
    cooldownMs = DIRECT_SESSION_FAILOVER_COOLDOWN_MS,
  ): void {
    this.entries.delete(hostId);
    while (this.entries.size >= MAX_DIRECT_PREFERENCE_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(hostId, { linkId, until: this.now() + Math.max(1_000, cooldownMs), reason });
  }

  shouldPreferRelay(hostId: string, linkId: number | string): boolean {
    const entry = this.entries.get(hostId);
    if (!entry) return false;
    if (entry.linkId !== linkId) {
      this.entries.delete(hostId);
      return false;
    }
    if (this.now() >= entry.until) {
      this.entries.delete(hostId);
      return false;
    }
    return true;
  }

  clearHost(hostId: string): void {
    this.entries.delete(hostId);
  }

  pruneExpired(): void {
    const t = this.now();
    for (const [k, entry] of this.entries) {
      if (t >= entry.until) this.entries.delete(k);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}

export interface SessionCursorWindowEntry extends SessionDeltaMetaEntry {
  pos: string | null;
}

export interface SessionStreamCursor {
  sessionKey: string | null;
  lastPos: string | null;
  lastEventId: string | null;
  lastEventSig?: string;
  lastTs: number;
  lastDeliveredAt: number;
  pendingPartialIds?: string[];
  recentWindow?: SessionCursorWindowEntry[];
  partialOverflow?: boolean;
  windowSeq?: number;
}

export interface SessionCatchupPage {
  sessionKey?: string | null;
  events: Array<{ id: string; pos?: string; ts?: number; session?: string; partial?: boolean }>;
  more?: boolean;
  nextBefore?: string | null;
  delta?: boolean;
  unchanged?: boolean;
}

/** Builds verified delta watermark params for `session.events` catch-up from the stream's live cursor. */
export function buildCursorDeltaParams(
  cursor: SessionStreamCursor | undefined,
  windowLimit = SESSION_STREAM_CATCHUP_LIMIT,
): SessionEventsDeltaParams {
  if (!cursor?.sessionKey || !cursor.lastEventId) return {};
  if (cursor.partialOverflow) return {};
  if (cursor.recentWindow && cursor.recentWindow.length > 0) {
    return buildSessionDeltaAnchorFromMeta(cursor.recentWindow, cursor.sessionKey, windowLimit);
  }
  return {
    afterId: cursor.lastEventId,
    afterSessionKey: cursor.sessionKey,
    ...(cursor.lastEventSig ? { afterTailSig: cursor.lastEventSig } : {}),
    ...(cursor.pendingPartialIds?.length ? { pendingPartialIds: cursor.pendingPartialIds } : {}),
  };
}

export type ClientSessionCatchupPlan =
  | { mode: "noop" }
  | { mode: "delta"; events: SessionCatchupPage["events"] }
  | { mode: "replace"; sessionKey: string; events: SessionCatchupPage["events"]; more: boolean; nextBefore: string | null };

function parsePosNum(pos?: string | null): number | null {
  if (typeof pos !== "string") return null;
  const trimmed = pos.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

/** Extracts `{ agent, sub? }` from raw `"session"` stream subscription params for RPC catch-up. */
export function extractSessionResyncParams(rawParams: unknown): { agent: string; sub?: string } | null {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) return null;
  const rec = rawParams as { agent?: unknown; sub?: unknown };
  const agent = typeof rec.agent === "string" && rec.agent.trim() ? rec.agent.trim() : "";
  if (!agent) return null;
  const sub = typeof rec.sub === "string" && rec.sub.trim() ? rec.sub.trim() : undefined;
  return sub ? { agent, sub } : { agent };
}

/**
 * Pure delta vs snapshot catch-up planner after a channel switch, WS reconnect, or visibility wake:
 * - Drops stale responses when the session rotated to a different key -> upgrades cleanly to `"replace"`.
 * - Delivers only strictly newer events when the cursor is inside the fetched page window.
 * - Upgrades to `"replace"` when the gap exceeded the page window (`more === true` and cursor absent).
 */
export function planClientSessionCatchup(
  cursor: SessionStreamCursor | undefined,
  page: SessionCatchupPage,
  expectedSessionKey?: string | null,
  opts?: { startedWindowSeq?: number },
): ClientSessionCatchupPlan {
  const pageSessionKey = typeof page.sessionKey === "string" && page.sessionKey.trim() ? page.sessionKey.trim() : null;
  if (!pageSessionKey) return { mode: "noop" };
  const events = Array.isArray(page.events) ? page.events : [];
  const more = Boolean(page.more);
  const nextBefore = typeof page.nextBefore === "string" && page.nextBefore.trim() ? page.nextBefore.trim() : null;

  // Fence stale RPC responses from a superseded session: if the stream already rotated from
  // `expectedSessionKey` (A) to a newer `cursor.sessionKey` (B), drop the late A response!
  if (
    expectedSessionKey &&
    cursor?.sessionKey &&
    cursor.sessionKey !== expectedSessionKey &&
    pageSessionKey === expectedSessionKey
  ) {
    return { mode: "noop" };
  }
  if (cursor?.sessionKey && cursor.sessionKey !== pageSessionKey) {
    return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
  }
  if (!cursor || (!cursor.lastEventId && !cursor.lastPos)) {
    return events.length ? { mode: "delta", events } : { mode: "noop" };
  }
  if (page.delta === true) {
    if (page.unchanged === true && events.length === 0) return { mode: "noop" };
    return events.length ? { mode: "delta", events } : { mode: "noop" };
  }

  // Authoritative full page received (either fail-closed delta fallback or legacy host).
  // When tracked window metadata exists, verify exact prefix/tail/partial alignment before slicing delta;
  // any mid-hole, mid-edit, tail-change, trim, empty authoritative clear, or >32 partial overflow upgrades to replace!
  if (cursor.recentWindow !== undefined) {
    const win = cursor.recentWindow;
    if (!events.length) {
      return win.length > 0 || more
        ? { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore }
        : { mode: "noop" };
    }
    // Guard against stale in-flight catch-up overwriting newer live stream events appended while RPC was pending.
    if (
      opts?.startedWindowSeq !== undefined &&
      cursor.windowSeq !== undefined &&
      cursor.windowSeq > opts.startedWindowSeq &&
      events.length < win.length
    ) {
      const startOffset = win.findIndex((w) => w.id === events[0]?.id);
      if (startOffset >= 0 && startOffset + events.length < win.length) {
        let isStalePrefix = true;
        for (let i = 0; i < events.length; i += 1) {
          const w = win[startOffset + i]!;
          const ev = events[i]!;
          if (ev.id !== w.id || computeConvEventFingerprint(ev as unknown as ConvEvent) !== w.sig) {
            isStalePrefix = false;
            break;
          }
        }
        if (isStalePrefix) return { mode: "noop" };
      }
    }
    if (cursor.partialOverflow) {
      return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
    }
    const anchorIdx = cursor.lastEventId ? events.findIndex((e) => e.id === cursor.lastEventId) : -1;
    const winTailIdx = win.length - 1;
    if (anchorIdx < 0 || winTailIdx < 0 || win[winTailIdx]!.id !== cursor.lastEventId) {
      return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
    }
    const anchorEv = events[anchorIdx]!;
    if (cursor.lastEventSig && computeConvEventFingerprint(anchorEv as unknown as ConvEvent) !== cursor.lastEventSig) {
      return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
    }
    const pagePrefixLen = anchorIdx;
    const winPrefixLen = winTailIdx;
    if (pagePrefixLen > winPrefixLen || (pagePrefixLen < winPrefixLen && !more)) {
      return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
    }
    const shift = winPrefixLen - pagePrefixLen;
    const changedPartials: SessionCatchupPage["events"] = [];
    for (let i = 0; i < pagePrefixLen; i += 1) {
      const w = win[shift + i]!;
      const ev = events[i]!;
      if (ev.id !== w.id) {
        return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
      }
      const evSig = computeConvEventFingerprint(ev as unknown as ConvEvent);
      if (w.partial) {
        if (ev.partial !== true || evSig !== w.sig) changedPartials.push(ev);
      } else if (evSig !== w.sig) {
        return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
      }
    }
    const appended = events.slice(anchorIdx + 1);
    const combined = changedPartials.length ? [...changedPartials, ...appended] : appended;
    return combined.length ? { mode: "delta", events: combined } : { mode: "noop" };
  }

  if (!events.length) {
    return more ? { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore } : { mode: "noop" };
  }
  const pendingSet = new Set(cursor.pendingPartialIds ?? []);
  const finishDelta = (delta: SessionCatchupPage["events"]): ClientSessionCatchupPlan => {
    if (!pendingSet.size) return delta.length ? { mode: "delta", events: delta } : { mode: "noop" };
    const allIds = new Set(events.map((e) => e.id));
    if (more && [...pendingSet].some((id) => !allIds.has(id))) {
      return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
    }
    const inDelta = new Set(delta.map((e) => e.id));
    const prior = events.filter((e) => pendingSet.has(e.id) && !inDelta.has(e.id));
    const combined = prior.length ? [...prior, ...delta] : delta;
    return combined.length ? { mode: "delta", events: combined } : { mode: "noop" };
  };
  if (cursor.lastEventId) {
    const idx = events.findIndex((e) => e.id === cursor.lastEventId);
    if (idx >= 0) {
      return finishDelta(events.slice(idx + 1));
    }
  }
  if (cursor.lastPos) {
    const targetNum = parsePosNum(cursor.lastPos);
    const firstNum = parsePosNum(events[0]?.pos);
    if (targetNum !== null && firstNum !== null) {
      if (targetNum < firstNum && more) {
        return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
      }
      const delta = events.filter((e) => {
        const p = parsePosNum(e.pos);
        return p !== null ? p > targetNum : true;
      });
      return finishDelta(delta);
    }
    const exactIdx = events.findIndex((e) => e.pos === cursor.lastPos);
    if (exactIdx >= 0) {
      return finishDelta(events.slice(exactIdx + 1));
    }
  }
  return more
    ? { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore }
    : { mode: "delta", events };
}

/**
 * Bounded per-subscription cursor & A/B late-frame guard for `session` streams.
 * Preserves monotonic progress across transport rehomes (`rename`) and blocks late frames
 * belonging to a superseded session after A/B switches or `session_replace`.
 */
const MAX_OPEN_PARTIALS_PER_STREAM = 32;

export class SessionStreamCursorTracker {
  private readonly cursors = new Map<string, SessionStreamCursor>();
  private readonly epochs = new Map<string, number>();
  private readonly openPartials = new Map<string, Map<string, string | null>>();
  private readonly windowSeqs = new Map<string, number>();
  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  get(subId: string): SessionStreamCursor | undefined {
    return this.cursors.get(subId);
  }

  getEpoch(subId: string): number {
    return this.epochs.get(subId) ?? 0;
  }

  private bumpEpoch(subId: string): void {
    this.epochs.set(subId, (this.epochs.get(subId) ?? 0) + 1);
  }

  private nextWindowSeq(subId: string): number {
    const next = (this.windowSeqs.get(subId) ?? 0) + 1;
    this.windowSeqs.set(subId, next);
    return next;
  }

  private setPartialState(subId: string, id: string | null, pos: string | null, isPartial: boolean): void {
    if (!id) return;
    let map = this.openPartials.get(subId);
    if (isPartial) {
      if (!map) {
        map = new Map();
        this.openPartials.set(subId, map);
      }
      if (!map.has(id) && map.size >= MAX_OPEN_PARTIALS_PER_STREAM) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(id, pos);
    } else if (map) {
      map.delete(id);
      if (map.size === 0) this.openPartials.delete(subId);
    }
  }

  private pendingIdsOf(subId: string): string[] | undefined {
    const map = this.openPartials.get(subId);
    return map && map.size > 0 ? [...map.keys()] : undefined;
  }

  private earliestPartialOf(subId: string): { id: string; pos: string | null } | null {
    const map = this.openPartials.get(subId);
    if (!map || map.size === 0) return null;
    let bestId: string | null = null;
    let bestPos: string | null = null;
    let bestNum: number | null = null;
    for (const [id, pos] of map) {
      const n = parsePosNum(pos);
      if (bestId === null || (n !== null && (bestNum === null || n < bestNum))) {
        bestId = id; bestPos = pos; bestNum = n;
      }
    }
    return bestId ? { id: bestId, pos: bestPos } : null;
  }

  setSession(subId: string, sessionKey: string | null | undefined): void {
    const clean = typeof sessionKey === "string" && sessionKey.trim() ? sessionKey.trim() : null;
    if (!clean) return;
    const prev = this.cursors.get(subId);
    if (prev && prev.sessionKey === clean) return;
    this.bumpEpoch(subId);
    this.openPartials.delete(subId);
    this.upsert(subId, { sessionKey: clean, lastPos: null, lastEventId: null, lastTs: 0, lastDeliveredAt: this.now() });
  }

  /** Returns true when a late incoming frame belongs to a different session than the stream's active session. */
  isLateCrossSessionEvent(subId: string, rawEvent: unknown): boolean {
    const cur = this.cursors.get(subId);
    if (!cur?.sessionKey || !rawEvent || typeof rawEvent !== "object") return false;
    const rec = rawEvent as { kind?: unknown; event?: { session?: unknown } };
    if (rec.kind !== "session" && rec.kind !== "session_event") return false;
    const evSession = typeof rec.event?.session === "string" && rec.event.session.trim() ? rec.event.session.trim() : null;
    return Boolean(evSession && evSession !== cur.sessionKey);
  }

  observe(subId: string, rawEvent: unknown): void {
    if (!rawEvent || typeof rawEvent !== "object") return;
    const rec = rawEvent as {
      kind?: unknown;
      sessionKey?: unknown;
      nextSessionKey?: unknown;
      events?: Array<{ id?: unknown; pos?: unknown; ts?: unknown; session?: unknown; partial?: unknown }>;
      event?: { id?: unknown; pos?: unknown; ts?: unknown; session?: unknown; partial?: unknown };
    };
    const t = this.now();
    if (rec.kind === "session_cleared") {
      const nextKey = typeof rec.nextSessionKey === "string" && rec.nextSessionKey.trim() ? rec.nextSessionKey.trim() : null;
      this.bumpEpoch(subId);
      this.openPartials.delete(subId);
      this.upsert(subId, { sessionKey: nextKey, lastPos: null, lastEventId: null, lastTs: 0, lastDeliveredAt: t, recentWindow: [], partialOverflow: false, windowSeq: this.nextWindowSeq(subId) });
      return;
    }
    if (rec.kind === "session_replace") {
      const prevKey = this.cursors.get(subId)?.sessionKey ?? null;
      const nextKey = typeof rec.sessionKey === "string" && rec.sessionKey.trim() ? rec.sessionKey.trim() : prevKey;
      // Always bump epoch on replace (including same-key clear/rewind) so pre-replace in-flight RPCs cannot re-inject cleared events.
      this.bumpEpoch(subId);
      this.openPartials.delete(subId);
      const allEvents = Array.isArray(rec.events) ? rec.events : [];
      let totalOpenPartials = 0;
      for (const ev of allEvents) {
        if (ev?.partial === true && typeof ev.id === "string" && ev.id) {
          totalOpenPartials += 1;
          this.setPartialState(subId, ev.id, typeof ev.pos === "string" && ev.pos.trim() ? ev.pos.trim() : null, true);
        }
      }
      const recentWindow: SessionCursorWindowEntry[] = [];
      const winSlice = allEvents.slice(-SESSION_STREAM_CATCHUP_LIMIT);
      for (const ev of winSlice) {
        if (!ev || typeof ev.id !== "string" || !ev.id) continue;
        recentWindow.push({
          id: ev.id,
          pos: typeof ev.pos === "string" && ev.pos.trim() ? ev.pos.trim() : null,
          sig: computeConvEventFingerprint(ev as unknown as ConvEvent),
          ...(ev.partial === true ? { partial: true } : {}),
        });
      }
      const tail = allEvents.length > 0 ? allEvents[allEvents.length - 1] : undefined;
      const pendingPartialIds = this.pendingIdsOf(subId);
      const tailSig = tail ? computeConvEventFingerprint(tail as unknown as ConvEvent) : undefined;
      this.upsert(subId, {
        sessionKey: nextKey,
        lastPos: typeof tail?.pos === "string" ? tail.pos : null,
        lastEventId: typeof tail?.id === "string" ? tail.id : null,
        ...(tailSig ? { lastEventSig: tailSig } : {}),
        lastTs: typeof tail?.ts === "number" ? tail.ts : 0,
        lastDeliveredAt: t,
        ...(pendingPartialIds ? { pendingPartialIds } : {}),
        recentWindow,
        partialOverflow: totalOpenPartials > MAX_OPEN_PARTIALS_PER_STREAM,
        windowSeq: this.nextWindowSeq(subId),
      });
      return;
    }
    if ((rec.kind === "session" || rec.kind === "session_event") && rec.event) {
      const ev = rec.event;
      const prev = this.cursors.get(subId);
      const evSession = typeof ev.session === "string" && ev.session.trim() ? ev.session.trim() : prev?.sessionKey ?? null;
      const evId = typeof ev.id === "string" && ev.id ? ev.id : null;
      const evPos = typeof ev.pos === "string" && ev.pos.trim() ? ev.pos.trim() : null;
      const isPartial = ev.partial === true;
      this.setPartialState(subId, evId, evPos, isPartial);
      const nextPos = evPos ?? prev?.lastPos ?? null;
      const prevNum = parsePosNum(prev?.lastPos);
      const nextNum = parsePosNum(nextPos);
      const posRegressed = prevNum !== null && nextNum !== null && nextNum < prevNum;
      const pendingPartialIds = this.pendingIdsOf(subId);
      const evSig = computeConvEventFingerprint(ev as unknown as ConvEvent);
      let recentWindow = prev?.recentWindow ? prev.recentWindow.slice() : [];
      if (evId) {
        const entry: SessionCursorWindowEntry = { id: evId, pos: evPos, sig: evSig, ...(isPartial ? { partial: true } : {}) };
        const existingIdx = recentWindow.findIndex((item) => item.id === evId);
        if (existingIdx >= 0) {
          recentWindow[existingIdx] = entry;
        } else {
          recentWindow.push(entry);
          if (posRegressed) {
            recentWindow.sort((a, b) => {
              const an = parsePosNum(a.pos);
              const bn = parsePosNum(b.pos);
              if (an !== null && bn !== null) return an - bn;
              return 0;
            });
          }
          if (recentWindow.length > SESSION_STREAM_CATCHUP_LIMIT) {
            recentWindow = recentWindow.slice(-SESSION_STREAM_CATCHUP_LIMIT);
          }
        }
      }
      const winTail = recentWindow.length > 0 ? recentWindow[recentWindow.length - 1] : undefined;
      const openCount = recentWindow.reduce((acc, item) => acc + (item.partial ? 1 : 0), 0);
      this.upsert(subId, {
        sessionKey: evSession,
        lastPos: posRegressed ? prev!.lastPos : (winTail ? winTail.pos : (evId ? evPos : nextPos)),
        lastEventId: posRegressed ? prev!.lastEventId : (winTail?.id ?? evId ?? prev?.lastEventId ?? null),
        lastEventSig: posRegressed ? prev?.lastEventSig : (winTail?.sig ?? evSig ?? prev?.lastEventSig),
        lastTs: Math.max(prev?.lastTs ?? 0, typeof ev.ts === "number" ? ev.ts : 0),
        lastDeliveredAt: t,
        ...(pendingPartialIds ? { pendingPartialIds } : {}),
        recentWindow,
        partialOverflow: Boolean(prev?.partialOverflow && isPartial) || openCount > MAX_OPEN_PARTIALS_PER_STREAM,
        windowSeq: this.nextWindowSeq(subId),
      });
    }
  }

  rename(oldSubId: string, newSubId: string): void {
    const cur = this.cursors.get(oldSubId);
    if (cur) {
      this.cursors.delete(oldSubId);
      this.cursors.set(newSubId, cur);
    }
    const ep = this.epochs.get(oldSubId);
    if (ep !== undefined) {
      this.epochs.delete(oldSubId);
      this.epochs.set(newSubId, ep);
    }
    const partials = this.openPartials.get(oldSubId);
    if (partials) {
      this.openPartials.delete(oldSubId);
      this.openPartials.set(newSubId, partials);
    }
    const seq = this.windowSeqs.get(oldSubId);
    if (seq !== undefined) {
      this.windowSeqs.delete(oldSubId);
      this.windowSeqs.set(newSubId, seq);
    }
  }

  buildSubscribeParams(subId: string, rawParams: unknown, needsResync: boolean): unknown {
    if (!needsResync || !rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) return rawParams;
    const cur = this.cursors.get(subId);
    const earliestPartial = this.earliestPartialOf(subId);
    const pendingPartialIds = this.pendingIdsOf(subId);
    const anchor = earliestPartial ?? (cur?.lastEventId || cur?.lastPos ? { id: cur.lastEventId, pos: cur.lastPos } : null);
    const afterId = anchor?.id ?? undefined;
    const afterPos = anchor?.pos ?? undefined;
    return {
      ...(rawParams as Record<string, unknown>),
      resync: true,
      ...(afterPos ? { afterPos } : {}),
      ...(afterId ? { afterId } : {}),
      ...(pendingPartialIds ? { pendingPartialIds } : {}),
    };
  }

  delete(subId: string): void {
    this.cursors.delete(subId);
    this.epochs.delete(subId);
    this.openPartials.delete(subId);
    this.windowSeqs.delete(subId);
  }

  clear(): void {
    this.cursors.clear();
    this.epochs.clear();
    this.openPartials.clear();
    this.windowSeqs.clear();
  }

  private upsert(subId: string, cursor: SessionStreamCursor): void {
    this.cursors.delete(subId);
    while (this.cursors.size >= MAX_SESSION_CURSOR_TRACKERS) {
      const oldest = this.cursors.keys().next().value;
      if (oldest === undefined) break;
      this.cursors.delete(oldest);
      this.epochs.delete(oldest);
      this.openPartials.delete(oldest);
      this.windowSeqs.delete(oldest);
    }
    this.cursors.set(subId, cursor);
  }
}

const RELAY_SEEN_NOTICES_STORAGE_KEY = "pocket.relay.seen-notices.v1";
export const MAX_SEEN_NOTICE_IDS = 100;

export function loadPersistedSeenNotices(): { ids: Set<string>; lastTs: number } {
  const ids = new Set<string>();
  let lastTs = 0;
  if (typeof localStorage === "undefined") return { ids, lastTs };
  try {
    const raw = localStorage.getItem(RELAY_SEEN_NOTICES_STORAGE_KEY);
    if (!raw) return { ids, lastTs };
    const parsed = JSON.parse(raw) as { ids?: unknown; lastTs?: unknown } | null;
    if (parsed && typeof parsed === "object") {
      if (Array.isArray(parsed.ids)) {
        for (const id of parsed.ids) {
          if (typeof id === "string" && id) ids.add(id);
          if (ids.size >= MAX_SEEN_NOTICE_IDS) break;
        }
      }
      if (typeof parsed.lastTs === "number" && Number.isFinite(parsed.lastTs) && parsed.lastTs > 0) {
        lastTs = parsed.lastTs;
      }
    }
  } catch {
    // Ignore storage errors cleanly.
  }
  return { ids, lastTs };
}

export function savePersistedSeenNotices(ids: ReadonlySet<string>, lastTs: number): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      RELAY_SEEN_NOTICES_STORAGE_KEY,
      JSON.stringify({ ids: [...ids].slice(-MAX_SEEN_NOTICE_IDS), lastTs }),
    );
  } catch {
    // Ignore storage errors cleanly.
  }
}

/**
 * Executes a single deduplicated delta/snapshot session catch-up fetch over the active transport,
 * delivering either missed delta events or an in-place `session_replace` snapshot into `onEvent`.
 */
export async function executeSessionStreamCatchup(opts: {
  subId: string | (() => string);
  isStillActive: () => boolean;
  fetchPage: () => Promise<SessionCatchupPage>;
  cursors: SessionStreamCursorTracker;
  onEvent: (ev: unknown) => void;
  onError?: (err: unknown) => void;
}): Promise<void> {
  const resolveId = () => (typeof opts.subId === "function" ? opts.subId() : opts.subId);
  const startId = resolveId();
  const startEpoch = opts.cursors.getEpoch(startId);
  const startSessionKey = opts.cursors.get(startId)?.sessionKey ?? null;
  const startWindowSeq = opts.cursors.get(startId)?.windowSeq;
  try {
    const page = await opts.fetchPage();
    if (!opts.isStillActive()) return;
    const liveId = resolveId();
    // Drop late catch-up responses if the stream rotated or cleared while this RPC was in flight.
    if (opts.cursors.getEpoch(liveId) !== startEpoch) return;
    const plan = planClientSessionCatchup(opts.cursors.get(liveId), page, startSessionKey, {
      startedWindowSeq: startWindowSeq,
    });
    if (plan.mode === "replace") {
      const ev = {
        kind: "session_replace",
        sessionKey: plan.sessionKey,
        events: plan.events,
        more: plan.more,
        nextBefore: plan.nextBefore,
        reason: "rotate",
        boundaryTs: Date.now(),
        at: Date.now(),
      };
      opts.cursors.observe(liveId, ev);
      opts.onEvent(ev);
    } else if (plan.mode === "delta") {
      const at = Date.now();
      for (const item of plan.events) {
        if (!opts.isStillActive()) break;
        const curId = resolveId();
        const ev = { kind: "session", event: item, at };
        if (opts.cursors.isLateCrossSessionEvent(curId, ev)) continue;
        opts.cursors.observe(curId, ev);
        opts.onEvent(ev);
      }
    }
  } catch (err) {
    opts.onError?.(err);
  }
}

export {
  LEGACY_WS_AUTH_CACHE_TTL_MS,
  RELAY_STREAM_TICKET_PATH,
  RELAY_STREAM_TICKET_TIMEOUT_MS,
  RELAY_WS_AUTH_SUBPROTOCOL_PREFIX,
  RELAY_WS_SUBPROTOCOL,
  RELAY_WS_TICKET_SUBPROTOCOL_PREFIX,
  buildSyncWsConnectPlan,
  buildWsAuthSubprotocols,
  cleanWsUrlFor,
  clearServerLegacyWsAuth,
  isServerMarkedLegacyWsAuth,
  isValidWsSubprotocolValue,
  legacyQueryWsUrlFor,
  markServerLegacyWsAuth,
  requestRelayStreamTicket,
  resetRelayWsAuthStateForTest,
  resolveAsyncWsConnectPlan,
  type RelayStreamTicketResult,
  type RelayStreamTicketScope,
  type RelayWsConnectPlan,
} from "./relayWsAuth";

/** Legacy query-authenticated URL builder preserved strictly for `<= beta.29` Relay fallback & existing contracts. */
export function wsUrlFor(server: string, path: string, token: string): string {
  const base = server.trim().replace(/\/+$/, "");
  const proto = /^http:\/\//i.test(base) ? "ws://" : "wss://";
  const host = base.replace(/^https?:\/\//i, "");
  const sep = path.includes("?") ? "&" : "?";
  return `${proto}${host}${path}${sep}token=${encodeURIComponent(token)}`;
}

export const OPTIONAL_PROBE_RPC_METHODS: ReadonlySet<string> = new Set([
  "host.quotas",
  "host.metrics",
  "restore.list",
  "restore.settings.get",
  "herdr.doc.get",
]);

/** Optional background probe RPCs that older hostd daemons may not implement (`code: "unsupported"`). */
export function isCacheableUnsupportedProbeMethod(method: string): boolean {
  return OPTIONAL_PROBE_RPC_METHODS.has(method);
}

/**
 * Local loopback direct links (`127.0.0.1` via `hostd-direct.json`) must survive remote relay
 * auth revocation or outage so local terminals, spaces, and agents are never disrupted.
 */
export function shouldPreserveLocalDirectOnRemoteAuthFailure(linkKind?: string | null): boolean {
  return linkKind === "local";
}
