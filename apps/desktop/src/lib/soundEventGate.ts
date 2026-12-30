import { isSubagentLikeAgent as sharedIsSubagentLikeAgent, isWorkCompletionTurn, type Agent, type NoticeCompletionMember } from "@herdr-pocket/protocol";
import { silenceForFocus, unconfirmedPrompt, unconfirmedRelayPrompt, visibleAgentKeys, type VisibleAgentKeys } from "./agentAlertContext";
import { findAgent, settingsStore, type AppSettings } from "./store";

export type AlertSoundCategory = "blocked" | "done" | "error";
export type AlertSoundSource = "attention" | "relay" | "chime" | "test" | "preview" | "system";
export type AlertSoundSuppressedReason =
  | "notifications_disabled" | "alert_sound_disabled" | "silent_sound_id"
  | "focused" | "short_task" | "unknown_duration" | "subagent"
  | "cooldown" | "deduped" | "catalog_unavailable" | "playback_failed" | "unconfirmed_prompt";

export type { NoticeCompletionMember };

/** Backward- and forward-compatible Relay `Notice` view supporting additive completion fields. */
export interface SoundGateNoticeLike {
  id: string;
  ts?: number;
  kind?: string;
  title: string;
  body: string;
  verdict?: string;
  agent?: string;
  targetIdentity?: string;
  urgent?: boolean;
  elapsedMs?: number;
  isSubagent?: true;
  completionMembers?: readonly NoticeCompletionMember[];
}

export type SubagentAgentInput =
  | (Partial<Pick<Agent, "key" | "localId" | "name" | "title" | "sessionKey" | "cwd" | "where">> & {
      isSubagent?: boolean;
      parent?: string;
      parentAgentKey?: string;
      parentSessionKey?: string;
      role?: string;
    })
  | null
  | undefined;

/** Minimum background task duration required before completion alerts ring when `alertChimeOnlyLongTasks` is enabled. */
export const LONG_TASK_ALERT_THRESHOLD_MS = 45_000;
/** Bounded fallback dedup window used ONLY when an older peer omits `targetIdentity`. Exact identities never expire at 90 s. */
export const LEGACY_AGENT_DEDUP_TTL_MS = 90_000;

const MAX_EXACT_EVENT_ENTRIES = 1_000;
const MAX_NOTICE_ID_ENTRIES = 500;
const MAX_LEGACY_AGENT_ENTRIES = 500;
const MAX_KNOWN_SUBAGENT_KEYS = 500;
const MAX_PERSISTED_ENTRIES = 200;
const KEY_SEP = "\u001f";
export const SOUND_EVENT_GATE_STORAGE_KEY = "pocket.sound.event-gate.v1";

/**
 * Deterministic structural detector for subagent / swarm worker sessions whose routine completions
 * must not spam user audio alerts. Delegates directly to `@herdr-pocket/protocol`.
 */
export function isSubagentLikeAgent(agent: SubagentAgentInput): boolean {
  return sharedIsSubagentLikeAgent(agent);
}

/** Maps a relay assistant notice (`kind` + `verdict`) to the matching notification sound slot. */
export function relayNoticeSoundCategory(
  notice: Pick<SoundGateNoticeLike, "kind" | "verdict" | "elapsedMs" | "completionMembers">,
): AlertSoundCategory {
  if (notice.verdict === "failed") return "error";
  if (notice.verdict === "ok") return "done";
  // A model may recommend a decision in its summary. It cannot change the
  // originating stop from a completion into a new permission request.
  const completed = normalizeElapsedMs(notice.elapsedMs) !== undefined || !!notice.completionMembers?.length;
  if (notice.kind === "done" && (notice.verdict !== "decide" || completed)) return "done";
  if (notice.kind === "reminder" && notice.verdict === "decide" && completed) return "done";
  return "blocked";
}

/** Validates an optional elapsed task duration in milliseconds (finite, non-negative). */
export function normalizeElapsedMs(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 ? raw : undefined;
}

/** Normalizes an optional event `targetIdentity` string to a trimmed non-empty token. */
export function normalizeTargetIdentity(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

/** Builds a stable server + viewer scope prefix so switching servers or logging out isolates gate state. */
export function normalizeSoundGateScope(server?: string | null, deviceId?: string | null): string {
  const normServer = (server ?? "").trim().replace(/\/+$/, "").toLowerCase();
  const normDevice = (deviceId ?? "").trim();
  return !normServer && !normDevice ? "local" : `${normServer || "local"}${KEY_SEP}${normDevice || "viewer"}`;
}

export function resolveCurrentSoundGateScope(scopeOverride?: string): string {
  if (typeof scopeOverride === "string" && scopeOverride.trim()) return scopeOverride.trim();
  const s = settingsStore.get();
  return normalizeSoundGateScope(s.server, s.deviceId);
}

export type SoundEventDecision =
  | { state: "in_flight"; ts: number; source: AlertSoundSource; reservationId: number }
  | { state: "played"; ts: number; source: AlertSoundSource }
  | { state: "suppressed"; ts: number; source: AlertSoundSource; reason: AlertSoundSuppressedReason }
  | { state: "unknown_duration_pending"; ts: number; source: AlertSoundSource };

export interface SoundEventRef {
  scope?: string;
  agentKey?: string;
  category: AlertSoundCategory;
  targetIdentity?: string;
  noticeId?: string;
  workStartedAt?: number;
  now?: number;
}

export interface SoundEventEntrySpec {
  agentKey?: string;
  category: AlertSoundCategory;
  targetIdentity?: string;
  noticeId?: string;
  workStartedAt?: number;
}

export interface SoundEventReservation {
  readonly reservationId: number;
  readonly scope: string;
  readonly source: AlertSoundSource;
  readonly ts: number;
  readonly entries: readonly { agentKey?: string; category: AlertSoundCategory; targetIdentity?: string; noticeId?: string }[];
  finalized: boolean;
}

let reservationSeq = 0;
let storageHydrated = false;
const exactEvents = new Map<string, SoundEventDecision>();
const noticeDecisions = new Map<string, SoundEventDecision>();
const unidentifiedByAgent = new Map<string, SoundEventDecision>();
const latestByAgent = new Map<string, { decision: SoundEventDecision; targetIdentity?: string }>();
const knownSubagentKeys = new Map<string, number>();

function lruSet<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function lruTouch<K, V>(map: Map<K, V>, key: K): V | undefined {
  const existing = map.get(key);
  if (existing === undefined) return undefined;
  map.delete(key);
  map.set(key, existing);
  return existing;
}

const exactKey = (scope: string, agentKey: string, category: string, targetId: string) =>
  `${scope}${KEY_SEP}${agentKey}${KEY_SEP}${category}${KEY_SEP}${targetId}`;
const agentCategoryKey = (scope: string, agentKey: string, category: string) =>
  `${scope}${KEY_SEP}${agentKey}${KEY_SEP}${category}`;
const noticeKey = (scope: string, noticeId: string) => `${scope}${KEY_SEP}${noticeId}`;
const subagentScopeKey = (scope: string, agentKey: string) => `${scope}${KEY_SEP}${agentKey}`;

const isTerminalOrActive = (d: SoundEventDecision | undefined): d is SoundEventDecision =>
  Boolean(d && (d.state === "played" || d.state === "suppressed" || d.state === "in_flight"));

const matchesLegacyWindow = (d: SoundEventDecision | undefined, now: number, workStartedAt?: number): boolean =>
  isTerminalOrActive(d) && now >= d.ts && now - d.ts < LEGACY_AGENT_DEDUP_TTL_MS && (workStartedAt === undefined || d.ts >= workStartedAt);

function isAgentSubagentForSound(agentKey: string | undefined, scope: string | undefined, explicitFlag?: boolean): boolean {
  if (explicitFlag === true) return true;
  if (isRememberedSubagentKey(agentKey, scope)) return true;
  const liveAgent = agentKey ? findAgent(agentKey) : undefined;
  return isSubagentLikeAgent(liveAgent ?? (agentKey ? { key: agentKey } : undefined));
}

function getStorageSafe(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function ensureHydrated(): void {
  if (storageHydrated) return;
  storageHydrated = true;
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    const raw = storage.getItem(SOUND_EVENT_GATE_STORAGE_KEY);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { exact?: unknown; notices?: unknown } | null;
    if (!parsed || typeof parsed !== "object") return;
    const hydrateList = (items: unknown, target: Map<string, SoundEventDecision>, limit: number) => {
      if (!Array.isArray(items)) return;
      for (const entry of items) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string" || !entry[0]) continue;
        if (entry[1] === "played") {
          lruSet(target, entry[0], { state: "played", ts: 0, source: "system" }, limit);
        } else if (entry[1] === "suppressed") {
          const reason = typeof entry[2] === "string" ? (entry[2] as AlertSoundSuppressedReason) : "deduped";
          lruSet(target, entry[0], { state: "suppressed", ts: 0, source: "system", reason }, limit);
        }
      }
    };
    hydrateList(parsed.exact, exactEvents, MAX_EXACT_EVENT_ENTRIES);
    hydrateList(parsed.notices, noticeDecisions, MAX_NOTICE_ID_ENTRIES);
  } catch {
    // Ignore corrupt or restricted storage cleanly.
  }
}

function persistTerminalDecisions(): void {
  const storage = getStorageSafe();
  if (!storage) return;
  try {
    const encode = (map: Map<string, SoundEventDecision>) => {
      const out: Array<[string, "played" | "suppressed", AlertSoundSuppressedReason?]> = [];
      for (const [k, v] of map.entries()) {
        if (v.state === "played") out.push([k, "played"]);
        else if (v.state === "suppressed") out.push([k, "suppressed", v.reason]);
      }
      return out.slice(-MAX_PERSISTED_ENTRIES);
    };
    const exact = encode(exactEvents);
    const notices = encode(noticeDecisions);
    if (exact.length === 0 && notices.length === 0) storage.removeItem(SOUND_EVENT_GATE_STORAGE_KEY);
    else storage.setItem(SOUND_EVENT_GATE_STORAGE_KEY, JSON.stringify({ exact, notices }));
  } catch {
    // Ignore storage quota/security errors cleanly.
  }
}

/** Remembers a live agent key observed as a subagent so late Relay notices stay silent even after removal. */
export function rememberSubagentKey(agentKey: string, scopeOverride?: string): void {
  if (!agentKey) return;
  lruSet(knownSubagentKeys, subagentScopeKey(resolveCurrentSoundGateScope(scopeOverride), agentKey), Date.now(), MAX_KNOWN_SUBAGENT_KEYS);
}

export function forgetSubagentKey(agentKey: string, scopeOverride?: string): void {
  if (agentKey) knownSubagentKeys.delete(subagentScopeKey(resolveCurrentSoundGateScope(scopeOverride), agentKey));
}

export function isRememberedSubagentKey(agentKey: string | undefined, scopeOverride?: string): boolean {
  return Boolean(agentKey && knownSubagentKeys.has(subagentScopeKey(resolveCurrentSoundGateScope(scopeOverride), agentKey)));
}

/** Clears all sound-event gate state for a specific scope (used on logout / server switch). */
export function clearSoundEventGateScope(scope: string): void {
  ensureHydrated();
  const prefix = `${scope}${KEY_SEP}`;
  for (const map of [exactEvents, noticeDecisions, unidentifiedByAgent, latestByAgent, knownSubagentKeys] as const) {
    for (const key of map.keys()) {
      if (key.startsWith(prefix)) map.delete(key);
    }
  }
  persistTerminalDecisions();
}

/** Resets all in-memory and persisted sound-event gate records for deterministic unit tests. */
export function resetSoundEventGateForTest(opts?: { keepStorage?: boolean }): void {
  reservationSeq = 0;
  exactEvents.clear();
  noticeDecisions.clear();
  unidentifiedByAgent.clear();
  latestByAgent.clear();
  knownSubagentKeys.clear();
  storageHydrated = Boolean(!opts?.keepStorage);
  if (!opts?.keepStorage) {
    try { getStorageSafe()?.removeItem(SOUND_EVENT_GATE_STORAGE_KEY); } catch { /* ignore */ }
  }
}

/**
 * Checks whether an event identity has already been terminally adjudicated (`played`, `suppressed`, or `in_flight`).
 * Exact `targetIdentity` entries never expire at 90 s; fresh `targetIdentity` values are never swallowed by prior
 * turns; `unknown_duration_pending` is non-terminal and never blocks a later verified long-task arrival.
 */
export function isSoundEventAlreadyHandled(ref: SoundEventRef): SoundEventDecision | null {
  ensureHydrated();
  const scope = resolveCurrentSoundGateScope(ref.scope);
  const now = ref.now ?? Date.now();
  const targetId = normalizeTargetIdentity(ref.targetIdentity);

  if (ref.noticeId) {
    const byNotice = lruTouch(noticeDecisions, noticeKey(scope, ref.noticeId));
    if (isTerminalOrActive(byNotice)) return byNotice;
  }
  if (!ref.agentKey) return null;

  const acKey = agentCategoryKey(scope, ref.agentKey, ref.category);
  if (targetId) {
    const byExact = lruTouch(exactEvents, exactKey(scope, ref.agentKey, ref.category, targetId));
    if (isTerminalOrActive(byExact)) return byExact;
    const legacyOnly = unidentifiedByAgent.get(acKey);
    return matchesLegacyWindow(legacyOnly, now, ref.workStartedAt) ? legacyOnly! : null;
  }
  const latest = latestByAgent.get(acKey);
  return latest && matchesLegacyWindow(latest.decision, now, ref.workStartedAt) ? latest.decision : null;
}

function writeEventDecision(
  scope: string,
  entry: { agentKey?: string; category: string; targetIdentity?: string; noticeId?: string },
  decision: SoundEventDecision,
): void {
  const targetId = normalizeTargetIdentity(entry.targetIdentity);
  const canWrite = (existing: SoundEventDecision | undefined) =>
    !(decision.state === "unknown_duration_pending" && isTerminalOrActive(existing));

  if (entry.noticeId) {
    const nKey = noticeKey(scope, entry.noticeId);
    if (canWrite(noticeDecisions.get(nKey))) lruSet(noticeDecisions, nKey, decision, MAX_NOTICE_ID_ENTRIES);
  }
  if (!entry.agentKey) return;

  const acKey = agentCategoryKey(scope, entry.agentKey, entry.category);
  if (targetId) {
    const eKey = exactKey(scope, entry.agentKey, entry.category, targetId);
    if (canWrite(exactEvents.get(eKey))) lruSet(exactEvents, eKey, decision, MAX_EXACT_EVENT_ENTRIES);
  } else if (canWrite(unidentifiedByAgent.get(acKey))) {
    lruSet(unidentifiedByAgent, acKey, decision, MAX_LEGACY_AGENT_ENTRIES);
  }

  const existingLatest = latestByAgent.get(acKey);
  const canUpdateLatest =
    decision.state !== "unknown_duration_pending" ||
    !existingLatest ||
    !isTerminalOrActive(existingLatest.decision) ||
    decision.ts - existingLatest.decision.ts >= LEGACY_AGENT_DEDUP_TTL_MS;
  if (canUpdateLatest) {
    lruSet(latestByAgent, acKey, { decision, targetIdentity: targetId }, MAX_LEGACY_AGENT_ENTRIES);
  }
}

/** Records a definitive suppression decision (`short_task` / `subagent` / `focused` / etc.) for an event identity. */
export function recordSoundEventSuppressed(ref: SoundEventRef, source: AlertSoundSource, reason: AlertSoundSuppressedReason): void {
  ensureHydrated();
  writeEventDecision(resolveCurrentSoundGateScope(ref.scope), ref, { state: "suppressed", ts: ref.now ?? Date.now(), source, reason });
  persistTerminalDecisions();
}

/** Records a non-terminal `unknown_duration_pending` marker preserving upgrade eligibility for a later verified long arrival. */
export function recordSoundEventUnknownDurationPending(ref: SoundEventRef, source: AlertSoundSource): void {
  ensureHydrated();
  writeEventDecision(resolveCurrentSoundGateScope(ref.scope), ref, { state: "unknown_duration_pending", ts: ref.now ?? Date.now(), source });
}

/** Synchronously checks and reserves one or more event identities as `in_flight` BEFORE any `await`. */
export function reserveSoundEventsInFlight(
  entries: readonly SoundEventEntrySpec[],
  opts: { scope?: string; source: AlertSoundSource; now?: number },
): SoundEventReservation | null {
  ensureHydrated();
  const scope = resolveCurrentSoundGateScope(opts.scope);
  const ts = opts.now ?? Date.now();
  for (const entry of entries) {
    if (isSoundEventAlreadyHandled({ ...entry, scope, now: ts })) return null;
  }
  reservationSeq += 1;
  const reservationId = reservationSeq;
  const inFlight: SoundEventDecision = { state: "in_flight", ts, source: opts.source, reservationId };
  for (const entry of entries) writeEventDecision(scope, entry, inFlight);
  return {
    reservationId,
    scope,
    source: opts.source,
    ts,
    entries: entries.map((e) => ({ agentKey: e.agentKey, category: e.category, targetIdentity: normalizeTargetIdentity(e.targetIdentity), noticeId: e.noticeId })),
    finalized: false,
  };
}

function finalizeReservation(reservation: SoundEventReservation | null | undefined, decision: SoundEventDecision): void {
  if (!reservation || reservation.finalized) return;
  reservation.finalized = true;
  for (const entry of reservation.entries) writeEventDecision(reservation.scope, entry, decision);
  persistTerminalDecisions();
}

export function finalizeSoundEventPlayed(reservation: SoundEventReservation | null | undefined): void {
  if (reservation) finalizeReservation(reservation, { state: "played", ts: reservation.ts, source: reservation.source });
}

export function finalizeSoundEventSuppressed(reservation: SoundEventReservation | null | undefined, reason: AlertSoundSuppressedReason): void {
  if (reservation) finalizeReservation(reservation, { state: "suppressed", ts: reservation.ts, source: reservation.source, reason });
}

/** Releases an unfinalized `in_flight` reservation only if its generation still owns the slot. */
export function releaseSoundEventReservation(reservation: SoundEventReservation | null | undefined): void {
  if (!reservation || reservation.finalized) return;
  reservation.finalized = true;
  const matchId = reservation.reservationId;
  const clearIfOwned = <K>(map: Map<K, SoundEventDecision>, key: K) => {
    const cur = map.get(key);
    if (cur?.state === "in_flight" && cur.reservationId === matchId) map.delete(key);
  };
  for (const entry of reservation.entries) {
    if (entry.noticeId) clearIfOwned(noticeDecisions, noticeKey(reservation.scope, entry.noticeId));
    if (!entry.agentKey) continue;
    const acKey = agentCategoryKey(reservation.scope, entry.agentKey, entry.category);
    if (entry.targetIdentity) clearIfOwned(exactEvents, exactKey(reservation.scope, entry.agentKey, entry.category, entry.targetIdentity));
    else clearIfOwned(unidentifiedByAgent, acKey);
    const curLatest = latestByAgent.get(acKey);
    if (curLatest?.decision.state === "in_flight" && curLatest.decision.reservationId === matchId) latestByAgent.delete(acKey);
  }
}

/** Backwards-compatible legacy helper (re-exported by `bridge.ts`). */
export function markAgentAlertNotified(agentKey: string, category: string, now = Date.now()): void {
  ensureHydrated();
  writeEventDecision(resolveCurrentSoundGateScope(), { agentKey, category }, { state: "played", ts: now, source: "system" });
  for (const [k, rec] of latestByAgent) {
    if (now - rec.decision.ts > LEGACY_AGENT_DEDUP_TTL_MS * 2 && rec.decision.state !== "in_flight") latestByAgent.delete(k);
  }
}

/** Backwards-compatible legacy helper (re-exported by `bridge.ts`). */
export function isAgentAlertRecentlyNotified(agentKey: string, category: string, windowMs = LEGACY_AGENT_DEDUP_TTL_MS, now = Date.now()): boolean {
  ensureHydrated();
  const rec = latestByAgent.get(agentCategoryKey(resolveCurrentSoundGateScope(), agentKey, category));
  return Boolean(rec && isTerminalOrActive(rec.decision) && now >= rec.decision.ts && now - rec.decision.ts < windowMs);
}

/** Classifies whether a background attention alert should be silenced before emitting an OS banner or sound. */
export function classifyAttentionAlertSuppression(
  alert: { category: "approval" | "question" | "error" | "completed"; elapsedMs: number; durationKnown?: boolean; isSubagent?: boolean },
  agent: Pick<Agent, "key" | "localId" | "name" | "title" | "sessionKey" | "cwd" | "where" | "harness" | "interaction" | "errored"> | undefined,
  settings: Pick<AppSettings, "notifications" | "alertChimeOnlyLongTasks" | "notifySuppressWhenFocused">,
  windowFocused: boolean,
  visible?: VisibleAgentKeys,
): AlertSoundSuppressedReason | null {
  if (!settings.notifications) return "notifications_disabled";
  if (alert.category === "completed" && (alert.isSubagent === true || isSubagentLikeAgent(agent))) return "subagent";
  if (alert.category === "completed" && settings.alertChimeOnlyLongTasks) {
    if (alert.durationKnown === false) return "unknown_duration";
    if (alert.elapsedMs < LONG_TASK_ALERT_THRESHOLD_MS) return "short_task";
  }
  if (attentionSoundCat(alert.category) === "blocked" && unconfirmedPrompt(agent)) return "unconfirmed_prompt";
  if (silenceForFocus(windowFocused, settings.notifySuppressWhenFocused, agent?.key, visible)) return "focused";
  return null;
}

export interface FinalSoundPolicyInput {
  category: AlertSoundCategory;
  source: AlertSoundSource;
  settings: Pick<AppSettings, "notifications" | "alertChimeOnlyLongTasks" | "notifySuppressWhenFocused">;
  skipDedup?: boolean;
  forceForeground?: boolean;
  urgent?: boolean;
  isSubagent?: boolean;
  agentKey?: string;
  targetIdentity?: string;
  elapsedMs?: number;
  verifiedEligible?: boolean;
  windowFocused: boolean;
  scope?: string;
}

/** Final policy guardrail inside `notifyWithSelectedSound` preventing OS default-sound bypasses. */
export function evaluateFinalSoundPolicy(input: FinalSoundPolicyInput): AlertSoundSuppressedReason | null {
  if (input.skipDedup || input.source === "test" || input.source === "preview") return null;
  if (!input.settings.notifications) return "notifications_disabled";
  if (silenceForFocus(input.windowFocused, !input.forceForeground && input.settings.notifySuppressWhenFocused, input.agentKey)) return "focused";
  if (input.category === "done" && !input.urgent && !input.verifiedEligible) {
    if (isAgentSubagentForSound(input.agentKey, input.scope, input.isSubagent)) return "subagent";
    if (input.settings.alertChimeOnlyLongTasks) {
      const elapsed = normalizeElapsedMs(input.elapsedMs);
      if (elapsed !== undefined) {
        if (elapsed < LONG_TASK_ALERT_THRESHOLD_MS) return "short_task";
      } else if (input.agentKey || input.targetIdentity || input.source === "attention" || input.source === "relay") {
        return "unknown_duration";
      }
    }
  }
  return null;
}

export interface RelayNoticeAdjudication {
  allowed: boolean;
  soundCategory: AlertSoundCategory;
  isUrgent: boolean;
  elapsedMs?: number;
  targetIdentity?: string;
  suppressedReason: AlertSoundSuppressedReason | null;
  reservation: SoundEventReservation | null;
  verifiedEligible?: boolean;
  absorbedCount?: number;
  primaryAgent?: string;
}

/** Single-gate adjudicator for Relay `/v1/notify` notices (single-agent and `completionMembers` batches). */
export function adjudicateRelayNotice(
  notice: SoundGateNoticeLike,
  opts: {
    settings: Pick<AppSettings, "notifications" | "alertChimeOnlyLongTasks" | "notifySuppressWhenFocused">;
    windowFocused: boolean;
    now?: number;
    scope?: string;
  },
): RelayNoticeAdjudication {
  const scope = resolveCurrentSoundGateScope(opts.scope);
  const now = opts.now ?? Date.now();
  const soundCategory = relayNoticeSoundCategory(notice);
  const isUrgent = Boolean(notice.urgent) && soundCategory !== "done";
  const visible = opts.windowFocused ? visibleAgentKeys() : null;
  const focused = (key?: string) => silenceForFocus(opts.windowFocused, opts.settings.notifySuppressWhenFocused, key, visible);
  const elapsedMs = normalizeElapsedMs(notice.elapsedMs);
  // Strictly trust the notice's frozen targetIdentity; never fabricate it from live current state.
  const targetIdentity = normalizeTargetIdentity(notice.targetIdentity);
  const deny = (suppressedReason: AlertSoundSuppressedReason, extraElapsed = elapsedMs): RelayNoticeAdjudication => ({
    allowed: false, soundCategory, isUrgent, elapsedMs: extraElapsed, targetIdentity, suppressedReason, reservation: null,
  });

  if (!opts.settings.notifications) return deny("notifications_disabled");

  const members = Array.isArray(notice.completionMembers) && notice.completionMembers.length > 0 ? notice.completionMembers : null;
  if (soundCategory === "done" && !isUrgent && members) {
    if (isSoundEventAlreadyHandled({ scope, category: "done", noticeId: notice.id, now })) return deny("deduped");
    const eligible: Array<{ agentKey: string; targetIdentity?: string; elapsedMs?: number }> = [];
    const seenTokens = new Set<string>();
    let handledCount = 0, subagentCount = 0, shortCount = 0, unknownCount = 0, focusedCount = 0;

    for (const member of members) {
      const mAgent = typeof member.agent === "string" ? member.agent.trim() : "";
      if (!mAgent) continue;
      const mTargetId = normalizeTargetIdentity(member.targetIdentity);
      const token = `${mAgent}${KEY_SEP}${mTargetId ?? ""}`;
      if (seenTokens.has(token)) continue;
      seenTokens.add(token);

      const mElapsed = normalizeElapsedMs(member.elapsedMs);
      const mRef: SoundEventRef = { scope, agentKey: mAgent, category: "done", targetIdentity: mTargetId, now };
      if (isSoundEventAlreadyHandled(mRef)) { handledCount += 1; continue; }
      if (isAgentSubagentForSound(mAgent, scope, member.isSubagent)) {
        subagentCount += 1;
        recordSoundEventSuppressed(mRef, "relay", "subagent");
        continue;
      }
      if (opts.settings.alertChimeOnlyLongTasks) {
        if (mElapsed === undefined) { unknownCount += 1; recordSoundEventUnknownDurationPending(mRef, "relay"); continue; }
        if (mElapsed < LONG_TASK_ALERT_THRESHOLD_MS) { shortCount += 1; recordSoundEventSuppressed(mRef, "relay", "short_task"); continue; }
      }
      if (focused(mAgent)) {
        focusedCount += 1;
        recordSoundEventSuppressed(mRef, "relay", "focused");
        continue;
      }
      eligible.push({ agentKey: mAgent, targetIdentity: mTargetId, elapsedMs: mElapsed });
    }

    if (eligible.length === 0) {
      const nRef: SoundEventRef = { scope, category: "done", noticeId: notice.id, now };
      if (unknownCount > 0) { recordSoundEventUnknownDurationPending(nRef, "relay"); return deny("unknown_duration"); }
      const reason: AlertSoundSuppressedReason = focusedCount ? "focused" : shortCount > 0 ? "short_task" : subagentCount > 0 ? "subagent" : "deduped";
      if (focusedCount || shortCount || subagentCount || handledCount) recordSoundEventSuppressed(nRef, "relay", reason);
      return deny(reason);
    }

    const bestElapsed = eligible.reduce<number | undefined>((max, m) => (m.elapsedMs !== undefined ? Math.max(max ?? 0, m.elapsedMs) : max), undefined);
    const reservation = reserveSoundEventsInFlight(
      [{ noticeId: notice.id, category: "done" }, ...eligible.map((m) => ({ agentKey: m.agentKey, category: "done" as const, targetIdentity: m.targetIdentity }))],
      { scope, source: "relay", now },
    );
    if (!reservation) return deny("deduped", bestElapsed);
    return {
      allowed: true, soundCategory, isUrgent, elapsedMs: bestElapsed,
      primaryAgent: eligible[0]!.agentKey, targetIdentity: eligible[0]!.targetIdentity,
      suppressedReason: null, reservation, verifiedEligible: true, absorbedCount: Math.max(0, eligible.length - 1),
    };
  }

  // A bare legacy decision still sounds like a prompt, but its exact done id
  // belongs to this completion, not to a subsequent interactive block.
  const identityCategory = targetIdentity && notice.kind === "done" && notice.verdict === "decide" ? "done" : soundCategory;
  const eventRef: SoundEventRef = { scope, agentKey: notice.agent, category: identityCategory, targetIdentity, noticeId: notice.id, now };
  if (isSoundEventAlreadyHandled(eventRef)) return deny("deduped");

  if (soundCategory === "done" && !isUrgent) {
    if (isAgentSubagentForSound(notice.agent, scope, notice.isSubagent)) {
      recordSoundEventSuppressed(eventRef, "relay", "subagent");
      return deny("subagent");
    }
    if (opts.settings.alertChimeOnlyLongTasks) {
      if (elapsedMs === undefined) {
        recordSoundEventUnknownDurationPending(eventRef, "relay");
        return deny("unknown_duration");
      }
      if (elapsedMs < LONG_TASK_ALERT_THRESHOLD_MS) {
        recordSoundEventSuppressed(eventRef, "relay", "short_task");
        return deny("short_task");
      }
    }
  }

  if (notice.kind === "blocked" && soundCategory === "blocked" &&
      unconfirmedRelayPrompt(notice.agent ? findAgent(notice.agent) : undefined, notice.verdict, targetIdentity)) {
    // An old host can enrich the very next frame without changing turn or exposing a target id.
    return deny("unconfirmed_prompt");
  }
  if (focused(notice.agent)) {
    recordSoundEventSuppressed(eventRef, "relay", "focused");
    return deny("focused");
  }

  const reservation = reserveSoundEventsInFlight([eventRef], { scope, source: "relay", now });
  if (!reservation) return deny("deduped");
  return { allowed: true, soundCategory, isUrgent, elapsedMs, targetIdentity, suppressedReason: null, reservation, verifiedEligible: soundCategory === "done" && !isUrgent };
}

type AttentionCat = "approval" | "question" | "error" | "completed";
const attentionSoundCat = (c: AttentionCat): AlertSoundCategory => (c === "error" ? "error" : c === "completed" ? "done" : "blocked");

export interface AgentWorkSpan {
  hostStartMs?: number;
  localStartMs: number;
  source?: Agent["source"];
  harness?: Agent["harness"];
  sessionKey?: string;
  programPid?: number;
  sessionClearedAt?: number;
  turn?: number;
  isSubagent?: true;
}

type WorkOwnerAgent = Pick<Agent, "source" | "harness" | "sessionKey" | "programPid" | "sessionClearedAt">;
type WorkSpanAgent = WorkOwnerAgent &
  Pick<Agent, "status" | "statusSince" | "turn"> &
  Partial<Pick<Agent, "key" | "localId" | "name" | "title" | "cwd" | "where">> & {
    isSubagent?: boolean;
    parent?: string;
    parentAgentKey?: string;
    parentSessionKey?: string;
    role?: string;
  };

function isSameWorkOwner(span: AgentWorkSpan, agent: WorkOwnerAgent): boolean {
  return (
    span.source === agent.source &&
    span.harness === agent.harness &&
    span.sessionClearedAt === agent.sessionClearedAt &&
    span.programPid === agent.programPid &&
    span.sessionKey === agent.sessionKey
  );
}

function isSameWorkingTurn(span: AgentWorkSpan, agent: WorkOwnerAgent & Pick<Agent, "turn">): boolean {
  return isSameWorkOwner(span, agent) && span.turn === agent.turn;
}

/** Tracks an agent's active `working` span per owner+turn and clears it on any non-working status (including `unknown`). */
export function updateAgentWorkSpan(
  spans: Map<string, AgentWorkSpan>,
  workStartedAt: Map<string, number>,
  key: string,
  agent: WorkSpanAgent,
  now: number,
): AgentWorkSpan | undefined {
  if (agent.status === "working") {
    const existing = spans.get(key);
    const hostStartMs = normalizeElapsedMs(agent.statusSince);
    const subagentNow = isSubagentLikeAgent(agent);
    if (!existing || !isSameWorkingTurn(existing, agent)) {
      const fresh: AgentWorkSpan = {
        ...(hostStartMs !== undefined ? { hostStartMs } : {}),
        localStartMs: now,
        source: agent.source,
        harness: agent.harness,
        sessionKey: agent.sessionKey,
        programPid: agent.programPid,
        sessionClearedAt: agent.sessionClearedAt,
        turn: agent.turn,
        ...(subagentNow ? { isSubagent: true as const } : {}),
      };
      spans.set(key, fresh);
      workStartedAt.set(key, hostStartMs ?? now);
      return fresh;
    }
    if (existing.hostStartMs === undefined && hostStartMs !== undefined) {
      existing.hostStartMs = hostStartMs;
      workStartedAt.set(key, hostStartMs);
    }
    if (subagentNow) existing.isSubagent = true;
    return existing;
  }
  const prior = spans.get(key);
  spans.delete(key);
  workStartedAt.delete(key);
  return prior;
}

/**
 * Resolves completed work duration strictly at the prior-working -> done edge for the same owner:
 * delegates turn validation directly to `@herdr-pocket/protocol`'s `isWorkCompletionTurn`,
 * prefers host same-clock interval (`done.statusSince - start.statusSince`) when the host
 * explicitly advances `statusSince` (immune to cross-machine skew & queue lag), and falls back
 * to `now - start` only for legacy hosts that omit or keep `statusSince` unchanged on `done`.
 */
export function resolveCompletedWorkElapsedMs(
  priorSpan: AgentWorkSpan | undefined,
  agent: WorkSpanAgent,
  now: number,
): { elapsedMs: number; durationKnown: boolean; workStartedAt?: number; isSubagent?: true } {
  if (!priorSpan || !isSameWorkOwner(priorSpan, agent) || !isWorkCompletionTurn(priorSpan.turn, agent)) {
    return { elapsedMs: 0, durationKnown: false };
  }
  const sub = priorSpan.isSubagent || isSubagentLikeAgent(agent) ? ({ isSubagent: true as const }) : {};
  const doneHostMs = normalizeElapsedMs(agent.statusSince);
  if (priorSpan.hostStartMs !== undefined && doneHostMs !== undefined && doneHostMs > priorSpan.hostStartMs) {
    return { elapsedMs: doneHostMs - priorSpan.hostStartMs, durationKnown: true, workStartedAt: priorSpan.hostStartMs, ...sub };
  }
  if (priorSpan.hostStartMs !== undefined && doneHostMs !== undefined && doneHostMs < priorSpan.hostStartMs) {
    return { elapsedMs: Math.max(0, now - priorSpan.localStartMs), durationKnown: true, workStartedAt: priorSpan.localStartMs, ...sub };
  }
  const start = priorSpan.hostStartMs ?? priorSpan.localStartMs;
  return { elapsedMs: Math.max(0, now - start), durationKnown: true, workStartedAt: start, ...sub };
}

export interface AttentionAlertCandidate<TItem> {
  item: TItem;
  category: AttentionCat;
  elapsedMs: number;
  durationKnown?: boolean;
  isSubagent?: true;
  targetIdentity?: string;
  workStartedAt?: number;
}

export interface AttentionBatchAdjudication<TAlert> {
  eligible: TAlert[];
  suppressed: Array<{ alert: TAlert; soundCat: AlertSoundCategory; reason: AlertSoundSuppressedReason }>;
  reservation: SoundEventReservation | null;
}

/** Evaluates a snapshot's attention alerts against suppression rules + event identity gate and reserves eligible alerts atomically. */
export function adjudicateAttentionAlertBatch<TItem extends { agentKey: string; ts: number }, TAlert extends AttentionAlertCandidate<TItem>>(
  alerts: readonly TAlert[],
  opts: {
    byKey: ReadonlyMap<string, Agent>;
    visible?: VisibleAgentKeys;
    focusedTransitions?: readonly { agentKey: string; category: AttentionCat; targetIdentity?: string; workStartedAt?: number }[];
    priorityOf: (category: AttentionCat) => number;
    settings: Pick<AppSettings, "notifications" | "alertChimeOnlyLongTasks" | "notifySuppressWhenFocused">;
    windowFocused: boolean;
    now: number;
  },
): AttentionBatchAdjudication<TAlert> {
  const { byKey, settings, windowFocused, now } = opts;
  for (const ft of opts.focusedTransitions ?? []) {
    recordSoundEventSuppressed(
      { agentKey: ft.agentKey, category: attentionSoundCat(ft.category), targetIdentity: ft.targetIdentity, workStartedAt: ft.workStartedAt, now },
      "attention",
      "focused",
    );
  }

  const suppressed: Array<{ alert: TAlert; soundCat: AlertSoundCategory; reason: AlertSoundSuppressedReason }> = [];
  const eligible: TAlert[] = [];
  for (const alert of alerts) {
    const soundCat = attentionSoundCat(alert.category);
    const ref: SoundEventRef = { agentKey: alert.item.agentKey, category: soundCat, targetIdentity: alert.targetIdentity, workStartedAt: alert.workStartedAt, now };
    const reason = classifyAttentionAlertSuppression(alert, byKey.get(alert.item.agentKey), settings, windowFocused, opts.visible);
    if (reason !== null) {
      if (reason === "unknown_duration") recordSoundEventUnknownDurationPending(ref, "attention");
      else if (reason !== "unconfirmed_prompt") recordSoundEventSuppressed(ref, "attention", reason);
      suppressed.push({ alert, soundCat, reason });
      continue;
    }
    if (isSoundEventAlreadyHandled(ref)) {
      suppressed.push({ alert, soundCat, reason: "deduped" });
      continue;
    }
    eligible.push(alert);
  }

  if (eligible.length === 0) return { eligible, suppressed, reservation: null };

  eligible.sort((a, b) => opts.priorityOf(a.category) - opts.priorityOf(b.category) || b.item.ts - a.item.ts);
  const reservation = reserveSoundEventsInFlight(
    eligible.map((a) => ({ agentKey: a.item.agentKey, category: attentionSoundCat(a.category), targetIdentity: a.targetIdentity, workStartedAt: a.workStartedAt })),
    { source: "attention", now },
  );
  if (!reservation) {
    for (const alert of eligible) suppressed.push({ alert, soundCat: attentionSoundCat(alert.category), reason: "deduped" });
    return { eligible: [], suppressed, reservation: null };
  }
  return { eligible, suppressed, reservation };
}
