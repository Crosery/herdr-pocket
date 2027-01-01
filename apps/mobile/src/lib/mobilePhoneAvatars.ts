/** Pure avatar URL resolution & monogram initial helpers for Mobile Companion Phone (no RN imports). */

export type MobilePhoneAvatarKind = "owner" | "external" | "assistant" | "group" | "account";

const MEANINGFUL_CHAR_RE = /[\p{Script=Han}\p{L}\p{N}]/u;

/** Resolves Relay-relative Social Phone avatar paths (`/v1/assistant/social-phone/avatar/...`) against `server`. */
export function resolveMobileSocialAvatarUrl(
  rawUrl: string | undefined,
  server?: string | null,
): string | undefined {
  if (typeof rawUrl !== "string") return undefined;
  const trimmed = rawUrl.trim();
  if (!trimmed) return undefined;
  if (trimmed.startsWith("//")) return undefined;
  if (/^https?:\/\//i.test(trimmed) || /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("/")) {
    const cleanServer = typeof server === "string" ? server.trim().replace(/\/+$/, "") : "";
    if (!cleanServer || /^(?:mock|demo):\/\//i.test(cleanServer)) return trimmed;
    const base = /^https?:\/\//i.test(cleanServer) ? cleanServer : `https://${cleanServer}`;
    return `${base}${trimmed}`;
  }
  return undefined;
}

const COMMON_ASSISTANT_PREFIXES = new Set(["小", "老", "阿", "大"]);

/** Picks a distinctive fallback glyph so sibling names like 小鹿 / 小狐 never collapse to "小". */
export function resolveDistinctAssistantGlyph(name: string | undefined): string {
  const chars = Array.from((name ?? "").trim());
  if (chars.length === 0) return "助";
  if (chars.length >= 2 && COMMON_ASSISTANT_PREFIXES.has(chars[0]!)) return chars[1]!;
  return chars[0]!;
}

/** Extracts a single clean CJK/alphanumeric monogram initial (never emoji or punctuation). */
export function pickMobilePhoneAvatarInitial(
  name: string | undefined,
  kind: MobilePhoneAvatarKind = "external",
): string {
  const clean = typeof name === "string" ? name.trim() : "";
  if (clean) {
    for (const ch of Array.from(clean)) {
      if (MEANINGFUL_CHAR_RE.test(ch)) return ch.toUpperCase();
    }
  }
  if (kind === "owner") return "主";
  if (kind === "group") return "群";
  if (kind === "assistant") return "助";
  if (kind === "account") return "号";
  return "友";
}
