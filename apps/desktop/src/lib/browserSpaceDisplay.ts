import type { BrowserSpaceSummary } from "@herdr-pocket/protocol";
import type { BrowserPanelGovernanceSnapshot } from "./browserPanelHibernation";
import type { BrowserSpace } from "./browserSpaces";

/** Transparent memory-savings heuristic (MB) per hibernated Chromium/WebView space for overview display. */
export const ESTIMATED_HIBERNATED_SPACE_SAVINGS_MB = 90;

export interface HubSpaceEntryLike {
  hostId: string;
  hostName: string;
  isLocalHost: boolean;
  engineKind?: "native" | "ai" | "remote";
  nativeSpace?: BrowserSpace;
  space: BrowserSpaceSummary;
}

export interface SpaceLifecycleFlags {
  isHandoff: boolean;
  isWorking: boolean;
  isHibernated: boolean;
  isPinned: boolean;
  isAiTemp: boolean;
  isUserTakenOverAi: boolean;
  isActiveLive: boolean;
}

export interface BrowserHubGovernanceSummary {
  totalSpaces: number;
  totalPages: number;
  activeSpaces: number;
  hibernatedSpaces: number;
  aiTempSpaces: number;
  pinnedSpaces: number;
  handoffSpaces: number;
  workingSpaces: number;
  cleanableIdleAiSpaces: number;
  cleanableNativePanels: number;
  estimatedSavedMb: number;
}

/**
 * Returns true when a title/name looks like an opaque generated token, hash, or raw URL
 * (e.g. `m2miovoq`, `m2miovoq...`, `bs-2-a1b2`, `https://...`) rather than a human-readable title.
 */
export function isOpaqueTokenLabel(raw: string | undefined | null): boolean {
  const s = (raw ?? "").trim();
  if (!s) return true;
  if (/^(https?|file|about):/i.test(s)) return true;
  if (/^[a-z0-9]{6,}(?:\.{2,3}|…)?$/i.test(s) && /\d/.test(s) && /[a-z]/i.test(s)) return true;
  if (/^(?:bs|ai|w|ws|panel)[-:][a-z0-9:_-]{4,}$/i.test(s)) return true;
  if (/^[0-9a-f]{8,}$/i.test(s)) return true;
  return false;
}

/** Formats a URL into a clean, legible hostname (strips `www.`, handles `file:` / `about:blank`). */
export function formatReadableHost(rawUrl?: string): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed === "about:blank" || trimmed.startsWith("about:")) return "起始页";
  try {
    const u = new URL(trimmed);
    if (u.protocol === "file:") return "本地文件";
    const host = u.host.replace(/^www\./i, "");
    return host || trimmed;
  } catch {
    return isOpaqueTokenLabel(trimmed) ? "本地页面" : trimmed;
  }
}

/** Formats a concise readable path tail for secondary disambiguation without noisy query strings. */
function shortReadablePath(rawUrl?: string): string {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || !/^https?:\/\//i.test(trimmed)) return "";
  try {
    const u = new URL(trimmed);
    const cleaned = u.pathname.replace(/\/+$/, "");
    if (!cleaned || cleaned === "/") return "";
    const decoded = decodeURIComponent(cleaned);
    return decoded.length > 28 ? `${decoded.slice(0, 27)}…` : decoded;
  } catch {
    return "";
  }
}

/**
 * Produces legible primary title + secondary domain for browser space cards and Recently Closed items,
 * filtering out bare opaque tokens (`m2miovoq...`), raw URLs, and placeholder labels.
 */
export function formatSpaceDisplayTitle(opts: {
  spaceName?: string;
  pageTitle?: string;
  url?: string;
}): { title: string; domain: string; subtitle: string } {
  const domain = formatReadableHost(opts.url);
  const pathTail = shortReadablePath(opts.url);
  const cleanPageTitle = (opts.pageTitle ?? "").trim();
  const cleanSpaceName = (opts.spaceName ?? "").trim();

  const usableTitle = [cleanPageTitle, cleanSpaceName].find(
    (candidate) =>
      Boolean(candidate) &&
      candidate !== "新标签页" &&
      candidate !== opts.url &&
      !isOpaqueTokenLabel(candidate),
  );

  if (usableTitle) {
    return {
      title: usableTitle,
      domain: domain === "起始页" ? "" : domain,
      subtitle: domain === "起始页" ? "" : pathTail ? `${domain}${pathTail}` : domain,
    };
  }

  if (domain && domain !== "起始页") {
    return {
      title: domain,
      domain: pathTail ? `${domain}${pathTail}` : "",
      subtitle: pathTail ? `${domain}${pathTail}` : domain,
    };
  }

  const fallbackName = cleanSpaceName && !isOpaqueTokenLabel(cleanSpaceName) ? cleanSpaceName : "空白标签页";
  return { title: fallbackName, domain: "", subtitle: "" };
}

/** Single-source-of-truth classification of a space card's lifecycle & governance state. */
export function classifySpaceLifecycle(
  entry: HubSpaceEntryLike,
  gov?: BrowserPanelGovernanceSnapshot,
): SpaceLifecycleFlags {
  const { space, engineKind, nativeSpace } = entry;
  const isPinned = Boolean(space.pinned || nativeSpace?.pinned);
  const isHandoff = space.ownership === "agentHandoff";

  let isHibernated = Boolean(space.hibernated);
  if (!isHibernated && engineKind === "native" && gov) {
    const counts = gov.bySpaceId[space.id];
    if (counts && counts.totalTabs > 0 && counts.openCount === 0 && counts.hibernatedCount > 0) {
      isHibernated = true;
    }
  }

  const isWorking = !isHibernated && space.ownership === "agentWorking";
  const isUserTakenOverAi = !isHibernated && space.ownership === "user" && space.kind === "ai";
  const isAiOwned =
    space.owner === "ai" ||
    (space.owner !== "user" && (space.kind === "ai" || Boolean(space.profileId?.startsWith("ephemeral"))));
  const isAiTemp = isAiOwned && space.ownership !== "user" && !isPinned;
  const isActiveLive = !isHibernated;

  return {
    isHandoff,
    isWorking,
    isHibernated,
    isPinned,
    isAiTemp,
    isUserTakenOverAi,
    isActiveLive,
  };
}

/** Computes aggregate counts & cleanable space totals for the Browser Hub governance strip. */
export function computeBrowserHubSummary(
  entries: readonly HubSpaceEntryLike[],
  gov?: BrowserPanelGovernanceSnapshot,
  cleanableNativePanels = 0,
): BrowserHubGovernanceSummary {
  let totalPages = 0;
  let activeSpaces = 0;
  let hibernatedSpaces = 0;
  let aiTempSpaces = 0;
  let pinnedSpaces = 0;
  let handoffSpaces = 0;
  let workingSpaces = 0;
  let cleanableIdleAiSpaces = 0;

  for (const entry of entries) {
    totalPages += entry.space.pages.length;
    const flags = classifySpaceLifecycle(entry, gov);
    if (flags.isHibernated) hibernatedSpaces += 1;
    else activeSpaces += 1;
    if (flags.isAiTemp) aiTempSpaces += 1;
    if (flags.isPinned) pinnedSpaces += 1;
    if (flags.isHandoff) handoffSpaces += 1;
    if (flags.isWorking) workingSpaces += 1;

    // Unpinned, non-user, non-handoff AI/remote spaces are eligible for 1-click idle cleanup.
    if (
      entry.engineKind !== "native" &&
      !flags.isPinned &&
      !flags.isHandoff &&
      entry.space.ownership !== "user" &&
      entry.space.owner !== "user"
    ) {
      cleanableIdleAiSpaces += 1;
    }
  }

  return {
    totalSpaces: entries.length,
    totalPages,
    activeSpaces,
    hibernatedSpaces,
    aiTempSpaces,
    pinnedSpaces,
    handoffSpaces,
    workingSpaces,
    cleanableIdleAiSpaces,
    cleanableNativePanels,
    estimatedSavedMb: hibernatedSpaces * ESTIMATED_HIBERNATED_SPACE_SAVINGS_MB,
  };
}
