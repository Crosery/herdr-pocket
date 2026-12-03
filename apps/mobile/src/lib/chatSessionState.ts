import { isOtherProgram, type ConvEvent } from "@herdr-pocket/protocol";

export interface MobileSessionState {
  agentKey: string;
  propSession: string | undefined;
  session: string | undefined;
  program: string | undefined;
}

export interface MobileSessionTransitionInput {
  agentKey: string;
  agentSessionKey: string | undefined;
  program: string | undefined;
  exitedToShell: boolean;
  sub?: string;
}

export interface MobileSessionTransitionResult {
  nextState: MobileSessionState;
  nextEnded: boolean;
  session: string | undefined;
  shellExited: boolean;
  stateChanged: boolean;
  endedChanged: boolean;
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

/**
 * Initial render-safe state for `SessionChatView`.
 * Starts already converged when opening a stopped / exited-to-shell agent so
 * mounting performs zero render-time `setState` calls.
 */
export function createInitialMobileSessionState(input: MobileSessionTransitionInput): {
  sessionState: MobileSessionState;
  sessionEnded: boolean;
} {
  const shellExited = Boolean(!input.sub && input.exitedToShell && !input.agentSessionKey);
  return {
    sessionState: {
      agentKey: input.agentKey,
      propSession: input.agentSessionKey,
      session: input.agentSessionKey,
      program: input.program,
    },
    sessionEnded: shellExited,
  };
}

/**
 * Pure, strictly idempotent render-phase state transition for `SessionChatView`.
 *
 * Guarantees:
 * - `stateChanged` is true ONLY when at least one field of `MobileSessionState`
 *   actually differs from `prevState` (preventing unconditional `setSessionState`
 *   loops on `shellExited`).
 * - Calling this again with `(result.nextState, result.nextEnded, input)` ALWAYS
 *   yields `stateChanged === false && endedChanged === false`.
 */
export function resolveMobileSessionTransition(
  prevState: MobileSessionState,
  prevEnded: boolean,
  input: MobileSessionTransitionInput,
): MobileSessionTransitionResult {
  const sameAgent = prevState.agentKey === input.agentKey;
  const pidDropped = Boolean(prevState.program?.startsWith("pid:") && !input.program && !input.agentSessionKey);
  const shellExited = Boolean(!input.sub && input.exitedToShell && !input.agentSessionKey);
  const droppedToEmpty = Boolean(
    !input.sub &&
      sameAgent &&
      prevState.propSession &&
      !input.agentSessionKey &&
      (!input.program || input.program === "shell"),
  );

  let nextState: MobileSessionState = prevState;
  let nextEnded = prevEnded;

  if (!sameAgent || isOtherProgram(prevState.program, input.program) || pidDropped || shellExited || droppedToEmpty) {
    const hadSession = Boolean(prevState.session);
    nextState = {
      agentKey: input.agentKey,
      propSession: input.agentSessionKey,
      session: input.agentSessionKey,
      program: input.program,
    };
    if (
      sameAgent &&
      hadSession &&
      !input.agentSessionKey &&
      (input.exitedToShell || pidDropped || input.program === "shell" || droppedToEmpty)
    ) {
      nextEnded = true;
    } else if (input.agentSessionKey) {
      nextEnded = false;
    } else if (!sameAgent || shellExited) {
      nextEnded = shellExited;
    }
  } else if (input.agentSessionKey && input.agentSessionKey !== prevState.propSession) {
    // Only follow `agent.sessionKey` when the prop itself changes to a new non-empty value:
    // a transient `undefined` keeps the last known session, and a lagging prop won't revert a newer `q.data.sessionKey`.
    nextState = {
      agentKey: input.agentKey,
      propSession: input.agentSessionKey,
      session: input.agentSessionKey,
      program: input.program ?? prevState.program,
    };
    nextEnded = false;
  } else if (input.program && !prevState.program) {
    nextState = { ...prevState, program: input.program };
  }

  const stateChanged =
    nextState.agentKey !== prevState.agentKey ||
    nextState.propSession !== prevState.propSession ||
    nextState.session !== prevState.session ||
    nextState.program !== prevState.program;
  const endedChanged = nextEnded !== prevEnded;

  return {
    nextState: stateChanged ? nextState : prevState,
    nextEnded,
    session: nextState.session,
    shellExited,
    stateChanged,
    endedChanged,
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
