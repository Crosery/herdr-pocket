/**
 * Single-source-of-truth optimistic overlay & stale-response protection for Desktop Spaces:
 * - 0ms optimistic Space rename (with 8s protection window against late/stale `spaces.list` overwrites
 *   and clean automatic rollback if the background `herdr.command` RPC fails).
 * - 0ms optimistic Space creation protection (10s window so a late `spaces.list` never drops a
 *   newly created space or bounces the user to `work/empty`).
 */
import type { SpaceInfo } from "@herdr-pocket/protocol";
import { agentSpace, liveStore } from "./store";

export const OPTIMISTIC_SPACE_RENAME_TTL_MS = 8_000;
export const OPTIMISTIC_SPACE_CREATE_TTL_MS = 10_000;

interface OptimisticRenameEntry {
  hostId: string;
  spaceId: string;
  prevName: string;
  nextName: string;
  expiresAt: number;
}

interface OptimisticCreateEntry {
  hostId: string;
  space: SpaceInfo;
  expiresAt: number;
}

const optimisticRenames = new Map<string, OptimisticRenameEntry>();
const optimisticCreates = new Map<string, OptimisticCreateEntry>();

function renameKey(hostId: string, spaceId: string): string {
  return `${hostId}\u0000${spaceId}`;
}

function createKey(hostId: string, spaceId: string): string {
  return `${hostId}\u0000${spaceId}`;
}

export function registerOptimisticSpaceRename(
  hostId: string,
  spaceId: string,
  prevName: string,
  nextName: string,
  now = Date.now(),
  ttlMs = OPTIMISTIC_SPACE_RENAME_TTL_MS,
): void {
  if (!hostId || !spaceId || !nextName.trim()) return;
  optimisticRenames.set(renameKey(hostId, spaceId), {
    hostId,
    spaceId,
    prevName,
    nextName: nextName.trim(),
    expiresAt: now + Math.max(500, ttlMs),
  });
}

export function clearOptimisticSpaceRename(hostId: string, spaceId: string): void {
  optimisticRenames.delete(renameKey(hostId, spaceId));
}

export function registerOptimisticSpaceCreate(
  hostId: string,
  space: SpaceInfo,
  now = Date.now(),
  ttlMs = OPTIMISTIC_SPACE_CREATE_TTL_MS,
): void {
  if (!hostId || !space.id || !space.name.trim()) return;
  optimisticCreates.set(createKey(hostId, space.id), {
    hostId,
    space: { ...space },
    expiresAt: now + Math.max(500, ttlMs),
  });
}

export function clearOptimisticSpaceCreate(hostId: string, spaceId: string): void {
  optimisticCreates.delete(createKey(hostId, spaceId));
}

export function clearOptimisticSpaceState(): void {
  optimisticRenames.clear();
  optimisticCreates.clear();
}

/**
 * Reconciles an incoming `spaces.list` snapshot against active optimistic renames & creates.
 * - Retires any expired overlay or any overlay already confirmed by the server snapshot.
 * - Prevents a slow/in-flight `spaces.list` from reverting a fresh rename or wiping a new space.
 */
export function reconcileHostSpacesWithOptimistic(
  hostId: string,
  incoming: readonly SpaceInfo[],
  now = Date.now(),
): SpaceInfo[] {
  const result = incoming.map((sp) => ({ ...sp }));

  for (const [k, entry] of [...optimisticRenames.entries()]) {
    if (entry.expiresAt <= now) {
      optimisticRenames.delete(k);
      continue;
    }
    if (entry.hostId !== hostId) continue;
    const match = result.find((sp) => sp.id === entry.spaceId);
    if (!match) continue;
    if (match.name === entry.nextName) {
      optimisticRenames.delete(k);
    } else {
      match.name = entry.nextName;
    }
  }

  for (const [k, entry] of [...optimisticCreates.entries()]) {
    if (entry.expiresAt <= now) {
      optimisticCreates.delete(k);
      continue;
    }
    if (entry.hostId !== hostId) continue;
    const confirmed = result.some(
      (sp) =>
        sp.id === entry.space.id ||
        sp.name === entry.space.name ||
        (entry.space.folder && sp.folder && sp.folder === entry.space.folder),
    );
    if (confirmed) {
      optimisticCreates.delete(k);
    } else {
      result.push({ ...entry.space });
    }
  }

  return result;
}

/** Synchronously updates `liveStore.spaces` and `liveStore.agents` for an immediate 0ms rename/rollback. */
export function applySpaceRenameToLiveStore(
  hostId: string,
  spaceId: string,
  fromName: string,
  toName: string,
): void {
  liveStore.set((prev) => {
    const curSpaces = prev.spaces[hostId] ?? [];
    const nextSpaces = curSpaces.map((sp) => (sp.id === spaceId ? { ...sp, name: toName } : sp));
    const curAgents = prev.agents[hostId] ?? [];
    const nextAgents = curAgents.map((ag) => {
      const spName = agentSpace(ag)?.trim() ?? "";
      if (spName !== fromName) return ag;
      const oldWhere = ag.where ?? "";
      const slash = oldWhere.indexOf(" / ");
      const nextWhere = slash >= 0 ? `${toName}${oldWhere.slice(slash)}` : toName;
      return { ...ag, where: nextWhere };
    });
    return {
      ...prev,
      spaces: { ...prev.spaces, [hostId]: nextSpaces },
      agents: { ...prev.agents, [hostId]: nextAgents },
      rev: prev.rev + 1,
    };
  });
}

export interface OptimisticSpaceRenameTarget {
  deviceId: string;
  spaceId: string;
  name: string;
  folder?: string;
}

export interface RunOptimisticSpaceRenameOptions {
  target: OptimisticSpaceRenameTarget;
  draft: string;
  renameInShellStore: (hostId: string, spaceId: string, oldName: string, nextName: string) => void;
  sendRenameRpc: (hostId: string, spaceId: string, trimmedName: string) => Promise<{ result?: unknown } | unknown>;
  onAfterSuccess?: (hostId: string) => void;
  onToast?: (message: string, isError?: boolean) => void;
  now?: () => number;
}

/**
 * Executes a non-blocking 0ms optimistic space rename:
 * 1. Immediately updates `liveStore` + `shellStore` and registers an 8s stale-snapshot guard.
 * 2. Returns `{ optimisticName, settled }` synchronously so the caller can close the modal at 0ms.
 * 3. Reconciles server-canonical name on success or rolls back cleanly with an error toast on failure.
 */
export function runOptimisticSpaceRename(opts: RunOptimisticSpaceRenameOptions): {
  optimisticName: string;
  settled: Promise<{ ok: boolean; finalName: string; error?: string }>;
} {
  const { target, renameInShellStore, sendRenameRpc, onAfterSuccess, onToast } = opts;
  const nowFn = opts.now ?? Date.now;
  const trimmed = opts.draft.trim();
  const folderBase = (target.folder ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).filter(Boolean).pop() || target.name;
  const optimisticName = trimmed || folderBase || target.name;

  if (optimisticName !== target.name) {
    registerOptimisticSpaceRename(target.deviceId, target.spaceId, target.name, optimisticName, nowFn());
    applySpaceRenameToLiveStore(target.deviceId, target.spaceId, target.name, optimisticName);
    renameInShellStore(target.deviceId, target.spaceId, target.name, optimisticName);
  }
  onToast?.(trimmed ? `已重命名为「${optimisticName}」` : `已恢复默认名称「${optimisticName}」`);

  const settled = Promise.resolve()
    .then(() => sendRenameRpc(target.deviceId, target.spaceId, trimmed))
    .then((res) => {
      const r = res as { result?: { name?: unknown } } | null | undefined;
      const returnedName =
        r?.result && typeof r.result.name === "string" ? r.result.name.trim() : "";
      const finalName = returnedName || optimisticName;
      if (finalName !== optimisticName) {
        registerOptimisticSpaceRename(target.deviceId, target.spaceId, target.name, finalName, nowFn());
        applySpaceRenameToLiveStore(target.deviceId, target.spaceId, optimisticName, finalName);
        renameInShellStore(target.deviceId, target.spaceId, optimisticName, finalName);
      }
      onAfterSuccess?.(target.deviceId);
      return { ok: true, finalName };
    })
    .catch((err: unknown) => {
      clearOptimisticSpaceRename(target.deviceId, target.spaceId);
      if (optimisticName !== target.name) {
        applySpaceRenameToLiveStore(target.deviceId, target.spaceId, optimisticName, target.name);
        renameInShellStore(target.deviceId, target.spaceId, optimisticName, target.name);
      }
      const message = err instanceof Error ? err.message : String(err || "重命名空间失败");
      onToast?.(message || "重命名空间失败，已恢复原名称", true);
      return { ok: false, finalName: target.name, error: message };
    });

  return { optimisticName, settled };
}
