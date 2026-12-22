/**
 * Pure domain helpers for Mobile Tea House (zero React Native runtime imports).
 * Shared by `lib/teaHouse.ts`, `components/MobileTeaHouseView.tsx`, and Node tests.
 */
import {
  LIVE_AVATAR_BUILTIN_PRESET_IDS,
  LIVE_AVATAR_PRESET_IDS,
  TEA_INVITE_MIN_TTL_MS,
  TEA_INVITE_TTL_MS,
  TEA_PROFILE_AVATAR_IDS,
  buildTeaDeepLinkUrl,
  deterministicTeaDmRoomId,
  isLiveAvatarId,
  isTeaProfileAvatarId,
  normalizeTeaBio,
  normalizeTeaProfilePatch,
  normalizeTeaRelayBaseUrl,
  normalizeTeaSpecialties,
  normalizeTeaStatusText,
  normalizeTeaTitle,
  parseTeaInviteLink,
  parseTeaInviteLinkWithRelay,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarRigConfigV1,
  type TeaDecryptedMessage,
  type TeaPeerView,
  type TeaProfileAvatarId,
  type TeaProfilePatch,
  type TeaPublicIdentity,
  type TeaRoomMemberView,
  type TeaRoomSummary,
} from "@herdr-pocket/protocol";
import {
  MOBILE_COMPANION_CHARACTERS,
  normalizeMobileCompanionId,
  type MobileCompanionCharacter,
} from "./mobileCompanion";

export type TeaRosterFilter = "all" | "dm" | "group";

/** Minimum passphrase / sync key length enforced by `TeaHouseEngine.rekeyVault`. */
export const TEA_MIN_VAULT_SECRET_LEN = 8;

/** Seconds per minute for MM:SS countdown math. */
const SECONDS_PER_MINUTE = 60;

/** 1-second UI countdown tick cadence aligned with `TEA_INVITE_MIN_TTL_MS`. */
export const TEA_INVITE_COUNTDOWN_TICK_MS = TEA_INVITE_MIN_TTL_MS;

/** Ephemeral invite lifetime in whole minutes, derived from protocol `TEA_INVITE_TTL_MS`. */
export const TEA_INVITE_TTL_MINUTES = Math.round(
  TEA_INVITE_TTL_MS / (SECONDS_PER_MINUTE * TEA_INVITE_MIN_TTL_MS),
);

/** Minimum remaining validity before reusing an already-generated group invite link. */
export const TEA_INVITE_REUSE_BUFFER_MS = 5 * TEA_INVITE_MIN_TTL_MS;

/** Display cap for numeric unread pills (`99+`). */
export const TEA_MAX_UNREAD_BADGE = 99;

/** Stable testIDs for the four Tea House roster TYPE cards. */
export const TEA_CARD_TEST_IDS = {
  account: "tea-card-account",
  dm: "tea-card-dm",
  group: "tea-card-group",
  invite: "tea-card-invite",
} as const;

/** Stable testIDs for compact first-screen identity controls and room badges. */
export const TEA_UX_TEST_IDS = {
  quickAddFriend: "tea-quick-add-friend-btn",
  accountToggle: "tea-account-toggle-btn",
  accountEditorBody: "tea-account-editor-body",
  identityOnlineDot: "tea-identity-online-dot",
  inviteShare: "tea-invite-share-btn",
  inviteScan: "tea-invite-scan-btn",
  assistantConsultBadge: "tea-msg-assistant-consult-badge",
} as const;

/**
 * Resolves whether the full `我的账号` profile & vault sync editor should be expanded.
 * - `vaultLocked === true`: always expanded so unlock/init guidance surfaces automatically.
 * - `ready && !vaultLocked`: collapsed by default for a conversation-first first screen;
 *   toggles bidirectionally via the `名片 / 同步` control.
 */
export function shouldExpandTeaAccountPanel(state: {
  ready: boolean;
  vaultLocked: boolean;
  userExpanded: boolean;
}): boolean {
  if (state.vaultLocked) return true;
  if (state.ready) return state.userExpanded;
  return state.userExpanded;
}

export interface TeaProfileAvatarOption {
  id: TeaProfileAvatarId;
  tagline: string;
  previewAsset: string;
  inkPlate: boolean;
}

const COMPANION_BY_ID = new Map<string, MobileCompanionCharacter>(
  MOBILE_COMPANION_CHARACTERS.map((c) => [c.id, c]),
);

/**
 * Built-in profile avatars strictly constrained to the cross-platform protocol allowlist
 * (`TEA_PROFILE_AVATAR_IDS`) and mapped 1-to-1 to bundled `MOBILE_COMPANION_CHARACTERS` previews.
 */
export const TEA_PROFILE_AVATAR_OPTIONS: readonly TeaProfileAvatarOption[] = TEA_PROFILE_AVATAR_IDS.map((id) => {
  const matched = COMPANION_BY_ID.get(id);
  return {
    id,
    tagline: matched?.tagline ?? id,
    previewAsset: matched?.previewAsset ?? "color-xiaoyang/default.webp",
    inkPlate: matched?.inkPlate ?? false,
  };
});

const PROFILE_AVATAR_OPTION_BY_ID = new Map<string, TeaProfileAvatarOption>(
  TEA_PROFILE_AVATAR_OPTIONS.map((opt) => [opt.id, opt]),
);

/** Returns a validated protocol avatar ID when allowlisted, or `null` otherwise. */
export function resolveTeaProfileAvatarId(raw: string | null | undefined): TeaProfileAvatarId | null {
  const clean = (raw ?? "").trim();
  return isTeaProfileAvatarId(clean) ? clean : null;
}

/** Resolves the bundled portrait metadata for an allowlisted Tea House profile avatar ID. */
export function resolveTeaProfileAvatarOption(raw: string | null | undefined): TeaProfileAvatarOption | null {
  const id = resolveTeaProfileAvatarId(raw);
  return id ? (PROFILE_AVATAR_OPTION_BY_ID.get(id) ?? null) : null;
}

const SAFE_MOBILE_AVATAR_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i;
/** Aligned with Desktop `assistantAvatarStore.ts` max base64 image data URL budget (~260 KB decoded). */
const MAX_MOBILE_AVATAR_DATA_URL_LEN = 350_000;
const SAFE_MOBILE_LIVE_AVATAR_BUILTIN_PRESETS = new Set<string>(LIVE_AVATAR_BUILTIN_PRESET_IDS);
const SAFE_MOBILE_LIVE_AVATAR_PRESETS = new Set<string>(LIVE_AVATAR_PRESET_IDS);
const DEFAULT_MOBILE_LIVE_AVATAR_PREVIEW_PRESET: LiveAvatarBuiltinPresetId = LIVE_AVATAR_BUILTIN_PRESET_IDS[0];

function resolveSafeMobileLiveAvatarPreviewPreset(presetId: unknown): LiveAvatarBuiltinPresetId {
  if (
    typeof presetId === "string" &&
    SAFE_MOBILE_LIVE_AVATAR_PRESETS.has(presetId) &&
    SAFE_MOBILE_LIVE_AVATAR_BUILTIN_PRESETS.has(presetId)
  ) {
    return presetId as LiveAvatarBuiltinPresetId;
  }
  return DEFAULT_MOBILE_LIVE_AVATAR_PREVIEW_PRESET;
}

export interface MobileSyncedTeaSelfAvatar {
  sourceKind: "custom" | "live-diy" | "official";
  avatarId: string;
  builtInId: TeaProfileAvatarId;
  liveAssetPath?: string;
  customDataUrl?: string;
  label: string;
}

export function isSafeMobileTeaAvatarDataUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_MOBILE_AVATAR_DATA_URL_LEN) return false;
  return SAFE_MOBILE_AVATAR_DATA_URL_RE.test(trimmed);
}

/**
 * Resolves the user's live self avatar for Mobile Tea House presentation from personal assistant
 * settings (`useSettings`):
 * 1. Validated safe custom uploaded image data URL (rejecting `javascript:`, HTML, SVG, or untrusted links);
 * 2. Active 2.5D dynamic avatar rig preview when `liveAvatarDiyEnabled` is ON;
 * 3. Active built-in companion (`companionId`, or `lastBuiltInCompanionId` when live DIY is OFF).
 */
export function resolveMobileSyncedTeaSelfAvatar(state: {
  companionId?: string | null;
  lastBuiltInCompanionId?: string | null;
  liveAvatarDiyEnabled?: boolean;
  liveAvatarRig?: LiveAvatarRigConfigV1 | null;
  customAvatarDataUrl?: string | null;
}): MobileSyncedTeaSelfAvatar {
  const activeId = (state.companionId ?? "").trim();
  const builtInId: TeaProfileAvatarId = normalizeMobileCompanionId(
    isLiveAvatarId(activeId) ? state.lastBuiltInCompanionId : activeId,
  );
  const builtInOption = resolveTeaProfileAvatarOption(builtInId);

  if (isSafeMobileTeaAvatarDataUrl(state.customAvatarDataUrl)) {
    return {
      sourceKind: "custom",
      avatarId: activeId || "custom:assistant",
      builtInId,
      customDataUrl: state.customAvatarDataUrl.trim(),
      label: "自定义助理头像",
    };
  }

  if (state.liveAvatarDiyEnabled === true && isLiveAvatarId(activeId) && state.liveAvatarRig) {
    const preset = resolveSafeMobileLiveAvatarPreviewPreset(state.liveAvatarRig.presetId);
    return {
      sourceKind: "live-diy",
      avatarId: activeId,
      builtInId,
      liveAssetPath: `live-rigs/${preset}/preview.webp`,
      label: "动态助理形象",
    };
  }

  return {
    sourceKind: "official",
    avatarId: builtInId,
    builtInId,
    label: builtInOption?.tagline ?? "私人助理",
  };
}

/**
 * Computes a minimal normalized `TeaProfilePatch` comparing draft inputs against the current
 * `TeaPublicIdentity`. Returns `null` when nothing valid changed.
 */
export function buildTeaProfilePatch(
  current: Pick<TeaPublicIdentity, "displayName" | "statusText" | "avatarId" | "specialties" | "bio"> | null | undefined,
  draft: {
    displayName: string;
    statusText: string;
    avatarId: TeaProfileAvatarId | null;
    specialties?: string[];
    bio?: string;
  },
): TeaProfilePatch | null {
  const patch: TeaProfilePatch = {};
  const nextName = normalizeTeaTitle(draft.displayName);
  const curName = normalizeTeaTitle(current?.displayName);
  if (nextName && nextName !== curName) {
    patch.displayName = nextName;
  }
  const nextStatus = normalizeTeaStatusText(draft.statusText);
  const curStatus = normalizeTeaStatusText(current?.statusText);
  if (nextStatus !== curStatus) {
    patch.statusText = nextStatus;
  }
  const curAvatar = resolveTeaProfileAvatarId(current?.avatarId);
  if (draft.avatarId && draft.avatarId !== curAvatar) {
    patch.avatarId = draft.avatarId;
  }
  if (draft.specialties !== undefined) {
    const nextSpecs = normalizeTeaSpecialties(draft.specialties) ?? [];
    const curSpecs = normalizeTeaSpecialties(current?.specialties) ?? [];
    if (nextSpecs.length !== curSpecs.length || nextSpecs.some((s, i) => s !== curSpecs[i])) {
      patch.specialties = nextSpecs;
    }
  }
  if (draft.bio !== undefined) {
    const nextBio = normalizeTeaBio(draft.bio);
    const curBio = normalizeTeaBio(current?.bio);
    if (nextBio !== curBio) {
      patch.bio = nextBio;
    }
  }
  return normalizeTeaProfilePatch(patch);
}

/**
 * Resolves a peer's personal status / signature line, preferring user-authored `statusText`
 * and falling back to legacy `status` when unset.
 */
export function resolveTeaPeerStatusLine(
  peer: Pick<TeaPeerView, "statusText" | "status"> | null | undefined,
): string {
  const authored = peer?.statusText?.trim();
  if (authored) return authored;
  const legacy = peer?.status?.trim();
  return legacy || "";
}

/** Returns the highest active Sender Key epoch observed across a group room's members. */
export function resolveTeaGroupKeyEpoch(room: Pick<TeaRoomSummary, "members">): number {
  let maxEpoch = 0;
  for (const member of room.members) {
    if (typeof member.keyEpoch === "number" && Number.isFinite(member.keyEpoch) && member.keyEpoch > maxEpoch) {
      maxEpoch = member.keyEpoch;
    }
  }
  return maxEpoch;
}

/** Splits rooms into real 1v1 DM rooms and group rooms while preserving order. */
export function splitTeaRoomsByKind(rooms: readonly TeaRoomSummary[]): {
  dmRooms: TeaRoomSummary[];
  groupRooms: TeaRoomSummary[];
} {
  const dmRooms: TeaRoomSummary[] = [];
  const groupRooms: TeaRoomSummary[] = [];
  for (const room of rooms) {
    if (room.kind === "dm") dmRooms.push(room);
    else if (room.kind === "group") groupRooms.push(room);
  }
  return { dmRooms, groupRooms };
}

/**
 * Masks a client-only high-entropy vault sync key for safe display in the E2EE verification sheet.
 */
export function maskTeaVaultSyncKey(secret: string | null | undefined): string {
  const s = secret?.trim() ?? "";
  if (!s) return "未生成";
  if (s.length <= 10) return "••••••••";
  return `${s.slice(0, 6)} · •••••• · ${s.slice(-6)}`;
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
  const totalSec = Math.ceil(safeMs / TEA_INVITE_MIN_TTL_MS);
  const mins = Math.floor(totalSec / SECONDS_PER_MINUTE);
  const secs = totalSec % SECONDS_PER_MINUTE;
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
    return peer?.displayName?.trim() || room.title || "好友";
  }
  return room.title?.trim() || "群聊";
}

const MOBILE_ASSISTANT_CONSULT_RE = /^(?:【[^】]{1,16}(?:请教|回复|协同|同步|摘要)】|\[助理(?:协同|请教|回复)\])/;

/** Identifies transparent assistant-to-assistant collaboration records inside the shared timeline. */
export function isMobileAssistantConsultMessage(text: string): boolean {
  return MOBILE_ASSISTANT_CONSULT_RE.test(text.trim());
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
  if (!messages || messages.length === 0) return "打个招呼吧";
  const last = messages[messages.length - 1]!;
  if (!last.verified) return "新消息";
  const clean = last.text.replace(/\s+/g, " ").trim();
  return clean || "新消息";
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

const EXPLICIT_TEA_INVITE_QR_URL_RE =
  /^(?:(?:herdr|herdrpocket):\/\/tea\/invite\/|https?:\/\/[^\s]*(?:\/tea\/invite\/|[?&]teaInvite=|#[^#\s]*\btea(?:Invite)?=))/i;

/**
 * Strictly parses QR code payloads for Tea House invitations in `scan.tsx`.
 * Rejects bare tokens / arbitrary 12-96 char alphanumeric strings (e.g. courier tracking numbers,
 * UUIDs, barcode IDs) and ordinary tea-shop/blog HTTP(S) URLs lacking an explicit `/tea/invite/`
 * route or `#k=` handshake key so the camera scanner never hijacks unrelated QR codes.
 */
export function parseScannedMobileTeaInviteUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !EXPLICIT_TEA_INVITE_QR_URL_RE.test(trimmed)) {
    return null;
  }
  const normalized = normalizeMobileTeaInviteUrl(trimmed);
  const parsed = parseTeaInviteLink(normalized);
  if (!parsed) return null;
  if (/^https?:\/\//i.test(normalized) && !parsed.handshakeKey) {
    return null;
  }
  return normalized;
}

/** Canonical Expo Router destination opening the Assistant Tea House tab directly from `/scan`. */
export const TEA_SCAN_TARGET_ROUTE = {
  pathname: "/(tabs)" as const,
  params: { segment: "teahouse" as const },
};

function firstNonEmptyParam(raw: string | string[] | null | undefined): string {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const trimmed = typeof item === "string" ? item.trim() : "";
      if (trimmed) return trimmed;
    }
    return "";
  }
  return typeof raw === "string" ? raw.trim() : "";
}

/**
 * Reconstructs the canonical Tea House invite URL for Expo Router `/tea/invite/[token]`,
 * preserving both `?relay=<origin>` and the `#k=` secret fragment from OS deep-link URLs
 * (`Linking.getInitialURL()`, `Linking.useURL()`, or the global `Linking.addEventListener("url")`
 * cache) whenever Expo Router strips URL fragments or query params from `useLocalSearchParams()`.
 */
export function reconstructMobileTeaInviteUrl(input: {
  token?: string | string[] | null;
  k?: string | string[] | null;
  relay?: string | string[] | null;
  rawUrl?: string | null;
  candidateUrls?: ReadonlyArray<string | null | undefined>;
}): string | null {
  const rawTokenParam = firstNonEmptyParam(input.token);
  const rawKeyParam = firstNonEmptyParam(input.k);
  const rawRelayParam = firstNonEmptyParam(input.relay);

  let token = rawTokenParam;
  let embeddedKey = "";
  let embeddedRelay = "";
  const hashIdx = token.indexOf("#");
  if (hashIdx >= 0) {
    const frag = token.slice(hashIdx + 1);
    token = token.slice(0, hashIdx).trim();
    embeddedKey = new URLSearchParams(frag).get("k")?.trim() ?? "";
  }
  const queryIdx = token.indexOf("?");
  if (queryIdx >= 0) {
    const query = token.slice(queryIdx + 1);
    token = token.slice(0, queryIdx).trim();
    embeddedRelay = new URLSearchParams(query).get("relay")?.trim() ?? "";
  }

  const normalizedParamRelay = normalizeTeaRelayBaseUrl(rawRelayParam || embeddedRelay);
  const candidates = [input.rawUrl, ...(input.candidateUrls ?? [])];
  let matchedWithoutKey: string | null = null;
  let candidateRelay: string | null = null;

  for (const cand of candidates) {
    if (!cand || typeof cand !== "string") continue;
    const normalized = normalizeMobileTeaInviteUrl(cand);
    const parsed = parseTeaInviteLinkWithRelay(normalized);
    if (!parsed) continue;
    if (token && parsed.token !== token) continue;
    if (parsed.relayBaseUrl && !candidateRelay) {
      candidateRelay = parsed.relayBaseUrl;
    }
    if (parsed.handshakeKey) {
      if (!parsed.relayBaseUrl && normalizedParamRelay) {
        return buildTeaDeepLinkUrl(parsed.token, parsed.handshakeKey, normalizedParamRelay, "herdr");
      }
      return normalized;
    }
    if (!matchedWithoutKey) {
      matchedWithoutKey = normalized;
    }
  }

  const effectiveKey = rawKeyParam || embeddedKey;
  const effectiveRelay = normalizedParamRelay || candidateRelay;
  if (token && effectiveKey) {
    const built = buildTeaDeepLinkUrl(token, effectiveKey, effectiveRelay ?? undefined, "herdr");
    if (parseTeaInviteLink(built)) return built;
  }
  if (matchedWithoutKey) {
    if (effectiveRelay && !parseTeaInviteLinkWithRelay(matchedWithoutKey)?.relayBaseUrl) {
      const parsedMatched = parseTeaInviteLinkWithRelay(matchedWithoutKey);
      if (parsedMatched) {
        return buildTeaDeepLinkUrl(
          parsedMatched.token,
          parsedMatched.handshakeKey,
          effectiveRelay,
          "herdr",
        );
      }
    }
    return matchedWithoutKey;
  }
  if (token) {
    const built = buildTeaDeepLinkUrl(token, undefined, effectiveRelay ?? undefined, "herdr");
    if (parseTeaInviteLink(built)) return built;
  }
  return null;
}
