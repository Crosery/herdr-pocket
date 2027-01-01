/**
 * Shared protocol contracts, built-in templates, pure-underscore tool mappings,
 * human-readable Chinese capability labels, and strict redaction/validation helpers
 * for inline Assistant Connector Setup Cards & deterministic `connector.ready` events.
 */
import type { AssistantConnectorConfig, AssistantConnectorKind, SocialQrPlatform } from "./connectorContracts.ts";
import {
  CONNECTOR_QUICK_AUTH_METADATA,
  sanitizeConnectorQuickAuthPresets,
  sanitizeConnectorQuickAuthUrl,
  sanitizeDeviceUserCode,
  type ConnectorQuickAuthPreset,
  type ConnectorSetupQuickAuthMode,
  type ZeroFrictionConnectorQuickAuthMode,
} from "./connectorQuickAuthPresets.ts";

export * from "./connectorQuickAuthPresets.ts";

/** Pure underscore tool name (Anthropic `^[a-zA-Z0-9_-]{1,64}$` & OpenAI compatible). */
export const CONNECTOR_SETUP_TOOL_NAME = "connector_request_setup" as const;
export const CONNECTOR_TOOL_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;
export const CONNECTOR_SETUP_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
export const CONNECTOR_PROVISION_ATTEMPT_ID_RE = /^(?:sp|fuo|cqa)_[A-Za-z0-9_-]{4,36}$/;
export const CONNECTOR_SETUP_CARD_STATUSES = ["pending", "connected", "failed", "cancelled"] as const;
export type ConnectorSetupCardStatus = (typeof CONNECTOR_SETUP_CARD_STATUSES)[number];
export type ConnectorSetupConfiguredVia = "inline_card" | "settings" | "other_device";
export type ConnectorSetupFieldKind = "text" | "url" | "email" | "select";
export const CONNECTOR_AUTH_SCOPES_MODES = ["read_only", "read_write"] as const;
export type ConnectorAuthScopesMode = (typeof CONNECTOR_AUTH_SCOPES_MODES)[number];
export const CONNECTOR_QR_IM_KINDS: readonly SocialQrPlatform[] = ["feishu", "wecom", "dingtalk", "qq", "wechat"] as const;
export const FEISHU_USER_OAUTH_STATUSES = [
  "starting",
  "pending",
  "slow_down",
  "saving",
  "connected",
  "expired",
  "cancelled",
  "failed",
] as const;
export type FeishuUserOAuthStatus = (typeof FEISHU_USER_OAUTH_STATUSES)[number];

/** Public-only status view for Feishu/Lark RFC 8628 personal user OAuth (never exposes tokens). */
export interface FeishuUserOAuthAttemptView {
  id: string;
  region: "feishu" | "lark";
  permissionMode: ConnectorAuthScopesMode;
  status: FeishuUserOAuthStatus;
  verificationUrl?: string;
  userCode?: string;
  instruction: string;
  statusText?: string;
  createdAt: number;
  expiresAt: number;
  grantedScopes?: string[];
  hasRefreshToken?: boolean;
  refreshNotice?: string;
  connectorId?: string;
  accountHint?: string;
  error?: string;
  errorCode?: string;
}

const OFFICIAL_QR_HOST_RULES: Readonly<Record<SocialQrPlatform, { hosts: readonly string[]; allowSubdomains: boolean }>> = {
  feishu: { hosts: ["feishu.cn", "larksuite.com"], allowSubdomains: true },
  wecom: { hosts: ["work.weixin.qq.com"], allowSubdomains: false },
  dingtalk: { hosts: ["dingtalk.com"], allowSubdomains: true },
  qq: { hosts: ["q.qq.com"], allowSubdomains: false },
  wechat: { hosts: ["weixin.qq.com", "wechat.com"], allowSubdomains: true },
};

const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
  "toString",
  "valueOf",
  "hasOwnProperty",
]);

export interface ConnectorSetupFieldOption {
  value: string;
  label: string;
}

export interface ConnectorSetupFieldSpec {
  key: string;
  label: string;
  placeholder?: string;
  hint?: string;
  /** True for tokens, passwords, and app secrets: masked in UI and sealed via AES-256-GCM in Relay vault. */
  secret: boolean;
  required?: boolean;
  kind?: ConnectorSetupFieldKind;
  defaultValue?: string;
  options?: ConnectorSetupFieldOption[];
}

export interface ConnectorSetupCardPayload {
  setupId: string;
  connectorKind: AssistantConnectorKind;
  connectorId?: string;
  title: string;
  reason: string;
  requiredPermissions: string[];
  fields: ConnectorSetupFieldSpec[];
  quickAuthMode?: ConnectorSetupQuickAuthMode;
  /** Plain-language Chinese primary CTA label for zero-friction onboarding. */
  quickAuthActionLabel?: string;
  /** Strictly host-pinned official HTTPS quick-auth / authorization URL. */
  quickAuthUrl?: string;
  /** Sanitized RFC 8628 device user code (e.g. GitHub `WDJB-MJHT`). */
  deviceUserCode?: string;
  /** Official 1-click provider presets (e.g. Email / Calendar / Slack / Discord / Telegram). */
  quickAuthPresets?: readonly ConnectorQuickAuthPreset[];
  /** Pre-warmed quick-auth attempt ID (`sp_*`, `fuo_*`, or `cqa_*`). */
  quickAuthAttemptId?: string;
  /** Expiry epoch timestamp (ms) of the pre-warmed quick-auth attempt. */
  quickAuthExpiresAt?: number;
  /** Official IM platform identifier when `quickAuthMode === "qr"`. */
  qrPlatform?: SocialQrPlatform;
  /** Pre-warmed server QR provisioning attempt ID so the card can immediately poll and open authorization. */
  provisionAttemptId?: string;
  /** Host-pinned official HTTPS authorization / QR URL pre-warmed by the relay. */
  qrUrl?: string;
  /** Expiry epoch timestamp (ms) of the pre-warmed QR / authorization URL. */
  qrExpiresAt?: number;
  /** Granular authorization scope mode for user-identity OAuth (defaults to least-privilege `read_only`). */
  authScopesMode?: ConnectorAuthScopesMode;
  /** True when the connector additionally supports RFC 8628 personal user OAuth (e.g. Feishu/Lark). */
  supportsUserOAuth?: boolean;
  status: ConnectorSetupCardStatus;
  statusMessage?: string;
  resumeTask?: string;
  createdAt?: number;
  connectedAt?: number;
  configuredVia?: ConnectorSetupConfiguredVia;
  unlockedTools?: string[];
  accountHint?: string;
  /** Persisted non-secret Relay managed webhook URL (safe to display/copy across remounts; never carries secrets). */
  webhookUrl?: string;
}

export interface ConnectorReadyEvent {
  connectorId: string;
  connectorKind: AssistantConnectorKind;
  setupIds: string[];
  unlockedTools: string[];
  configuredVia: ConnectorSetupConfiguredVia;
  readyAt: number;
  label?: string;
  accountHint?: string;
}

export interface ConnectorSetupSubmitPayload {
  setupId: string;
  connectorKind?: AssistantConnectorKind;
  connectorId?: string;
  label?: string;
  /** Non-secret metadata fields (URLs, App IDs, email addresses, region selectors). */
  values: Record<string, string>;
  /** Sensitive secret fields (tokens, app secrets, passwords) sealed directly in Relay vault. */
  secrets: Record<string, string>;
}

export interface ConnectorSetupSubmitResult {
  ok: boolean;
  setupId: string;
  status: ConnectorSetupCardStatus;
  message: string;
  connector?: AssistantConnectorConfig;
  card?: ConnectorSetupCardPayload;
  readyEvent?: ConnectorReadyEvent;
  resumed?: boolean;
}

export interface ConnectorSetupTemplate {
  kind: AssistantConnectorKind;
  title: string;
  defaultReason: string;
  quickAuthMode: ConnectorSetupQuickAuthMode;
  /** Zero-friction default quick-auth mode for ALL 14 connectors (never `vault_form`). */
  preferredQuickAuthMode: ZeroFrictionConnectorQuickAuthMode;
  quickAuthActionLabel: string;
  quickAuthUrl?: string;
  quickAuthPresets?: readonly ConnectorQuickAuthPreset[];
  qrPlatform?: SocialQrPlatform;
  authScopesMode?: ConnectorAuthScopesMode;
  supportsUserOAuth?: boolean;
  requiredPermissions: readonly string[];
  fields: readonly ConnectorSetupFieldSpec[];
  unlockedTools: readonly string[];
}

export const DYNAMIC_CONNECTOR_TOOL_MAP: Readonly<Record<AssistantConnectorKind, readonly string[]>> = {
  github: ["connector_github_api"],
  email: ["connector_email_bridge"],
  calendar: ["connector_calendar_sync", "list_calendar_tasks", "create_calendar_task", "update_calendar_task"],
  feishu: ["reply_feishu_dm", "reply_feishu_group", "list_social_channels", "connector_feishu_user_query", "connector_feishu_user_send"],
  wecom: ["reply_wecom", "list_social_channels"],
  dingtalk: ["reply_dingtalk", "list_social_channels"],
  qq: ["reply_qq", "list_social_channels"],
  wechat: ["reply_wechat", "list_social_channels"],
  webhook: ["connector_webhook_dispatch"],
  rss: ["connector_rss_read"],
  slack: ["connector_webhook_dispatch"],
  telegram: ["connector_webhook_dispatch"],
  discord: ["connector_webhook_dispatch"],
  custom_api: ["connector_custom_api"],
};

export const DYNAMIC_CONNECTOR_OWNED_TOOLS: ReadonlySet<string> = new Set([
  "connector_github_api",
  "connector_email_bridge",
  "connector_calendar_sync",
  "connector_webhook_dispatch",
  "connector_rss_read",
  "connector_custom_api",
  "connector_feishu_user_query",
  "connector_feishu_user_send",
]);

const UNLOCKED_TOOL_LABELS: Readonly<Record<string, string>> = {
  connector_github_api: "读取 GitHub 仓库与 Issue",
  connector_email_bridge: "电子邮箱状态与摘要",
  connector_calendar_sync: "外部日历同步",
  connector_webhook_dispatch: "Webhook 事件联动",
  connector_rss_read: "RSS 订阅拉取",
  connector_custom_api: "外部接口只读查询",
  connector_feishu_user_query: "查询本人飞书消息与联系人",
  connector_feishu_user_send: "经确认后以本人身份发送飞书消息",
  reply_feishu_dm: "回复飞书私聊",
  reply_feishu_group: "回复飞书群聊",
  reply_wecom: "回复企业微信",
  reply_dingtalk: "回复钉钉消息",
  reply_qq: "回复 QQ 消息",
  reply_wechat: "回复微信消息",
  list_social_channels: "查看外部通道状态",
  list_calendar_tasks: "查看日历日程",
  create_calendar_task: "创建日历日程",
  update_calendar_task: "更新日历日程",
};

/** Maps internal tool IDs to clean user-facing Chinese capability labels (never leaks raw IDs in UI). */
export function formatUnlockedConnectorToolLabel(toolName: string): string {
  const key = typeof toolName === "string" ? toolName.trim() : "";
  if (key && Object.hasOwn(UNLOCKED_TOOL_LABELS, key)) return UNLOCKED_TOOL_LABELS[key]!;
  return "外部扩展能力";
}

const urlField = (label: string, placeholder: string, required = true): ConnectorSetupFieldSpec => ({
  key: "endpoint", label, placeholder, secret: false, required, kind: "url",
});
const secretField = (key: string, label: string, placeholder: string, required = true): ConnectorSetupFieldSpec => ({
  key, label, placeholder, secret: true, required, kind: "text",
});
const textField = (key: string, label: string, placeholder: string, required = true): ConnectorSetupFieldSpec => ({
  key, label, placeholder, secret: false, required, kind: "text",
});
const tpl = (
  kind: AssistantConnectorKind,
  title: string,
  defaultReason: string,
  quickAuthMode: ConnectorSetupQuickAuthMode,
  requiredPermissions: readonly string[],
  fields: readonly ConnectorSetupFieldSpec[],
  extra?: { qrPlatform?: SocialQrPlatform; authScopesMode?: ConnectorAuthScopesMode; supportsUserOAuth?: boolean },
): ConnectorSetupTemplate => {
  const qa = CONNECTOR_QUICK_AUTH_METADATA[kind];
  return {
    kind,
    title,
    defaultReason,
    quickAuthMode,
    preferredQuickAuthMode: qa.preferredQuickAuthMode,
    quickAuthActionLabel: qa.quickAuthActionLabel,
    ...(qa.quickAuthUrl ? { quickAuthUrl: qa.quickAuthUrl } : {}),
    ...(qa.quickAuthPresets ? { quickAuthPresets: qa.quickAuthPresets } : {}),
    ...(extra?.qrPlatform ? { qrPlatform: extra.qrPlatform } : {}),
    ...(extra?.authScopesMode ? { authScopesMode: extra.authScopesMode } : {}),
    ...(extra?.supportsUserOAuth ? { supportsUserOAuth: true } : {}),
    requiredPermissions,
    fields,
    unlockedTools: DYNAMIC_CONNECTOR_TOOL_MAP[kind],
  };
};

export const CONNECTOR_SETUP_TEMPLATES: Readonly<Record<AssistantConnectorKind, ConnectorSetupTemplate>> = {
  github: tpl("github", "接入 GitHub", "需要访问你的 GitHub 仓库、Issue 或 PR 信息以继续任务", "vault_form",
    ["读取仓库与 Issue/PR", "查看提交与评论状态"], [
      secretField("token", "个人访问令牌", "填写具有最小必要权限的访问令牌"),
      urlField("接口地址（可选）", "https://api.github.com", false),
    ]),
  email: tpl("email", "接入电子邮箱", "当前仅加密保存邮箱凭据；中继暂未内置 IMAP/SMTP 正文拉取与代发", "vault_form",
    ["读取收件箱摘要", "经确认后发送邮件"], [
      { key: "email", label: "邮箱地址", placeholder: "name@example.com", secret: false, required: true, kind: "email" },
      secretField("password", "授权码 / 应用密码", "填写邮箱专用应用密码"),
      urlField("邮件服务地址（可选）", "https://mail.example.com", false),
    ]),
  calendar: tpl("calendar", "接入外部日历", "需要读取或同步外部日历日程以完成安排", "vault_form",
    ["读取日程列表", "创建与更新提醒事项"], [
      urlField("日历订阅链接", "https://cal.example.com/calendar.ics"),
      textField("username", "账号标识（可选）", "可选，填写日历账号", false),
      secretField("password", "访问令牌 / 密码（可选）", "可选，填写日历访问凭据", false),
    ]),
  feishu: tpl("feishu", "接入飞书", "需要连接飞书以收发私聊、群聊或按授权查询消息", "qr",
    ["接收与回复飞书消息", "同步群聊与私聊通知"], [
      {
        key: "region", label: "服务区域", secret: false, required: true, kind: "select", defaultValue: "feishu",
        options: [{ value: "feishu", label: "中国版飞书" }, { value: "lark", label: "国际版 Lark" }],
      },
      textField("appId", "应用 ID", "cli_xxxxxxxx"),
      secretField("appSecret", "应用密钥", "填写飞书开放平台应用密钥"),
    ], { qrPlatform: "feishu", authScopesMode: "read_only", supportsUserOAuth: true }),
  wecom: tpl("wecom", "接入企业微信机器人", "需要连接企业微信机器人以收发工作消息", "qr",
    ["接收企业微信回调", "发送工作消息与提醒"], [
      textField("botId", "机器人 ID", "填写企业微信机器人标识"),
      secretField("secret", "通信密钥", "填写企业微信加密密钥"),
    ], { qrPlatform: "wecom" }),
  dingtalk: tpl("dingtalk", "接入钉钉机器人", "需要连接钉钉机器人以收发群聊或私聊消息", "qr",
    ["接收钉钉消息事件", "回复会话与发送通知"], [
      textField("clientId", "应用标识", "填写钉钉应用 Client ID"),
      secretField("clientSecret", "应用密钥", "填写钉钉应用密钥"),
    ], { qrPlatform: "dingtalk" }),
  qq: tpl("qq", "接入 QQ 机器人", "需要连接 QQ 机器人以收发消息通知", "qr",
    ["接收 QQ 机器人消息", "回复私聊与频道消息"], [
      textField("appId", "机器人 AppID", "填写 QQ 机器人 AppID"),
      secretField("appSecret", "机器人密钥", "填写 QQ 机器人 AppSecret"),
    ], { qrPlatform: "qq" }),
  wechat: tpl("wechat", "接入微信机器人", "需要连接微信渠道以同步重要提醒与回复", "qr",
    ["接收微信消息", "向已绑定联系人发送通知"], [
      secretField("botToken", "会话令牌", "填写微信通道授权令牌"),
      urlField("服务地址（可选）", "https://ilinkai.weixin.qq.com", false),
    ], { qrPlatform: "wechat" }),
  webhook: tpl("webhook", "接入 Webhook 服务", "需要绑定外部 Webhook 地址以推送或接收事件", "vault_form",
    ["发送签名事件通知", "校验外部回调连通性"], [
      urlField("回调地址", "https://hooks.example.com/inbox"),
      secretField("signingSecret", "签名密钥（可选）", "用于校验请求签名", false),
    ]),
  rss: tpl("rss", "接入 RSS 订阅源", "需要读取公开 RSS/Atom 订阅源以追踪更新", "vault_form",
    ["只读拉取订阅条目"], [urlField("订阅地址", "https://news.example.com/feed.xml")]),
  slack: tpl("slack", "接入 Slack 通道", "需要连接 Slack 工作区 Webhook 以收发通知", "vault_form",
    ["向目标频道发送通知"], [
      urlField("Webhook 地址", "https://hooks.slack.com/services/..."),
      secretField("token", "机器人令牌（可选）", "可选，填写工作区令牌", false),
    ]),
  telegram: tpl("telegram", "接入 Telegram 机器人", "需要连接 Telegram 机器人以收发通知", "vault_form",
    ["发送机器人消息通知"], [
      secretField("token", "机器人令牌", "填写 Telegram Bot Token"),
      textField("chatId", "目标会话 ID（可选）", "可选，填写默认会话 ID", false),
    ]),
  discord: tpl("discord", "接入 Discord 通道", "需要连接 Discord Webhook 以推送通知", "vault_form",
    ["向指定频道发送消息"], [
      urlField("Webhook 地址", "https://discord.com/api/webhooks/..."),
      secretField("token", "访问令牌（可选）", "可选，填写机器人令牌", false),
    ]),
  custom_api: tpl("custom_api", "接入外部 API 服务", "需要连接外部 HTTP 接口以完成数据查询或联动", "vault_form",
    ["请求指定外部接口", "使用保险库加密凭据鉴权"], [
      urlField("接口地址", "https://api.example.com/v1"),
      secretField("apiKey", "接口密钥（可选）", "填写接口鉴权密钥", false),
    ]),
};

const CONNECTOR_KIND_ALIASES: Readonly<Record<string, AssistantConnectorKind>> = {
  gh: "github", "git-hub": "github", mail: "email", smtp: "email", imap: "email",
  cal: "calendar", caldav: "calendar", lark: "feishu", qiwei: "wecom", qiyeweixin: "wecom",
  ding: "dingtalk", feed: "rss", atom: "rss", hook: "webhook", api: "custom_api", http: "custom_api",
};

export function isValidConnectorSetupId(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const clean = raw.trim();
  return CONNECTOR_SETUP_ID_RE.test(clean) && !FORBIDDEN_PROTO_KEYS.has(clean);
}

export function resolveConnectorQrPlatform(raw: unknown): SocialQrPlatform | undefined {
  if (typeof raw !== "string") return undefined;
  const key = raw.trim().toLowerCase();
  if (!key || FORBIDDEN_PROTO_KEYS.has(key)) return undefined;
  return Object.hasOwn(OFFICIAL_QR_HOST_RULES, key) ? (key as SocialQrPlatform) : undefined;
}

export function sanitizeConnectorAuthScopesMode(raw: unknown): ConnectorAuthScopesMode | undefined {
  if (raw === "read_only" || raw === "read_write") return raw;
  return undefined;
}

/**
 * Strictly validates and pins a pre-warmed QR / authorization URL to official HTTPS hosts
 * for the target IM platform (rejecting non-HTTPS, credentials-in-URL, non-443 ports, and unknown hosts).
 */
export function sanitizeConnectorQrUrl(raw: unknown, platform?: SocialQrPlatform): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return undefined;
  if (hasUnsafeEndpointCredentials(trimmed).unsafe) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  if (parsed.port !== "" && parsed.port !== "443") return undefined;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  const rules = platform ? [OFFICIAL_QR_HOST_RULES[platform]] : Object.values(OFFICIAL_QR_HOST_RULES);
  const allowed = rules.some((rule) =>
    rule.hosts.some((h) => (rule.allowSubdomains ? host === h || host.endsWith(`.${h}`) : host === h)),
  );
  return allowed ? parsed.href : undefined;
}

export function normalizeConnectorKind(raw: unknown): AssistantConnectorKind | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (!key || FORBIDDEN_PROTO_KEYS.has(key)) return null;
  if (Object.hasOwn(CONNECTOR_SETUP_TEMPLATES, key)) return key as AssistantConnectorKind;
  if (Object.hasOwn(CONNECTOR_KIND_ALIASES, key)) return CONNECTOR_KIND_ALIASES[key]!;
  return null;
}

export function getConnectorSetupTemplate(kind: AssistantConnectorKind): ConnectorSetupTemplate {
  return CONNECTOR_SETUP_TEMPLATES[kind];
}

export function connectorTemplateAllowsEndpoint(kind: AssistantConnectorKind): boolean {
  return CONNECTOR_SETUP_TEMPLATES[kind].fields.some((f) => f.key === "endpoint");
}

export function getUnlockedToolsForConnectorKind(kind: AssistantConnectorKind): string[] {
  return [...(DYNAMIC_CONNECTOR_TOOL_MAP[kind] ?? [])];
}

export function getUnlockedToolsForConnectors(
  connectors: readonly Pick<AssistantConnectorConfig, "kind" | "enabled" | "lastTestOk" | "liveState">[],
): string[] {
  const out = new Set<string>();
  for (const conn of connectors) {
    if (!conn.enabled) continue;
    if (conn.lastTestOk === false && conn.liveState !== "connected") continue;
    for (const tool of DYNAMIC_CONNECTOR_TOOL_MAP[conn.kind] ?? []) out.add(tool);
  }
  return [...out];
}

const SECRET_LIKE_TEXT_RE =
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{12,})/gi;
const SENSITIVE_QUERY_KEYS = new Set([
  "token", "key", "api_key", "apikey", "secret", "password", "passwd", "auth", "access_token", "private_token", "sig", "signature",
]);
const SENSITIVE_QUERY_TEXT_RE =
  /([?&](?:token|key|api_key|apikey|secret|password|passwd|auth|access_token|private_token|sig|signature)=)[^&#\s]+/gi;

export function hasUnsafeEndpointCredentials(rawUrl: string): { unsafe: boolean; reason?: string } {
  const clean = rawUrl.trim();
  if (!clean) return { unsafe: false };
  try {
    const u = new URL(clean);
    if (u.username || u.password) {
      return { unsafe: true, reason: "连接地址禁止内嵌账号或密码凭据，请改为单独填写加密字段" };
    }
    for (const [paramKey] of u.searchParams.entries()) {
      if (SENSITIVE_QUERY_KEYS.has(paramKey.trim().toLowerCase())) {
        return { unsafe: true, reason: "连接地址的查询参数中不能包含密钥或令牌，请填写在加密凭据输入框中" };
      }
    }
    return { unsafe: false };
  } catch {
    return { unsafe: false };
  }
}

export function maskSecretPreview(secret: string | undefined): string | null {
  const clean = typeof secret === "string" ? secret.trim() : "";
  return clean.length <= 8 ? null : `••••${clean.slice(-4)}`;
}

export function redactSecretPatterns(text: string | undefined, extraSecrets: readonly string[] = []): string {
  if (typeof text !== "string" || !text) return "";
  let out = text
    .replace(SECRET_LIKE_TEXT_RE, "[已脱敏]")
    .replace(SENSITIVE_QUERY_TEXT_RE, "$1[已脱敏]");
  for (const raw of extraSecrets) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (clean.length >= 4) out = out.split(clean).join("[已脱敏]");
  }
  return out;
}

export function sanitizeConnectorSetupFieldSpec(
  raw: ConnectorSetupFieldSpec,
  extraSecrets: readonly string[] = [],
): ConnectorSetupFieldSpec {
  const safe = (v: unknown, max: number) =>
    typeof v === "string" ? redactSecretPatterns(v, extraSecrets).trim().slice(0, max) : "";
  const cleanOptions = Array.isArray(raw.options)
    ? raw.options
        .filter((o) => o && typeof o.value === "string" && typeof o.label === "string")
        .slice(0, 12)
        .map((o) => ({ value: safe(o.value, 64), label: safe(o.label, 64) }))
        .filter((o) => o.value.length > 0 && o.label.length > 0)
    : undefined;
  const placeholder = safe(raw.placeholder, 120);
  const hint = safe(raw.hint, 160);
  const defaultValue = !raw.secret ? safe(raw.defaultValue, 160) : "";
  return {
    key: String(raw.key ?? "").trim().slice(0, 48),
    label: safe(raw.label, 64),
    ...(placeholder ? { placeholder } : {}),
    ...(hint ? { hint } : {}),
    secret: Boolean(raw.secret),
    ...(raw.required !== undefined ? { required: Boolean(raw.required) } : {}),
    ...(raw.kind ? { kind: raw.kind } : {}),
    ...(defaultValue ? { defaultValue } : {}),
    ...(cleanOptions?.length ? { options: cleanOptions } : {}),
  };
}

/**
 * Strips accidental secret properties or credential-looking substrings across ALL card & field text
 * so a serialized `ConnectorSetupCardPayload` can NEVER contain plaintext secrets.
 */
export function sanitizeConnectorSetupCard(
  card: ConnectorSetupCardPayload,
  extraSecrets: readonly string[] = [],
): ConnectorSetupCardPayload {
  const safeText = (v: string | undefined, max: number) =>
    v ? redactSecretPatterns(v, extraSecrets).trim().slice(0, max) : undefined;
  const fields = (Array.isArray(card.fields) ? card.fields : [])
    .slice(0, 12)
    .map((f) => sanitizeConnectorSetupFieldSpec(f, extraSecrets))
    .filter((f) => f.key.length > 0 && f.label.length > 0);
  const perms = (Array.isArray(card.requiredPermissions) ? card.requiredPermissions : [])
    .map((p) => safeText(String(p), 80))
    .filter((p): p is string => Boolean(p))
    .slice(0, 8);
  const status: ConnectorSetupCardStatus = CONNECTOR_SETUP_CARD_STATUSES.includes(card.status) ? card.status : "pending";
  const unlocked = Array.isArray(card.unlockedTools)
    ? [...new Set(card.unlockedTools.filter((t): t is string => typeof t === "string" && t.trim().length > 0))].slice(0, 16)
    : undefined;
  const statusMessage = safeText(card.statusMessage, 240);
  const resumeTask = safeText(card.resumeTask, 400);
  const accountHint = safeText(card.accountHint, 120);
  const tplMeta = CONNECTOR_SETUP_TEMPLATES[card.connectorKind];
  const resolvedQuickAuthMode = card.quickAuthMode;
  const qrPlatform =
    resolveConnectorQrPlatform(card.qrPlatform) ??
    (resolvedQuickAuthMode === "qr" ? resolveConnectorQrPlatform(card.connectorKind) : undefined);
  const rawAttemptId = typeof card.provisionAttemptId === "string" ? card.provisionAttemptId.trim() : "";
  const provisionAttemptId =
    CONNECTOR_PROVISION_ATTEMPT_ID_RE.test(rawAttemptId) && !FORBIDDEN_PROTO_KEYS.has(rawAttemptId)
      ? rawAttemptId
      : undefined;
  const sanitizedQrUrl =
    status !== "connected" && status !== "cancelled"
      ? sanitizeConnectorQrUrl(card.qrUrl, qrPlatform)
      : undefined;
  const qrUrl = sanitizedQrUrl && !containsAnyPlaintextSecret(sanitizedQrUrl, extraSecrets) ? sanitizedQrUrl : undefined;
  const qrExpiresAt =
    status !== "connected" &&
    status !== "cancelled" &&
    typeof card.qrExpiresAt === "number" &&
    Number.isFinite(card.qrExpiresAt) &&
    card.qrExpiresAt > 0
      ? Math.trunc(card.qrExpiresAt)
      : undefined;
  const authScopesMode = sanitizeConnectorAuthScopesMode(card.authScopesMode);
  const supportsUserOAuth = card.supportsUserOAuth === true || (card.supportsUserOAuth !== false && tplMeta.supportsUserOAuth === true);
  const quickAuthActionLabel = safeText(card.quickAuthActionLabel, 64);
  const rawQuickAuthUrl =
    status !== "connected" && status !== "cancelled"
      ? sanitizeConnectorQuickAuthUrl(card.quickAuthUrl, card.connectorKind)
      : undefined;
  const quickAuthUrl = rawQuickAuthUrl && !containsAnyPlaintextSecret(rawQuickAuthUrl, extraSecrets) ? rawQuickAuthUrl : undefined;
  const rawDeviceUserCode = status !== "connected" && status !== "cancelled" ? sanitizeDeviceUserCode(card.deviceUserCode) : undefined;
  const deviceUserCode = rawDeviceUserCode && !containsAnyPlaintextSecret(rawDeviceUserCode, extraSecrets) ? rawDeviceUserCode : undefined;
  const quickAuthPresets = sanitizeConnectorQuickAuthPresets(
    card.quickAuthPresets,
    card.connectorKind,
    (text) => redactSecretPatterns(text, extraSecrets),
  );
  const rawQuickAttemptId = typeof card.quickAuthAttemptId === "string" ? card.quickAuthAttemptId.trim() : "";
  const quickAuthAttemptId =
    status !== "connected" &&
    status !== "cancelled" &&
    CONNECTOR_PROVISION_ATTEMPT_ID_RE.test(rawQuickAttemptId) &&
    !FORBIDDEN_PROTO_KEYS.has(rawQuickAttemptId)
      ? rawQuickAttemptId
      : undefined;
  const quickAuthExpiresAt =
    status !== "connected" &&
    status !== "cancelled" &&
    typeof card.quickAuthExpiresAt === "number" &&
    Number.isFinite(card.quickAuthExpiresAt) &&
    card.quickAuthExpiresAt > 0
      ? Math.trunc(card.quickAuthExpiresAt)
      : undefined;
  const rawWebhookUrl = typeof card.webhookUrl === "string" ? card.webhookUrl.trim() : "";
  let webhookUrl: string | undefined;
  if (status !== "cancelled" && rawWebhookUrl && rawWebhookUrl.length <= 512 && !hasUnsafeEndpointCredentials(rawWebhookUrl).unsafe && !containsAnyPlaintextSecret(rawWebhookUrl, extraSecrets)) {
    try {
      const parsedWh = new URL(rawWebhookUrl);
      if ((parsedWh.protocol === "https:" || parsedWh.protocol === "http:") && !parsedWh.username && !parsedWh.password) {
        webhookUrl = redactSecretPatterns(parsedWh.href, extraSecrets);
      }
    } catch { /* ignore */ }
  }
  return {
    setupId: String(card.setupId).trim().slice(0, 64),
    connectorKind: card.connectorKind,
    ...(card.connectorId ? { connectorId: String(card.connectorId).trim().slice(0, 64) } : {}),
    title: safeText(card.title, 80) || tplMeta.title,
    reason: safeText(card.reason, 240) || tplMeta.defaultReason,
    requiredPermissions: perms,
    fields,
    ...(resolvedQuickAuthMode ? { quickAuthMode: resolvedQuickAuthMode } : {}),
    ...(quickAuthActionLabel ? { quickAuthActionLabel } : {}),
    ...(quickAuthUrl ? { quickAuthUrl } : {}),
    ...(deviceUserCode ? { deviceUserCode } : {}),
    ...(quickAuthPresets?.length ? { quickAuthPresets } : {}),
    ...(quickAuthAttemptId ? { quickAuthAttemptId } : {}),
    ...(quickAuthExpiresAt !== undefined ? { quickAuthExpiresAt } : {}),
    ...(qrPlatform ? { qrPlatform } : {}),
    ...(provisionAttemptId && status !== "connected" && status !== "cancelled" ? { provisionAttemptId } : {}),
    ...(qrUrl ? { qrUrl } : {}),
    ...(qrExpiresAt !== undefined ? { qrExpiresAt } : {}),
    ...(authScopesMode ? { authScopesMode } : {}),
    ...(supportsUserOAuth ? { supportsUserOAuth: true } : {}),
    status,
    ...(statusMessage ? { statusMessage } : {}),
    ...(resumeTask ? { resumeTask } : {}),
    ...(typeof card.createdAt === "number" && Number.isFinite(card.createdAt) ? { createdAt: card.createdAt } : {}),
    ...(typeof card.connectedAt === "number" && Number.isFinite(card.connectedAt) ? { connectedAt: card.connectedAt } : {}),
    ...(card.configuredVia ? { configuredVia: card.configuredVia } : {}),
    ...(unlocked?.length ? { unlockedTools: unlocked } : {}),
    ...(accountHint ? { accountHint } : {}),
    ...(webhookUrl ? { webhookUrl } : {}),
  };
}

export function containsAnyPlaintextSecret(serialized: string, secrets: readonly string[]): boolean {
  for (const s of secrets) {
    const clean = typeof s === "string" ? s.trim() : "";
    if (clean.length >= 4 && serialized.includes(clean)) return true;
  }
  return false;
}
