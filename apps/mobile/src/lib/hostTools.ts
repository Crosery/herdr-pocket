import { compareVersions, type HostToolId, type HostTools } from "@herdr-pocket/protocol";

export type DisplayToolId = "app" | "herdr" | "hc" | "uniflo";

export const DISPLAY_TOOLS: readonly { id: DisplayToolId; label: string }[] = [
  { id: "app", label: "Herdr 桌面版" },
  { id: "herdr", label: "Herdr 终端" },
  { id: "hc", label: "hc" },
  { id: "uniflo", label: "uniflo" },
];

/** Extracts the bare numeric/semver version from a labeled string (e.g. "hc 0.1.21" -> "0.1.21"). */
export function bareVersion(v: string): string {
  const trimmed = v.trim();
  return trimmed.match(/\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?/)?.[0] ?? trimmed.replace(/^v/i, "");
}

function normalizedVersion(v: string | null | undefined): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/\d+(?:\.\d+)+(?:-[0-9A-Za-z.-]+)?/);
  return match?.[0] ?? null;
}

/** Returns the highest valid version among candidates, or null when none are valid. */
export function pickNewerVersion(...candidates: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  for (const raw of candidates) {
    const v = normalizedVersion(raw);
    if (!v) continue;
    if (!best || compareVersions(v, best) > 0) best = v;
  }
  return best;
}

/** Returns the newer upstream version for a display tool, or null when current or unknown. */
export function newerToolVersion(tools: HostTools | null | undefined, id: DisplayToolId): string | null {
  if (!tools) return null;
  const have = normalizedVersion(tools[id]);
  const latest = normalizedVersion(tools.latest?.[id]);
  if (!have || !latest) return null;
  return compareVersions(latest, have) > 0 ? latest : null;
}

export interface ComputeHostToolUpdatesParams {
  tools: HostTools | null | undefined;
  hostVersion: string | null | undefined;
  fallbackVersion?: string | null;
}

export interface HostToolUpdates {
  hostdLatest: string | null;
  hostdUpdatable: boolean;
  updateTargets: HostToolId[];
}

/**
 * Computes updatable host components for Mobile `HostToolsSheet`:
 * - Resolves the latest `hostd` target from `tools.latest.hostd` and optional relay/app `fallbackVersion`
 *   (selecting whichever valid version is newer).
 * - Appends `"hostd"` last in batch `updateTargets` when outdated so other tools finish before hostd restarts.
 */
export function computeHostToolUpdates({
  tools,
  hostVersion,
  fallbackVersion,
}: ComputeHostToolUpdatesParams): HostToolUpdates {
  const currentHostd = normalizedVersion(hostVersion);
  const hostdLatest = pickNewerVersion(tools?.latest?.hostd, fallbackVersion);
  const hostdUpdatable = Boolean(
    currentHostd && hostdLatest && compareVersions(hostdLatest, currentHostd) > 0,
  );

  const updateTargets: HostToolId[] = [];
  if (tools) {
    for (const tool of DISPLAY_TOOLS) {
      if (newerToolVersion(tools, tool.id)) {
        updateTargets.push(tool.id);
      }
    }
  }
  if (hostdUpdatable) {
    updateTargets.push("hostd");
  }

  return {
    hostdLatest,
    hostdUpdatable,
    updateTargets,
  };
}
