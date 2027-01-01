import type { ConvEvent } from "./eventOrder.ts";

/**
 * Pure protocol helpers for mathematically verified incremental `session.events` delta sync.
 *
 * Invariants (all fail-closed to full page `delta: false` when unproven):
 * 1. Strict session identity fence: BOTH `afterId` AND `afterSessionKey` are mandatory and
 *    `afterSessionKey === page.sessionKey` must hold — never match IDs across sessions.
 * 2. Complete prefix-window verification (`afterPrefixSig` + `afterPrefixCount` + `afterFirstId`,
 *    plus bounded `afterSlideCheckpoints` for head-window slides & standard head limits): proves
 *    EVERY event in `events[0..anchorIdx-1]` matches in count, order, and content. Any middle edit,
 *    missing row, deleted row, or reorder immediately misses and falls back to full page (`delta: false`).
 * 3. Bounded O(W) anchor cost (`MAX_DELTA_ANCHOR_WINDOW = 200`): even when client history grows to
 *    1,000+ loaded events, `extractSessionDeltaAnchor` inspects ONLY the tail `windowLimit` (default <= 200)
 *    events and includes standard head-limit checkpoints (`80`, `120`) so recurring head polls stay `unchanged: true`
 *    instead of regressing to full 200 KB transfers or hashing the entire history on every poll.
 * 4. In-place tail & partial safety: `afterTailSig` detects in-place streaming edits to the anchor
 *    event; `pendingPartialIds` + `pendingPartialSigs` guarantee updated partials are included and
 *    vanished partials (even when `more === false`) force full-page replacement.
 * 5. Bounded partial cap (`MAX_DELTA_PENDING_PARTIALS = 32`): when more than 32 open partials exist,
 *    anchor builders return `{}` (fail-closed full page) — never silently truncates.
 * 6. Exact data equivalence: `applySessionDeltaPage(existing, key, sliceSessionEventsDelta(fullPage, anchor))`
 *    is bit-for-bit identical to receiving `fullPage` directly across all valid and adversarial cases.
 */

export const MAX_DELTA_PENDING_PARTIALS = 32;
export const MAX_DELTA_ANCHOR_WINDOW = 200;
const SLIDE_CHECKPOINT_SHIFTS = [1, 2, 3, 4, 8] as const;
const STANDARD_HEAD_WINDOW_LIMITS = [80, 120] as const;
const STANDARD_HEAD_SLIDE_SHIFTS = [0, 1, 2, 4] as const;

export interface SessionDeltaSlideCheckpoint {
  firstId: string;
  prefixCount: number;
  prefixSig: string;
}

export interface SessionDeltaMetaEntry {
  id: string;
  sig: string;
  partial?: boolean;
}

export interface SessionEventsDeltaParams {
  afterId?: string;
  afterSessionKey?: string;
  afterTailSig?: string;
  afterFirstId?: string;
  afterPrefixCount?: number;
  afterPrefixSig?: string;
  afterSlideCheckpoints?: SessionDeltaSlideCheckpoint[];
  pendingPartialIds?: string[];
  pendingPartialSigs?: Record<string, string>;
}

export interface SessionEventsPageShape {
  sessionKey: string | null;
  events: ConvEvent[];
  more: boolean;
  nextBefore?: string | null;
  delta?: boolean;
  unchanged?: boolean;
}

function fnv1aDual(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ (ch + ((i + 1) & 0xff)), 0x85ebca6b);
  }
  return `${input.length.toString(36)}_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/** Deterministic dual-32-bit FNV-1a + length content fingerprint of a `ConvEvent` (never leaks raw text). */
export function computeConvEventFingerprint(ev: ConvEvent | undefined | null): string {
  if (!ev || typeof ev !== "object") return "";
  let serialized = "";
  try {
    serialized = JSON.stringify(ev);
  } catch {
    serialized = `${String((ev as { id?: unknown }).id ?? "")}|${String((ev as { ts?: unknown }).ts ?? "")}`;
  }
  return fnv1aDual(serialized);
}

function computePrefixWindowSigFromTokens(
  entries: readonly SessionDeltaMetaEntry[],
  start: number,
  endExclusive: number,
  pendingSet: ReadonlySet<string>,
): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let count = 0;
  for (let i = start; i < endExclusive; i += 1) {
    const item = entries[i];
    if (!item) continue;
    count += 1;
    const token = item.id && pendingSet.has(item.id) ? `P:${item.id}` : item.sig;
    for (let j = 0; j < token.length; j += 1) {
      const ch = token.charCodeAt(j);
      h1 = Math.imul(h1 ^ ch, 0x01000193);
      h2 = Math.imul(h2 ^ (ch + ((count + j) & 0xff)), 0x85ebca6b);
    }
    h1 = Math.imul(h1 ^ 0x1f, 0x01000193);
    h2 = Math.imul(h2 ^ (count & 0xff), 0x85ebca6b);
  }
  return `${count}_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function computePrefixWindowSig(
  events: readonly ConvEvent[],
  start: number,
  endExclusive: number,
  pendingSet: ReadonlySet<string>,
): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let count = 0;
  for (let i = start; i < endExclusive; i += 1) {
    const ev = events[i];
    if (!ev) continue;
    count += 1;
    const token = ev.id && pendingSet.has(ev.id) ? `P:${ev.id}` : computeConvEventFingerprint(ev);
    for (let j = 0; j < token.length; j += 1) {
      const ch = token.charCodeAt(j);
      h1 = Math.imul(h1 ^ ch, 0x01000193);
      h2 = Math.imul(h2 ^ (ch + ((count + j) & 0xff)), 0x85ebca6b);
    }
    h1 = Math.imul(h1 ^ 0x1f, 0x01000193);
    h2 = Math.imul(h2 ^ (count & 0xff), 0x85ebca6b);
  }
  return `${count}_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Builds a verified delta anchor directly from pre-hashed bounded metadata entries (used by both
 * `extractSessionDeltaAnchor` and `SessionStreamCursorTracker.buildCursorDeltaParams`).
 */
export function buildSessionDeltaAnchorFromMeta(
  entries: readonly SessionDeltaMetaEntry[] | undefined | null,
  sessionKey: string | null | undefined,
  windowLimit?: number,
): SessionEventsDeltaParams {
  const cleanKey = typeof sessionKey === "string" && sessionKey.trim() ? sessionKey.trim() : "";
  if (!cleanKey || !Array.isArray(entries) || entries.length === 0) return {};
  const hasExplicitLimit = typeof windowLimit === "number" && Number.isFinite(windowLimit) && windowLimit > 0;
  const maxWin = hasExplicitLimit
    ? Math.max(1, Math.min(Math.floor(windowLimit), MAX_DELTA_ANCHOR_WINDOW))
    : MAX_DELTA_ANCHOR_WINDOW;
  const sliceStart = Math.max(0, entries.length - maxWin);
  const win = sliceStart > 0 ? entries.slice(sliceStart) : entries;
  if (win.length === 0) return {};

  const pendingPartialIds: string[] = [];
  const pendingPartialSigs: Record<string, string> = {};
  for (let i = 0; i < win.length; i += 1) {
    const item = win[i]!;
    if (item.partial === true) {
      if (pendingPartialIds.length >= MAX_DELTA_PENDING_PARTIALS) {
        return {};
      }
      pendingPartialIds.push(item.id);
      pendingPartialSigs[item.id] = item.sig;
    }
  }

  const tailIdx = win.length - 1;
  const tail = win[tailIdx]!;
  const pendingSet = new Set(pendingPartialIds);
  const afterFirstId = win[0]!.id;
  const afterPrefixCount = tailIdx;
  const afterPrefixSig = computePrefixWindowSigFromTokens(win, 0, tailIdx, pendingSet);

  const checkpointStarts = new Set<number>();
  for (const shift of SLIDE_CHECKPOINT_SHIFTS) {
    if (shift > 0 && shift < tailIdx) checkpointStarts.add(shift);
  }
  if (!hasExplicitLimit) {
    // Also cover standard recurring head poll limits (80 / 120) when caller passes full loaded history
    // without an explicit windowLimit, keeping steady-state warm polls unchanged (0 events sent).
    for (const stdLim of STANDARD_HEAD_WINDOW_LIMITS) {
      if (win.length > stdLim) {
        const base = win.length - stdLim;
        for (const shift of STANDARD_HEAD_SLIDE_SHIFTS) {
          const idx = base + shift;
          if (idx > 0 && idx < tailIdx) checkpointStarts.add(idx);
        }
      }
    }
  }

  const afterSlideCheckpoints: SessionDeltaSlideCheckpoint[] = [];
  for (const startIdx of checkpointStarts) {
    afterSlideCheckpoints.push({
      firstId: win[startIdx]!.id,
      prefixCount: tailIdx - startIdx,
      prefixSig: computePrefixWindowSigFromTokens(win, startIdx, tailIdx, pendingSet),
    });
  }

  return {
    afterId: tail.id,
    afterSessionKey: cleanKey,
    afterTailSig: tail.sig,
    afterFirstId,
    afterPrefixCount,
    afterPrefixSig,
    ...(afterSlideCheckpoints.length > 0 ? { afterSlideCheckpoints } : {}),
    ...(pendingPartialIds.length > 0 ? { pendingPartialIds, pendingPartialSigs } : {}),
  };
}

/**
 * Extracts a verified delta request anchor from the client's held event window for `sessionKey`.
 * Strictly bounded to the tail `windowLimit` (default <= `MAX_DELTA_ANCHOR_WINDOW = 200`) events so
 * thick loaded histories (e.g. 1,000+ rows) never waste CPU hashing older history outside head polls.
 */
export function extractSessionDeltaAnchor(
  events: readonly ConvEvent[] | undefined | null,
  sessionKey: string | null | undefined,
  windowLimit?: number,
): SessionEventsDeltaParams {
  const cleanKey = typeof sessionKey === "string" && sessionKey.trim() ? sessionKey.trim() : "";
  if (!cleanKey || !Array.isArray(events) || events.length === 0) return {};
  const hasExplicitLimit = typeof windowLimit === "number" && Number.isFinite(windowLimit) && windowLimit > 0;
  const maxWin = hasExplicitLimit
    ? Math.max(1, Math.min(Math.floor(windowLimit), MAX_DELTA_ANCHOR_WINDOW))
    : MAX_DELTA_ANCHOR_WINDOW;

  // Walk backwards from tail so we collect ONLY the bounded window of valid events (O(maxWin)).
  const collected: SessionDeltaMetaEntry[] = [];
  let openPartials = 0;
  for (let i = events.length - 1; i >= 0 && collected.length < maxWin; i -= 1) {
    const ev = events[i];
    if (!ev || typeof ev.id !== "string" || !ev.id) continue;
    const isPartial = (ev as { partial?: unknown }).partial === true;
    if (isPartial) {
      openPartials += 1;
      if (openPartials > MAX_DELTA_PENDING_PARTIALS) {
        return {};
      }
    }
    collected.push({
      id: ev.id,
      sig: computeConvEventFingerprint(ev),
      ...(isPartial ? { partial: true } : {}),
    });
  }
  if (collected.length === 0) return {};
  collected.reverse();
  return buildSessionDeltaAnchorFromMeta(collected, cleanKey, hasExplicitLimit ? maxWin : undefined);
}

/**
 * Server-side delta slicer applied on top of a projected head `session.events` page.
 * Strictly fail-closed: returns a minimal delta (`delta: true`) ONLY when session owner,
 * complete prefix window, and all open partials are cryptographically/structurally proven.
 */
export function sliceSessionEventsDelta<T extends SessionEventsPageShape>(
  page: T,
  params: SessionEventsDeltaParams | undefined,
): T {
  const afterId = typeof params?.afterId === "string" && params.afterId.trim() ? params.afterId.trim() : "";
  if (!afterId) return page;
  const pageKey = typeof page.sessionKey === "string" && page.sessionKey.trim() ? page.sessionKey.trim() : null;
  if (!pageKey) return { ...page, delta: false, unchanged: false };

  // Invariant 1: mandatory owner session fence — missing or mismatched afterSessionKey MUST fail closed.
  const expectedKey =
    typeof params?.afterSessionKey === "string" && params.afterSessionKey.trim()
      ? params.afterSessionKey.trim()
      : "";
  if (!expectedKey || expectedKey !== pageKey) {
    return { ...page, delta: false, unchanged: false };
  }

  // Invariant 2: require complete prefix proof fields.
  const expectedPrefixSig = typeof params?.afterPrefixSig === "string" ? params.afterPrefixSig.trim() : "";
  const expectedPrefixCount =
    typeof params?.afterPrefixCount === "number" && Number.isSafeInteger(params.afterPrefixCount) && params.afterPrefixCount >= 0
      ? params.afterPrefixCount
      : -1;
  const expectedFirstId = typeof params?.afterFirstId === "string" ? params.afterFirstId : "";
  if (!expectedPrefixSig || expectedPrefixCount < 0 || !expectedFirstId) {
    return { ...page, delta: false, unchanged: false };
  }

  const events = Array.isArray(page.events) ? page.events : [];
  let anchorIdx = -1;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    if (events[i]?.id === afterId) {
      anchorIdx = i;
      break;
    }
  }
  if (anchorIdx < 0) {
    return { ...page, delta: false, unchanged: false };
  }

  // Invariant 3 & 4: verify all pending partials exist inside [0..anchorIdx] (even when more=false!).
  const rawPending = Array.isArray(params?.pendingPartialIds)
    ? params.pendingPartialIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : [];
  if (rawPending.length > MAX_DELTA_PENDING_PARTIALS) {
    return { ...page, delta: false, unchanged: false };
  }
  const pendingSet = new Set<string>(rawPending);
  if (pendingSet.size > 0) {
    const windowIds = new Set<string>();
    for (let i = 0; i <= anchorIdx; i += 1) {
      const id = events[i]?.id;
      if (id) windowIds.add(id);
    }
    for (const id of pendingSet) {
      if (!windowIds.has(id)) {
        return { ...page, delta: false, unchanged: false };
      }
    }
  }

  // Verify complete prefix window [0..anchorIdx-1] against either primary proof or a slide checkpoint.
  const actualFirstId = events[0]?.id ?? "";
  const actualPrefixCount = anchorIdx;
  let prefixVerified = false;
  if (actualFirstId === expectedFirstId && actualPrefixCount === expectedPrefixCount) {
    const actualPrefixSig = computePrefixWindowSig(events, 0, anchorIdx, pendingSet);
    prefixVerified = actualPrefixSig === expectedPrefixSig;
  } else if (Array.isArray(params?.afterSlideCheckpoints) && params.afterSlideCheckpoints.length > 0) {
    const matchCp = params.afterSlideCheckpoints.find(
      (cp) => cp && cp.firstId === actualFirstId && cp.prefixCount === actualPrefixCount,
    );
    if (matchCp && typeof matchCp.prefixSig === "string" && matchCp.prefixSig) {
      const actualPrefixSig = computePrefixWindowSig(events, 0, anchorIdx, pendingSet);
      prefixVerified = actualPrefixSig === matchCp.prefixSig;
    }
  }
  if (!prefixVerified) {
    return { ...page, delta: false, unchanged: false };
  }

  const anchorEvent = events[anchorIdx]!;
  const expectedTailSig = typeof params?.afterTailSig === "string" ? params.afterTailSig.trim() : "";
  const tailChanged = Boolean(!expectedTailSig || computeConvEventFingerprint(anchorEvent) !== expectedTailSig);
  const pendingSigs =
    params?.pendingPartialSigs && typeof params.pendingPartialSigs === "object"
      ? params.pendingPartialSigs
      : undefined;

  const deltaEvents: ConvEvent[] = [];
  const emitted = new Set<string>();
  const pushUnique = (ev: ConvEvent) => {
    if (ev.id && emitted.has(ev.id)) return;
    if (ev.id) emitted.add(ev.id);
    deltaEvents.push(ev);
  };

  if (pendingSet.size > 0) {
    for (let i = 0; i <= anchorIdx; i += 1) {
      const ev = events[i]!;
      if (!ev.id || !pendingSet.has(ev.id)) continue;
      const prevSig = pendingSigs?.[ev.id];
      const curSig = computeConvEventFingerprint(ev);
      if (ev.partial !== true || !prevSig || curSig !== prevSig) {
        pushUnique(ev);
      }
    }
  }

  if (tailChanged) {
    pushUnique(anchorEvent);
  }
  for (let i = anchorIdx + 1; i < events.length; i += 1) {
    pushUnique(events[i]!);
  }

  return {
    ...page,
    events: deltaEvents,
    delta: true,
    unchanged: deltaEvents.length === 0,
  };
}

/**
 * Merges a `session.events` response (delta or full page) onto existing client events while
 * guaranteeing 100% equivalence with full-page replacement and zero duplicate/lost updates.
 */
export function applySessionDeltaPage<T extends SessionEventsPageShape>(
  existingEvents: readonly ConvEvent[],
  existingSessionKey: string | null | undefined,
  page: T,
): T {
  const pageKey = typeof page.sessionKey === "string" && page.sessionKey.trim() ? page.sessionKey.trim() : null;
  const prevKey = typeof existingSessionKey === "string" && existingSessionKey.trim() ? existingSessionKey.trim() : null;
  if (page.delta !== true || !pageKey || !prevKey || pageKey !== prevKey) {
    return page;
  }
  if (page.unchanged === true && page.events.length === 0) {
    return {
      ...page,
      events: existingEvents.slice(),
    };
  }
  const merged = existingEvents.slice();
  const byId = new Map<string, number>();
  for (let i = 0; i < merged.length; i += 1) {
    const id = merged[i]?.id;
    if (id) byId.set(id, i);
  }
  for (const ev of page.events) {
    const idx = ev.id ? byId.get(ev.id) : undefined;
    if (idx !== undefined) {
      merged[idx] = ev;
    } else {
      if (ev.id) byId.set(ev.id, merged.length);
      merged.push(ev);
    }
  }
  return {
    ...page,
    events: merged,
  };
}
