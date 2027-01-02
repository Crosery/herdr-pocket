import type { LaunchOption, SpaceInfo } from "@herdr-pocket/protocol";

export function normalizeSpaceFolderKey(p: string | undefined | null): string {
  if (!p) return "";
  const slash = p.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (slash.startsWith("~/")) return slash;
  const homeMatch = /^\/(?:Users|home)\/[^/]+(\/.*)?$/.exec(slash);
  if (homeMatch) return `~${homeMatch[1] || ""}`;
  return slash;
}

export interface CreatedAgentInfo {
  agentKey: string;
  terminalId?: string;
  hostId: string;
  spaceId?: string;
  tabId?: string;
  spaceName?: string;
  folder?: string;
  launcher: string;
}

export interface SpaceCreateHostSnapshot {
  spaces: SpaceInfo[];
  launchers: LaunchOption[];
  folders: string[];
  canCreate: boolean;
  reason?: string;
  updatedAt: number;
}

export interface QuickProjectRow {
  path: string;
  name: string;
  existing?: SpaceInfo;
}

export const LAST_LAUNCHER_KEY = "hp-last-create-launcher";
export const CREATE_SPACE_QUICK_ROWS_MAX = 5;
/** Freshness window (ms) for background pre-warming peer hosts' `spaces.list` snapshots. */
export const SPACE_CREATE_PREWARM_TTL_MS = 20_000;
/** Maximum concurrent peer-host `spaces.list` pre-warm RPCs launched when opening Create Space. */
export const SPACE_CREATE_PREWARM_CONCURRENCY = 4;

/** Immediate baseline launcher so the Create Space submit button is 0ms-clickable even on a cold cache. */
export const DEFAULT_SPACE_LAUNCHERS: readonly LaunchOption[] = [
  { id: "shell", label: "终端", takesTask: false },
];

const hostCache = new Map<string, SpaceCreateHostSnapshot>();
const inflightPrewarm = new Map<string, Promise<SpaceCreateHostSnapshot | null>>();

export function sortCreateLaunchers(launchers: readonly LaunchOption[]): LaunchOption[] {
  const list = launchers.length > 0 ? [...launchers] : [...DEFAULT_SPACE_LAUNCHERS];
  if (!list.some((l) => l.id === "shell")) {
    list.unshift({ id: "shell", label: "终端", takesTask: false });
  }
  return list.sort((a, b) => Number(b.id === "shell") - Number(a.id === "shell"));
}

export function spaceFolderBasename(p: string): string {
  return p.trim().replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || "";
}

export function suggestUniqueSpaceName(baseName: string, spaces: readonly SpaceInfo[]): string {
  const clean = baseName.trim() || "workspace";
  const taken = new Set(spaces.map((s) => s.name.toLowerCase()));
  if (!taken.has(clean.toLowerCase())) return clean;
  for (let i = 2; i < 50; i += 1) {
    const cand = `${clean}-${i}`;
    if (!taken.has(cand.toLowerCase())) return cand;
  }
  return clean;
}

export function deriveWorktreeBranchSlug(nameOrFolder: string): string {
  const base = spaceFolderBasename(nameOrFolder) || nameOrFolder.trim() || "work";
  const slug = base.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
  return `feat/${slug || "work"}`;
}

/**
 * Distinguishes whether a single-line input represents a filesystem path (`~/work/app`, `/srv/api`,
 * `./pkg`, `C:\repo`, or an exact known folder) vs a plain space name (`api`, `frontend`).
 */
export function isPathLikeSpaceInput(raw: string, knownFolders: readonly string[] = []): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (
    trimmed.startsWith("~/") ||
    trimmed.startsWith("~\\") ||
    trimmed === "~" ||
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("\\\\") ||
    /^[a-zA-Z]:[\\/]/.test(trimmed) ||
    trimmed.includes("/") ||
    trimmed.includes("\\")
  ) {
    return true;
  }
  const norm = normalizeSpaceFolderKey(trimmed);
  return Boolean(norm && knownFolders.some((f) => normalizeSpaceFolderKey(f) === norm));
}

export interface PrimaryInputIntent {
  folder: string;
  inferredSpaceName: string;
  isPath: boolean;
}

/**
 * Interprets the primary single-line Create Space input:
 * - Path-like text sets `folder` and derives a default space name from its basename.
 * - Plain text sets `inferredSpaceName` directly (hostd defaults empty `folder` to `~`).
 */
export function resolvePrimaryInputIntent(
  rawInput: string,
  knownFolders: readonly string[] = [],
  existingSpaces: readonly SpaceInfo[] = [],
): PrimaryInputIntent {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { folder: "", inferredSpaceName: "", isPath: false };
  }
  if (isPathLikeSpaceInput(trimmed, knownFolders)) {
    const base = spaceFolderBasename(trimmed);
    return {
      folder: trimmed,
      inferredSpaceName: base ? suggestUniqueSpaceName(base, existingSpaces) : "",
      isPath: true,
    };
  }
  return {
    folder: "",
    inferredSpaceName: trimmed,
    isPath: false,
  };
}

/**
 * Mode-isolated initial launcher selection:
 * - Dedicated "New Space" flow (`preferNewSpace && !hasExplicitSpace`) ALWAYS starts on `"shell"`
 *   and is NEVER polluted by `hp-last-create-launcher` from a previous "New Agent" run.
 * - Adding to an existing space respects `savedLauncher` when available.
 */
export function resolveInitialLauncher(opts: {
  preferNewSpace: boolean;
  hasExplicitSpace: boolean;
  launchers: readonly LaunchOption[];
  savedLauncher?: string;
}): string {
  const sorted = sortCreateLaunchers(opts.launchers);
  const shellId = sorted.find((l) => l.id === "shell")?.id;
  if (opts.preferNewSpace && !opts.hasExplicitSpace) {
    return shellId || sorted[0]?.id || "shell";
  }
  const saved = (opts.savedLauncher || "").trim();
  if (saved && sorted.some((l) => l.id === saved)) {
    return saved;
  }
  return shellId || sorted[0]?.id || "shell";
}

/**
 * Returns true when picking a folder from Finder / directory browser should immediately
 * create and enter the space in 1 step (no extra confirmation click required).
 * When the user opened "More Options" (or toggled Worktree / chose an AI Agent / entered a task),
 * picking a folder fills the form instead so they can review advanced fields.
 */
export function shouldDirectCreateOnFolderPick(opts: {
  isCreatingSpace: boolean;
  moreOptionsOpen: boolean;
  useWorktree: boolean;
  launcher: string;
  hasTask: boolean;
}): boolean {
  return Boolean(
    opts.isCreatingSpace &&
      !opts.moreOptionsOpen &&
      !opts.useWorktree &&
      opts.launcher === "shell" &&
      !opts.hasTask,
  );
}

/**
 * Zero-blocking submit eligibility: never disables the primary Create button or swallows Enter
 * simply because background `spaces.list` SWR refresh is in-flight.
 */
export function canSubmitCreateSpaceNow(opts: {
  hostId: string;
  launcher: string;
  busy: boolean;
  canCreate: boolean;
}): boolean {
  return Boolean(opts.hostId && opts.launcher && !opts.busy && opts.canCreate !== false);
}

/** Reads synchronous 0ms SWR seed data by combining host cache with liveStore spaces. */
export function seedHostCreateSnapshot(
  hostId: string,
  liveSpacesByHost?: Record<string, SpaceInfo[]>,
): SpaceCreateHostSnapshot {
  const cached = hostId ? hostCache.get(hostId) : undefined;
  const liveSpaces = hostId && liveSpacesByHost ? liveSpacesByHost[hostId] ?? [] : [];
  const spaces = cached && cached.spaces.length > 0 ? cached.spaces : liveSpaces;
  const cachedFolders = cached?.folders ?? [];
  const derivedFolders =
    cachedFolders.length > 0
      ? cachedFolders
      : spaces.map((s) => s.folder).filter((f): f is string => Boolean(f && f.trim()));
  return {
    spaces,
    launchers: sortCreateLaunchers(cached?.launchers ?? DEFAULT_SPACE_LAUNCHERS),
    folders: derivedFolders,
    canCreate: cached ? cached.canCreate : true,
    reason: cached?.reason,
    updatedAt: cached?.updatedAt ?? 0,
  };
}

export function writeHostCreateSnapshot(
  hostId: string,
  data: {
    spaces: SpaceInfo[];
    launchers: LaunchOption[];
    folders: string[];
    canCreate?: boolean;
    reason?: string;
  },
  now = Date.now(),
): SpaceCreateHostSnapshot {
  const snap: SpaceCreateHostSnapshot = {
    spaces: data.spaces,
    launchers: sortCreateLaunchers(data.launchers),
    folders: data.folders,
    canCreate: data.canCreate !== false,
    reason: data.reason,
    updatedAt: now,
  };
  if (hostId) hostCache.set(hostId, snap);
  return snap;
}

export function getCachedHostCreateSnapshot(hostId: string): SpaceCreateHostSnapshot | undefined {
  return hostCache.get(hostId);
}

export function clearSpaceCreateCache(): void {
  hostCache.clear();
  inflightPrewarm.clear();
}

/**
 * Single-flight background SWR pre-warming for online peer hosts so switching computers inside
 * "新建空间" renders that computer's spaces and recent folders in 0ms without blocking on RPC.
 */
export function prewarmOnlineHostCreateSnapshots(
  hostIds: readonly string[],
  fetchSpaces: (hostId: string) => Promise<{
    spaces: SpaceInfo[];
    launchers: LaunchOption[];
    folders: string[];
    canCreate?: boolean;
    reason?: string;
  }>,
  opts?: {
    readonly ttlMs?: number;
    readonly now?: () => number;
    readonly concurrency?: number;
  },
): Promise<number> {
  const nowFn = opts?.now ?? (() => Date.now());
  const ttlMs = Math.max(1_000, Math.floor(opts?.ttlMs ?? SPACE_CREATE_PREWARM_TTL_MS));
  const width = Math.max(1, Math.floor(opts?.concurrency ?? SPACE_CREATE_PREWARM_CONCURRENCY));
  const targets = [...new Set(hostIds.map((id) => id.trim()).filter(Boolean))].filter((id) => {
    const cached = hostCache.get(id);
    return !cached || nowFn() - cached.updatedAt >= ttlMs;
  });
  if (targets.length === 0) return Promise.resolve(0);

  let cursor = 0;
  let warmed = 0;
  const runOne = (hostId: string): Promise<SpaceCreateHostSnapshot | null> => {
    const existing = inflightPrewarm.get(hostId);
    if (existing) return existing;
    const job = fetchSpaces(hostId)
      .then((res) => {
        warmed += 1;
        return writeHostCreateSnapshot(hostId, res, nowFn());
      })
      .catch(() => null)
      .finally(() => {
        if (inflightPrewarm.get(hostId) === job) inflightPrewarm.delete(hostId);
      });
    inflightPrewarm.set(hostId, job);
    return job;
  };
  const worker = async () => {
    while (cursor < targets.length) {
      const hostId = targets[cursor++]!;
      await runOne(hostId);
    }
  };
  return Promise.all(Array.from({ length: Math.min(width, targets.length) }, () => worker())).then(() => warmed);
}

export function buildProjectQuickRows(opts: {
  folders: readonly string[];
  spaces: readonly SpaceInfo[];
  query: string;
  maxRows?: number;
}): QuickProjectRow[] {
  const maxRows = opts.maxRows ?? CREATE_SPACE_QUICK_ROWS_MAX;
  const seen = new Set<string>();
  const rows: QuickProjectRow[] = [];
  const sources = [
    ...opts.folders,
    ...opts.spaces.map((s) => s.folder).filter((x): x is string => Boolean(x)),
  ];
  for (const raw of sources) {
    const clean = raw.trim();
    const norm = normalizeSpaceFolderKey(clean);
    if (!clean || !norm || seen.has(norm)) continue;
    seen.add(norm);
    const existing = opts.spaces.find((s) => s.folder && normalizeSpaceFolderKey(s.folder) === norm);
    rows.push({ path: clean, name: spaceFolderBasename(clean) || clean, existing });
  }
  const q = opts.query.trim().toLowerCase();
  const exactPicked = rows.some((r) => normalizeSpaceFolderKey(r.path) === normalizeSpaceFolderKey(opts.query));
  if (!q || exactPicked) return rows.slice(0, maxRows);
  return rows
    .filter((r) => r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q))
    .slice(0, maxRows);
}

export function formatMoreOptionsSummary(opts: {
  hostLabel?: string | null;
  showHost: boolean;
  launcherId: string;
  launcherLabel: string;
  useWorktree: boolean;
  hasCustomName: boolean;
  hasTask: boolean;
}): { text: string; highlighted: boolean } {
  const parts: string[] = [];
  if (opts.showHost && opts.hostLabel) parts.push(opts.hostLabel);
  if (opts.useWorktree) parts.push("Worktree");
  parts.push(opts.launcherLabel || "终端");
  if (opts.hasTask) parts.push("首条任务");
  else if (opts.hasCustomName) parts.push("自定义名");
  const highlighted = Boolean(
    opts.useWorktree || opts.launcherId !== "shell" || opts.hasTask || opts.hasCustomName,
  );
  return { text: parts.join(" · "), highlighted };
}
