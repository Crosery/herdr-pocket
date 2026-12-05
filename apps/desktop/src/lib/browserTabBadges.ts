/**
 * Pure TypeScript helpers for Browser Tab Index Badges (`1..6` + `+N` overflow)
 * and deduplicated desktop topbar browser space/page counts.
 *
 * Zero React or DOM globals required at import time so Node unit and fuzz
 * tests can import this module directly.
 */

export interface BrowserTabBadgeInput {
  label?: string;
  title?: string;
  url?: string;
  active?: boolean;
}

export interface BrowserTabBadgeItem {
  index: number;
  label: string;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserTabBadgeModel {
  visible: BrowserTabBadgeItem[];
  overflowCount: number;
  activeIndex: number;
  total: number;
}

export interface BrowserTopbarSummary {
  totalSpaces: number;
  totalPages: number;
  running: number;
  handoff: number;
}

export interface BrowserTopbarSummaryOptions {
  /** Online host IDs: remote spaces/portals on offline hosts are excluded unless held open in an active tab. */
  onlineHostIds?: ReadonlySet<string> | null;
  /** Canonical `${hostId}:${spaceId}` tombstones for recently deleted spaces. */
  deletedSpaceKeys?: ReadonlySet<string> | null;
  /**
   * Hosts whose `browser.status` (`hubSpacesByHost[hostId]`) has already responded authoritatively.
   * Standalone `portalItems` on a polled host that are absent from `hubSpacesByHost[hostId]` are
   * stale/zombie portals and are excluded so the topbar badge never diverges from BrowserSpacesHub.
   */
  polledHostIds?: ReadonlySet<string> | null;
}

/**
 * Safely reads the optional `aiBrowserPages` array from a `PortalItem`-like record
 * without requiring cross-branch protocol edits to already be merged.
 */
export function readPortalAiBrowserPages(item: unknown): BrowserTabBadgeInput[] {
  if (!item || typeof item !== "object") return [];
  const raw = (item as { aiBrowserPages?: unknown }).aiBrowserPages;
  if (!Array.isArray(raw)) return [];
  const out: BrowserTabBadgeInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const p = entry as BrowserTabBadgeInput;
    out.push({
      label: typeof p.label === "string" ? p.label : undefined,
      title: typeof p.title === "string" ? p.title : undefined,
      url: typeof p.url === "string" ? p.url : undefined,
      active: Boolean(p.active),
    });
  }
  return out;
}

/**
 * Maps an ordered page list into 1-based tab badge items (`1..maxVisible`) with
 * overflow count and 1-based active page index.
 */
export function buildBrowserTabBadgeItems(
  pages: ReadonlyArray<BrowserTabBadgeInput> | null | undefined,
  maxVisible = 6,
): BrowserTabBadgeModel {
  if (!Array.isArray(pages) || pages.length === 0) {
    return { visible: [], overflowCount: 0, activeIndex: 0, total: 0 };
  }

  const cap =
    typeof maxVisible === "number" && Number.isFinite(maxVisible) && maxVisible >= 1
      ? Math.floor(maxVisible)
      : 6;

  let activeIndex = 0;
  const normalized: BrowserTabBadgeItem[] = pages.map((page, idx) => {
    const oneBased = idx + 1;
    const isActive = Boolean(page?.active);
    if (isActive && activeIndex === 0) {
      activeIndex = oneBased;
    }
    const rawLabel = typeof page?.label === "string" ? page.label.trim() : "";
    return {
      index: oneBased,
      label: rawLabel || `p${oneBased}`,
      title: typeof page?.title === "string" ? page.title : "",
      url: typeof page?.url === "string" ? page.url : "",
      active: isActive,
    };
  });

  if (activeIndex === 0 && normalized.length > 0) {
    activeIndex = 1;
  }

  const visible = normalized.slice(0, cap);
  const overflowCount = Math.max(0, normalized.length - visible.length);

  return {
    visible,
    overflowCount,
    activeIndex,
    total: normalized.length,
  };
}

function collectOpenBrowserRecords(
  node: unknown,
  fallbackId: string,
  out: Array<{ record: Record<string, unknown>; fallbackId: string }>,
): void {
  if (!node || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  const ownId = typeof obj.id === "string" && obj.id.trim() ? obj.id.trim() : fallbackId;

  // ShellTab with nested split tree -> walk split.root exclusively (matches tabLeaves semantics).
  const split = obj.split;
  if (split && typeof split === "object" && "root" in split && (split as { root?: unknown }).root) {
    collectOpenBrowserRecords((split as { root: unknown }).root, ownId, out);
    return;
  }

  // SplitBranchNode -> recurse into children.
  if (obj.type === "split" && Array.isArray(obj.children)) {
    for (const child of obj.children) {
      collectOpenBrowserRecords(child, ownId, out);
    }
    return;
  }

  // SplitLeafNode -> inspect leaf.content.
  if (obj.type === "leaf" && obj.content && typeof obj.content === "object") {
    const content = obj.content as Record<string, unknown>;
    const contentWebId = typeof content.webId === "string" && content.webId.trim() ? content.webId.trim() : "";
    out.push({ record: content, fallbackId: contentWebId || ownId });
    return;
  }

  // Flat ShellTab or PaneContent leaf object.
  if (obj.kind === "ai-browser" || obj.kind === "web") {
    const webId = typeof obj.webId === "string" && obj.webId.trim() ? obj.webId.trim() : "";
    out.push({ record: obj, fallbackId: ownId || webId });
  }
}

/**
 * Computes deduplicated top-right browser button summary across live remote
 * AI browser portals, cached Hub spaces, local native WKWebView spaces, and
 * optionally open workbench shell tabs / split leaves.
 *
 * Live portal items take ownership precedence over stale Hub cache entries for
 * the same `${hostId}:${spaceId}` key. Displaying the same browser space across
 * multiple workspaces or split panes deduplicates strictly to 1 space.
 */
export function countBrowserTopbarSummary(
  portalItems: ReadonlyArray<Record<string, unknown>> | null | undefined,
  hubSpacesByHost: Record<string, ReadonlyArray<Record<string, unknown>>> | null | undefined,
  nativeSpaces: ReadonlyArray<Record<string, unknown>> | null | undefined,
  openShellTabs?: ReadonlyArray<unknown> | null,
  options?: BrowserTopbarSummaryOptions | null,
): BrowserTopbarSummary {
  const onlineHostIds = options?.onlineHostIds ?? null;
  const deletedSpaceKeys = options?.deletedSpaceKeys ?? null;
  const polledHostIds = options?.polledHostIds ?? null;
  const remoteByKey = new Map<string, { ownership: string; pageCount: number }>();

  // 1. Seed from Hub cached spaces per host
  if (hubSpacesByHost && typeof hubSpacesByHost === "object") {
    for (const [hostId, list] of Object.entries(hubSpacesByHost)) {
      if (!hostId || !Array.isArray(list)) continue;
      if (onlineHostIds && !onlineHostIds.has(hostId)) continue;
      for (const sp of list) {
        if (!sp || typeof sp !== "object") continue;
        const spaceId = typeof sp.id === "string" ? sp.id.trim() : "";
        if (!spaceId) continue;
        const key = `${hostId}:${spaceId}`;
        if (deletedSpaceKeys?.has(key)) continue;
        const ownership = typeof sp.ownership === "string" ? sp.ownership : "user";
        const pages = Array.isArray(sp.pages)
          ? sp.pages.length
          : Array.isArray(sp.tabs)
            ? sp.tabs.length
            : 1;
        remoteByKey.set(key, {
          ownership,
          pageCount: Math.max(0, pages),
        });
      }
    }
  }

  // 2. Overlay live AI browser portals (live ownership & aiBrowserPages win over stale cache)
  if (Array.isArray(portalItems)) {
    for (const item of portalItems) {
      if (!item || typeof item !== "object") continue;
      const spaceId =
        typeof item.aiBrowserSpaceId === "string" ? item.aiBrowserSpaceId.trim() : "";
      if (!spaceId) continue;
      const hostId = typeof item.hostId === "string" ? item.hostId.trim() : "";
      if (onlineHostIds && hostId && !onlineHostIds.has(hostId)) continue;
      const key = `${hostId}:${spaceId}`;
      if (deletedSpaceKeys?.has(key)) continue;
      const existing = remoteByKey.get(key);
      // When Hub authority tracking (`polledHostIds`) is active, standalone portals absent from
      // `hubSpacesByHost` cannot fabricate phantom topbar counts for any host whose `browser.status`
      // has already been polled (or seeded in `hubSpacesByHost`).
      const hostAuthoritative = Boolean(
        polledHostIds &&
          (!hostId ||
            polledHostIds.has(hostId) ||
            (hubSpacesByHost != null &&
              Object.prototype.hasOwnProperty.call(hubSpacesByHost, hostId))),
      );
      if (hostAuthoritative && !existing) continue;
      const ownership =
        typeof item.aiBrowserOwnership === "string"
          ? item.aiBrowserOwnership
          : (existing?.ownership ?? "user");
      const rawPages = item.aiBrowserPages;
      const pageCount = Array.isArray(rawPages)
        ? rawPages.length
        : (existing?.pageCount ?? 1);
      remoteByKey.set(key, {
        ownership,
        pageCount: Math.max(0, pageCount),
      });
    }
  }

  // 3. Deduplicate local native browser spaces
  const nativeById = new Map<string, { ownership: string; pageCount: number }>();
  if (Array.isArray(nativeSpaces)) {
    for (const sp of nativeSpaces) {
      if (!sp || typeof sp !== "object") continue;
      const id = typeof sp.id === "string" ? sp.id.trim() : "";
      if (!id) continue;
      const ownership = typeof sp.ownership === "string" ? sp.ownership : "user";
      const pageCount = Array.isArray(sp.tabs)
        ? sp.tabs.length
        : Array.isArray(sp.pages)
          ? sp.pages.length
          : 0;
      nativeById.set(id, {
        ownership,
        pageCount: Math.max(0, pageCount),
      });
    }
  }

  // 4. Fold open workbench browser tabs & split leaves (strict 1:1 canonical dedup)
  if (Array.isArray(openShellTabs)) {
    const leaves: Array<{ record: Record<string, unknown>; fallbackId: string }> = [];
    for (const tab of openShellTabs) {
      collectOpenBrowserRecords(tab, "", leaves);
    }
    for (const { record, fallbackId } of leaves) {
      if (record.kind === "ai-browser") {
        const spaceId = typeof record.spaceId === "string" ? record.spaceId.trim() : "";
        if (!spaceId) continue;
        const hostId = typeof record.hostId === "string" ? record.hostId.trim() : "";
        const key = `${hostId}:${spaceId}`;
        if (deletedSpaceKeys?.has(key)) continue;
        if (!remoteByKey.has(key)) {
          remoteByKey.set(key, { ownership: "user", pageCount: 1 });
        }
      } else if (record.kind === "web") {
        const browserSpaceId =
          typeof record.browserSpaceId === "string" ? record.browserSpaceId.trim() : "";
        const fallbackKey =
          browserSpaceId ||
          (fallbackId
            ? `web:${fallbackId}`
            : typeof record.url === "string" && record.url.trim()
              ? `web:${record.url.trim()}`
              : "");
        if (!fallbackKey) continue;
        if (!nativeById.has(fallbackKey)) {
          nativeById.set(fallbackKey, { ownership: "user", pageCount: 1 });
        }
      }
    }
  }

  let totalSpaces = 0;
  let totalPages = 0;
  let running = 0;
  let handoff = 0;

  const tally = (entry: { ownership: string; pageCount: number }) => {
    totalSpaces += 1;
    totalPages += entry.pageCount;
    if (entry.ownership === "agentWorking" || entry.ownership === "agentHandoff") {
      running += 1;
    }
    if (entry.ownership === "agentHandoff") {
      handoff += 1;
    }
  };

  for (const entry of remoteByKey.values()) tally(entry);
  for (const entry of nativeById.values()) tally(entry);

  return { totalSpaces, totalPages, running, handoff };
}

export interface NormalizedBrowserPage {
  label: string;
  title: string;
  url: string;
  active: boolean;
}

/**
 * Resolves the authoritative page list and active page for an AI Browser pane.
 *
 * Live `portalPages` / `portalActiveLabel` pushed synchronously over the portal
 * stream MUST take precedence over stale polled `space.pages` (`browser.status`),
 * so clicking a `target="_blank"` popup never leaves desktop effects targeting
 * the previous opener tab (`p1`) while `portalItem.url` already switched to `p2`.
 */
export function resolveActiveBrowserPages(input: {
  portalPages?: ReadonlyArray<BrowserTabBadgeInput> | null;
  portalActiveLabel?: string | null;
  spacePages?: ReadonlyArray<BrowserTabBadgeInput> | null;
  cachedPages?: ReadonlyArray<BrowserTabBadgeInput> | null;
}): {
  pages: NormalizedBrowserPage[];
  activePage: NormalizedBrowserPage | null;
} {
  const cleanLiveLabel =
    typeof input.portalActiveLabel === "string" && input.portalActiveLabel.trim()
      ? input.portalActiveLabel.trim()
      : null;

  const normalize = (list: ReadonlyArray<BrowserTabBadgeInput>): NormalizedBrowserPage[] =>
    list.map((p, idx) => ({
      label: typeof p.label === "string" && p.label.trim() ? p.label.trim() : `p${idx + 1}`,
      title: typeof p.title === "string" ? p.title : "",
      url: typeof p.url === "string" ? p.url : "",
      active: Boolean(p.active),
    }));

  let base: NormalizedBrowserPage[] = [];
  if (Array.isArray(input.portalPages) && input.portalPages.length > 0) {
    base = normalize(input.portalPages);
  } else if (Array.isArray(input.spacePages) && input.spacePages.length > 0) {
    base = normalize(input.spacePages);
  } else if (Array.isArray(input.cachedPages) && input.cachedPages.length > 0) {
    base = normalize(input.cachedPages);
  }

  if (base.length === 0) {
    return { pages: [], activePage: null };
  }

  if (cleanLiveLabel && base.some((p) => p.label === cleanLiveLabel)) {
    base = base.map((p) => ({ ...p, active: p.label === cleanLiveLabel }));
  }

  const activePage = base.find((p) => p.active) ?? base[0] ?? null;
  return { pages: base, activePage };
}

/**
 * Decides whether the desktop pane should dispatch a per-site `prefers-color-scheme`
 * override (`Emulation.setEmulatedMedia` + guest script).
 *
 * Skips default no-op `"match"` unless reverting a previously applied explicit
 * `"light"` / `"dark"` override, and deduplicates identical `(page, url, scheme, navSeq)`
 * dispatches to eliminate `browser.act` storms during navigation/popup bursts.
 */
export function shouldDispatchSiteColorSchemeSync(input: {
  scheme: "match" | "light" | "dark";
  pageLabel: string;
  url: string;
  navSeq: number;
  hadOverride: boolean;
  lastDispatchedKey: string;
}): {
  shouldDispatch: boolean;
  nextHadOverride: boolean;
  nextDispatchedKey: string;
} {
  const key = `${input.pageLabel}\0${input.url}\0${input.scheme}\0${input.navSeq}`;
  if (input.scheme === "match") {
    if (!input.hadOverride) {
      return {
        shouldDispatch: false,
        nextHadOverride: false,
        nextDispatchedKey: input.lastDispatchedKey,
      };
    }
    return {
      shouldDispatch: true,
      nextHadOverride: false,
      nextDispatchedKey: key,
    };
  }
  if (input.lastDispatchedKey === key && input.hadOverride) {
    return {
      shouldDispatch: false,
      nextHadOverride: true,
      nextDispatchedKey: key,
    };
  }
  return {
    shouldDispatch: true,
    nextHadOverride: true,
    nextDispatchedKey: key,
  };
}
