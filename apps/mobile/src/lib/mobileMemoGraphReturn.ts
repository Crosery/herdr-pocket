/**
 * Single-source-of-truth explicit-back return gate for Native Mobile Memo -> Cloud Memory Graph
 * (`/assistant-config/memories`).
 *
 * Architectural invariant:
 * - Leaving Memo (inside Phone or Standalone) for `/assistant-config/memories` records the origin seat
 *   bound to `(server, deviceId, assistantId)` + immutable project-seat incarnation (`createdAt` / `generationUid`)
 *   with `explicitBackConfirmed = false`.
 * - Mutable profile edits (display name, notes/memorySummary, avatar, updatedAt) NEVER change incarnation and
 *   always allow explicit-back restoration cleanly.
 * - ONLY an explicit Back navigation out of `/assistant-config/memories` (header Back button, iOS swipe-back,
 *   or Android hardware Back) confirms restoration of the origin Memo seat.
 * - Switching paired device/server, removing/replacing/tombstoning the target project assistant seat, alert deep
 *   links (`app/assistant.tsx` -> `<Redirect href="/" />`), tab jumps, reconnects, or arbitrary refocuses NEVER
 *   reopen the stale phone or standalone memo and always clear stale return state.
 */
export interface MobileMemoGraphReturnTarget {
  assistantId: string;
  memoId?: string;
  fromPhone: boolean;
  /** Bound viewer scope `(server|deviceId|assistantId)` captured at registration. */
  scopeKey?: string;
  /** Bound immutable project-seat incarnation (`projectId@createdAt`) from overview when `assistantId !== "main"`. */
  seatFingerprint?: string | null;
  /** Bound social-directory generationUid captured from Phone sheet when `assistantId !== "main"`. */
  generationUid?: string;
}

export interface ConsumeMobileMemoGraphReturnOptions {
  currentScopeKey?: string;
  resolveSeatFingerprint?: (assistantId: string) => string | null | undefined;
}

type ProjectSeatEntry = {
  bot?: { projectId?: string; createdAt?: number };
};

let pendingReturnTarget: MobileMemoGraphReturnTarget | null = null;
let explicitBackConfirmed = false;

/**
 * Computes an immutable incarnation fingerprint for an assistant seat (`"main"` or specialist `projectId`).
 * Deliberately excludes mutable profile fields (`name`, `updatedAt`, `memorySummary`, `avatarId`) so ordinary
 * profile edits never invalidate a valid explicit-back return.
 */
export function resolveMobileProjectSeatFingerprint(
  assistantId: string,
  projects: ReadonlyArray<ProjectSeatEntry> | null | undefined,
  isDeleted?: (projectId: string) => boolean,
): string | null | undefined {
  const aid = assistantId.trim() || "main";
  if (aid === "main") return "main";
  if (isDeleted?.(aid)) return null;
  if (!Array.isArray(projects)) return undefined;
  const match = projects.find((entry) => entry?.bot?.projectId === aid);
  if (!match?.bot) return null;
  return `${aid}@${match.bot.createdAt ?? 0}`;
}

/** Registers the origin memo seat before navigating into `/assistant-config/memories`. */
export function registerMobileMemoGraphReturn(target: MobileMemoGraphReturnTarget): void {
  pendingReturnTarget = { ...target };
  explicitBackConfirmed = false;
}

/** Confirms that the user explicitly navigated Back from `/assistant-config/memories`. */
export function confirmMobileMemoGraphExplicitReturn(): void {
  if (pendingReturnTarget) explicitBackConfirmed = true;
}

/** Cancels any pending memo-graph return (e.g. notification deep link, explicit phone open, unrelated nav). */
export function cancelPendingMobileMemoGraphReturn(): void {
  pendingReturnTarget = null;
  explicitBackConfirmed = false;
}

/** Non-destructive peek for callers constructing current viewer/seat validation inputs. */
export function peekPendingMobileMemoGraphReturn(): MobileMemoGraphReturnTarget | null {
  return pendingReturnTarget ? { ...pendingReturnTarget } : null;
}

/**
 * Consumes the pending return ONLY when explicit Back was confirmed AND viewer/seat incarnation still matches.
 * Any non-back refocus or identity/seat drift clears stale state and returns `null`.
 */
export function consumeExplicitMobileMemoGraphReturn(
  opts?: ConsumeMobileMemoGraphReturnOptions,
): MobileMemoGraphReturnTarget | null {
  const target = explicitBackConfirmed ? pendingReturnTarget : null;
  pendingReturnTarget = null;
  explicitBackConfirmed = false;
  if (!target) return null;
  if (target.scopeKey && opts?.currentScopeKey && target.scopeKey !== opts.currentScopeKey) {
    return null;
  }
  if (target.assistantId !== "main" && opts?.resolveSeatFingerprint) {
    const curFp = opts.resolveSeatFingerprint(target.assistantId);
    if (curFp === null) return null;
    if (target.seatFingerprint !== undefined && curFp !== target.seatFingerprint) return null;
  }
  return target;
}
