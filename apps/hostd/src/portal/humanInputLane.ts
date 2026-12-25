import type { PortalInputAction } from "@herdr-pocket/protocol";

/** Strict per-CDP-command timeout (ms) for human pointer/key/text input so a hung renderer never wedges input. */
export const HUMAN_INPUT_CDP_TIMEOUT_MS = 2_500;
/** Maximum queued discrete human inputs awaiting execution before stale/oldest non-release eviction. */
export const HUMAN_INPUT_QUEUE_MAX_PENDING = 8;
/** Maximum queue age (ms) after which stale non-release inputs are dropped instead of replayed late. */
export const HUMAN_INPUT_STALE_DROP_AGE_MS = 4_000;
/** Bounded timeout (ms) for flushing a deferred viewport before human click so slow resize never blocks clicks 5s+. */
export const HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS = 1_200;
/** Extra outer grace (ms) so CdpSession's inner CDP timeout settles & releases activeCapture cleanly first. */
export const HUMAN_VIEWPORT_FLUSH_GRACE_MS = 50;

export type HumanInputActionKind = "pointer_down" | "pointer_up" | "pointer_click" | "pointer_move" | "key" | "text" | "other";
export type HumanInputButton = "left" | "right" | "middle";

export interface HumanInputBudget { timeoutMs: number; signal: AbortSignal; remainingMs: () => number; }
export interface HumanInputDispatchTelemetry { ok: boolean; timedOut: boolean; recovered: boolean; ms: number; viewportSynced: boolean; dropped?: boolean; kind: HumanInputActionKind; }
export interface HumanInputLaneStats { totalDispatched: number; totalTimedOut: number; totalRecovered: number; totalDroppedStale: number; totalDroppedOverflow: number; pendingCount: number; heldButtons: ReadonlyArray<HumanInputButton>; lastTelemetry: HumanInputDispatchTelemetry | null; }
export interface HumanInputLaneOptions { commandTimeoutMs?: number; maxPending?: number; staleDropAgeMs?: number; now?: () => number; onPreemptPendingMove?: () => void; onTelemetry?: (event: HumanInputDispatchTelemetry) => void; }
export interface HumanInputEnqueueMeta { kind: HumanInputActionKind; button?: HumanInputButton; label?: string; timeoutMs?: number; }

export class HumanInputTimeoutError extends Error {
  readonly code = "HUMAN_INPUT_TIMEOUT";
  readonly timedOut = true;
  readonly telemetry?: HumanInputDispatchTelemetry;
  constructor(message: string, telemetry?: HumanInputDispatchTelemetry) {
    super(message);
    this.name = "HumanInputTimeoutError";
    this.telemetry = telemetry;
  }
}

export function isHumanInputTimeoutError(err: unknown): boolean {
  if (err instanceof HumanInputTimeoutError) return true;
  if (err && typeof err === "object") {
    const rec = err as { code?: unknown; timedOut?: unknown; message?: unknown };
    if (rec.code === "HUMAN_INPUT_TIMEOUT" || rec.timedOut === true) return true;
    if (typeof rec.message === "string" && /超时|timeout/i.test(rec.message)) return true;
  }
  return err instanceof Error && /超时|timeout/i.test(err.message);
}

/** Races a single CDP input command (or multi-step input) against a shared bounded budget + AbortSignal. */
export function withBoundedCommandTimeout<T>(
  task: (budget: HumanInputBudget) => Promise<T>,
  timeoutMs = HUMAN_INPUT_CDP_TIMEOUT_MS,
  label = "Input",
  externalController?: AbortController,
): Promise<T> {
  const safeMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : HUMAN_INPUT_CDP_TIMEOUT_MS;
  const controller = externalController ?? new AbortController();
  const deadline = Date.now() + safeMs;
  const budget: HumanInputBudget = {
    timeoutMs: safeMs,
    signal: controller.signal,
    remainingMs: () => Math.max(0, deadline - Date.now()),
  };
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      const err = new HumanInputTimeoutError(`CDP ${label} 响应超时 (${safeMs}ms)`);
      controller.abort(err);
      reject(err);
    }, safeMs);
    timer.unref?.();
    Promise.resolve()
      .then(() => task(budget))
      .then(
        (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
        (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } },
      );
  });
}

/** Bounds a viewport flush await so a slow renderer resize never blocks a human click for 5s+. */
export async function withBoundedViewportFlush(
  task: () => Promise<unknown>,
  timeoutMs = HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS,
): Promise<{ completed: boolean; timedOut: boolean }> {
  const safeMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.round(timeoutMs) : HUMAN_VIEWPORT_FLUSH_TIMEOUT_MS;
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      Promise.resolve().then(task).then(
        () => ({ completed: true, timedOut: false }),
        () => ({ completed: false, timedOut: false }),
      ),
      new Promise<{ completed: boolean; timedOut: boolean }>((resolve) => {
        timer = setTimeout(() => resolve({ completed: false, timedOut: true }), safeMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Classifies a `PortalInputAction` for lane priority, preemption, and paired `down`/`up` tracking. */
export function classifyPortalInputAction(input: PortalInputAction): { kind: HumanInputActionKind; button?: HumanInputButton; isDiscrete: boolean } {
  if (input.type === "pointer") {
    const button: HumanInputButton = input.button ?? "left";
    if (input.action === "move" || input.action === "drag") return { kind: "pointer_move", button, isDiscrete: false };
    if (input.action === "down") return { kind: "pointer_down", button, isDiscrete: true };
    if (input.action === "up") return { kind: "pointer_up", button, isDiscrete: true };
    return { kind: "pointer_click", button, isDiscrete: true };
  }
  if (input.type === "key") return { kind: "key", isDiscrete: true };
  if (input.type === "text") return { kind: "text", isDiscrete: true };
  return { kind: "other", isDiscrete: false };
}

/** Resolves exact CSS viewport geometry for `(nx, ny)` human input without resize-in-flight distortion. */
export function resolveHumanInputViewport(opts: {
  hasExplicitViewport: boolean;
  viewportW: number;
  viewportH: number;
  viewportResizeInFlight?: boolean;
  committedViewport?: { width: number; height: number } | null;
  latestFrame?: { width?: number; height?: number; logicalWidth?: number; logicalHeight?: number } | null;
  fallbackW: number;
  fallbackH: number;
}): { width: number; height: number } {
  const frameW = opts.latestFrame?.logicalWidth ?? opts.latestFrame?.width;
  const frameH = opts.latestFrame?.logicalHeight ?? opts.latestFrame?.height;
  const ok = (w?: number, h?: number): w is number =>
    typeof w === "number" && Number.isFinite(w) && w > 0 && typeof h === "number" && Number.isFinite(h) && h > 0;
  if (opts.viewportResizeInFlight) {
    if (ok(frameW, frameH)) return { width: frameW, height: frameH! };
    if (opts.committedViewport && ok(opts.committedViewport.width, opts.committedViewport.height)) {
      return { width: opts.committedViewport.width, height: opts.committedViewport.height };
    }
  }
  if (opts.hasExplicitViewport && ok(opts.viewportW, opts.viewportH)) return { width: opts.viewportW, height: opts.viewportH };
  if (ok(frameW, frameH)) return { width: frameW, height: frameH! };
  if (ok(opts.viewportW, opts.viewportH)) return { width: opts.viewportW, height: opts.viewportH };
  return { width: opts.fallbackW, height: opts.fallbackH };
}

/** Returns true when a deferred `pendingViewport` differs from the active session's current viewport. */
export function needsViewportFlush(
  pending: { width: number; height: number; dpr?: number } | null | undefined,
  current: { viewportW?: number; viewportH?: number; viewportDpr?: number } | null | undefined,
): boolean {
  if (!pending || !Number.isFinite(pending.width) || !Number.isFinite(pending.height) || pending.width <= 0 || pending.height <= 0) return false;
  if (!current || !Number.isFinite(current.viewportW) || !Number.isFinite(current.viewportH)) return true;
  if (Math.round(pending.width) !== Math.round(current.viewportW!) || Math.round(pending.height) !== Math.round(current.viewportH!)) return true;
  return Boolean(typeof pending.dpr === "number" && Number.isFinite(pending.dpr) && typeof current.viewportDpr === "number" && Math.abs(pending.dpr - current.viewportDpr) >= 0.01);
}

interface QueuedHumanInput {
  kind: HumanInputActionKind;
  button?: HumanInputButton;
  label: string;
  timeoutMs: number;
  enqueuedAt: number;
  task: (budget: HumanInputBudget) => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

/** Bounded, non-wedging high-priority human input lane with AbortSignal cancellation and recovery telemetry. */
export class HumanInputLane {
  private readonly commandTimeoutMs: number;
  private readonly maxPending: number;
  private readonly staleDropAgeMs: number;
  private readonly now: () => number;
  private readonly onPreemptPendingMove?: () => void;
  private readonly onTelemetry?: (event: HumanInputDispatchTelemetry) => void;
  private readonly queue: QueuedHumanInput[] = [];
  private readonly heldButtons = new Set<HumanInputButton>();
  private activeController: AbortController | null = null;
  private running = false;
  private closed = false;
  private previousTimedOut = false;
  private pendingViewportSynced = false;
  private totalDispatched = 0;
  private totalTimedOut = 0;
  private totalRecovered = 0;
  private totalDroppedStale = 0;
  private totalDroppedOverflow = 0;
  private lastTelemetry: HumanInputDispatchTelemetry | null = null;

  constructor(opts: HumanInputLaneOptions = {}) {
    this.commandTimeoutMs = typeof opts.commandTimeoutMs === "number" && Number.isFinite(opts.commandTimeoutMs) && opts.commandTimeoutMs > 0 ? Math.round(opts.commandTimeoutMs) : HUMAN_INPUT_CDP_TIMEOUT_MS;
    this.maxPending = typeof opts.maxPending === "number" && Number.isFinite(opts.maxPending) && opts.maxPending >= 1 ? Math.floor(opts.maxPending) : HUMAN_INPUT_QUEUE_MAX_PENDING;
    this.staleDropAgeMs = typeof opts.staleDropAgeMs === "number" && Number.isFinite(opts.staleDropAgeMs) && opts.staleDropAgeMs > 0 ? Math.round(opts.staleDropAgeMs) : HUMAN_INPUT_STALE_DROP_AGE_MS;
    this.now = opts.now ?? (() => Date.now());
    this.onPreemptPendingMove = opts.onPreemptPendingMove;
    this.onTelemetry = opts.onTelemetry;
  }

  markViewportSynced(): void { this.pendingViewportSynced = true; }

  private emitTelemetry(event: HumanInputDispatchTelemetry): void {
    this.lastTelemetry = event;
    try { this.onTelemetry?.(event); } catch { /* isolate listener errors */ }
  }

  private dropEntry(entry: QueuedHumanInput, reason: "stale" | "overflow" | "preempted", nowMs: number): void {
    if (reason === "stale") this.totalDroppedStale += 1;
    else if (reason === "overflow") this.totalDroppedOverflow += 1;
    this.emitTelemetry({ ok: false, timedOut: false, recovered: false, ms: Math.max(0, nowMs - entry.enqueuedAt), viewportSynced: false, dropped: true, kind: entry.kind });
    entry.resolve(undefined);
  }

  private preemptQueuedMoves(nowMs: number): void {
    this.onPreemptPendingMove?.();
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      if (this.queue[i]!.kind === "pointer_move") { const [r] = this.queue.splice(i, 1); if (r) this.dropEntry(r, "preempted", nowMs); }
    }
  }

  private pruneStaleEntries(nowMs: number): void {
    for (let i = this.queue.length - 1; i >= 0; i -= 1) {
      const item = this.queue[i]!;
      // NEVER drop paired `pointer_up` so held mouse buttons always release safely.
      if (item.kind === "pointer_up") continue;
      if (nowMs - item.enqueuedAt > this.staleDropAgeMs) { const [r] = this.queue.splice(i, 1); if (r) this.dropEntry(r, "stale", nowMs); }
    }
  }

  enqueue<T>(meta: HumanInputEnqueueMeta, task: (budget: HumanInputBudget) => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new Error("浏览器已关闭"));
    const nowMs = this.now();
    if (meta.kind !== "pointer_move") this.preemptQueuedMoves(nowMs);
    this.pruneStaleEntries(nowMs);
    if (meta.kind !== "pointer_up") {
      while (this.queue.length >= this.maxPending) {
        const idx = this.queue.findIndex((item) => item.kind !== "pointer_up");
        if (idx < 0) break;
        const [evicted] = this.queue.splice(idx, 1);
        if (evicted) this.dropEntry(evicted, "overflow", nowMs);
      }
    }
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        kind: meta.kind, button: meta.button, label: meta.label ?? meta.kind,
        timeoutMs: meta.timeoutMs ?? this.commandTimeoutMs, enqueuedAt: nowMs,
        task: task as (budget: HumanInputBudget) => Promise<unknown>,
        resolve: resolve as (value: unknown) => void, reject,
      });
      if (!this.running) void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (!this.closed && this.queue.length > 0) {
        const item = this.queue.shift()!;
        const startMs = this.now();
        if (item.kind !== "pointer_up" && startMs - item.enqueuedAt > this.staleDropAgeMs) { this.dropEntry(item, "stale", startMs); continue; }
        if (item.kind !== "pointer_move") this.onPreemptPendingMove?.();
        const viewportSynced = this.pendingViewportSynced;
        this.pendingViewportSynced = false;
        if (item.kind === "pointer_down" && item.button) this.heldButtons.add(item.button);
        const controller = new AbortController();
        this.activeController = controller;
        try {
          const result = await withBoundedCommandTimeout(item.task, item.timeoutMs, item.label, controller);
          const recovered = this.previousTimedOut;
          this.previousTimedOut = false;
          this.totalDispatched += 1;
          if (recovered) this.totalRecovered += 1;
          this.emitTelemetry({ ok: true, timedOut: false, recovered, ms: Math.max(0, this.now() - startMs), viewportSynced, kind: item.kind });
          item.resolve(result);
        } catch (err) {
          const timedOut = isHumanInputTimeoutError(err);
          const telemetry: HumanInputDispatchTelemetry = { ok: false, timedOut, recovered: false, ms: Math.max(0, this.now() - startMs), viewportSynced, kind: item.kind };
          if (timedOut) { this.previousTimedOut = true; this.totalTimedOut += 1; }
          this.emitTelemetry(telemetry);
          item.reject(timedOut ? new HumanInputTimeoutError(err instanceof Error ? err.message : String(err), telemetry) : err instanceof Error ? err : new Error(String(err)));
        } finally {
          if (this.activeController === controller) this.activeController = null;
          if (item.kind === "pointer_up" && item.button) this.heldButtons.delete(item.button);
        }
      }
    } finally {
      this.running = false;
      if (!this.closed && this.queue.length > 0) void this.pump();
    }
  }

  getLastTelemetry(): HumanInputDispatchTelemetry | null { return this.lastTelemetry; }
  getStats(): HumanInputLaneStats {
    return {
      totalDispatched: this.totalDispatched, totalTimedOut: this.totalTimedOut, totalRecovered: this.totalRecovered,
      totalDroppedStale: this.totalDroppedStale, totalDroppedOverflow: this.totalDroppedOverflow,
      pendingCount: this.queue.length, heldButtons: [...this.heldButtons], lastTelemetry: this.lastTelemetry,
    };
  }

  close(reason?: Error): void {
    if (this.closed) return;
    this.closed = true;
    const err = reason ?? new Error("浏览器已关闭");
    this.activeController?.abort(err);
    this.activeController = null;
    while (this.queue.length > 0) this.queue.shift()!.reject(err);
    this.heldButtons.clear();
  }
}
