import { randomUUID } from "node:crypto";
import { redactSensitiveText } from "../eventRetention.ts";

export type AssistantTelemetryModule =
  | "turn"
  | "router"
  | "model"
  | "acp"
  | "tool"
  | "goal"
  | "browser"
  | "calendar"
  | "scheduled_dispatch"
  | "sub_assistant"
  | "connector"
  | "memory"
  | "voice";

export type AssistantSpanStatus = "running" | "ok" | "error" | "aborted" | "skipped";

export interface AssistantSpanEvent {
  seq: number;
  ts: number;
  level: "debug" | "info" | "warn" | "error";
  name: string;
  attrs?: Record<string, unknown>;
}

export interface AssistantSpanRecord {
  traceId: string;
  spanId: string;
  parentSpanId: string | null;
  seq: number;
  depth: number;
  module: AssistantTelemetryModule;
  op: string;
  status: AssistantSpanStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  attrs?: Record<string, unknown>;
  error?: { code?: string; message: string };
  events: AssistantSpanEvent[];
  droppedEvents: number;
  orphanReparented?: boolean;
}

export interface AssistantTraceTreeNode {
  span: AssistantSpanRecord;
  children: AssistantTraceTreeNode[];
}

export interface AssistantTraceSummary {
  traceId: string;
  rootSpanId: string;
  module: AssistantTelemetryModule;
  op: string;
  status: AssistantSpanStatus;
  startedAt: number;
  endedAt?: number;
  durationMs?: number;
  spanCount: number;
  droppedSpans: number;
  errorCount: number;
  tree: AssistantTraceTreeNode;
}

export interface AssistantTelemetrySink {
  onSpanStart?: (span: AssistantSpanRecord) => void;
  onSpanEnd?: (span: AssistantSpanRecord) => void;
  onTraceComplete?: (summary: AssistantTraceSummary) => void;
}

export interface AssistantTelemetryLimits {
  maxActiveTraces?: number;
  maxCompletedTraces?: number;
  maxSpansPerTrace?: number;
  maxEventsPerSpan?: number;
  maxDepth?: number;
  maxAttrKeys?: number;
  maxAttrStringChars?: number;
  maxAttrNestingDepth?: number;
}

export interface AssistantTelemetryStats {
  activeTraces: number;
  completedTraces: number;
  totalTracesStarted: number;
  totalSpansStarted: number;
  totalSpansEnded: number;
  droppedTraces: number;
  droppedSpans: number;
  droppedEvents: number;
  orphanReparented: number;
  sinkErrors: number;
}

const DEFAULT_MAX_ACTIVE_TRACES = 200;
const DEFAULT_MAX_COMPLETED_TRACES = 120;
const DEFAULT_MAX_SPANS_PER_TRACE = 256;
const DEFAULT_MAX_EVENTS_PER_SPAN = 32;
const DEFAULT_MAX_DEPTH = 16;
const DEFAULT_MAX_ATTR_KEYS = 32;
const DEFAULT_MAX_ATTR_STRING_CHARS = 512;
const DEFAULT_MAX_ATTR_NESTING_DEPTH = 6;
const MAX_ARRAY_ITEMS = 24;

const SENSITIVE_KEY_RE =
  /(?:api[_-]?key|token|secret|password|passwd|authorization|cookie|credential|private[_-]?key|access[_-]?key|bearer|webhook[_-]?secret)/i;

const SECRET_VALUE_PATTERNS: ReadonlyArray<{ re: RegExp; rep: string }> = [
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, rep: "Bearer [REDACTED]" },
  { re: /\b(?:sk|pk|rk|ghp|gho|ghu|ghs|glpat|xox[baprs])-[A-Za-z0-9_-]{8,}/g, rep: "[REDACTED_KEY]" },
  { re: /([?&](?:token|key|api_key|apikey|secret|password|sig|signature)=)[^&\s]+/gi, rep: "$1[REDACTED]" },
];

export function redactTelemetryText(raw: string, maxChars = DEFAULT_MAX_ATTR_STRING_CHARS): string {
  let out = redactSensitiveText(raw);
  for (const { re, rep } of SECRET_VALUE_PATTERNS) {
    out = out.replace(re, rep);
  }
  if (out.length > maxChars) {
    return `${out.slice(0, Math.max(16, maxChars - 14))}…[${out.length} chars]`;
  }
  return out;
}

function sanitizeValue(
  value: unknown,
  opts: { maxKeys: number; maxStr: number; maxDepth: number },
  depth: number,
  seen: WeakSet<object>,
): unknown {
  if (value === null || value === undefined) return value;
  const t = typeof value;
  if (t === "boolean") return value;
  if (t === "number") return Number.isFinite(value) ? value : String(value);
  if (t === "bigint") return `${value.toString()}n`;
  if (t === "symbol") return String(value);
  if (t === "function") return "[Function]";
  if (t === "string") return redactTelemetryText(value as string, opts.maxStr);

  if (value instanceof Error) {
    const code = (value as { code?: unknown }).code;
    return {
      name: value.name || "Error",
      ...(typeof code === "string" || typeof code === "number" ? { code: String(code) } : {}),
      message: redactTelemetryText(value.message || String(value), opts.maxStr),
    };
  }

  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? value.toISOString() : "InvalidDate";
  }

  if (typeof value === "object") {
    const obj = value as object;
    if (seen.has(obj)) return "[Circular]";
    if (depth >= opts.maxDepth) return "[MaxDepth]";
    seen.add(obj);
    try {
      if (Array.isArray(value)) {
        const sliced = value.slice(0, MAX_ARRAY_ITEMS).map((item) => sanitizeValue(item, opts, depth + 1, seen));
        if (value.length > MAX_ARRAY_ITEMS) sliced.push(`[+${value.length - MAX_ARRAY_ITEMS} more]`);
        return sliced;
      }
      const out: Record<string, unknown> = {};
      let count = 0;
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (count >= opts.maxKeys) {
          out.__truncatedKeys = true;
          break;
        }
        if (SENSITIVE_KEY_RE.test(k)) {
          out[k] = "[REDACTED]";
        } else {
          out[k] = sanitizeValue(v, opts, depth + 1, seen);
        }
        count++;
      }
      return out;
    } finally {
      seen.delete(obj);
    }
  }

  return String(value);
}

export function sanitizeTelemetryAttrs(
  attrs: Record<string, unknown> | undefined,
  opts: { maxKeys?: number; maxStr?: number; maxDepth?: number } = {},
): Record<string, unknown> | undefined {
  if (!attrs || typeof attrs !== "object") return undefined;
  const normalized = sanitizeValue(
    attrs,
    {
      maxKeys: opts.maxKeys ?? DEFAULT_MAX_ATTR_KEYS,
      maxStr: opts.maxStr ?? DEFAULT_MAX_ATTR_STRING_CHARS,
      maxDepth: opts.maxDepth ?? DEFAULT_MAX_ATTR_NESTING_DEPTH,
    },
    0,
    new WeakSet<object>(),
  );
  return normalized && typeof normalized === "object" && !Array.isArray(normalized)
    ? (normalized as Record<string, unknown>)
    : undefined;
}

function normalizeError(err: unknown, maxStr: number): { code?: string; message: string } {
  if (err instanceof Error) {
    const code = (err as { code?: unknown }).code;
    return {
      ...(typeof code === "string" || typeof code === "number" ? { code: String(code) } : {}),
      message: redactTelemetryText(err.message || err.name || "unknown error", maxStr),
    };
  }
  if (err && typeof err === "object") {
    const rec = err as Record<string, unknown>;
    const code = rec.code;
    const msg = typeof rec.message === "string" ? rec.message : JSON.stringify(sanitizeTelemetryAttrs(rec) ?? {});
    return {
      ...(typeof code === "string" || typeof code === "number" ? { code: String(code) } : {}),
      message: redactTelemetryText(msg || "unknown error", maxStr),
    };
  }
  return { message: redactTelemetryText(String(err ?? "unknown error"), maxStr) };
}

function isAbortLike(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const rec = err as { name?: unknown; code?: unknown };
  return rec.name === "AbortError" || rec.code === "ABORT_ERR";
}

interface InternalTraceBucket {
  traceId: string;
  rootSpanId: string;
  seq: number;
  spans: Map<string, AssistantSpanRecord>;
  droppedSpans: number;
  openCount: number;
  startedAt: number;
}

export interface AssistantSpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId: string | null;
  readonly dropped: boolean;
  child(module: AssistantTelemetryModule, op: string, attrs?: Record<string, unknown>): AssistantSpanHandle;
  event(name: string, attrs?: Record<string, unknown>, level?: AssistantSpanEvent["level"]): void;
  setAttrs(attrs: Record<string, unknown>): void;
  end(status?: Exclude<AssistantSpanStatus, "running">, err?: unknown, attrs?: Record<string, unknown>): void;
}

/**
 * Bounded, cycle-proof, secret-redacting tree-structured telemetry & execution log recorder
 * for every modular assistant flow (turns, routing, models, ACP, tools, calendar triggers,
 * deterministic dispatches, sub-assistant reviews, connectors, memory ops, and voice calls).
 */
export class AssistantTelemetryTree {
  private readonly now: () => number;
  private readonly maxActiveTraces: number;
  private readonly maxCompletedTraces: number;
  private readonly maxSpansPerTrace: number;
  private readonly maxEventsPerSpan: number;
  private readonly maxDepth: number;
  private readonly maxAttrKeys: number;
  private readonly maxAttrStringChars: number;
  private readonly maxAttrNestingDepth: number;
  private readonly sink?: AssistantTelemetrySink;

  private readonly active = new Map<string, InternalTraceBucket>();
  private readonly completed: AssistantTraceSummary[] = [];
  private readonly completedById = new Map<string, AssistantTraceSummary>();

  private totalTracesStarted = 0;
  private totalSpansStarted = 0;
  private totalSpansEnded = 0;
  private droppedTraces = 0;
  private droppedSpans = 0;
  private droppedEvents = 0;
  private orphanReparented = 0;
  private sinkErrors = 0;

  constructor(opts: {
    now?: () => number;
    sink?: AssistantTelemetrySink;
    limits?: AssistantTelemetryLimits;
    initialCompleted?: readonly AssistantTraceSummary[];
  } = {}) {
    this.now = opts.now ?? (() => Date.now());
    this.sink = opts.sink;
    const lim = opts.limits ?? {};
    this.maxActiveTraces = Math.max(1, lim.maxActiveTraces ?? DEFAULT_MAX_ACTIVE_TRACES);
    this.maxCompletedTraces = Math.max(1, lim.maxCompletedTraces ?? DEFAULT_MAX_COMPLETED_TRACES);
    this.maxSpansPerTrace = Math.max(1, lim.maxSpansPerTrace ?? DEFAULT_MAX_SPANS_PER_TRACE);
    this.maxEventsPerSpan = Math.max(0, lim.maxEventsPerSpan ?? DEFAULT_MAX_EVENTS_PER_SPAN);
    this.maxDepth = Math.max(1, lim.maxDepth ?? DEFAULT_MAX_DEPTH);
    this.maxAttrKeys = Math.max(1, lim.maxAttrKeys ?? DEFAULT_MAX_ATTR_KEYS);
    this.maxAttrStringChars = Math.max(32, lim.maxAttrStringChars ?? DEFAULT_MAX_ATTR_STRING_CHARS);
    this.maxAttrNestingDepth = Math.max(1, lim.maxAttrNestingDepth ?? DEFAULT_MAX_ATTR_NESTING_DEPTH);
    if (opts.initialCompleted?.length) {
      // Seed oldest-first up to maxCompletedTraces so recentTraces/getTraceTree survive restarts.
      const ordered = [...opts.initialCompleted].sort((a, b) => a.startedAt - b.startedAt).slice(-this.maxCompletedTraces);
      for (const summary of ordered) {
        this.completed.push(summary);
        this.completedById.set(summary.traceId, summary);
      }
    }
  }

  private safeNow(): number {
    try {
      const v = this.now();
      return Number.isFinite(v) ? v : Date.now();
    } catch {
      return Date.now();
    }
  }

  private safeSink(fn?: () => void): void {
    if (!fn) return;
    try {
      fn();
    } catch {
      this.sinkErrors++;
    }
  }

  private cleanAttrs(attrs?: Record<string, unknown>): Record<string, unknown> | undefined {
    return sanitizeTelemetryAttrs(attrs, {
      maxKeys: this.maxAttrKeys,
      maxStr: this.maxAttrStringChars,
      maxDepth: this.maxAttrNestingDepth,
    });
  }

  startTrace(module: AssistantTelemetryModule, op: string, attrs?: Record<string, unknown>, explicitTraceId?: string): AssistantSpanHandle {
    const traceId = explicitTraceId?.trim() || `tr_${randomUUID()}`;
    if (this.active.size >= this.maxActiveTraces && !this.active.has(traceId)) {
      // Evict oldest active trace cleanly to guarantee bounded memory under storms.
      const oldestKey = this.active.keys().next().value;
      if (oldestKey) {
        const evicted = this.active.get(oldestKey);
        this.active.delete(oldestKey);
        this.droppedTraces++;
        if (evicted) this.archiveTrace(evicted, "aborted");
      }
    }

    const startedAt = this.safeNow();
    const rootSpanId = `sp_1_${randomUUID().slice(0, 8)}`;
    const rootSpan: AssistantSpanRecord = {
      traceId,
      spanId: rootSpanId,
      parentSpanId: null,
      seq: 1,
      depth: 0,
      module,
      op: redactTelemetryText(op || "unnamed", 128),
      status: "running",
      startedAt,
      ...(attrs ? { attrs: this.cleanAttrs(attrs) } : {}),
      events: [],
      droppedEvents: 0,
    };

    const bucket: InternalTraceBucket = {
      traceId,
      rootSpanId,
      seq: 1,
      spans: new Map([[rootSpanId, rootSpan]]),
      droppedSpans: 0,
      openCount: 1,
      startedAt,
    };
    this.active.set(traceId, bucket);
    this.totalTracesStarted++;
    this.totalSpansStarted++;
    this.safeSink(() => this.sink?.onSpanStart?.(this.cloneSpan(rootSpan)));
    return this.makeHandle(bucket, rootSpan, false);
  }

  startChildSpan(
    traceId: string,
    parentSpanId: string | null,
    module: AssistantTelemetryModule,
    op: string,
    attrs?: Record<string, unknown>,
  ): AssistantSpanHandle {
    const bucket = this.active.get(traceId);
    if (!bucket) {
      return this.startTrace(module, op, { ...(attrs ?? {}), lateOrphanTrace: true }, traceId);
    }

    if (bucket.spans.size >= this.maxSpansPerTrace) {
      bucket.droppedSpans++;
      this.droppedSpans++;
      return this.makeDroppedHandle(traceId, parentSpanId ?? bucket.rootSpanId);
    }

    let resolvedParentId = parentSpanId && bucket.spans.has(parentSpanId) ? parentSpanId : bucket.rootSpanId;
    let reparented = Boolean(parentSpanId && !bucket.spans.has(parentSpanId));
    let parent = bucket.spans.get(resolvedParentId);

    // Enforce bounded tree depth so deeply recursive loops can never blow call stacks during serialization.
    if (parent && parent.depth + 1 >= this.maxDepth) {
      resolvedParentId = bucket.rootSpanId;
      parent = bucket.spans.get(bucket.rootSpanId);
      reparented = true;
    }
    if (reparented) this.orphanReparented++;

    const seq = ++bucket.seq;
    const spanId = `sp_${seq}_${randomUUID().slice(0, 8)}`;
    const span: AssistantSpanRecord = {
      traceId,
      spanId,
      parentSpanId: resolvedParentId,
      seq,
      depth: parent ? parent.depth + 1 : 1,
      module,
      op: redactTelemetryText(op || "unnamed", 128),
      status: "running",
      startedAt: this.safeNow(),
      ...(attrs ? { attrs: this.cleanAttrs(attrs) } : {}),
      events: [],
      droppedEvents: 0,
      ...(reparented ? { orphanReparented: true } : {}),
    };

    bucket.spans.set(spanId, span);
    bucket.openCount++;
    this.totalSpansStarted++;
    this.safeSink(() => this.sink?.onSpanStart?.(this.cloneSpan(span)));
    return this.makeHandle(bucket, span, false);
  }

  async withSpan<T>(
    parent: AssistantSpanHandle | null,
    module: AssistantTelemetryModule,
    op: string,
    fn: (span: AssistantSpanHandle) => Promise<T> | T,
    attrs?: Record<string, unknown>,
  ): Promise<T> {
    const span = parent ? parent.child(module, op, attrs) : this.startTrace(module, op, attrs);
    try {
      const result = await fn(span);
      span.end("ok");
      return result;
    } catch (err) {
      span.end(isAbortLike(err) ? "aborted" : "error", err);
      throw err;
    }
  }

  getTraceTree(traceId: string): AssistantTraceSummary | null {
    const done = this.completedById.get(traceId);
    if (done) return done;
    const live = this.active.get(traceId);
    if (!live) return null;
    return this.buildSummary(live);
  }

  recentTraces(limit = 30): AssistantTraceSummary[] {
    const cap = Math.max(1, Math.min(200, Math.floor(limit)));
    const all: AssistantTraceSummary[] = [];
    for (const bucket of this.active.values()) all.push(this.buildSummary(bucket));
    for (let i = this.completed.length - 1; i >= 0; i--) all.push(this.completed[i]!);
    all.sort((a, b) => b.startedAt - a.startedAt);
    return all.slice(0, cap);
  }

  /** Flushes all open traces cleanly on graceful shutdown so no execution log is left hanging. */
  flushAll(reason = "shutdown"): AssistantTraceSummary[] {
    const flushed: AssistantTraceSummary[] = [];
    for (const bucket of [...this.active.values()]) {
      const now = this.safeNow();
      for (const s of bucket.spans.values()) {
        if (s.status === "running") {
          s.status = "aborted";
          s.endedAt = now;
          s.durationMs = Math.max(0, now - s.startedAt);
          s.error = { code: "FLUSHED", message: reason };
          this.totalSpansEnded++;
        }
      }
      bucket.openCount = 0;
      this.active.delete(bucket.traceId);
      const summary = this.archiveTrace(bucket);
      flushed.push(summary);
    }
    return flushed;
  }

  stats(): AssistantTelemetryStats {
    return {
      activeTraces: this.active.size,
      completedTraces: this.completed.length,
      totalTracesStarted: this.totalTracesStarted,
      totalSpansStarted: this.totalSpansStarted,
      totalSpansEnded: this.totalSpansEnded,
      droppedTraces: this.droppedTraces,
      droppedSpans: this.droppedSpans,
      droppedEvents: this.droppedEvents,
      orphanReparented: this.orphanReparented,
      sinkErrors: this.sinkErrors,
    };
  }

  private makeDroppedHandle(traceId: string, parentSpanId: string): AssistantSpanHandle {
    const handle: AssistantSpanHandle = {
      traceId,
      spanId: "sp_dropped",
      parentSpanId,
      dropped: true,
      child: () => {
        this.droppedSpans++;
        return handle;
      },
      event: () => {
        this.droppedEvents++;
      },
      setAttrs: () => {},
      end: () => {},
    };
    return handle;
  }

  private makeHandle(bucket: InternalTraceBucket, span: AssistantSpanRecord, dropped: boolean): AssistantSpanHandle {
    let closed = false;
    return {
      traceId: span.traceId,
      spanId: span.spanId,
      parentSpanId: span.parentSpanId,
      dropped,
      child: (module, op, attrs) => this.startChildSpan(span.traceId, span.spanId, module, op, attrs),
      event: (name, attrs, level = "info") => {
        if (span.events.length >= this.maxEventsPerSpan) {
          span.droppedEvents++;
          this.droppedEvents++;
          return;
        }
        span.events.push({
          seq: ++bucket.seq,
          ts: this.safeNow(),
          level,
          name: redactTelemetryText(name || "event", 128),
          ...(attrs ? { attrs: this.cleanAttrs(attrs) } : {}),
        });
      },
      setAttrs: (attrs) => {
        const cleaned = this.cleanAttrs(attrs);
        if (!cleaned) return;
        span.attrs = { ...(span.attrs ?? {}), ...cleaned };
      },
      end: (status = "ok", err, attrs) => {
        if (closed) return;
        closed = true;
        if (attrs) {
          const cleaned = this.cleanAttrs(attrs);
          if (cleaned) span.attrs = { ...(span.attrs ?? {}), ...cleaned };
        }
        const endedAt = this.safeNow();
        span.status = status;
        span.endedAt = endedAt;
        // Guard against backward NTP clock jumps so durationMs is never negative.
        span.durationMs = Math.max(0, endedAt - span.startedAt);
        if (err !== undefined) {
          span.error = normalizeError(err, this.maxAttrStringChars);
        }
        this.totalSpansEnded++;
        bucket.openCount = Math.max(0, bucket.openCount - 1);
        this.safeSink(() => this.sink?.onSpanEnd?.(this.cloneSpan(span)));

        // Finalize trace once the root span closes AND no active children remain (or root closed cleanly).
        if (span.spanId === bucket.rootSpanId && bucket.openCount === 0 && this.active.get(bucket.traceId) === bucket) {
          this.active.delete(bucket.traceId);
          this.archiveTrace(bucket);
        } else if (bucket.openCount === 0 && this.active.get(bucket.traceId) === bucket) {
          this.active.delete(bucket.traceId);
          this.archiveTrace(bucket);
        }
      },
    };
  }

  private cloneSpan(s: AssistantSpanRecord): AssistantSpanRecord {
    return {
      ...s,
      ...(s.attrs ? { attrs: { ...s.attrs } } : {}),
      ...(s.error ? { error: { ...s.error } } : {}),
      events: s.events.map((e) => ({ ...e, ...(e.attrs ? { attrs: { ...e.attrs } } : {}) })),
    };
  }

  private buildSummary(bucket: InternalTraceBucket, forceStatus?: AssistantSpanStatus): AssistantTraceSummary {
    const ordered = [...bucket.spans.values()].sort((a, b) => a.seq - b.seq);
    const nodeById = new Map<string, AssistantTraceTreeNode>();
    let errorCount = 0;
    for (const s of ordered) {
      if (s.status === "error") errorCount++;
      nodeById.set(s.spanId, { span: this.cloneSpan(s), children: [] });
    }

    const rootNode = nodeById.get(bucket.rootSpanId) ?? nodeById.values().next().value!;
    const attached = new Set<string>([rootNode.span.spanId]);

    for (const s of ordered) {
      if (s.spanId === rootNode.span.spanId) continue;
      const node = nodeById.get(s.spanId)!;
      const pId = s.parentSpanId && s.parentSpanId !== s.spanId && nodeById.has(s.parentSpanId)
        ? s.parentSpanId
        : rootNode.span.spanId;
      // Cycle guard: never attach a node under its own descendant.
      const targetParent = nodeById.get(pId)!;
      targetParent.children.push(node);
      attached.add(s.spanId);
    }

    const root = rootNode.span;
    const status = forceStatus ?? root.status;
    return {
      traceId: bucket.traceId,
      rootSpanId: root.spanId,
      module: root.module,
      op: root.op,
      status,
      startedAt: root.startedAt,
      ...(root.endedAt !== undefined ? { endedAt: root.endedAt } : {}),
      ...(root.durationMs !== undefined ? { durationMs: root.durationMs } : {}),
      spanCount: ordered.length,
      droppedSpans: bucket.droppedSpans,
      errorCount,
      tree: rootNode,
    };
  }

  private archiveTrace(bucket: InternalTraceBucket, forceStatus?: AssistantSpanStatus): AssistantTraceSummary {
    const summary = this.buildSummary(bucket, forceStatus);
    this.completed.push(summary);
    this.completedById.set(summary.traceId, summary);
    while (this.completed.length > this.maxCompletedTraces) {
      const removed = this.completed.shift();
      if (removed) this.completedById.delete(removed.traceId);
    }
    this.safeSink(() => this.sink?.onTraceComplete?.(summary));
    return summary;
  }
}
