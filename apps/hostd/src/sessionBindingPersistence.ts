/**
 * Durable 0600 persistence for `SessionBindings` launch receipts across hostd restarts/upgrades,
 * plus single-flight bounded-timeout coalescing for `herdr.doc.get` under high host load.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { PeerAgentRef } from "@herdr-pocket/protocol";
import { isLaunchGeneration } from "./hrpLaunch.ts";

export interface PersistedLaunchEntry {
  address: string;
  generation: string;
  owner?: number;
  created?: number;
  ref?: PeerAgentRef;
}

const MAX_PERSISTED_LAUNCHES = 256;
/** Bounded wait before `herdr.doc.get` falls back to cached/disk doc when host CPU spikes. */
export const HERDR_DOC_GET_LIVE_TIMEOUT_MS = 2_500;

export function loadPersistedLaunches(filePath: string): PersistedLaunchEntry[] {
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    const rows = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === "object" && Array.isArray((parsed as { entries?: unknown[] }).entries)
        ? (parsed as { entries: unknown[] }).entries
        : [];
    const out: PersistedLaunchEntry[] = [];
    for (const item of rows) {
      if (!item || typeof item !== "object") continue;
      const r = item as Record<string, unknown>;
      const address = typeof r.address === "string" ? r.address.trim() : "";
      const generation = typeof r.generation === "string" ? r.generation.trim() : "";
      if (!address || !isLaunchGeneration(generation)) continue;
      const owner = typeof r.owner === "number" && Number.isFinite(r.owner) && r.owner > 0 ? r.owner : undefined;
      const created = typeof r.created === "number" && Number.isFinite(r.created) && r.created > 0 ? r.created : undefined;
      let ref: PeerAgentRef | undefined;
      if (r.ref && typeof r.ref === "object") {
        const rr = r.ref as Record<string, unknown>;
        if (typeof rr.agent === "string" && rr.agent.trim()) {
          ref = {
            agent: rr.agent.trim(),
            ...(typeof rr.programPid === "number" && Number.isFinite(rr.programPid) ? { programPid: rr.programPid } : {}),
            ...(typeof rr.sessionKey === "string" && rr.sessionKey.trim() ? { sessionKey: rr.sessionKey.trim() } : {}),
            ...(typeof rr.sessionClearedAt === "number" && Number.isFinite(rr.sessionClearedAt) ? { sessionClearedAt: rr.sessionClearedAt } : {}),
          };
        }
      }
      out.push({
        address,
        generation,
        ...(owner !== undefined ? { owner } : {}),
        ...(created !== undefined ? { created } : {}),
        ...(ref ? { ref } : {}),
      });
      if (out.length >= MAX_PERSISTED_LAUNCHES) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function savePersistedLaunches(filePath: string, entries: readonly PersistedLaunchEntry[]): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const trimmed = entries.slice(-MAX_PERSISTED_LAUNCHES);
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify({ version: 1, savedAt: Date.now(), entries: trimmed }), { mode: 0o600 });
  renameSync(tmp, filePath);
}

export interface HerdrDocEnvelope<T> {
  value: T | null;
  version: number;
}

/**
 * Coalesces concurrent `herdr.doc.get` RPC calls into one bounded live read so high CPU
 * load never piles up 30-second timeouts; falls back gracefully to disk/last-known copy.
 */
export class HerdrDocCoalescer<T> {
  private inFlight: Promise<HerdrDocEnvelope<T>> | null = null;
  private lastGood: HerdrDocEnvelope<T> | null = null;
  private readonly timeoutMs: number;

  constructor(timeoutMs = HERDR_DOC_GET_LIVE_TIMEOUT_MS) {
    this.timeoutMs = timeoutMs;
  }

  async get(
    liveRead: () => Promise<{ value: unknown; version: number } | null>,
    isValidDoc: (v: unknown) => v is T,
    diskRead: () => HerdrDocEnvelope<T> | null,
  ): Promise<HerdrDocEnvelope<T>> {
    if (this.inFlight) return this.inFlight;
    const job = this.runOnce(liveRead, isValidDoc, diskRead).finally(() => {
      if (this.inFlight === job) this.inFlight = null;
    });
    this.inFlight = job;
    return job;
  }

  private async runOnce(
    liveRead: () => Promise<{ value: unknown; version: number } | null>,
    isValidDoc: (v: unknown) => v is T,
    diskRead: () => HerdrDocEnvelope<T> | null,
  ): Promise<HerdrDocEnvelope<T>> {
    let timer: NodeJS.Timeout | null = null;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), this.timeoutMs);
      timer.unref?.();
    });
    try {
      const live = await Promise.race([liveRead().catch(() => null), timeout]);
      if (live) {
        const env: HerdrDocEnvelope<T> = { value: isValidDoc(live.value) ? live.value : null, version: live.version };
        if (env.value) this.lastGood = env;
        return env;
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
    const disk = diskRead();
    if (disk?.value) {
      this.lastGood = disk;
      return disk;
    }
    return this.lastGood ?? disk ?? { value: null, version: 0 };
  }
}
