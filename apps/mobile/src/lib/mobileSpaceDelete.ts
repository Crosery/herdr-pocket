/**
 * Authoritative `space.delete` payload builder & non-blocking close lifecycle for Mobile clients.
 *
 * - Only sends `spaceId` when backed by a verified `SpaceInfo.id` from `spaces.list`.
 * - Dismisses the confirmation dialog immediately on tap (never locks the screen behind a spinner).
 * - Hides closing AND recently-confirmed spaces by pinned `(host, spaceId, agentKeys)` across
 *   all mobile views (directory, sidebar, space headers, session rows), preventing duplicate submits
 *   while inbox/query snapshots lag, while never hiding or clearing a newly created same-name `spaceId`.
 * - Single-flights across cold->warm cache transitions when the live agent keys match the closing target.
 * - Requires explicit `ok: true` or strictly validated `spaces.list` absence before confirming.
 */

export interface SpaceInfoLike {
  id?: string | null;
  name?: string | null;
}

export interface MobileAgentLike {
  key: string;
  deviceId: string;
  where?: string | null;
  spaceId?: string | null;
  spaceName?: string | null;
  isShell?: boolean;
  terminalCreatedMs?: number;
  terminalPid?: number;
}

export interface MobileSpaceDeletePayload {
  spaceId?: string;
  spaceName: string;
  expectedTerminals?: string[];
  expectedTerminalGenerations?: Record<string, { createdMs?: number; pid?: number }>;
}

export interface MobileSpaceCloseTarget {
  host: string;
  hostName?: string;
  spaceId?: string;
  name: string;
  count: number;
  expectedAgentKeys?: readonly string[];
}

export type MobileSpaceCloseResult = "confirmed" | "failed" | "unverified" | "duplicate";

interface MobileSpaceCloseRecord {
  key: string;
  scopeId?: string;
  host: string;
  spaceId?: string;
  hadCachedSpacesAtStart: boolean;
  name: string;
  agentKeys: ReadonlySet<string>;
  state: "closing" | "confirmed" | "owner_changed";
  updatedAt: number;
}

/** Bounded window keeping confirmed-deleted spaces hidden while lagging inbox/query snapshots catch up. */
const CONFIRMED_SUPPRESSION_TTL_MS = 60_000;

const closeRecords = new Map<string, MobileSpaceCloseRecord>();
const closingListeners = new Set<() => void>();
const observedFilters = new Map<string, { filter: string | null; hostFilter: string | null }>();
const runtimeScopeByClient = new WeakMap<object, string>();
let closingVersion = 0;
let nextCloseScopeSeq = 0;
let nextRuntimeScopeSeq = 0;

/**
 * Creates a screen close scope token. When `runtimeClient` (e.g. React Query `QueryClient`) is
 * passed, screens sharing the same runtime client (Classic, Experimental V3, Home, Inbox) share
 * one runtime scope for confirmed-close suppression while keeping independent per-screen filter
 * observation and keeping distinct test/runtime instances isolated.
 */
export function createMobileCloseScope(prefix: string, runtimeClient?: object | null): string {
  nextCloseScopeSeq += 1;
  if (runtimeClient && typeof runtimeClient === "object") {
    let rt = runtimeScopeByClient.get(runtimeClient);
    if (!rt) {
      nextRuntimeScopeSeq += 1;
      rt = `rt#${nextRuntimeScopeSeq}`;
      runtimeScopeByClient.set(runtimeClient, rt);
    }
    return `${rt}/${prefix}#${nextCloseScopeSeq}`;
  }
  return `${prefix}#${nextCloseScopeSeq}`;
}

function normalizeMobileFilterScope(scopeToken?: string | null): string | undefined {
  if (!scopeToken) return undefined;
  const idx = scopeToken.indexOf(":");
  return idx > 0 ? scopeToken.slice(0, idx) : scopeToken;
}

export function normalizeMobileCloseScope(scopeToken?: string | null): string | undefined {
  const base = normalizeMobileFilterScope(scopeToken);
  if (!base) return undefined;
  const slash = base.indexOf("/");
  return slash > 0 ? base.slice(0, slash) : base;
}

/** Compact signature of cached `spaces.list` entries per host so React `useMemo` reacts when cache warms up. */
export function mobileSpacesCacheSig(
  hosts: readonly { id: string }[],
  getSpaces: (hostId: string) => readonly SpaceInfoLike[] | undefined,
): string {
  if (!hosts.length) return "";
  let out = "";
  for (let i = 0; i < hosts.length; i++) {
    const id = hosts[i]!.id;
    const list = getSpaces(id);
    if (i > 0) out += "|";
    out += `${id}=`;
    if (Array.isArray(list)) {
      for (let j = 0; j < list.length; j++) {
        const sp = list[j];
        if (j > 0) out += ",";
        out += `${typeof sp?.id === "string" ? sp.id : ""}/${typeof sp?.name === "string" ? sp.name : ""}`;
      }
    }
  }
  return out;
}

/** Builds deterministic per-host counts for each sidebar space name (ordered by `hosts`, never `agentsMap` insertion order). */
export function buildMobileSidebarSpaceHosts<A extends { deviceId: string }>(
  spaces: readonly [string, number][],
  hosts: readonly { id: string; name: string }[],
  agents: readonly A[],
  getSpaceName: (a: A) => string | null | undefined,
): Record<string, Array<{ hostId: string; hostName: string; count: number }>> {
  const out: Record<string, Array<{ hostId: string; hostName: string; count: number }>> = {};
  for (let i = 0; i < spaces.length; i++) {
    const spName = spaces[i]![0];
    const perHost: Array<{ hostId: string; hostName: string; count: number }> = [];
    for (let j = 0; j < hosts.length; j++) {
      const h = hosts[j]!;
      let count = 0;
      for (let k = 0; k < agents.length; k++) {
        const a = agents[k]!;
        if (a.deviceId === h.id && getSpaceName(a) === spName) count += 1;
      }
      if (count > 0) perHost.push({ hostId: h.id, hostName: h.name, count });
    }
    out[spName] = perHost;
  }
  return out;
}

function notifyMobileClosingChange(): void {
  closingVersion += 1;
  for (const fn of closingListeners) fn();
}

function isExpiredCloseRecord(rec: MobileSpaceCloseRecord, nowMs: number): boolean {
  return (rec.state === "confirmed" || rec.state === "owner_changed") && nowMs - rec.updatedAt >= CONFIRMED_SUPPRESSION_TTL_MS;
}

let deferredConfirmedPruneScheduled = false;
function scheduleDeferredConfirmedPrune(): void {
  if (deferredConfirmedPruneScheduled) return;
  deferredConfirmedPruneScheduled = true;
  queueMicrotask(() => {
    deferredConfirmedPruneScheduled = false;
    pruneExpiredConfirmed(Date.now());
  });
}

function pruneExpiredConfirmed(nowMs = Date.now()): void {
  let pruned = false;
  for (const [k, rec] of closeRecords) {
    if (isExpiredCloseRecord(rec, nowMs)) {
      closeRecords.delete(k);
      pruned = true;
    }
  }
  if (pruned) notifyMobileClosingChange();
}

export function subscribeMobileSpaceClosing(listener: () => void): () => void {
  closingListeners.add(listener);
  return () => closingListeners.delete(listener);
}

export function getMobileSpaceClosingVersion(): number {
  return closingVersion;
}

/** Tracks the live project & host filter per mounted screen scope so late async settlements never read stale closures. */
export function observeMobileSpaceFilter(
  scopeToken: string,
  currentFilter: string | null,
  currentHostFilter?: string | null,
): void {
  const scope = normalizeMobileFilterScope(scopeToken) ?? scopeToken;
  observedFilters.set(scope, { filter: currentFilter, hostFilter: currentHostFilter ?? null });
}

export function getObservedMobileSpaceFilter(scopeToken: string): string | null {
  const scope = normalizeMobileFilterScope(scopeToken) ?? scopeToken;
  return observedFilters.get(scope)?.filter ?? null;
}

/**
 * Returns true ONLY when the user is still filtering the exact closed space on the same host (or all hosts)
 * and no same-name successor exists — preserving a same-name selection on a different host.
 */
export function shouldClearMobileSpaceFilterOnConfirm(
  scopeToken: string,
  targetHost: string,
  targetName: string,
  hasSuccessor: boolean,
): boolean {
  if (hasSuccessor) return false;
  const scope = normalizeMobileFilterScope(scopeToken) ?? scopeToken;
  const obs = observedFilters.get(scope);
  if (!obs || obs.filter !== targetName) return false;
  if (obs.hostFilter && obs.hostFilter !== targetHost) return false;
  return true;
}

/**
 * Returns all candidate space names for an agent:
 * - Authoritative host metadata (`agent.spaceId` matched in `hostSpaces`, then `agent.spaceName`)
 *   always produces an unambiguous 1-element match.
 * - On legacy hosts without `spaceId`/`spaceName`, collects every distinct `hostSpaces` name matching
 *   `where === name || where.startsWith(name + " / ")`, sorted longest-first so `length > 1` reliably
 *   detects prefix/tab collisions (e.g. `"甲空间"` + tab `"验收"` vs space `"甲空间 / 验收"`).
 */
export function matchMobileAgentSpaces(
  agent: { where?: string | null; spaceId?: string | null; spaceName?: string | null },
  hostSpaces?: readonly SpaceInfoLike[],
): string[] {
  const authId = typeof agent.spaceId === "string" ? agent.spaceId.trim() : "";
  const authName = typeof agent.spaceName === "string" ? agent.spaceName.trim() : "";
  if (authId && Array.isArray(hostSpaces) && hostSpaces.length > 0) {
    const byId = hostSpaces.find((sp) => typeof sp?.id === "string" && sp.id.trim() === authId);
    const catalogName = typeof byId?.name === "string" ? byId.name.trim() : "";
    if (catalogName) return [catalogName];
  }
  if (authName) return [authName];
  const raw = typeof agent.where === "string" ? agent.where.trim() : "";
  if (!raw) return [];
  if (Array.isArray(hostSpaces) && hostSpaces.length > 0) {
    const matches: string[] = [];
    for (let i = 0; i < hostSpaces.length; i++) {
      const name = typeof hostSpaces[i]?.name === "string" ? hostSpaces[i]!.name.trim() : "";
      if (!name || matches.includes(name)) continue;
      if (raw === name || raw.startsWith(`${name} / `)) matches.push(name);
    }
    if (matches.length > 0) {
      matches.sort((a, b) => b.length - a.length);
      return matches;
    }
  }
  const idx = raw.indexOf(" / ");
  const head = (idx >= 0 ? raw.slice(0, idx) : raw).trim();
  return head ? [head] : [];
}

/**
 * Resolves the primary display space name for an agent using authoritative `spaceId`/`spaceName`
 * when available, or cached `spaces.list` longest-prefix matching on legacy wires.
 */
export function resolveMobileAgentSpace(
  agent: { where?: string | null; spaceId?: string | null; spaceName?: string | null },
  hostSpaces?: readonly SpaceInfoLike[],
): string | null {
  return matchMobileAgentSpaces(agent, hostSpaces)[0] ?? null;
}

export function resolveAuthoritativeSpaceId(
  spaces: readonly SpaceInfoLike[] | undefined,
  spaceName: string,
  matchingAgents?: readonly MobileAgentLike[],
): string | undefined {
  const target = spaceName.trim();
  if (!target) return undefined;
  if (Array.isArray(matchingAgents) && matchingAgents.length > 0) {
    const agentIds = new Set<string>();
    let allHaveId = true;
    for (const ag of matchingAgents) {
      const aid = typeof ag?.spaceId === "string" ? ag.spaceId.trim() : "";
      if (!aid) {
        allHaveId = false;
        break;
      }
      agentIds.add(aid);
    }
    if (allHaveId && agentIds.size === 1) {
      const onlyId = [...agentIds][0]!;
      if (!spaces?.length || spaces.some((sp) => typeof sp?.id === "string" && sp.id.trim() === onlyId)) {
        return onlyId;
      }
    } else if (agentIds.size > 1) {
      return undefined;
    }
  }
  if (!spaces?.length) return undefined;
  const matchedIds = new Set<string>();
  for (const sp of spaces) {
    const name = typeof sp?.name === "string" ? sp.name.trim() : "";
    const id = typeof sp?.id === "string" ? sp.id.trim() : "";
    if (name === target && id) matchedIds.add(id);
  }
  if (matchedIds.size !== 1) return undefined;
  return [...matchedIds][0];
}

export function buildMobileSpaceDeletePayload(
  spaceName: string,
  authoritativeSpaceId?: string | null,
  expectedAgentKeys?: readonly string[],
  hostAgents?: readonly MobileAgentLike[],
): MobileSpaceDeletePayload {
  const cleanName = spaceName.trim();
  const cleanId = typeof authoritativeSpaceId === "string" ? authoritativeSpaceId.trim() : "";
  const toLocal = (k: string) => {
    const t = k.trim();
    const hcIdx = t.indexOf("/hc:");
    const herdrIdx = hcIdx < 0 ? t.indexOf("/herdr:") : -1;
    return (hcIdx >= 0 ? t.slice(hcIdx + 4) : herdrIdx >= 0 ? t.slice(herdrIdx + 7) : t.startsWith("hc:") ? t.slice(3) : t.startsWith("herdr:") ? t.slice(6) : t).trim();
  };
  const expectedTerminals = Array.isArray(expectedAgentKeys)
    ? [...new Set(expectedAgentKeys.map(toLocal).filter(Boolean))]
    : undefined;
  let expectedTerminalGenerations: Record<string, { createdMs?: number; pid?: number }> | undefined;
  if (Array.isArray(expectedAgentKeys) && Array.isArray(hostAgents) && hostAgents.length > 0) {
    const byKey = new Map(hostAgents.map((a) => [a.key, a]));
    const gens: Record<string, { createdMs?: number; pid?: number }> = {};
    for (const k of expectedAgentKeys) {
      const ag = byKey.get(k);
      const local = toLocal(k);
      if (!local || !ag) continue;
      const cm = typeof ag.terminalCreatedMs === "number" && Number.isFinite(ag.terminalCreatedMs) ? ag.terminalCreatedMs : undefined;
      const tp = typeof ag.terminalPid === "number" && Number.isFinite(ag.terminalPid) ? ag.terminalPid : undefined;
      if (cm !== undefined || tp !== undefined) {
        gens[local] = { ...(cm !== undefined ? { createdMs: cm } : {}), ...(tp !== undefined ? { pid: tp } : {}) };
      }
    }
    if (Object.keys(gens).length > 0) expectedTerminalGenerations = gens;
  }
  return {
    ...(cleanId ? { spaceId: cleanId } : {}),
    spaceName: cleanName,
    ...(expectedTerminals !== undefined ? { expectedTerminals } : {}),
    ...(expectedTerminalGenerations ? { expectedTerminalGenerations } : {}),
  };
}

export function describeMobileSpaceCloseBody(count: number, hostName?: string | null): string {
  const running = Math.max(0, count);
  const cleanHost = typeof hostName === "string" ? hostName.trim() : "";
  const hostPrefix = cleanHost ? `「${cleanHost}」上的` : "";
  if (running === 0) {
    return `仅从列表移除${hostPrefix}这个空空间，磁盘上的文件夹与代码文件不会被删除。`;
  }
  return `将关闭${hostPrefix}这个空间并结束其中 ${running} 个运行中的终端或会话，磁盘上的文件夹与代码文件不会被删除。`;
}

export function mobileSpaceCloseKey(host: string, spaceId: string | undefined, name: string): string {
  const h = host.trim();
  const id = spaceId?.trim();
  return id ? `${h}\u0000id:${id}` : `${h}\u0000name:${name.trim()}`;
}

function hasAgentOverlap(a: ReadonlySet<string>, b: readonly string[]): boolean {
  if (a.size === 0 || b.length === 0) return false;
  for (const k of b) if (a.has(k)) return true;
  return false;
}

function findActiveOrConfirmedRecord(
  host: string,
  spaceId: string | undefined,
  name: string,
  agentKeys: readonly string[] = [],
  scopeId?: string,
  nowMs = Date.now(),
): MobileSpaceCloseRecord | null {
  pruneExpiredConfirmed(nowMs);
  const h = host.trim();
  const cleanId = spaceId?.trim();
  const cleanName = name.trim();
  const matchesScope = (rec: MobileSpaceCloseRecord): boolean =>
    rec.state === "closing" || !scopeId || !rec.scopeId || rec.scopeId === scopeId;
  const exactKey = mobileSpaceCloseKey(h, cleanId, cleanName);
  const exact = closeRecords.get(exactKey);
  if (exact && matchesScope(exact)) {
    if (exact.state !== "owner_changed" || hasAgentOverlap(exact.agentKeys, agentKeys)) return exact;
  }

  for (const rec of closeRecords.values()) {
    if (rec.host !== h || !matchesScope(rec)) continue;
    if (rec.state === "owner_changed") {
      if (rec.name === cleanName && hasAgentOverlap(rec.agentKeys, agentKeys)) return rec;
      continue;
    }
    // Two distinct known spaceIds are distinct entities.
    if (cleanId && rec.spaceId && cleanId !== rec.spaceId) continue;
    if (rec.name !== cleanName) continue;
    // Cold-to-warm or warm-to-cold transition while actively closing stays single-flight by agentKeys.
    // Once an orphan-only close (where spaces.list was already loaded without this space) is confirmed,
    // a newly appearing authoritative spaceId supersedes it; a truly cold close stays pinned to its old agentKeys.
    if (!rec.spaceId && cleanId) {
      if (rec.state === "closing" && (hasAgentOverlap(rec.agentKeys, agentKeys) || rec.agentKeys.size === 0)) {
        return rec;
      }
      if (!rec.hadCachedSpacesAtStart && hasAgentOverlap(rec.agentKeys, agentKeys)) {
        return rec;
      }
      continue;
    }
    if (rec.spaceId && !cleanId && hasAgentOverlap(rec.agentKeys, agentKeys)) {
      return rec;
    }
  }
  return null;
}

/** True ONLY while a close RPC for this pinned space is actively in flight (not after confirmed/failed). */
export function isMobileSpaceClosing(host: string, spaceId: string | undefined, name: string): boolean {
  const h = host.trim();
  const cleanId = spaceId?.trim();
  if (cleanId) {
    return closeRecords.get(mobileSpaceCloseKey(h, cleanId, name))?.state === "closing";
  }
  const cleanName = name.trim();
  if (!cleanName) return false;
  const byName = closeRecords.get(mobileSpaceCloseKey(h, undefined, cleanName));
  return Boolean(byName && !byName.spaceId && byName.state === "closing");
}

/**
 * Returns true if `agent` belongs to a space currently closing OR recently confirmed closed,
 * while NEVER hiding a newly created same-name successor space (different `spaceId` and fresh agent key).
 */
export function isMobileAgentHiddenBySpaceClose(
  agent: MobileAgentLike,
  spaceName: string | null | undefined,
  resolvedSpaceId?: string,
  scopeToken?: string,
  nowMs = Date.now(),
): boolean {
  if (closeRecords.size === 0) return false;
  const h = agent.deviceId.trim();
  const cleanName = (spaceName ?? "").trim();
  const cleanId = (typeof agent.spaceId === "string" ? agent.spaceId.trim() : "") || resolvedSpaceId?.trim() || "";
  const scopeId = normalizeMobileCloseScope(scopeToken);
  for (const rec of closeRecords.values()) {
    if (isExpiredCloseRecord(rec, nowMs)) {
      if (isExpiredCloseRecord(rec, Date.now())) scheduleDeferredConfirmedPrune();
      continue;
    }
    if (rec.host !== h) continue;
    if (rec.state === "owner_changed") continue;
    if (rec.state === "confirmed" && scopeId && rec.scopeId && rec.scopeId !== scopeId) continue;
    // Once an orphan-only close (where spaces.list was loaded without this space) is confirmed,
    // a later authoritative spaceId in spaces.list supersedes it. A truly cold close (`!hadCachedSpacesAtStart`)
    // continues to suppress its exact old agent keys even when a delayed pre-close spaces.list arrives.
    if (rec.state === "confirmed" && !rec.spaceId && rec.hadCachedSpacesAtStart && cleanId) continue;
    // If this agent has already moved to another space, never hide it as part of the closed space.
    if (cleanName && rec.name && cleanName !== rec.name) continue;
    // If this exact agent belonged to the closing/deleted space, keep it hidden even during cold->warm transitions
    // or stale-inbox lag (never hides a replacement agent with a new key!).
    if (rec.agentKeys.has(agent.key)) return true;
    if (cleanId && rec.spaceId) {
      if (cleanId === rec.spaceId) return true;
      continue;
    }
    if (!rec.spaceId && !cleanId && cleanName && rec.name === cleanName) return true;
  }
  return false;
}

/**
 * Single-source-of-truth space-close visibility predicate shared across session hubs,
 * quick-resume capsules, Home quick pill, and V3 inbox/needs-you counters.
 */
export function isMobileAgentHiddenInSpaceCatalog(
  agent: MobileAgentLike,
  getSpaces?: (hostId: string) => readonly SpaceInfoLike[] | undefined,
  scopeToken?: string,
  nowMs = Date.now(),
): boolean {
  if (closeRecords.size === 0) return false;
  const spaces = getSpaces?.(agent.deviceId);
  const spName = resolveMobileAgentSpace(agent, spaces);
  const resolvedId = spName ? resolveAuthoritativeSpaceId(spaces, spName) : undefined;
  return isMobileAgentHiddenBySpaceClose(agent, spName, resolvedId, scopeToken, nowMs);
}

export function isUnverifiedMobileError(
  err: { code?: string; message?: string; uncertain?: boolean } | null | undefined,
): boolean {
  if (!err || typeof err !== "object") return false;
  // Authoritative transport contract (`RelayError` / `DirectError`):
  // `uncertain === true` means the RPC was already on the wire when the link dropped / timed out;
  // `uncertain === false` means it was rejected locally or by relay before reaching the host.
  if (err.uncertain === true) return true;
  if (err.uncertain === false) return false;
  const code = (err.code ?? "").toLowerCase();
  if (
    code === "forbidden" ||
    code === "bad_request" ||
    code === "conflict" ||
    code === "not_found" ||
    code === "unsupported" ||
    code === "unauthorized" ||
    code === "internal"
  ) {
    return false;
  }
  if (code === "timeout" || code === "disconnected") return true;
  const msg = err.message ?? "";
  if (/未连上|没连上|不在线|连接已关闭|连接刚断开|not connected|host offline/i.test(msg)) {
    return false;
  }
  return /timeout|timed out|超时|没有响应|没有及时回应|电脑端断开了连接|直连断开了|连接断开|已断开连接/i.test(msg);
}

/** Strictly validates a `spaces.list` probe payload; rejects malformed containers or incomplete entries. */
export function parseVerifiedMobileSpacesList(probe: unknown): SpaceInfoLike[] | null {
  if (!probe || typeof probe !== "object" || Array.isArray(probe)) return null;
  if ((probe as { ok?: unknown }).ok === false || (probe as { error?: unknown }).error) return null;
  const raw = (probe as { spaces?: unknown }).spaces;
  if (!Array.isArray(raw)) return null;
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    const name = typeof rec.name === "string" ? rec.name.trim() : "";
    if (!id || !name) return null;
  }
  return raw as SpaceInfoLike[];
}

function isSpacePresentInList(spaces: readonly SpaceInfoLike[], spaceId: string | undefined, spaceName: string): boolean {
  if (spaceId) return spaces.some((sp) => typeof sp?.id === "string" && sp.id.trim() === spaceId.trim());
  const clean = spaceName.trim();
  return Boolean(clean && spaces.some((sp) => typeof sp?.name === "string" && sp.name.trim() === clean));
}

function detectSuccessorSpace(
  spaces: readonly SpaceInfoLike[] | undefined,
  spaceId: string | undefined,
  spaceName: string,
): boolean {
  const cleanId = spaceId?.trim();
  const cleanName = spaceName.trim();
  if (!cleanId || !cleanName || !Array.isArray(spaces)) return false;
  return spaces.some(
    (sp) =>
      typeof sp?.id === "string" &&
      sp.id.trim() !== "" &&
      sp.id.trim() !== cleanId &&
      typeof sp?.name === "string" &&
      sp.name.trim() === cleanName,
  );
}

export function runNonBlockingMobileSpaceDelete(opts: {
  target: MobileSpaceCloseTarget;
  scopeToken?: string;
  agentKeys?: readonly string[];
  expectedAgentKeys?: readonly string[];
  hostAgents?: readonly MobileAgentLike[];
  getCurrentSpaces?: () => readonly SpaceInfoLike[] | undefined;
  callRpc: (host: string, method: string, params: Record<string, unknown>) => Promise<unknown>;
  dismissDialog: () => void;
  onConfirmed?: (opts: { hasSuccessor: boolean }) => void;
  onSpacesVerified?: (spaces: SpaceInfoLike[]) => void;
  onRefresh: () => void;
  onToast: (message: string) => void;
}): Promise<MobileSpaceCloseResult> {
  const { target, scopeToken, agentKeys = [], expectedAgentKeys, hostAgents, getCurrentSpaces, callRpc, dismissDialog, onConfirmed, onSpacesVerified, onRefresh, onToast } = opts;
  // Dismiss dialog synchronously before any RPC work so the screen is never locked.
  dismissDialog();

  const currentSpacesAtStart = getCurrentSpaces?.();
  const expectedKeys = expectedAgentKeys ?? target.expectedAgentKeys;
  const liveByKey = Array.isArray(hostAgents) ? new Map(hostAgents.map((a) => [a.key, a])) : null;

  // 0) Authoritative `spaceId` consistency & legacy `where` ambiguity check across involved agents:
  //    Never guess by longest prefix when a legacy agent's `where` matches multiple catalog spaces
  //    (e.g. `"甲空间"` + tab `"验收"` vs space `"甲空间 / 验收"`).
  if (liveByKey) {
    const involvedKeys = new Set<string>(agentKeys);
    if (Array.isArray(expectedKeys)) for (const k of expectedKeys) involvedKeys.add(k);
    const seenAuthIds = new Set<string>();
    for (const k of involvedKeys) {
      const ag = liveByKey.get(k);
      if (!ag) continue;
      const aid = typeof ag.spaceId === "string" ? ag.spaceId.trim() : "";
      if (aid) seenAuthIds.add(aid);
      if (Array.isArray(currentSpacesAtStart) && currentSpacesAtStart.length > 1 && matchMobileAgentSpaces(ag, currentSpacesAtStart).length > 1) {
        onRefresh();
        onToast(`空间「${target.name}」与同名路径存在歧义，暂无法确认归属，请刷新后再试`);
        return Promise.resolve("failed");
      }
    }
    const pinnedId = target.spaceId?.trim() || "";
    if (seenAuthIds.size > 1 || (pinnedId && seenAuthIds.size === 1 && !seenAuthIds.has(pinnedId))) {
      onRefresh();
      onToast(`空间「${target.name}」归属已变化，请刷新后再试`);
      return Promise.resolve("failed");
    }
  }

  // Guard against membership drift while the confirmation dialog stayed open:
  // 1a) Unpinned (cold) close where none of the observed agents remain live -> abort & refresh (never send name-only delete).
  // 1b) Any observed agent is still alive on this host yet moved/reclassified out of this space -> abort & refresh.
  // 1c) Unpinned close where visible source disappeared leaving only hidden shell(s) -> abort & refresh.
  // 2) Live membership grew or gained new unconfirmed sessions -> abort & ask user to re-confirm with updated scope.
  if (Array.isArray(expectedKeys) && expectedKeys.length > 0) {
    const expectedSet = new Set(expectedKeys);
    const currentKeySet = new Set(agentKeys);
    if (!target.spaceId?.trim() && !hasAgentOverlap(expectedSet, agentKeys)) {
      onRefresh();
      onToast(
        agentKeys.length === 0
          ? `空间「${target.name}」的会话已不存在，已刷新列表`
          : `空间「${target.name}」已变化，请确认后再关闭`,
      );
      return Promise.resolve("failed");
    }
    if (liveByKey && expectedKeys.some((k) => liveByKey.has(k) && !currentKeySet.has(k))) {
      onRefresh();
      onToast(`空间「${target.name}」归属已更新，请重新确认后再关闭`);
      return Promise.resolve("failed");
    }
    if (
      !target.spaceId?.trim() &&
      liveByKey &&
      agentKeys.length > 0 &&
      agentKeys.length < expectedKeys.length &&
      agentKeys.every((k) => liveByKey.get(k)?.isShell === true)
    ) {
      onRefresh();
      onToast(`空间「${target.name}」内容已变化，请刷新后重新确认`);
      return Promise.resolve("failed");
    }
    if (agentKeys.some((k) => !expectedSet.has(k)) || agentKeys.length > Math.max(target.count, expectedKeys.length)) {
      onToast(`空间「${target.name}」当前已有 ${agentKeys.length} 个运行中的终端或会话，请重新确认后再关闭`);
      return Promise.resolve("failed");
    }
  }

  const scopeId = normalizeMobileCloseScope(scopeToken);
  const existing = findActiveOrConfirmedRecord(target.host, target.spaceId, target.name, agentKeys, scopeId);
  if (existing) {
    if (existing.state === "owner_changed") {
      onRefresh();
      onToast(`空间「${target.name}」归属尚未同步，请等待列表刷新后再关闭`);
      return Promise.resolve("failed");
    }
    return Promise.resolve("duplicate");
  }

  const key = mobileSpaceCloseKey(target.host, target.spaceId, target.name);
  const record: MobileSpaceCloseRecord = {
    key,
    ...(scopeId ? { scopeId } : {}),
    host: target.host.trim(),
    ...(target.spaceId?.trim() ? { spaceId: target.spaceId.trim() } : {}),
    hadCachedSpacesAtStart: Array.isArray(currentSpacesAtStart),
    name: target.name.trim(),
    agentKeys: new Set(agentKeys),
    state: "closing",
    updatedAt: Date.now(),
  };
  closeRecords.set(key, record);
  notifyMobileClosingChange();

  const payload = buildMobileSpaceDeletePayload(target.name, target.spaceId, expectedKeys, hostAgents);
  return (async (): Promise<MobileSpaceCloseResult> => {
    let outcome: "confirmed" | "failed" | "unverified" = "unverified";
    let failMsg = "";
    let failCode = "";
    try {
      const res = await callRpc(target.host, "space.delete", payload as unknown as Record<string, unknown>);
      if (res && typeof res === "object" && (res as { ok?: unknown }).ok === true) {
        outcome = "confirmed";
      } else if (res && typeof res === "object" && (res as { ok?: unknown }).ok === false) {
        outcome = "failed";
        const r = res as { message?: unknown; error?: unknown };
        failMsg =
          typeof r.message === "string" && r.message.trim()
            ? r.message.trim()
            : typeof r.error === "string" && r.error.trim()
              ? r.error.trim()
              : "关闭空间失败";
      } else {
        outcome = "unverified";
      }
    } catch (e) {
      const err = e as { code?: string; message?: string; uncertain?: boolean };
      failCode = typeof err?.code === "string" ? err.code : "";
      outcome = isUnverifiedMobileError(err) ? "unverified" : "failed";
      failMsg = err?.message || "关闭空间失败";
    }

    if (outcome === "confirmed") {
      closeRecords.set(key, { ...record, state: "confirmed", updatedAt: Date.now() });
      notifyMobileClosingChange();
      const hasSuccessor = detectSuccessorSpace(getCurrentSpaces?.(), target.spaceId, target.name);
      onConfirmed?.({ hasSuccessor });
      onRefresh();
      onToast(`已关闭空间「${target.name}」`);
      return "confirmed";
    }

    if (outcome === "unverified") {
      let confirmedPresent = false;
      let ownerChanged = false;
      try {
        const probe = await callRpc(target.host, "spaces.list", {});
        const spaces = parseVerifiedMobileSpacesList(probe);
        if (spaces) onSpacesVerified?.(spaces);
        if (spaces && !isSpacePresentInList(spaces, target.spaceId, target.name)) {
          closeRecords.set(key, { ...record, state: "confirmed", updatedAt: Date.now() });
          notifyMobileClosingChange();
          const hasSuccessor = detectSuccessorSpace(spaces, target.spaceId, target.name);
          onConfirmed?.({ hasSuccessor });
          onRefresh();
          onToast(`已关闭空间「${target.name}」`);
          return "confirmed";
        }
        if (spaces && isSpacePresentInList(spaces, target.spaceId, target.name)) {
          const liveOwnerId = resolveAuthoritativeSpaceId(spaces, target.name);
          const pinnedStillOwnsName = Boolean(
            target.spaceId?.trim() &&
              spaces.some(
                (sp) =>
                  typeof sp?.id === "string" &&
                  sp.id.trim() === target.spaceId!.trim() &&
                  typeof sp?.name === "string" &&
                  sp.name.trim() === target.name.trim(),
              ),
          );
          if (pinnedStillOwnsName || !liveOwnerId) {
            confirmedPresent = true;
          } else {
            // Either the pinned spaceId was renamed while another spaceId now owns `target.name`,
            // or a cold unpinned close cannot prove `liveOwnerId` matches the stale pre-probe agents.
            ownerChanged = true;
          }
        }
      } catch {
        // Stay honest when verification probe also fails.
      }
      if (ownerChanged && record.agentKeys.size > 0) {
        closeRecords.set(key, { ...record, state: "owner_changed", updatedAt: Date.now() });
        notifyMobileClosingChange();
        onRefresh();
        onToast(`空间「${target.name}」归属已变化，请等待列表刷新后再操作`);
        return "unverified";
      }
      closeRecords.delete(key);
      notifyMobileClosingChange();
      onRefresh();
      onToast(
        confirmedPresent
          ? `未确认关闭，空间「${target.name}」仍在运行`
          : `未能确认空间「${target.name}」是否已关闭，请刷新后核实`,
      );
      return "unverified";
    }

    closeRecords.delete(key);
    notifyMobileClosingChange();
    if (failCode === "conflict") onRefresh();
    onToast(failMsg || "关闭空间失败");
    return "failed";
  })();
}

export function resetMobileSpaceCloseForTest(): void {
  const had = closeRecords.size > 0;
  closeRecords.clear();
  observedFilters.clear();
  if (had) notifyMobileClosingChange();
}
