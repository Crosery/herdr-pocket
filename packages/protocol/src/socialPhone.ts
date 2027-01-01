import {
  SOCIAL_PHONE_SKIN_SCHEMA_VERSION,
  type SocialPhoneChannel,
  type SocialPhoneSkinPalette,
  type SocialPhoneSkinPackage,
} from "./socialPhoneContracts.ts";
export {
  SOCIAL_PHONE_PROTOCOL_VERSION,
  SOCIAL_PHONE_ACTIVITY_WINDOW,
  SOCIAL_PHONE_SKIN_SCHEMA_VERSION,
  type SocialPhoneChannel,
  SOCIAL_PHONE_CHANNELS,
  type SocialPhoneThreadStatus,
  type SocialPhoneDeliveryState,
  type SocialPhoneActivityPhase,
  type SocialPhoneApprovalResolution,
  type SocialPhoneMessageAttachment,
  type SocialPhoneAccount,
  type SocialPhoneAssistantIdentity,
  type SocialPhoneMessage,
  type SocialPhoneApproval,
  type SocialPhoneThread,
  type SocialPhoneActivityEvent,
  type SocialPhoneSkinPalette,
  type SocialPhoneSkinPackage,
  type SocialPhoneStateResponse,
  type SocialPhoneThreadCursor,
} from "./socialPhoneContracts.ts";

/**
 * Versioned wire & storage contracts for the isolated Assistant External IM Phone ("助理的手机").
 *
 * Strictly isolates external IM threads (Feishu, WeChat, QQ, DingTalk, WeCom) from the main
 * owner<->assistant chat timeline, model context, and long-term associative memory unless the
 * owner explicitly confirms promoting a specific excerpt.
 */
import { normalizeOriginChannel } from "./assistantTriage.ts";

export { collectSocialPhonePages, visiblePhoneMessageIds, readPhoneHistoryPage, PhoneHistoryPager } from "./socialPhonePaging.ts";

const CHANNEL_LABELS: Readonly<Record<SocialPhoneChannel, string>> = {
  feishu: "飞书",
  wechat: "微信",
  qq: "QQ",
  dingtalk: "钉钉",
  wecom: "企微",
};

export function isSocialPhoneChannel(value: unknown): value is SocialPhoneChannel {
  return value === "feishu" || value === "wechat" || value === "qq" || value === "dingtalk" || value === "wecom";
}

/** Conversation provenance, not the channel(s) that a first-party notice happened to reach. */
export function isPhoneConversationChannel(value: unknown): boolean {
  if (typeof value !== "string") return false;
  // Older connector kinds can occur in disk caches even when no current reply bridge exists.
  const id = value.trim().toLowerCase();
  if (["discord", "email", "e-mail", "mail", "电子邮件", "邮件", "邮箱", "webhook"].includes(id)) return true;
  const channel = normalizeOriginChannel(id);
  return isSocialPhoneChannel(channel) || channel === "tea" || channel === "slack" || channel === "telegram";
}

/** Safe on older cache records, including notices whose origin was only stored on the nested notice. */
export function isPhoneConversationItem(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const record = item as { origin?: { channel?: unknown }; notice?: { origin?: { channel?: unknown } } };
  return isPhoneConversationChannel(record.origin?.channel) || isPhoneConversationChannel(record.notice?.origin?.channel);
}

export function socialPhoneChannelLabel(channel: SocialPhoneChannel): string {
  return CHANNEL_LABELS[channel];
}

/** Builds a deterministic, collision-free thread ID isolated by `(assistantId, bindingId, channel, roomId, externalThreadId)`. */
export function buildSocialPhoneThreadKey(scope: {
  assistantId: string;
  bindingId: string;
  channel: SocialPhoneChannel;
  roomId: string;
  externalThreadId?: string;
}): string {
  const seg = (s: string) => encodeURIComponent(s.trim() || "_");
  const base = [
    "sp",
    seg(scope.assistantId || "main"),
    seg(scope.bindingId || "default"),
    scope.channel,
    seg(scope.roomId),
  ];
  if (scope.externalThreadId?.trim()) base.push(seg(scope.externalThreadId.trim()));
  return base.join(":");
}

const SKIN_ID_RE = /^[a-z0-9][a-z0-9._-]{1,63}$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_COLOR_TOKEN_RE = /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}(?:deg)?\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|transparent)$/;
const REQUIRED_PALETTE_KEYS: ReadonlyArray<keyof SocialPhoneSkinPalette> = [
  "bezelBg",
  "bezelBorder",
  "screenBg",
  "headerBg",
  "bubbleIncomingBg",
  "bubbleIncomingFg",
  "bubbleOutgoingBg",
  "bubbleOutgoingFg",
  "accent",
  "accentSoft",
  "muted",
];
const VALID_NOTCH_STYLES = new Set(["island", "pill", "minimal", "none"]);

/** Strictly validates a pure-data `SocialPhoneSkinPackage` (rejects URLs, scripts, CSS injections, and invalid bounds). */
export function validateSocialPhoneSkinPackage(
  raw: unknown,
): { ok: true; skin: SocialPhoneSkinPackage } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "skin package must be an object" };
  }
  const r = raw as Record<string, unknown>;
  if (r.schemaVersion !== SOCIAL_PHONE_SKIN_SCHEMA_VERSION) {
    return { ok: false, error: `unsupported schemaVersion: ${String(r.schemaVersion)}` };
  }
  const skinId = typeof r.skinId === "string" ? r.skinId.trim() : "";
  if (!SKIN_ID_RE.test(skinId)) return { ok: false, error: "invalid skinId" };
  const name = typeof r.name === "string" ? r.name.trim().slice(0, 64) : "";
  if (!name) return { ok: false, error: "name is required" };
  const version = typeof r.version === "string" ? r.version.trim() : "";
  if (!SEMVER_RE.test(version)) return { ok: false, error: "invalid semver version" };

  if (!r.palette || typeof r.palette !== "object" || Array.isArray(r.palette)) {
    return { ok: false, error: "palette is required" };
  }
  const rawPalette = r.palette as Record<string, unknown>;
  const palette = {} as SocialPhoneSkinPalette;
  for (const key of REQUIRED_PALETTE_KEYS) {
    const val = typeof rawPalette[key] === "string" ? rawPalette[key].trim() : "";
    if (!SAFE_COLOR_TOKEN_RE.test(val)) {
      return { ok: false, error: `invalid color token for palette.${key}` };
    }
    palette[key] = val;
  }

  let geometry: SocialPhoneSkinPackage["geometry"];
  if (r.geometry !== undefined) {
    if (!r.geometry || typeof r.geometry !== "object" || Array.isArray(r.geometry)) {
      return { ok: false, error: "geometry must be an object" };
    }
    const g = r.geometry as Record<string, unknown>;
    geometry = {};
    if (g.borderRadiusPx !== undefined) {
      if (typeof g.borderRadiusPx !== "number" || !Number.isFinite(g.borderRadiusPx) || g.borderRadiusPx < 0 || g.borderRadiusPx > 48) {
        return { ok: false, error: "geometry.borderRadiusPx out of range (0..48)" };
      }
      geometry.borderRadiusPx = Math.round(g.borderRadiusPx);
    }
    if (g.bezelWidthPx !== undefined) {
      if (typeof g.bezelWidthPx !== "number" || !Number.isFinite(g.bezelWidthPx) || g.bezelWidthPx < 0 || g.bezelWidthPx > 24) {
        return { ok: false, error: "geometry.bezelWidthPx out of range (0..24)" };
      }
      geometry.bezelWidthPx = Math.round(g.bezelWidthPx);
    }
    if (g.notchStyle !== undefined) {
      if (typeof g.notchStyle !== "string" || !VALID_NOTCH_STYLES.has(g.notchStyle)) {
        return { ok: false, error: "invalid geometry.notchStyle" };
      }
      geometry.notchStyle = g.notchStyle as NonNullable<SocialPhoneSkinPackage["geometry"]>["notchStyle"];
    }
  }

  let typography: SocialPhoneSkinPackage["typography"];
  if (r.typography !== undefined) {
    if (!r.typography || typeof r.typography !== "object" || Array.isArray(r.typography)) {
      return { ok: false, error: "typography must be an object" };
    }
    const t = r.typography as Record<string, unknown>;
    typography = {};
    if (t.fontScale !== undefined) {
      if (typeof t.fontScale !== "number" || !Number.isFinite(t.fontScale) || t.fontScale < 0.8 || t.fontScale > 1.4) {
        return { ok: false, error: "typography.fontScale out of range (0.8..1.4)" };
      }
      typography.fontScale = Number(t.fontScale.toFixed(2));
    }
    if (t.compactDensity !== undefined) {
      if (typeof t.compactDensity !== "boolean") return { ok: false, error: "typography.compactDensity must be boolean" };
      typography.compactDensity = t.compactDensity;
    }
  }

  const author = typeof r.author === "string" ? r.author.trim().slice(0, 64) || undefined : undefined;
  const description = typeof r.description === "string" ? r.description.trim().slice(0, 200) || undefined : undefined;

  return {
    ok: true,
    skin: {
      schemaVersion: SOCIAL_PHONE_SKIN_SCHEMA_VERSION,
      skinId,
      name,
      version,
      ...(author ? { author } : {}),
      ...(description ? { description } : {}),
      palette,
      ...(geometry ? { geometry } : {}),
      ...(typography ? { typography } : {}),
    },
  };
}
