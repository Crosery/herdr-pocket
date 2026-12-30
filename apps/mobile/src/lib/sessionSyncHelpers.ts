/**
 * Pure session-sync, fast bind retry, WAN P2P -> Relay zero-tolerance failover,
 * and per-subscription cursor catch-up / A/B late-frame guards shared across Mobile
 * runtime (`apps/mobile/src/lib/relay.ts`) and unit tests without React Native dependencies.
 */

/** Fast exponential retry delays (ms) for binding newly opened unbound agent sessions on Mobile (`1s -> 2s -> 4s -> 8s`). */
export const MOBILE_FAST_BIND_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000] as const;
/** Ratio over Relay RTT at which Mobile WAN P2P yields session/control traffic immediately to Relay. */
export const MOBILE_DIRECT_VS_RELAY_RTT_MULTIPLIER = 3;
/** Minimum RTT floor (ms) before triggering `directRtt > relayRtt * 3` failover on Mobile. */
export const MOBILE_DIRECT_VS_RELAY_RTT_MIN_FLOOR_MS = 45;
/** Tight timeout ceiling (ms) for WAN P2P session/doc control reads when Relay is online. */
export const MOBILE_DIRECT_SESSION_RPC_FAST_TIMEOUT_MS = 1_800;
/** Cooldown (ms) during which a degraded WAN P2P link stays bypassed in favor of Relay for session/control traffic. */
export const MOBILE_DIRECT_FAILOVER_COOLDOWN_MS = 45_000;
/** Maximum per-session cursors tracked by `MobileSessionCatchupTracker`. */
const MAX_MOBILE_CATCHUP_CURSORS = 32;
const MAX_MOBILE_DIRECT_PREF_ENTRIES = 64;

const MOBILE_SESSION_CONTROL_METHODS: ReadonlySet<string> = new Set([
  "session.events",
  "session.children",
  "herdr.doc.get",
  "agents.list",
]);

/** Computes bounded fast exponential retry delay (ms) for Mobile unbound session discovery (`1s -> 2s -> 4s -> 8s`). */
export function computeMobileFastBindRetryDelayMs(attempt: number): number {
  const idx = Math.max(0, Math.min(MOBILE_FAST_BIND_RETRY_DELAYS_MS.length - 1, Math.floor(attempt)));
  return MOBILE_FAST_BIND_RETRY_DELAYS_MS[idx]!;
}

/** True when a Mobile `session` stream getting `not_found` for a live non-shell agent should fast-retry binding. */
export function shouldScheduleMobileFastBindRetry(
  agent: { isShell?: boolean; exitedToShell?: boolean; dormant?: boolean } | undefined,
  attempt: number,
): boolean {
  if (!agent || agent.isShell || agent.exitedToShell || agent.dormant) return false;
  return attempt >= 0 && attempt < MOBILE_FAST_BIND_RETRY_DELAYS_MS.length;
}

/** True for Mobile WAN P2P transports (`webrtc-p2p` or `mapped-tcp-p2p`). */
export function isMobileWanP2pKind(kind?: string | null): boolean {
  return kind === "webrtc-p2p" || kind === "mapped-tcp-p2p";
}

/** True when Mobile should immediately route session reads/streams over Relay due to timeout or `P2P RTT > Relay RTT * 3`. */
export function shouldMobileFailoverDirectSessionToRelay(opts: {
  relayReady: boolean;
  isWanP2p: boolean;
  timedOut?: boolean;
  directRttMs?: number | null;
  relayRttMs?: number | null;
}): boolean {
  if (!opts.relayReady || !opts.isWanP2p) return false;
  if (opts.timedOut) return true;
  if (
    typeof opts.directRttMs === "number" &&
    Number.isFinite(opts.directRttMs) &&
    opts.directRttMs > 0 &&
    typeof opts.relayRttMs === "number" &&
    Number.isFinite(opts.relayRttMs) &&
    opts.relayRttMs > 0
  ) {
    return opts.directRttMs > Math.max(MOBILE_DIRECT_VS_RELAY_RTT_MIN_FLOOR_MS, opts.relayRttMs * MOBILE_DIRECT_VS_RELAY_RTT_MULTIPLIER);
  }
  return false;
}

/** Tightens WAN P2P timeout on Mobile for session/doc reads when Relay is online. */
export function resolveMobileSessionControlTimeoutMs(opts: {
  kind?: string | null;
  method: string;
  baseTimeoutMs: number;
  relayReady: boolean;
}): number {
  if (!opts.relayReady || !isMobileWanP2pKind(opts.kind)) return opts.baseTimeoutMs;
  if (!MOBILE_SESSION_CONTROL_METHODS.has(opts.method)) return opts.baseTimeoutMs;
  return Math.min(opts.baseTimeoutMs, MOBILE_DIRECT_SESSION_RPC_FAST_TIMEOUT_MS);
}

/** True when a first timeout on Mobile WAN P2P should immediately mark Relay preference for this host/link. */
export function isMobileSessionControlMethod(method: string): boolean {
  return MOBILE_SESSION_CONTROL_METHODS.has(method);
}

/** Per-host Relay preference tracker for degraded Mobile WAN P2P links. */
export class MobileDirectRelayPreferenceTracker {
  private readonly entries = new Map<string, { linkRef: object; until: number; reason: string }>();
  private readonly now: () => number;

  constructor(now: () => number = () => Date.now()) {
    this.now = now;
  }

  markPreferRelay(hostId: string, linkRef: object, reason: string, cooldownMs = MOBILE_DIRECT_FAILOVER_COOLDOWN_MS): void {
    this.entries.delete(hostId);
    while (this.entries.size >= MAX_MOBILE_DIRECT_PREF_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(hostId, { linkRef, until: this.now() + Math.max(1_000, cooldownMs), reason });
  }

  shouldPreferRelay(hostId: string, linkRef: object): boolean {
    const entry = this.entries.get(hostId);
    if (!entry) return false;
    if (entry.linkRef !== linkRef || this.now() >= entry.until) {
      this.entries.delete(hostId);
      return false;
    }
    return true;
  }

  clearHost(hostId: string): void {
    this.entries.delete(hostId);
  }

  clear(): void {
    this.entries.clear();
  }
}

/** Single decision helper used by Mobile `SocketLink.rehome` and `SocketLink.callOnce`. */
export function shouldMobilePreferRelayOverDirect(opts: {
  relayOpen: boolean;
  hostId: string;
  link: { kind?: string | null; getRttMs?: () => number | null };
  relayRttMs: number | null | undefined;
  stream?: string;
  relayPref?: MobileDirectRelayPreferenceTracker;
}): boolean {
  if (!opts.relayOpen) return false;
  if (opts.stream === "portal") return false;
  const isWan = isMobileWanP2pKind(opts.link.kind);
  if (!isWan) return false;
  if (opts.relayPref?.shouldPreferRelay(opts.hostId, opts.link)) return true;
  const directRttMs = typeof opts.link.getRttMs === "function" ? opts.link.getRttMs() : null;
  return shouldMobileFailoverDirectSessionToRelay({
    relayReady: opts.relayOpen,
    isWanP2p: isWan,
    directRttMs,
    relayRttMs: opts.relayRttMs,
  });
}

export interface MobileSessionCursor {
  sessionKey: string | null;
  lastPos: string | null;
  lastEventId: string | null;
  lastTs: number;
  pendingPartialIds?: string[];
}

export interface MobileCatchupPage {
  sessionKey?: string | null;
  events: Array<{ id: string; pos?: string; ts?: number; session?: string }>;
  more?: boolean;
  nextBefore?: string | null;
}

export type MobileCatchupVerdict =
  | { mode: "noop" }
  | { mode: "delta"; events: MobileCatchupPage["events"] }
  | { mode: "replace"; sessionKey: string; events: MobileCatchupPage["events"]; more: boolean; nextBefore: string | null };

function parseMobilePosNum(pos?: string | null): number | null {
  if (typeof pos !== "string") return null;
  const trimmed = pos.trim();
  if (!trimmed || !/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return Number.isSafeInteger(n) ? n : null;
}

/**
 * Bounded per-subscription cursor & A/B late-frame guard wired directly into Mobile
 * `SocketLink` for WS reconnect, transport rehome, and `session_replace` protection.
 */
const MAX_MOBILE_OPEN_PARTIALS_PER_STREAM = 32;

export class MobileSessionCatchupTracker {
  private readonly cursors = new Map<string, MobileSessionCursor>();
  private readonly epochs = new Map<string, number>();
  private readonly openPartials = new Map<string, Map<string, string | null>>();

  get(key: string): MobileSessionCursor | undefined {
    return this.cursors.get(key);
  }

  getEpoch(key: string): number {
    return this.epochs.get(key) ?? 0;
  }

  private bumpEpoch(key: string): void {
    this.epochs.set(key, (this.epochs.get(key) ?? 0) + 1);
  }

  private setPartialState(key: string, id: string | null, pos: string | null, isPartial: boolean): void {
    if (!id) return;
    let map = this.openPartials.get(key);
    if (isPartial) {
      if (!map) {
        map = new Map();
        this.openPartials.set(key, map);
      }
      if (!map.has(id) && map.size >= MAX_MOBILE_OPEN_PARTIALS_PER_STREAM) {
        const oldest = map.keys().next().value;
        if (oldest !== undefined) map.delete(oldest);
      }
      map.set(id, pos);
    } else if (map) {
      map.delete(id);
      if (map.size === 0) this.openPartials.delete(key);
    }
  }

  private pendingIdsOf(key: string): string[] | undefined {
    const map = this.openPartials.get(key);
    return map && map.size > 0 ? [...map.keys()] : undefined;
  }

  private earliestPartialOf(key: string): { id: string; pos: string | null } | null {
    const map = this.openPartials.get(key);
    if (!map || map.size === 0) return null;
    let bestId: string | null = null;
    let bestPos: string | null = null;
    let bestNum: number | null = null;
    for (const [id, pos] of map) {
      const n = parseMobilePosNum(pos);
      if (bestId === null || (n !== null && bestNum !== null && n < bestNum)) {
        bestId = id;
        bestPos = pos;
        bestNum = n;
      }
    }
    return bestId ? { id: bestId, pos: bestPos } : null;
  }

  setSession(key: string, sessionKey: string | null | undefined): void {
    const clean = typeof sessionKey === "string" && sessionKey.trim() ? sessionKey.trim() : null;
    if (!clean) return;
    const prev = this.cursors.get(key);
    if (prev?.sessionKey === clean) return;
    this.bumpEpoch(key);
    this.openPartials.delete(key);
    this.upsert(key, { sessionKey: clean, lastPos: null, lastEventId: null, lastTs: 0 });
  }

  /** Rejects late stream frames from an old session after A/B switching or `session_replace`. */
  isLateEvent(key: string, eventSessionKey?: string | null): boolean {
    const cur = this.cursors.get(key);
    const clean = typeof eventSessionKey === "string" && eventSessionKey.trim() ? eventSessionKey.trim() : null;
    return Boolean(cur?.sessionKey && clean && cur.sessionKey !== clean);
  }

  /** Raw stream-frame guard wired into Mobile `SocketLink.onFrame("stream_event")`. */
  isLateRawEvent(key: string, rawEvent: unknown): boolean {
    if (!rawEvent || typeof rawEvent !== "object") return false;
    const rec = rawEvent as { kind?: unknown; event?: { session?: unknown } };
    if (rec.kind !== "session" && rec.kind !== "session_event") return false;
    const evSession = typeof rec.event?.session === "string" ? rec.event.session : null;
    return this.isLateEvent(key, evSession);
  }

  observeEvent(key: string, ev: { id?: string; pos?: string; ts?: number; session?: string; partial?: boolean }): void {
    const prev = this.cursors.get(key);
    const sessionKey = typeof ev.session === "string" && ev.session.trim() ? ev.session.trim() : prev?.sessionKey ?? null;
    const evId = typeof ev.id === "string" && ev.id ? ev.id : null;
    const evPos = typeof ev.pos === "string" && ev.pos.trim() ? ev.pos.trim() : null;
    this.setPartialState(key, evId, evPos, ev.partial === true);
    const nextPos = evPos ?? prev?.lastPos ?? null;
    const prevNum = parseMobilePosNum(prev?.lastPos);
    const nextNum = parseMobilePosNum(nextPos);
    const regressed = prevNum !== null && nextNum !== null && nextNum < prevNum;
    const pendingPartialIds = this.pendingIdsOf(key);
    this.upsert(key, {
      sessionKey,
      lastPos: regressed ? prev!.lastPos : nextPos,
      lastEventId: regressed ? prev!.lastEventId : (evId ?? prev?.lastEventId ?? null),
      lastTs: Math.max(prev?.lastTs ?? 0, typeof ev.ts === "number" ? ev.ts : 0),
      ...(pendingPartialIds ? { pendingPartialIds } : {}),
    });
  }

  /** Observes any Mobile `session` stream frame (`session`, `session_event`, `session_replace`, `session_cleared`). */
  observeRawEvent(key: string, rawEvent: unknown): void {
    if (!rawEvent || typeof rawEvent !== "object") return;
    const rec = rawEvent as {
      kind?: unknown;
      sessionKey?: unknown;
      nextSessionKey?: unknown;
      events?: Array<{ id?: unknown; pos?: unknown; ts?: unknown; session?: unknown; partial?: unknown }>;
      event?: { id?: unknown; pos?: unknown; ts?: unknown; session?: unknown; partial?: unknown };
    };
    if (rec.kind === "session_cleared") {
      const nextKey = typeof rec.nextSessionKey === "string" && rec.nextSessionKey.trim() ? rec.nextSessionKey.trim() : null;
      this.bumpEpoch(key);
      this.openPartials.delete(key);
      this.upsert(key, { sessionKey: nextKey, lastPos: null, lastEventId: null, lastTs: 0 });
      return;
    }
    if (rec.kind === "session_replace") {
      const prevKey = this.cursors.get(key)?.sessionKey ?? null;
      const nextKey = typeof rec.sessionKey === "string" && rec.sessionKey.trim() ? rec.sessionKey.trim() : prevKey;
      this.bumpEpoch(key);
      this.openPartials.delete(key);
      if (Array.isArray(rec.events)) {
        for (const ev of rec.events) {
          if (ev?.partial === true && typeof ev.id === "string" && ev.id) {
            this.setPartialState(key, ev.id, typeof ev.pos === "string" && ev.pos.trim() ? ev.pos.trim() : null, true);
          }
        }
      }
      const tail = Array.isArray(rec.events) && rec.events.length > 0 ? rec.events[rec.events.length - 1] : undefined;
      const pendingPartialIds = this.pendingIdsOf(key);
      this.upsert(key, {
        sessionKey: nextKey,
        lastPos: typeof tail?.pos === "string" ? tail.pos : null,
        lastEventId: typeof tail?.id === "string" ? tail.id : null,
        lastTs: typeof tail?.ts === "number" ? tail.ts : 0,
        ...(pendingPartialIds ? { pendingPartialIds } : {}),
      });
      return;
    }
    if ((rec.kind === "session" || rec.kind === "session_event") && rec.event) {
      this.observeEvent(key, {
        id: typeof rec.event.id === "string" ? rec.event.id : undefined,
        pos: typeof rec.event.pos === "string" ? rec.event.pos : undefined,
        ts: typeof rec.event.ts === "number" ? rec.event.ts : undefined,
        session: typeof rec.event.session === "string" ? rec.event.session : undefined,
        partial: typeof rec.event.partial === "boolean" ? rec.event.partial : undefined,
      });
    }
  }

  rename(oldKey: string, newKey: string): void {
    const cur = this.cursors.get(oldKey);
    if (cur) {
      this.cursors.delete(oldKey);
      this.cursors.set(newKey, cur);
    }
    const ep = this.epochs.get(oldKey);
    if (ep !== undefined) {
      this.epochs.delete(oldKey);
      this.epochs.set(newKey, ep);
    }
    const partials = this.openPartials.get(oldKey);
    if (partials) {
      this.openPartials.delete(oldKey);
      this.openPartials.set(newKey, partials);
    }
  }

  /** Attaches monotonic catch-up cursor `{ resync: true, afterPos, afterId }` onto reconnect/rehome subscribes. */
  buildSubscribeParams(key: string, rawParams: unknown, needsResync: boolean): unknown {
    if (!needsResync || !rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) return rawParams;
    const cur = this.cursors.get(key);
    const earliestPartial = this.earliestPartialOf(key);
    const pendingPartialIds = this.pendingIdsOf(key);
    const afterId = earliestPartial?.id ?? cur?.lastEventId ?? undefined;
    const afterPos = earliestPartial?.pos ?? cur?.lastPos ?? undefined;
    return {
      ...(rawParams as Record<string, unknown>),
      resync: true,
      ...(afterPos ? { afterPos } : {}),
      ...(afterId ? { afterId } : {}),
      ...(pendingPartialIds ? { pendingPartialIds } : {}),
    };
  }

  reset(key: string, nextSessionKey: string | null = null): void {
    this.bumpEpoch(key);
    this.openPartials.delete(key);
    this.upsert(key, { sessionKey: nextSessionKey, lastPos: null, lastEventId: null, lastTs: 0 });
  }

  planCatchup(key: string, page: MobileCatchupPage, expectedSessionKey?: string | null): MobileCatchupVerdict {
    const pageSessionKey = typeof page.sessionKey === "string" && page.sessionKey.trim() ? page.sessionKey.trim() : null;
    if (!pageSessionKey) return { mode: "noop" };
    const events = Array.isArray(page.events) ? page.events : [];
    const more = Boolean(page.more);
    const nextBefore = typeof page.nextBefore === "string" && page.nextBefore.trim() ? page.nextBefore.trim() : null;
    const cur = this.cursors.get(key);
    if (expectedSessionKey && cur?.sessionKey && cur.sessionKey !== expectedSessionKey && pageSessionKey === expectedSessionKey) {
      return { mode: "noop" };
    }
    if (cur?.sessionKey && cur.sessionKey !== pageSessionKey) {
      return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
    }
    if (!cur || (!cur.lastEventId && !cur.lastPos)) {
      return events.length ? { mode: "delta", events } : { mode: "noop" };
    }
    if (!events.length) {
      return more ? { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore } : { mode: "noop" };
    }
    const pendingSet = new Set(cur.pendingPartialIds ?? []);
    const finishDelta = (delta: MobileCatchupPage["events"]): MobileCatchupVerdict => {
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
    if (cur.lastEventId) {
      const idx = events.findIndex((e) => e.id === cur.lastEventId);
      if (idx >= 0) {
        return finishDelta(events.slice(idx + 1));
      }
    }
    if (cur.lastPos) {
      const targetNum = parseMobilePosNum(cur.lastPos);
      const firstNum = parseMobilePosNum(events[0]?.pos);
      if (targetNum !== null && firstNum !== null) {
        if (targetNum < firstNum && more) {
          return { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore };
        }
        const delta = events.filter((e) => {
          const p = parseMobilePosNum(e.pos);
          return p !== null ? p > targetNum : true;
        });
        return finishDelta(delta);
      }
    }
    return more ? { mode: "replace", sessionKey: pageSessionKey, events, more, nextBefore } : { mode: "delta", events };
  }

  delete(key: string): void {
    this.cursors.delete(key);
    this.epochs.delete(key);
    this.openPartials.delete(key);
  }

  clear(): void {
    this.cursors.clear();
    this.epochs.clear();
    this.openPartials.clear();
  }

  private upsert(key: string, cursor: MobileSessionCursor): void {
    this.cursors.delete(key);
    while (this.cursors.size >= MAX_MOBILE_CATCHUP_CURSORS) {
      const oldest = this.cursors.keys().next().value;
      if (oldest === undefined) break;
      this.cursors.delete(oldest);
      this.epochs.delete(oldest);
      this.openPartials.delete(oldest);
    }
    this.cursors.set(key, cursor);
  }
}

/** True only when Relay WS is open AND Relay has not marked this host offline. */
export function isMobileHostReachableViaRelay(
  relayWsOpen: boolean,
  relayOnlineByHost: ReadonlyMap<string, boolean> | undefined,
  hostId: string,
): boolean {
  return relayWsOpen && relayOnlineByHost?.get(hostId) !== false;
}

/**
 * Reconciles a Relay `snapshot` against live Mobile direct links so hosts that dropped off Relay
 * while an open LAN/WebRTC direct link remains healthy stay online with their agent roster intact.
 */
export function reconcileMobileSnapshotWithDirect<
  TDev extends { id: string; kind: string; online: boolean },
  TAgent,
>(opts: {
  incomingDevices: readonly TDev[];
  reconciledDevices: Record<string, TDev>;
  reconciledAgents: Record<string, TAgent[]>;
  prevAgents: Record<string, TAgent[]>;
  direct: ReadonlyMap<string, { open: boolean }>;
  relayOnlineByHost?: Map<string, boolean>;
}): { devices: Record<string, TDev>; agents: Record<string, TAgent[]>; directRefreshIds: string[] } {
  opts.relayOnlineByHost?.clear();
  let devices = opts.reconciledDevices;
  let agents = opts.reconciledAgents;
  const directRefreshIds: string[] = [];
  for (const d of opts.incomingDevices) {
    if (d.kind !== "host") continue;
    opts.relayOnlineByHost?.set(d.id, Boolean(d.online));
    if (!d.online && opts.direct.get(d.id)?.open) {
      if (devices === opts.reconciledDevices) devices = { ...opts.reconciledDevices };
      devices[d.id] = { ...d, online: true };
      const incomingList = agents[d.id];
      const prevList = opts.prevAgents[d.id];
      if ((!incomingList || incomingList.length === 0) && prevList && prevList.length > 0) {
        if (agents === opts.reconciledAgents) agents = { ...opts.reconciledAgents };
        agents[d.id] = prevList;
      }
      directRefreshIds.push(d.id);
    }
  }
  return { devices, agents, directRefreshIds };
}

/**
 * Prevents a Relay `agents: []` frame (emitted right before host offline) from wiping a host's
 * roster while an open direct link still connects to that host.
 */
export function shouldPreserveMobileDirectAgentsOnEmptyRelayFrame(opts: {
  incomingCount: number;
  prevCount: number;
  directOpen: boolean;
}): boolean {
  return opts.incomingCount === 0 && opts.prevCount > 0 && opts.directOpen;
}

/** Single-flight `agents.list` verification over a surviving Mobile direct link. */
export function verifyMobileDirectAgents<TAgent extends { deviceId?: string }>(opts: {
  hostId: string;
  link: { open: boolean; call: (method: "agents.list", params: unknown, timeoutMs: number) => Promise<unknown> };
  isCurrent: () => boolean;
  busy?: Set<string>;
  apply: (agents: TAgent[]) => void;
  timeoutMs?: number;
}): void {
  if (!opts.link.open || opts.busy?.has(opts.hostId)) return;
  opts.busy?.add(opts.hostId);
  void opts.link
    .call("agents.list", { includeShells: true }, opts.timeoutMs ?? 5_000)
    .then((res) => {
      if (!opts.isCurrent()) return;
      const raw = res && typeof res === "object" ? (res as { agents?: unknown }).agents : undefined;
      if (!Array.isArray(raw)) return;
      const list = raw.map((a) =>
        a && typeof a === "object" ? { ...(a as TAgent), deviceId: opts.hostId } : a,
      ) as TAgent[];
      opts.apply(list);
    })
    .catch(() => {})
    .finally(() => {
      opts.busy?.delete(opts.hostId);
    });
}
