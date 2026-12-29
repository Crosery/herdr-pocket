export const POST_SWITCH_MODEL_REFRESH_DELAYS_MS = [800, 2000] as const;
/**
 * RPC timeout (ms) for `agent.setModel`: live TUI model switching under heavy host load
 * includes prompt clear, slash dispatch, progressive screen polling, and picker navigation.
 */
export const AGENT_SET_MODEL_RPC_TIMEOUT_MS = 30_000;
/** Calm non-error notice shown when `agent.setModel` timed out and terminal state is still being reconciled. */
export const MODEL_SWITCH_TIMEOUT_PENDING_NOTICE = "切换指令已发出，正在核对终端状态";
/** Calm non-red status copy shown while cold-start `session.events` runs bounded automatic retries. */
export const COLD_START_AUTO_RETRY_BANNER_TEXT = "连接暂时超时，正在自动重连…";
/** Bounded automatic retry base delays (ms) when cold-start `session.events` hits a transient error. */
export const COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS = [800, 1_800, 3_500, 5_000, 7_000] as const;
/** Maximum jitter (ms) added to cold-start `session.events` auto-retry delays to avoid synchronized spikes. */
export const COLD_START_EVENTS_AUTO_RETRY_JITTER_MS = 400;

const MODEL_SWITCH_TIMEOUT_RE = /\btimed?\s*out\b|\btimeout\b|\bdeadline\b|\baborterror\b|请求超时|超时|没有及时回应/i;
const TRANSIENT_EVENTS_ERROR_RE =
  /\btimed?\s*out\b|\btimeout\b|\bdeadline\b|\baborterror\b|\beconnreset\b|\beconnrefused\b|\bfetch\s+failed\b|\bnetwork\b|(?::\s*5\d\d(?:\s|$)|\bHTTP\s+5\d\d\b)|请求超时|超时|没有及时回应/i;
const COOLDOWN_EVENTS_ERROR_RE = /\buniflo\s+events\s+cooldown\b|\bevents\s+cooldown\b/i;
const CONTEXT_BRACKET_RE = /\s*\[[0-9.]+[km]\]/gi;
const MODEL_EFFORT_SUFFIX_RE = /^(.+)-(off|none|auto|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i;

export interface PostSwitchModelRefreshTimers<T = ReturnType<typeof setTimeout>> {
  setTimeout: (fn: () => void, ms: number) => T;
  clearTimeout: (timer: T) => void;
}

export interface PostSwitchModelRefresher {
  schedule: (refresh: () => void, isCurrent: () => boolean, delaysMs?: readonly number[]) => void;
  clear: () => void;
  pendingCount: () => number;
}

/** True when an `agent.setModel` RPC error represents a transport/RPC timeout. */
export function isModelSwitchTimeoutError(err: unknown): boolean {
  if (!err) return false;
  if (typeof err === "string") return MODEL_SWITCH_TIMEOUT_RE.test(err);
  if (typeof err !== "object") return false;
  const rec = err as { code?: unknown; name?: unknown; message?: unknown };
  const code = typeof rec.code === "string" ? rec.code.trim().toLowerCase() : "";
  const name = typeof rec.name === "string" ? rec.name.trim() : "";
  const msg = typeof rec.message === "string" ? rec.message : "";
  return code === "timeout" || name === "TimeoutError" || name === "AbortError" || MODEL_SWITCH_TIMEOUT_RE.test(msg);
}

function normalizeModelToken(raw: string | undefined): string {
  return (raw ?? "").trim().toLowerCase();
}

function modelLeaf(id: string): string {
  const slash = id.lastIndexOf("/");
  return slash >= 0 ? id.slice(slash + 1) : id;
}

function canonicalComparableModel(raw: string): string {
  return raw
    .trim()
    .replace(CONTEXT_BRACKET_RE, "")
    .replace(/:(?:off|none|auto|minimal|low|medium|high|xhigh|max|ultra|persistent)$/i, "")
    .replace(/-(?:off|none|auto)$/i, "")
    .replace(/(?<=\d)\.(?=\d)/g, "-")
    .toLowerCase();
}

function modelsMatchTarget(requestedModel: string, observedModel: string): boolean {
  const req = canonicalComparableModel(requestedModel);
  const obs = canonicalComparableModel(observedModel);
  if (!req || !obs) return false;
  if (req === obs) return true;
  if (!req.includes("/") || !obs.includes("/")) {
    return modelLeaf(req) === modelLeaf(obs);
  }
  return false;
}

function observedThinkingOf(observed: { currentModel?: string; currentThinking?: string }): string {
  const explicit = normalizeModelToken(observed.currentThinking);
  if (explicit) return explicit;
  const model = normalizeModelToken(observed.currentModel);
  const suffix = MODEL_EFFORT_SUFFIX_RE.exec(model);
  return suffix?.[2]?.toLowerCase() ?? "";
}

/** True when a read-only `agent.models` observation confirms the target model and/or thinking selection. */
export function doesObservedModelMatchTarget(
  requested: { modelId?: string; thinkingLevel?: string },
  observed: { currentModel?: string; currentThinking?: string } | null | undefined,
): boolean {
  if (!observed) return false;
  const wantModel = normalizeModelToken(requested.modelId);
  const wantThinking = normalizeModelToken(requested.thinkingLevel);
  if (!wantModel && !wantThinking) return false;
  const obsModel = normalizeModelToken(observed.currentModel);
  const foldedModelMatch = Boolean(wantModel && wantThinking && modelsMatchTarget(`${wantModel}-${wantThinking}`, obsModel));
  if (wantModel && !foldedModelMatch && !modelsMatchTarget(wantModel, obsModel)) {
    return false;
  }
  if (wantThinking && observedThinkingOf(observed) !== wantThinking) {
    return false;
  }
  return true;
}

export type ModelSwitchTimeoutReconcileResult<T extends { currentModel?: string; currentThinking?: string }> =
  | { outcome: "confirmed"; observed: T }
  | { outcome: "pending"; notice: string; observed?: T };

/**
 * Runs a read-only `agent.models` check after an `agent.setModel` RPC timeout.
 * If the live agent already reflects the target model/thinking, classifies as confirmed success;
 * otherwise returns a calm pending-reconciliation notice instead of a red failure error.
 */
export async function reconcileModelSwitchAfterTimeout<
  T extends { currentModel?: string; currentThinking?: string },
>(opts: {
  requested: { modelId?: string; thinkingLevel?: string };
  fetchModels: () => Promise<T | null | undefined>;
}): Promise<ModelSwitchTimeoutReconcileResult<T>> {
  try {
    const observed = await opts.fetchModels();
    if (observed && doesObservedModelMatchTarget(opts.requested, observed)) {
      return { outcome: "confirmed", observed };
    }
    return {
      outcome: "pending",
      notice: MODEL_SWITCH_TIMEOUT_PENDING_NOTICE,
      ...(observed ? { observed } : {}),
    };
  } catch {
    return {
      outcome: "pending",
      notice: MODEL_SWITCH_TIMEOUT_PENDING_NOTICE,
    };
  }
}

/** True when a cold-start `session.events` failure is transient and eligible for bounded jittered auto-retry. */
export function isTransientColdStartEventsError(err: unknown): boolean {
  if (!err) return false;
  const msg = typeof err === "string" ? err : typeof err === "object" && err && "message" in err ? String((err as { message?: unknown }).message ?? "") : "";
  const code = typeof err === "object" && err && "code" in err ? String((err as { code?: unknown }).code ?? "").toLowerCase() : "";
  if (code === "uniflo_cooldown" || code === "cooldown" || COOLDOWN_EVENTS_ERROR_RE.test(msg)) return false;
  if (code === "timeout") return true;
  return TRANSIENT_EVENTS_ERROR_RE.test(msg);
}

/** Computes a bounded jittered delay (ms) for cold-start `session.events` auto-retry attempt `attemptIndex` (0-based). */
export function computeColdStartEventsRetryDelayMs(
  attemptIndex: number,
  random: () => number = Math.random,
): number | null {
  if (attemptIndex < 0 || attemptIndex >= COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS.length) return null;
  const base = COLD_START_EVENTS_AUTO_RETRY_DELAYS_MS[attemptIndex]!;
  const frac = Math.min(1, Math.max(0, random()));
  return base + Math.floor(frac * COLD_START_EVENTS_AUTO_RETRY_JITTER_MS);
}

/**
 * Schedules an immediate model metadata refresh plus bounded delayed follow-ups
 * after `agent.setModel` returns an unconfirmed (`"submitted"`) receipt.
 * Generic over the timer handle so browser (`number`), React Native, and Node
 * timer implementations all satisfy strict TypeScript checking.
 */
export function createPostSwitchModelRefresher<T = ReturnType<typeof setTimeout>>(
  timers?: PostSwitchModelRefreshTimers<T>,
): PostSwitchModelRefresher {
  const scheduleTimer =
    timers?.setTimeout ??
    ((fn: () => void, ms: number) => globalThis.setTimeout(fn, ms) as unknown as T);
  const cancelTimer =
    timers?.clearTimeout ??
    ((timer: T) => globalThis.clearTimeout(timer as unknown as ReturnType<typeof setTimeout>));
  const pending = new Set<T>();

  const clear = (): void => {
    for (const timer of pending) cancelTimer(timer);
    pending.clear();
  };

  const schedule = (
    refresh: () => void,
    isCurrent: () => boolean,
    delaysMs: readonly number[] = POST_SWITCH_MODEL_REFRESH_DELAYS_MS,
  ): void => {
    clear();
    if (!isCurrent()) return;
    refresh();
    if (!isCurrent()) return;
    for (const delayMs of delaysMs) {
      let fired = false;
      let timerRef: { value: T } | null = null;
      const timer = scheduleTimer(() => {
        fired = true;
        if (timerRef) pending.delete(timerRef.value);
        if (!isCurrent()) return;
        refresh();
      }, delayMs);
      timerRef = { value: timer };
      if (!fired) pending.add(timer);
    }
  };

  return {
    schedule,
    clear,
    pendingCount: () => pending.size,
  };
}
