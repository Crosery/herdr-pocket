import { invalidateAcpHarness, type AcpCatalogIssue } from "@herdr-pocket/protocol";
import { Failure } from "./acpRecovery.ts";
import type { AcpHarnessConfig, AcpHarnessInfo } from "./acpAssistantRunner.ts";
import { invalidateAcpCatalogDiskCache, writeAcpCatalogDiskCache } from "./acpCatalogCache.ts";

type Indexed = Map<string, { info: AcpHarnessInfo }>;
interface Observation {
  order: number;
  info: AcpHarnessInfo;
  at: number;
}

export function catalogFailure(error: unknown, discovering = false): AcpCatalogIssue | undefined {
  if (!(error instanceof Failure)) return;
  if (error.reason === "auth_required") return "auth_required";
  if (error.reason === "quota" || error.exhausted) return "quota_exhausted";
  // A refusal of one model on a prompt doesn't retire every model.
  if (discovering && error.reason === "model_unavailable") return "unavailable";
}

export function emptyHarness(config: AcpHarnessConfig): AcpHarnessInfo {
  return {
    id: config.id, label: config.label ?? config.id, command: config.command, args: [...(config.args ?? [])],
    available: false, supportsModelSelect: false, supportsSessionResume: false,
  };
}

/** A directory has one owner per registered CLI, even if many workspaces
 * have observed it. A later authoritative response supersedes an earlier
 * request (including its disk write, passive absorption and return value).
 * A failed transport doesn't establish a new owner. */
export class AcpCatalogAuthority {
  private readonly current = new Map<string, Observation>();
  private sequence = 0;
  private readonly indexes: Indexed[];

  constructor(...indexes: Indexed[]) { this.indexes = indexes; }
  next() { return ++this.sequence; }
  clear() { this.current.clear(); }
  has(id: string) { return this.current.has(id); }
  newer(id: string, order: number) {
    const last = this.current.get(id);
    return last && last.order > order ? last.info : undefined;
  }
  denied(id: string) {
    const entry = this.current.get(id);
    return entry?.info.health && entry.info.health !== "healthy" ? entry : undefined;
  }
  restore(config: AcpHarnessConfig, issue: AcpCatalogIssue, at: number) {
    if (!this.has(config.id)) this.current.set(config.id, { info: invalidateAcpHarness(emptyHarness(config), issue), at, order: 0 });
  }

  record(info: AcpHarnessInfo, order: number, at: number, diskEnv?: NodeJS.ProcessEnv) {
    const { id, health } = info;
    if (!health || this.newer(id, order)) return false;
    // Only registered harness IDs enter here. Never add a slot per cwd.
    this.current.set(id, { info, order, at });
    if (health !== "healthy") {
      for (const index of this.indexes) {
        for (const [key, cached] of index) if (cached.info.id === id) index.delete(key);
      }
      if (diskEnv) invalidateAcpCatalogDiskCache(id, health, at, diskEnv);
    } else if (diskEnv && info.models?.length) {
      writeAcpCatalogDiskCache(id, { models: info.models, supportsEffort: info.supportsEffort,
        version: info.version, updatedAt: at }, diskEnv);
    }
    return true;
  }
}
