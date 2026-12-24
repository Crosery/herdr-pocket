/**
 * Shared protocol contracts, built-in templates, tool capability mappings, and
 * strict redaction helpers for inline Assistant Connector Setup Cards &
 * deterministic `connector.ready` auto-detection.
 */
import type { AssistantConnectorConfig, AssistantConnectorKind } from "./index.ts";

export const CONNECTOR_SETUP_TOOL_NAME = "connector.request_setup" as const;
export const CONNECTOR_SETUP_CARD_STATUSES = ["pending", "connected", "failed", "cancelled"] as const;
export type ConnectorSetupCardStatus = (typeof CONNECTOR_SETUP_CARD_STATUSES)[number];
export type ConnectorSetupQuickAuthMode = "oauth" | "qr" | "vault_form";
export type ConnectorSetupConfiguredVia = "inline_card" | "settings" | "other_device";
export type ConnectorSetupFieldKind = "text" | "url" | "email" | "select";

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
  status: ConnectorSetupCardStatus;
  statusMessage?: string;
  resumeTask?: string;
  connectedAt?: number;
  configuredVia?: ConnectorSetupConfiguredVia;
  unlockedTools?: string[];
  accountHint?: string;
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
  requiredPermissions: readonly string[];
  fields: readonly ConnectorSetupFieldSpec[];
  unlockedTools: readonly string[];
}

export const DYNAMIC_CONNECTOR_TOOL_MAP: Readonly<Record<AssistantConnectorKind, readonly string[]>> = {
  github: ["connector.github_api"],
  email: ["connector.email_bridge"],
  calendar: ["connector.calendar_sync", "list_calendar_tasks", "create_calendar_task", "update_calendar_task"],
  feishu: ["reply_feishu_dm", "reply_feishu_group", "list_social_channels"],
  wecom: ["reply_wecom", "list_social_channels"],
  dingtalk: ["reply_dingtalk", "list_social_channels"],
  qq: ["reply_qq", "list_social_channels"],
  wechat: ["reply_wechat", "list_social_channels"],
  webhook: ["connector.webhook_dispatch"],
  rss: ["connector.rss_read"],
  slack: ["connector.webhook_dispatch"],
  telegram: ["connector.webhook_dispatch"],
  discord: ["connector.webhook_dispatch"],
  custom_api: ["connector.custom_api"],
};

export const DYNAMIC_CONNECTOR_OWNED_TOOLS: ReadonlySet<string> = new Set([
  "connector.github_api",
  "connector.email_bridge",
  "connector.calendar_sync",
  "connector.webhook_dispatch",
  "connector.rss_read",
  "connector.custom_api",
]);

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
): ConnectorSetupTemplate => ({
  kind, title, defaultReason, quickAuthMode, requiredPermissions, fields, unlockedTools: DYNAMIC_CONNECTOR_TOOL_MAP[kind],
});

export const CONNECTOR_SETUP_TEMPLATES: Readonly<Record<AssistantConnectorKind, ConnectorSetupTemplate>> = {
  github: tpl("github", "接入 GitHub", "需要访问你的 GitHub 仓库、Issue 或 PR 信息以继续任务", "vault_form",
    ["读取仓库与 Issue/PR", "查看提交与评论状态"], [
      secretField("token", "个人访问令牌", "填写具有最小必要权限的访问令牌"),
      urlField("接口地址（可选）", "https://api.github.com", false),
    ]),
  email: tpl("email", "接入电子邮箱", "需要连接邮箱以读取邮件摘要或代发提醒", "vault_form",
    ["读取收件箱摘要", "经确认后发送邮件"], [
      { key: "email", label: "邮箱地址", placeholder: "name@example.com", secret: false, required: true, kind: "email" },
      secretField("password", "授权码 / 应用密码", "填写邮箱专用应用密码"),
      urlField("邮件服务地址（可选）", "https://mail.example.com", false),
    ]),
  calendar: tpl("calendar", "接入外部日历", "需要读取或同步外部日历日程以完成安排", "vault_form",
    ["读取日程列表", "创建与更新提醒事项"], [
      urlField("日历订阅或 CalDAV 地址", "https://cal.example.com/dav/"),
      textField("username", "账号标识（可选）", "可选，填写日历账号", false),
      secretField("password", "访问令牌 / 密码（可选）", "可选，填写日历访问凭据", false),
    ]),
  feishu: tpl("feishu", "接入飞书机器人", "需要连接飞书应用以收发私聊与群聊消息", "vault_form",
    ["接收与回复飞书消息", "同步群聊与私聊通知"], [
      {
        key: "region", label: "服务区域", secret: false, required: true, kind: "select", defaultValue: "feishu",
        options: [{ value: "feishu", label: "中国版飞书" }, { value: "lark", label: "国际版 Lark" }],
      },
      textField("appId", "应用 ID", "cli_xxxxxxxx"),
      secretField("appSecret", "应用密钥", "填写飞书开放平台应用密钥"),
    ]),
  wecom: tpl("wecom", "接入企业微信机器人", "需要连接企业微信机器人以收发工作消息", "vault_form",
    ["接收企业微信回调", "发送工作消息与提醒"], [
      textField("botId", "机器人 ID", "填写企业微信机器人标识"),
      secretField("secret", "通信密钥", "填写企业微信加密密钥"),
    ]),
  dingtalk: tpl("dingtalk", "接入钉钉机器人", "需要连接钉钉机器人以收发群聊或私聊消息", "vault_form",
    ["接收钉钉消息事件", "回复会话与发送通知"], [
      textField("clientId", "应用标识", "填写钉钉应用 Client ID"),
      secretField("clientSecret", "应用密钥", "填写钉钉应用密钥"),
    ]),
  qq: tpl("qq", "接入 QQ 机器人", "需要连接 QQ 机器人以收发消息通知", "qr",
    ["接收 QQ 机器人消息", "回复私聊与频道消息"], [
      textField("appId", "机器人 AppID", "填写 QQ 机器人 AppID"),
      secretField("appSecret", "机器人密钥", "填写 QQ 机器人 AppSecret"),
    ]),
  wechat: tpl("wechat", "接入微信机器人", "需要连接微信渠道以同步重要提醒与回复", "qr",
    ["接收微信消息", "向已绑定联系人发送通知"], [
      secretField("botToken", "会话令牌", "填写微信通道授权令牌"),
      urlField("服务地址（可选）", "https://ilinkai.weixin.qq.com", false),
    ]),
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

export function normalizeConnectorKind(raw: unknown): AssistantConnectorKind | null {
  if (typeof raw !== "string") return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (Object.prototype.hasOwnProperty.call(CONNECTOR_SETUP_TEMPLATES, key)) return key as AssistantConnectorKind;
  return CONNECTOR_KIND_ALIASES[key] ?? null;
}

export function getConnectorSetupTemplate(kind: AssistantConnectorKind): ConnectorSetupTemplate {
  return CONNECTOR_SETUP_TEMPLATES[kind];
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
  /(?:Bearer\s+[A-Za-z0-9._~+/=-]{8,}|(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{12,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{12,})/gi;

export function maskSecretPreview(secret: string | undefined): string | null {
  const clean = typeof secret === "string" ? secret.trim() : "";
  return clean.length <= 8 ? null : `••••${clean.slice(-4)}`;
}

export function redactSecretPatterns(text: string | undefined, extraSecrets: readonly string[] = []): string {
  if (typeof text !== "string" || !text) return "";
  let out = text.replace(SECRET_LIKE_TEXT_RE, "[已脱敏]");
  for (const raw of extraSecrets) {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (clean.length >= 4) out = out.split(clean).join("[已脱敏]");
  }
  return out;
}

export function sanitizeConnectorSetupFieldSpec(raw: ConnectorSetupFieldSpec): ConnectorSetupFieldSpec {
  const cleanOptions = Array.isArray(raw.options)
    ? raw.options
        .filter((o) => o && typeof o.value === "string" && typeof o.label === "string")
        .slice(0, 12)
        .map((o) => ({ value: o.value.trim().slice(0, 64), label: o.label.trim().slice(0, 64) }))
    : undefined;
  return {
    key: String(raw.key ?? "").trim().slice(0, 48),
    label: String(raw.label ?? "").trim().slice(0, 64),
    ...(raw.placeholder ? { placeholder: String(raw.placeholder).trim().slice(0, 120) } : {}),
    ...(raw.hint ? { hint: String(raw.hint).trim().slice(0, 160) } : {}),
    secret: Boolean(raw.secret),
    ...(raw.required !== undefined ? { required: Boolean(raw.required) } : {}),
    ...(raw.kind ? { kind: raw.kind } : {}),
    ...(!raw.secret && raw.defaultValue ? { defaultValue: String(raw.defaultValue).trim().slice(0, 160) } : {}),
    ...(cleanOptions?.length ? { options: cleanOptions } : {}),
  };
}

/**
 * Strips accidental secret properties or credential-looking substrings so a serialized
 * `ConnectorSetupCardPayload` can NEVER contain plaintext secrets in SQLite, WS frames, or prompts.
 */
export function sanitizeConnectorSetupCard(
  card: ConnectorSetupCardPayload,
  extraSecrets: readonly string[] = [],
): ConnectorSetupCardPayload {
  const safeText = (v: string | undefined, max: number) =>
    v ? redactSecretPatterns(v, extraSecrets).trim().slice(0, max) : undefined;
  const fields = (Array.isArray(card.fields) ? card.fields : [])
    .slice(0, 12)
    .map((f) => sanitizeConnectorSetupFieldSpec(f))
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
  return {
    setupId: String(card.setupId).trim().slice(0, 64),
    connectorKind: card.connectorKind,
    ...(card.connectorId ? { connectorId: String(card.connectorId).trim().slice(0, 64) } : {}),
    title: safeText(card.title, 80) || CONNECTOR_SETUP_TEMPLATES[card.connectorKind].title,
    reason: safeText(card.reason, 240) || CONNECTOR_SETUP_TEMPLATES[card.connectorKind].defaultReason,
    requiredPermissions: perms,
    fields,
    ...(card.quickAuthMode ? { quickAuthMode: card.quickAuthMode } : {}),
    status,
    ...(statusMessage ? { statusMessage } : {}),
    ...(resumeTask ? { resumeTask } : {}),
    ...(typeof card.connectedAt === "number" && Number.isFinite(card.connectedAt) ? { connectedAt: card.connectedAt } : {}),
    ...(card.configuredVia ? { configuredVia: card.configuredVia } : {}),
    ...(unlocked?.length ? { unlockedTools: unlocked } : {}),
    ...(accountHint ? { accountHint } : {}),
  };
}

export function containsAnyPlaintextSecret(serialized: string, secrets: readonly string[]): boolean {
  for (const s of secrets) {
    const clean = typeof s === "string" ? s.trim() : "";
    if (clean.length >= 4 && serialized.includes(clean)) return true;
  }
  return false;
}
