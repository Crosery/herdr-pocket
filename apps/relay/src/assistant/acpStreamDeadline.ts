/**
 * Streaming-heartbeat deadline renewal & status-note filtering for ACP LLM bridge turns.
 *
 * Prevents Relay from killing long-running active thinking/tool turns (e.g. 138s streaming
 * reasoning turns) at a fixed 50s timeout by resetting the idle timer whenever real stream
 * deltas (`delta` / `reasoning` / `tool`) arrive, while enforcing a bounded hard ceiling.
 */

import type { AcpFallbackCandidate, AcpPromptStreamEvent, RpcParams, RpcResult } from "@herdr-pocket/protocol";
import { ACP_CANCEL_RPC_TIMEOUT_MS } from "@herdr-pocket/protocol";

export type StreamingDeadlineReason = "idle_timeout" | "hard_ceiling";

/**
 * Typed deadline error thrown by `runAcpPromptWithHeartbeat` preserving the heartbeat count
 * so callers can distinguish zero-beat stalls (`first_token_timeout` -> safe emergency handoff /
 * fallback) from mid-stream stalls after remote activity has already begun.
 */
export class AcpStreamDeadlineError extends Error {
  readonly reason: StreamingDeadlineReason;
  readonly beats: number;

  constructor(reason: StreamingDeadlineReason, beats: number) {
    super(beats === 0 ? "first_token_timeout" : `acp_stream_${reason}`);
    this.name = "AcpStreamDeadlineError";
    this.reason = reason;
    this.beats = beats;
  }
}

/** Picks the next untried ACP fallback candidate and returns remaining candidates. */
export function selectNextAcpFallbackCandidate(
  fallbacks: readonly AcpFallbackCandidate[],
  triedHarnesses: ReadonlySet<string>,
): { next: AcpFallbackCandidate; remaining: AcpFallbackCandidate[] } | null {
  const next = fallbacks.find((f) => Boolean(f.harness?.trim()) && !triedHarnesses.has(f.harness!.trim().toLowerCase()));
  if (!next?.harness?.trim()) return null;
  const nextLower = next.harness.trim().toLowerCase();
  const remaining = fallbacks.filter((f) => {
    const h = f.harness?.trim().toLowerCase();
    return Boolean(h) && !triedHarnesses.has(h!) && h !== nextLower;
  });
  return { next, remaining };
}

export interface StreamingHeartbeatDeadlineOptions {
  /** Idle budget without any stream activity before expiring. `<= 0` disables timers. */
  idleTimeoutMs: number;
  /** Maximum total wall-clock budget regardless of heartbeats. */
  hardCeilingMs: number;
  /** Called once if either the idle budget or hard ceiling is exceeded. */
  onTimeout: (reason: StreamingDeadlineReason) => void;
  /** Optional clock for deterministic tests. */
  now?: () => number;
}

export interface StreamingHeartbeatDeadline {
  /** Extends the idle deadline upon receiving a live stream delta/reasoning/tool heartbeat. */
  beat: () => void;
  /** Cancels both idle and hard-ceiling timers. */
  clear: () => void;
  hasReceivedHeartbeat: () => boolean;
  beatCount: () => number;
  lastBeatAt: () => number;
  expiredReason: () => StreamingDeadlineReason | null;
}

/**
 * Default hard ceiling multiplier when callers do not pass an explicit `hardCeilingMs`.
 * Keeps active thinking turns alive well past single-turn idle budgets while bounding runaway sessions.
 */
export const ACP_STREAM_HEARTBEAT_DEFAULT_CEILING_MS = 300_000;
export const ACP_STREAM_HEARTBEAT_CEILING_MULTIPLIER = 4;

export function resolveAcpStreamHardCeilingMs(idleTimeoutMs: number, explicitHardCeilingMs?: number): number {
  if (typeof explicitHardCeilingMs === "number" && Number.isFinite(explicitHardCeilingMs) && explicitHardCeilingMs > 0) {
    return Math.max(idleTimeoutMs, Math.round(explicitHardCeilingMs));
  }
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return 0;
  return Math.max(idleTimeoutMs * ACP_STREAM_HEARTBEAT_CEILING_MULTIPLIER, ACP_STREAM_HEARTBEAT_DEFAULT_CEILING_MS);
}

export function createStreamingHeartbeatDeadline(
  opts: StreamingHeartbeatDeadlineOptions,
): StreamingHeartbeatDeadline {
  const clock = opts.now ?? Date.now;
  const idleMs = Number.isFinite(opts.idleTimeoutMs) ? Math.floor(opts.idleTimeoutMs) : 0;
  const ceilingMs = Number.isFinite(opts.hardCeilingMs) ? Math.max(idleMs, Math.floor(opts.hardCeilingMs)) : idleMs;
  const startedAt = clock();
  let beats = 0;
  let lastBeat = 0;
  let settled = false;
  let expired: StreamingDeadlineReason | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let ceilingTimer: ReturnType<typeof setTimeout> | null = null;

  const clearTimers = () => {
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    if (ceilingTimer !== null) {
      clearTimeout(ceilingTimer);
      ceilingTimer = null;
    }
  };

  const fire = (reason: StreamingDeadlineReason) => {
    if (settled) return;
    settled = true;
    expired = reason;
    clearTimers();
    opts.onTimeout(reason);
  };

  const armIdle = () => {
    if (settled || idleMs <= 0) return;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const remainingCeiling = ceilingMs - (clock() - startedAt);
    if (remainingCeiling <= 0) {
      fire("hard_ceiling");
      return;
    }
    const nextIdle = Math.min(idleMs, remainingCeiling);
    idleTimer = setTimeout(() => {
      const rem = ceilingMs - (clock() - startedAt);
      fire(rem <= 0 ? "hard_ceiling" : "idle_timeout");
    }, nextIdle);
    idleTimer.unref?.();
  };

  if (idleMs > 0) {
    armIdle();
    ceilingTimer = setTimeout(() => fire("hard_ceiling"), ceilingMs);
    ceilingTimer.unref?.();
  }

  return {
    beat() {
      if (settled) return;
      beats += 1;
      lastBeat = clock();
      armIdle();
    },
    clear() {
      if (settled) return;
      settled = true;
      clearTimers();
    },
    hasReceivedHeartbeat: () => beats > 0,
    beatCount: () => beats,
    lastBeatAt: () => lastBeat,
    expiredReason: () => expired,
  };
}

/**
 * Matches Relay/hostd status annotations (model failover notices, session rotation notices)
 * that are NOT executed tool actions and must never synthesize "已完成操作（自动切换至…）".
 */
const ACP_STATUS_NOTE_STEP_RE =
  /^(?:自动切换至|已切换至备用模型|旧会话历史较长|原会话无法恢复|已自动切换|切换至备用模型|fallback[:\s])/i;

export function isAcpStatusNoteStep(label: string): boolean {
  const clean = label.trim();
  return !clean || ACP_STATUS_NOTE_STEP_RE.test(clean);
}

/** Returns deduplicated executed tool step labels, excluding failover/status notes. */
export function filterRealAcpToolSteps(labels: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of labels) {
    const clean = raw.trim();
    if (!clean || isAcpStatusNoteStep(clean) || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export interface RunAcpPromptWithHeartbeatInput {
  hostDeviceId: string;
  sessionKey: string;
  streamId: string;
  params: RpcParams<"acp.prompt">;
  idleTimeoutMs: number;
  hardCeilingMs?: number;
  signal?: AbortSignal;
  callAcpPrompt: (deviceId: string, params: RpcParams<"acp.prompt">, rpcTimeoutMs: number) => Promise<RpcResult<"acp.prompt">>;
  callAcpCancel?: (deviceId: string, params: RpcParams<"acp.cancel">, rpcTimeoutMs?: number) => Promise<unknown>;
  registerStream?: (streamId: string, deviceId: string, onEvent: (event: AcpPromptStreamEvent) => void) => () => void;
  onStreamEvent: (event: AcpPromptStreamEvent) => void;
  onDeadlineExpired?: (reason: StreamingDeadlineReason, beatCount: number) => void;
}

/**
 * Executes `acp.prompt` with streaming-heartbeat idle-deadline renewal: every incoming
 * `delta` / `reasoning` / `tool` stream frame resets the idle timer up to `hardCeilingMs`,
 * while ensuring stream registration, abort listeners, and cancellation are always cleaned up.
 */
export async function runAcpPromptWithHeartbeat(
  input: RunAcpPromptWithHeartbeatInput,
): Promise<RpcResult<"acp.prompt">> {
  const hasStream = typeof input.registerStream === "function";
  const idleMs = Number.isFinite(input.idleTimeoutMs) && input.idleTimeoutMs > 0 ? Math.floor(input.idleTimeoutMs) : 0;
  const ceilingMs = idleMs > 0 ? resolveAcpStreamHardCeilingMs(idleMs, input.hardCeilingMs) : 0;
  const transportTimeoutMs = hasStream && ceilingMs > 0 ? ceilingMs : input.params.timeoutMs ?? idleMs;
  const rpcWaitMs = transportTimeoutMs > 0 ? transportTimeoutMs + 5_000 : 5_000;

  let streamUnregistered = false;
  let cancelSent = false;
  let deadline: StreamingHeartbeatDeadline | null = null;
  let rawUnregister: (() => void) | undefined;
  const clearDeadline = () => {
    if (deadline) deadline.clear();
  };

  const unregister = () => {
    if (streamUnregistered) return;
    streamUnregistered = true;
    rawUnregister?.();
  };
  const sendCancelOnce = () => {
    if (cancelSent) return;
    cancelSent = true;
    void Promise.resolve(
      input.callAcpCancel?.(input.hostDeviceId, { sessionKey: input.sessionKey }, ACP_CANCEL_RPC_TIMEOUT_MS),
    ).catch(() => {});
  };

  if (hasStream) {
    rawUnregister = input.registerStream!(input.streamId, input.hostDeviceId, (ev) => {
      if (input.signal?.aborted) return;
      deadline?.beat();
      input.onStreamEvent(ev);
    });
  }

  let onAbort: (() => void) | undefined;
  try {
    const promptParams: RpcParams<"acp.prompt"> = {
      ...input.params,
      ...(hasStream && ceilingMs > 0 ? { timeoutMs: ceilingMs } : {}),
    };
    const promptPromise = input.callAcpPrompt(input.hostDeviceId, promptParams, rpcWaitMs);

    return await new Promise<RpcResult<"acp.prompt">>((resolve, reject) => {
      let done = false;
      const finish = (fn: () => void) => {
        if (done) return;
        done = true;
        clearDeadline();
        fn();
      };

      if (idleMs > 0) {
        deadline = createStreamingHeartbeatDeadline({
          idleTimeoutMs: idleMs,
          hardCeilingMs: ceilingMs,
          onTimeout: (reason) => {
            finish(() => {
              unregister();
              sendCancelOnce();
              const beats = deadline?.beatCount() ?? 0;
              input.onDeadlineExpired?.(reason, beats);
              promptPromise.catch(() => {});
              reject(new AcpStreamDeadlineError(reason, beats));
            });
          },
        });
      }

      if (input.signal) {
        onAbort = () => {
          finish(() => {
            unregister();
            sendCancelOnce();
            promptPromise.catch(() => {});
            reject(new Error("cancelled"));
          });
        };
        if (input.signal.aborted) {
          onAbort();
          return;
        }
        input.signal.addEventListener("abort", onAbort, { once: true });
      }

      promptPromise.then(
        (res) => finish(() => resolve(res)),
        (err) => finish(() => reject(err)),
      );
    });
  } finally {
    clearDeadline();
    if (onAbort && input.signal) {
      input.signal.removeEventListener("abort", onAbort);
    }
    unregister();
  }
}
