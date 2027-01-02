/**
 * Pure cryptographic, URL-pinning, and Feishu QR pre-authorization addon helpers
 * for `SocialProvisioner`.
 */
import { createDecipheriv } from "node:crypto";
import { gzipSync } from "node:zlib";
import {
  FEISHU_ALL_BOT_TENANT_SCOPES,
  FEISHU_BASE_BOT_TENANT_SCOPES,
  FEISHU_BOT_DESC_MAX_CHARS,
  FEISHU_BOT_NAME_MAX_CHARS,
  FEISHU_BOT_REQUIRED_CALLBACKS,
  FEISHU_BOT_TO_BOT_TENANT_SCOPES,
  type FeishuScenarioMode,
} from "@herdr-pocket/protocol";
import { FEISHU_REQUIRED_EVENTS, FEISHU_REQUIRED_TENANT_SCOPES } from "./feishuBridge.ts";

/** QQ AES-256-GCM bind secret parameters: key(32B), raw = iv(12B) + ciphertext + tag(16B). */
export const QQ_AES_KEY_BYTES = 32;
const QQ_GCM_IV_BYTES = 12;
const QQ_GCM_TAG_BYTES = 16;

/** Additional Feishu tenant scopes required when multi-bot war-room / bot-to-bot perception is requested. */
export const FEISHU_BOT_TO_BOT_SCOPES = FEISHU_BOT_TO_BOT_TENANT_SCOPES;

export const FEISHU_RECALL_EVENT = "im.message.recalled_v1";

/** Default pre-authorized Feishu tenant scopes, events, and callbacks embedded in QR addons. */
export const FEISHU_QR_ADDONS = {
  scopes: {
    tenant: [...new Set([...FEISHU_REQUIRED_TENANT_SCOPES, ...FEISHU_ALL_BOT_TENANT_SCOPES])],
  },
  events: {
    items: {
      tenant: [...FEISHU_REQUIRED_EVENTS],
    },
  },
  callbacks: { items: [...FEISHU_BOT_REQUIRED_CALLBACKS] },
} as const;

/**
 * Builds Feishu QR pre-authorization addons:
 * - Always requests complete baseline bot scopes (`FEISHU_BASE_BOT_TENANT_SCOPES`) and `card.action.trigger`.
 * - Includes `include_bot` scopes when `includeBotEvents === true`, `scenario === "multi_bot_war_room"`,
 *   or when no narrow scenario is specified (`includeBotEvents !== false`).
 */
export function buildFeishuQrAddons(opts: {
  scenario?: FeishuScenarioMode;
  includeBotEvents?: boolean;
} = {}): {
  scopes: { tenant: string[] };
  events: { items: { tenant: string[] } };
  callbacks: { items: string[] };
} {
  const includeBot =
    opts.includeBotEvents === true ||
    opts.scenario === "multi_bot_war_room" ||
    (opts.scenario === undefined && opts.includeBotEvents !== false);
  const tenantScopes = [
    ...new Set([
      ...FEISHU_REQUIRED_TENANT_SCOPES,
      ...FEISHU_BASE_BOT_TENANT_SCOPES,
      ...(includeBot ? FEISHU_BOT_TO_BOT_SCOPES : []),
    ]),
  ];
  const tenantEvents = [
    ...new Set([
      ...FEISHU_REQUIRED_EVENTS,
      ...(opts.scenario && opts.scenario !== "owner_dm" ? [FEISHU_RECALL_EVENT] : []),
    ]),
  ];
  return {
    scopes: { tenant: tenantScopes },
    events: { items: { tenant: tenantEvents } },
    callbacks: { items: [...FEISHU_BOT_REQUIRED_CALLBACKS] },
  };
}

/** Encodes Feishu QR pre-authorization addons payload as gzip + base64url (no padding). */
export function encodeFeishuAddons(addons: unknown = FEISHU_QR_ADDONS): string {
  const json = Buffer.from(JSON.stringify(addons), "utf8");
  return gzipSync(json).toString("base64url");
}

/** Sanitizes prefilled Feishu QR bot name to the product limit (<= 32 chars). */
export function sanitizeFeishuProvisionName(raw: string | undefined, fallback = "Atmamis 助理"): string {
  const clean = typeof raw === "string" ? raw.replace(/[\r\n\t]+/g, " ").trim() : "";
  const chosen = clean || fallback;
  return Array.from(chosen).slice(0, FEISHU_BOT_NAME_MAX_CHARS).join("").trim() || fallback;
}

/** Sanitizes prefilled Feishu QR bot description to a safe length (<= 120 chars). */
export function sanitizeFeishuProvisionDesc(raw: string | undefined, fallback = "在飞书里直接对话的私人 AI 助理"): string {
  const clean = typeof raw === "string" ? raw.replace(/[\r\n\t]+/g, " ").trim() : "";
  const chosen = clean || fallback;
  return Array.from(chosen).slice(0, FEISHU_BOT_DESC_MAX_CHARS).join("").trim() || fallback;
}

/**
 * Decrypts QQ official QR bind secret (`bot_encrypt_secret`) using AES-256-GCM.
 * Wire layout: base64(`iv(12) + ciphertext + authTag(16)`).
 */
export function decryptQqBindSecret(encryptedSecretB64: string, aesKeyB64: string): string {
  const key = Buffer.from(aesKeyB64.trim(), "base64");
  const raw = Buffer.from(encryptedSecretB64.trim(), "base64");
  if (key.byteLength !== QQ_AES_KEY_BYTES || raw.byteLength < QQ_GCM_IV_BYTES + QQ_GCM_TAG_BYTES) {
    throw new Error("invalid qq encrypted secret payload");
  }
  const iv = raw.subarray(0, QQ_GCM_IV_BYTES);
  const tag = raw.subarray(raw.byteLength - QQ_GCM_TAG_BYTES);
  const ciphertext = raw.subarray(QQ_GCM_IV_BYTES, raw.byteLength - QQ_GCM_TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8").trim();
  if (!plain) throw new Error("empty qq secret after decryption");
  return plain;
}

/** Strict HTTPS host allowlist so upstream redirects or tampered URLs can never become QR targets. */
export function pinHttpsHost(
  value: string | undefined,
  allowedHosts: readonly string[],
  opts: { allowSubdomains?: boolean } = {},
): string | undefined {
  if (!value || typeof value !== "string") return undefined;
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password) return undefined;
    if (url.port !== "" && url.port !== "443") return undefined;
    const host = url.hostname.toLowerCase().replace(/\.$/, "");
    const ok = allowedHosts.some((allowed) =>
      opts.allowSubdomains ? host === allowed || host.endsWith(`.${allowed}`) : host === allowed,
    );
    return ok ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Strict HTTPS origin-only allowlist for API base URLs carrying Bearer credentials.
 * Rejects any non-root path, query string, or fragment so tokens can never leak to tampered paths.
 */
export function pinHttpsOriginOnly(
  value: string | undefined,
  allowedHosts: readonly string[],
  opts: { allowSubdomains?: boolean } = {},
): string | undefined {
  const pinned = pinHttpsHost(value, allowedHosts, opts);
  if (!pinned) return undefined;
  try {
    const url = new URL(pinned);
    if ((url.pathname !== "" && url.pathname !== "/") || url.search !== "" || url.hash !== "") {
      return undefined;
    }
    return url.origin;
  } catch {
    return undefined;
  }
}

const FEISHU_BOT_INFO_TIMEOUT_MS = 5_000;
const FEISHU_OPEN_API_BASE = "https://open.feishu.cn";
const LARK_OPEN_API_BASE = "https://open.larksuite.com";

export async function fetchFeishuBotProfileBestEffort(
  fetchImpl: typeof fetch,
  region: "feishu" | "lark",
  appId: string,
  appSecret: string,
  outerSignal: AbortSignal,
): Promise<{ appName?: string; openId?: string; avatarUrl?: string } | null> {
  const apiBase = region === "lark" ? LARK_OPEN_API_BASE : FEISHU_OPEN_API_BASE;
  try {
    const tokenRes = await fetchImpl(`${apiBase}/open-apis/auth/v3/tenant_access_token/internal`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ app_id: appId, app_secret: appSecret }),
      redirect: "error",
      signal: AbortSignal.any([outerSignal, AbortSignal.timeout(FEISHU_BOT_INFO_TIMEOUT_MS)]),
    });
    if (!tokenRes.ok) return null;
    const tokenJson = (await tokenRes.json().catch(() => null)) as {
      code?: number;
      tenant_access_token?: string;
    } | null;
    if (!tokenJson || tokenJson.code !== 0 || typeof tokenJson.tenant_access_token !== "string" || !tokenJson.tenant_access_token) {
      return null;
    }
    const infoRes = await fetchImpl(`${apiBase}/open-apis/bot/v3/info`, {
      method: "GET",
      headers: { authorization: `Bearer ${tokenJson.tenant_access_token}`, accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.any([outerSignal, AbortSignal.timeout(FEISHU_BOT_INFO_TIMEOUT_MS)]),
    });
    if (!infoRes.ok) return null;
    const infoJson = (await infoRes.json().catch(() => null)) as {
      code?: number;
      bot?: { app_name?: string; open_id?: string; avatar_url?: string };
      data?: { bot?: { app_name?: string; open_id?: string; avatar_url?: string } };
    } | null;
    if (!infoJson || (infoJson.code !== undefined && infoJson.code !== 0)) return null;
    const bot = infoJson.bot ?? infoJson.data?.bot;
    const appName = typeof bot?.app_name === "string" && bot.app_name.trim() ? bot.app_name.trim().slice(0, 64) : undefined;
    const openId = typeof bot?.open_id === "string" && bot.open_id.trim() ? bot.open_id.trim() : undefined;
    const avatarUrl = typeof bot?.avatar_url === "string" && bot.avatar_url.trim() ? bot.avatar_url.trim() : undefined;
    if (!appName && !openId && !avatarUrl) return null;
    return {
      ...(appName ? { appName } : {}),
      ...(openId ? { openId } : {}),
      ...(avatarUrl ? { avatarUrl } : {}),
    };
  } catch {
    return null;
  }
}
