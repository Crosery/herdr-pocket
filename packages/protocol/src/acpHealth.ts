/** A completed probe or explicit denial, never inferred from a disk hit.
 * Missing health is intentional: legacy hosts, cold/partial scans, transport
 * failures and offline devices have no authoritative new directory verdict. */
export type AcpHarnessHealth = "healthy" | "auth_required" | "quota_exhausted" | "unavailable";
export type AcpCatalogIssue = Exclude<AcpHarnessHealth, "healthy">;

export interface AcpHealthEvidence {
  health?: AcpHarnessHealth;
  authRequired?: boolean;
  probeStatus?: string;
  probeError?: string;
  error?: string;
}

/** Only closed, public failure codes cross the discovery/UI boundary. */
export function acpCatalogIssue(info?: AcpHealthEvidence): AcpCatalogIssue | undefined {
  if (!info) return;
  const code = info.probeError ?? info.error;
  if (info.authRequired || info.probeStatus === "auth_required" || info.health === "auth_required" ||
      code === "auth_required") return "auth_required";
  if (info.health === "quota_exhausted" || code === "quota" || code === "quota_exhausted") return "quota_exhausted";
  if (info.health === "unavailable" || info.probeStatus === "missing_binary" ||
      code === "model_unavailable" || code === "harness_unavailable") return "unavailable";
}

export function acpIssueLabel(issue: AcpCatalogIssue): string {
  switch (issue) {
    case "auth_required": return "需重新登录";
    case "quota_exhausted": return "额度已用尽";
    case "unavailable": return "暂无可用模型";
  }
}

/** Expired capability data must not be inherited from an older response. */
export function invalidateAcpHarness<T extends AcpHealthEvidence & {
  available: boolean; models?: unknown[]; supportsModelSelect: boolean; supportsEffort?: boolean;
}>(previous: T, issue: AcpCatalogIssue): T {
  const next = { ...previous, available: false, health: issue, models: [], supportsModelSelect: false };
  delete next.authRequired;
  delete next.supportsEffort;
  if (issue === "auth_required") {
    next.authRequired = true;
    next.probeStatus = next.probeError = "auth_required";
  } else if (next.probeStatus !== "missing_binary") {
    next.probeStatus = "error";
    next.probeError = issue === "quota_exhausted" ? "quota" : "model_unavailable";
  }
  return next;
}

/** A late list must not overwrite a newer single-engine answer, or vice
 * versa. Keep only overlapping reads, scoped to their owning cache. */
const pending = new WeakMap<object, Set<Set<string>>>();
export function beginAcpDiscovery(cache: object) {
  let readers = pending.get(cache);
  if (!readers) pending.set(cache, readers = new Set());
  const superseded = new Set<string>();
  readers.add(superseded);
  return {
    claim(device: string | null, harness: string): boolean {
      const key = JSON.stringify([device, harness]);
      if (!readers.has(superseded) || superseded.has(key)) return false;
      for (const older of readers) {
        if (older === superseded) break;
        older.add(key);
      }
      return true;
    },
    finish() { readers.delete(superseded); },
  };
}

export function restoredAcpHarness<T extends AcpHealthEvidence & { available: boolean }>(
  previous: T, health?: AcpHarnessHealth,
): T {
  const recovered = { ...previous, available: true, probeStatus: "installed", health };
  delete recovered.authRequired;
  delete recovered.probeError;
  return recovered;
}
