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
export type StreamingDeadlinePhase = "first_token" | "mid_stream";

export interface StreamingDeadlineDiagnostic {
  readonly phase: StreamingDeadlinePhase;
  readonly elapsedMs: number;
  readonly firstTokenTimeoutMs: number;
  readonly idleTimeoutMs: number;
}

/**
 * Typed deadline error thrown by `runAcpPromptWithHeartbeat` preserving the heartbeat count
 * and phase diagnostics so callers can distinguish zero-beat stalls (`first_token_timeout` ->
 * safe emergency handoff / fallback) from mid-stream stalls after remote activity has begun.
 */
export class AcpStreamDeadlineError extends Error {
  readonly reason: StreamingDeadlineReason;
  readonly beats: number;
  readonly phase: StreamingDeadlinePhase;
  readonly elapsedMs: number;
  readonly firstTokenTimeoutMs: number;
  readonly idleTimeoutMs: number;

  constructor(
    reason: StreamingDeadlineReason,
    beats: number,
    diag?: Partial<StreamingDeadlineDiagnostic>,
  ) {
    super(beats === 0 ? "first_token_timeout" : `acp_stream_${reason}`);
    this.name = "AcpStreamDeadlineError";
    this.reason = reason;
    this.beats = beats;
    this.phase = diag?.phase ?? (beats === 0 ? "first_token" : "mid_stream");
    this.elapsedMs = Math.max(0, Math.round(diag?.elapsedMs ?? 0));
    this.firstTokenTimeoutMs = Math.max(0, Math.round(diag?.firstTokenTimeoutMs ?? 0));
    this.idleTimeoutMs = Math.max(0, Math.round(diag?.idleTimeoutMs ?? 0));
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
  /** Idle budget without any stream activity after the first heartbeat. `<= 0` disables timers. */
  idleTimeoutMs: number;
  /** Optional initial 0-heartbeat wait budget before the first token/tool arrives (defaults to `idleTimeoutMs`). */
  firstTokenTimeoutMs?: number;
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
  elapsedMs: () => number;
  expiredReason: () => StreamingDeadlineReason | null;
}

/**
 * Default hard ceiling multiplier when callers do not pass an explicit `hardCeilingMs`.
 * Keeps active thinking turns alive well past single-turn idle budgets while bounding runaway sessions.
 */
export const ACP_STREAM_HEARTBEAT_DEFAULT_CEILING_MS = 300_000;
export const ACP_STREAM_HEARTBEAT_CEILING_MULTIPLIER = 4;
/** Cold-start 0-heartbeat headroom cap so workspace/context loading does not trip premature idle_timeout. */
export const ACP_COLD_START_FIRST_TOKEN_FLOOR_MS = 90_000;
export const ACP_COLD_START_FIRST_TOKEN_MULTIPLIER = 1.5;

export function resolveAcpStreamHardCeilingMs(idleTimeoutMs: number, explicitHardCeilingMs?: number): number {
  if (typeof explicitHardCeilingMs === "number" && Number.isFinite(explicitHardCeilingMs) && explicitHardCeilingMs > 0) {
    return Math.max(idleTimeoutMs, Math.round(explicitHardCeilingMs));
  }
  if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return 0;
  return Math.max(idleTimeoutMs * ACP_STREAM_HEARTBEAT_CEILING_MULTIPLIER, ACP_STREAM_HEARTBEAT_DEFAULT_CEILING_MS);
}

/**
 * Computes the 0-heartbeat first-token wait budget.
 * On production-scale cold starts (`idleTimeoutMs >= 10_000`), grants bounded startup headroom so
 * harness bootstrap and context hydration do not trigger false 0-beat `idle_timeout` disconnects,
 * while preserving exact budgets for lightweight turns and fast deterministic tests.
 */
export function resolveAcpFirstTokenTimeoutMs(opts: {
  idleTimeoutMs: number;
  hardCeilingMs?: number;
  coldStart?: boolean;
  lightweight?: boolean;
  explicitFirstTokenTimeoutMs?: number;
}): number {
  const idle = Number.isFinite(opts.idleTimeoutMs) && opts.idleTimeoutMs > 0 ? Math.floor(opts.idleTimeoutMs) : 0;
  if (idle <= 0) return 0;
  const ceiling = resolveAcpStreamHardCeilingMs(idle, opts.hardCeilingMs);
  if (
    typeof opts.explicitFirstTokenTimeoutMs === "number" &&
    Number.isFinite(opts.explicitFirstTokenTimeoutMs) &&
    opts.explicitFirstTokenTimeoutMs > 0
  ) {
    return Math.min(Math.floor(opts.explicitFirstTokenTimeoutMs), ceiling);
  }
  if (opts.coldStart && !opts.lightweight && idle >= 10_000) {
    const boosted = Math.max(idle, Math.min(Math.round(idle * ACP_COLD_START_FIRST_TOKEN_MULTIPLIER), Math.max(idle, ACP_COLD_START_FIRST_TOKEN_FLOOR_MS)));
    return Math.min(boosted, ceiling);
  }
  return Math.min(idle, ceiling);
}

export function createStreamingHeartbeatDeadline(
  opts: StreamingHeartbeatDeadlineOptions,
): StreamingHeartbeatDeadline {
  const clock = opts.now ?? Date.now;
  const idleMs = Number.isFinite(opts.idleTimeoutMs) ? Math.floor(opts.idleTimeoutMs) : 0;
  const firstTokenMs =
    typeof opts.firstTokenTimeoutMs === "number" && Number.isFinite(opts.firstTokenTimeoutMs) && opts.firstTokenTimeoutMs > 0
      ? Math.floor(opts.firstTokenTimeoutMs)
      : idleMs;
  const ceilingMs = Number.isFinite(opts.hardCeilingMs)
    ? Math.max(idleMs, firstTokenMs, Math.floor(opts.hardCeilingMs))
    : Math.max(idleMs, firstTokenMs);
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

  const armIdle = (budgetMs: number) => {
    if (settled || budgetMs <= 0) return;
    if (idleTimer !== null) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
    const remainingCeiling = ceilingMs - (clock() - startedAt);
    if (remainingCeiling <= 0) {
      fire("hard_ceiling");
      return;
    }
    const nextIdle = Math.min(budgetMs, remainingCeiling);
    idleTimer = setTimeout(() => {
      const rem = ceilingMs - (clock() - startedAt);
      fire(rem <= 0 ? "hard_ceiling" : "idle_timeout");
    }, nextIdle);
    idleTimer.unref?.();
  };

  if (idleMs > 0 || firstTokenMs > 0) {
    armIdle(firstTokenMs > 0 ? firstTokenMs : idleMs);
    ceilingTimer = setTimeout(() => fire("hard_ceiling"), ceilingMs);
    ceilingTimer.unref?.();
  }

  return {
    beat() {
      if (settled) return;
      beats += 1;
      lastBeat = clock();
      armIdle(idleMs);
    },
    clear() {
      if (settled) return;
      settled = true;
      clearTimers();
    },
    hasReceivedHeartbeat: () => beats > 0,
    beatCount: () => beats,
    lastBeatAt: () => lastBeat,
    elapsedMs: () => Math.max(0, clock() - startedAt),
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
  firstTokenTimeoutMs?: number;
  hardCeilingMs?: number;
  signal?: AbortSignal;
  callAcpPrompt: (deviceId: string, params: RpcParams<"acp.prompt">, rpcTimeoutMs: number) => Promise<RpcResult<"acp.prompt">>;
  callAcpCancel?: (deviceId: string, params: RpcParams<"acp.cancel">, rpcTimeoutMs?: number) => Promise<unknown>;
  registerStream?: (streamId: string, deviceId: string, onEvent: (event: AcpPromptStreamEvent) => void) => () => void;
  onStreamEvent: (event: AcpPromptStreamEvent) => void;
  onDeadlineExpired?: (reason: StreamingDeadlineReason, beatCount: number, diag: StreamingDeadlineDiagnostic) => void;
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
  const firstTokenMs =
    idleMs > 0
      ? resolveAcpFirstTokenTimeoutMs({
          idleTimeoutMs: idleMs,
          hardCeilingMs: ceilingMs,
          explicitFirstTokenTimeoutMs: input.firstTokenTimeoutMs,
        })
      : 0;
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
          firstTokenTimeoutMs: firstTokenMs,
          hardCeilingMs: ceilingMs,
          onTimeout: (reason) => {
            finish(() => {
              unregister();
              sendCancelOnce();
              const beats = deadline?.beatCount() ?? 0;
              const diag: StreamingDeadlineDiagnostic = {
                phase: beats === 0 ? "first_token" : "mid_stream",
                elapsedMs: deadline?.elapsedMs() ?? 0,
                firstTokenTimeoutMs: firstTokenMs,
                idleTimeoutMs: idleMs,
              };
              input.onDeadlineExpired?.(reason, beats, diag);
              promptPromise.catch(() => {});
              reject(new AcpStreamDeadlineError(reason, beats, diag));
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

export function formatAcpFailureMessage(res: RpcResult<"acp.prompt">, harness: string): string {
  const reason = res.reason ?? res.error;
  if (reason === "permission_required") {
    const toolLabel = res.permission?.title?.trim() || res.permission?.kind?.trim() || "敏感操作";
    return `本地智能体 ${harness} 需要确认权限（${toolLabel}），已暂停本轮执行（permission_required）`;
  }
  if (reason === "auth_required") {
    return `本地智能体 ${harness} 尚未登录，请先在终端完成登录后重试（auth_required）`;
  }
  if (reason === "resume_failed") {
    return "本地会话未能恢复，尚未发送这条消息。请检查本地智能体状态后重试（resume_failed）";
  }
  if (reason === "harness_unavailable") {
    return `当前电脑未检测到可用的 ${harness} 程序（harness_unavailable）`;
  }
  if (reason === "first_token_timeout") {
    return `本地智能体 ${harness} 未能及时响应，执行状态尚未确认（first_token_timeout）`;
  }
  if (reason === "cancelled") {
    return "cancelled";
  }
  return res.error || "本地智能体执行未返回内容";
}

export function formatAcpFallbackBusyLabel(reason?: string): string {
  const clean = (reason ?? "").toLowerCase();
  if (/first_token_timeout|timed?[-_ ]?out|\btimeout\b|超时/.test(clean)) {
    return "本地智能体响应较慢，正在切换备用模型…";
  }
  if (/rate[ _-]?limit|quota|\b429\b/.test(clean)) {
    return "本地智能体额度受限，正在切换备用模型…";
  }
  if (clean === "host_offline") {
    return "本地电脑离线，正在切换备用模型…";
  }
  return "本地智能体暂不可用，正在切换备用模型…";
}

export function formatAcpFallbackNoticeReason(harness: string, reason?: string): string {
  const clean = (reason ?? "").toLowerCase();
  if (/first_token_timeout|timed?[-_ ]?out|\btimeout\b|超时/.test(clean)) {
    return `本地智能体 ${harness} 响应超时`;
  }
  if (/rate[ _-]?limit|quota|\b429\b/.test(clean)) {
    return `本地智能体 ${harness} 限流或额度不足`;
  }
  if (clean === "model_unavailable") {
    return `本地智能体 ${harness} 所选模型不可用`;
  }
  if (clean === "tool_loop") {
    return `本地智能体 ${harness} 触发循环保护`;
  }
  if (clean === "empty_reply") {
    return `本地智能体 ${harness} 返回了空回复`;
  }
  return `本地智能体 ${harness} 不可用`;
}
