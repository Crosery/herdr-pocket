import type { Agent, Device, SpaceInfo } from "@herdr-pocket/protocol";
import { agentSpace } from "../lib/store";
import { GROUP_RANK, lastChange, listGroup, type ListGroup } from "./agentInfo";

export interface SidebarSpace {
  id: string;
  deviceId: string;
  spaceId?: string;
  name: string;
  folder?: string;
  color?: string;
  active?: boolean;
  isWorktree?: boolean;
  count: number;
  blocked: number;
  best: ListGroup;
  latest: number;
}

const ANSI_HEX: Record<string, string> = {
  ansi1: "#ef4444",
  ansi2: "#10b981",
  ansi3: "#f59e0b",
  ansi4: "#3b82f6",
  ansi5: "#d946ef",
  ansi6: "#06b6d4",
};

/** Maps Herdr App `space.colors` values (`ansi1`..`ansi6` or `#hex`) into foreground/background CSS values. */
export function spaceColorVars(color?: string): { fg: string; bg: string } | null {
  const raw = color?.trim();
  if (!raw) return null;
  const lower = raw.toLowerCase();
  const hex = ANSI_HEX[lower] ?? (/^#[0-9a-f]{3,8}$/i.test(raw) ? raw : null);
  if (!hex) return null;
  return {
    fg: hex,
    bg: `color-mix(in srgb, ${hex} 18%, transparent)`,
  };
}

function summarizeSpaceAgents(
  list: readonly Agent[],
  hostOnline: boolean,
  devices: Record<string, Device>,
): { blocked: number; best: ListGroup; latest: number } {
  if (list.length === 0) {
    return {
      blocked: 0,
      best: hostOnline ? "idle" : "offline",
      latest: 0,
    };
  }
  let blocked = 0;
  let best: ListGroup = "offline";
  let bestRank = GROUP_RANK.offline;
  let latest = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < list.length; i++) {
    const agent = list[i]!;
    const group = listGroup(agent, devices);
    if (group === "blocked") blocked += 1;
    const rank = GROUP_RANK[group];
    if (rank < bestRank) {
      bestRank = rank;
      best = group;
    }
    const ts = lastChange(agent);
    if (ts > latest) latest = ts;
  }
  return {
    blocked,
    best,
    latest: Number.isFinite(latest) ? latest : 0,
  };
}

/**
 * Builds the sidebar spaces list for one computer:
 * 1. Exact order from Herdr App's `spaces.list` (including 0-agent / empty spaces and `color`).
 * 2. Orphan agent groups whose space is not listed by Herdr App (sorted by urgency).
 */
export function buildHostSpaces(
  hostId: string,
  hostSpaces: readonly SpaceInfo[] | undefined,
  hostAgents: readonly Agent[],
  devices: Record<string, Device>,
): SidebarSpace[] {
  const per = new Map<string, Agent[]>();
  for (let i = 0; i < hostAgents.length; i++) {
    const a = hostAgents[i]!;
    if (a.deviceId !== hostId) continue;
    const sp = agentSpace(a)?.trim() ?? "";
    if (!sp) continue;
    const list = per.get(sp);
    if (list) list.push(a);
    else per.set(sp, [a]);
  }

  const out: SidebarSpace[] = [];
  const consumed = new Set<string>();
  const rawSpaces = hostSpaces ?? [];
  const hasNamedSpaces = rawSpaces.some((s) => s.name.trim() !== "" && s.name.trim() !== "~");
  const hostOnline = devices[hostId]?.online !== false;

  for (let i = 0; i < rawSpaces.length; i++) {
    const sp = rawSpaces[i]!;
    const name = sp.name.trim();
    if (!name) continue;
    const list = per.get(name) ?? [];
    if (per.has(name)) consumed.add(name);
    // Suppress ghost `~` placeholder spaces (including those reported by older hostd versions)
    // whenever other real spaces exist and `~` has no non-shell AI agents running.
    if (name === "~" && hasNamedSpaces && !list.some((a) => !a.isShell)) {
      continue;
    }
    const { blocked, best, latest } = summarizeSpaceAgents(list, hostOnline, devices);
    out.push({
      id: `${hostId}\u0000${name}`,
      deviceId: hostId,
      spaceId: sp.id,
      name,
      folder: sp.folder,
      color: sp.color,
      active: sp.active,
      isWorktree: sp.isWorktree,
      count: list.length,
      blocked,
      best,
      latest,
    });
  }

  const orphans: SidebarSpace[] = [];
  for (const [name, list] of per.entries()) {
    if (!name.trim() || consumed.has(name)) continue;
    if (name.trim() === "~" && out.length > 0 && !list.some((a) => !a.isShell)) continue;
    const { blocked, best, latest } = summarizeSpaceAgents(list, hostOnline, devices);
    orphans.push({
      id: `${hostId}\u0000${name}`,
      deviceId: hostId,
      name,
      count: list.length,
      blocked,
      best,
      latest,
    });
  }
  orphans.sort((x, y) => y.blocked - x.blocked || GROUP_RANK[x.best] - GROUP_RANK[y.best] || y.latest - x.latest);

  for (let i = 0; i < orphans.length; i++) {
    out.push(orphans[i]!);
  }
  return out;
}
