/**
 * Zero-friction quick-auth presets, official HTTPS host pinning rules, and
 * cross-process quick-auth attempt / discovery view contracts for all 14 connectors.
 */
import type { AssistantConnectorKind } from "./connectorContracts.ts";

export const CONNECTOR_QUICK_AUTH_MODES = [
  "qr", "device_flow", "oauth_link", "auto_discover", "managed_webhook", "vault_form", "oauth",
] as const;
export type ConnectorSetupQuickAuthMode = (typeof CONNECTOR_QUICK_AUTH_MODES)[number];
export type ZeroFrictionConnectorQuickAuthMode = Exclude<ConnectorSetupQuickAuthMode, "vault_form" | "oauth">;

export const CONNECTOR_QUICK_AUTH_ATTEMPT_STATUSES = [
  "starting", "pending", "slow_down", "saving", "connected", "fallback_link", "expired", "cancelled", "failed",
] as const;
export type ConnectorQuickAuthAttemptStatus = (typeof CONNECTOR_QUICK_AUTH_ATTEMPT_STATUSES)[number];

export interface ConnectorQuickAuthPreset {
  id: string;
  label: string;
  endpoint?: string;
  authUrl?: string;
  hint?: string;
}

export interface ConnectorQuickAuthAttemptView {
  id: string;
  connectorKind: AssistantConnectorKind;
  mode: ConnectorSetupQuickAuthMode;
  status: ConnectorQuickAuthAttemptStatus;
  actionLabel?: string;
  verificationUrl?: string;
  userCode?: string;
  instruction: string;
  statusText?: string;
  createdAt: number;
  expiresAt: number;
  connectorId?: string;
  connectorLabel?: string;
  accountHint?: string;
  hookId?: string;
  webhookUrl?: string;
  maskedSecretHint?: string;
  /** Returned ONCE in the initial HTTP `no-store` response on managed webhook creation; never persisted in cards/logs. */
  signingSecret?: string;
  discoveredFeedUrl?: string;
  discoveredTitle?: string;
  presetId?: string;
  error?: string;
  errorCode?: string;
}

export interface ConnectorDiscoverResult {
  ok: boolean;
  connectorKind: AssistantConnectorKind;
  sourceUrl?: string;
  discoveredUrl?: string;
  title?: string;
  presets?: ConnectorQuickAuthPreset[];
  connected?: boolean;
  connectorId?: string;
  accountHint?: string;
  requiresSecret?: boolean;
  message: string;
  errorCode?: string;
}

export interface ConnectorQuickAuthMeta {
  preferredQuickAuthMode: ZeroFrictionConnectorQuickAuthMode;
  quickAuthActionLabel: string;
  quickAuthUrl?: string;
  fallbackAuthUrl?: string;
  quickAuthPresets?: readonly ConnectorQuickAuthPreset[];
}

export const GITHUB_DEVICE_VERIFY_URL = "https://github.com/login/device" as const;
export const GITHUB_FINE_GRAINED_TOKEN_URL =
  "https://github.com/settings/personal-access-tokens/new?name=Herdr+Pocket&description=Herdr+Pocket+Assistant" as const;

export const STANDARD_EMAIL_PROVIDER_HOSTS: ReadonlySet<string> = new Set([
  "imap.qq.com",
  "imap.163.com",
  "imap.gmail.com",
  "outlook.office365.com",
  "imap.mail.me.com",
  "imap.fastmail.com",
]);

const DEVICE_USER_CODE_RE = /^[A-Za-z0-9-]{4,24}$/;
const PRESET_ID_RE = /^[a-z0-9_-]{2,40}$/;
const MAX_QUICK_AUTH_URL_LEN = 2_048;
const MAX_QUICK_AUTH_PRESETS = 8;
const MAX_PRESET_LABEL_LEN = 48;
const MAX_PRESET_HINT_LEN = 160;
const HTTPS_DEFAULT_PORT = "443";

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__", "constructor", "prototype", "toString", "valueOf", "hasOwnProperty",
]);
const SENSITIVE_QUERY_KEYS: ReadonlySet<string> = new Set([
  "token", "key", "api_key", "apikey", "secret", "password", "passwd", "auth", "access_token", "private_token", "sig", "signature",
]);

interface HostRule {
  hosts: readonly string[];
  allowSubdomains: boolean;
}

const OFFICIAL_QUICK_AUTH_HOST_RULES: Readonly<Record<AssistantConnectorKind, HostRule>> = {
  feishu: { hosts: ["feishu.cn", "larksuite.com"], allowSubdomains: true },
  wecom: { hosts: ["work.weixin.qq.com"], allowSubdomains: false },
  dingtalk: { hosts: ["dingtalk.com"], allowSubdomains: true },
  qq: { hosts: ["q.qq.com"], allowSubdomains: false },
  wechat: { hosts: ["weixin.qq.com", "wechat.com"], allowSubdomains: true },
  github: { hosts: ["github.com"], allowSubdomains: false },
  slack: { hosts: ["api.slack.com", "slack.com"], allowSubdomains: false },
  discord: { hosts: ["discord.com"], allowSubdomains: false },
  telegram: { hosts: ["t.me", "telegram.me"], allowSubdomains: false },
  email: {
    hosts: [
      "mail.qq.com", "mail.163.com", "myaccount.google.com", "account.microsoft.com",
      "account.apple.com", "app.fastmail.com", ...STANDARD_EMAIL_PROVIDER_HOSTS,
    ],
    allowSubdomains: false,
  },
  calendar: {
    hosts: [
      "www.icloud.com", "account.apple.com", "calendar.google.com",
      "outlook.live.com", "app.fastmail.com",
    ],
    allowSubdomains: false,
  },
  webhook: { hosts: [], allowSubdomains: false },
  rss: { hosts: [], allowSubdomains: false },
  custom_api: { hosts: [], allowSubdomains: false },
};

export const EMAIL_QUICK_AUTH_PRESETS: readonly ConnectorQuickAuthPreset[] = [
  { id: "qq_mail", label: "QQ 邮箱", endpoint: "https://imap.qq.com", authUrl: "https://mail.qq.com/", hint: "在 QQ 邮箱设置 -> 账户中开启邮箱客户端授权并获取 16 位授权码" },
  { id: "netease_163", label: "163 邮箱", endpoint: "https://imap.163.com", authUrl: "https://mail.163.com/", hint: "在网易邮箱设置中开启客户端授权并生成授权密码" },
  { id: "gmail", label: "Gmail", endpoint: "https://imap.gmail.com", authUrl: "https://myaccount.google.com/apppasswords", hint: "前往 Google 应用专用密码页一键生成密码" },
  { id: "outlook", label: "Outlook", endpoint: "https://outlook.office365.com", authUrl: "https://account.microsoft.com/security", hint: "在 Microsoft 安全设置中创建应用密码" },
  { id: "icloud_mail", label: "iCloud", endpoint: "https://imap.mail.me.com", authUrl: "https://account.apple.com/", hint: "在 Apple 账号安全页生成 App 专用密码" },
  { id: "fastmail", label: "Fastmail", endpoint: "https://imap.fastmail.com", authUrl: "https://app.fastmail.com/settings/security/tokens", hint: "在 Fastmail 安全设置中生成专用应用密码" },
];

export const CALENDAR_QUICK_AUTH_PRESETS: readonly ConnectorQuickAuthPreset[] = [
  { id: "icloud_cal", label: "iCloud 日历", authUrl: "https://www.icloud.com/calendar/", hint: "打开 iCloud 日历共享设置，复制公开日历订阅链接并粘贴到下方即可自动接入" },
  { id: "google_cal", label: "Google 日历", authUrl: "https://calendar.google.com/", hint: "在 Google 日历设置 -> 整合日历中复制公开订阅链接，粘贴到下方即可一键同步" },
  { id: "outlook_cal", label: "Outlook 日历", authUrl: "https://outlook.live.com/calendar/", hint: "在 Outlook 日历共享设置中复制日历订阅链接，粘贴到下方即可自动接入" },
  { id: "fastmail_cal", label: "Fastmail 日历", authUrl: "https://app.fastmail.com/calendar/", hint: "在 Fastmail 日历共享设置中复制日历订阅链接，粘贴到下方即可一键接入" },
];

export const CONNECTOR_QUICK_AUTH_METADATA: Readonly<Record<AssistantConnectorKind, ConnectorQuickAuthMeta>> = {
  feishu: { preferredQuickAuthMode: "qr", quickAuthActionLabel: "前往飞书一键授权" },
  wecom: { preferredQuickAuthMode: "qr", quickAuthActionLabel: "前往企业微信一键授权" },
  dingtalk: { preferredQuickAuthMode: "qr", quickAuthActionLabel: "前往钉钉一键授权" },
  qq: { preferredQuickAuthMode: "qr", quickAuthActionLabel: "前往 QQ 一键授权" },
  wechat: { preferredQuickAuthMode: "qr", quickAuthActionLabel: "微信扫码一键授权" },
  github: {
    preferredQuickAuthMode: "device_flow",
    quickAuthActionLabel: "前往 GitHub 一键授权",
    quickAuthUrl: GITHUB_DEVICE_VERIFY_URL,
    fallbackAuthUrl: GITHUB_FINE_GRAINED_TOKEN_URL,
  },
  slack: {
    preferredQuickAuthMode: "oauth_link",
    quickAuthActionLabel: "前往 Slack 一键授权",
    quickAuthUrl: "https://api.slack.com/apps?new_app=1",
    quickAuthPresets: [
      { id: "slack_webhook", label: "Slack Incoming Webhook", authUrl: "https://api.slack.com/apps?new_app=1", hint: "在 Slack Apps 开启 Incoming Webhooks 并复制频道地址" },
    ],
  },
  discord: {
    preferredQuickAuthMode: "oauth_link",
    quickAuthActionLabel: "前往 Discord 一键授权",
    quickAuthUrl: "https://discord.com/developers/applications",
    quickAuthPresets: [
      { id: "discord_webhook", label: "Discord 频道 Webhook", authUrl: "https://discord.com/developers/applications", hint: "在频道设置 -> 整合中创建 Webhook 并粘贴地址" },
    ],
  },
  telegram: {
    preferredQuickAuthMode: "oauth_link",
    quickAuthActionLabel: "打开 BotFather 快速创建",
    quickAuthUrl: "https://t.me/BotFather",
    quickAuthPresets: [
      { id: "telegram_botfather", label: "BotFather 创建机器人", authUrl: "https://t.me/BotFather", hint: "向 @BotFather 发送 /newbot，拿到令牌粘贴即通" },
    ],
  },
  email: { preferredQuickAuthMode: "auto_discover", quickAuthActionLabel: "选择常用邮箱一键接入", quickAuthPresets: EMAIL_QUICK_AUTH_PRESETS },
  calendar: { preferredQuickAuthMode: "auto_discover", quickAuthActionLabel: "粘贴日历订阅链接自动接入", quickAuthPresets: CALENDAR_QUICK_AUTH_PRESETS },
  rss: { preferredQuickAuthMode: "auto_discover", quickAuthActionLabel: "输入网址自动发现订阅源" },
  webhook: { preferredQuickAuthMode: "managed_webhook", quickAuthActionLabel: "一键生成专属接收地址" },
  custom_api: { preferredQuickAuthMode: "auto_discover", quickAuthActionLabel: "输入接口地址自动探测接入" },
};

export function isValidConnectorQuickAuthMode(raw: unknown): raw is ConnectorSetupQuickAuthMode {
  return typeof raw === "string" && (CONNECTOR_QUICK_AUTH_MODES as readonly string[]).includes(raw);
}

/** Returns the zero-friction default quick-auth mode for ANY of the 14 connectors (never `vault_form`). */
export function resolveDefaultConnectorQuickAuthMode(kind: AssistantConnectorKind): ZeroFrictionConnectorQuickAuthMode {
  return CONNECTOR_QUICK_AUTH_METADATA[kind].preferredQuickAuthMode;
}

export function getConnectorQuickAuthMeta(kind: AssistantConnectorKind): ConnectorQuickAuthMeta {
  return CONNECTOR_QUICK_AUTH_METADATA[kind];
}

export function sanitizeDeviceUserCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim();
  return DEVICE_USER_CODE_RE.test(clean) ? clean : undefined;
}

/** Strictly validates an official quick-auth URL: HTTPS only, port 443, zero embedded creds/sensitive query keys, pinned official host. */
export function sanitizeConnectorQuickAuthUrl(raw: unknown, kind?: AssistantConnectorKind): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > MAX_QUICK_AUTH_URL_LEN) return undefined;
  let parsed: URL;
  try { parsed = new URL(trimmed); } catch { return undefined; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  if (parsed.port !== "" && parsed.port !== HTTPS_DEFAULT_PORT) return undefined;
  for (const [paramKey] of parsed.searchParams.entries()) {
    if (SENSITIVE_QUERY_KEYS.has(paramKey.trim().toLowerCase())) return undefined;
  }
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const rules = kind ? [OFFICIAL_QUICK_AUTH_HOST_RULES[kind]] : Object.values(OFFICIAL_QUICK_AUTH_HOST_RULES);
  const allowed = rules.some((rule) =>
    rule.hosts.some((h) => (rule.allowSubdomains ? host === h || host.endsWith(`.${h}`) : host === h)),
  );
  return allowed ? parsed.href : undefined;
}

export function sanitizeConnectorQuickAuthPresets(
  raw: unknown,
  kind: AssistantConnectorKind,
  redactFn: (text: string) => string,
): ConnectorQuickAuthPreset[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  const out: ConnectorQuickAuthPreset[] = [];
  const seen = new Set<string>();
  for (const item of raw.slice(0, MAX_QUICK_AUTH_PRESETS)) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim().toLowerCase() : "";
    if (!id || !PRESET_ID_RE.test(id) || FORBIDDEN_PROTO_KEYS.has(id) || seen.has(id)) continue;
    const label = typeof rec.label === "string" ? redactFn(rec.label).trim().slice(0, MAX_PRESET_LABEL_LEN) : "";
    if (!label) continue;
    const endpoint = sanitizeConnectorQuickAuthUrl(rec.endpoint, kind);
    const authUrl = sanitizeConnectorQuickAuthUrl(rec.authUrl, kind);
    const hint = typeof rec.hint === "string" ? redactFn(rec.hint).trim().slice(0, MAX_PRESET_HINT_LEN) : "";
    seen.add(id);
    out.push({ id, label, ...(endpoint ? { endpoint } : {}), ...(authUrl ? { authUrl } : {}), ...(hint ? { hint } : {}) });
  }
  return out.length > 0 ? out : undefined;
}
