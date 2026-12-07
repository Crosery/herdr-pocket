import { isOtherProgram, type ConvEvent } from "@herdr-pocket/protocol";

export interface MobileSessionState {
  agentKey: string;
  propSession: string | undefined;
  session: string | undefined;
  program: string | undefined;
  clearedAt?: number;
}

export interface MobileSessionTransitionInput {
  agentKey: string;
  agentSessionKey: string | undefined;
  program: string | undefined;
  exitedToShell: boolean;
  sub?: string;
  sessionClearedAt?: number;
}

export interface MobileSessionTransitionResult {
  nextState: MobileSessionState;
  nextEnded: boolean;
  nextCleared: boolean;
  session: string | undefined;
  shellExited: boolean;
  stateChanged: boolean;
  endedChanged: boolean;
  clearedChanged: boolean;
  clearedTransition: boolean;
}

export interface MobileQuerySyncData {
  sessionKey?: string | null;
  events?: ConvEvent[];
}

export interface MobileQuerySyncResult<TData extends MobileQuerySyncData> {
  resSessionKey: string | undefined;
  sessionSwitchedByPage: boolean;
  effectiveSession: string | undefined;
  effectivePageData: TData | undefined;
  pageEvents: ConvEvent[] | undefined;
  conv: string;
}

function normalizeClearedAt(ts: number | undefined): number | undefined {
  return typeof ts === "number" && Number.isFinite(ts) && ts > 0 ? ts : undefined;
}

/**
 * Initial render-safe state for `SessionChatView`.
 * Starts already converged when opening a stopped / exited-to-shell agent or a
 * freshly cleared agent so mounting performs zero render-time `setState` calls.
 */
export function createInitialMobileSessionState(input: MobileSessionTransitionInput): {
  sessionState: MobileSessionState;
  sessionEnded: boolean;
  sessionCleared: boolean;
} {
  const shellExited = Boolean(!input.sub && input.exitedToShell && !input.agentSessionKey);
  const clearedAt = normalizeClearedAt(input.sessionClearedAt);
  const sessionCleared = Boolean(!input.sub && !shellExited && !input.agentSessionKey && clearedAt !== undefined);
  return {
    sessionState: {
      agentKey: input.agentKey,
      propSession: input.agentSessionKey,
      session: input.agentSessionKey,
      program: input.program,
      ...(clearedAt !== undefined ? { clearedAt } : {}),
    },
    sessionEnded: shellExited,
    sessionCleared,
  };
}

/**
 * Pure, strictly idempotent render-phase state transition for `SessionChatView`.
 *
 * Guarantees:
 * - Distinguishes a clean slash reset (`sessionClearedAt` advancing while the same
 *   program keeps running -> `nextEnded = false`, `nextCleared = true`, `clearedTransition = true`)
 *   from a real process exit/crash (`exitedToShell` / `pidDropped` / `droppedToEmpty` -> `nextEnded = true`).
 * - `stateChanged` is true ONLY when at least one field of `MobileSessionState`
 *   actually differs from `prevState` (preventing unconditional `setSessionState`
 *   loops on `shellExited`).
 * - Calling this again with `(result.nextState, result.nextEnded, input, result.nextCleared)` ALWAYS
 *   yields `stateChanged === false && endedChanged === false && clearedChanged === false && clearedTransition === false`.
 */
export function resolveMobileSessionTransition(
  prevState: MobileSessionState,
  prevEnded: boolean,
  input: MobileSessionTransitionInput,
  prevCleared = false,
): MobileSessionTransitionResult {
  const sameAgent = prevState.agentKey === input.agentKey;
  const incomingClearedAt = normalizeClearedAt(input.sessionClearedAt);
  const pidDropped = Boolean(prevState.program?.startsWith("pid:") && !input.program && !input.agentSessionKey);
  const shellExited = Boolean(!input.sub && input.exitedToShell && !input.agentSessionKey);
  const sessionWasCleared = Boolean(
    !input.sub &&
      sameAgent &&
      !shellExited &&
      !input.exitedToShell &&
      incomingClearedAt !== undefined &&
      incomingClearedAt !== prevState.clearedAt &&
      (prevState.clearedAt === undefined || incomingClearedAt > prevState.clearedAt),
  );
  const droppedToEmpty = Boolean(
    !input.sub &&
      !sessionWasCleared &&
      sameAgent &&
      prevState.propSession &&
      !input.agentSessionKey &&
      (!input.program || input.program === "shell"),
  );

  let nextState: MobileSessionState = prevState;
  let nextEnded = prevEnded;
  let nextCleared = prevCleared;
  let clearedTransition = false;

  if (!sameAgent || isOtherProgram(prevState.program, input.program) || pidDropped || shellExited || droppedToEmpty) {
    const hadSession = Boolean(prevState.session);
    const keepClearedAt = sameAgent ? (incomingClearedAt ?? prevState.clearedAt) : incomingClearedAt;
    nextState = {
      agentKey: input.agentKey,
      propSession: input.agentSessionKey,
      session: input.agentSessionKey,
      program: input.program,
      ...(keepClearedAt !== undefined ? { clearedAt: keepClearedAt } : {}),
    };
    if (
      sameAgent &&
      hadSession &&
      !input.agentSessionKey &&
      (input.exitedToShell || pidDropped || input.program === "shell" || droppedToEmpty)
    ) {
      nextEnded = true;
      nextCleared = false;
    } else if (input.agentSessionKey) {
      nextEnded = false;
      nextCleared = false;
    } else if (!sameAgent || shellExited) {
      nextEnded = shellExited;
      nextCleared = Boolean(!input.sub && !shellExited && !input.agentSessionKey && keepClearedAt !== undefined);
    }
  } else if (sessionWasCleared) {
    nextState = {
      agentKey: input.agentKey,
      propSession: input.agentSessionKey,
      session: input.agentSessionKey,
      program: input.program ?? prevState.program,
      clearedAt: incomingClearedAt,
    };
    nextEnded = false;
    nextCleared = true;
    clearedTransition = true;
  } else if (input.agentSessionKey && input.agentSessionKey !== prevState.propSession) {
    // Only follow `agent.sessionKey` when the prop itself changes to a new non-empty value:
    // a transient `undefined` keeps the last known session, and a lagging prop won't revert a newer `q.data.sessionKey`.
    const keepClearedAt = incomingClearedAt ?? prevState.clearedAt;
    nextState = {
      agentKey: input.agentKey,
      propSession: input.agentSessionKey,
      session: input.agentSessionKey,
      program: input.program ?? prevState.program,
      ...(keepClearedAt !== undefined ? { clearedAt: keepClearedAt } : {}),
    };
    nextEnded = false;
    nextCleared = false;
  } else if (input.program && !prevState.program) {
    nextState = { ...prevState, program: input.program };
  }

  const stateChanged =
    nextState.agentKey !== prevState.agentKey ||
    nextState.propSession !== prevState.propSession ||
    nextState.session !== prevState.session ||
    nextState.program !== prevState.program ||
    nextState.clearedAt !== prevState.clearedAt;
  const endedChanged = nextEnded !== prevEnded;
  const clearedChanged = nextCleared !== prevCleared;

  return {
    nextState: stateChanged ? nextState : prevState,
    nextEnded,
    nextCleared,
    session: nextState.session,
    shellExited,
    stateChanged,
    endedChanged,
    clearedChanged,
    clearedTransition,
  };
}

/**
 * Pure React Query page sync gate for `SessionChatView`.
 *
 * React Query v5 still returns cached `q.data` when `enabled: false`. When an
 * agent has exited to shell (`shellExited`) or has no active session (`!hasSession`),
 * cached query data MUST be suppressed so stale `sessionKey` / `events` cannot
 * resurrect a dead session or trigger a render-time ping-pong loop.
 */
export function resolveMobileQuerySessionSync<TData extends MobileQuerySyncData>(input: {
  agentKey: string;
  sub?: string;
  session: string | undefined;
  hasSession: boolean;
  shellExited: boolean;
  queryData: TData | undefined;
}): MobileQuerySyncResult<TData> {
  const allowQuery = input.hasSession && !input.shellExited;
  const effectivePageData = allowQuery ? input.queryData : undefined;
  const resSessionKey = effectivePageData?.sessionKey?.trim() || undefined;
  const sessionSwitchedByPage = Boolean(allowQuery && !input.sub && resSessionKey && resSessionKey !== input.session);
  const effectiveSession = sessionSwitchedByPage ? resSessionKey : input.session;
  const subMismatched = Boolean(input.sub && resSessionKey && resSessionKey !== input.sub);
  const pageEvents = !allowQuery || subMismatched ? undefined : effectivePageData?.events;
  const conv = `${input.agentKey}\n${input.sub ?? ""}\n${effectiveSession ?? ""}`;

  return {
    resSessionKey,
    sessionSwitchedByPage,
    effectiveSession,
    effectivePageData,
    pageEvents,
    conv,
  };
}

/** Safely decodes a route `key` parameter without throwing `URIError` on malformed `%` sequences. */
export function safeDecodeAgentKey(raw: unknown): string {
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (value === null || value === undefined) return "";
  const str = String(value);
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

/**
 * Resolves how Mobile `SessionChatView` handles a `not_found` error on the live `session` stream:
 * live non-shell TUIs preserve rendered events and wait/poll cleanly, whereas truly exited/shell
 * terminals (`exitedToShell || isShell`) clear stale events and enter ended-session recovery.
 */
export function resolveMobileNotFoundAction(input: {
  exitedToShell: boolean;
  isShell: boolean;
  hasLiveEvents: boolean;
  hadActive: boolean;
  cleanCleared: boolean;
}): {
  shouldWipe: boolean;
  sessionEnded: boolean;
  waitingForSession: boolean;
} {
  if (!input.exitedToShell && !input.isShell) {
    return {
      shouldWipe: false,
      sessionEnded: false,
      waitingForSession: !input.hasLiveEvents,
    };
  }
  return {
    shouldWipe: true,
    sessionEnded: input.cleanCleared ? false : input.hadActive || input.exitedToShell,
    waitingForSession: true,
  };
}

/** True when a Mobile agent TUI is actively running (`working` / `blocked`) and has not exited to shell. */
export function isMobileLiveBusyAgent(input: {
  exitedToShell: boolean;
  isShell: boolean;
  status: string | undefined;
}): boolean {
  return !input.exitedToShell && !input.isShell && (input.status === "working" || input.status === "blocked");
}
