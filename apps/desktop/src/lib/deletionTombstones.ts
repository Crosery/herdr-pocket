/**
 * Persisted TTL-bounded deletion tombstones for workspace spaces and browser spaces.
 *
 * Prevents deleted items from resurrecting across immediate page reloads, WebSocket reconnects,
 * stale `spaces.list` / `herdr-app` / `browser.status` / `ui_state` snapshot replays, or
 * in-flight polling races. Zero React or DOM globals required at import time.
 */

export const DELETION_TOMBSTONES_STORAGE_KEY = "herdr-pocket-deletion-tombstones-v1";
export const SHELL_CAUSAL_OPS_STORAGE_KEY = "herdr-pocket-shell-ops-v1";

/**
 * Retention window covering immediate reloads, reconnects, and delayed cross-device snapshot
 * replays without permanently blocking future reuse. Explicit recreation clears matching entries.
 */
export const SPACE_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
export const BROWSER_SPACE_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
export const PROJECT_BOT_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
export const BOT_ROOM_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
export const MAX_TOMBSTONE_ENTRIES = 256;

export interface SpaceDeletionTombstone {
  deviceId: string;
  spaceId?: string;
  spaceName?: string;
  spaceKey?: string;
  deletedAt: number;
  expiresAt: number;
}

export interface BrowserSpaceDeletionTombstone {
  /** Owning host ID, `"__local__"`, or `"*"` when deleted globally by spaceId. */
  hostId: string;
  spaceId: string;
  deletedAt: number;
  expiresAt: number;
}

export interface IdDeletionTombstone {
  id: string;
  deletedAt: number;
  expiresAt: number;
}

interface PersistedTombstonesV1 {
  version: 1;
  spaces: SpaceDeletionTombstone[];
  browserSpaces: BrowserSpaceDeletionTombstone[];
  projectBots: IdDeletionTombstone[];
  botRooms: IdDeletionTombstone[];
}

let cachedRaw: string | null | undefined = undefined;
let cachedState: PersistedTombstonesV1 = { version: 1, spaces: [], browserSpaces: [], projectBots: [], botRooms: [] };

function emptyState(): PersistedTombstonesV1 {
  return { version: 1, spaces: [], browserSpaces: [], projectBots: [], botRooms: [] };
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage !== "undefined" ? localStorage : null;
  } catch {
    return null;
  }
}

function sanitizeSpaceEntry(raw: unknown): SpaceDeletionTombstone | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const deviceId = typeof r.deviceId === "string" ? r.deviceId.trim() : "";
  const spaceId = typeof r.spaceId === "string" && r.spaceId.trim() ? r.spaceId.trim() : undefined;
  const spaceName = typeof r.spaceName === "string" && r.spaceName.trim() ? r.spaceName.trim() : undefined;
  const spaceKey = typeof r.spaceKey === "string" && r.spaceKey.trim() ? r.spaceKey.trim() : undefined;
  const deletedAt = typeof r.deletedAt === "number" && Number.isFinite(r.deletedAt) ? r.deletedAt : 0;
  const expiresAt = typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt) ? r.expiresAt : 0;
  if (!deviceId || (!spaceId && !spaceName && !spaceKey) || expiresAt <= 0) return null;
  return {
    deviceId,
    ...(spaceId ? { spaceId } : {}),
    ...(spaceName ? { spaceName } : {}),
    ...(spaceKey ? { spaceKey } : {}),
    deletedAt,
    expiresAt,
  };
}

function sanitizeBrowserEntry(raw: unknown): BrowserSpaceDeletionTombstone | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const hostId = typeof r.hostId === "string" && r.hostId.trim() ? r.hostId.trim() : "*";
  const spaceId = typeof r.spaceId === "string" ? r.spaceId.trim() : "";
  const deletedAt = typeof r.deletedAt === "number" && Number.isFinite(r.deletedAt) ? r.deletedAt : 0;
  const expiresAt = typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt) ? r.expiresAt : 0;
  if (!spaceId || expiresAt <= 0) return null;
  return { hostId, spaceId, deletedAt, expiresAt };
}

function sanitizeIdEntry(raw: unknown): IdDeletionTombstone | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === "string" ? r.id.trim() : "";
  const deletedAt = typeof r.deletedAt === "number" && Number.isFinite(r.deletedAt) ? r.deletedAt : 0;
  const expiresAt = typeof r.expiresAt === "number" && Number.isFinite(r.expiresAt) ? r.expiresAt : 0;
  if (!id || expiresAt <= 0) return null;
  return { id, deletedAt, expiresAt };
}

function readState(nowMs = Date.now()): PersistedTombstonesV1 {
  const storage = getStorage();
  if (storage) {
    try {
      const raw = storage.getItem(DELETION_TOMBSTONES_STORAGE_KEY);
      if (raw !== cachedRaw) {
        cachedRaw = raw;
        if (!raw) {
          cachedState = emptyState();
        } else {
          const parsed = JSON.parse(raw) as Partial<PersistedTombstonesV1> | null;
          cachedState = {
            version: 1,
            spaces: Array.isArray(parsed?.spaces)
              ? parsed!.spaces.map(sanitizeSpaceEntry).filter((x): x is SpaceDeletionTombstone => x !== null)
              : [],
            browserSpaces: Array.isArray(parsed?.browserSpaces)
              ? parsed!.browserSpaces
                  .map(sanitizeBrowserEntry)
                  .filter((x): x is BrowserSpaceDeletionTombstone => x !== null)
              : [],
            projectBots: Array.isArray(parsed?.projectBots)
              ? parsed!.projectBots.map(sanitizeIdEntry).filter((x): x is IdDeletionTombstone => x !== null)
              : [],
            botRooms: Array.isArray(parsed?.botRooms)
              ? parsed!.botRooms.map(sanitizeIdEntry).filter((x): x is IdDeletionTombstone => x !== null)
              : [],
          };
        }
      }
    } catch {
      cachedRaw = null;
      cachedState = emptyState();
    }
  }

  const liveSpaces = cachedState.spaces.filter((t) => t.expiresAt > nowMs);
  const liveBrowser = cachedState.browserSpaces.filter((t) => t.expiresAt > nowMs);
  const liveBots = cachedState.projectBots.filter((t) => t.expiresAt > nowMs);
  const liveRooms = cachedState.botRooms.filter((t) => t.expiresAt > nowMs);
  if (
    liveSpaces.length !== cachedState.spaces.length ||
    liveBrowser.length !== cachedState.browserSpaces.length ||
    liveBots.length !== cachedState.projectBots.length ||
    liveRooms.length !== cachedState.botRooms.length
  ) {
    cachedState = { version: 1, spaces: liveSpaces, browserSpaces: liveBrowser, projectBots: liveBots, botRooms: liveRooms };
    writeState(cachedState);
  }
  return cachedState;
}

function writeState(next: PersistedTombstonesV1): void {
  const bounded: PersistedTombstonesV1 = {
    version: 1,
    spaces: next.spaces.slice(-MAX_TOMBSTONE_ENTRIES),
    browserSpaces: next.browserSpaces.slice(-MAX_TOMBSTONE_ENTRIES),
    projectBots: next.projectBots.slice(-MAX_TOMBSTONE_ENTRIES),
    botRooms: next.botRooms.slice(-MAX_TOMBSTONE_ENTRIES),
  };
  cachedState = bounded;
  const storage = getStorage();
  if (!storage) return;
  try {
    if (
      bounded.spaces.length === 0 &&
      bounded.browserSpaces.length === 0 &&
      bounded.projectBots.length === 0 &&
      bounded.botRooms.length === 0
    ) {
      storage.removeItem(DELETION_TOMBSTONES_STORAGE_KEY);
      cachedRaw = null;
      return;
    }
    const raw = JSON.stringify(bounded);
    storage.setItem(DELETION_TOMBSTONES_STORAGE_KEY, raw);
    cachedRaw = raw;
  } catch {
    // Ignore storage quota/private-mode errors; in-memory state still guards this session.
  }
}

export function parseCanonicalSpaceKey(spaceKey: string | null | undefined): { deviceId: string; spaceName: string } | null {
  if (typeof spaceKey !== "string" || !spaceKey) return null;
  const sep = spaceKey.indexOf("\u0000");
  if (sep <= 0) return null;
  const deviceId = spaceKey.slice(0, sep).trim();
  const spaceName = spaceKey.slice(sep + 1).trim();
  if (!deviceId || !spaceName) return null;
  return { deviceId, spaceName };
}

/** Synchronously persists a deletion tombstone for a workspace space. */
export function markSpaceDeleted(
  input: { deviceId: string; spaceId?: string | null; spaceName?: string | null; spaceKey?: string | null },
  nowMs = Date.now(),
): void {
  const parsedKey = parseCanonicalSpaceKey(input.spaceKey);
  const deviceId = (input.deviceId || parsedKey?.deviceId || "").trim();
  const spaceId = typeof input.spaceId === "string" && input.spaceId.trim() ? input.spaceId.trim() : undefined;
  const spaceName =
    (typeof input.spaceName === "string" && input.spaceName.trim() ? input.spaceName.trim() : undefined) ??
    parsedKey?.spaceName;
  const spaceKey =
    (typeof input.spaceKey === "string" && input.spaceKey.trim() ? input.spaceKey.trim() : undefined) ??
    (deviceId && spaceName ? `${deviceId}\u0000${spaceName}` : undefined);
  if (!deviceId || (!spaceId && !spaceName && !spaceKey)) return;

  const cur = readState(nowMs);
  const filtered = cur.spaces.filter(
    (t) =>
      !(
        t.deviceId === deviceId &&
        ((spaceId && t.spaceId === spaceId) ||
          (spaceName && t.spaceName === spaceName) ||
          (spaceKey && t.spaceKey === spaceKey))
      ),
  );
  filtered.push({
    deviceId,
    ...(spaceId ? { spaceId } : {}),
    ...(spaceName ? { spaceName } : {}),
    ...(spaceKey ? { spaceKey } : {}),
    deletedAt: nowMs,
    expiresAt: nowMs + SPACE_TOMBSTONE_TTL_MS,
  });
  writeState({ ...cur, spaces: filtered });
  if (spaceKey || spaceId) {
    recordShellCausalOp({
      kind: "delete_space",
      key: spaceKey ?? `${deviceId}\u0000${spaceName ?? spaceId ?? ""}`,
      deviceId,
      ...(spaceId ? { spaceId } : {}),
    });
  }
}

/**
 * Reconciles persisted space tombstones against a host's live `spaces.list`.
 * When a freshly created space reuses a previously deleted name with a NEW `spaceId`,
 * strips the superseded `spaceName`/`spaceKey` from the old `spaceId` tombstone (and causal log)
 * so the new space can be focused and persist files across reloads while keeping the old `spaceId` blocked.
 */
export function reconcileSpaceTombstonesWithLiveSpaces(
  deviceId: string | null | undefined,
  liveSpaces: readonly { id?: string | null; name?: string | null }[] | null | undefined,
  nowMs = Date.now(),
): void {
  const cleanDev = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!cleanDev || !Array.isArray(liveSpaces) || liveSpaces.length === 0) return;
  const liveByName = new Map<string, Set<string>>();
  for (const sp of liveSpaces) {
    const id = typeof sp?.id === "string" ? sp.id.trim() : "";
    const name = typeof sp?.name === "string" ? sp.name.trim() : "";
    if (!id || !name) continue;
    let set = liveByName.get(name);
    if (!set) {
      set = new Set<string>();
      liveByName.set(name, set);
    }
    set.add(id);
  }
  if (liveByName.size === 0) return;

  const cur = readState(nowMs);
  let changed = false;
  const nextSpaces = cur.spaces.map((t) => {
    if (t.deviceId !== cleanDev || !t.spaceId) return t;
    const candidateName = t.spaceName ?? parseCanonicalSpaceKey(t.spaceKey)?.spaceName;
    if (!candidateName) return t;
    const liveIds = liveByName.get(candidateName);
    if (!liveIds) return t;
    // A genuinely different live spaceId owns this name now -> unbind name/key from old tombstone!
    const hasReplacement = [...liveIds].some((lid) => lid !== t.spaceId);
    if (!hasReplacement || (!t.spaceName && !t.spaceKey)) return t;
    changed = true;
    clearShellCausalSpaceKeyOp(cleanDev, `${cleanDev}\u0000${candidateName}`, [...liveIds].find((lid) => lid !== t.spaceId)!);
    return { deviceId: t.deviceId, spaceId: t.spaceId, deletedAt: t.deletedAt, expiresAt: t.expiresAt };
  });
  if (changed) {
    writeState({ ...cur, spaces: nextSpaces });
  }
}

/** Clears matching space deletion tombstones when a space is explicitly recreated. */
export function clearSpaceDeleted(input: {
  deviceId: string;
  spaceId?: string | null;
  spaceName?: string | null;
  spaceKey?: string | null;
}): void {
  const parsedKey = parseCanonicalSpaceKey(input.spaceKey);
  const deviceId = (input.deviceId || parsedKey?.deviceId || "").trim();
  const spaceId = typeof input.spaceId === "string" && input.spaceId.trim() ? input.spaceId.trim() : undefined;
  const spaceName =
    (typeof input.spaceName === "string" && input.spaceName.trim() ? input.spaceName.trim() : undefined) ??
    parsedKey?.spaceName;
  const spaceKey =
    (typeof input.spaceKey === "string" && input.spaceKey.trim() ? input.spaceKey.trim() : undefined) ??
    (deviceId && spaceName ? `${deviceId}\u0000${spaceName}` : undefined);
  if (!deviceId) return;

  const cur = readState();
  const next = cur.spaces.filter(
    (t) =>
      !(
        t.deviceId === deviceId &&
        ((spaceId && t.spaceId === spaceId) ||
          (spaceName && t.spaceName === spaceName) ||
          (spaceKey && t.spaceKey === spaceKey))
      ),
  );
  if (next.length !== cur.spaces.length) {
    writeState({ ...cur, spaces: next });
  }
}

/**
 * Checks whether a workspace space is tombstoned as deleted.
 *
 * When BOTH the incoming space and a tombstone carry an explicit `spaceId`, a differing
 * `spaceId` indicates a freshly created replacement space reusing the same name and is NOT
 * suppressed.
 */
export function isSpaceDeleted(
  deviceId: string | null | undefined,
  spaceId?: string | null,
  spaceName?: string | null,
  nowMs = Date.now(),
): boolean {
  const cleanDev = typeof deviceId === "string" ? deviceId.trim() : "";
  if (!cleanDev) return false;
  const cleanId = typeof spaceId === "string" && spaceId.trim() ? spaceId.trim() : undefined;
  const cleanName = typeof spaceName === "string" && spaceName.trim() ? spaceName.trim() : undefined;
  if (!cleanId && !cleanName) return false;

  const cur = readState(nowMs);
  for (const t of cur.spaces) {
    if (t.deviceId !== cleanDev) continue;
    if (cleanId && t.spaceId) {
      if (t.spaceId === cleanId) return true;
      continue;
    }
    if (cleanId && t.spaceId === cleanId) return true;
    if (cleanName && (t.spaceName === cleanName || t.spaceKey === `${cleanDev}\u0000${cleanName}`)) {
      return true;
    }
  }
  return false;
}

/** Checks whether a canonical `${deviceId}\0${spaceName}` key is tombstoned as deleted. */
export function isSpaceKeyDeleted(spaceKey: string | null | undefined, nowMs = Date.now()): boolean {
  if (typeof spaceKey !== "string" || !spaceKey) return false;
  const parsed = parseCanonicalSpaceKey(spaceKey);
  const cur = readState(nowMs);
  for (const t of cur.spaces) {
    if (t.spaceKey === spaceKey) return true;
    if (parsed && t.deviceId === parsed.deviceId) {
      if (t.spaceName === parsed.spaceName || t.spaceId === parsed.spaceName) return true;
    }
  }
  return false;
}

/** Returns all active workspace space tombstones. */
export function listDeletedSpaces(nowMs = Date.now()): SpaceDeletionTombstone[] {
  return [...readState(nowMs).spaces];
}

/** Synchronously persists a host-scoped deletion tombstone for an AI or native browser space. */
export function markBrowserSpaceDeleted(hostId: string | null | undefined, spaceId: string, nowMs = Date.now()): void {
  const cleanSpace = typeof spaceId === "string" ? spaceId.trim() : "";
  if (!cleanSpace) return;
  const cleanHost = typeof hostId === "string" && hostId.trim() && hostId.trim() !== "*" ? hostId.trim() : "__local__";
  const cur = readState(nowMs);
  const filtered = cur.browserSpaces.filter(
    (t) => !(t.spaceId === cleanSpace && t.hostId === cleanHost),
  );
  filtered.push({
    hostId: cleanHost,
    spaceId: cleanSpace,
    deletedAt: nowMs,
    expiresAt: nowMs + BROWSER_SPACE_TOMBSTONE_TTL_MS,
  });
  writeState({ ...cur, browserSpaces: filtered });
  recordShellCausalOp({
    kind: "delete_browser",
    key: `${cleanHost}:${cleanSpace}`,
    deviceId: cleanHost,
    spaceId: cleanSpace,
  });
}

/** Clears browser space deletion tombstones when a space is explicitly created or opened anew. */
export function clearBrowserSpaceDeleted(spaceId: string, hostId?: string | null): void {
  const cleanSpace = typeof spaceId === "string" ? spaceId.trim() : "";
  if (!cleanSpace) return;
  const cleanHost = typeof hostId === "string" && hostId.trim() ? hostId.trim() : "__local__";
  const cur = readState();
  const next = cur.browserSpaces.filter(
    (t) => !(t.spaceId === cleanSpace && (t.hostId === cleanHost || t.hostId === "*")),
  );
  if (next.length !== cur.browserSpaces.length) {
    writeState({ ...cur, browserSpaces: next });
  }
}

/** Checks whether `(hostId, spaceId)` is tombstoned as deleted (strictly host-scoped; never crosses machines). */
export function isBrowserSpaceDeleted(
  hostId: string | null | undefined,
  spaceId: string | null | undefined,
  nowMs = Date.now(),
): boolean {
  const cleanSpace = typeof spaceId === "string" ? spaceId.trim() : "";
  if (!cleanSpace) return false;
  const cleanHost = typeof hostId === "string" && hostId.trim() ? hostId.trim() : "__local__";
  const cur = readState(nowMs);
  for (const t of cur.browserSpaces) {
    if (t.spaceId !== cleanSpace) continue;
    if (t.hostId === cleanHost) return true;
  }
  return false;
}

/** Checks whether a local native browser `spaceId` is tombstoned on `"__local__"`. */
export function isBrowserSpaceIdDeleted(spaceId: string | null | undefined, nowMs = Date.now()): boolean {
  return isBrowserSpaceDeleted("__local__", spaceId, nowMs);
}

/**
 * Returns canonical `${hostId}:${spaceId}` tombstone keys for Browser Hub and topbar badges.
 */
export function getDeletedBrowserSpaceKeys(nowMs = Date.now(), _extraHostIds?: Iterable<string>): Set<string> {
  const cur = readState(nowMs);
  const out = new Set<string>();
  for (const t of cur.browserSpaces) {
    if (t.hostId && t.hostId !== "*") {
      out.add(`${t.hostId}:${t.spaceId}`);
    } else {
      out.add(`__local__:${t.spaceId}`);
    }
  }
  return out;
}

/** Synchronously persists a deletion tombstone for a project collaboration bot. */
export function markProjectBotDeleted(projectId: string, nowMs = Date.now()): void {
  const cleanId = typeof projectId === "string" ? projectId.trim() : "";
  if (!cleanId) return;
  const cur = readState(nowMs);
  const filtered = cur.projectBots.filter((t) => t.id !== cleanId);
  filtered.push({ id: cleanId, deletedAt: nowMs, expiresAt: nowMs + PROJECT_BOT_TOMBSTONE_TTL_MS });
  writeState({ ...cur, projectBots: filtered });
}

/** Clears a project bot tombstone when explicitly recreated. */
export function clearProjectBotDeleted(projectId: string): void {
  const cleanId = typeof projectId === "string" ? projectId.trim() : "";
  if (!cleanId) return;
  const cur = readState();
  const next = cur.projectBots.filter((t) => t.id !== cleanId);
  if (next.length !== cur.projectBots.length) writeState({ ...cur, projectBots: next });
}

/** Clears all project bot tombstones (used on logout / server switch). */
export function clearAllProjectBotTombstones(): void {
  const cur = readState();
  if (cur.projectBots.length > 0) writeState({ ...cur, projectBots: [] });
}

/** Checks whether `projectId` is tombstoned as deleted. */
export function isProjectBotDeleted(projectId: string | null | undefined, nowMs = Date.now()): boolean {
  const cleanId = typeof projectId === "string" ? projectId.trim() : "";
  if (!cleanId) return false;
  return readState(nowMs).projectBots.some((t) => t.id === cleanId);
}

/** Synchronously persists a deletion tombstone for a collaboration room. */
export function markBotRoomDeleted(roomId: string, nowMs = Date.now()): void {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId) return;
  const cur = readState(nowMs);
  const filtered = cur.botRooms.filter((t) => t.id !== cleanId);
  filtered.push({ id: cleanId, deletedAt: nowMs, expiresAt: nowMs + BOT_ROOM_TOMBSTONE_TTL_MS });
  writeState({ ...cur, botRooms: filtered });
}

/** Clears a collaboration room tombstone when explicitly opened/admitted anew. */
export function clearBotRoomDeleted(roomId: string): void {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId) return;
  const cur = readState();
  const next = cur.botRooms.filter((t) => t.id !== cleanId);
  if (next.length !== cur.botRooms.length) writeState({ ...cur, botRooms: next });
}

/** Clears all collaboration room tombstones (used on logout / server switch). */
export function clearAllBotRoomTombstones(): void {
  const cur = readState();
  if (cur.botRooms.length > 0) writeState({ ...cur, botRooms: [] });
}

/** Checks whether `roomId` is tombstoned as deleted. */
export function isBotRoomDeleted(roomId: string | null | undefined, nowMs = Date.now()): boolean {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId) return false;
  return readState(nowMs).botRooms.some((t) => t.id === cleanId);
}

export interface BotSideSurfaceLike {
  tab: "assistant" | "bot" | "room";
  botId: string | null;
  roomId: string | null;
  backStack: Array<{ roomId: string | null; botId: string | null }>;
  draftByKey: Record<string, string>;
  draftVersionByKey: Record<string, number>;
  draftAttachmentsByKey?: Record<string, unknown[]>;
  deliveriesByKey?: Record<string, unknown[]>;
  scrollTopByKey: Record<string, number>;
}

/** Purely prunes a deleted `roomId` from `botSideSurfaceStore` state (active room, backStack, drafts, scroll). */
export function pruneDeletedRoomFromBotSideSurface<T extends BotSideSurfaceLike>(prev: T, roomId: string): T {
  const cleanId = typeof roomId === "string" ? roomId.trim() : "";
  if (!cleanId) return prev;
  const matchesKey = (k: string) => k === `room:${cleanId}` || k.endsWith(`:${cleanId}`);
  const pruneMap = <V,>(map: Record<string, V>): { next: Record<string, V>; changed: boolean } => {
    let changed = false;
    const out: Record<string, V> = {};
    for (const [k, v] of Object.entries(map)) {
      if (matchesKey(k)) changed = true;
      else out[k] = v;
    }
    return { next: changed ? out : map, changed };
  };
  const nextBackStack = prev.backStack.filter((f) => f.roomId !== cleanId);
  const backChanged = nextBackStack.length !== prev.backStack.length;
  const draftRes = pruneMap(prev.draftByKey);
  const verRes = pruneMap(prev.draftVersionByKey);
  const files = pruneMap(prev.draftAttachmentsByKey ?? {});
  const sends = pruneMap(prev.deliveriesByKey ?? {});
  const scrollRes = pruneMap(prev.scrollTopByKey);
  const activeMatch = prev.roomId === cleanId;
  if (!activeMatch && !backChanged && !draftRes.changed && !verRes.changed && !scrollRes.changed && !files.changed && !sends.changed) return prev;
  return {
    ...prev,
    ...(activeMatch ? { roomId: null, ...(prev.tab === "room" ? { tab: "assistant" as const } : {}) } : {}),
    ...(backChanged ? { backStack: nextBackStack } : {}),
    ...(draftRes.changed ? { draftByKey: draftRes.next } : {}),
    ...(verRes.changed ? { draftVersionByKey: verRes.next } : {}),
    ...(files.changed ? { draftAttachmentsByKey: files.next } : {}),
    ...(sends.changed ? { deliveriesByKey: sends.next } : {}),
    ...(scrollRes.changed ? { scrollTopByKey: scrollRes.next } : {}),
  };
}

export interface ShellCausalOp {
  seq: number;
  kind: "close_leaf" | "delete_space" | "delete_browser";
  key: string;
  deviceId?: string;
  spaceId?: string;
}

interface ShellCausalLogV1 {
  version: 1;
  seq: number;
  ops: ShellCausalOp[];
}

let cachedCausalRaw: string | null | undefined = undefined;
let cachedCausalLog: ShellCausalLogV1 = { version: 1, seq: 0, ops: [] };

function readCausalLog(): ShellCausalLogV1 {
  const storage = getStorage();
  if (storage) {
    try {
      const raw = storage.getItem(SHELL_CAUSAL_OPS_STORAGE_KEY);
      if (raw !== cachedCausalRaw) {
        cachedCausalRaw = raw;
        if (!raw) {
          cachedCausalLog = { version: 1, seq: 0, ops: [] };
        } else {
          const parsed = JSON.parse(raw) as Partial<ShellCausalLogV1> | null;
          const seq = typeof parsed?.seq === "number" && Number.isFinite(parsed.seq) && parsed.seq >= 0 ? Math.trunc(parsed.seq) : 0;
          const ops = Array.isArray(parsed?.ops)
            ? parsed!.ops.filter(
                (o): o is ShellCausalOp =>
                  Boolean(o) &&
                  typeof o === "object" &&
                  typeof o.seq === "number" &&
                  (o.kind === "close_leaf" || o.kind === "delete_space" || o.kind === "delete_browser") &&
                  typeof o.key === "string" &&
                  o.key.length > 0,
              )
            : [];
          cachedCausalLog = { version: 1, seq, ops };
        }
      }
    } catch {
      cachedCausalRaw = null;
      cachedCausalLog = { version: 1, seq: 0, ops: [] };
    }
  }
  return cachedCausalLog;
}

function writeCausalLog(next: ShellCausalLogV1): void {
  const bounded: ShellCausalLogV1 = {
    version: 1,
    seq: next.seq,
    ops: next.ops.slice(-MAX_TOMBSTONE_ENTRIES),
  };
  cachedCausalLog = bounded;
  const storage = getStorage();
  if (!storage) return;
  try {
    const raw = JSON.stringify(bounded);
    storage.setItem(SHELL_CAUSAL_OPS_STORAGE_KEY, raw);
    cachedCausalRaw = raw;
  } catch {
    // ignore storage errors
  }
}

/** Reads the current cross-window monotonic shell causal sequence number. */
export function readShellCausalSeq(): number {
  return readCausalLog().seq;
}

/** Allocates and persists a new monotonic sequence number when a window explicitly opens/creates an item. */
export function bumpShellCausalSeq(): number {
  const cur = readCausalLog();
  const nextSeq = cur.seq + 1;
  writeCausalLog({ ...cur, seq: nextSeq });
  return nextSeq;
}

/** Records a causal close/delete operation so sibling windows saving unrelated state never resurrect it. */
export function recordShellCausalOp(op: Omit<ShellCausalOp, "seq">): number {
  if (!op.key) return readCausalLog().seq;
  const cur = readCausalLog();
  const nextSeq = cur.seq + 1;
  const filtered = cur.ops.filter((o) => !(o.kind === op.kind && o.key === op.key && o.spaceId === op.spaceId));
  filtered.push({ ...op, seq: nextSeq });
  writeCausalLog({ version: 1, seq: nextSeq, ops: filtered });
  return nextSeq;
}

/** Strips superseded `spaceKey` from older `delete_space` causal ops when a fresh replacement `spaceId` owns that name. */
export function clearShellCausalSpaceKeyOp(deviceId: string, spaceKey: string, liveSpaceId: string): void {
  const cur = readCausalLog();
  let changed = false;
  const nextOps = cur.ops.map((o) => {
    if (o.kind !== "delete_space" || o.deviceId !== deviceId || o.key !== spaceKey) return o;
    if (o.spaceId && o.spaceId !== liveSpaceId) {
      changed = true;
      return { ...o, key: `__superseded_space__:${deviceId}:${o.spaceId}` };
    }
    return o;
  });
  if (changed) writeCausalLog({ ...cur, ops: nextOps });
}

/** Lists cross-window causal close/delete ops strictly newer than `sinceSeq`. */
export function listShellCausalOpsAfter(sinceSeq: number): ShellCausalOp[] {
  const cur = readCausalLog();
  if (cur.seq <= sinceSeq || cur.ops.length === 0) return [];
  return cur.ops.filter((o) => o.seq > sinceSeq);
}

/** Clears all persisted and in-memory deletion tombstones (for deterministic unit/E2E tests). */
export function clearDeletionTombstonesForTest(): void {
  cachedState = emptyState();
  cachedRaw = null;
  cachedCausalLog = { version: 1, seq: 0, ops: [] };
  cachedCausalRaw = null;
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(DELETION_TOMBSTONES_STORAGE_KEY);
      storage.removeItem(SHELL_CAUSAL_OPS_STORAGE_KEY);
    } catch {
      // ignore
    }
  }
}
