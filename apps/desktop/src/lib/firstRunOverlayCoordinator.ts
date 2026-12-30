/**
 * Single-source-of-truth first-run overlay coordinator.
 *
 * Guarantees strict serialization across the three first-run surfaces
 * (`assistant_onboarding`, `tutorial`, `passkey`) plus explicit manual/replay
 * triggers:
 *   1. At most ONE first-run overlay may ever be active at any instant.
 *   2. Completing, skipping, or deferring any automatic first-run overlay marks
 *      the current browser session deferred for that `(server, deviceId)` scope
 *      so remaining automatic layers never ambush the user back-to-back.
 *   3. Handled outcomes persist across page reloads for the same scope.
 *   4. Signing out or re-pairing cleanly resets the scope so a new identity or
 *      fresh login starts without stale deferral state.
 */

export type FirstRunAutoOverlayKind = "assistant_onboarding" | "tutorial" | "passkey";

export type FirstRunOverlayKind =
  | "assistant_onboarding_manual"
  | "tutorial_replay"
  | FirstRunAutoOverlayKind;

export type FirstRunOverlayResolutionOutcome = "completed" | "dismissed" | "deferred";

export interface PasskeyPromptRequest {
  server: string;
  deviceId: string;
  deviceName: string;
}

export interface FirstRunOverlayInputs {
  bootReady: boolean;
  scopeKey: string | null;
  guideOpen: boolean;
  manualAssistantOnboardingOpen: boolean;
  tutorialReplayOpen: boolean;
  autoAssistantOnboardingEligible: boolean;
  autoTutorialEligible: boolean;
  autoPasskeyEligible: boolean;
  /**
   * True once initial Relay welcome (or grace timeout) has settled so a freshly
   * queued H5 passkey prompt never flashes ahead of higher-priority onboarding
   * or interactive tutorial layers.
   */
  autoSyncSettled: boolean;
  /** True after any automatic first-run layer has been handled in this session for `scopeKey`. */
  sessionDeferred: boolean;
  /** Persisted handled outcomes for `scopeKey`. */
  handledAutoKinds: Readonly<Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>>>;
}

export interface FirstRunOverlayCoordinatorState {
  pendingPasskey: PasskeyPromptRequest | null;
  sessionDeferredScopes: Readonly<Record<string, true>>;
  handledByScope: Readonly<
    Record<string, Readonly<Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>>>>
  >;
}

export const FIRST_RUN_HANDLED_STORAGE_KEY = "herdr-pocket-first-run-handled-v1";
export const FIRST_RUN_SESSION_DEFERRED_KEY = "herdr-pocket-first-run-session-deferred-v1";

const VALID_AUTO_KINDS = new Set<FirstRunAutoOverlayKind>(["assistant_onboarding", "tutorial", "passkey"]);
const VALID_OUTCOMES = new Set<FirstRunOverlayResolutionOutcome>(["completed", "dismissed", "deferred"]);
const EMPTY_HANDLED: Readonly<Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>>> =
  Object.freeze({});

/** Normalizes `(server, deviceId)` into a stable scope key, or `null` when signed out. */
export function firstRunOverlayScopeKey(
  server?: string | null,
  deviceId?: string | null,
): string | null {
  const rawServer = server?.trim();
  if (!rawServer) return null;
  let normalizedServer = rawServer.replace(/\/+$/, "");
  try {
    const parsed = new URL(rawServer);
    normalizedServer = `${parsed.origin.toLowerCase()}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    normalizedServer = normalizedServer.toLowerCase();
  }
  const cleanDevice = deviceId?.trim() || "unbound";
  return `${normalizedServer}::${cleanDevice}`;
}

/**
 * Pure deterministic arbitration function.
 * Priority order:
 *   Manual/replay overrides: `assistant_onboarding_manual` > `tutorial_replay`
 *   Automatic first-run:     `assistant_onboarding` > `tutorial` > `passkey`
 */
export function resolveActiveFirstRunOverlay(inputs: FirstRunOverlayInputs): FirstRunOverlayKind | null {
  if (inputs.manualAssistantOnboardingOpen) {
    return "assistant_onboarding_manual";
  }
  if (inputs.tutorialReplayOpen) {
    return "tutorial_replay";
  }
  if (!inputs.bootReady || !inputs.scopeKey || inputs.guideOpen) {
    return null;
  }
  if (inputs.sessionDeferred) {
    return null;
  }
  if (inputs.autoAssistantOnboardingEligible && !inputs.handledAutoKinds.assistant_onboarding) {
    return "assistant_onboarding";
  }
  if (inputs.autoTutorialEligible && !inputs.handledAutoKinds.tutorial) {
    return "tutorial";
  }
  if (inputs.autoPasskeyEligible && inputs.autoSyncSettled && !inputs.handledAutoKinds.passkey) {
    return "passkey";
  }
  return null;
}

function safeStorage(kind: "local" | "session"): Storage | null {
  try {
    const g = globalThis as { localStorage?: Storage; sessionStorage?: Storage };
    return kind === "local" ? (g.localStorage ?? null) : (g.sessionStorage ?? null);
  } catch {
    return null;
  }
}

function readHandledStorage(): Record<
  string,
  Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>>
> {
  const storage = safeStorage("local");
  if (!storage) return {};
  try {
    const raw = storage.getItem(FIRST_RUN_HANDLED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>>> = {};
    for (const [scope, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!scope || !entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const clean: Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>> = {};
      for (const [k, v] of Object.entries(entry as Record<string, unknown>)) {
        if (
          VALID_AUTO_KINDS.has(k as FirstRunAutoOverlayKind) &&
          VALID_OUTCOMES.has(v as FirstRunOverlayResolutionOutcome)
        ) {
          clean[k as FirstRunAutoOverlayKind] = v as FirstRunOverlayResolutionOutcome;
        }
      }
      if (Object.keys(clean).length > 0) out[scope] = clean;
    }
    return out;
  } catch {
    return {};
  }
}

function writeHandledStorage(
  map: Readonly<
    Record<string, Readonly<Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>>>>
  >,
): void {
  const storage = safeStorage("local");
  if (!storage) return;
  try {
    if (Object.keys(map).length === 0) {
      storage.removeItem(FIRST_RUN_HANDLED_STORAGE_KEY);
    } else {
      storage.setItem(FIRST_RUN_HANDLED_STORAGE_KEY, JSON.stringify(map));
    }
  } catch {
    // ignore storage quota/privacy-mode errors
  }
}

function readSessionDeferredStorage(): Record<string, true> {
  const storage = safeStorage("session");
  if (!storage) return {};
  try {
    const raw = storage.getItem(FIRST_RUN_SESSION_DEFERRED_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: Record<string, true> = {};
    for (const [scope, flag] of Object.entries(parsed as Record<string, unknown>)) {
      if (scope && flag === true) out[scope] = true;
    }
    return out;
  } catch {
    return {};
  }
}

function writeSessionDeferredStorage(map: Readonly<Record<string, true>>): void {
  const storage = safeStorage("session");
  if (!storage) return;
  try {
    if (Object.keys(map).length === 0) {
      storage.removeItem(FIRST_RUN_SESSION_DEFERRED_KEY);
    } else {
      storage.setItem(FIRST_RUN_SESSION_DEFERRED_KEY, JSON.stringify(map));
    }
  } catch {
    // ignore storage quota/privacy-mode errors
  }
}

let state: FirstRunOverlayCoordinatorState = {
  pendingPasskey: null,
  sessionDeferredScopes: readSessionDeferredStorage(),
  handledByScope: readHandledStorage(),
};

const listeners = new Set<() => void>();

function emit(): void {
  for (const fn of listeners) fn();
}

export function subscribeFirstRunOverlay(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getFirstRunOverlaySnapshot(): FirstRunOverlayCoordinatorState {
  return state;
}

/** Re-hydrates in-memory coordinator snapshot from `localStorage` and `sessionStorage`. */
export function hydrateFirstRunOverlayStorage(): FirstRunOverlayCoordinatorState {
  state = {
    pendingPasskey: state.pendingPasskey,
    sessionDeferredScopes: readSessionDeferredStorage(),
    handledByScope: readHandledStorage(),
  };
  emit();
  return state;
}

export function isFirstRunSessionDeferred(
  coordState: FirstRunOverlayCoordinatorState,
  scopeKey: string | null,
): boolean {
  if (!scopeKey) return false;
  return coordState.sessionDeferredScopes[scopeKey] === true;
}

export function getHandledFirstRunAutoOverlays(
  coordState: FirstRunOverlayCoordinatorState,
  scopeKey: string | null,
): Readonly<Partial<Record<FirstRunAutoOverlayKind, FirstRunOverlayResolutionOutcome>>> {
  if (!scopeKey) return EMPTY_HANDLED;
  return coordState.handledByScope[scopeKey] ?? EMPTY_HANDLED;
}

/** Queues an automatic H5 passkey prompt candidate for a newly paired device. */
export function queueFirstRunPasskeyPrompt(request: PasskeyPromptRequest): void {
  const scopeKey = firstRunOverlayScopeKey(request.server, request.deviceId);
  if (!scopeKey) return;
  if (state.handledByScope[scopeKey]?.passkey) return;
  state = {
    ...state,
    pendingPasskey: request,
  };
  emit();
}

export function clearFirstRunPasskeyPrompt(): void {
  if (!state.pendingPasskey) return;
  state = {
    ...state,
    pendingPasskey: null,
  };
  emit();
}

/**
 * Records that an automatic first-run layer has been completed, dismissed, or deferred.
 * Immediately marks the session deferred for `scopeKey` so no second automatic overlay
 * interrupts the user back-to-back in the same session.
 */
export function markFirstRunAutoOverlayHandled(
  scopeKey: string | null,
  kind: FirstRunAutoOverlayKind,
  outcome: FirstRunOverlayResolutionOutcome,
): void {
  if (!scopeKey) {
    if (kind === "passkey" && state.pendingPasskey) {
      clearFirstRunPasskeyPrompt();
    }
    return;
  }
  const prevHandled = state.handledByScope[scopeKey] ?? {};
  const nextHandledForScope = { ...prevHandled, [kind]: outcome };
  const nextHandledByScope = {
    ...state.handledByScope,
    [scopeKey]: nextHandledForScope,
  };
  const nextSessionDeferred: Record<string, true> = {
    ...state.sessionDeferredScopes,
    [scopeKey]: true,
  };
  const clearPasskey =
    kind === "passkey" &&
    state.pendingPasskey &&
    firstRunOverlayScopeKey(state.pendingPasskey.server, state.pendingPasskey.deviceId) === scopeKey;

  state = {
    pendingPasskey: clearPasskey ? null : state.pendingPasskey,
    sessionDeferredScopes: nextSessionDeferred,
    handledByScope: nextHandledByScope,
  };
  writeHandledStorage(nextHandledByScope);
  writeSessionDeferredStorage(nextSessionDeferred);
  emit();
}

/**
 * Resets all coordinator state (pending passkey, session deferral, and persisted handled markers)
 * for a single `(server, deviceId)` scope — called on sign-out and fresh re-pair.
 */
export function resetFirstRunOverlaysForScope(scopeKey: string | null): void {
  if (!scopeKey) return;
  const nextSessionDeferred: Record<string, true> = { ...state.sessionDeferredScopes };
  delete nextSessionDeferred[scopeKey];
  const nextHandled = { ...state.handledByScope };
  delete nextHandled[scopeKey];
  const pendingMatches =
    state.pendingPasskey &&
    firstRunOverlayScopeKey(state.pendingPasskey.server, state.pendingPasskey.deviceId) === scopeKey;
  state = {
    pendingPasskey: pendingMatches ? null : state.pendingPasskey,
    sessionDeferredScopes: nextSessionDeferred,
    handledByScope: nextHandled,
  };
  writeHandledStorage(nextHandled);
  writeSessionDeferredStorage(nextSessionDeferred);
  emit();
}

/** Resets every scope in memory and storage (used on full sign-out and isolated tests). */
export function resetAllFirstRunOverlays(): void {
  state = {
    pendingPasskey: null,
    sessionDeferredScopes: {},
    handledByScope: {},
  };
  writeHandledStorage({});
  writeSessionDeferredStorage({});
  emit();
}
