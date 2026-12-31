/**
 * Deterministic Browser Space & Page Governance (`N-01`).
 *
 * Prevents unbounded accumulation of Chromium pages, popups, orphaned targets, and isolated
 * work-profile browser pools inside both user-owned and AI-owned browser spaces while strictly
 * protecting active pages, watched live streams, in-flight page operations, and human handoffs.
 */

/** Maximum live pages kept open inside a single browser space before LRU eviction of idle background tabs. */
export const MAX_PAGES_PER_BROWSER_SPACE = 8;
/** Maximum total live pages kept open across all browser spaces on one host. */
export const MAX_TOTAL_BROWSER_PAGES = 16;
/** Idle timeout (ms) after which unprotected background tabs inside any space are automatically reaped. */
export const IDLE_BACKGROUND_PAGE_REAP_MS = 10 * 60_000;
/**
 * Tier-1 AI browser idle hibernation threshold (2 minutes):
 * unpinned, unwatched AI-created spaces release live Chromium renderer sessions after 2 minutes of
 * inactivity while keeping URL/title metadata so resuming on demand stays instant.
 */
export const AI_SPACE_IDLE_HIBERNATE_MS = 2 * 60_000;
/**
 * Tier-2 AI browser idle auto-close threshold (10 minutes):
 * continuously idle unpinned AI-created spaces are fully closed and their BrowserContexts disposed
 * after 10 minutes so forgotten AI browsers never accumulate.
 */
export const AI_SPACE_IDLE_CLOSE_MS = 10 * 60_000;
/**
 * Maximum simultaneously live (non-hibernated) unpinned AI browser spaces per host (3):
 * opening additional concurrent AI spaces LRU-hibernates the oldest unprotected idle AI space
 * to keep Chromium renderer memory strictly bounded.
 */
export const MAX_CONCURRENT_ACTIVE_AI_SPACES = 3;

export interface GovernedPageView {
  readonly label: string;
  readonly portalKey: string;
  readonly url: string;
  readonly openedBy: "agent" | "user" | "popup";
  readonly lastUsedAt?: number;
  readonly createdAt?: number;
}

export interface GovernedSpaceView<P extends GovernedPageView = GovernedPageView> {
  readonly id: string;
  readonly ownership: string;
  readonly owner?: "ai" | "user";
  readonly pinned?: boolean;
  readonly hibernated?: boolean;
  readonly hibernatedAt?: number;
  readonly lastUsedAt?: number;
  readonly ownerAgentId?: string;
  readonly authBlackout: boolean;
  readonly browserContextId?: string;
  readonly profileId: string;
  readonly activePage: string;
  readonly updatedAt: number;
  readonly pages: readonly P[];
}

export interface PageGovernancePolicy {
  readonly maxPagesPerSpace: number;
  readonly maxTotalPages: number;
  readonly idleBackgroundPageReapMs: number;
}

export interface PageGovernanceCallbacks<
  S extends GovernedSpaceView<P>,
  P extends GovernedPageView,
> {
  readonly isPageClosedOrMissing: (sp: S, pg: P) => boolean;
  readonly isPageWatched: (sp: S, pg: P) => boolean;
  readonly hasPageLock: (spaceId: string, pageLabel: string) => boolean;
}

export interface PageEvictionItem<
  S extends GovernedSpaceView<P>,
  P extends GovernedPageView,
> {
  readonly space: S;
  readonly page: P;
  readonly reason: "orphan_dead_page" | "idle_background_page" | "space_page_quota" | "global_page_quota";
}

export function isPageProtectedFromGovernance<
  S extends GovernedSpaceView<P>,
  P extends GovernedPageView,
>(
  sp: S,
  pg: P,
  cb: PageGovernanceCallbacks<S, P>,
  opts?: { keepPageLabel?: string },
): boolean {
  if (pg.label === sp.activePage || (opts?.keepPageLabel && pg.label === opts.keepPageLabel)) return true;
  if (sp.ownership === "agentHandoff" || sp.authBlackout) return true;
  if (cb.hasPageLock(sp.id, pg.label)) return true;
  if (cb.isPageWatched(sp, pg)) return true;
  return false;
}

function pageLastUsed(pg: GovernedPageView, fallbackTs: number): number {
  return pg.lastUsedAt ?? pg.createdAt ?? fallbackTs;
}

function pageEvictionRank(
  sp: GovernedSpaceView,
  pg: GovernedPageView,
  duplicateUrls: ReadonlySet<string>,
): number {
  const normUrl = pg.url.trim().toLowerCase();
  if (!normUrl || normUrl === "about:blank") return 0;
  if (pg.openedBy === "popup") return 1;
  if (duplicateUrls.has(normUrl)) return 2;
  if (sp.ownership !== "user") return 3;
  return 4;
}

function collectDuplicateUrls(pages: readonly GovernedPageView[]): Set<string> {
  const counts = new Map<string, number>();
  for (const pg of pages) {
    const u = pg.url.trim().toLowerCase();
    if (!u || u === "about:blank") continue;
    counts.set(u, (counts.get(u) ?? 0) + 1);
  }
  const dups = new Set<string>();
  for (const [u, n] of counts) {
    if (n > 1) dups.add(u);
  }
  return dups;
}

/**
 * Selects unprotected background pages to close within ONE space (dead orphans, idle tabs,
 * and excess tabs above `maxPagesPerSpace`) in deterministic LRU order.
 * Always leaves at least 1 page intact and never evicts active/watched/locked/handoff pages.
 */
export function selectSpacePagesForGovernance<
  S extends GovernedSpaceView<P>,
  P extends GovernedPageView,
>(
  sp: S,
  policy: Pick<PageGovernancePolicy, "maxPagesPerSpace" | "idleBackgroundPageReapMs">,
  cb: PageGovernanceCallbacks<S, P>,
  nowMs: number,
  opts?: { keepPageLabel?: string },
): Array<PageEvictionItem<S, P>> {
  if (sp.pages.length <= 1) return [];
  const chosen = new Set<P>();
  const out: Array<PageEvictionItem<S, P>> = [];
  const remainingCount = () => sp.pages.length - chosen.size;

  // 1. Dead/orphan non-active pages whose CDP session is already gone/closed.
  for (const pg of sp.pages) {
    if (remainingCount() <= 1) break;
    if (isPageProtectedFromGovernance(sp, pg, cb, opts)) continue;
    if (cb.isPageClosedOrMissing(sp, pg)) {
      chosen.add(pg);
      out.push({ space: sp, page: pg, reason: "orphan_dead_page" });
    }
  }

  // 2. Idle background tabs past `idleBackgroundPageReapMs` (applies to both AI and user spaces).
  if (policy.idleBackgroundPageReapMs > 0) {
    for (const pg of sp.pages) {
      if (remainingCount() <= 1) break;
      if (chosen.has(pg) || isPageProtectedFromGovernance(sp, pg, cb, opts)) continue;
      const idleMs = Math.max(0, nowMs - pageLastUsed(pg, sp.updatedAt));
      if (idleMs >= policy.idleBackgroundPageReapMs) {
        chosen.add(pg);
        out.push({ space: sp, page: pg, reason: "idle_background_page" });
      }
    }
  }

  // 3. Per-space LRU quota eviction (`maxPagesPerSpace`).
  if (remainingCount() > policy.maxPagesPerSpace) {
    const alive = sp.pages.filter((pg) => !chosen.has(pg));
    const dups = collectDuplicateUrls(alive);
    const candidates = alive
      .filter((pg) => !isPageProtectedFromGovernance(sp, pg, cb, opts))
      .sort((a, b) => {
        const ra = pageEvictionRank(sp, a, dups);
        const rb = pageEvictionRank(sp, b, dups);
        if (ra !== rb) return ra - rb;
        return pageLastUsed(a, sp.updatedAt) - pageLastUsed(b, sp.updatedAt);
      });
    for (const pg of candidates) {
      if (remainingCount() <= policy.maxPagesPerSpace || remainingCount() <= 1) break;
      chosen.add(pg);
      out.push({ space: sp, page: pg, reason: "space_page_quota" });
    }
  }

  return out;
}

/**
 * Enforces the global page ceiling (`maxTotalPages`) across all active spaces by evicting
 * unprotected background tabs in deterministic priority + LRU order.
 */
export function selectGlobalOverflowPages<
  S extends GovernedSpaceView<P>,
  P extends GovernedPageView,
>(
  spaces: readonly S[],
  maxTotalPages: number,
  cb: PageGovernanceCallbacks<S, P>,
  opts?: { keepSpaceId?: string; keepPageLabel?: string },
): Array<PageEvictionItem<S, P>> {
  let total = 0;
  for (const sp of spaces) total += sp.pages.length;
  if (total <= maxTotalPages) return [];

  const remainingBySpace = new Map<string, number>(spaces.map((sp) => [sp.id, sp.pages.length]));
  const pool: Array<{ space: S; page: P; rank: number; lastUsedAt: number }> = [];
  for (const sp of spaces) {
    if (sp.pages.length <= 1) continue;
    const dups = collectDuplicateUrls(sp.pages);
    for (const pg of sp.pages) {
      const keepLabel = opts?.keepSpaceId === sp.id ? opts.keepPageLabel : undefined;
      if (isPageProtectedFromGovernance(sp, pg, cb, { keepPageLabel: keepLabel })) continue;
      pool.push({
        space: sp,
        page: pg,
        rank: pageEvictionRank(sp, pg, dups),
        lastUsedAt: pageLastUsed(pg, sp.updatedAt),
      });
    }
  }
  pool.sort((a, b) => a.rank - b.rank || a.lastUsedAt - b.lastUsedAt);

  const out: Array<PageEvictionItem<S, P>> = [];
  for (const item of pool) {
    if (total <= maxTotalPages) break;
    const rem = remainingBySpace.get(item.space.id) ?? 0;
    if (rem <= 1) continue;
    remainingBySpace.set(item.space.id, rem - 1);
    total -= 1;
    out.push({ space: item.space, page: item.page, reason: "global_page_quota" });
  }
  return out;
}

/**
 * Identifies isolated work-profile pool IDs that are no longer referenced by any live browser space
 * so their residual Chromium pools can be disposed immediately upon space teardown.
 */
export function findOrphanWorkProfilePoolIds(
  poolIds: Iterable<string>,
  liveSpaces: Iterable<{ profileId: string }>,
): string[] {
  const activeProfiles = new Set<string>();
  for (const sp of liveSpaces) activeProfiles.add(sp.profileId);
  const orphans: string[] = [];
  for (const id of poolIds) {
    if (!activeProfiles.has(id)) orphans.push(id);
  }
  return orphans;
}

/** Picks an existing disposable space to evict for space-count quota (ephemeral first, oldest LRU). */
export function pickDisposableSpaceVictim<S extends GovernedSpaceView>(
  spaces: Iterable<S>,
  isProtected: (sp: S) => boolean,
  excludeSpaceId?: string,
): S | undefined {
  const candidates: S[] = [];
  for (const sp of spaces) {
    if (sp.id === excludeSpaceId || isProtected(sp)) continue;
    candidates.push(sp);
  }
  if (candidates.length === 0) return undefined;
  candidates.sort((a, b) => {
    const aEph = a.browserContextId ? 0 : 1;
    const bEph = b.browserContextId ? 0 : 1;
    if (aEph !== bEph) return aEph - bEph;
    return a.updatedAt - b.updatedAt;
  });
  return candidates[0];
}

/**
 * Executes full host-side page governance + orphan work-profile pool cleanup across all spaces.
 * Keeps `aiBrowserEngine.ts` slim while enforcing per-space, global, idle, and dead-page caps.
 */
export function runBrowserSpaceGovernance<
  P extends GovernedPageView,
  S extends GovernedSpaceView<P> & { pages: P[]; revision: number },
>(opts: {
  spaces: Map<string, S>;
  workProfilePools: Map<string, { pool: { closeAll: () => void }; unsubPopup: () => void; unsubDestroyed: () => void }>;
  policy: PageGovernancePolicy;
  cb: PageGovernanceCallbacks<S, P>;
  closePages: (sp: S, pages: P[]) => void;
  emitSpaceChanged: (sp: S) => void;
  nowMs: number;
  keepSpaceId?: string;
  keepPageLabel?: string;
}): { closedPages: number; disposedPools: number } {
  let closedPages = 0;
  const touched = new Set<S>();
  const dropItems = (items: Array<{ space: S; page: P }>) => {
    for (const { space, page } of items) {
      if (!space.pages.includes(page)) continue;
      opts.closePages(space, [page]);
      space.pages = space.pages.filter((p) => p !== page);
      touched.add(space);
      closedPages += 1;
    }
  };
  for (const sp of opts.spaces.values()) {
    const keepPageLabel = opts.keepSpaceId === sp.id ? opts.keepPageLabel : undefined;
    dropItems(
      selectSpacePagesForGovernance(
        sp,
        { maxPagesPerSpace: opts.policy.maxPagesPerSpace, idleBackgroundPageReapMs: opts.policy.idleBackgroundPageReapMs },
        opts.cb,
        opts.nowMs,
        { keepPageLabel },
      ),
    );
  }
  dropItems(
    selectGlobalOverflowPages([...opts.spaces.values()], opts.policy.maxTotalPages, opts.cb, {
      keepSpaceId: opts.keepSpaceId,
      keepPageLabel: opts.keepPageLabel,
    }),
  );
  for (const sp of touched) {
    sp.revision += 1;
    opts.emitSpaceChanged(sp);
  }
  const disposedPools = disposeOrphanWorkProfilePoolsFromMap(opts.workProfilePools, opts.spaces.values());
  return { closedPages, disposedPools };
}

export function disposeOrphanWorkProfilePoolsFromMap(
  workProfilePools: Map<string, { pool: { closeAll: () => void }; unsubPopup: () => void; unsubDestroyed: () => void }>,
  liveSpaces: Iterable<{ profileId: string }>,
): number {
  const orphans = findOrphanWorkProfilePoolIds(workProfilePools.keys(), liveSpaces);
  for (const id of orphans) {
    const entry = workProfilePools.get(id);
    if (!entry) continue;
    workProfilePools.delete(id);
    entry.unsubPopup();
    entry.unsubDestroyed();
    entry.pool.closeAll();
  }
  return orphans.length;
}

function spaceLastActivityMs(sp: GovernedSpaceView): number {
  return sp.lastUsedAt ?? sp.updatedAt;
}

/**
 * Tiered AI browser-space anti-accumulation governance:
 *  - Tier 2 (auto-close): closes and tears down unprotected idle AI spaces past their close TTL.
 *  - Tier 1 (auto-hibernate): hibernates live unprotected AI spaces past `aiIdleHibernateMs`
 *    (strictly shorter than the close TTL) so renderer memory is released early while metadata stays intact.
 * Strictly protects user-owned, pinned, handoff, auth-blackout, locked, and watched spaces.
 */
export function runAiSpaceIdleGovernance<S extends GovernedSpaceView>(opts: {
  spaces: Iterable<S>;
  nowMs: number;
  aiIdleHibernateMs: number;
  ephemeralIdleReapMs: number;
  finishedAgentIdleReapMs: number;
  isProtected: (sp: S) => boolean;
  hibernateSpace: (sp: S, reason: string) => void;
  closeAndTeardownSpace: (sp: S, reason: string) => void;
}): { reapedIds: string[]; hibernatedIds: string[] } {
  const reapedIds: string[] = [];
  const hibernatedIds: string[] = [];
  for (const sp of [...opts.spaces]) {
    if (opts.isProtected(sp)) continue;
    const idleMs = Math.max(0, opts.nowMs - spaceLastActivityMs(sp));
    const closeThreshold = sp.browserContextId ? opts.ephemeralIdleReapMs : opts.finishedAgentIdleReapMs;
    if (closeThreshold > 0 && idleMs >= closeThreshold) {
      opts.closeAndTeardownSpace(sp, sp.browserContextId ? "ephemeral_idle_reaped" : "agent_idle_reaped");
      reapedIds.push(sp.id);
      continue;
    }
    const canHibernate =
      !sp.hibernated &&
      sp.owner !== "user" &&
      opts.aiIdleHibernateMs > 0 &&
      (closeThreshold <= 0 || opts.aiIdleHibernateMs < closeThreshold);
    if (canHibernate && idleMs >= opts.aiIdleHibernateMs) {
      opts.hibernateSpace(sp, "ai_idle_auto_hibernate");
      hibernatedIds.push(sp.id);
    }
  }
  return { reapedIds, hibernatedIds };
}

function isBlankOnlySpace(sp: GovernedSpaceView): boolean {
  return sp.pages.length === 0 || sp.pages.every((p) => !p.url || p.url === "about:blank");
}

/**
 * Enforces the concurrent live AI browser-space cap (`MAX_CONCURRENT_ACTIVE_AI_SPACES`):
 * when unpinned, unprotected live AI spaces exceed `maxActiveAiSpaces`, LRU-hibernates the oldest
 * excess AI spaces (blank/unnavigated first, then same-owner excess for multi-agent fairness, then
 * ephemeral before persistent, then least-recently-used) to release renderer memory immediately.
 */
export function enforceActiveAiSpaceConcurrencyCap<S extends GovernedSpaceView>(opts: {
  spaces: Iterable<S>;
  maxActiveAiSpaces: number;
  excludeSpaceId?: string;
  requestingAgentKey?: string;
  isProtected: (sp: S) => boolean;
  hibernateSpace: (sp: S, reason: string) => void;
}): string[] {
  const cap = Math.max(1, Math.floor(opts.maxActiveAiSpaces));
  const liveAi: S[] = [];
  for (const sp of opts.spaces) {
    if (sp.hibernated || sp.owner === "user" || sp.ownership === "user") continue;
    liveAi.push(sp);
  }
  if (liveAi.length <= cap) return [];
  const reqOwner = opts.requestingAgentKey?.trim() || "";
  const evictable = liveAi
    .filter((sp) => sp.id !== opts.excludeSpaceId && !opts.isProtected(sp))
    .sort((a, b) => {
      const aBlank = isBlankOnlySpace(a) ? 0 : 1;
      const bBlank = isBlankOnlySpace(b) ? 0 : 1;
      if (aBlank !== bBlank) return aBlank - bBlank;
      if (reqOwner) {
        const aSameOwner = a.ownerAgentId === reqOwner ? 0 : 1;
        const bSameOwner = b.ownerAgentId === reqOwner ? 0 : 1;
        if (aSameOwner !== bSameOwner) return aSameOwner - bSameOwner;
      }
      const aEph = a.browserContextId ? 0 : 1;
      const bEph = b.browserContextId ? 0 : 1;
      if (aEph !== bEph) return aEph - bEph;
      return spaceLastActivityMs(a) - spaceLastActivityMs(b);
    });
  const need = liveAi.length - cap;
  const hibernatedIds: string[] = [];
  for (const victim of evictable.slice(0, need)) {
    opts.hibernateSpace(victim, "ai_concurrency_cap_hibernate");
    hibernatedIds.push(victim.id);
  }
  return hibernatedIds;
}

/**
 * Cleanup of accumulated idle/hibernated AI spaces (`op: "clean_idle"`).
 * - Always protects user-owned spaces, manually pinned spaces, human handoffs, auth-blackouts,
 *   actively watched streams, and spaces with in-flight page operations.
 * - When invoked by an AI caller (`actor !== "user"`), additionally enforces strict cross-agent
 *   lease isolation (never cleans another agent's space) and inter-turn active grace (only cleans
 *   spaces already hibernated or idle >= `agentIdleThresholdMs`).
 */
export function runManualIdleSpaceCleanup<S extends GovernedSpaceView>(opts: {
  spaces: Iterable<S>;
  actor?: "user" | "agent";
  reqAgentKey?: string;
  nowMs?: number;
  agentIdleThresholdMs?: number;
  isProtected: (sp: S) => boolean;
  closeAndTeardownSpace: (sp: S, reason: string) => void;
}): { cleanedSpaceIds: string[]; skippedProtectedCount: number } {
  const isUserActor = opts.actor === "user";
  const nowMs = opts.nowMs ?? Date.now();
  const agentIdleThresholdMs = opts.agentIdleThresholdMs ?? AI_SPACE_IDLE_HIBERNATE_MS;
  const cleanedSpaceIds: string[] = [];
  let skippedProtectedCount = 0;
  for (const sp of [...opts.spaces]) {
    if (opts.isProtected(sp) || sp.owner === "user") {
      skippedProtectedCount += 1;
      continue;
    }
    if (!isUserActor) {
      if (sp.ownerAgentId && (!opts.reqAgentKey || sp.ownerAgentId !== opts.reqAgentKey)) {
        skippedProtectedCount += 1;
        continue;
      }
      const idleMs = Math.max(0, nowMs - spaceLastActivityMs(sp));
      if (!sp.hibernated && agentIdleThresholdMs > 0 && idleMs < agentIdleThresholdMs) {
        skippedProtectedCount += 1;
        continue;
      }
    }
    opts.closeAndTeardownSpace(sp, isUserActor ? "user_clean_idle" : "agent_clean_idle");
    cleanedSpaceIds.push(sp.id);
  }
  return { cleanedSpaceIds, skippedProtectedCount };
}

/**
 * Selects an existing compatible browser space to reuse on implicit `op: "open"` so AI avoids
 * creating duplicate spaces. Priority for agents:
 *  1. Same-domain compatible AI space (live before hibernated, active before idle, newest first),
 *  2. Current active compatible AI space,
 *  3. Most-recently-used compatible unpinned AI space (reusing idle/hibernated AI space instead of spawning more).
 * Never hijacks user-owned, agentHandoff, authBlackout, or another agent's leased spaces.
 */
export function pickReusableBrowserSpace<
  P extends GovernedPageView,
  S extends GovernedSpaceView<P>,
>(opts: {
  spaces: Iterable<S>;
  activeSpaceId: string | null;
  targetDomain: string;
  isUserActor: boolean;
  reqAgentKey?: string;
  profileMode?: "persistent" | "ephemeral";
  wantProfileId?: string;
  auth?: "optional" | "required";
  pageDomainOf: (sp: S, pg: P) => string;
}): S | undefined {
  const all = [...opts.spaces];
  const isCompatible = (candidate: S): boolean => {
    if (opts.profileMode === "ephemeral") return false;
    const candidateMode: "persistent" | "ephemeral" = candidate.browserContextId ? "ephemeral" : "persistent";
    if (opts.profileMode && candidateMode !== opts.profileMode) return false;
    if (!opts.profileMode && candidateMode === "ephemeral") return false;
    if (opts.wantProfileId && candidate.profileId !== opts.wantProfileId) return false;
    if (opts.auth === "required" && Boolean(candidate.browserContextId)) return false;
    if (!opts.isUserActor) {
      if (candidate.ownership === "user" || candidate.ownership === "agentHandoff" || candidate.authBlackout) {
        return false;
      }
      if (candidate.ownerAgentId && (!opts.reqAgentKey || candidate.ownerAgentId !== opts.reqAgentKey)) {
        return false;
      }
    } else {
      if (candidate.ownership !== "user") return false;
    }
    return true;
  };

  if (!opts.isUserActor && opts.targetDomain) {
    const domainMatches = all
      .filter((s) => isCompatible(s) && s.pages.some((p) => opts.pageDomainOf(s, p) === opts.targetDomain))
      .sort((a, b) => {
        const aLive = a.hibernated ? 0 : 1;
        const bLive = b.hibernated ? 0 : 1;
        if (aLive !== bLive) return bLive - aLive;
        const aActive = a.id === opts.activeSpaceId ? 1 : 0;
        const bActive = b.id === opts.activeSpaceId ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        return spaceLastActivityMs(b) - spaceLastActivityMs(a);
      });
    if (domainMatches[0]) return domainMatches[0];
  }

  const activeCandidate = opts.activeSpaceId ? all.find((s) => s.id === opts.activeSpaceId) : undefined;
  if (activeCandidate && isCompatible(activeCandidate) && (opts.isUserActor || !activeCandidate.pinned)) {
    return activeCandidate;
  }

  if (opts.isUserActor) {
    return all.find(isCompatible);
  }

  // Reuse an existing unpinned compatible AI space (live first, then hibernated, most-recently-used first)
  // rather than piling up additional browser spaces.
  const reusableAi = all
    .filter((s) => isCompatible(s) && !s.pinned)
    .sort((a, b) => {
      const aLive = a.hibernated ? 0 : 1;
      const bLive = b.hibernated ? 0 : 1;
      if (aLive !== bLive) return bLive - aLive;
      return spaceLastActivityMs(b) - spaceLastActivityMs(a);
    });
  return reusableAi[0];
}
