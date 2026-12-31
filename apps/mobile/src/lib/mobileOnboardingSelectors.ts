/**
 * Fine-grained primitive Zustand selectors for persistent mobile overlays & modals.
 *
 * Returning stable primitive strings instead of raw `useLive(s => s.devices)` / `s.agents`
 * maps prevents every background heartbeat from cascading full-tree re-renders into
 * overlays, modals, and quota hooks.
 */
import type { Agent, Device } from "@herdr-pocket/protocol";

/** Stable signature over online `kind === "host"` devices (`id` + `name`), empty when inactive. */
export function selectOnlineHostsSignature(devices: Record<string, Device>, active = true): string {
  if (!active) return "";
  const parts: string[] = [];
  for (const id in devices) {
    const d = devices[id];
    if (d && d.kind === "host" && d.online) {
      parts.push(`${d.id}\u0001${d.name || d.id}`);
    }
  }
  if (parts.length === 0) return "";
  parts.sort();
  return parts.join("\u0002");
}

/** Stable signature over non-shell agent `(deviceId, harness)` pairs for onboarding engine planning. */
export function selectAgentHarnessesSignature(agentsByHost: Record<string, Agent[]>): string {
  const seen = new Set<string>();
  for (const hostId in agentsByHost) {
    const list = agentsByHost[hostId];
    if (!list) continue;
    for (let i = 0; i < list.length; i += 1) {
      const a = list[i]!;
      if (a.isShell || !a.harness) continue;
      seen.add(`${hostId}\u0001${a.harness}`);
    }
  }
  if (seen.size === 0) return "";
  return Array.from(seen).sort().join("\u0002");
}
