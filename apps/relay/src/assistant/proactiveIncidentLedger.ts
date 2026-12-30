/**
 * Unified Cross-Surface Incident Deduplication & Instant-Stop Ledger.
 *
 * Shared across Desktop, Mobile/App, HarmonyOS, Web, QQ, WeChat, Feishu, WeCom,
 * DingTalk, and Tea House. Any owner read, reply, ack, or disposal on ANY surface
 * atomically marks matching incident(s) `acked`/`resolved` and cancels all pending
 * escalation waves across every other surface.
 */
import { createHash } from "node:crypto";
import {
  OUTBOUND_LEDGER_MAX_ENTRIES,
  type AssistantOriginChannel,
} from "@herdr-pocket/protocol";
import { matchesScopedThread } from "./outboundFormatters.ts";
import type { SingleOutboundGateway } from "./outboundGateway.ts";

export type CrossSurfaceKind =
  | "desktop"
  | "mobile"
  | "harmony"
  | "web"
  | "app"
  | "qq"
  | "wechat"
  | "feishu"
  | "wecom"
  | "dingtalk"
  | "tea";

export type OwnerResolutionKind = "read" | "replied" | "acked" | "handled";

export interface CrossSurfaceIncidentEntry {
  incidentKey: string;
  fingerprint: string;
  dedupKey: string;
  threadId?: string;
  sourceChannel?: AssistantOriginChannel;
  status: "open" | "acked" | "resolved";
  notifiedSurfaces: string[];
  createdAt: number;
  updatedAt: number;
  resolvedAt?: number;
  resolvedSurface?: CrossSurfaceKind;
  resolutionKind?: OwnerResolutionKind;
  resolvedBy?: string;
}

export interface CrossSurfaceLedgerSnapshot {
  version: 1;
  entries: CrossSurfaceIncidentEntry[];
}

export interface OwnerCrossSurfaceResolutionInput {
  surface: CrossSurfaceKind;
  resolutionKind: OwnerResolutionKind;
  incidentKey?: string;
  fingerprint?: string;
  dedupKey?: string;
  threadId?: string;
  actor?: string;
  at?: number;
}

export interface OwnerCrossSurfaceResolutionResult {
  readonly resolvedIncidentKeys: readonly string[];
  readonly status: "acked" | "resolved";
  readonly surface: CrossSurfaceKind;
  readonly cancelledGatewayTimers: number;
}

export function computeIncidentFingerprint(parts: {
  dedupKey?: string;
  title?: string;
  summary?: string;
  sourceChannel?: string;
  threadId?: string;
}): string {
  const norm = [parts.dedupKey, parts.title, parts.summary, parts.sourceChannel, parts.threadId]
    .map((p) => (p ?? "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase())
    .join("\0");
  return createHash("sha256").update(norm).digest("hex").slice(0, 24);
}

/**
 * Unified cross-surface incident deduplication and instant-stop ledger shared across
 * Desktop, App, QQ, WeChat, Feishu, WeCom, and DingTalk.
 */
export class CrossSurfaceIncidentLedger {
  private readonly now: () => number;
  private readonly byIncidentKey = new Map<string, CrossSurfaceIncidentEntry>();
  private readonly byFingerprint = new Map<string, string>();
  private readonly onPersist?: (snapshot: CrossSurfaceLedgerSnapshot) => void;

  constructor(opts?: {
    now?: () => number;
    initialSnapshot?: CrossSurfaceLedgerSnapshot | null;
    onPersist?: (snapshot: CrossSurfaceLedgerSnapshot) => void;
  }) {
    this.now = opts?.now ?? Date.now;
    this.onPersist = opts?.onPersist;
    if (opts?.initialSnapshot) {
      this.hydrateSnapshot(opts.initialSnapshot);
    }
  }

  /** Checks whether an incidentKey or content fingerprint is already acked/resolved or already delivered. */
  checkSuppression(query: { incidentKey?: string; fingerprint?: string; dedupKey?: string }): {
    suppressed: boolean;
    reason?: "resolved_or_acked" | "duplicate_open_fingerprint";
    entry?: CrossSurfaceIncidentEntry;
  } {
    const entry = this.lookup(query);
    if (!entry) return { suppressed: false };
    if (entry.status === "acked" || entry.status === "resolved") {
      // Allow reopening ONLY when a brand-new fingerprint arrives on the same dedupKey with a different incidentKey.
      if (
        query.fingerprint &&
        entry.fingerprint &&
        query.fingerprint !== entry.fingerprint &&
        (!query.incidentKey || query.incidentKey !== entry.incidentKey)
      ) {
        return { suppressed: false };
      }
      return { suppressed: true, reason: "resolved_or_acked", entry: this.clone(entry) };
    }
    if (query.fingerprint && entry.fingerprint === query.fingerprint) {
      return { suppressed: true, reason: "duplicate_open_fingerprint", entry: this.clone(entry) };
    }
    return { suppressed: false, entry: this.clone(entry) };
  }

  /** Registers or updates an open incident across surfaces. */
  recordDelivery(input: {
    incidentKey: string;
    dedupKey: string;
    fingerprint: string;
    surfaces: readonly string[];
    sourceChannel?: AssistantOriginChannel;
    threadId?: string;
  }): CrossSurfaceIncidentEntry {
    const nowMs = this.now();
    const existing = this.byIncidentKey.get(input.incidentKey);
    if (existing) {
      existing.updatedAt = nowMs;
      existing.fingerprint = input.fingerprint;
      for (const s of input.surfaces) {
        if (!existing.notifiedSurfaces.includes(s)) existing.notifiedSurfaces.push(s);
      }
      this.byFingerprint.set(input.fingerprint, existing.incidentKey);
      this.persist();
      return this.clone(existing);
    }
    const entry: CrossSurfaceIncidentEntry = {
      incidentKey: input.incidentKey,
      dedupKey: input.dedupKey,
      fingerprint: input.fingerprint,
      ...(input.sourceChannel ? { sourceChannel: input.sourceChannel } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      status: "open",
      notifiedSurfaces: [...new Set(input.surfaces)],
      createdAt: nowMs,
      updatedAt: nowMs,
    };
    this.byIncidentKey.set(entry.incidentKey, entry);
    this.byFingerprint.set(entry.fingerprint, entry.incidentKey);
    this.enforceCap();
    this.persist();
    return this.clone(entry);
  }

  /**
   * Atomically marks matching incident(s) as `acked` or `resolved` from ANY surface
   * (desktop / app / QQ / WeChat / Feishu / WeCom / DingTalk) and cancels gateway timers.
   */
  recordOwnerResolution(
    input: OwnerCrossSurfaceResolutionInput,
    gateway?: SingleOutboundGateway,
  ): OwnerCrossSurfaceResolutionResult {
    const resolvedAt = input.at ?? this.now();
    const targetStatus: "acked" | "resolved" =
      input.resolutionKind === "replied" || input.resolutionKind === "handled" ? "resolved" : "acked";
    const matched = new Set<CrossSurfaceIncidentEntry>();

    if (input.incidentKey) {
      const byId = this.byIncidentKey.get(input.incidentKey);
      if (byId) matched.add(byId);
    }
    if (input.fingerprint) {
      const key = this.byFingerprint.get(input.fingerprint);
      if (key) {
        const byFp = this.byIncidentKey.get(key);
        if (byFp) matched.add(byFp);
      }
    }
    const originChannel: AssistantOriginChannel =
      input.surface === "desktop" || input.surface === "mobile" || input.surface === "harmony" || input.surface === "web"
        ? "app"
        : input.surface;

    if (input.dedupKey || input.threadId) {
      for (const entry of this.byIncidentKey.values()) {
        if (input.dedupKey && entry.dedupKey === input.dedupKey) matched.add(entry);
        if (input.threadId && matchesScopedThread(entry, { channel: originChannel, threadId: input.threadId })) {
          matched.add(entry);
        }
      }
    }

    // Pre-tombstone an explicit incidentKey/fingerprint even if not yet opened.
    if (matched.size === 0 && (input.incidentKey || input.fingerprint || input.dedupKey)) {
      const key = input.incidentKey || input.dedupKey || `fp:${input.fingerprint}`;
      const fp = input.fingerprint || computeIncidentFingerprint({ dedupKey: key, threadId: input.threadId });
      const created: CrossSurfaceIncidentEntry = {
        incidentKey: key,
        dedupKey: input.dedupKey || key,
        fingerprint: fp,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        status: targetStatus,
        notifiedSurfaces: [],
        createdAt: resolvedAt,
        updatedAt: resolvedAt,
        resolvedAt,
        resolvedSurface: input.surface,
        resolutionKind: input.resolutionKind,
        ...(input.actor ? { resolvedBy: input.actor } : {}),
      };
      this.byIncidentKey.set(key, created);
      this.byFingerprint.set(fp, key);
      matched.add(created);
    }

    let cancelledGatewayTimers = 0;
    const resolvedIncidentKeys: string[] = [];
    for (const entry of matched) {
      entry.status = targetStatus;
      entry.updatedAt = resolvedAt;
      entry.resolvedAt = resolvedAt;
      entry.resolvedSurface = input.surface;
      entry.resolutionKind = input.resolutionKind;
      if (input.actor) entry.resolvedBy = input.actor;
      resolvedIncidentKeys.push(entry.incidentKey);
      if (gateway) {
        const res = gateway.acknowledge(entry.incidentKey, {
          channel: originChannel,
          actor: input.actor,
        });
        cancelledGatewayTimers += res.stoppedTimers;
        if (entry.dedupKey !== entry.incidentKey) {
          const res2 = gateway.acknowledge(entry.dedupKey, {
            channel: originChannel,
            actor: input.actor,
          });
          cancelledGatewayTimers += res2.stoppedTimers;
        }
      }
    }

    this.enforceCap();
    this.persist();
    return {
      resolvedIncidentKeys,
      status: targetStatus,
      surface: input.surface,
      cancelledGatewayTimers,
    };
  }

  isResolvedOrAcked(incidentOrFingerprint: string): boolean {
    const entry = this.lookup({
      incidentKey: incidentOrFingerprint,
      fingerprint: incidentOrFingerprint,
      dedupKey: incidentOrFingerprint,
    });
    return Boolean(entry && (entry.status === "acked" || entry.status === "resolved"));
  }

  getEntry(incidentKey: string): CrossSurfaceIncidentEntry | undefined {
    const entry = this.byIncidentKey.get(incidentKey);
    return entry ? this.clone(entry) : undefined;
  }

  exportSnapshot(): CrossSurfaceLedgerSnapshot {
    return {
      version: 1,
      entries: [...this.byIncidentKey.values()].map((e) => this.clone(e)).slice(-OUTBOUND_LEDGER_MAX_ENTRIES),
    };
  }

  private lookup(query: { incidentKey?: string; fingerprint?: string; dedupKey?: string }): CrossSurfaceIncidentEntry | undefined {
    if (query.incidentKey) {
      const direct = this.byIncidentKey.get(query.incidentKey);
      if (direct) return direct;
    }
    if (query.fingerprint) {
      const mapped = this.byFingerprint.get(query.fingerprint);
      if (mapped) {
        const byFp = this.byIncidentKey.get(mapped);
        if (byFp) return byFp;
      }
    }
    if (query.dedupKey) {
      let latest: CrossSurfaceIncidentEntry | undefined;
      for (const entry of this.byIncidentKey.values()) {
        if (entry.dedupKey !== query.dedupKey) continue;
        if (!latest || entry.updatedAt >= latest.updatedAt) latest = entry;
      }
      return latest;
    }
    return undefined;
  }

  private hydrateSnapshot(snapshot: CrossSurfaceLedgerSnapshot): void {
    if (!snapshot || snapshot.version !== 1 || !Array.isArray(snapshot.entries)) return;
    for (const entry of snapshot.entries.slice(-OUTBOUND_LEDGER_MAX_ENTRIES)) {
      if (!entry?.incidentKey || !entry?.fingerprint) continue;
      this.byIncidentKey.set(entry.incidentKey, this.clone(entry));
      this.byFingerprint.set(entry.fingerprint, entry.incidentKey);
    }
  }

  private enforceCap(): void {
    while (this.byIncidentKey.size > OUTBOUND_LEDGER_MAX_ENTRIES) {
      const oldest = this.byIncidentKey.keys().next().value;
      if (!oldest) break;
      const old = this.byIncidentKey.get(oldest);
      this.byIncidentKey.delete(oldest);
      if (old && this.byFingerprint.get(old.fingerprint) === oldest) {
        this.byFingerprint.delete(old.fingerprint);
      }
    }
  }

  private persist(): void {
    if (!this.onPersist) return;
    try {
      this.onPersist(this.exportSnapshot());
    } catch {
      // Non-fatal.
    }
  }

  private clone(e: CrossSurfaceIncidentEntry): CrossSurfaceIncidentEntry {
    return { ...e, notifiedSurfaces: [...e.notifiedSurfaces] };
  }
}
