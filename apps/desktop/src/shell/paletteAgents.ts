import type { Agent, Device } from "@herdr-pocket/protocol";
import { GROUP_RANK, homeFolder, lastChange, listGroup, shortAgo, type ListGroup } from "./agentInfo";
import { formatSidebarAgentRow } from "./sidebarAgentRow";
import { formatCompactDeviceBadge, type CompactDeviceBadge } from "./sidebarTopology";

/** Palette group titles per live status, in the sidebar's order. */
export const PALETTE_STATUS_GROUP: Record<ListGroup, string> = {
  blocked: "待处理",
  working: "运行中",
  done: "已完成",
  idle: "空闲",
  offline: "离线",
};

export const PALETTE_TAB_GROUP = "标签";

/** What an Agent row of the palette shows, matching the left sidebar list. */
export interface PaletteAgentMeta {
  agentKey: string;
  harness: string;
  isShell: boolean;
  status: ListGroup;
  statusLabel: string;
  title: string;
  ageLabel: string;
  device: CompactDeviceBadge;
  spaceName: string | null;
  /** `第N页` when the agent sits in a known workspace page. */
  pageLabel: string | null;
  /** Short folder tail (`~/w/app` → `w/app`) for shells, or when the title alone is ambiguous. */
  cwdTail: string | null;
}

export interface PaletteAgentEntry {
  id: string;
  group: string;
  meta: PaletteAgentMeta;
  /** Everything the query can match: title, space, host, vendor, cwd, status words. */
  terms: string;
}

/** Last `segments` parts of a folder path, home written as `~`. */
export function cwdTail(cwd: string | undefined | null, segments = 2): string | null {
  const p = homeFolder(cwd ?? "").replace(/[\\/]+$/, "");
  if (!p) return null;
  if (p === "~") return "~";
  const parts = p.split(/[\\/]+/).filter(Boolean);
  if (!parts.length) return p.startsWith("/") ? "/" : null;
  return parts.slice(-segments).join("/");
}

/**
 * Builds the palette's Agent rows: sorted blocked → working → done → idle → offline, newest change
 * first inside a group, with the same title, age, computer chip and page badge as the sidebar.
 */
export function buildPaletteAgentEntries(
  agents: readonly Agent[],
  devices: Record<string, Device>,
  opts: { localHostId?: string | null; now?: number; pageNumberOf?: (a: Agent) => number | null } = {},
): PaletteAgentEntry[] {
  const now = opts.now ?? Date.now();
  const sorted = [...agents].sort(
    (x, y) => GROUP_RANK[listGroup(x, devices)] - GROUP_RANK[listGroup(y, devices)] || lastChange(y) - lastChange(x),
  );
  // Titles that repeat (several `zsh`) get their cwd tail so they stay distinguishable.
  const titleCount = new Map<string, number>();
  const rows = sorted.map((a) => {
    const { primary, secondary } = formatSidebarAgentRow(a, { showMachine: false });
    titleCount.set(primary, (titleCount.get(primary) ?? 0) + 1);
    return { a, primary, space: secondary };
  });
  return rows.map(({ a, primary, space }) => {
    const status = listGroup(a, devices);
    const statusLabel = PALETTE_STATUS_GROUP[status];
    const device = formatCompactDeviceBadge(a.deviceId, devices, opts.localHostId);
    const page = opts.pageNumberOf?.(a) ?? null;
    const tail = a.isShell || (titleCount.get(primary) ?? 0) > 1 ? cwdTail(a.cwd) : null;
    const meta: PaletteAgentMeta = {
      agentKey: a.key,
      harness: a.harness,
      isShell: Boolean(a.isShell),
      status,
      statusLabel,
      title: primary,
      ageLabel: shortAgo(lastChange(a), now),
      device,
      spaceName: space,
      pageLabel: page !== null && page > 0 ? `第${page}页` : null,
      cwdTail: tail,
    };
    const terms = [
      primary,
      space,
      device.label,
      device.fullLabel,
      devices[a.deviceId]?.name,
      a.harness,
      a.isShell ? "shell 终端" : null,
      a.cwd,
      homeFolder(a.cwd),
      statusLabel,
      status === "blocked" ? "需要你" : null,
      meta.pageLabel,
    ]
      .filter((v): v is string => Boolean(v))
      .join(" ");
    return { id: `agent:${a.key}`, group: statusLabel, meta, terms };
  });
}

/** Lower-cased words of a query; every word must match (`本机 zsh`, `运行中 codex`). */
export function paletteQueryWords(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean);
}

export function paletteMatches(haystack: string, words: readonly string[]): boolean {
  if (!words.length) return true;
  const h = haystack.toLowerCase();
  return words.every((w) => h.includes(w));
}

export interface FilterablePaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  terms?: string;
  kind?: "agent" | "tab" | "command";
}

/**
 * Rows the palette shows. `jump` keeps Agents (status groups) and open tabs only; `command` shows
 * everything, with recently run commands first when the query is empty.
 */
export function filterPaletteItems<T extends FilterablePaletteItem>(
  items: readonly T[],
  mode: "command" | "jump",
  query: string,
  recent: readonly string[] = [],
): T[] {
  const pool = mode === "jump" ? items.filter((i) => i.kind === "agent" || i.kind === "tab") : [...items];
  const words = paletteQueryWords(query);
  if (words.length) return pool.filter((i) => paletteMatches(`${i.label} ${i.hint ?? ""} ${i.terms ?? ""}`, words));
  if (mode === "jump") return pool;
  const byId = new Map(items.map((i) => [i.id, i]));
  const head = recent
    .map((id) => byId.get(id))
    .filter((i): i is T => Boolean(i) && i!.kind !== "agent")
    .map((i) => ({ ...i, group: "最近", id: `recent:${i.id}` }));
  return [...head, ...pool];
}
