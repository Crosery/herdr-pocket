/**
 * Pure domain helpers for Mobile Tea House (zero React Native runtime imports).
 * Shared by `lib/teaHouse.ts`, `components/MobileTeaHouseView.tsx`, and Node tests.
 */
import {
  deterministicTeaDmRoomId,
  type TeaDecryptedMessage,
  type TeaPeerView,
  type TeaPublicIdentity,
  type TeaRoomMemberView,
  type TeaRoomSummary,
} from "@herdr-pocket/protocol";

export type TeaRosterFilter = "all" | "dm" | "group";

/**
 * Derives the deterministic Relay-scoped default vault secret shared with Desktop
 * so PC and Mobile paired to the same personal Relay automatically unlock the same
 * AES-256-GCM encrypted `tea_device_vault`.
 */
export function deriveDefaultPairSecret(serverUrl: string): string {
  return `herdr-tea-vault-default::${serverUrl.trim().replace(/\/+$/, "").toLowerCase()}`;
}

/**
 * Produces an iOS/Android SecureStore-safe key strictly matching `[A-Za-z0-9._-]`.
 */
export function toSafeSecureStoreKey(raw: string): string {
  const cleaned = raw.replace(/[^A-Za-z0-9._-]/g, "_");
  // Simple deterministic FNV-1a 32-bit suffix avoids collisions after sanitization.
  let hash = 0x811c9dc5;
  for (let i = 0; i < raw.length; i += 1) {
    hash ^= raw.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  const suffix = hash.toString(16).padStart(8, "0");
  const head = cleaned.slice(0, 96) || "tea";
  return `${head}.${suffix}`;
}

/**
 * Formats remaining milliseconds as `MM:SS` for the ephemeral 15-minute invite countdown.
 */
export function formatInviteCountdownMmSs(remainingMs: number): string {
  const safeMs = Number.isFinite(remainingMs) ? Math.max(0, remainingMs) : 0;
  const totalSec = Math.ceil(safeMs / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

/**
 * Filters pinned friends for the horizontal strip while strictly excluding the local user's own identity.
 */
export function filterPinnedPeersExcludingSelf(
  peers: readonly TeaPeerView[],
  selfIdentityId: string | null | undefined,
): TeaPeerView[] {
  const seen = new Set<string>();
  const out: TeaPeerView[] = [];
  for (const peer of peers) {
    if (!peer.pinned) continue;
    if (selfIdentityId && peer.peerIdentityId === selfIdentityId) continue;
    if (seen.has(peer.peerIdentityId)) continue;
    seen.add(peer.peerIdentityId);
    out.push(peer);
  }
  return out;
}

/**
 * Filters all peers excluding the local user's own identity (for friend pickers & group creation).
 */
export function filterPeersExcludingSelf(
  peers: readonly TeaPeerView[],
  selfIdentityId: string | null | undefined,
): TeaPeerView[] {
  const seen = new Set<string>();
  const out: TeaPeerView[] = [];
  for (const peer of peers) {
    if (selfIdentityId && peer.peerIdentityId === selfIdentityId) continue;
    if (seen.has(peer.peerIdentityId)) continue;
    seen.add(peer.peerIdentityId);
    out.push(peer);
  }
  return out;
}

/** Filters rooms by roster tab (`all` | `dm` | `group`). */
export function filterTeaRooms(
  rooms: readonly TeaRoomSummary[],
  filter: TeaRosterFilter,
): TeaRoomSummary[] {
  if (filter === "all") return [...rooms];
  return rooms.filter((r) => r.kind === filter);
}

/** Finds the counterpart member in a 1v1 DM room. */
export function resolveTeaDmCounterpart(
  room: TeaRoomSummary,
  selfIdentityId: string | null | undefined,
): TeaRoomMemberView | undefined {
  if (room.kind !== "dm") return undefined;
  return room.members.find((m) => !selfIdentityId || m.identityId !== selfIdentityId) ?? room.members[0];
}

/** Resolves display title for a DM or Group room. */
export function resolveTeaRoomTitle(
  room: TeaRoomSummary,
  selfIdentityId: string | null | undefined,
): string {
  if (room.kind === "dm") {
    const peer = resolveTeaDmCounterpart(room, selfIdentityId);
    return peer?.displayName?.trim() || room.title || "茶友";
  }
  return room.title?.trim() || "茶桌群聊";
}

/** Resolves the deterministic DM room id between self and a peer, or finds an existing DM room. */
export function resolveTeaDmRoomId(
  rooms: readonly TeaRoomSummary[],
  selfIdentity: Pick<TeaPublicIdentity, "identityId"> | null | undefined,
  peerIdentityId: string,
): string | null {
  const existing = rooms.find(
    (r) => r.kind === "dm" && r.members.some((m) => m.identityId === peerIdentityId),
  );
  if (existing) return existing.id;
  if (!selfIdentity?.identityId) return null;
  return deterministicTeaDmRoomId(selfIdentity.identityId, peerIdentityId);
}

/** Extracts a single clean monogram glyph for a peer or group avatar badge. */
export function resolveTeaMonogram(label: string): string {
  const clean = label.trim();
  if (!clean) return "茶";
  const first = [...clean][0] ?? "茶";
  return first.toUpperCase();
}

/** Computes total unread message count across all Tea House rooms. */
export function sumTeaUnreadCount(unreadByRoom: Readonly<Record<string, number>>): number {
  let total = 0;
  for (const val of Object.values(unreadByRoom)) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      total += val;
    }
  }
  return total;
}

/** Returns the latest decrypted message preview line for a room row. */
export function formatTeaRoomPreview(messages: readonly TeaDecryptedMessage[] | undefined): string {
  if (!messages || messages.length === 0) return "端到端加密会话已就绪";
  const last = messages[messages.length - 1]!;
  if (!last.verified) return "密文验签未通过";
  const clean = last.text.replace(/\s+/g, " ").trim();
  return clean || "端到端加密消息";
}

/** Formats epoch ms as `HH:MM` clock label. */
export function formatTeaClock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/**
 * Normalizes mobile custom-scheme invite URLs (`herdrpocket://tea/invite/...` or `herdr://tea/invite/...`)
 * into canonical `herdr://tea/invite/...` form accepted by `parseTeaInviteLink`.
 */
export function normalizeMobileTeaInviteUrl(raw: string): string {
  const trimmed = raw.trim();
  if (/^herdrpocket:\/\/tea\/invite\//i.test(trimmed)) {
    return trimmed.replace(/^herdrpocket:\/\//i, "herdr://");
  }
  return trimmed;
}
