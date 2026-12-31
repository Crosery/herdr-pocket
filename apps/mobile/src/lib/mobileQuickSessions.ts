import type { Agent, AgentStatus, Device } from "@herdr-pocket/protocol";
import { agentSpace, agentTitle } from "./format.ts";
import { isAgentCompleted } from "./mobileProjectLocator.ts";
import {
  isMobileAgentHiddenInSpaceCatalog,
  resolveMobileAgentSpace,
  type SpaceInfoLike,
} from "./mobileSpaceDelete.ts";

function resolveAgentStatus(a: { status: AgentStatus; errored?: boolean; subagentsWorking?: number }): AgentStatus {
  if (a.errored || a.status === "blocked") return "blocked";
  if (a.status === "working" || (a.subagentsWorking ?? 0) > 0) return "working";
  return a.status;
}

/** Default maximum compact capsules rendered in the mobile quick-session strip. */
export const MOBILE_QUICK_SESSIONS_DEFAULT_MAX_ITEMS = 5;
/** Maximum recently opened agent keys persisted per server in mobile settings. */
export const MOBILE_RECENT_AGENTS_MAX = 8;
/** Maximum pinned agent keys persisted per server in mobile settings. */
export const MOBILE_PINNED_AGENTS_MAX = 6;
/** Auto-fold quiet (`idle` / `offline`) groups once total in-scope sessions reach this count and active work exists. */
export const MOBILE_AUTO_FOLD_AGENT_THRESHOLD = 12;

export type QuickSessionSource = "remote" | "pinned" | "recent";
export type QuickSessionBadge = "电脑正在看" | "置顶" | "最近";
export type QuickSessionShortBadge = "电脑" | "置顶" | "最近";
export type MobileAgentQuickFilter = AgentStatus | "active" | null;
export type MobileAgentGroupKey = "blocked" | "working" | "done" | "idle" | "offline";

/** Sanitizes a persisted or patched quick filter value (only known status/active keys allowed). */
export function normalizeMobileAgentQuickFilter(raw: unknown): MobileAgentQuickFilter {
  if (
    raw === "active" ||
    raw === "blocked" ||
    raw === "working" ||
    raw === "done" ||
    raw === "idle" ||
    raw === "unknown"
  ) {
    return raw;
  }
  return null;
}

export interface QuickSessionItem {
  key: string;
  agent: Agent;
  title: string;
  space: string | null;
  deviceName: string;
  online: boolean;
  source: QuickSessionSource;
  badge: QuickSessionBadge;
  shortBadge: QuickSessionShortBadge;
  pinned: boolean;
}

export interface BuildMobileQuickSessionsInput {
  agentsByHost: Record<string, readonly Agent[]>;
  devices: Record<string, Pick<Device, "id" | "name" | "online">>;
  recentAgentKeys: readonly string[];
  pinnedAgentKeys: readonly string[];
  remoteFocusAgentKey?: string | null;
  showShells?: boolean;
  /** Default false so offline-host agents are filtered out of quick-resume strips. */
  includeOffline?: boolean;
  maxItems?: number;
  /** Optional per-host `spaces.list` lookup so closing/confirmed spaces and spaced-slash names stay aligned. */
  getSpaces?: (hostId: string) => readonly SpaceInfoLike[] | undefined;
  /** Runtime close scope token for filtering spaces closing or recently confirmed closed. */
  scopeToken?: string;
}

/** Sanitizes a persisted or patched key list: trims, removes empties/duplicates, caps length. */
export function normalizeAgentKeyList(raw: unknown, max: number): string[] {
  if (!Array.isArray(raw) || max <= 0) return [];
  const limit = Math.max(0, Math.trunc(max));
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
    if (out.length >= limit) break;
  }
  return out;
}

/** Inserts `key` at the head of the recent list (MRU order), deduplicating and capping to `max`. */
export function pushRecentAgentKey(
  list: readonly string[],
  key: string,
  max = MOBILE_RECENT_AGENTS_MAX,
): string[] {
  const limit = Math.max(0, Math.trunc(max));
  const clean = typeof key === "string" ? key.trim() : "";
  const normalized = normalizeAgentKeyList(list, limit);
  if (!clean || limit === 0) return normalized;
  return [clean, ...normalized.filter((item) => item !== clean)].slice(0, limit);
}

/** Toggles `key` in the pinned list (preserving pin order) while capping total pins to `max`. */
export function togglePinnedAgentKey(
  list: readonly string[],
  key: string,
  max = MOBILE_PINNED_AGENTS_MAX,
): string[] {
  const limit = Math.max(0, Math.trunc(max));
  const clean = typeof key === "string" ? key.trim() : "";
  const normalized = normalizeAgentKeyList(list, limit);
  if (!clean || limit === 0) return normalized;
  if (normalized.includes(clean)) {
    return normalized.filter((item) => item !== clean);
  }
  const appended = [...normalized, clean];
  return appended.length > limit ? appended.slice(appended.length - limit) : appended;
}

/** Filters out dormant, exited-to-shell, or hidden-shell agents that should not appear in quick resume. */
export function isQuickSessionEligibleAgent(agent: Agent, showShells: boolean): boolean {
  const extended = agent as Agent & { dormant?: boolean; exitedToShell?: boolean };
  if (extended.dormant === true) return false;
  if (extended.exitedToShell === true) return false;
  if (agent.isShell && !showShells) return false;
  return true;
}

function toQuickSessionItem(
  agent: Agent,
  device: Pick<Device, "id" | "name" | "online"> | undefined,
  source: QuickSessionSource,
  pinned: boolean,
  hostSpaces?: readonly SpaceInfoLike[],
): QuickSessionItem {
  const title = agentTitle(agent);
  const rawSpace = resolveMobileAgentSpace(agent, hostSpaces) ?? agentSpace(agent);
  const space = rawSpace && rawSpace !== title ? rawSpace : null;
  const badge: QuickSessionBadge =
    source === "remote" ? "电脑正在看" : source === "pinned" ? "置顶" : "最近";
  const shortBadge: QuickSessionShortBadge =
    source === "remote" ? "电脑" : source === "pinned" ? "置顶" : "最近";
  return {
    key: agent.key,
    agent,
    title,
    space,
    deviceName: device?.name?.trim() || agent.deviceId,
    online: Boolean(device?.online),
    source,
    badge,
    shortBadge,
    pinned,
  };
}

/**
 * Deterministically builds the deduplicated quick-resume list for mobile:
 * 1) Desktop remote focus (`remoteFocusAgentKey`, badge: `"电脑正在看"`)
 * 2) User pinned sessions (`pinnedAgentKeys`, pin order, badge: `"置顶"`)
 * 3) Recently opened sessions (`recentAgentKeys`, MRU order, badge: `"最近"`)
 */
export function buildMobileQuickSessions(input: BuildMobileQuickSessionsInput): QuickSessionItem[] {
  const showShells = Boolean(input.showShells);
  const includeOffline = Boolean(input.includeOffline);
  const maxItems =
    typeof input.maxItems === "number" && Number.isFinite(input.maxItems)
      ? Math.max(0, Math.trunc(input.maxItems))
      : MOBILE_QUICK_SESSIONS_DEFAULT_MAX_ITEMS;
  if (maxItems === 0) return [];

  const devices = input.devices ?? {};
  const agentsByHost = input.agentsByHost ?? {};
  const eligibleByKey = new Map<string, Agent>();

  for (const list of Object.values(agentsByHost)) {
    if (!Array.isArray(list)) continue;
    for (const agent of list) {
      if (!agent || typeof agent.key !== "string" || !agent.key) continue;
      if (!isQuickSessionEligibleAgent(agent, showShells)) continue;
      if (isMobileAgentHiddenInSpaceCatalog(agent, input.getSpaces, input.scopeToken)) continue;
      const hostOnline = Boolean(devices[agent.deviceId]?.online);
      if (!includeOffline && !hostOnline) continue;
      eligibleByKey.set(agent.key, agent);
    }
  }

  if (eligibleByKey.size === 0) return [];

  const pinnedKeys = normalizeAgentKeyList(input.pinnedAgentKeys, MOBILE_PINNED_AGENTS_MAX);
  const recentKeys = normalizeAgentKeyList(input.recentAgentKeys, MOBILE_RECENT_AGENTS_MAX);
  const pinnedSet = new Set(pinnedKeys);
  const seen = new Set<string>();
  const result: QuickSessionItem[] = [];

  const pushCandidate = (key: string | null | undefined, source: QuickSessionSource) => {
    if (result.length >= maxItems || typeof key !== "string") return;
    const clean = key.trim();
    if (!clean || seen.has(clean)) return;
    const agent = eligibleByKey.get(clean);
    if (!agent) return;
    seen.add(clean);
    result.push(toQuickSessionItem(agent, devices[agent.deviceId], source, pinnedSet.has(clean), input.getSpaces?.(agent.deviceId)));
  };

  pushCandidate(input.remoteFocusAgentKey, "remote");
  for (const key of pinnedKeys) pushCandidate(key, "pinned");
  for (const key of recentKeys) pushCandidate(key, "recent");

  return result;
}

/**
 * Picks at most 1 restrained quick-resume item for the default Home screen:
 * only surfaces an online desktop-focused (`remote`) or user-`pinned` session so Home
 * stays uncluttered when browsing casually.
 */
export function pickHomeQuickResumeSession(items: readonly QuickSessionItem[]): QuickSessionItem | null {
  for (const item of items) {
    if (item.online && (item.source === "remote" || item.source === "pinned")) {
      return item;
    }
  }
  return null;
}

/** Matches an agent against the 1-tap Agents list filter (`all` / `active` / `blocked` / status). */
export function matchesMobileAgentQuickFilter(
  agent: Agent,
  online: boolean,
  filter: MobileAgentQuickFilter,
): boolean {
  if (!filter) return true;
  if (!online) return false;
  if (filter === "done") return isAgentCompleted(agent, online);
  const st = resolveAgentStatus(agent);
  if (filter === "active") return st === "blocked" || st === "working";
  if (filter === "idle") return st === "idle" || st === "unknown";
  return st === filter;
}

/**
 * Determines whether a status group in the Agents list should render folded:
 * - Always expanded while searching or filtering (`!canFold`).
 * - Respects explicit persisted folds (`explicitlyFoldedGroups`).
 * - Auto-folds `idle` and `offline` when total in-scope sessions >= 12 AND active work
 *   (`blocked + working > 0`) exists, unless the user tapped to expand it in this session.
 * - Small lists (< 12 sessions) stay 100% expanded by default.
 */
export function isAgentStatusGroupFolded(input: {
  groupKey: MobileAgentGroupKey;
  canFold: boolean;
  totalInScope: number;
  activeCount: number;
  explicitlyFoldedGroups: readonly string[];
  manuallyExpandedGroups: ReadonlySet<string>;
}): boolean {
  if (!input.canFold) return false;
  if (input.explicitlyFoldedGroups.includes(input.groupKey)) return true;
  if (input.groupKey !== "idle" && input.groupKey !== "offline") return false;
  if (input.manuallyExpandedGroups.has(input.groupKey)) return false;
  return input.totalInScope >= MOBILE_AUTO_FOLD_AGENT_THRESHOLD && input.activeCount > 0;
}
