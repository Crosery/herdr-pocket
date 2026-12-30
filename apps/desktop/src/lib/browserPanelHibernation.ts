/**
 * Desktop native browser panel LRU hibernation, memory-pressure reclamation,
 * orphan panel reaping, and browser-space duplicate-page governance.
 *
 * Keeps WKWebView / WebView2 RSS bounded under 64+ open tabs while preserving
 * each tab's URL, title, and scroll coordinates for instant restore on return.
 */
import { browserListPanels } from "./bridge";
import { logger } from "./log";
import { native } from "./native";
import { createStore } from "./store";

/** Steady-state cap of simultaneously live native browser panels before hibernating oldest inactive panels. */
export const NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT = 12;
/** Maximum inactive unpinned native panels kept during soft OS/telemetry memory pressure. */
export const NATIVE_BROWSER_MEMORY_PRESSURE_SOFT_KEEP = 2;
/** Maximum inactive unpinned native panels kept during hard/critical memory pressure. */
export const NATIVE_BROWSER_MEMORY_PRESSURE_HARD_KEEP = 0;
/** Background inactive idle duration (10 min) after which an unpinned native panel auto-hibernates. */
export const NATIVE_BROWSER_IDLE_HIBERNATE_MS = 10 * 60_000;
/** Periodic background sweep interval (60s) for idle panel hibernation. */
const IDLE_SWEEP_INTERVAL_MS = 60_000;

export type PanelHibernationReason =
  | "lru_cap"
  | "idle_ttl"
  | "memory_pressure_soft"
  | "memory_pressure_hard"
  | "manual_cleanup"
  | "native_evicted";

export interface TrackedBrowserPanel {
  id: string;
  spaceId?: string;
  url: string;
  title: string;
  scrollX: number;
  scrollY: number;
  lastUsedSeq: number;
  lastUsedAt: number;
  active: boolean;
  pinned: boolean;
  live: boolean;
  hibernated: boolean;
  hibernationReason?: PanelHibernationReason;
}

export interface BrowserPanelRestoreContext {
  id: string;
  url: string;
  title: string;
  scrollX: number;
  scrollY: number;
}

export interface BrowserSpaceGovernanceCounts {
  openCount: number;
  hibernatedCount: number;
  totalTabs: number;
  duplicateTabsCount: number;
}

export interface BrowserPanelGovernanceSnapshot {
  activeLiveCount: number;
  hibernatedCount: number;
  bySpaceId: Record<string, BrowserSpaceGovernanceCounts>;
  rev: number;
}

export interface BrowserCleanupSummary {
  hibernatedCount: number;
  deduplicatedCount: number;
  orphansClosedCount: number;
  remainingActiveCount: number;
}

const PANEL_CLOSED_PATTERNS: readonly RegExp[] = [
  /这个浏览器页面已经关闭/,
  /browser panel.*closed/i,
  /webview.*closed/i,
  /panel.*not found/i,
];

/** Returns true when `err` indicates the underlying native browser panel was closed or hibernated. */
export function isBrowserPanelClosedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : String(err ?? "");
  return PANEL_CLOSED_PATTERNS.some((re) => re.test(msg));
}

/** Returns true when a panel id belongs to an isolated HTML preview surface (never reaped as a normal browser tab orphan). */
export function isIsolatedHtmlPanelId(id: string): boolean {
  return id.startsWith("html:") || id.startsWith("html-preview");
}

/**
 * Normalizes an `http(s)` URL for duplicate-page matching inside a browser space.
 * Returns `null` for blank/special URLs (`about:blank`, `file://`, invalid URLs) so they are never merged.
 */
export function normalizeReusableBrowserUrl(rawUrl: string | undefined | null): string | null {
  const trimmed = (rawUrl ?? "").trim();
  if (!trimmed || trimmed === "about:blank") return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    const host = u.host.toLowerCase();
    const path = u.pathname.length > 1 ? u.pathname.replace(/\/+$/, "") : "/";
    return `${u.protocol.toLowerCase()}//${host}${path}${u.search}`;
  } catch {
    return null;
  }
}

export interface SpaceTabLike {
  id: string;
  url: string;
  title?: string;
  pinned?: boolean;
}

/** Finds an existing tab in the same browser space that already points to the same normalized URL. */
export function findDuplicateSpaceTab<T extends SpaceTabLike>(
  tabs: readonly T[],
  targetUrl: string,
  opts?: { excludeTabId?: string },
): T | null {
  const targetNorm = normalizeReusableBrowserUrl(targetUrl);
  if (!targetNorm) return null;
  for (const t of tabs) {
    if (opts?.excludeTabId && t.id === opts.excludeTabId) continue;
    const norm = normalizeReusableBrowserUrl(t.url);
    if (norm && norm === targetNorm) return t;
  }
  return null;
}

/** Returns duplicate tab IDs to close inside a single space while preserving active, pinned, or first-seen tabs. */
export function planDuplicateTabCleanupIds(
  tabs: readonly SpaceTabLike[],
  activeTabId: string,
): string[] {
  const keptByNorm = new Map<string, SpaceTabLike>();
  const toClose: string[] = [];

  // Pass 1: anchor active and pinned tabs first so they are never closed in favor of an inactive duplicate.
  for (const t of tabs) {
    if (t.id !== activeTabId && !t.pinned) continue;
    const norm = normalizeReusableBrowserUrl(t.url);
    if (norm && !keptByNorm.has(norm)) {
      keptByNorm.set(norm, t);
    }
  }
  // Pass 2: walk remaining tabs; keep first unique normalized URL and mark duplicates for closure.
  for (const t of tabs) {
    if (t.id === activeTabId || t.pinned) continue;
    const norm = normalizeReusableBrowserUrl(t.url);
    if (!norm) continue;
    const keeper = keptByNorm.get(norm);
    if (!keeper) {
      keptByNorm.set(norm, t);
    } else if (keeper.id !== t.id) {
      toClose.push(t.id);
    }
  }
  return toClose;
}

/** Identifies open native browser panel IDs that no longer belong to any registered browser space or isolated HTML preview. */
export function findOrphanNativePanelIds(
  openNativePanelIds: readonly string[],
  knownSpacePanelIds: ReadonlySet<string>,
): string[] {
  const orphans: string[] = [];
  for (const id of openNativePanelIds) {
    if (!id || isIsolatedHtmlPanelId(id)) continue;
    if (!knownSpacePanelIds.has(id)) {
      orphans.push(id);
    }
  }
  return orphans;
}

/** Builds a safe guest JS snippet that restores a panel's scroll offset after waking from hibernation. */
export function buildScrollRestoreScript(scrollX: number, scrollY: number): string {
  const sx = Number.isFinite(scrollX) && scrollX > 0 ? Math.round(scrollX) : 0;
  const sy = Number.isFinite(scrollY) && scrollY > 0 ? Math.round(scrollY) : 0;
  return `(() => { try { window.scrollTo(${sx}, ${sy}); return true; } catch { return false; } })()`;
}

/** Deterministic LRU registry tracking native browser panel liveness, hibernation state, and restore context. */
export class BrowserPanelHibernationRegistry {
  private seq = 0;
  private readonly panels = new Map<string, TrackedBrowserPanel>();

  registerOrTouch(input: {
    id: string;
    spaceId?: string;
    url?: string;
    title?: string;
    active?: boolean;
    pinned?: boolean;
    live?: boolean;
    nowMs?: number;
  }): TrackedBrowserPanel {
    const now = input.nowMs ?? Date.now();
    const seq = ++this.seq;
    const prev = this.panels.get(input.id);
    const next: TrackedBrowserPanel = {
      id: input.id,
      spaceId: input.spaceId ?? prev?.spaceId,
      url: input.url ?? prev?.url ?? "about:blank",
      title: input.title ?? prev?.title ?? "",
      scrollX: prev?.scrollX ?? 0,
      scrollY: prev?.scrollY ?? 0,
      lastUsedSeq: seq,
      lastUsedAt: now,
      active: input.active ?? prev?.active ?? false,
      pinned: input.pinned ?? prev?.pinned ?? false,
      live: input.live ?? prev?.live ?? false,
      hibernated: input.live === true ? false : (prev?.hibernated ?? false),
      hibernationReason: input.live === true ? undefined : prev?.hibernationReason,
    };
    this.panels.set(input.id, next);
    return next;
  }

  markActive(id: string, active: boolean, nowMs = Date.now()): void {
    const prev = this.panels.get(id);
    if (!prev) return;
    prev.active = active;
    prev.lastUsedSeq = ++this.seq;
    prev.lastUsedAt = nowMs;
  }

  recordScrollContext(id: string, scrollX: number, scrollY: number): void {
    const prev = this.panels.get(id);
    if (!prev) return;
    if (Number.isFinite(scrollX) && scrollX >= 0) prev.scrollX = Math.round(scrollX);
    if (Number.isFinite(scrollY) && scrollY >= 0) prev.scrollY = Math.round(scrollY);
  }

  markHibernated(id: string, reason: PanelHibernationReason): void {
    const prev = this.panels.get(id);
    if (!prev) return;
    prev.live = false;
    prev.active = false;
    prev.hibernated = true;
    prev.hibernationReason = reason;
  }

  remove(id: string): void {
    this.panels.delete(id);
  }

  clear(): void {
    this.panels.clear();
    this.seq = 0;
  }

  get(id: string): TrackedBrowserPanel | undefined {
    return this.panels.get(id);
  }

  getRestoreContext(id: string): BrowserPanelRestoreContext | null {
    const p = this.panels.get(id);
    if (!p) return null;
    return { id: p.id, url: p.url, title: p.title, scrollX: p.scrollX, scrollY: p.scrollY };
  }

  all(): TrackedBrowserPanel[] {
    return Array.from(this.panels.values());
  }

  private evictableLiveCandidates(opts?: { spaceId?: string; excludeId?: string }): TrackedBrowserPanel[] {
    const list: TrackedBrowserPanel[] = [];
    for (const p of this.panels.values()) {
      if (!p.live || p.active || p.pinned) continue;
      if (isIsolatedHtmlPanelId(p.id)) continue;
      if (opts?.excludeId && p.id === opts.excludeId) continue;
      if (opts?.spaceId && p.spaceId !== opts.spaceId) continue;
      list.push(p);
    }
    list.sort((a, b) => a.lastUsedSeq - b.lastUsedSeq || a.id.localeCompare(b.id));
    return list;
  }

  /** Plans LRU evictions when live normal panels exceed `softLimit`. */
  planEvictionsForPoolCap(
    softLimit = NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT,
    excludeId?: string,
  ): string[] {
    let liveCount = 0;
    for (const p of this.panels.values()) {
      if (p.live && !isIsolatedHtmlPanelId(p.id)) liveCount += 1;
    }
    if (liveCount <= softLimit) return [];
    const need = liveCount - softLimit;
    return this.evictableLiveCandidates({ excludeId })
      .slice(0, need)
      .map((p) => p.id);
  }

  /** Plans evictions when OS or telemetry memory pressure fires (`soft` or `hard`). */
  planEvictionsForPressure(level: "soft" | "hard"): string[] {
    const keep =
      level === "hard"
        ? NATIVE_BROWSER_MEMORY_PRESSURE_HARD_KEEP
        : NATIVE_BROWSER_MEMORY_PRESSURE_SOFT_KEEP;
    const candidates = this.evictableLiveCandidates();
    if (candidates.length <= keep) return [];
    return candidates.slice(0, candidates.length - keep).map((p) => p.id);
  }

  /** Plans evictions for inactive unpinned panels idle longer than `idleTtlMs`. */
  planEvictionsForIdle(nowMs = Date.now(), idleTtlMs = NATIVE_BROWSER_IDLE_HIBERNATE_MS): string[] {
    const cutoff = nowMs - idleTtlMs;
    return this.evictableLiveCandidates()
      .filter((p) => p.lastUsedAt <= cutoff)
      .map((p) => p.id);
  }

  /** Plans evictions for manual 1-click cleanup (all inactive unpinned live panels in optional space). */
  planManualIdleEvictions(spaceId?: string): string[] {
    return this.evictableLiveCandidates({ spaceId }).map((p) => p.id);
  }
}

export const browserPanelHibernation = new BrowserPanelHibernationRegistry();

export const browserPanelGovStore = createStore<BrowserPanelGovernanceSnapshot>({
  activeLiveCount: 0,
  hibernatedCount: 0,
  bySpaceId: {},
  rev: 0,
});

export function useBrowserPanelGovernance(): BrowserPanelGovernanceSnapshot {
  return browserPanelGovStore.use((s) => s);
}

/** Recomputes live/hibernated/duplicate panel counters across all spaces for governance UI. */
export function refreshBrowserPanelGovernanceSnapshot(
  spaces?: ReadonlyArray<{ id: string; activeTabId: string; tabs: ReadonlyArray<SpaceTabLike> }>,
): BrowserPanelGovernanceSnapshot {
  const bySpaceId: Record<string, BrowserSpaceGovernanceCounts> = {};
  let activeLiveCount = 0;
  let hibernatedCount = 0;
  for (const p of browserPanelHibernation.all()) {
    if (isIsolatedHtmlPanelId(p.id)) continue;
    if (p.live) activeLiveCount += 1;
    else if (p.hibernated) hibernatedCount += 1;
  }
  if (spaces) {
    for (const sp of spaces) {
      let openCount = 0;
      let spaceHibernated = 0;
      for (const t of sp.tabs) {
        const tracked = browserPanelHibernation.get(t.id);
        if (tracked?.live) openCount += 1;
        else if (tracked?.hibernated) spaceHibernated += 1;
      }
      const duplicateTabsCount = planDuplicateTabCleanupIds(sp.tabs, sp.activeTabId).length;
      bySpaceId[sp.id] = {
        openCount,
        hibernatedCount: spaceHibernated,
        totalTabs: sp.tabs.length,
        duplicateTabsCount,
      };
    }
  }
  const prev = browserPanelGovStore.get();
  const next: BrowserPanelGovernanceSnapshot = {
    activeLiveCount,
    hibernatedCount,
    bySpaceId,
    rev: prev.rev + 1,
  };
  browserPanelGovStore.set(next);
  return next;
}

/** Closes the specified native panel IDs, marks them hibernated, and refreshes governance counters. */
export async function hibernateNativePanels(
  ids: readonly string[],
  reason: PanelHibernationReason,
  closePanel: (id: string) => Promise<void> = (id) => native.browserClose(id),
): Promise<number> {
  if (ids.length === 0) return 0;
  let closed = 0;
  for (const id of ids) {
    browserPanelHibernation.markHibernated(id, reason);
    try {
      await closePanel(id);
      closed += 1;
    } catch {
      // panel may already be closed natively
    }
  }
  if (closed > 0) {
    logger.info("browser", `hibernated ${closed} inactive native panel(s)`, { reason, count: closed });
  }
  refreshBrowserPanelGovernanceSnapshot();
  return closed;
}

/** Enforces the steady-state soft pool limit by hibernating excess oldest background panels. */
export function enforceNativePanelSoftLimit(excludeId?: string): Promise<number> {
  if (!native.browserSupported()) return Promise.resolve(0);
  const victims = browserPanelHibernation.planEvictionsForPoolCap(
    NATIVE_BROWSER_ACTIVE_POOL_SOFT_LIMIT,
    excludeId,
  );
  return hibernateNativePanels(victims, "lru_cap");
}

/** Synchronously purges panel tracking and closes all native WebViews associated with a deleted space or closed tab. */
export function reapSpacePanelsOnClose(
  panelIds: readonly string[],
  closePanel: (id: string) => Promise<void> = (id) => native.browserClose(id),
): void {
  for (const id of panelIds) {
    if (!id) continue;
    browserPanelHibernation.remove(id);
    if (native.available() || native.browserSupported()) {
      void closePanel(id).catch(() => {});
    }
  }
  refreshBrowserPanelGovernanceSnapshot();
}

/**
 * 1-click browser-space governance cleanup:
 * 1. Hibernates all inactive unpinned native panels (globally or scoped to `spaceId`),
 * 2. Closes duplicate same-URL tabs within target space(s),
 * 3. Reaps any orphan native panels no longer owned by any space.
 */
export async function cleanupIdleAndExcessBrowserTabs(opts: {
  spaceId?: string;
  spaces: ReadonlyArray<{ id: string; activeTabId: string; tabs: ReadonlyArray<SpaceTabLike> }>;
  closeSpaceTab: (spaceId: string, tabId: string) => void;
  listNativePanels?: () => Promise<Array<{ id: string }>>;
  closeNativePanel?: (id: string) => Promise<void>;
}): Promise<BrowserCleanupSummary> {
  const closePanel = opts.closeNativePanel ?? ((id: string) => native.browserClose(id));
  const listPanels = opts.listNativePanels ?? (() => browserListPanels());

  // 1. Deduplicate exact duplicate URLs in target space(s).
  let deduplicatedCount = 0;
  const targetSpaces = opts.spaceId
    ? opts.spaces.filter((sp) => sp.id === opts.spaceId)
    : opts.spaces;
  const knownIds = new Set<string>();
  const closedDupIds = new Set<string>();
  for (const sp of opts.spaces) {
    for (const t of sp.tabs) knownIds.add(t.id);
  }
  for (const sp of targetSpaces) {
    const dupIds = planDuplicateTabCleanupIds(sp.tabs, sp.activeTabId);
    for (const dupId of dupIds) {
      closedDupIds.add(dupId);
      knownIds.delete(dupId);
      browserPanelHibernation.remove(dupId);
      opts.closeSpaceTab(sp.id, dupId);
      deduplicatedCount += 1;
    }
  }

  // 2. Hibernate remaining inactive unpinned live panels in target scope.
  const idleVictims = browserPanelHibernation
    .planManualIdleEvictions(opts.spaceId)
    .filter((id) => !closedDupIds.has(id));
  const hibernatedCount = await hibernateNativePanels(idleVictims, "manual_cleanup", closePanel);

  // 3. Reap orphan native panels not owned by any space.
  let orphansClosedCount = 0;
  if (native.browserSupported() || opts.listNativePanels) {
    try {
      const liveNative = await listPanels();
      const orphanIds = findOrphanNativePanelIds(
        liveNative.map((p) => p.id),
        knownIds,
      );
      for (const orphanId of orphanIds) {
        browserPanelHibernation.remove(orphanId);
        await closePanel(orphanId).catch(() => {});
        orphansClosedCount += 1;
      }
    } catch {
      // ignore if native listing is unavailable
    }
  }

  const remainingActiveCount = browserPanelHibernation
    .all()
    .filter((p) => p.live && !isIsolatedHtmlPanelId(p.id)).length;
  refreshBrowserPanelGovernanceSnapshot(opts.spaces);
  return { hibernatedCount, deduplicatedCount, orphansClosedCount, remainingActiveCount };
}

/** Wraps a native browser navigation/reload/control call so panel-closed errors auto-recover cleanly with zero unhandledrejection. */
export async function runNativeBrowserOpWithRecovery(opts: {
  op: string;
  run: () => Promise<void>;
  ensureOpen?: () => Promise<boolean>;
  retryAfterReopen?: boolean;
  onError?: (err: unknown, op: string) => void;
}): Promise<boolean> {
  try {
    await opts.run();
    return true;
  } catch (err) {
    if (isBrowserPanelClosedError(err) && opts.ensureOpen) {
      try {
        const reopened = await opts.ensureOpen();
        if (reopened) {
          if (opts.retryAfterReopen) {
            await opts.run();
          }
          return true;
        }
      } catch (reopenErr) {
        opts.onError?.(reopenErr, opts.op);
        return false;
      }
    }
    opts.onError?.(err, opts.op);
    return false;
  }
}

let pressureReaperInstalled = false;

/** Installs global memory-pressure & idle hibernation listeners for native browser panels (idempotent). */
export function installBrowserPanelMemoryPressureReaper(): () => void {
  if (pressureReaperInstalled || typeof window === "undefined") {
    return () => {};
  }
  pressureReaperInstalled = true;
  const onPressure = (ev: Event) => {
    if (!native.browserSupported()) return;
    const detail = (ev as CustomEvent<{ level?: string } | string | null>)?.detail;
    const rawLevel =
      typeof detail === "string"
        ? detail
        : detail && typeof detail === "object" && typeof detail.level === "string"
          ? detail.level
          : "soft";
    const level: "soft" | "hard" = rawLevel === "hard" ? "hard" : "soft";
    const victims = browserPanelHibernation.planEvictionsForPressure(level);
    void hibernateNativePanels(
      victims,
      level === "hard" ? "memory_pressure_hard" : "memory_pressure_soft",
    );
  };
  window.addEventListener("pocket:memory-pressure", onPressure);
  const idleTimer = setInterval(() => {
    if (!native.browserSupported()) return;
    const victims = browserPanelHibernation.planEvictionsForIdle(Date.now(), NATIVE_BROWSER_IDLE_HIBERNATE_MS);
    if (victims.length > 0) {
      void hibernateNativePanels(victims, "idle_ttl");
    }
  }, IDLE_SWEEP_INTERVAL_MS);
  if (typeof (idleTimer as { unref?: () => void }).unref === "function") {
    (idleTimer as { unref: () => void }).unref();
  }
  return () => {
    pressureReaperInstalled = false;
    window.removeEventListener("pocket:memory-pressure", onPressure);
    clearInterval(idleTimer);
  };
}
