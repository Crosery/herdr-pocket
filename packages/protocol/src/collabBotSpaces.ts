import { UNBOUND_BOT_REPO } from "./botCollaboration.ts";

/**
 * Shared wire contract & pure normalization/validation helpers for linking
 * collaboration assistants to one or more user workspaces across paired hosts.
 */
export interface CollabBotLinkedSpace {
  deviceId: string;
  spaceId?: string;
  spaceKey?: string;
  spaceName: string;
  cwd?: string;
}

/** Named protocol bounds for linked space bindings (zero scattered magic numbers). */
export const COLLAB_BOT_SPACE_LIMITS = {
  maxLinkedSpaces: 12,
  maxInputEntries: 48,
  maxDeviceIdChars: 128,
  maxSpaceIdChars: 128,
  maxSpaceKeyChars: 256,
  maxSpaceNameChars: 120,
  maxCwdChars: 260,
} as const;

const FORBIDDEN_CONTROL_OR_BIDI_RE = /[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u;
const MALFORMED_UTF16_RE = /[\uD800-\uDFFF]/u;
const PATH_TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const ALLOWED_CWD_PREFIX_RE = /^(?:\/|~(?:\/|\\|$)|[A-Za-z]:[\\/])/;

function hasUnsafeChars(value: string): boolean {
  return FORBIDDEN_CONTROL_OR_BIDI_RE.test(value) || MALFORMED_UTF16_RE.test(value);
}

/** Normalizes a workspace path for case/slash-insensitive deduplication and matching. */
export function normalizeLinkedSpacePath(raw: string): string {
  const unified = raw.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  return unified === "" && raw.trim().startsWith("/") ? "/" : unified.toLowerCase();
}

/** Strict filesystem path guard: allows absolute Unix/Windows or home-relative paths without traversal or control bytes. */
export function isValidLinkedSpaceCwd(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > COLLAB_BOT_SPACE_LIMITS.maxCwdChars) return false;
  if (hasUnsafeChars(trimmed)) return false;
  if (trimmed === UNBOUND_BOT_REPO) return false;
  if (PATH_TRAVERSAL_SEGMENT_RE.test(trimmed)) return false;
  return ALLOWED_CWD_PREFIX_RE.test(trimmed);
}

/** Deterministic identity key for a linked space entry (used for deduplication and multi-select toggling). */
export function collabBotLinkedSpaceKey(
  space: Pick<CollabBotLinkedSpace, "deviceId" | "spaceId" | "spaceKey" | "spaceName" | "cwd">,
): string {
  const deviceId = (space.deviceId || "").trim();
  const spaceId = (space.spaceId || "").trim();
  if (spaceId) return `${deviceId}::id::${spaceId}`;
  const spaceKey = (space.spaceKey || "").trim();
  if (spaceKey) return `${deviceId}::key::${spaceKey}`;
  const cwd = (space.cwd || "").trim();
  if (cwd) return `${deviceId}::cwd::${normalizeLinkedSpacePath(cwd)}`;
  return `${deviceId}::name::${(space.spaceName || "").trim().toLowerCase()}`;
}

/** Checks whether two linked space entries refer to the same physical workspace on the same host. */
export function isSameCollabBotLinkedSpace(
  a: Pick<CollabBotLinkedSpace, "deviceId" | "spaceId" | "spaceKey" | "spaceName" | "cwd">,
  b: Pick<CollabBotLinkedSpace, "deviceId" | "spaceId" | "spaceKey" | "spaceName" | "cwd">,
): boolean {
  if (a.deviceId.trim() !== b.deviceId.trim()) return false;
  const aId = a.spaceId?.trim();
  const bId = b.spaceId?.trim();
  if (aId && bId) return aId === bId;
  const aKey = a.spaceKey?.trim();
  const bKey = b.spaceKey?.trim();
  if (aKey && bKey) return aKey === bKey;
  const aCwd = a.cwd?.trim();
  const bCwd = b.cwd?.trim();
  if (aCwd && bCwd && normalizeLinkedSpacePath(aCwd) === normalizeLinkedSpacePath(bCwd)) return true;
  if ((!aId || !bId) && a.spaceName.trim().toLowerCase() === b.spaceName.trim().toLowerCase()) return true;
  return false;
}

function mergeLinkedSpaceRichness(existing: CollabBotLinkedSpace, incoming: CollabBotLinkedSpace): CollabBotLinkedSpace {
  return {
    deviceId: existing.deviceId,
    spaceName: existing.spaceName || incoming.spaceName,
    ...(existing.spaceId || incoming.spaceId ? { spaceId: existing.spaceId || incoming.spaceId } : {}),
    ...(existing.spaceKey || incoming.spaceKey ? { spaceKey: existing.spaceKey || incoming.spaceKey } : {}),
    ...(existing.cwd || incoming.cwd ? { cwd: existing.cwd || incoming.cwd } : {}),
  };
}

export type ValidateCollabBotLinkedSpacesResult =
  | { ok: true; spaces: CollabBotLinkedSpace[] }
  | { ok: false; error: string };

/**
 * Strict write-side validator & deduplicator for Relay CRUD endpoints.
 * Rejects malformed entries, traversal/control-char paths, overlong strings, and excess counts.
 */
export function validateCollabBotLinkedSpaces(raw: unknown): ValidateCollabBotLinkedSpacesResult {
  if (!Array.isArray(raw)) {
    return { ok: false, error: "关联空间列表格式无效，应为数组" };
  }
  if (raw.length > COLLAB_BOT_SPACE_LIMITS.maxInputEntries) {
    return { ok: false, error: `关联空间数量过多，最多支持 ${COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces} 个空间` };
  }
  const deduped: CollabBotLinkedSpace[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: "关联空间条目必须是对象" };
    }
    const rec = entry as Record<string, unknown>;
    if (typeof rec.deviceId !== "string" || !rec.deviceId.trim() || rec.deviceId.trim().length > COLLAB_BOT_SPACE_LIMITS.maxDeviceIdChars || hasUnsafeChars(rec.deviceId)) {
      return { ok: false, error: "关联空间的设备标识无效或超出长度限制" };
    }
    if (typeof rec.spaceName !== "string" || !rec.spaceName.trim() || rec.spaceName.trim().length > COLLAB_BOT_SPACE_LIMITS.maxSpaceNameChars || hasUnsafeChars(rec.spaceName)) {
      return { ok: false, error: "关联空间的名称不能为空或超出长度限制" };
    }
    let spaceId: string | undefined;
    if (rec.spaceId !== undefined && rec.spaceId !== null) {
      if (typeof rec.spaceId !== "string" || hasUnsafeChars(rec.spaceId) || rec.spaceId.trim().length > COLLAB_BOT_SPACE_LIMITS.maxSpaceIdChars) {
        return { ok: false, error: "关联空间的 spaceId 格式无效或过长" };
      }
      if (rec.spaceId.trim()) spaceId = rec.spaceId.trim();
    }
    let spaceKey: string | undefined;
    if (rec.spaceKey !== undefined && rec.spaceKey !== null) {
      if (typeof rec.spaceKey !== "string" || hasUnsafeChars(rec.spaceKey) || rec.spaceKey.trim().length > COLLAB_BOT_SPACE_LIMITS.maxSpaceKeyChars) {
        return { ok: false, error: "关联空间的 spaceKey 格式无效或过长" };
      }
      if (rec.spaceKey.trim()) spaceKey = rec.spaceKey.trim();
    }
    let cwd: string | undefined;
    if (rec.cwd !== undefined && rec.cwd !== null) {
      if (typeof rec.cwd !== "string") {
        return { ok: false, error: "关联空间的工作目录格式无效" };
      }
      const trimmedCwd = rec.cwd.trim();
      if (trimmedCwd) {
        if (!isValidLinkedSpaceCwd(trimmedCwd)) {
          return { ok: false, error: "关联空间的工作目录不合法或超出长度限制" };
        }
        cwd = trimmedCwd;
      }
    }
    const clean: CollabBotLinkedSpace = {
      deviceId: rec.deviceId.trim(),
      spaceName: rec.spaceName.trim(),
      ...(spaceId ? { spaceId } : {}),
      ...(spaceKey ? { spaceKey } : {}),
      ...(cwd ? { cwd } : {}),
    };
    const existingIdx = deduped.findIndex((item) => isSameCollabBotLinkedSpace(item, clean));
    if (existingIdx >= 0) {
      deduped[existingIdx] = mergeLinkedSpaceRichness(deduped[existingIdx]!, clean);
      continue;
    }
    deduped.push(clean);
    if (deduped.length > COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces) {
      return { ok: false, error: `最多只能关联 ${COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces} 个空间` };
    }
  }
  return { ok: true, spaces: deduped };
}

/**
 * Defensive read-side normalizer for persisted records and client caches.
 * Drops malformed entries silently, deduplicates, and enforces protocol bounds without throwing.
 */
export function normalizeCollabBotLinkedSpaces(raw: unknown): CollabBotLinkedSpace[] {
  if (!Array.isArray(raw)) return [];
  const out: CollabBotLinkedSpace[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    const rec = entry as Record<string, unknown>;
    const deviceId = typeof rec.deviceId === "string" ? rec.deviceId.trim() : "";
    const spaceName = typeof rec.spaceName === "string" ? rec.spaceName.trim() : "";
    if (!deviceId || deviceId.length > COLLAB_BOT_SPACE_LIMITS.maxDeviceIdChars || hasUnsafeChars(deviceId)) continue;
    if (!spaceName || spaceName.length > COLLAB_BOT_SPACE_LIMITS.maxSpaceNameChars || hasUnsafeChars(spaceName)) continue;
    const rawSpaceId = typeof rec.spaceId === "string" ? rec.spaceId.trim() : "";
    const spaceId = rawSpaceId && rawSpaceId.length <= COLLAB_BOT_SPACE_LIMITS.maxSpaceIdChars && !hasUnsafeChars(rawSpaceId)
      ? rawSpaceId : undefined;
    const rawSpaceKey = typeof rec.spaceKey === "string" ? rec.spaceKey.trim() : "";
    const spaceKey = rawSpaceKey && rawSpaceKey.length <= COLLAB_BOT_SPACE_LIMITS.maxSpaceKeyChars && !hasUnsafeChars(rawSpaceKey)
      ? rawSpaceKey : undefined;
    const rawCwd = typeof rec.cwd === "string" ? rec.cwd.trim() : "";
    const cwd = rawCwd && isValidLinkedSpaceCwd(rawCwd) ? rawCwd : undefined;
    const clean: CollabBotLinkedSpace = {
      deviceId,
      spaceName,
      ...(spaceId ? { spaceId } : {}),
      ...(spaceKey ? { spaceKey } : {}),
      ...(cwd ? { cwd } : {}),
    };
    const existingIdx = out.findIndex((item) => isSameCollabBotLinkedSpace(item, clean));
    if (existingIdx >= 0) {
      out[existingIdx] = mergeLinkedSpaceRichness(out[existingIdx]!, clean);
      continue;
    }
    out.push(clean);
    if (out.length >= COLLAB_BOT_SPACE_LIMITS.maxLinkedSpaces) break;
  }
  return out;
}

export interface LegacyBotSpaceFields {
  linkedSpaces?: readonly CollabBotLinkedSpace[] | null;
  deviceId?: string;
  spaceId?: string;
  spaceName?: string;
  repoPath?: string;
}

/**
 * Single-source-of-truth space resolution:
 * - If `linkedSpaces` is explicitly set (including `[]`), returns normalized `linkedSpaces`.
 * - Otherwise synthesizes a 1-element list from legacy single-space `(deviceId, spaceId/spaceName, repoPath)`.
 */
export function resolveBotLinkedSpaces(bot: LegacyBotSpaceFields | null | undefined): CollabBotLinkedSpace[] {
  if (!bot) return [];
  if (Array.isArray(bot.linkedSpaces)) {
    return normalizeCollabBotLinkedSpaces(bot.linkedSpaces);
  }
  const deviceId = typeof bot.deviceId === "string" ? bot.deviceId.trim() : "";
  const spaceId = typeof bot.spaceId === "string" ? bot.spaceId.trim() : "";
  const spaceName = typeof bot.spaceName === "string" ? bot.spaceName.trim() : "";
  const repoPath = typeof bot.repoPath === "string" ? bot.repoPath.trim() : "";
  if (!deviceId || (!spaceId && !spaceName)) return [];
  const cwd = repoPath && isValidLinkedSpaceCwd(repoPath) ? repoPath : undefined;
  const fallbackName = spaceName || (cwd ? cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? spaceId : spaceId);
  if (!fallbackName) return [];
  return normalizeCollabBotLinkedSpaces([
    {
      deviceId,
      spaceName: fallbackName,
      ...(spaceId ? { spaceId } : {}),
      ...(cwd ? { cwd } : {}),
    },
  ]);
}

/** Deterministic structural equality between two linked-space lists. */
export function sameCollabBotLinkedSpaces(
  a: readonly CollabBotLinkedSpace[] | undefined,
  b: readonly CollabBotLinkedSpace[] | undefined,
): boolean {
  const na = normalizeCollabBotLinkedSpaces(a);
  const nb = normalizeCollabBotLinkedSpaces(b);
  if (na.length !== nb.length) return false;
  return na.every((item, idx) => {
    const other = nb[idx]!;
    return (
      item.deviceId === other.deviceId &&
      item.spaceName === other.spaceName &&
      (item.spaceId ?? "") === (other.spaceId ?? "") &&
      (item.spaceKey ?? "") === (other.spaceKey ?? "") &&
      (item.cwd ?? "") === (other.cwd ?? "")
    );
  });
}
