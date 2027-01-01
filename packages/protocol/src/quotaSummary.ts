/**
 * Shared pure helpers for OAuth quota normalization, per-agent provider matching
 * (with strict anti-cross-contamination rules), inline summary formatting, and
 * stable quota ordering across Hostd, Desktop, HarmonyOS, Mobile-Web, and Expo Mobile.
 */

import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import type { QuotaFocusTier } from "./usageContracts.ts";
import type { AgentQuotaBar, HostSubscriptionAccount, HostSubscriptionAccountStatus } from "./usageContracts.ts";

export const DEFAULT_QUOTA_WARN_REMAINING_PCT = 20;
export const DEFAULT_QUOTA_CRITICAL_REMAINING_PCT = 10;
export const QUOTA_ALERT_THRESHOLD_OPTIONS = [10, 20, 30] as const;
export const QUOTA_PACE_FAST_DELTA_PCT = 10;
export const QUOTA_PACE_RELAXED_DELTA_PCT = -10;
export const QUOTA_PACE_MIN_ELAPSED_FRACTION = 0.03;

export type InlineQuotaTone = "ok" | "warn" | "bad";
export type QuotaPaceStatus = "relaxed" | "on_track" | "fast" | "exhausted";
export type QuotaAlertSeverity = "warn" | "critical" | "exhausted";

export interface QuotaPaceSummary {
  status: QuotaPaceStatus;
  /** Elapsed fraction of the quota window (0..100), used as the pace tick position on progress bars. */
  elapsedPct: number;
  /** Used fraction of the quota window (0..100). */
  usedPct: number;
  /** `usedPct - elapsedPct`, rounded to 0.1%. */
  paceDeltaPct: number;
  /** Zero-emoji Chinese status label (`"已耗尽"` | `"消耗偏快 +XX%"` | `"节奏正常"` | `"节奏充裕"`). */
  label: string;
  projectedExhaustInMs?: number;
  projectedExhaustText?: string;
}

export interface QuotaAlertOptions {
  warnRemainingPct?: number;
  criticalRemainingPct?: number;
  nowMs?: number;
  /**
   * When `false` (default), bars tagged `focusTier: "secondary"` are excluded from primary
   * provider bars, summary metrics, and low-quota alerts, and preserved in `secondaryBars`.
   */
  includeSecondaryBuckets?: boolean;
}

export interface QuotaAlertItem {
  alertKey: string;
  providerKey: string;
  providerTitle: string;
  source?: string;
  account?: string;
  accountKey?: string;
  workspaceKey?: string;
  hostId?: string;
  hostName?: string;
  hostIds?: string[];
  hostNames?: string[];
  windowLabel: string;
  remainPct: number;
  usedPct: number;
  resetAt?: number;
  resetText: string;
  severity: QuotaAlertSeverity;
  pace: QuotaPaceSummary | null;
  headline: string;
}

export interface HostQuotaGroupBar {
  label: string;
  windowShort: string;
  remainPct: number;
  usedPct: number;
  remainText: string;
  resetAt?: number;
  resetText: string;
  resetElapsed?: boolean;
  effectiveRemainPct?: number;
  constrainedByLabel?: string;
  constrainedUntilAt?: number;
  account?: string;
  accountKey?: string;
  workspaceKey?: string;
  sampledAt?: number;
  lastSuccessAt?: number;
  note?: string;
  windowMinutes?: number;
  hostId?: string;
  hostName?: string;
  hostIds?: string[];
  hostNames?: string[];
  stale?: boolean;
  focusTier?: QuotaFocusTier;
  originProvider?: string;
  pace: QuotaPaceSummary | null;
  alertSeverity: QuotaAlertSeverity | null;
}

export interface HostQuotaProviderGroup {
  id: string;
  providerKey: string;
  brandProvider: string;
  shortLabel: string;
  title: string;
  source?: string;
  account?: string;
  accountKey?: string;
  workspaceKey?: string;
  lastSuccessAt?: number;
  constrainedUntilAt?: number;
  hostId?: string;
  hostName?: string;
  hostIds?: string[];
  hostNames?: string[];
  stale?: boolean;
  minRemainPct: number;
  maxUsedPct: number;
  tone: InlineQuotaTone;
  alertSeverity: QuotaAlertSeverity | null;
  primaryResetText: string;
  bars: HostQuotaGroupBar[];
  secondaryBars?: HostQuotaGroupBar[];
}

export interface MultiHostQuotaInput {
  hostId: string;
  hostName: string;
  quotas: readonly AgentQuotaBar[];
  accounts?: readonly HostSubscriptionAccount[];
  updatedAt?: number;
  sources?: readonly string[];
}

export interface AggregatedSubscriptionAccount extends HostSubscriptionAccount {
  providerKey: string;
  providerTitle: string;
  brandProvider: string;
  hostIds: string[];
  hostNames: string[];
}

export interface AggregatedMultiHostQuotas {
  hosts: Array<{
    hostId: string;
    hostName: string;
    updatedAt: number;
    quotaCount: number;
    accountCount: number;
  }>;
  bars: AgentQuotaBar[];
  groups: HostQuotaProviderGroup[];
  accounts: AggregatedSubscriptionAccount[];
  alerts: QuotaAlertItem[];
  updatedAt: number;
  sources: string[];
}

export interface InlineQuotaWindowPill {
  windowShort: string;
  remainPct: number;
  usedPct: number;
  remainText: string;
  resetAt?: number;
  resetText: string;
  provider: string;
  label: string;
  account?: string;
  note?: string;
}

export interface InlineQuotaSummary {
  providerKey: string;
  providerTitle: string;
  tone: InlineQuotaTone;
  minRemainPct: number;
  compactText: string;
  shortText: string;
  tooltip: string;
  items: InlineQuotaWindowPill[];
}

const PCT_MIN = 0;
const PCT_MAX = 100;
const PCT_TENTHS_SCALE = 10;
const TONE_OK_MIN_REMAIN_PCT = 50;
const TONE_WARN_MIN_REMAIN_PCT = 20;
const MAX_INLINE_WINDOW_PILLS = 2;
const SHORT_TEXT_MAX_CHARS = 12;
const SHORT_WINDOW_LABEL_MAX_CHARS = 8;
const ACCOUNT_LABEL_MAX_CHARS = 32;
const ACCOUNT_VISIBLE_PREFIX_CHARS = 2;
const ACCOUNT_MASK_SUFFIX = "***";
const ACCOUNT_TOKEN_MIN_HEX_CHARS = 32;
const ACCOUNT_TOKEN_MIN_B64_CHARS = 24;
const ACCOUNT_TOKEN_MIN_MIXED_CHARS = 32;
const ACCOUNT_TOKEN_MIN_UNBROKEN_CHARS = 48;
const REDACTED_TOKEN_PLACEHOLDER = "[redacted]";

const MS_PER_MINUTE = 60_000;
const MINUTES_PER_HOUR = 60;
const HOURS_PER_DAY = 24;
const DAYS_PER_WEEK = 7;
const DAYS_PER_MONTH = 30;
const HOURS_IN_5H_WINDOW = 5;
const MIN_COUNTDOWN_MINUTES = 1;

const WINDOW_MINUTES_5H = HOURS_IN_5H_WINDOW * MINUTES_PER_HOUR;
const WINDOW_MINUTES_DAY = HOURS_PER_DAY * MINUTES_PER_HOUR;
const WINDOW_MINUTES_WEEK = DAYS_PER_WEEK * WINDOW_MINUTES_DAY;
const WINDOW_MINUTES_MONTH = DAYS_PER_MONTH * WINDOW_MINUTES_DAY;

/** Maximum tolerance factor above window duration for clock skew on reset timestamps. */
const QUOTA_PACE_MAX_WINDOW_DRIFT_RATIO = 1.15;
/** Used-% cap below which very early window noise (`< QUOTA_PACE_MIN_ELAPSED_FRACTION`) stays `on_track`. */
const QUOTA_PACE_EARLY_WINDOW_USED_PCT_CAP = 15;

const QUOTA_ALERT_WARN_MIN_PCT = 1;
const QUOTA_ALERT_WARN_MAX_PCT = 80;
const QUOTA_ALERT_CRITICAL_MIN_PCT = 1;
const QUOTA_ALERT_DEFAULT_CRITICAL_DIVISOR = 2;

const ALERT_SEVERITY_RANK: Readonly<Record<QuotaAlertSeverity, number>> = {
  exhausted: 0,
  critical: 1,
  warn: 2,
};

const SUBSCRIPTION_ACCOUNT_STATUS_RANK: Readonly<Record<HostSubscriptionAccountStatus, number>> = {
  ok: 0,
  expired: 1,
  needs_cli_upgrade: 2,
  no_quota_api: 3,
  error: 4,
};

const STATUS_BAR_GROUP_PRIORITY: Readonly<Record<string, number>> = {
  claude: 0,
  openai: 1,
  agy: 2,
  google: 3,
  copilot: 4,
  cursor: 5,
  kimi: 6,
  minimax: 7,
  deepseek: 8,
  openrouter: 9,
  opencode: 10,
  qwen: 11,
  zhipu: 12,
  mimo: 13,
  grok: 14,
};
const STATUS_BAR_GROUP_FALLBACK_PRIORITY = 100;
const AGGREGATOR_QUOTA_SOURCES = new Set(["omp", "pi"]);

const WINDOW_PRIORITY_5H = 0;
const WINDOW_PRIORITY_WEEK = 1;
const WINDOW_PRIORITY_DAY = 2;
const WINDOW_PRIORITY_MONTH = 3;
const WINDOW_PRIORITY_OTHER_TIMED = 4;
const WINDOW_PRIORITY_OTHER = 5;

const PROVIDER_EXACT_ALIASES: Readonly<Record<string, string>> = {
  google: "google",
  gemini: "google",
  "gemini-cli": "google",
  "google-gemini": "google",
  "google-gemini-cli": "google",
  "google-antigravity": "google",
  antigravity: "google",
  agy: "google",
  vertex: "google",
  vertexai: "google",
  "google-vertex": "google",

  anthropic: "claude",
  claude: "claude",
  "claude-code": "claude",
  "claude-cli": "claude",
  "claude-ai": "claude",
  "claude-pro": "claude",
  "claude-max": "claude",
  "anthropic-claude": "claude",
  "antigravity-claude": "claude",

  openai: "openai",
  chatgpt: "openai",
  codex: "openai",
  "openai-codex": "openai",
  "codex-cli": "openai",
  "chatgpt-codex": "openai",
  "openai-chatgpt": "openai",

  "github-copilot": "copilot",
  copilot: "copilot",
  "gh-copilot": "copilot",
  "copilot-cli": "copilot",
  githubcopilot: "copilot",

  deepseek: "deepseek",
  dsh: "deepseek",
  "deepseek-ai": "deepseek",

  qwen: "qwen",
  "qwen-code": "qwen",
  "qwen-portal": "qwen",
  "qwen-oauth": "qwen",
  dashscope: "qwen",
  bailian: "qwen",
  alibaba: "qwen",
  aliyun: "qwen",

  kimi: "kimi",
  "kimi-code": "kimi",
  "kimi-coding": "kimi",
  moonshot: "kimi",
  "moonshot-ai": "kimi",
  moonshotai: "kimi",

  minimax: "minimax",
  "minimax-code": "minimax",
  "minimax-coding": "minimax",
  "minimax-cn": "minimax",
  mcode: "minimax",

  zhipu: "zhipu",
  zhipuai: "zhipu",
  zai: "zhipu",
  "z.ai": "zhipu",
  "z-ai": "zhipu",
  glm: "zhipu",
  bigmodel: "zhipu",
  chatglm: "zhipu",

  mimo: "mimo",
  mimocode: "mimo",
  "mimo-code": "mimo",
  xiaomimimo: "mimo",
  "xiaomi-mimo": "mimo",
  xiaomi: "mimo",

  grok: "grok",
  xai: "grok",
  "x.ai": "grok",

  openrouter: "openrouter",
  "open-router": "openrouter",
  "openrouter-ai": "openrouter",

  opencode: "opencode",
  "open-code": "opencode",
  "opencode-zen": "opencode",

  cursor: "cursor",
  "cursor-cli": "cursor",
  "cursor-agent": "cursor",
  cursorcli: "cursor",
};

const PROVIDER_TITLES: Readonly<Record<string, string>> = {
  google: "Gemini",
  claude: "Claude",
  openai: "OpenAI",
  copilot: "GitHub Copilot",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  kimi: "Kimi Code",
  minimax: "MiniMax",
  zhipu: "Zhipu",
  mimo: "MiMo",
  grok: "Grok",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  cursor: "Cursor",
};

const PROVIDER_SHORT_LABELS: Readonly<Record<string, string>> = {
  google: "Gemini",
  claude: "Claude",
  openai: "Codex",
  copilot: "Copilot",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  kimi: "Kimi",
  minimax: "MiniMax",
  zhipu: "Zhipu",
  mimo: "MiMo",
  grok: "Grok",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  cursor: "Cursor",
};

const ROUTING_PREFIXES = new Set([
  "auto",
  "default",
  "demo",
  "openrouter",
  "litellm",
  "oneapi",
  "newapi",
  "gateway",
  "proxy",
  "router",
  "custom",
  "models",
  "model",
  "v1",
  "api",
  "bedrock",
  "azure",
  "vertex",
  "vertexai",
  "siliconflow",
  "siliconcloud",
  "together",
  "fireworks",
  "groq",
  "ollama",
  "lmstudio",
]);

const SINGLE_PROVIDER_HARNESS_MAP: Readonly<Record<string, string>> = {
  claude: "claude",
  codex: "openai",
  gemini: "google",
  dsh: "deepseek",
  qwen: "qwen",
  kimi: "kimi",
  minimax: "minimax",
  mimocode: "mimo",
  zcode: "zhipu",
  copilot: "copilot",
  grok: "grok",
};

const MULTI_PROVIDER_UNSET_FALLBACK_HARNESSES = new Set(["omp", "pi"]);

const GENERIC_WINDOW_LABELS = new Set([
  "",
  "额度",
  "额度占用",
  "窗口",
  "当前额度",
  "当前窗口",
  "quota",
  "usage",
  "limit",
  "limits",
  "window",
  "default",
  "primary",
  "secondary",
  "gemini models",
  "claude and gpt models",
  "claude & gpt models",
]);

const WINDOW_5H_RE = /(?:^|[^0-9])5[\s-]*(?:小时|h(?:ours?|rs?)?(?=$|[^a-z])|h窗口)/i;
const WINDOW_FIVE_HOUR_WORD_RE = /\bfive[\s-]*hours?\b/i;
const WINDOW_WEEK_RE = /(?:^|[^0-9])7[\s-]*(?:天|d(?:ays?)?(?=$|[^a-z]))|\bweekly\b|\bweek\b|周/i;
const WINDOW_DAY_RE =
  /(?:^|[^0-9])24[\s-]*(?:小时|h(?:ours?|rs?)?(?=$|[^a-z]))|(?:^|[^0-9])1[\s-]*(?:天|d(?:ay)?(?=$|[^a-z]))|\bdaily\b|日(?:额度|窗口|上限)|每日|今日|^\s*日\s*$/i;
const WINDOW_DAY_CHAR_RE = /(?:^|[^0-9])日(?![志期])/;
const WINDOW_MONTH_RE =
  /(?:^|[^0-9])30[\s-]*(?:天|d(?:ays?)?(?=$|[^a-z]))|\bmonthly\b|月(?:额度|窗口|上限)|每月|^\s*月\s*$/i;
const WINDOW_MONTH_CHAR_RE = /(?:^|[^0-9])月(?![份]?\d)/;
const WINDOW_OTHER_HOURS_RE = /(?:^|[^0-9])(\d{1,3})[\s-]*(?:小时|h(?:ours?|rs?)?(?=$|[^a-z]))/i;
const WINDOW_OTHER_DAYS_RE = /(?:^|[^0-9])(\d{1,3})[\s-]*(?:天|d(?:ays?)?(?=$|[^a-z]))/i;

function clampPct(value: number): number {
  if (!Number.isFinite(value)) return PCT_MIN;
  return Math.max(PCT_MIN, Math.min(PCT_MAX, value));
}

function roundTenths(value: number): number {
  const rounded = Math.round(value * PCT_TENTHS_SCALE) / PCT_TENTHS_SCALE;
  return rounded === 0 ? 0 : rounded;
}

function formatPctClean(pct: number): string {
  const clean = roundTenths(clampPct(pct));
  return Number.isInteger(clean) ? `${clean}%` : `${clean.toFixed(1)}%`;
}

const SECRET_TOKEN_PREFIX_RE =
  /^(?:Bearer\s+|Basic\s+|eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}|sk-[A-Za-z0-9_-]{8,}|gh[opurs]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_.-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,})/i;
const PURE_HEX_TOKEN_RE = /^[0-9a-fA-F]+$/;
const STANDARD_B64_TOKEN_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const URLSAFE_TOKEN_RE = /^[A-Za-z0-9_-]+$/;
const UNBROKEN_ALNUM_UNDERSCORE_RE = /^[A-Za-z0-9_]+$/;
const INLINE_AUTH_HEADER_RE = /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi;
const INLINE_SECRET_TOKEN_RE =
  /(?:eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}(?:\.[A-Za-z0-9_-]+)?|\b(?:sk-[A-Za-z0-9_-]{8,}|gh[opurs]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|AIza[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9_.-]{8,}|xox[baprs]-[A-Za-z0-9_-]{8,}))/g;
const INLINE_EMAIL_RE = /([A-Za-z0-9._%*+-]+)@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;

function isRandomTokenShape(word: string): boolean {
  if (!word || word.includes("@")) return false;
  if (word.length >= ACCOUNT_TOKEN_MIN_HEX_CHARS && PURE_HEX_TOKEN_RE.test(word)) {
    return true;
  }
  if (word.length >= ACCOUNT_TOKEN_MIN_B64_CHARS && STANDARD_B64_TOKEN_RE.test(word)) {
    const hasMixedClasses = /[A-Z]/.test(word) && /[a-z]/.test(word) && /[0-9]/.test(word);
    if (word.endsWith("=") || word.includes("+") || (word.includes("/") && hasMixedClasses)) {
      return true;
    }
  }
  if (
    word.length >= ACCOUNT_TOKEN_MIN_UNBROKEN_CHARS &&
    UNBROKEN_ALNUM_UNDERSCORE_RE.test(word)
  ) {
    return true;
  }
  if (
    word.length >= ACCOUNT_TOKEN_MIN_MIXED_CHARS &&
    URLSAFE_TOKEN_RE.test(word) &&
    /[A-Z]/.test(word) &&
    /[a-z]/.test(word) &&
    /[0-9]/.test(word)
  ) {
    return true;
  }
  return false;
}

function maskEmailParts(local: string, domain: string): string {
  if (
    local.endsWith(ACCOUNT_MASK_SUFFIX) &&
    local.length <= ACCOUNT_VISIBLE_PREFIX_CHARS + ACCOUNT_MASK_SUFFIX.length
  ) {
    return domain ? `${local}@${domain}` : local;
  }
  const masked =
    local.length > ACCOUNT_VISIBLE_PREFIX_CHARS
      ? `${local.slice(0, ACCOUNT_VISIBLE_PREFIX_CHARS)}${ACCOUNT_MASK_SUFFIX}`
      : ACCOUNT_MASK_SUFFIX;
  return domain ? `${masked}@${domain}` : masked;
}

/**
 * Masks raw email addresses (`alice.smith@corp.example` -> `al***@corp.example`) and rejects
 * token/credential-shaped strings (`Bearer ...`, `sk-...`, `gho_...`, `ghu_...`, `ghp_...`,
 * `eyJ...`, long random hex/base64 strings).
 */
export function sanitizeAccountLabel(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (SECRET_TOKEN_PREFIX_RE.test(trimmed)) return undefined;
  if (!/\s/.test(trimmed) && isRandomTokenShape(trimmed)) return undefined;
  if (trimmed.includes("@")) {
    const atIdx = trimmed.indexOf("@");
    const local = trimmed.slice(0, atIdx);
    const domain = trimmed.slice(atIdx + 1);
    return maskEmailParts(local, domain);
  }
  INLINE_SECRET_TOKEN_RE.lastIndex = 0;
  if (INLINE_SECRET_TOKEN_RE.test(trimmed)) return undefined;
  return trimmed.slice(0, ACCOUNT_LABEL_MAX_CHARS);
}

function sanitizeQuotaText(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  let cleaned = trimmed.replace(INLINE_AUTH_HEADER_RE, REDACTED_TOKEN_PLACEHOLDER);
  cleaned = cleaned.replace(INLINE_SECRET_TOKEN_RE, REDACTED_TOKEN_PLACEHOLDER);
  cleaned = cleaned.replace(INLINE_EMAIL_RE, (_m, local: string, domain: string) =>
    maskEmailParts(local, domain),
  );
  cleaned = cleaned.replace(/[A-Za-z0-9+/=_-]{24,}/g, (token) =>
    isRandomTokenShape(token) ? REDACTED_TOKEN_PLACEHOLDER : token,
  );
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  return cleaned || undefined;
}

function normalizeHostField(raw?: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return trimmed || undefined;
}

function mergeUniqueStrings(
  first?: readonly string[],
  second?: readonly string[],
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of [first, second]) {
    if (!list) continue;
    for (const raw of list) {
      const clean = typeof raw === "string" ? raw.trim() : "";
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
    }
  }
  return out;
}

/**
 * Normalizes any raw provider string from `omp usage`, `agy usage`, OAuth credentials, or mock
 * payloads into a canonical provider key (`"google"`, `"claude"`, `"openai"`, `"copilot"`, etc.).
 */
export function normalizeQuotaProviderKey(provider: string): string {
  if (typeof provider !== "string") return "";
  const raw = provider.trim().toLowerCase();
  if (!raw) return "";
  const slug = raw.replace(/[\s_]+/g, "-");
  if (Object.hasOwn(PROVIDER_EXACT_ALIASES, slug)) {
    return PROVIDER_EXACT_ALIASES[slug]!;
  }
  if (Object.hasOwn(PROVIDER_EXACT_ALIASES, raw)) {
    return PROVIDER_EXACT_ALIASES[raw]!;
  }
  // Check Claude/Anthropic before Antigravity/Google so compound IDs like "antigravity-claude" map to "claude".
  if (slug.includes("claude") || slug.includes("anthropic")) return "claude";
  if (slug.includes("codex") || slug.includes("chatgpt") || slug.includes("openai")) return "openai";
  if (slug.includes("copilot")) return "copilot";
  if (slug.includes("openrouter") || slug.includes("open-router")) return "openrouter";
  if (slug.includes("opencode") || slug.includes("open-code")) return "opencode";
  if (slug.includes("cursor")) return "cursor";
  if (slug.includes("gemini") || slug.includes("antigravity") || slug.startsWith("google-")) return "google";
  if (slug.includes("deepseek")) return "deepseek";
  if (slug.includes("qwen") || slug.includes("dashscope") || slug.includes("bailian")) return "qwen";
  if (slug.includes("kimi") || slug.includes("moonshot")) return "kimi";
  if (slug.includes("minimax")) return "minimax";
  if (
    slug.includes("zhipu") ||
    slug.includes("bigmodel") ||
    slug.includes("chatglm") ||
    slug.includes("z.ai") ||
    /(?:^|[-/])(?:glm|zai)(?:[-/]|$)/.test(slug)
  ) {
    return "zhipu";
  }
  if (slug.includes("mimo") || slug.includes("xiaomi")) return "mimo";
  if (slug.includes("grok") || slug.includes("x.ai") || /(?:^|[-/])xai(?:[-/]|$)/.test(slug)) return "grok";
  return slug;
}

/** Returns a concise human-readable display title for a quota provider key. */
export function quotaProviderTitle(provider: string): string {
  const key = normalizeQuotaProviderKey(provider);
  if (key && Object.hasOwn(PROVIDER_TITLES, key)) {
    return PROVIDER_TITLES[key]!;
  }
  const trimmed = typeof provider === "string" ? provider.trim() : "";
  if (!trimmed) return "默认";
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function normalizeModelForDetection(raw?: string): string {
  if (typeof raw !== "string") return "";
  let s = raw.trim().toLowerCase();
  if (!s) return "";
  if (s.startsWith("@")) s = s.slice(1).trim();
  s = s
    .replace(/\s+\([^)]*\)$/, "")
    .replace(/\[[^\]]*\]$/, "")
    .replace(/:(?:none|minimal|low|medium|high|xhigh|max)$/i, "")
    .trim();
  if (!s || s === "auto" || s === "default") return "";
  return s;
}

function matchModelFamilyToProvider(text: string): string | null {
  if (!text) return null;
  if (/(?:^|[-_.\s/])gemini(?:[-_.\s0-9/]|$)/.test(text)) return "google";
  if (
    /(?:^|[-_.\s/])(?:claude|anthropic)(?:[-_.\s0-9/]|$)/.test(text) ||
    /^(?:sonnet|opus|haiku)(?:[-_.\s0-9]|$)/.test(text)
  ) {
    return "claude";
  }
  if (
    /(?:^|[-_.\s/])(?:gpt|codex|chatgpt|openai)(?:[-_.\s0-9/]|$)/.test(text) ||
    /(?:^|\/)o[134](?:[-_.\s]|$)/.test(text)
  ) {
    return "openai";
  }
  if (/deepseek/.test(text)) return "deepseek";
  if (/(?:^|[-_.\s/])(?:qwen|qwq|qvq|dashscope)(?:[-_.\s0-9/]|$)/.test(text)) return "qwen";
  if (/(?:^|[-_.\s/])(?:kimi|moonshot)(?:[-_.\s0-9/]|$)/.test(text)) return "kimi";
  if (/(?:^|[-_.\s/])(?:minimax|abab)(?:[-_.\s0-9/]|$)/.test(text)) return "minimax";
  if (
    /(?:^|[-_.\s/])(?:glm|chatglm|zhipu|zai|codegeex)(?:[-_.\s0-9/]|$)/.test(text) ||
    /\bz\.ai\b/.test(text)
  ) {
    return "zhipu";
  }
  if (/(?:^|[-_.\s/])(?:mimo|xiaomimimo|xiaomi)(?:[-_.\s0-9/]|$)/.test(text)) return "mimo";
  if (/(?:^|[-_.\s/])(?:grok|xai)(?:[-_.\s0-9/]|$)/.test(text) || /\bx\.ai\b/.test(text)) return "grok";
  if (/(?:^|[-_.\s/])copilot(?:[-_.\s0-9/]|$)/.test(text)) return "copilot";
  return null;
}

function detectModelQuotaProvider(model?: string): { provider: string | null; isAntigravityPrefixed: boolean } {
  const clean = normalizeModelForDetection(model);
  if (!clean) return { provider: null, isAntigravityPrefixed: false };

  const segments = clean.split("/").map((p) => p.trim()).filter(Boolean);
  const isAntigravityPrefixed = segments.slice(0, -1).some((seg) => seg.includes("antigravity") || seg === "agy");

  const tail = segments[segments.length - 1] ?? clean;
  const tailMatch = matchModelFamilyToProvider(tail);
  if (tailMatch) {
    return { provider: tailMatch, isAntigravityPrefixed };
  }

  for (let i = segments.length - 2; i >= 0; i -= 1) {
    const seg = segments[i]!;
    if (ROUTING_PREFIXES.has(seg) || seg.includes("antigravity") || seg === "agy") continue;
    const segMatch = matchModelFamilyToProvider(seg);
    if (segMatch) return { provider: segMatch, isAntigravityPrefixed };
    const norm = normalizeQuotaProviderKey(seg);
    if (norm && Object.hasOwn(PROVIDER_TITLES, norm)) {
      return { provider: norm, isAntigravityPrefixed };
    }
  }

  return { provider: matchModelFamilyToProvider(clean), isAntigravityPrefixed };
}

/**
 * Resolves preferred canonical quota provider key(s) in priority order for an agent's `(harness, model)`.
 * Returns an empty array when no provider can be asserted without risking cross-contamination
 * (e.g. `omp`/`pi` with unset model, which `pickInlineQuotaSummary` handles via hostd ordering).
 */
export function resolveQuotaProvidersForAgent(harness?: string, model?: string): string[] {
  const canonicalHarness = canonicalUnifloHarnessId(harness) ?? "";
  const { provider: modelProvider, isAntigravityPrefixed } = detectModelQuotaProvider(model);

  // Codex OAuth maps strictly to OpenAI quota.
  if (canonicalHarness === "codex") {
    return ["openai"];
  }

  // GitHub Copilot CLI consumes GitHub Copilot quota regardless of underlying model family.
  if (canonicalHarness === "copilot") {
    return ["copilot"];
  }

  // Antigravity (`agy usage`) groups Gemini models under "google" and Claude+GPT models under "claude".
  if (canonicalHarness === "antigravity") {
    if (modelProvider === "claude" || modelProvider === "openai") {
      return ["claude", "google"];
    }
    if (!modelProvider || modelProvider === "google") {
      return ["google", "claude"];
    }
    return [modelProvider];
  }

  // Model family first for multi-model harnesses and third-party API-key models on single-provider CLIs
  // (e.g. `claude-code` running `deepseek-reasoner` or `glm-4.7`).
  if (modelProvider) {
    if (
      isAntigravityPrefixed &&
      (modelProvider === "claude" || modelProvider === "openai") &&
      MULTI_PROVIDER_UNSET_FALLBACK_HARNESSES.has(canonicalHarness)
    ) {
      return ["claude", "google"];
    }
    return [modelProvider];
  }

  // Harness fallback when model is unset or unrecognized.
  if (canonicalHarness && Object.hasOwn(SINGLE_PROVIDER_HARNESS_MAP, canonicalHarness)) {
    return [SINGLE_PROVIDER_HARNESS_MAP[canonicalHarness]!];
  }

  return [];
}

const MASKED_ACCOUNT_RE = /\*{3,}/;
const RESET_ELAPSED_DISPLAY_GRACE_MS = 60_000;
const RESET_COUNTDOWN_ELAPSED_MS = 15 * 60_000;

/** Deterministic portable non-secret identity hash (`acct:<24hex>`) for account/workspace disambiguation. */
export function deriveQuotaIdentityKey(scope: string, rawIdentifier?: string | null, workspace?: string | null): string | undefined {
  const cleanId = typeof rawIdentifier === "string" ? rawIdentifier.trim().toLowerCase() : "";
  const cleanWs = typeof workspace === "string" ? workspace.trim().toLowerCase() : "";
  if (!cleanId && !cleanWs) return undefined;
  const input = `${scope.trim().toLowerCase()}|${cleanId}|${cleanWs}`;
  let h1 = 0xcbf29ce484222325n, h2 = 0x100000001b3n ^ 0x9e3779b97f4a7c15n;
  const P1 = 0x100000001b3n, P2 = 0x100000001b5n, M = 0xffffffffffffffffn;
  for (let i = 0; i < input.length; i += 1) {
    const c = BigInt(input.charCodeAt(i));
    h1 = ((h1 ^ c) * P1) & M;
    h2 = ((h2 ^ (c + BigInt(i * 31))) * P2) & M;
  }
  return `acct:${h1.toString(16).padStart(16, "0")}${h2.toString(16).padStart(16, "0").slice(0, 8)}`;
}

/** Pure countdown formatter for a quota window reset timestamp. */
export function formatQuotaResetCountdown(resetAt?: number, nowMs: number = Date.now()): string {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return "";
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return "";
  const remainingMs = resetAt - nowMs;
  if (remainingMs <= -RESET_COUNTDOWN_ELAPSED_MS) return "已过重置";
  if (remainingMs <= 0) return "即将重置";
  const totalMinutes = Math.max(MIN_COUNTDOWN_MINUTES, Math.round(remainingMs / MS_PER_MINUTE));
  if (totalMinutes < MINUTES_PER_HOUR) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const remMinutes = totalMinutes % MINUTES_PER_HOUR;
  if (totalHours < HOURS_PER_DAY) return remMinutes > 0 ? `${totalHours}h${remMinutes}m` : `${totalHours}h`;
  const totalDays = Math.floor(totalHours / HOURS_PER_DAY);
  const remHours = totalHours % HOURS_PER_DAY;
  return remHours > 0 ? `${totalDays}d${remHours}h` : `${totalDays}d`;
}

/** User-facing reset display formatter separating elapsed reset (>60s past) from imminent/upcoming reset. */
export function formatQuotaResetDisplay(resetAt?: number, nowMs: number = Date.now()): string {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return "";
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return "";
  const remainingMs = resetAt - nowMs;
  if (remainingMs <= -RESET_ELAPSED_DISPLAY_GRACE_MS) return "已过重置 · 待刷新";
  if (remainingMs <= 0) return "即将重置";
  const countdown = formatQuotaResetCountdown(resetAt, nowMs);
  return countdown ? `${countdown} 后重置` : "";
}

function normalizeSourceKey(source?: string): string {
  return typeof source === "string" ? source.trim().toLowerCase() : "";
}

function isExplicitAntigravityBar(bar: AgentQuotaBar): boolean {
  const sourceLow = normalizeSourceKey(bar.source);
  const providerLow = (bar.provider ?? "").toLowerCase();
  const labelLow = (bar.label ?? "").toLowerCase();
  const noteLow = (bar.note ?? "").toLowerCase();
  return (
    sourceLow === "agy" ||
    sourceLow === "antigravity" ||
    providerLow.includes("antigravity") ||
    providerLow === "agy" ||
    noteLow.includes("antigravity") ||
    /\bagy\b/.test(noteLow) ||
    labelLow.includes("antigravity") ||
    /\bagy\b/.test(labelLow) ||
    labelLow.includes("claude and gpt") ||
    labelLow.includes("claude & gpt") ||
    labelLow.includes("claude/gpt")
  );
}

function isAntigravityGroupBar(bar: AgentQuotaBar): boolean {
  if (isExplicitAntigravityBar(bar)) return true;
  const labelLow = (bar.label ?? "").toLowerCase();
  return labelLow.includes("gemini models") || /·\s*gemini\b/i.test(labelLow);
}

const CLAUDE_GPT_SECONDARY_LABEL_RE = /claude\s*(?:\/|&|\band\b)\s*gpt/i;
const THIRD_PARTY_SECONDARY_TOKEN_RE = /(?:^|[^a-z0-9])(?:3p|third[\s_-]?party)(?:$|[^a-z0-9])/i;
const ANTIGRAVITY_SOURCE_RE = /^(?:agy|antigravity)(?:$|[/:_-])/i;
const ANTIGRAVITY_PROVIDER_RE = /(?:^|[-_/:])(?:agy|antigravity)(?:$|[-_/:])/i;
const ANTIGRAVITY_SECONDARY_TOKEN_RE = /(?:^|[^a-z0-9])(?:claude|gpt|anthropic|openai|3p|third[\s_-]?party)(?:$|[^a-z0-9])/i;
const GEMINI_LABEL_RE = /\bgemini\b/i;
const ANTIGRAVITY_PRIMARY_LABEL_RE =
  /\b(?:gemini|google\s*ai\s*(?:ultra|pro)|google|antigravity|agy|ultra|argon|neon|carbon|hydrogen)\b/i;

function isStalePostResetExhaustedBar(
  remainPct: number,
  resetAt: number | undefined,
  nowMs: number,
): boolean {
  return (
    remainPct <= PCT_MIN &&
    typeof resetAt === "number" &&
    Number.isFinite(resetAt) &&
    resetAt > 0 &&
    resetAt <= nowMs
  );
}

function isLegacySecondaryAntigravityBar(
  bar:
    | {
        label?: string;
        source?: string;
        sourceId?: string;
        originProvider?: string;
        provider?: string;
        note?: string;
      }
    | null
    | undefined,
): boolean {
  if (!bar) return false;
  const label = typeof bar.label === "string" ? bar.label.trim() : "";
  if (label && CLAUDE_GPT_SECONDARY_LABEL_RE.test(label)) {
    return true;
  }
  const originLow = normalizeSourceKey(bar.originProvider);
  const sourceRaw = normalizeSourceKey(bar.source ?? bar.sourceId);
  const providerLow = typeof bar.provider === "string" ? bar.provider.trim().toLowerCase() : "";
  const noteLow = typeof bar.note === "string" ? bar.note.trim().toLowerCase() : "";
  const isAgySourceOrOrigin =
    originLow === "antigravity" ||
    originLow === "agy" ||
    ANTIGRAVITY_SOURCE_RE.test(sourceRaw);
  const isAgyProvider =
    providerLow.includes("antigravity") ||
    ANTIGRAVITY_PROVIDER_RE.test(providerLow);
  const isAgyNote = noteLow.includes("antigravity") || /\bagy\b/.test(noteLow);

  // Compound Antigravity third-party provider IDs (e.g. `antigravity-claude`, `antigravity-gpt`, `antigravity-3p`)
  // from ANY source (`agy`, `omp`, `pi`, legacy `hostd`) are always secondary.
  if (isAgyProvider && ANTIGRAVITY_SECONDARY_TOKEN_RE.test(providerLow)) {
    return true;
  }
  // Any Antigravity-origin bar (including `provider: "google-antigravity"` via `omp`/`pi`)
  // whose label or note names a non-Gemini third-party pool (`claude`, `gpt`, `3p`, etc.) is secondary.
  if ((isAgySourceOrOrigin || isAgyProvider || isAgyNote) && label && !GEMINI_LABEL_RE.test(label)) {
    if (ANTIGRAVITY_SECONDARY_TOKEN_RE.test(label)) {
      return true;
    }
  }
  if (
    (isAgySourceOrOrigin || isAgyProvider || isAgyNote || providerLow === "google" || providerLow === "gemini") &&
    label &&
    !GEMINI_LABEL_RE.test(label) &&
    THIRD_PARTY_SECONDARY_TOKEN_RE.test(label)
  ) {
    return true;
  }
  if ((isAgySourceOrOrigin || isAgyProvider) && noteLow && !GEMINI_LABEL_RE.test(label)) {
    if (CLAUDE_GPT_SECONDARY_LABEL_RE.test(noteLow) || THIRD_PARTY_SECONDARY_TOKEN_RE.test(noteLow)) {
      return true;
    }
  }
  if (isAgySourceOrOrigin && !ANTIGRAVITY_PRIMARY_LABEL_RE.test(label)) {
    return true;
  }
  return false;
}

/**
 * Returns true when a quota bar belongs to the provider's primary focus tier.
 * Legacy hostd snapshots without `focusTier` are still deterministically classified so
 * Antigravity non-Gemini buckets (e.g. `Claude/GPT`) never pollute primary bars or alerts.
 */
export function isPrimaryQuotaBar(
  bar:
    | (Pick<AgentQuotaBar, "focusTier"> &
        Partial<Pick<AgentQuotaBar, "label" | "source" | "originProvider" | "provider">> & {
          sourceId?: string;
        })
    | (Pick<HostQuotaGroupBar, "focusTier"> &
        Partial<Pick<HostQuotaGroupBar, "label" | "originProvider">> & {
          source?: string;
          sourceId?: string;
          provider?: string;
        })
    | null
    | undefined,
): boolean {
  if (!bar) return true;
  if (bar.focusTier === "secondary") return false;
  if (bar.focusTier === "primary") return true;
  return !isLegacySecondaryAntigravityBar(bar);
}

export interface QuotaAccountPartitionCounts {
  total: number;
  primaryCount: number;
  foldedCount: number;
  expiredCount: number;
  noQuotaApiCount: number;
  needsUpgradeCount: number;
  errorCount: number;
}

export interface QuotaAccountPartition<T> {
  /** Active OAuth subscriptions and switchable registered accounts displayed front-and-center. */
  primary: T[];
  /** Non-switchable expired, error, or no-live-quota credential entries folded into a collapsed drawer. */
  folded: T[];
  counts: QuotaAccountPartitionCounts;
  /** Concise zero-emoji Chinese drawer summary label (empty string when `folded` is empty). */
  foldedSummaryLabel: string;
}

/**
 * Pure deterministic 2-tier partitioner separating active/switchable subscription accounts
 * from expired or no-live-quota credential entries so settings views stay clean by default.
 */
export function partitionQuotaAccounts<
  T extends Pick<HostSubscriptionAccount, "status" | "quotaCount" | "switchable" | "isActive">,
>(accounts: readonly T[] | undefined): QuotaAccountPartition<T> {
  const list = Array.isArray(accounts) ? accounts : [];
  const primary: T[] = [];
  const folded: T[] = [];
  let expiredCount = 0;
  let noQuotaApiCount = 0;
  let needsUpgradeCount = 0;
  let errorCount = 0;

  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const isPrimary =
      item.status === "ok" ||
      item.switchable === true ||
      (typeof item.quotaCount === "number" && item.quotaCount > 0);
    if (isPrimary) {
      primary.push(item);
      continue;
    }
    folded.push(item);
    switch (item.status) {
      case "expired":
        expiredCount += 1;
        break;
      case "no_quota_api":
        noQuotaApiCount += 1;
        break;
      case "needs_cli_upgrade":
        needsUpgradeCount += 1;
        break;
      case "error":
      default:
        errorCount += 1;
        break;
    }
  }

  const breakdownParts: string[] = [];
  if (expiredCount > 0) breakdownParts.push(`${expiredCount} 已过期`);
  if (noQuotaApiCount > 0) breakdownParts.push(`${noQuotaApiCount} 暂无实时额度`);
  if (needsUpgradeCount > 0) breakdownParts.push(`${needsUpgradeCount} 需升级 CLI`);
  if (errorCount > 0) breakdownParts.push(`${errorCount} 检测异常`);

  const foldedSummaryLabel =
    folded.length > 0
      ? breakdownParts.length > 0
        ? `已过期与无实时额度凭据（${folded.length} 项：${breakdownParts.join(" · ")}）`
        : `已过期与无实时额度凭据（${folded.length} 项）`
      : "";

  return {
    primary,
    folded,
    counts: {
      total: primary.length + folded.length,
      primaryCount: primary.length,
      foldedCount: folded.length,
      expiredCount,
      noQuotaApiCount,
      needsUpgradeCount,
      errorCount,
    },
    foldedSummaryLabel,
  };
}

function isValidQuotaBar(bar: AgentQuotaBar | null | undefined): bar is AgentQuotaBar {
  return Boolean(
    bar &&
      typeof bar.provider === "string" &&
      bar.provider.trim().length > 0 &&
      typeof bar.usedPct === "number" &&
      Number.isFinite(bar.usedPct),
  );
}

interface ClassifiedWindow {
  priority: number;
  windowShort: string;
  tooltipLabel: string;
  dedupKey: string;
  isGeneric: boolean;
}

function classifyQuotaWindow(rawLabel: string): ClassifiedWindow {
  const clean = typeof rawLabel === "string" ? rawLabel.trim() : "";
  const low = clean.toLowerCase();

  if (WINDOW_5H_RE.test(clean) || WINDOW_FIVE_HOUR_WORD_RE.test(clean)) {
    return {
      priority: WINDOW_PRIORITY_5H,
      windowShort: "5h",
      tooltipLabel: "5h窗口",
      dedupKey: "5h",
      isGeneric: false,
    };
  }
  if (WINDOW_WEEK_RE.test(clean)) {
    return {
      priority: WINDOW_PRIORITY_WEEK,
      windowShort: "周",
      tooltipLabel: "周额度",
      dedupKey: "week",
      isGeneric: false,
    };
  }
  if (WINDOW_DAY_RE.test(clean)) {
    return {
      priority: WINDOW_PRIORITY_DAY,
      windowShort: "日",
      tooltipLabel: "日额度",
      dedupKey: "day",
      isGeneric: false,
    };
  }
  if (WINDOW_MONTH_RE.test(clean)) {
    return {
      priority: WINDOW_PRIORITY_MONTH,
      windowShort: "月",
      tooltipLabel: "月额度",
      dedupKey: "month",
      isGeneric: false,
    };
  }

  const otherHours = WINDOW_OTHER_HOURS_RE.exec(clean);
  if (otherHours?.[1]) {
    const tag = `${otherHours[1]}h`;
    return {
      priority: WINDOW_PRIORITY_OTHER_TIMED,
      windowShort: tag,
      tooltipLabel: `${tag}窗口`,
      dedupKey: `hours:${otherHours[1]}`,
      isGeneric: false,
    };
  }

  const otherDays = WINDOW_OTHER_DAYS_RE.exec(clean);
  if (otherDays?.[1]) {
    const tag = `${otherDays[1]}d`;
    return {
      priority: WINDOW_PRIORITY_OTHER_TIMED,
      windowShort: tag,
      tooltipLabel: `${tag}额度`,
      dedupKey: `days:${otherDays[1]}`,
      isGeneric: false,
    };
  }

  const isGeneric =
    !clean ||
    GENERIC_WINDOW_LABELS.has(low) ||
    low.includes("claude and gpt") ||
    low.includes("claude & gpt") ||
    low.includes("gemini models");

  if (isGeneric) {
    return {
      priority: WINDOW_PRIORITY_OTHER,
      windowShort: "额度",
      tooltipLabel: clean || "当前额度",
      dedupKey: `generic:${low || "default"}`,
      isGeneric: true,
    };
  }

  const short =
    clean.length <= SHORT_WINDOW_LABEL_MAX_CHARS
      ? clean
      : `${clean.slice(0, SHORT_WINDOW_LABEL_MAX_CHARS - 1).trimEnd()}…`;
  return {
    priority: WINDOW_PRIORITY_OTHER,
    windowShort: short,
    tooltipLabel: clean,
    dedupKey: `custom:${low}`,
    isGeneric: false,
  };
}

function toneForMinRemain(minRemainPct: number): InlineQuotaTone {
  if (minRemainPct >= TONE_OK_MIN_REMAIN_PCT) return "ok";
  if (minRemainPct >= TONE_WARN_MIN_REMAIN_PCT) return "warn";
  return "bad";
}

function formatCompactText(
  entries: ReadonlyArray<{ pill: InlineQuotaWindowPill; win: ClassifiedWindow }>,
): string {
  if (entries.length === 0) return "";
  if (entries.length === 1) {
    const { pill, win } = entries[0]!;
    return win.isGeneric ? `余 ${pill.remainText}` : `余 ${pill.windowShort} ${pill.remainText}`;
  }
  const parts = entries.map(({ pill, win }) =>
    win.isGeneric ? pill.remainText : `${pill.windowShort} ${pill.remainText}`,
  );
  return `余 ${parts.join(" · ")}`;
}

function formatShortText(
  entries: ReadonlyArray<{ pill: InlineQuotaWindowPill; win: ClassifiedWindow }>,
): string {
  if (entries.length === 0) return "";
  if (entries.length === 1) {
    const { pill, win } = entries[0]!;
    if (win.isGeneric) return `余 ${pill.remainText}`;
    const tagged = `${pill.windowShort}余${pill.remainText}`;
    if (tagged.length <= SHORT_TEXT_MAX_CHARS) return tagged;
    return `余 ${pill.remainText}`;
  }
  const first = entries[0]!.pill.remainText;
  const second = entries[1]!.pill.remainText;
  const spaced = `余 ${first}/${second}`;
  if (spaced.length <= SHORT_TEXT_MAX_CHARS) return spaced;
  const tight = `余${first}/${second}`;
  if (tight.length <= SHORT_TEXT_MAX_CHARS) return tight;
  const firstNoPct = first.endsWith("%") ? first.slice(0, -1) : first;
  return `余${firstNoPct}/${second}`;
}

function formatTooltip(
  providerTitle: string,
  entries: ReadonlyArray<{ pill: InlineQuotaWindowPill; win: ClassifiedWindow }>,
): string {
  const account = entries.find((e) => e.pill.account)?.pill.account;
  const header = account ? `${providerTitle} 额度（${account}）` : `${providerTitle} 额度`;
  const lines = entries.map(({ pill, win }) => {
    const resetSuffix =
      pill.resetText === "即将重置"
        ? "（即将重置）"
        : pill.resetText
          ? `（${pill.resetText} 后重置）`
          : "";
    const noteSuffix = pill.note ? ` · ${pill.note}` : "";
    return `${win.tooltipLabel}：剩余 ${pill.remainText}${resetSuffix}${noteSuffix}`;
  });
  return [header, ...lines].join("\n");
}

function filterBarsForHarness(bars: readonly AgentQuotaBar[], canonicalHarness: string): AgentQuotaBar[] {
  const allowExplicitAntigravity =
    canonicalHarness === "antigravity" ||
    canonicalHarness === "" ||
    MULTI_PROVIDER_UNSET_FALLBACK_HARNESSES.has(canonicalHarness);
  if (allowExplicitAntigravity) return [...bars];
  return bars.filter((bar) => !isExplicitAntigravityBar(bar));
}

function selectProviderBarsForAgent(
  validBars: readonly AgentQuotaBar[],
  canonicalHarness: string,
  model?: string,
): { providerKey: string; bars: AgentQuotaBar[] } | null {
  const preferred = resolveQuotaProvidersForAgent(canonicalHarness || undefined, model);
  const eligible = filterBarsForHarness(validBars, canonicalHarness);

  if (preferred.length > 0) {
    for (let idx = 0; idx < preferred.length; idx += 1) {
      const targetProvider = preferred[idx]!;
      const matched = eligible.filter(
        (bar) => normalizeQuotaProviderKey(bar.provider) === targetProvider,
      );
      if (matched.length === 0) continue;

      if (canonicalHarness === "antigravity") {
        const agyMatched = matched.filter(isAntigravityGroupBar);
        if (idx === 0) {
          return {
            providerKey: targetProvider,
            bars: agyMatched.length > 0 ? agyMatched : matched,
          };
        }
        // Fallback to the other Antigravity group ONLY when it is an Antigravity quota group.
        if (agyMatched.length > 0) {
          return { providerKey: targetProvider, bars: agyMatched };
        }
        continue;
      }

      return { providerKey: targetProvider, bars: matched };
    }
    return null;
  }

  // `omp` / `pi` with unset model: pick the first quota group (hostd orders harness-relevant quotas first).
  if (
    MULTI_PROVIDER_UNSET_FALLBACK_HARNESSES.has(canonicalHarness) &&
    !normalizeModelForDetection(model)
  ) {
    const first = eligible[0];
    if (!first) return null;
    const firstKey = normalizeQuotaProviderKey(first.provider);
    if (!firstKey) return null;
    return {
      providerKey: firstKey,
      bars: eligible.filter((bar) => normalizeQuotaProviderKey(bar.provider) === firstKey),
    };
  }

  return null;
}

/**
 * Picks up to 2 primary OAuth quota window pills matching `(harness, model)` and returns
 * a zero-emoji inline summary for headers/composer chips, or `null` when no quota matches
 * the agent's provider (preventing cross-provider contamination).
 */
export function pickInlineQuotaSummary(
  quotas: readonly AgentQuotaBar[] | undefined,
  harness?: string,
  model?: string,
  nowMs?: number,
): InlineQuotaSummary | null {
  if (!quotas || quotas.length === 0) return null;
  const validBars = quotas.filter(isValidQuotaBar);
  if (validBars.length === 0) return null;

  const canonicalHarness = canonicalUnifloHarnessId(harness) ?? "";
  const selected = selectProviderBarsForAgent(validBars, canonicalHarness, model);
  if (!selected || selected.bars.length === 0) return null;

  const effectiveNow = typeof nowMs === "number" && Number.isFinite(nowMs) ? nowMs : Date.now();
  const ranked = selected.bars
    .map((bar, index) => ({ bar, index, win: classifyQuotaWindow(bar.label) }))
    .sort((a, b) => a.win.priority - b.win.priority || a.index - b.index);

  const chosen: Array<{ pill: InlineQuotaWindowPill; win: ClassifiedWindow }> = [];
  const seenBuckets = new Set<string>();
  for (const entry of ranked) {
    if (seenBuckets.has(entry.win.dedupKey)) continue;
    seenBuckets.add(entry.win.dedupKey);

    const usedPct = roundTenths(clampPct(entry.bar.usedPct));
    const remainPct = roundTenths(clampPct(PCT_MAX - usedPct));
    const resetAt =
      typeof entry.bar.resetAt === "number" &&
      Number.isFinite(entry.bar.resetAt) &&
      entry.bar.resetAt > 0
        ? entry.bar.resetAt
        : undefined;
    const resetText = formatQuotaResetCountdown(resetAt, effectiveNow);
    const account = sanitizeAccountLabel(entry.bar.account);
    const note =
      typeof entry.bar.note === "string" && entry.bar.note.trim()
        ? entry.bar.note.trim()
        : undefined;

    chosen.push({
      win: entry.win,
      pill: {
        windowShort: entry.win.windowShort,
        remainPct,
        usedPct,
        remainText: formatPctClean(remainPct),
        ...(resetAt !== undefined ? { resetAt } : {}),
        resetText,
        provider: entry.bar.provider.trim(),
        label: (entry.bar.label ?? "").trim(),
        ...(account ? { account } : {}),
        ...(note ? { note } : {}),
      },
    });
    if (chosen.length >= MAX_INLINE_WINDOW_PILLS) break;
  }

  if (chosen.length === 0) return null;

  const providerTitle = quotaProviderTitle(selected.providerKey || chosen[0]!.pill.provider);
  const minRemainPct = chosen.reduce((acc, e) => Math.min(acc, e.pill.remainPct), PCT_MAX);

  return {
    providerKey: selected.providerKey,
    providerTitle,
    tone: toneForMinRemain(minRemainPct),
    minRemainPct,
    compactText: formatCompactText(chosen),
    shortText: formatShortText(chosen),
    tooltip: formatTooltip(providerTitle, chosen),
    items: chosen.map((e) => e.pill),
  };
}

/**
 * Stable sort placing matching provider quotas first (and within each provider, `5h` before
 * `7d/周` before `24h/日` before others), preserving all non-matching host OAuth quotas afterward.
 */
export function sortQuotasForAgent(
  quotas: readonly AgentQuotaBar[],
  harness?: string,
  model?: string,
): AgentQuotaBar[] {
  if (!quotas || quotas.length === 0) return [];

  const canonicalHarness = canonicalUnifloHarnessId(harness) ?? "";
  const preferred = resolveQuotaProvidersForAgent(canonicalHarness || undefined, model);
  const preferredRank = new Map<string, number>();
  preferred.forEach((p, idx) => preferredRank.set(p, idx));

  const allowExplicitAntigravity =
    canonicalHarness === "antigravity" ||
    canonicalHarness === "" ||
    MULTI_PROVIDER_UNSET_FALLBACK_HARNESSES.has(canonicalHarness);

  const providerFirstSeen = new Map<string, number>();
  quotas.forEach((bar, idx) => {
    const key = normalizeQuotaProviderKey(bar?.provider ?? "");
    if (!providerFirstSeen.has(key)) providerFirstSeen.set(key, idx);
  });

  const nonMatchingRank = preferred.length + 1;

  return quotas
    .map((bar, index) => {
      const providerKey = normalizeQuotaProviderKey(bar?.provider ?? "");
      const explicitAgy = bar ? isExplicitAntigravityBar(bar) : false;
      const agyGroup = bar ? isAntigravityGroupBar(bar) : false;

      let matchRank = preferredRank.has(providerKey)
        ? preferredRank.get(providerKey)!
        : nonMatchingRank;

      // Demote Antigravity-only bars on non-Antigravity harnesses so native OAuth bars stay first.
      if (!allowExplicitAntigravity && explicitAgy) {
        matchRank = nonMatchingRank;
      }
      // On Antigravity, do not promote a non-Antigravity fallback provider above native order.
      if (canonicalHarness === "antigravity" && matchRank > 0 && matchRank < nonMatchingRank && !agyGroup) {
        matchRank = nonMatchingRank;
      }

      const agySubRank =
        canonicalHarness === "antigravity"
          ? agyGroup
            ? 0
            : 1
          : explicitAgy
            ? 1
            : 0;

      const winPriority = classifyQuotaWindow(bar?.label ?? "").priority;
      const firstSeen = providerFirstSeen.get(providerKey) ?? index;

      return { bar, index, matchRank, firstSeen, agySubRank, winPriority };
    })
    .sort(
      (a, b) =>
        a.matchRank - b.matchRank ||
        a.firstSeen - b.firstSeen ||
        a.agySubRank - b.agySubRank ||
        a.winPriority - b.winPriority ||
        a.index - b.index,
    )
    .map((entry) => entry.bar);
}

/**
 * Resolves the rolling/reset window duration in minutes for a quota bar:
 * returns explicit finite `bar.windowMinutes > 0` first, otherwise infers from `bar.label`
 * (`5h`/`5小时`/`five hour` -> 300, `7d`/`周`/`weekly` -> 10080, `24h`/`日`/`daily` -> 1440,
 * `30d`/`月`/`monthly` -> 43200, plus generic `Nh`/`Nd` labels).
 */
export function inferQuotaWindowMinutes(
  bar: Pick<AgentQuotaBar, "windowMinutes" | "label">,
): number | undefined {
  if (!bar) return undefined;
  if (
    typeof bar.windowMinutes === "number" &&
    Number.isFinite(bar.windowMinutes) &&
    bar.windowMinutes > 0
  ) {
    return bar.windowMinutes;
  }
  const clean = typeof bar.label === "string" ? bar.label.trim() : "";
  if (!clean) return undefined;

  if (WINDOW_5H_RE.test(clean) || WINDOW_FIVE_HOUR_WORD_RE.test(clean)) return WINDOW_MINUTES_5H;
  if (WINDOW_WEEK_RE.test(clean)) return WINDOW_MINUTES_WEEK;
  if (WINDOW_DAY_RE.test(clean) || WINDOW_DAY_CHAR_RE.test(clean)) return WINDOW_MINUTES_DAY;
  if (WINDOW_MONTH_RE.test(clean) || WINDOW_MONTH_CHAR_RE.test(clean)) return WINDOW_MINUTES_MONTH;

  const otherHours = WINDOW_OTHER_HOURS_RE.exec(clean);
  if (otherHours?.[1]) {
    const hours = Number(otherHours[1]);
    if (Number.isFinite(hours) && hours > 0) return hours * MINUTES_PER_HOUR;
  }

  const otherDays = WINDOW_OTHER_DAYS_RE.exec(clean);
  if (otherDays?.[1]) {
    const days = Number(otherDays[1]);
    if (Number.isFinite(days) && days > 0) return days * WINDOW_MINUTES_DAY;
  }

  return undefined;
}

/**
 * Computes pure burn-rate pace metrics (`elapsedPct`, `paceDeltaPct`, status, and optional
 * time-to-exhaustion projection) from `usedPct`, `resetAt`, and `windowMinutes`.
 * Returns `null` when window/reset inputs are missing, stale, or out of window bounds.
 */
export function computeQuotaPace(
  usedPct: number,
  resetAt?: number,
  windowMinutes?: number,
  nowMs: number = Date.now(),
): QuotaPaceSummary | null {
  if (typeof usedPct !== "number" || !Number.isFinite(usedPct)) return null;
  const clampedUsedPct = roundTenths(clampPct(usedPct));
  const hasValidNow = typeof nowMs === "number" && Number.isFinite(nowMs);
  const hasValidWindow =
    typeof resetAt === "number" &&
    Number.isFinite(resetAt) &&
    resetAt > 0 &&
    typeof windowMinutes === "number" &&
    Number.isFinite(windowMinutes) &&
    windowMinutes > 0 &&
    hasValidNow;

  const computeValidElapsed = (): {
    elapsedMs: number;
    remainingMs: number;
    elapsedFraction: number;
    elapsedPct: number;
  } | null => {
    if (!hasValidWindow) return null;
    const windowMs = windowMinutes! * MS_PER_MINUTE;
    const remainingMs = resetAt! - nowMs;
    if (remainingMs <= 0 || remainingMs > windowMs * QUOTA_PACE_MAX_WINDOW_DRIFT_RATIO) {
      return null;
    }
    const elapsedMs = Math.max(0, windowMs - remainingMs);
    const elapsedFraction = elapsedMs / windowMs;
    const elapsedPct = roundTenths(clampPct(elapsedFraction * PCT_MAX));
    return { elapsedMs, remainingMs, elapsedFraction, elapsedPct };
  };

  if (clampedUsedPct >= PCT_MAX) {
    const valid = computeValidElapsed();
    const elapsedPct = valid ? valid.elapsedPct : PCT_MAX;
    return {
      status: "exhausted",
      elapsedPct,
      usedPct: PCT_MAX,
      paceDeltaPct: roundTenths(PCT_MAX - elapsedPct),
      label: "已耗尽",
    };
  }

  const timing = computeValidElapsed();
  if (!timing) return null;

  const { elapsedMs, remainingMs, elapsedFraction, elapsedPct } = timing;
  const paceDeltaPct = roundTenths(clampedUsedPct - elapsedPct);

  if (
    elapsedFraction < QUOTA_PACE_MIN_ELAPSED_FRACTION &&
    clampedUsedPct < QUOTA_PACE_EARLY_WINDOW_USED_PCT_CAP
  ) {
    return {
      status: "on_track",
      elapsedPct,
      usedPct: clampedUsedPct,
      paceDeltaPct,
      label: "节奏正常",
    };
  }

  const status: QuotaPaceStatus =
    paceDeltaPct >= QUOTA_PACE_FAST_DELTA_PCT
      ? "fast"
      : paceDeltaPct <= QUOTA_PACE_RELAXED_DELTA_PCT
        ? "relaxed"
        : "on_track";

  const label =
    status === "fast"
      ? `消耗偏快 +${Math.round(paceDeltaPct)}%`
      : status === "relaxed"
        ? "节奏充裕"
        : "节奏正常";

  let projectedExhaustInMs: number | undefined;
  let projectedExhaustText: string | undefined;
  if (status === "fast" && clampedUsedPct > 0 && elapsedMs > 0) {
    const burnRatePerMs = clampedUsedPct / elapsedMs;
    const candidateMs = Math.round((PCT_MAX - clampedUsedPct) / burnRatePerMs);
    if (Number.isFinite(candidateMs) && candidateMs > 0 && candidateMs < remainingMs) {
      const countdown = formatQuotaResetCountdown(nowMs + candidateMs, nowMs);
      if (countdown && countdown !== "即将重置") {
        projectedExhaustInMs = candidateMs;
        projectedExhaustText = `预计 ${countdown} 后耗尽`;
      }
    }
  }

  return {
    status,
    elapsedPct,
    usedPct: clampedUsedPct,
    paceDeltaPct,
    label,
    ...(projectedExhaustInMs !== undefined ? { projectedExhaustInMs } : {}),
    ...(projectedExhaustText !== undefined ? { projectedExhaustText } : {}),
  };
}

interface ResolvedQuotaAlertThresholds {
  warnRemainingPct: number;
  criticalRemainingPct: number;
}

function resolveQuotaAlertThresholds(opts?: QuotaAlertOptions): ResolvedQuotaAlertThresholds {
  const rawWarn =
    typeof opts?.warnRemainingPct === "number" && Number.isFinite(opts.warnRemainingPct)
      ? opts.warnRemainingPct
      : DEFAULT_QUOTA_WARN_REMAINING_PCT;
  const warnRemainingPct = Math.max(
    QUOTA_ALERT_WARN_MIN_PCT,
    Math.min(QUOTA_ALERT_WARN_MAX_PCT, rawWarn),
  );
  const rawCritical =
    typeof opts?.criticalRemainingPct === "number" && Number.isFinite(opts.criticalRemainingPct)
      ? opts.criticalRemainingPct
      : Math.min(
          DEFAULT_QUOTA_CRITICAL_REMAINING_PCT,
          Math.max(
            QUOTA_ALERT_CRITICAL_MIN_PCT,
            Math.floor(warnRemainingPct / QUOTA_ALERT_DEFAULT_CRITICAL_DIVISOR),
          ),
        );
  const criticalRemainingPct = Math.max(PCT_MIN, Math.min(warnRemainingPct, rawCritical));
  return { warnRemainingPct, criticalRemainingPct };
}

function classifyQuotaAlertSeverity(
  remainPct: number,
  thresholds: ResolvedQuotaAlertThresholds,
): QuotaAlertSeverity | null {
  if (remainPct <= PCT_MIN) return "exhausted";
  if (remainPct <= thresholds.criticalRemainingPct) return "critical";
  if (remainPct <= thresholds.warnRemainingPct) return "warn";
  return null;
}

function worstAlertSeverity(
  a: QuotaAlertSeverity | null,
  b: QuotaAlertSeverity | null,
): QuotaAlertSeverity | null {
  if (!a) return b;
  if (!b) return a;
  return ALERT_SEVERITY_RANK[a] <= ALERT_SEVERITY_RANK[b] ? a : b;
}

function resolveAlertWindowLabel(rawLabel: string, win: ClassifiedWindow): string {
  const clean = typeof rawLabel === "string" ? rawLabel.trim() : "";
  if (clean && clean.includes("·")) return clean;
  return win.tooltipLabel;
}

function formatResetParenthetical(resetText: string): string {
  if (resetText === "即将重置") return "（即将重置）";
  if (resetText) return `（${resetText} 后重置）`;
  return "";
}

function formatAlertHeadline(
  providerTitle: string,
  windowLabel: string,
  remainPct: number,
  severity: QuotaAlertSeverity,
  resetText: string,
): string {
  const subject = windowLabel.toLowerCase().includes(providerTitle.toLowerCase())
    ? windowLabel
    : `${providerTitle} ${windowLabel}`;
  const resetSuffix = formatResetParenthetical(resetText);
  if (severity === "exhausted") {
    return `${subject} 已耗尽${resetSuffix}`;
  }
  return `${subject} 仅剩 ${formatPctClean(remainPct)}${resetSuffix}`;
}

/**
 * Evaluates threshold-based quota alerts with deterministic dedup keys
 * (`providerKey|account|windowLabel|resetAt|severity`), sorted by severity
 * (`exhausted` > `critical` > `warn`) and then lowest remaining percentage.
 */
export function evaluateQuotaAlerts(
  bars: readonly AgentQuotaBar[] | undefined,
  opts?: QuotaAlertOptions,
): QuotaAlertItem[] {
  if (!bars || bars.length === 0) return [];
  const thresholds = resolveQuotaAlertThresholds(opts);
  const includeSecondary = opts?.includeSecondaryBuckets === true;
  const effectiveNow =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  const deduped = new Map<string, { item: QuotaAlertItem; index: number }>();

  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index];
    if (!isValidQuotaBar(bar)) continue;
    if (!includeSecondary && !isPrimaryQuotaBar(bar)) continue;

    const usedPct = roundTenths(clampPct(bar.usedPct));
    const remainPct = roundTenths(clampPct(PCT_MAX - usedPct));
    const resetAt =
      typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0
        ? bar.resetAt
        : undefined;
    if (isStalePostResetExhaustedBar(remainPct, resetAt, effectiveNow)) continue;
    const severity = classifyQuotaAlertSeverity(remainPct, thresholds);
    if (!severity) continue;

    const isAntigravityOrigin =
      normalizeSourceKey(bar.originProvider) === "antigravity" ||
      isExplicitAntigravityBar(bar) ||
      isLegacySecondaryAntigravityBar(bar);
    const providerKey = isAntigravityOrigin
      ? "google"
      : normalizeQuotaProviderKey(bar.provider) || bar.provider.trim().toLowerCase();
    const providerTitle = isAntigravityOrigin
      ? "Antigravity"
      : quotaProviderTitle(providerKey || bar.provider);
    const source =
      typeof bar.source === "string" && bar.source.trim() ? bar.source.trim() : undefined;
    const account = sanitizeAccountLabel(bar.account);
    const accountKey = normalizeHostField(bar.accountKey);
    const workspaceKey = normalizeHostField(bar.workspaceKey);
    const hostId = normalizeHostField(bar.hostId);
    const hostName = normalizeHostField(bar.hostName);
    const hostNames = hostName ? [hostName] : undefined;
    const win = classifyQuotaWindow(bar.label);
    const windowLabel = resolveAlertWindowLabel(bar.label, win);
    const resetText = formatQuotaResetCountdown(resetAt, effectiveNow);
    const windowMinutes = inferQuotaWindowMinutes(bar);
    const pace = computeQuotaPace(usedPct, resetAt, windowMinutes, effectiveNow);
    const alertIdentity = accountKey
      ? `${accountKey}${workspaceKey ? `:${workspaceKey}` : ""}`
      : (account ?? "");
    const alertKey = `${providerKey}|${alertIdentity}|${windowLabel}|${resetAt ?? 0}|${severity}`;

    const item: QuotaAlertItem = {
      alertKey,
      providerKey,
      providerTitle,
      ...(source ? { source } : {}),
      ...(account ? { account } : {}),
      ...(accountKey ? { accountKey } : {}),
      ...(workspaceKey ? { workspaceKey } : {}),
      ...(hostId ? { hostId } : {}),
      ...(hostName ? { hostName } : {}),
      ...(hostNames ? { hostNames } : {}),
      windowLabel,
      remainPct,
      usedPct,
      ...(resetAt !== undefined ? { resetAt } : {}),
      resetText,
      severity,
      pace,
      headline: formatAlertHeadline(providerTitle, windowLabel, remainPct, severity, resetText),
    };

    const existing = deduped.get(alertKey);
    if (!existing) {
      deduped.set(alertKey, { item, index });
    } else {
      const mergedHostNames = mergeUniqueStrings(existing.item.hostNames, item.hostNames);
      const winner = item.remainPct < existing.item.remainPct ? item : existing.item;
      deduped.set(alertKey, {
        item: {
          ...winner,
          ...(mergedHostNames.length > 0 ? { hostNames: mergedHostNames } : {}),
        },
        index: existing.index,
      });
    }
  }

  return [...deduped.values()]
    .sort(
      (a, b) =>
        ALERT_SEVERITY_RANK[a.item.severity] - ALERT_SEVERITY_RANK[b.item.severity] ||
        a.item.remainPct - b.item.remainPct ||
        a.index - b.index,
    )
    .map((entry) => entry.item);
}

interface StatusBarGroupDescriptor {
  id: string;
  providerKey: string;
  brandProvider: string;
  shortLabel: string;
  title: string;
}

function isStatusBarAgyGroupBar(bar: AgentQuotaBar): boolean {
  const sourceLow = normalizeSourceKey(bar.source);
  if (sourceLow === "agy" || sourceLow === "antigravity") return true;
  if (sourceLow && !AGGREGATOR_QUOTA_SOURCES.has(sourceLow)) return false;
  return isExplicitAntigravityBar(bar) || /·\s*gemini\b/i.test(bar.label ?? "");
}

function resolveStatusBarGroupDescriptor(bar: AgentQuotaBar): StatusBarGroupDescriptor {
  const sourceLow = normalizeSourceKey(bar.source);
  const providerKey = normalizeQuotaProviderKey(bar.provider) || bar.provider.trim().toLowerCase();

  if (isStatusBarAgyGroupBar(bar)) {
    return {
      id: "agy",
      providerKey: "google",
      brandProvider: "google",
      shortLabel: "AGY",
      title: "Antigravity",
    };
  }
  if (sourceLow === "codex" || providerKey === "openai") {
    return {
      id: "openai",
      providerKey: "openai",
      brandProvider: "openai",
      shortLabel: "Codex",
      title: "Codex (OpenAI)",
    };
  }
  if (providerKey === "claude") {
    return {
      id: "claude",
      providerKey: "claude",
      brandProvider: "claude",
      shortLabel: "Claude",
      title: "Claude",
    };
  }
  if (providerKey === "google") {
    return {
      id: "google",
      providerKey: "google",
      brandProvider: "google",
      shortLabel: "Gemini",
      title: "Gemini",
    };
  }
  const title = quotaProviderTitle(providerKey || bar.provider);
  const shortLabel = Object.hasOwn(PROVIDER_SHORT_LABELS, providerKey)
    ? PROVIDER_SHORT_LABELS[providerKey]!
    : title;
  return {
    id: providerKey,
    providerKey,
    brandProvider: providerKey,
    shortLabel,
    title,
  };
}

function buildStatusBarWindowDedupKey(rawLabel: string, win: ClassifiedWindow): string {
  const clean = typeof rawLabel === "string" ? rawLabel.trim() : "";
  const dotIdx = clean.indexOf("·");
  if (dotIdx >= 0) {
    const qualifier = clean.slice(dotIdx + 1).trim().toLowerCase();
    if (qualifier) return `${win.dedupKey}|${qualifier}`;
  }
  return win.dedupKey;
}

function resolveGroupBarWindowShort(
  groupId: string,
  barProviderKey: string,
  cleanLabel: string,
  win: ClassifiedWindow,
): string {
  if (groupId === "agy" && win.isGeneric) {
    if (barProviderKey === "google") return "Gemini";
    if (barProviderKey === "claude") {
      return /(?:gpt|openai)/i.test(cleanLabel) ? "Claude/GPT" : "Claude";
    }
  }
  return win.windowShort;
}

function pickPreferredGroupSource(sources: readonly string[]): string | undefined {
  let fallback: string | undefined;
  for (const s of sources) {
    if (!s) continue;
    if (!AGGREGATOR_QUOTA_SOURCES.has(s.toLowerCase())) return s;
    if (!fallback) fallback = s;
  }
  return fallback;
}

/**
 * Groups host-wide OAuth quota bars by canonical provider/source for status-bar chips
 * and overview popovers (`AGY`, `Codex`, `Claude`, `Gemini`, etc.), attaching per-bar
 * burn-rate pace and threshold alert severities.
 */
export function groupHostQuotasForStatusBar(
  bars: readonly AgentQuotaBar[] | undefined,
  opts?: QuotaAlertOptions,
): HostQuotaProviderGroup[] {
  if (!bars || bars.length === 0) return [];
  const thresholds = resolveQuotaAlertThresholds(opts);
  const includeSecondary = opts?.includeSecondaryBuckets === true;
  const effectiveNow =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  interface GroupBucket {
    descriptor: StatusBarGroupDescriptor;
    firstSeen: number;
    sources: string[];
    entries: Array<{ bar: AgentQuotaBar; index: number; win: ClassifiedWindow }>;
  }

  const buckets = new Map<string, GroupBucket>();

  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index];
    if (!isValidQuotaBar(bar)) continue;

    const descriptor = resolveStatusBarGroupDescriptor(bar);
    let bucket = buckets.get(descriptor.id);
    if (!bucket) {
      bucket = {
        descriptor,
        firstSeen: index,
        sources: [],
        entries: [],
      };
      buckets.set(descriptor.id, bucket);
    }
    const source =
      typeof bar.source === "string" && bar.source.trim() ? bar.source.trim() : undefined;
    if (source) bucket.sources.push(source);
    bucket.entries.push({ bar, index, win: classifyQuotaWindow(bar.label) });
  }

  const groups: Array<{ group: HostQuotaProviderGroup; priority: number; firstSeen: number }> = [];

  for (const bucket of buckets.values()) {
    const ranked = [...bucket.entries].sort(
      (a, b) => a.win.priority - b.win.priority || a.index - b.index,
    );

    const dedupedBars: HostQuotaGroupBar[] = [];
    const seenIndexByKey = new Map<string, number>();
    const legacySecondaryBars = new WeakSet<HostQuotaGroupBar>();

    for (const entry of ranked) {
      const barProviderKey =
        normalizeQuotaProviderKey(entry.bar.provider) || entry.bar.provider.trim().toLowerCase();
      const account = sanitizeAccountLabel(entry.bar.account);
      const dedupKey = `${barProviderKey}|${account ?? ""}|${buildStatusBarWindowDedupKey(entry.bar.label, entry.win)}`;

      const usedPct = roundTenths(clampPct(entry.bar.usedPct));
      const remainPct = roundTenths(clampPct(PCT_MAX - usedPct));
      const resetAt =
        typeof entry.bar.resetAt === "number" &&
        Number.isFinite(entry.bar.resetAt) &&
        entry.bar.resetAt > 0
          ? entry.bar.resetAt
          : undefined;
      const resetText = formatQuotaResetCountdown(resetAt, effectiveNow);
      const note =
        typeof entry.bar.note === "string" && entry.bar.note.trim()
          ? entry.bar.note.trim()
          : undefined;
      const windowMinutes = inferQuotaWindowMinutes(entry.bar);
      const hostId = normalizeHostField(entry.bar.hostId);
      const hostName = normalizeHostField(entry.bar.hostName);
      const hostNames = hostName ? [hostName] : undefined;
      const stalePostResetExhausted = isStalePostResetExhaustedBar(remainPct, resetAt, effectiveNow);
      const pace = computeQuotaPace(usedPct, resetAt, windowMinutes, effectiveNow);
      const alertSeverity = stalePostResetExhausted
        ? null
        : classifyQuotaAlertSeverity(remainPct, thresholds);
      const cleanLabel = (entry.bar.label ?? "").trim() || entry.win.tooltipLabel;
      const windowShort = resolveGroupBarWindowShort(
        bucket.descriptor.id,
        barProviderKey,
        cleanLabel,
        entry.win,
      );

      const barStale = Boolean((entry.bar as { stale?: boolean }).stale) || stalePostResetExhausted;
      const focusTier =
        entry.bar.focusTier === "primary" || entry.bar.focusTier === "secondary"
          ? entry.bar.focusTier
          : undefined;
      const isLegacySecondary = !focusTier && isLegacySecondaryAntigravityBar(entry.bar);
      const originProvider =
        typeof entry.bar.originProvider === "string" && entry.bar.originProvider.trim()
          ? entry.bar.originProvider.trim()
          : undefined;
      const groupBar: HostQuotaGroupBar = {
        label: cleanLabel,
        windowShort,
        remainPct,
        usedPct,
        remainText: formatPctClean(remainPct),
        ...(resetAt !== undefined ? { resetAt } : {}),
        resetText,
        ...(account ? { account } : {}),
        ...(note ? { note } : {}),
        ...(windowMinutes !== undefined ? { windowMinutes } : {}),
        ...(hostId ? { hostId } : {}),
        ...(hostName ? { hostName } : {}),
        ...(hostNames ? { hostNames } : {}),
        ...(barStale ? { stale: true } : {}),
        ...(focusTier ? { focusTier } : {}),
        ...(originProvider ? { originProvider } : {}),
        pace,
        alertSeverity,
      };

      const existingPos = seenIndexByKey.get(dedupKey);
      if (existingPos !== undefined) {
        const existing = dedupedBars[existingPos]!;
        const mergedHostNames = mergeUniqueStrings(existing.hostNames, groupBar.hostNames);
        const shouldUpgrade =
          (existing.resetAt === undefined && groupBar.resetAt !== undefined) ||
          (existing.windowMinutes === undefined && groupBar.windowMinutes !== undefined);
        const nextBar = shouldUpgrade ? groupBar : existing;
        const mergedStale = Boolean(existing.stale && groupBar.stale);
        const mergedBar: HostQuotaGroupBar = {
          ...nextBar,
          ...(mergedHostNames.length > 0 ? { hostNames: mergedHostNames } : {}),
          ...(mergedStale ? { stale: true } : {}),
        };
        if (isLegacySecondary || legacySecondaryBars.has(existing)) {
          legacySecondaryBars.add(mergedBar);
        }
        dedupedBars[existingPos] = mergedBar;
        continue;
      }

      if (isLegacySecondary) {
        legacySecondaryBars.add(groupBar);
      }
      seenIndexByKey.set(dedupKey, dedupedBars.length);
      dedupedBars.push(groupBar);
    }

    if (dedupedBars.length === 0) continue;

    // Preserve legacy-test compatibility for untagged direct `groupHostQuotasForStatusBar` calls
    // (where pre-Track-7 tests expect Claude/GPT + Gemini bars to remain merged when no focusTier
    // is supplied). Production multi-host UIs use `aggregateMultiHostQuotas` & `evaluateQuotaAlerts`,
    // which unconditionally fold legacy secondary Antigravity bars.
    const hasExplicitFocusTier = dedupedBars.some(
      (b) => b.focusTier === "primary" || b.focusTier === "secondary",
    );
    const primaryBars = hasExplicitFocusTier ? dedupedBars.filter(isPrimaryQuotaBar) : dedupedBars;
    const secondaryBars = hasExplicitFocusTier
      ? dedupedBars.filter((b) => !isPrimaryQuotaBar(b))
      : [];
    const visibleBars = includeSecondary ? dedupedBars : primaryBars;
    if (visibleBars.length === 0) continue;

    let minRemainPct = PCT_MAX;
    let maxUsedPct = PCT_MIN;
    let groupAlertSeverity: QuotaAlertSeverity | null = null;
    let lowestRemainBar: HostQuotaGroupBar | undefined = visibleBars[0];
    let firstResetText = "";
    let firstAccount: string | undefined;
    let firstHostId: string | undefined;
    let firstHostName: string | undefined;
    let groupHostNames: string[] = [];

    for (const item of visibleBars) {
      if (item.remainPct < minRemainPct) {
        minRemainPct = item.remainPct;
        lowestRemainBar = item;
      }
      if (item.usedPct > maxUsedPct) {
        maxUsedPct = item.usedPct;
      }
      // Even on untagged legacy calls, never let an exhausted secondary Antigravity bucket
      // (e.g. `7d · Claude/GPT`) elevate groupAlertSeverity unless secondary buckets are opted in.
      if (includeSecondary || !legacySecondaryBars.has(item)) {
        groupAlertSeverity = worstAlertSeverity(groupAlertSeverity, item.alertSeverity);
      }
      if (!firstResetText && item.resetText) firstResetText = item.resetText;
    }

    for (const item of dedupedBars) {
      if (!firstResetText && item.resetText) firstResetText = item.resetText;
      if (!firstAccount && item.account) firstAccount = item.account;
      if (!firstHostId && item.hostId) firstHostId = item.hostId;
      if (!firstHostName && item.hostName) firstHostName = item.hostName;
      if (item.hostNames && item.hostNames.length > 0) {
        groupHostNames = mergeUniqueStrings(groupHostNames, item.hostNames);
      }
    }

    const primaryResetText = lowestRemainBar?.resetText || firstResetText;
    const preferredSource = pickPreferredGroupSource(bucket.sources);
    const priority = Object.hasOwn(STATUS_BAR_GROUP_PRIORITY, bucket.descriptor.id)
      ? STATUS_BAR_GROUP_PRIORITY[bucket.descriptor.id]!
      : STATUS_BAR_GROUP_FALLBACK_PRIORITY;

    groups.push({
      priority,
      firstSeen: bucket.firstSeen,
      group: {
        id: bucket.descriptor.id,
        providerKey: bucket.descriptor.providerKey,
        brandProvider: bucket.descriptor.brandProvider,
        shortLabel: bucket.descriptor.shortLabel,
        title: bucket.descriptor.title,
        ...(preferredSource ? { source: preferredSource } : {}),
        ...(firstAccount ? { account: firstAccount } : {}),
        ...(firstHostId ? { hostId: firstHostId } : {}),
        ...(firstHostName ? { hostName: firstHostName } : {}),
        ...(groupHostNames.length > 0 ? { hostNames: groupHostNames } : {}),
        ...(visibleBars.some((b) => b.stale) ? { stale: true } : {}),
        minRemainPct,
        maxUsedPct,
        tone: toneForMinRemain(minRemainPct),
        alertSeverity: groupAlertSeverity,
        primaryResetText,
        bars: visibleBars,
        ...(!includeSecondary && secondaryBars.length > 0 ? { secondaryBars } : {}),
      },
    });
  }

  return groups
    .sort((a, b) => a.priority - b.priority || a.firstSeen - b.firstSeen)
    .map((entry) => entry.group);
}

// ---------------------------------------------------------------------------
// Multi-host subscription & quota aggregation
// ---------------------------------------------------------------------------

function normalizeSubscriptionAccountStatus(raw: unknown): HostSubscriptionAccountStatus {
  if (
    raw === "ok" ||
    raw === "no_quota_api" ||
    raw === "needs_cli_upgrade" ||
    raw === "expired" ||
    raw === "error"
  ) {
    return raw;
  }
  return "error";
}

function normalizeMultiHostWindowKey(bar: AgentQuotaBar, win: ClassifiedWindow): string {
  const clean = typeof bar.label === "string" ? bar.label.trim() : "";
  const dotIdx = clean.indexOf("·");
  const qualifier = dotIdx >= 0 ? clean.slice(dotIdx + 1).trim().toLowerCase() : "";

  let base = win.dedupKey;
  if (win.isGeneric || win.dedupKey.startsWith("custom:")) {
    const inferred = inferQuotaWindowMinutes(bar);
    if (inferred !== undefined) {
      if (inferred === WINDOW_MINUTES_5H) {
        base = "5h";
      } else if (inferred === WINDOW_MINUTES_WEEK) {
        base = "week";
      } else if (inferred === WINDOW_MINUTES_DAY) {
        base = "day";
      } else if (inferred === WINDOW_MINUTES_MONTH) {
        base = "month";
      } else if (inferred % WINDOW_MINUTES_DAY === 0) {
        base = `days:${inferred / WINDOW_MINUTES_DAY}`;
      } else if (inferred % MINUTES_PER_HOUR === 0) {
        base = `hours:${inferred / MINUTES_PER_HOUR}`;
      } else {
        base = `mins:${Math.round(inferred)}`;
      }
    }
  }

  return qualifier ? `${base}|${qualifier}` : base;
}

interface NormalizedHostQuotaInput {
  hostId: string;
  hostName: string;
  updatedAt: number;
  quotas: AgentQuotaBar[];
  accounts: HostSubscriptionAccount[];
  sources: string[];
}

interface MergedMultiHostBarRecord {
  bar: AgentQuotaBar;
  descriptor: StatusBarGroupDescriptor;
  barProviderKey: string;
  win: ClassifiedWindow;
  updatedAt: number;
  remainPct: number;
  hostId: string;
  hostName: string;
  hostIds: string[];
  hostNames: string[];
  sources: string[];
  firstSeen: number;
}

function shouldReplaceMergedBar(cur: MergedMultiHostBarRecord, cand: MergedMultiHostBarRecord): boolean {
  const curStale = Boolean((cur.bar as { stale?: boolean }).stale);
  const candStale = Boolean((cand.bar as { stale?: boolean }).stale);
  if (curStale !== candStale) return curStale;
  if (cand.updatedAt !== cur.updatedAt) return cand.updatedAt > cur.updatedAt;
  if (cand.remainPct !== cur.remainPct) return cand.remainPct < cur.remainPct;
  if (cand.hostId !== cur.hostId) return cand.hostId.localeCompare(cur.hostId) < 0;
  const curIsAgg = AGGREGATOR_QUOTA_SOURCES.has(normalizeSourceKey(cur.bar.source));
  const candIsAgg = AGGREGATOR_QUOTA_SOURCES.has(normalizeSourceKey(cand.bar.source));
  if (curIsAgg !== candIsAgg) return !candIsAgg;
  if (cur.bar.resetAt === undefined && cand.bar.resetAt !== undefined) return true;
  if (cur.bar.windowMinutes === undefined && cand.bar.windowMinutes !== undefined) return true;
  return false;
}

interface MergedAccountRecord {
  account: AggregatedSubscriptionAccount;
  groupId: string;
  updatedAt: number;
  firstSeen: number;
}

function shouldReplaceMergedAccount(cur: MergedAccountRecord, cand: MergedAccountRecord): boolean {
  const curRank = SUBSCRIPTION_ACCOUNT_STATUS_RANK[cur.account.status];
  const candRank = SUBSCRIPTION_ACCOUNT_STATUS_RANK[cand.account.status];
  if (candRank !== curRank) return candRank < curRank;
  const curStale = Boolean((cur.account as { stale?: boolean }).stale);
  const candStale = Boolean((cand.account as { stale?: boolean }).stale);
  if (curStale !== candStale) return curStale;
  if (cand.updatedAt !== cur.updatedAt) return cand.updatedAt > cur.updatedAt;
  const curHostId = cur.account.hostId ?? "";
  const candHostId = cand.account.hostId ?? "";
  return candHostId !== curHostId ? candHostId.localeCompare(curHostId) < 0 : false;
}

/**
 * Pure deterministic multi-host quota & subscription account aggregator:
 * - Injects host provenance (`hostId`, `hostName`) and strictly sanitizes accounts, notes, and text fields.
 * - Deduplicates shared `(provider, account, window)` bars across hosts while preserving every distinct
 *   account or unmerged device subscription with explicit `hostNames` attribution.
 * - Deduplicates cross-host subscription account ledgers with status ranking
 *   (`ok` > `expired` > `needs_cli_upgrade` > `no_quota_api` > `error`).
 * - Produces zero-emoji status-bar groups and threshold alerts without magic time windows.
 */
export function aggregateMultiHostQuotas(
  inputs: readonly MultiHostQuotaInput[] | undefined,
  opts?: QuotaAlertOptions,
): AggregatedMultiHostQuotas {
  if (!inputs || inputs.length === 0) {
    return {
      hosts: [],
      bars: [],
      groups: [],
      accounts: [],
      alerts: [],
      updatedAt: 0,
      sources: [],
    };
  }

  const thresholds = resolveQuotaAlertThresholds(opts);
  const includeSecondary = opts?.includeSecondaryBuckets === true;
  const effectiveNow =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  // 1. Normalize and coalesce inputs per unique hostId.
  const hostMap = new Map<string, NormalizedHostQuotaInput>();
  const globalSources: string[] = [];
  let globalUpdatedAt = 0;

  for (const rawInput of inputs) {
    if (!rawInput || typeof rawInput !== "object") continue;
    const hostId = normalizeHostField(rawInput.hostId);
    if (!hostId) continue;
    const hostName = normalizeHostField(rawInput.hostName) ?? hostId;
    const inputUpdatedAt =
      typeof rawInput.updatedAt === "number" &&
      Number.isFinite(rawInput.updatedAt) &&
      rawInput.updatedAt > 0
        ? rawInput.updatedAt
        : 0;
    if (inputUpdatedAt > globalUpdatedAt) {
      globalUpdatedAt = inputUpdatedAt;
    }

    let hostEntry = hostMap.get(hostId);
    if (!hostEntry) {
      hostEntry = {
        hostId,
        hostName,
        updatedAt: inputUpdatedAt,
        quotas: [],
        accounts: [],
        sources: [],
      };
      hostMap.set(hostId, hostEntry);
    } else {
      if (hostEntry.hostName === hostEntry.hostId && hostName !== hostId) {
        hostEntry.hostName = hostName;
      }
      if (inputUpdatedAt > hostEntry.updatedAt) {
        hostEntry.updatedAt = inputUpdatedAt;
      }
    }

    if (Array.isArray(rawInput.sources)) {
      for (const s of rawInput.sources) {
        const clean = normalizeHostField(s);
        if (clean) {
          hostEntry.sources.push(clean);
          globalSources.push(clean);
        }
      }
    }

    if (Array.isArray(rawInput.quotas)) {
      for (const rawBar of rawInput.quotas) {
        if (!isValidQuotaBar(rawBar)) continue;
        const usedPct = roundTenths(clampPct(rawBar.usedPct));
        const rawAccountStr = typeof rawBar.account === "string" ? rawBar.account.trim() : "";
        const account = sanitizeAccountLabel(rawBar.account);
        const note = sanitizeQuotaText(rawBar.note);
        const source = normalizeHostField(rawBar.source) ?? normalizeHostField((rawBar as { sourceId?: string }).sourceId);
        const provNorm = normalizeQuotaProviderKey(rawBar.provider) || rawBar.provider.trim().toLowerCase();
        const explicitWsKey = normalizeHostField(rawBar.workspaceKey);
        const explicitAccKey = normalizeHostField(rawBar.accountKey);
        const derivedAccKey =
          !explicitAccKey && account && rawAccountStr && !MASKED_ACCOUNT_RE.test(rawAccountStr)
            ? deriveQuotaIdentityKey(provNorm, rawAccountStr, explicitWsKey)
            : undefined;
        const accountKey = explicitAccKey ?? derivedAccKey;
        const resetAt = typeof rawBar.resetAt === "number" && Number.isFinite(rawBar.resetAt) && rawBar.resetAt > 0 ? rawBar.resetAt : undefined;
        const windowMinutes = typeof rawBar.windowMinutes === "number" && Number.isFinite(rawBar.windowMinutes) && rawBar.windowMinutes > 0 ? rawBar.windowMinutes : undefined;
        const sampledAt = typeof rawBar.sampledAt === "number" && Number.isFinite(rawBar.sampledAt) && rawBar.sampledAt > 0 ? rawBar.sampledAt : undefined;
        const lastSuccessAt = typeof rawBar.lastSuccessAt === "number" && Number.isFinite(rawBar.lastSuccessAt) && rawBar.lastSuccessAt > 0 ? rawBar.lastSuccessAt : undefined;
        if (source) { hostEntry.sources.push(source); globalSources.push(source); }
        const rawBarStale = Boolean((rawBar as { stale?: boolean }).stale);
        const rawFocusTier = rawBar.focusTier === "primary" || rawBar.focusTier === "secondary" ? rawBar.focusTier : undefined;
        const rawOriginProvider = normalizeHostField(rawBar.originProvider);
        const legacySecondaryAgy = !rawFocusTier && isLegacySecondaryAntigravityBar({ ...rawBar, source });
        const effectiveFocusTier = rawFocusTier ?? (legacySecondaryAgy ? "secondary" : undefined);
        const effectiveOriginProvider = rawOriginProvider ?? (legacySecondaryAgy ? "antigravity" : undefined);
        hostEntry.quotas.push({
          provider: rawBar.provider.trim(), label: typeof rawBar.label === "string" ? rawBar.label.trim() : "", usedPct,
          ...(account ? { account } : {}), ...(accountKey ? { accountKey } : {}), ...(explicitWsKey ? { workspaceKey: explicitWsKey } : {}),
          ...(sampledAt !== undefined ? { sampledAt } : {}), ...(lastSuccessAt !== undefined ? { lastSuccessAt } : {}),
          ...(resetAt !== undefined ? { resetAt } : {}), ...(note ? { note } : {}), ...(windowMinutes !== undefined ? { windowMinutes } : {}),
          ...(source ? { source } : {}), ...(effectiveFocusTier ? { focusTier: effectiveFocusTier } : {}),
          ...(effectiveOriginProvider ? { originProvider: effectiveOriginProvider } : {}), ...(rawBarStale ? { stale: true } : {}),
          hostId: hostEntry.hostId, hostName: hostEntry.hostName,
        } as AgentQuotaBar);
      }
    }

    if (Array.isArray(rawInput.accounts)) {
      for (const rawAcc of rawInput.accounts) {
        if (!rawAcc || typeof rawAcc !== "object") continue;
        const providerRaw = normalizeHostField(rawAcc.provider);
        const sourceRaw = normalizeHostField(rawAcc.source);
        if (!providerRaw && !sourceRaw) continue;
        const provider = providerRaw ?? sourceRaw!;
        const source = sourceRaw ?? providerRaw!;
        const rawAccountStr = typeof rawAcc.account === "string" ? rawAcc.account.trim() : "";
        const account = sanitizeAccountLabel(rawAcc.account);
        const plan = sanitizeQuotaText(rawAcc.plan);
        const statusNote = sanitizeQuotaText(rawAcc.statusNote);
        const balanceText = sanitizeQuotaText(rawAcc.balanceText);
        const status = normalizeSubscriptionAccountStatus(rawAcc.status);
        const quotaCount = typeof rawAcc.quotaCount === "number" && Number.isFinite(rawAcc.quotaCount) && rawAcc.quotaCount >= 0 ? Math.floor(rawAcc.quotaCount) : 0;
        const sanitizedId = sanitizeQuotaText(rawAcc.id) ?? `${normalizeQuotaProviderKey(provider) || provider.toLowerCase()}:${normalizeSourceKey(source)}:${account ?? hostEntry.hostId}`;
        hostEntry.sources.push(source); globalSources.push(source);
        const rawAccStale = Boolean((rawAcc as { stale?: boolean }).stale);
        const explicitWsKey = normalizeHostField(rawAcc.workspaceKey);
        const explicitAccKey = normalizeHostField(rawAcc.accountKey);
        const provNorm = normalizeQuotaProviderKey(provider) || provider.toLowerCase();
        const derivedAccKey =
          !explicitAccKey && account && rawAccountStr && !MASKED_ACCOUNT_RE.test(rawAccountStr)
            ? deriveQuotaIdentityKey(provNorm, rawAccountStr, explicitWsKey)
            : undefined;
        const rawAccountKey = explicitAccKey ?? derivedAccKey;
        const rawLastSeenAt = typeof rawAcc.lastSeenAt === "number" && Number.isFinite(rawAcc.lastSeenAt) && rawAcc.lastSeenAt > 0 ? rawAcc.lastSeenAt : undefined;
        const rawSampledAt = typeof rawAcc.sampledAt === "number" && Number.isFinite(rawAcc.sampledAt) && rawAcc.sampledAt > 0 ? rawAcc.sampledAt : undefined;
        const rawLastSuccessAt = typeof rawAcc.lastSuccessAt === "number" && Number.isFinite(rawAcc.lastSuccessAt) && rawAcc.lastSuccessAt > 0 ? rawAcc.lastSuccessAt : undefined;
        hostEntry.accounts.push({
          id: sanitizedId, provider, source,
          ...(account ? { account } : {}), ...(rawAccountKey ? { accountKey: rawAccountKey } : {}), ...(explicitWsKey ? { workspaceKey: explicitWsKey } : {}),
          ...(rawAcc.isActive !== undefined ? { isActive: Boolean(rawAcc.isActive) } : {}),
          ...(rawAcc.switchable !== undefined ? { switchable: Boolean(rawAcc.switchable) } : {}),
          ...(rawLastSeenAt !== undefined ? { lastSeenAt: rawLastSeenAt } : {}),
          ...(rawSampledAt !== undefined ? { sampledAt: rawSampledAt } : {}),
          ...(rawLastSuccessAt !== undefined ? { lastSuccessAt: rawLastSuccessAt } : {}),
          ...(plan ? { plan } : {}), status, ...(statusNote ? { statusNote } : {}), ...(balanceText ? { balanceText } : {}),
          ...(rawAccStale ? { stale: true } : {}), quotaCount, hostId: hostEntry.hostId, hostName: hostEntry.hostName,
        } as HostSubscriptionAccount);
      }
    }
  }

  const normalizedHosts = [...hostMap.values()];
  if (normalizedHosts.length === 0) {
    return {
      hosts: [],
      bars: [],
      groups: [],
      accounts: [],
      alerts: [],
      updatedAt: 0,
      sources: [],
    };
  }

  const hostsSummary = normalizedHosts.map((h) => ({
    hostId: h.hostId,
    hostName: h.hostName,
    updatedAt: h.updatedAt,
    quotaCount: h.quotas.length,
    accountCount: h.accounts.length,
  }));

  // 2. Cross-host bar deduplication & attribution: merge ONLY on real stable identity
  // (explicit/derived `accountKey` + `workspaceKey`), falling back conservatively to per-host separation.
  const mergedBarMap = new Map<string, MergedMultiHostBarRecord>();
  let barSeq = 0;

  for (const host of normalizedHosts) {
    // Inherit unique same-host ledger accountKey/workspaceKey onto matching bars that omitted it
    // (including multi-provider aggregator groups such as Antigravity where secondary Claude/GPT bars
    // share the same `(groupId, source, account)` ledger identity as the primary Gemini account).
    const hostLedgerIdentity = new Map<string, { accountKey?: string; workspaceKey?: string } | null>();
    const hostGroupLedgerIdentity = new Map<string, { accountKey?: string; workspaceKey?: string } | null>();
    const recordLedgerHint = (
      map: Map<string, { accountKey?: string; workspaceKey?: string } | null>,
      key: string,
      hint: { accountKey?: string; workspaceKey?: string },
    ) => {
      const prev = map.get(key);
      if (prev === undefined) map.set(key, hint);
      else if (prev && (prev.accountKey !== hint.accountKey || prev.workspaceKey !== hint.workspaceKey)) map.set(key, null);
    };
    for (const acc of host.accounts) {
      if (!acc.accountKey && !acc.workspaceKey) continue;
      const pKey = normalizeQuotaProviderKey(acc.provider) || acc.provider.trim().toLowerCase();
      const sKey = normalizeSourceKey(acc.source) || pKey;
      const acctLow = (acc.account ?? "").toLowerCase();
      const hint = { accountKey: acc.accountKey, workspaceKey: acc.workspaceKey };
      recordLedgerHint(hostLedgerIdentity, `${pKey}|${sKey}|${acctLow}`, hint);
      const accDesc = resolveStatusBarGroupDescriptor({ provider: acc.provider, source: acc.source, label: "", usedPct: 0 });
      recordLedgerHint(hostGroupLedgerIdentity, `${accDesc.id}|${sKey}|${acctLow}`, hint);
    }

    for (const rawHostBar of host.quotas) {
      const firstSeen = barSeq++;
      const descriptor = resolveStatusBarGroupDescriptor(rawHostBar);
      const barProviderKey = normalizeQuotaProviderKey(rawHostBar.provider) || rawHostBar.provider.trim().toLowerCase();
      const barSourceKey = normalizeSourceKey(rawHostBar.source) || barProviderKey;
      const acctLow = (rawHostBar.account ?? "").toLowerCase();
      const ledgerHint =
        hostLedgerIdentity.get(`${barProviderKey}|${barSourceKey}|${acctLow}`) ??
        hostGroupLedgerIdentity.get(`${descriptor.id}|${barSourceKey}|${acctLow}`);
      const resolvedAccountKey = rawHostBar.accountKey ?? ledgerHint?.accountKey;
      const resolvedWorkspaceKey = rawHostBar.workspaceKey ?? ledgerHint?.workspaceKey;
      const bar: AgentQuotaBar =
        resolvedAccountKey !== rawHostBar.accountKey || resolvedWorkspaceKey !== rawHostBar.workspaceKey
          ? { ...rawHostBar, ...(resolvedAccountKey ? { accountKey: resolvedAccountKey } : {}), ...(resolvedWorkspaceKey ? { workspaceKey: resolvedWorkspaceKey } : {}) }
          : rawHostBar;

      const win = classifyQuotaWindow(bar.label);
      const winKey = normalizeMultiHostWindowKey(bar, win);
      const remainPct = roundTenths(clampPct(PCT_MAX - bar.usedPct));
      const identityToken = resolvedAccountKey
        ? `id:${resolvedAccountKey}${resolvedWorkspaceKey ? `|ws:${resolvedWorkspaceKey}` : ""}`
        : bar.account
          ? `acct:${bar.account.toLowerCase()}`
          : `host:${host.hostId}`;
      const dedupKey = `${descriptor.id}|${barProviderKey}|${identityToken}|${winKey}`;
      const barUpdatedAt = bar.lastSuccessAt ?? bar.sampledAt ?? host.updatedAt;

      const candidate: MergedMultiHostBarRecord = {
        bar, descriptor, barProviderKey, win, updatedAt: barUpdatedAt, remainPct,
        hostId: host.hostId, hostName: host.hostName, hostIds: [host.hostId], hostNames: [host.hostName],
        sources: bar.source ? [bar.source] : [], firstSeen,
      };

      const existing = mergedBarMap.get(dedupKey);
      if (!existing) { mergedBarMap.set(dedupKey, candidate); continue; }
      const replace = shouldReplaceMergedBar(existing, candidate);
      const winner = replace ? candidate : existing;
      const loser = replace ? existing : candidate;
      const nextBar: AgentQuotaBar =
        winner.bar.windowMinutes === undefined && loser.bar.windowMinutes !== undefined
          ? { ...winner.bar, windowMinutes: loser.bar.windowMinutes }
          : winner.bar;
      mergedBarMap.set(dedupKey, {
        ...winner, bar: nextBar,
        hostIds: mergeUniqueStrings(existing.hostIds, candidate.hostIds),
        hostNames: mergeUniqueStrings(existing.hostNames, candidate.hostNames),
        sources: mergeUniqueStrings(existing.sources, candidate.sources),
        firstSeen: existing.firstSeen,
      });
    }
  }

  const mergedRecords = [...mergedBarMap.values()];
  const mergedBars: AgentQuotaBar[] = mergedRecords.map((rec) => rec.bar);

  // 3. Build status-bar groups preserving distinct accounts / unmerged hosts with unique IDs.
  const recordsByBaseId = new Map<string, MergedMultiHostBarRecord[]>();
  for (const rec of mergedRecords) {
    const list = recordsByBaseId.get(rec.descriptor.id);
    if (list) list.push(rec);
    else recordsByBaseId.set(rec.descriptor.id, [rec]);
  }

  const builtGroups: Array<{
    group: HostQuotaProviderGroup;
    priority: number;
    firstSeen: number;
  }> = [];

  for (const [baseId, records] of recordsByBaseId.entries()) {
    const accountsBySingleHost = new Map<string, Set<string>>();
    const windowsByHostAccount = new Map<string, Set<string>>();
    for (const rec of records) {
      if (rec.hostIds.length === 1) {
        const idTag = rec.bar.accountKey
          ? `id:${rec.bar.accountKey}${rec.bar.workspaceKey ? `|ws:${rec.bar.workspaceKey}` : ""}`
          : rec.bar.account
            ? `acct:${rec.bar.account.toLowerCase()}`
            : undefined;
        if (idTag) {
          const hid = rec.hostIds[0]!;
          let set = accountsBySingleHost.get(hid);
          if (!set) { set = new Set(); accountsBySingleHost.set(hid, set); }
          set.add(idTag);
          const winKey = normalizeMultiHostWindowKey(rec.bar, rec.win);
          const wk = `${hid}\0${idTag}`;
          let wset = windowsByHostAccount.get(wk);
          if (!wset) { wset = new Set(); windowsByHostAccount.set(wk, wset); }
          wset.add(winKey);
        }
      }
    }

    interface MultiHostSubBucket {
      subKey: string;
      descriptor: StatusBarGroupDescriptor;
      firstSeen: number;
      sources: string[];
      records: MergedMultiHostBarRecord[];
    }

    const subBuckets = new Map<string, MultiHostSubBucket>();
    for (const rec of records) {
      let subKey: string;
      if (rec.bar.accountKey) {
        subKey = `id:${rec.bar.accountKey}${rec.bar.workspaceKey ? `|ws:${rec.bar.workspaceKey}` : ""}`;
      } else if (rec.bar.account) {
        subKey = `acct:${rec.bar.account.toLowerCase()}`;
      } else if (rec.hostIds.length === 1) {
        const hid = rec.hostIds[0]!;
        const singleAccounts = accountsBySingleHost.get(hid);
        const onlyId = singleAccounts && singleAccounts.size === 1 ? [...singleAccounts][0]! : undefined;
        const winKey = normalizeMultiHostWindowKey(rec.bar, rec.win);
        const conflictsWithKeyed = Boolean(onlyId && windowsByHostAccount.get(`${hid}\0${onlyId}`)?.has(winKey));
        subKey = onlyId && !conflictsWithKeyed ? onlyId : `hosts:${hid}`;
      } else {
        subKey = `hosts:${rec.hostIds.join(",")}`;
      }

      let sub = subBuckets.get(subKey);
      if (!sub) { sub = { subKey, descriptor: rec.descriptor, firstSeen: rec.firstSeen, sources: [], records: [] }; subBuckets.set(subKey, sub); }
      if (rec.sources.length > 0) sub.sources = mergeUniqueStrings(sub.sources, rec.sources);
      sub.records.push(rec);
    }

    const orderedSubBuckets = [...subBuckets.values()].sort((a, b) => a.firstSeen - b.firstSeen);
    const usedGroupIds = new Set<string>();
    const priority = Object.hasOwn(STATUS_BAR_GROUP_PRIORITY, baseId) ? STATUS_BAR_GROUP_PRIORITY[baseId]! : STATUS_BAR_GROUP_FALLBACK_PRIORITY;

    for (let subIdx = 0; subIdx < orderedSubBuckets.length; subIdx += 1) {
      const sub = orderedSubBuckets[subIdx]!;
      const ranked = [...sub.records].sort((a, b) => a.win.priority - b.win.priority || a.firstSeen - b.firstSeen);
      const allGroupBars: HostQuotaGroupBar[] = [];
      let firstAccount: string | undefined, firstAccountKey: string | undefined, firstWorkspaceKey: string | undefined;
      let firstHostId: string | undefined, firstHostName: string | undefined, groupLastSuccessAt = 0;
      let groupHostIds: string[] = [], groupHostNames: string[] = [];

      for (const rec of ranked) {
        const usedPct = rec.bar.usedPct, remainPct = rec.remainPct, resetAt = rec.bar.resetAt;
        const resetText = formatQuotaResetCountdown(resetAt, effectiveNow);
        const resetElapsed = typeof resetAt === "number" && resetAt > 0 && effectiveNow >= resetAt + RESET_ELAPSED_DISPLAY_GRACE_MS;
        const windowMinutes = inferQuotaWindowMinutes(rec.bar);
        const stalePostResetExhausted = isStalePostResetExhaustedBar(remainPct, resetAt, effectiveNow);
        const pace = computeQuotaPace(usedPct, resetAt, windowMinutes, effectiveNow);
        const alertSeverity = stalePostResetExhausted ? null : classifyQuotaAlertSeverity(remainPct, thresholds);
        const cleanLabel = (rec.bar.label ?? "").trim() || rec.win.tooltipLabel;
        const windowShort = resolveGroupBarWindowShort(baseId, rec.barProviderKey, cleanLabel, rec.win);
        const recBarStale = Boolean((rec.bar as { stale?: boolean }).stale) || stalePostResetExhausted;
        const rawFocusTier = rec.bar.focusTier === "primary" || rec.bar.focusTier === "secondary" ? rec.bar.focusTier : undefined;
        const rawOriginProvider = normalizeHostField(rec.bar.originProvider);
        const legacySecondaryAgy = !rawFocusTier && isLegacySecondaryAntigravityBar(rec.bar);
        const focusTier = rawFocusTier ?? (legacySecondaryAgy ? "secondary" : undefined);
        const originProvider = rawOriginProvider ?? (legacySecondaryAgy ? "antigravity" : undefined);
        const barLastSuccess = rec.bar.lastSuccessAt ?? (!recBarStale ? (rec.bar.sampledAt ?? rec.updatedAt) : undefined);
        if (typeof barLastSuccess === "number" && barLastSuccess > groupLastSuccessAt) groupLastSuccessAt = barLastSuccess;
        const groupBar: HostQuotaGroupBar = {
          label: cleanLabel, windowShort, remainPct, usedPct, remainText: formatPctClean(remainPct),
          ...(resetAt !== undefined ? { resetAt } : {}), resetText, ...(resetElapsed ? { resetElapsed: true } : {}),
          ...(rec.bar.account ? { account: rec.bar.account } : {}),
          ...(rec.bar.accountKey ? { accountKey: rec.bar.accountKey } : {}),
          ...(rec.bar.workspaceKey ? { workspaceKey: rec.bar.workspaceKey } : {}),
          ...(rec.bar.sampledAt !== undefined ? { sampledAt: rec.bar.sampledAt } : {}),
          ...(barLastSuccess !== undefined && barLastSuccess > 0 ? { lastSuccessAt: barLastSuccess } : {}),
          ...(rec.bar.note ? { note: rec.bar.note } : {}), ...(windowMinutes !== undefined ? { windowMinutes } : {}),
          hostId: rec.hostId, hostName: rec.hostName, hostIds: [...rec.hostIds], hostNames: [...rec.hostNames],
          ...(recBarStale ? { stale: true } : {}), ...(focusTier ? { focusTier } : {}), ...(originProvider ? { originProvider } : {}),
          pace, alertSeverity,
        };
        allGroupBars.push(groupBar);
        if (!firstAccount && groupBar.account) firstAccount = groupBar.account;
        if (!firstAccountKey && groupBar.accountKey) firstAccountKey = groupBar.accountKey;
        if (!firstWorkspaceKey && groupBar.workspaceKey) firstWorkspaceKey = groupBar.workspaceKey;
        if (!firstHostId && groupBar.hostId) firstHostId = groupBar.hostId;
        if (!firstHostName && groupBar.hostName) firstHostName = groupBar.hostName;
        groupHostIds = mergeUniqueStrings(groupHostIds, rec.hostIds);
        groupHostNames = mergeUniqueStrings(groupHostNames, rec.hostNames);
      }

      if (allGroupBars.length === 0) continue;
      const primaryGroupBars = allGroupBars.filter(isPrimaryQuotaBar);
      const secondaryGroupBars = allGroupBars.filter((b) => !isPrimaryQuotaBar(b));
      const groupBars = includeSecondary ? allGroupBars : primaryGroupBars;
      if (groupBars.length === 0) continue;

      // Annotate effective cap when a longer window (e.g. weekly) is exhausted while shorter window (e.g. 5h) still shows raw remaining %.
      let blockingLongBar: HostQuotaGroupBar | undefined;
      for (const gb of groupBars) {
        if (gb.remainPct > PCT_MIN || gb.stale || gb.resetElapsed) continue;
        const mins = gb.windowMinutes ?? 0;
        const dk = classifyQuotaWindow(gb.label).dedupKey;
        if (mins >= WINDOW_MINUTES_DAY || dk === "week" || dk === "month") {
          if (!blockingLongBar || (gb.resetAt ?? 0) > (blockingLongBar.resetAt ?? 0)) blockingLongBar = gb;
        }
      }
      if (blockingLongBar) {
        const blockMins = blockingLongBar.windowMinutes ?? WINDOW_MINUTES_WEEK;
        for (const gb of groupBars) {
          if (gb === blockingLongBar || gb.remainPct <= PCT_MIN) continue;
          if ((gb.windowMinutes ?? 0) < blockMins) {
            gb.effectiveRemainPct = 0;
            gb.constrainedByLabel = blockingLongBar.label;
            if (blockingLongBar.resetAt !== undefined) gb.constrainedUntilAt = blockingLongBar.resetAt;
          }
        }
      }

      let minRemainPct = PCT_MAX, maxUsedPct = PCT_MIN, groupAlertSeverity: QuotaAlertSeverity | null = null;
      let lowestRemainBar: HostQuotaGroupBar | undefined, firstResetText = "";
      for (const groupBar of groupBars) {
        if (!lowestRemainBar || groupBar.remainPct < minRemainPct) { minRemainPct = groupBar.remainPct; lowestRemainBar = groupBar; }
        if (groupBar.usedPct > maxUsedPct) maxUsedPct = groupBar.usedPct;
        groupAlertSeverity = worstAlertSeverity(groupAlertSeverity, groupBar.alertSeverity);
        if (!firstResetText && groupBar.resetText) firstResetText = groupBar.resetText;
      }
      if (!firstResetText) firstResetText = allGroupBars.find((b) => b.resetText)?.resetText ?? "";

      let groupId: string;
      if (!usedGroupIds.has(baseId)) groupId = baseId;
      else {
        const suffix = firstHostId || String(subIdx);
        const candidateId = `${baseId}:${suffix}`;
        groupId = usedGroupIds.has(candidateId) ? `${candidateId}:${subIdx}` : candidateId;
      }
      usedGroupIds.add(groupId);
      const primaryResetText = lowestRemainBar?.resetText || firstResetText;
      const preferredSource = pickPreferredGroupSource(sub.sources);

      builtGroups.push({
        priority, firstSeen: sub.firstSeen,
        group: {
          id: groupId, providerKey: sub.descriptor.providerKey, brandProvider: sub.descriptor.brandProvider,
          shortLabel: sub.descriptor.shortLabel, title: sub.descriptor.title,
          ...(preferredSource ? { source: preferredSource } : {}),
          ...(firstAccount ? { account: firstAccount } : {}),
          ...(firstAccountKey ? { accountKey: firstAccountKey } : {}),
          ...(firstWorkspaceKey ? { workspaceKey: firstWorkspaceKey } : {}),
          ...(groupLastSuccessAt > 0 ? { lastSuccessAt: groupLastSuccessAt } : {}),
          ...(blockingLongBar?.resetAt !== undefined ? { constrainedUntilAt: blockingLongBar.resetAt } : {}),
          ...(firstHostId ? { hostId: firstHostId } : {}),
          ...(firstHostName ? { hostName: firstHostName } : {}),
          ...(groupHostIds.length > 0 ? { hostIds: groupHostIds } : {}),
          ...(groupHostNames.length > 0 ? { hostNames: groupHostNames } : {}),
          ...(groupBars.some((b) => b.stale) ? { stale: true } : {}),
          minRemainPct, maxUsedPct, tone: toneForMinRemain(minRemainPct), alertSeverity: groupAlertSeverity,
          primaryResetText, bars: groupBars,
          ...(!includeSecondary && secondaryGroupBars.length > 0 ? { secondaryBars: secondaryGroupBars } : {}),
        },
      });
    }
  }

  const groups = builtGroups
    .sort((a, b) => a.priority - b.priority || a.firstSeen - b.firstSeen)
    .map((entry) => entry.group);

  // 4. Evaluate deterministic alerts on merged bars preserving full hostNames attribution.
  const alertMap = new Map<string, { item: QuotaAlertItem; index: number }>();
  for (let idx = 0; idx < mergedRecords.length; idx += 1) {
    const rec = mergedRecords[idx]!;
    if (!includeSecondary && !isPrimaryQuotaBar(rec.bar)) continue;
    if (isStalePostResetExhaustedBar(rec.remainPct, rec.bar.resetAt, effectiveNow)) continue;
    const severity = classifyQuotaAlertSeverity(rec.remainPct, thresholds);
    if (!severity) continue;

    const isAntigravityOrigin =
      normalizeSourceKey(rec.bar.originProvider) === "antigravity" ||
      isExplicitAntigravityBar(rec.bar) ||
      isLegacySecondaryAntigravityBar(rec.bar);
    const providerKey = isAntigravityOrigin ? "google" : rec.barProviderKey;
    const providerTitle = isAntigravityOrigin
      ? "Antigravity"
      : quotaProviderTitle(providerKey || rec.bar.provider);
    const source = rec.bar.source;
    const account = rec.bar.account;
    const windowLabel = resolveAlertWindowLabel(rec.bar.label, rec.win);
    const resetAt = rec.bar.resetAt;
    const resetText = formatQuotaResetCountdown(resetAt, effectiveNow);
    const windowMinutes = inferQuotaWindowMinutes(rec.bar);
    const pace = computeQuotaPace(rec.bar.usedPct, resetAt, windowMinutes, effectiveNow);
    const alertIdentity = rec.bar.accountKey
      ? `${rec.bar.accountKey}${rec.bar.workspaceKey ? `:${rec.bar.workspaceKey}` : ""}`
      : (account ?? "");
    const alertKey = `${providerKey}|${alertIdentity}|${windowLabel}|${resetAt ?? 0}|${severity}`;

    const item: QuotaAlertItem = {
      alertKey, providerKey, providerTitle,
      ...(source ? { source } : {}), ...(account ? { account } : {}),
      ...(rec.bar.accountKey ? { accountKey: rec.bar.accountKey } : {}),
      ...(rec.bar.workspaceKey ? { workspaceKey: rec.bar.workspaceKey } : {}),
      hostId: rec.hostId, hostName: rec.hostName, hostIds: [...rec.hostIds], hostNames: [...rec.hostNames],
      windowLabel, remainPct: rec.remainPct, usedPct: rec.bar.usedPct,
      ...(resetAt !== undefined ? { resetAt } : {}), resetText, severity, pace,
      headline: formatAlertHeadline(providerTitle, windowLabel, rec.remainPct, severity, resetText),
    };

    const existing = alertMap.get(alertKey);
    if (!existing) { alertMap.set(alertKey, { item, index: idx }); }
    else {
      const mergedHostIds = mergeUniqueStrings(existing.item.hostIds, item.hostIds);
      const mergedHostNames = mergeUniqueStrings(existing.item.hostNames, item.hostNames);
      const winner = item.remainPct < existing.item.remainPct ? item : existing.item;
      alertMap.set(alertKey, {
        item: { ...winner, ...(mergedHostIds.length > 0 ? { hostIds: mergedHostIds } : {}), ...(mergedHostNames.length > 0 ? { hostNames: mergedHostNames } : {}) },
        index: existing.index,
      });
    }
  }

  const alerts = [...alertMap.values()]
    .sort(
      (a, b) =>
        ALERT_SEVERITY_RANK[a.item.severity] - ALERT_SEVERITY_RANK[b.item.severity] ||
        a.item.remainPct - b.item.remainPct ||
        a.index - b.index,
    )
    .map((entry) => entry.item);

  // 5. Deduplicate cross-host subscription account ledgers.
  const accountMap = new Map<string, MergedAccountRecord>();
  let accountSeq = 0;

  for (const host of normalizedHosts) {
    for (const acc of host.accounts) {
      const firstSeen = accountSeq;
      accountSeq += 1;

      const descriptor = resolveStatusBarGroupDescriptor({
        provider: acc.provider,
        source: acc.source,
        label: "",
        usedPct: 0,
      });
      const providerKey =
        descriptor.providerKey ||
        normalizeQuotaProviderKey(acc.provider) ||
        acc.provider.trim().toLowerCase();
      const sourceNorm = normalizeSourceKey(acc.source) || providerKey;
      const accIdentity = acc.accountKey
        ? `id:${acc.accountKey}${acc.workspaceKey ? `|ws:${acc.workspaceKey}` : ""}`
        : acc.account
          ? `acct:${acc.account.toLowerCase()}`
          : `host:${host.hostId}`;
      const dedupKey = `${providerKey}|${sourceNorm}|${accIdentity}`;
      const accUpdatedAt = acc.lastSuccessAt ?? acc.sampledAt ?? acc.lastSeenAt ?? host.updatedAt;

      const candidate: MergedAccountRecord = {
        groupId: descriptor.id,
        updatedAt: accUpdatedAt,
        firstSeen,
        account: {
          ...acc,
          providerKey,
          providerTitle: descriptor.title,
          brandProvider: descriptor.brandProvider,
          hostId: host.hostId,
          hostName: host.hostName,
          hostIds: [host.hostId],
          hostNames: [host.hostName],
        },
      };

      const existing = accountMap.get(dedupKey);
      if (!existing) {
        accountMap.set(dedupKey, candidate);
        continue;
      }

      const replace = shouldReplaceMergedAccount(existing, candidate);
      const winner = replace ? candidate : existing;
      const loser = replace ? existing : candidate;
      const mergedHostIds = mergeUniqueStrings(existing.account.hostIds, candidate.account.hostIds);
      const mergedHostNames = mergeUniqueStrings(
        existing.account.hostNames,
        candidate.account.hostNames,
      );
      const plan = winner.account.plan || loser.account.plan;
      const balanceText = winner.account.balanceText || loser.account.balanceText;
      const statusNote = winner.account.statusNote || loser.account.statusNote;

      const mergedAccStale = Boolean(
        (existing.account as { stale?: boolean }).stale && (candidate.account as { stale?: boolean }).stale,
      );
      const mergedAccountKey = winner.account.accountKey || loser.account.accountKey;
      const mergedWorkspaceKey = winner.account.workspaceKey || loser.account.workspaceKey;
      const mergedSampledAt = Math.max(existing.account.sampledAt ?? 0, candidate.account.sampledAt ?? 0);
      const mergedLastSuccessAt = Math.max(existing.account.lastSuccessAt ?? 0, candidate.account.lastSuccessAt ?? 0);
      const mergedIsActive =
        existing.account.isActive || candidate.account.isActive ? true
          : existing.account.isActive === false || candidate.account.isActive === false ? false : undefined;
      const mergedSwitchable =
        existing.account.switchable || candidate.account.switchable ? true
          : existing.account.switchable === false || candidate.account.switchable === false ? false : undefined;
      const mergedLastSeenAt = Math.max(existing.account.lastSeenAt ?? 0, candidate.account.lastSeenAt ?? 0);
      accountMap.set(dedupKey, {
        groupId: winner.groupId,
        updatedAt: Math.max(existing.updatedAt, candidate.updatedAt),
        firstSeen: existing.firstSeen,
        account: {
          id: winner.account.id || loser.account.id,
          ...(mergedAccStale ? { stale: true } : {}),
          provider: winner.account.provider,
          source: winner.account.source,
          ...(winner.account.account ? { account: winner.account.account } : {}),
          ...(mergedAccountKey ? { accountKey: mergedAccountKey } : {}),
          ...(mergedWorkspaceKey ? { workspaceKey: mergedWorkspaceKey } : {}),
          ...(mergedSampledAt > 0 ? { sampledAt: mergedSampledAt } : {}),
          ...(mergedLastSuccessAt > 0 ? { lastSuccessAt: mergedLastSuccessAt } : {}),
          ...(mergedIsActive !== undefined ? { isActive: mergedIsActive } : {}),
          ...(mergedSwitchable !== undefined ? { switchable: mergedSwitchable } : {}),
          ...(mergedLastSeenAt > 0 ? { lastSeenAt: mergedLastSeenAt } : {}),
          ...(plan ? { plan } : {}),
          status: winner.account.status,
          ...(statusNote ? { statusNote } : {}),
          ...(balanceText ? { balanceText } : {}),
          quotaCount: Math.max(existing.account.quotaCount, candidate.account.quotaCount),
          hostId: winner.account.hostId,
          hostName: winner.account.hostName,
          providerKey: winner.account.providerKey,
          providerTitle: winner.account.providerTitle,
          brandProvider: winner.account.brandProvider,
          hostIds: mergedHostIds,
          hostNames: mergedHostNames,
        },
      });
    }
  }

  const accounts = [...accountMap.values()]
    .sort((a, b) => {
      const pa = Object.hasOwn(STATUS_BAR_GROUP_PRIORITY, a.groupId)
        ? STATUS_BAR_GROUP_PRIORITY[a.groupId]!
        : STATUS_BAR_GROUP_FALLBACK_PRIORITY;
      const pb = Object.hasOwn(STATUS_BAR_GROUP_PRIORITY, b.groupId)
        ? STATUS_BAR_GROUP_PRIORITY[b.groupId]!
        : STATUS_BAR_GROUP_FALLBACK_PRIORITY;
      return (
        pa - pb ||
        SUBSCRIPTION_ACCOUNT_STATUS_RANK[a.account.status] -
          SUBSCRIPTION_ACCOUNT_STATUS_RANK[b.account.status] ||
        a.firstSeen - b.firstSeen
      );
    })
    .map((entry) => entry.account);

  return {
    hosts: hostsSummary,
    bars: includeSecondary ? mergedBars : mergedBars.filter(isPrimaryQuotaBar),
    groups,
    accounts,
    alerts,
    updatedAt: globalUpdatedAt,
    sources: mergeUniqueStrings(globalSources),
  };
}

/**
 * Filters multi-host quota inputs to a single `selectedHostId` (or aggregates all hosts when
 * `selectedHostId` is omitted, empty, or `"all"`).
 */
export function filterMultiHostQuotasByHost(
  inputs: readonly MultiHostQuotaInput[] | undefined,
  selectedHostId?: string | null,
  opts?: QuotaAlertOptions,
): AggregatedMultiHostQuotas {
  const cleanHostId = typeof selectedHostId === "string" ? selectedHostId.trim() : "";
  if (!cleanHostId || cleanHostId === "all") {
    return aggregateMultiHostQuotas(inputs, opts);
  }
  const filtered = (inputs ?? []).filter(
    (entry) => entry && typeof entry.hostId === "string" && entry.hostId.trim() === cleanHostId,
  );
  return aggregateMultiHostQuotas(filtered, opts);
}

// ---------------------------------------------------------------------------
// Contextual status-bar single-chip quota selection
// ---------------------------------------------------------------------------

export interface FocusedQuotaAgentContext {
  key?: string;
  harness?: string;
  model?: string;
  deviceId?: string;
  isShell?: boolean;
  /** Live session API spend in USD (used when no OAuth subscription matches this agent). */
  costUsd?: number;
  /** Explicit detected auth mode (`"api_key"` suppresses unrelated cross-CLI OAuth matching). */
  authMode?: "oauth" | "api_key";
}

export interface ContextualStatusQuotaSelection {
  /** Whether the selected item matched the currently focused agent window. */
  matchedWindow: boolean;
  /** Primary live quota provider group to display as the single contextual chip (when live bars exist). */
  primaryGroup: HostQuotaProviderGroup | null;
  /** Fallback registered account when the focused window matches an account that has no live quota bars yet (e.g. `agy` needs_cli_upgrade, `omp`/`gemini` no_quota_api, `kimi` expired, `deepseek` balance). */
  primaryAccount: AggregatedSubscriptionAccount | null;
  /** Total count of all available subscriptions across all online hosts (live groups + extra non-duplicate accounts). */
  totalSubscriptions: number;
  /** Count of hidden/other subscriptions beyond the single displayed chip (`>= 0`). */
  otherCount: number;
  /** Worst alert severity among hidden (non-primary) live groups, so the expand pill can surface an unobtrusive alert dot and never miss a critical/exhausted alert on another provider. */
  hiddenAlertSeverity: QuotaAlertSeverity | null;
}

const CONTEXTUAL_DIRECT_HARNESS_PROVIDER: Readonly<Record<string, string>> = {
  copilot: "copilot",
  kimi: "kimi",
  minimax: "minimax",
  deepseek: "deepseek",
  dsh: "deepseek",
  openrouter: "openrouter",
  cursor: "cursor",
  opencode: "opencode",
  qwen: "qwen",
  zhipu: "zhipu",
  zcode: "zhipu",
  mimo: "mimo",
  mimocode: "mimo",
  grok: "grok",
};

const SUBSCRIPTION_ACCOUNT_FALLBACK_STATUS_RANK = 99;
const CONTEXTUAL_RANK_MATCH = 0;
const CONTEXTUAL_RANK_OTHER = 1;
const CONTEXTUAL_RANK_UNSET = 2;

function isAgyProviderGroup(group: HostQuotaProviderGroup): boolean {
  const idLow = (group.id ?? "").trim().toLowerCase();
  const sourceLow = normalizeSourceKey(group.source);
  return (
    idLow === "agy" ||
    idLow.startsWith("agy:") ||
    sourceLow === "agy" ||
    sourceLow === "antigravity"
  );
}

function isAgySubscriptionAccount(account: AggregatedSubscriptionAccount): boolean {
  const sourceLow = normalizeSourceKey(account.source);
  const providerLow = (account.provider ?? "").trim().toLowerCase();
  return (
    sourceLow === "agy" ||
    sourceLow === "antigravity" ||
    providerLow === "antigravity" ||
    providerLow === "google-antigravity" ||
    providerLow === "agy" ||
    providerLow.includes("antigravity")
  );
}

function groupMatchesDeviceId(group: HostQuotaProviderGroup, deviceId: string): boolean {
  if (!deviceId) return false;
  if (group.hostId === deviceId) return true;
  if (Array.isArray(group.bars) && group.bars.some((b) => b.hostId === deviceId)) return true;
  if (Array.isArray(group.hostNames) && group.hostNames.includes(deviceId)) return true;
  return false;
}

function accountMatchesDeviceId(account: AggregatedSubscriptionAccount, deviceId: string): boolean {
  if (!deviceId) return false;
  if (account.hostId === deviceId) return true;
  if (Array.isArray(account.hostIds) && account.hostIds.includes(deviceId)) return true;
  if (Array.isArray(account.hostNames) && account.hostNames.includes(deviceId)) return true;
  return false;
}

function groupStatusBarPriority(group: HostQuotaProviderGroup): number {
  const rawId = (group.id ?? "").trim().toLowerCase();
  const colonIdx = rawId.indexOf(":");
  const baseId = colonIdx >= 0 ? rawId.slice(0, colonIdx) : rawId;
  if (baseId && Object.hasOwn(STATUS_BAR_GROUP_PRIORITY, baseId)) {
    return STATUS_BAR_GROUP_PRIORITY[baseId]!;
  }
  if (group.providerKey && Object.hasOwn(STATUS_BAR_GROUP_PRIORITY, group.providerKey)) {
    return STATUS_BAR_GROUP_PRIORITY[group.providerKey]!;
  }
  return STATUS_BAR_GROUP_FALLBACK_PRIORITY;
}

function isAccountRepresentedByGroup(
  account: AggregatedSubscriptionAccount,
  group: HostQuotaProviderGroup,
): boolean {
  const accIsAgy = isAgySubscriptionAccount(account);
  const grpIsAgy = isAgyProviderGroup(group);
  if (accIsAgy !== grpIsAgy) return false;

  const accProvider = account.providerKey || normalizeQuotaProviderKey(account.provider);
  const grpProvider = group.providerKey || normalizeQuotaProviderKey(group.id);
  if (!accIsAgy && accProvider !== grpProvider) return false;

  const accLabel = account.account?.trim().toLowerCase() ?? "";
  const grpLabel = group.account?.trim().toLowerCase() ?? "";
  if (accLabel && grpLabel) {
    return accLabel === grpLabel;
  }

  const accSource = normalizeSourceKey(account.source);
  const grpSource = normalizeSourceKey(group.source);
  if (accSource && grpSource && accSource !== grpSource) {
    const equivalentPair =
      (accProvider === "openai" &&
        ((accSource === "codex" && grpSource === "openai") ||
          (accSource === "openai" && grpSource === "codex"))) ||
      (accProvider === "google" &&
        !accIsAgy &&
        ((accSource === "gemini" && grpSource === "google") ||
          (accSource === "google" && grpSource === "gemini")));
    if (!equivalentPair) return false;
  }

  const accHostIds = Array.isArray(account.hostIds)
    ? account.hostIds.filter((id): id is string => typeof id === "string" && id.length > 0)
    : account.hostId
      ? [account.hostId]
      : [];
  const grpHostIds = new Set<string>();
  if (group.hostId) grpHostIds.add(group.hostId);
  if (Array.isArray(group.bars)) {
    for (const b of group.bars) {
      if (b.hostId) grpHostIds.add(b.hostId);
    }
  }
  if (accHostIds.length > 0 && grpHostIds.size > 0) {
    const sharesHostId = accHostIds.some((id) => grpHostIds.has(id));
    if (!sharesHostId) {
      const grpNames = new Set(group.hostNames ?? []);
      const sharesHostName = (account.hostNames ?? []).some((n) => grpNames.has(n));
      if (!sharesHostName) return false;
    }
  }

  return true;
}

function pickBestMatchingGroup(
  groups: readonly HostQuotaProviderGroup[],
  predicate: (g: HostQuotaProviderGroup) => boolean,
  deviceId: string,
  preferSource?: string,
): HostQuotaProviderGroup | null {
  let best: HostQuotaProviderGroup | null = null;
  let bestDeviceRank = CONTEXTUAL_RANK_UNSET;
  let bestSourceRank = CONTEXTUAL_RANK_UNSET;
  for (const g of groups) {
    if (!predicate(g)) continue;
    const deviceRank =
      deviceId && groupMatchesDeviceId(g, deviceId) ? CONTEXTUAL_RANK_MATCH : CONTEXTUAL_RANK_OTHER;
    const sourceRank =
      preferSource && normalizeSourceKey(g.source) === preferSource
        ? CONTEXTUAL_RANK_MATCH
        : CONTEXTUAL_RANK_OTHER;
    if (
      !best ||
      deviceRank < bestDeviceRank ||
      (deviceRank === bestDeviceRank && sourceRank < bestSourceRank)
    ) {
      best = g;
      bestDeviceRank = deviceRank;
      bestSourceRank = sourceRank;
    }
  }
  return best;
}

function pickBestMatchingAccount(
  accounts: readonly AggregatedSubscriptionAccount[],
  predicate: (a: AggregatedSubscriptionAccount) => boolean,
  deviceId: string,
  preferSource?: string,
): AggregatedSubscriptionAccount | null {
  let best: AggregatedSubscriptionAccount | null = null;
  let bestDeviceRank = CONTEXTUAL_RANK_UNSET;
  let bestSourceRank = CONTEXTUAL_RANK_UNSET;
  let bestStatusRank = Number.MAX_SAFE_INTEGER;
  for (const a of accounts) {
    if (!predicate(a)) continue;
    const deviceRank =
      deviceId && accountMatchesDeviceId(a, deviceId)
        ? CONTEXTUAL_RANK_MATCH
        : CONTEXTUAL_RANK_OTHER;
    const sourceRank =
      preferSource && normalizeSourceKey(a.source) === preferSource
        ? CONTEXTUAL_RANK_MATCH
        : CONTEXTUAL_RANK_OTHER;
    const statusRank =
      SUBSCRIPTION_ACCOUNT_STATUS_RANK[a.status] ?? SUBSCRIPTION_ACCOUNT_FALLBACK_STATUS_RANK;
    if (
      !best ||
      deviceRank < bestDeviceRank ||
      (deviceRank === bestDeviceRank && sourceRank < bestSourceRank) ||
      (deviceRank === bestDeviceRank &&
        sourceRank === bestSourceRank &&
        statusRank < bestStatusRank)
    ) {
      best = a;
      bestDeviceRank = deviceRank;
      bestSourceRank = sourceRank;
      bestStatusRank = statusRank;
    }
  }
  return best;
}

function pickBestAccountByStatus(
  accounts: readonly AggregatedSubscriptionAccount[],
  deviceId: string,
): AggregatedSubscriptionAccount | null {
  let best: AggregatedSubscriptionAccount | null = null;
  let bestStatusRank = Number.MAX_SAFE_INTEGER;
  let bestDeviceRank = CONTEXTUAL_RANK_UNSET;
  for (const a of accounts) {
    const statusRank =
      SUBSCRIPTION_ACCOUNT_STATUS_RANK[a.status] ?? SUBSCRIPTION_ACCOUNT_FALLBACK_STATUS_RANK;
    const deviceRank =
      deviceId && accountMatchesDeviceId(a, deviceId)
        ? CONTEXTUAL_RANK_MATCH
        : CONTEXTUAL_RANK_OTHER;
    if (
      !best ||
      statusRank < bestStatusRank ||
      (statusRank === bestStatusRank && deviceRank < bestDeviceRank)
    ) {
      best = a;
      bestStatusRank = statusRank;
      bestDeviceRank = deviceRank;
    }
  }
  return best;
}

function resolveDirectHarnessProvider(canonicalHarness: string): string | undefined {
  if (!canonicalHarness) return undefined;
  if (Object.hasOwn(CONTEXTUAL_DIRECT_HARNESS_PROVIDER, canonicalHarness)) {
    return CONTEXTUAL_DIRECT_HARNESS_PROVIDER[canonicalHarness];
  }
  const normalized = normalizeQuotaProviderKey(canonicalHarness);
  if (
    normalized &&
    normalized !== "google" &&
    normalized !== "claude" &&
    normalized !== "openai" &&
    Object.hasOwn(PROVIDER_TITLES, normalized)
  ) {
    return normalized;
  }
  return undefined;
}

/**
 * Pure deterministic selector for the contextual single-chip bottom status quota bar.
 *
 * Matches the currently focused non-shell agent window to its corresponding live provider group
 * (or registered subscription account when no live quota bars exist yet), falling back cleanly to
 * the highest-severity alerting group or device/priority-ordered subscription when no agent matches.
 * Also reports total unique subscriptions across online hosts and the worst hidden alert severity
 * so background alerts are never missed. Zero magic time windows.
 */
export function selectContextualStatusQuota(input: {
  groups: readonly HostQuotaProviderGroup[];
  accounts?: readonly AggregatedSubscriptionAccount[];
  focusedAgent?: FocusedQuotaAgentContext | null;
  includeSecondaryBuckets?: boolean;
}): ContextualStatusQuotaSelection {
  const groups: readonly HostQuotaProviderGroup[] = Array.isArray(input?.groups)
    ? input.groups
    : [];
  const accounts: readonly AggregatedSubscriptionAccount[] = Array.isArray(input?.accounts)
    ? input.accounts
    : [];
  const focusedAgent = input?.focusedAgent ?? null;
  const deviceId = typeof focusedAgent?.deviceId === "string" ? focusedAgent.deviceId.trim() : "";

  const extraAccounts = accounts.filter(
    (acc) => !groups.some((grp) => isAccountRepresentedByGroup(acc, grp)),
  );
  const totalSubscriptions = groups.length + extraAccounts.length;

  let matchedGroup: HostQuotaProviderGroup | null = null;
  let matchedAccount: AggregatedSubscriptionAccount | null = null;

  if (focusedAgent && !focusedAgent.isShell && focusedAgent.authMode !== "api_key") {
    const rawHarness =
      typeof focusedAgent.harness === "string" ? focusedAgent.harness.trim().toLowerCase() : "";
    const h = canonicalUnifloHarnessId(focusedAgent.harness) || rawHarness;
    const directProvider = resolveDirectHarnessProvider(h);

    if (h === "antigravity" || h === "agy") {
      matchedGroup = pickBestMatchingGroup(groups, isAgyProviderGroup, deviceId, "agy");
      if (!matchedGroup) {
        matchedAccount = pickBestMatchingAccount(accounts, isAgySubscriptionAccount, deviceId, "agy");
      }
    } else if (h === "codex") {
      matchedGroup = pickBestMatchingGroup(
        groups,
        (g) => !isAgyProviderGroup(g) && g.providerKey === "openai",
        deviceId,
        "codex",
      );
      if (!matchedGroup) {
        matchedAccount = pickBestMatchingAccount(
          accounts,
          (a) =>
            !isAgySubscriptionAccount(a) &&
            (a.providerKey === "openai" ||
              normalizeSourceKey(a.source) === "codex" ||
              normalizeQuotaProviderKey(a.provider) === "openai"),
          deviceId,
          "codex",
        );
      }
    } else if (h === "claude" || h === "claude-code") {
      matchedGroup = pickBestMatchingGroup(
        groups,
        (g) => !isAgyProviderGroup(g) && g.providerKey === "claude",
        deviceId,
        "claude",
      );
      if (!matchedGroup) {
        matchedAccount = pickBestMatchingAccount(
          accounts,
          (a) =>
            !isAgySubscriptionAccount(a) &&
            (a.providerKey === "claude" ||
              normalizeSourceKey(a.source) === "claude" ||
              normalizeQuotaProviderKey(a.provider) === "claude"),
          deviceId,
          "claude",
        );
      }
    } else if (h === "gemini" || h === "gemini-cli") {
      matchedGroup = pickBestMatchingGroup(
        groups,
        (g) => !isAgyProviderGroup(g) && g.providerKey === "google",
        deviceId,
        "gemini",
      );
      if (!matchedGroup) {
        matchedAccount = pickBestMatchingAccount(
          accounts,
          (a) =>
            !isAgySubscriptionAccount(a) &&
            (a.providerKey === "google" ||
              normalizeSourceKey(a.source) === "gemini" ||
              normalizeQuotaProviderKey(a.provider) === "google"),
          deviceId,
          "gemini",
        );
      }
    } else if (directProvider) {
      matchedGroup = pickBestMatchingGroup(
        groups,
        (g) =>
          !isAgyProviderGroup(g) &&
          (g.providerKey === directProvider || normalizeQuotaProviderKey(g.id) === directProvider),
        deviceId,
        directProvider,
      );
      if (!matchedGroup) {
        matchedAccount = pickBestMatchingAccount(
          accounts,
          (a) =>
            !isAgySubscriptionAccount(a) &&
            (a.providerKey === directProvider ||
              normalizeQuotaProviderKey(a.provider) === directProvider ||
              normalizeSourceKey(a.source) === directProvider),
          deviceId,
          directProvider,
        );
      }
    } else {
      // `omp` / `pi` / generic harness: infer provider from model first, then fall back to matching `source === h`.
      const modelRaw = typeof focusedAgent.model === "string" ? focusedAgent.model.trim() : "";
      if (modelRaw) {
        const modelInfo = detectModelQuotaProvider(modelRaw);
        const resolvedProviders = resolveQuotaProvidersForAgent(h || undefined, modelRaw);
        const candidateProviders: string[] = [];
        const pushProvider = (p?: string | null) => {
          if (p && !candidateProviders.includes(p)) candidateProviders.push(p);
        };
        for (const p of resolvedProviders) pushProvider(p);
        pushProvider(modelInfo.provider);

        if (modelInfo.isAntigravityPrefixed) {
          matchedGroup = pickBestMatchingGroup(groups, isAgyProviderGroup, deviceId, "agy");
        }
        if (!matchedGroup) {
          for (const targetProvider of candidateProviders) {
            const found = pickBestMatchingGroup(
              groups,
              (g) =>
                !isAgyProviderGroup(g) &&
                (g.providerKey === targetProvider ||
                  normalizeQuotaProviderKey(g.id) === targetProvider),
              deviceId,
            );
            if (found) {
              matchedGroup = found;
              break;
            }
          }
        }
        if (!matchedGroup && modelInfo.isAntigravityPrefixed) {
          matchedAccount = pickBestMatchingAccount(
            accounts,
            isAgySubscriptionAccount,
            deviceId,
            "agy",
          );
        }
        if (!matchedGroup && !matchedAccount) {
          // Source-scoped account fallback (Issue #47): never cross-match an API-mode `omp`/`pi`
          // or generic harness onto an unrelated CLI's expired OAuth account (e.g. `gemini:cli`).
          const matchesAccountSource = (a: AggregatedSubscriptionAccount): boolean => {
            if (!h) return true;
            const src = normalizeSourceKey(a.source);
            if (src === h) return true;
            if ((h === "omp" && src === "pi") || (h === "pi" && src === "omp")) return true;
            return false;
          };
          for (const targetProvider of candidateProviders) {
            const found = pickBestMatchingAccount(
              accounts,
              (a) =>
                !isAgySubscriptionAccount(a) &&
                matchesAccountSource(a) &&
                (a.providerKey === targetProvider ||
                  normalizeQuotaProviderKey(a.provider) === targetProvider),
              deviceId,
              h || undefined,
            );
            if (found) {
              matchedAccount = found;
              break;
            }
          }
        }
      }

      if (!matchedGroup && !matchedAccount && h) {
        matchedGroup = pickBestMatchingGroup(
          groups,
          (g) => normalizeSourceKey(g.source) === h,
          deviceId,
          h,
        );
        if (!matchedGroup) {
          const sourceAccount = pickBestMatchingAccount(
            accounts,
            (a) => normalizeSourceKey(a.source) === h,
            deviceId,
            h,
          );
          if (sourceAccount) {
            const repGroup = pickBestMatchingGroup(
              groups,
              (g) => isAccountRepresentedByGroup(sourceAccount, g),
              deviceId,
            );
            if (repGroup) {
              matchedGroup = repGroup;
            } else {
              matchedAccount = sourceAccount;
            }
          }
        }
      }
    }
  }

  let matchedWindow = false;
  let primaryGroup: HostQuotaProviderGroup | null = null;
  let primaryAccount: AggregatedSubscriptionAccount | null = null;

  if (matchedGroup) {
    matchedWindow = true;
    primaryGroup = matchedGroup;
  } else if (matchedAccount) {
    matchedWindow = true;
    primaryAccount = matchedAccount;
  } else if (groups.length > 0) {
    const alerting = groups
      .map((group, index) => ({ group, index }))
      .filter((entry) => entry.group.alertSeverity !== null);
    if (alerting.length > 0) {
      alerting.sort((a, b) => {
        const sevDiff =
          ALERT_SEVERITY_RANK[a.group.alertSeverity!] -
          ALERT_SEVERITY_RANK[b.group.alertSeverity!];
        if (sevDiff !== 0) return sevDiff;
        if (a.group.minRemainPct !== b.group.minRemainPct) {
          return a.group.minRemainPct - b.group.minRemainPct;
        }
        const devA =
          deviceId && groupMatchesDeviceId(a.group, deviceId)
            ? CONTEXTUAL_RANK_MATCH
            : CONTEXTUAL_RANK_OTHER;
        const devB =
          deviceId && groupMatchesDeviceId(b.group, deviceId)
            ? CONTEXTUAL_RANK_MATCH
            : CONTEXTUAL_RANK_OTHER;
        if (devA !== devB) return devA - devB;
        const priDiff = groupStatusBarPriority(a.group) - groupStatusBarPriority(b.group);
        if (priDiff !== 0) return priDiff;
        return a.index - b.index;
      });
      primaryGroup = alerting[0]!.group;
    } else if (deviceId) {
      primaryGroup = groups.find((g) => groupMatchesDeviceId(g, deviceId)) ?? groups[0]!;
    } else {
      primaryGroup = groups[0]!;
    }
  } else if (accounts.length > 0) {
    primaryAccount = pickBestAccountByStatus(accounts, deviceId);
  }

  const displayedCount = primaryGroup || primaryAccount ? 1 : 0;
  const baseOtherCount = Math.max(0, totalSubscriptions - displayedCount);
  const otherCount =
    primaryGroup && groups.length > 1
      ? Math.max(baseOtherCount, groups.length - 1)
      : baseOtherCount;

  let hiddenAlertSeverity: QuotaAlertSeverity | null = null;
  for (const g of groups) {
    if (primaryGroup && g.id === primaryGroup.id) continue;
    hiddenAlertSeverity = worstAlertSeverity(hiddenAlertSeverity, g.alertSeverity);
  }

  return {
    matchedWindow,
    primaryGroup,
    primaryAccount,
    totalSubscriptions,
    otherCount,
    hiddenAlertSeverity,
  };
}

export type StatusChipWindowKind = "5h" | "week" | "day" | "month" | "other";

export interface StatusChipWindowSummary {
  kind: StatusChipWindowKind;
  /** Ultra-compact window tag displayed on the bottom-left chip (`"5h"`, `"周"`, `"日"`, `"月"`, or concise label). */
  tag: string;
  label: string;
  remainPct: number;
  usedPct: number;
  remainText: string;
  tone: InlineQuotaTone;
  exhausted: boolean;
  resetText: string;
  alertSeverity: QuotaAlertSeverity | null;
}

const STATUS_CHIP_MAX_WINDOWS = 2;
const STATUS_CHIP_WINDOW_ORDER: Readonly<Record<StatusChipWindowKind, number>> = {
  "5h": 0,
  week: 1,
  day: 2,
  month: 3,
  other: 4,
};

function classifyStatusChipWindowKind(bar: HostQuotaGroupBar): {
  kind: StatusChipWindowKind;
  tag: string;
} {
  const mins = bar.windowMinutes;
  if (typeof mins === "number" && Number.isFinite(mins) && mins > 0) {
    if (mins === WINDOW_MINUTES_5H) return { kind: "5h", tag: "5h" };
    if (mins === WINDOW_MINUTES_WEEK) return { kind: "week", tag: "周" };
    if (mins === WINDOW_MINUTES_DAY) return { kind: "day", tag: "日" };
    if (mins === WINDOW_MINUTES_MONTH) return { kind: "month", tag: "月" };
  }
  const win = classifyQuotaWindow(bar.label || bar.windowShort);
  if (win.dedupKey === "5h") return { kind: "5h", tag: "5h" };
  if (win.dedupKey === "week") return { kind: "week", tag: "周" };
  if (win.dedupKey === "day") return { kind: "day", tag: "日" };
  if (win.dedupKey === "month") return { kind: "month", tag: "月" };
  const rawShort = (bar.windowShort || win.windowShort || "").trim();
  if (/^5h$/i.test(rawShort)) return { kind: "5h", tag: "5h" };
  if (/^(?:周|7d|wk)$/i.test(rawShort)) return { kind: "week", tag: "周" };
  if (/^(?:日|24h|1d)$/i.test(rawShort)) return { kind: "day", tag: "日" };
  if (/^(?:月|30d)$/i.test(rawShort)) return { kind: "month", tag: "月" };
  return { kind: "other", tag: rawShort || "窗口" };
}

function isStalePostResetGroupBar(bar: HostQuotaGroupBar): boolean {
  return bar.stale === true && bar.remainPct <= PCT_MIN && (bar.resetElapsed === true || bar.resetText === "即将重置" || bar.resetText === "已过重置");
}

function shouldPreferTighterWindowBar(
  current: HostQuotaGroupBar,
  candidate: HostQuotaGroupBar,
): boolean {
  const curStaleReset = isStalePostResetGroupBar(current);
  const candStaleReset = isStalePostResetGroupBar(candidate);
  if (curStaleReset !== candStaleReset) {
    return curStaleReset;
  }
  if (candidate.remainPct !== current.remainPct) {
    return candidate.remainPct < current.remainPct;
  }
  if (!current.resetText && candidate.resetText) return true;
  return false;
}

function isThirdPartyChipBar(bar: HostQuotaGroupBar): boolean {
  const label = (bar.label ?? "").trim();
  const note = (bar.note ?? "").trim();
  if (label && !GEMINI_LABEL_RE.test(label) && THIRD_PARTY_SECONDARY_TOKEN_RE.test(label)) {
    return true;
  }
  if (note && !GEMINI_LABEL_RE.test(label) && THIRD_PARTY_SECONDARY_TOKEN_RE.test(note)) {
    return true;
  }
  return false;
}

function isGeminiChipBar(bar: HostQuotaGroupBar): boolean {
  if (bar.focusTier === "secondary") return false;
  const label = (bar.label ?? "").trim();
  return Boolean(label && GEMINI_LABEL_RE.test(label) && !isThirdPartyChipBar(bar));
}

function isSecondaryPoolChipBar(bar: HostQuotaGroupBar): boolean {
  if (bar.focusTier === "secondary") return true;
  if (isThirdPartyChipBar(bar)) return true;
  const label = (bar.label ?? "").trim();
  if (!label || GEMINI_LABEL_RE.test(label)) return false;
  return CLAUDE_GPT_SECONDARY_LABEL_RE.test(label) || ANTIGRAVITY_SECONDARY_TOKEN_RE.test(label);
}

function filterStatusChipBucketBars(
  entries: ReadonlyArray<{ tag: string; bar: HostQuotaGroupBar }>,
): ReadonlyArray<{ tag: string; bar: HostQuotaGroupBar }> {
  if (entries.length <= 1) return entries;

  // 1. When a bucket has explicit primary bars, never let explicit secondary bars override them.
  const hasExplicitPrimary = entries.some((e) => e.bar.focusTier === "primary");
  const afterFocusTier = hasExplicitPrimary
    ? entries.filter((e) => e.bar.focusTier !== "secondary")
    : entries;

  // 2. When a distinct healthy/live Gemini bucket exists (e.g. `5h · Gemini` > 0%),
  //    never let an exhausted or third-party/3P secondary bucket silently poison it.
  const hasHealthyGemini = afterFocusTier.some(
    (e) =>
      isGeminiChipBar(e.bar) &&
      !isStalePostResetGroupBar(e.bar) &&
      e.bar.remainPct > PCT_MIN,
  );
  if (!hasHealthyGemini) return afterFocusTier;

  const protectedPrimary = afterFocusTier.filter((e) => {
    if (isThirdPartyChipBar(e.bar)) return false;
    if (isSecondaryPoolChipBar(e.bar) && e.bar.remainPct < TONE_WARN_MIN_REMAIN_PCT) {
      return false;
    }
    return true;
  });
  return protectedPrimary.length > 0 ? protectedPrimary : afterFocusTier;
}

/**
 * Pure deterministic window selector for the bottom-left status quota chip.
 *
 * Aggregates a provider group's bars into canonical window buckets (`5h`, `周`, `日`, `月`)
 * picking the tightest remaining bottleneck per bucket so:
 * - Providers with BOTH 5h and weekly windows (e.g. Antigravity, Claude, Codex dual) surface
 *   both `5h` and `周` side-by-side;
 * - Providers with ONLY a weekly window (e.g. Codex Pro weekly-only) surface `周` explicitly
 *   instead of an ambiguous percentage that looks like a 5h limit;
 * - Providers with ONLY a 5h / daily / monthly window surface that exact window tag;
 * - Third-party / secondary pool exhaustion never silently poisons a distinct healthy Gemini bucket.
 */
export function selectStatusChipWindows(
  group: Pick<HostQuotaProviderGroup, "bars" | "minRemainPct" | "maxUsedPct" | "tone" | "alertSeverity" | "primaryResetText"> | null | undefined,
): StatusChipWindowSummary[] {
  if (!group) return [];
  const bars = Array.isArray(group.bars) ? group.bars : [];
  if (bars.length === 0) {
    const remainPct = roundTenths(clampPct(group.minRemainPct));
    const usedPct = roundTenths(clampPct(group.maxUsedPct));
    return [
      {
        kind: "other",
        tag: "",
        label: "额度",
        remainPct,
        usedPct,
        remainText: formatPctClean(remainPct),
        tone: group.tone,
        exhausted: remainPct <= 0 || Math.round(remainPct) <= 0,
        resetText: group.primaryResetText || "",
        alertSeverity: group.alertSeverity,
      },
    ];
  }

  const bucketByKind = new Map<StatusChipWindowKind, Array<{ tag: string; bar: HostQuotaGroupBar }>>();
  for (const bar of bars) {
    const { kind, tag } = classifyStatusChipWindowKind(bar);
    const list = bucketByKind.get(kind);
    if (list) list.push({ tag, bar });
    else bucketByKind.set(kind, [{ tag, bar }]);
  }

  const bestByKind = new Map<StatusChipWindowKind, { tag: string; bar: HostQuotaGroupBar }>();
  for (const [kind, bucketEntries] of bucketByKind.entries()) {
    const eligible = filterStatusChipBucketBars(bucketEntries);
    let best: { tag: string; bar: HostQuotaGroupBar } | undefined;
    for (const candidate of eligible) {
      if (!best || shouldPreferTighterWindowBar(best.bar, candidate.bar)) {
        best = candidate;
      }
    }
    if (best) bestByKind.set(kind, best);
  }

  const orderedKinds = [...bestByKind.entries()].sort(
    (a, b) => STATUS_CHIP_WINDOW_ORDER[a[0]] - STATUS_CHIP_WINDOW_ORDER[b[0]],
  );

  // Prefer the canonical 5h + weekly pair when both exist; otherwise keep up to 2 highest-priority windows.
  const selected = orderedKinds.slice(0, STATUS_CHIP_MAX_WINDOWS);
  return selected.map(([kind, { tag, bar }]) => {
    const remainPct = roundTenths(clampPct(bar.remainPct));
    const usedPct = roundTenths(clampPct(bar.usedPct));
    const stalePostReset = isStalePostResetGroupBar(bar);
    return {
      kind,
      tag,
      label: bar.label,
      remainPct,
      usedPct,
      remainText: bar.remainText || formatPctClean(remainPct),
      tone: toneForMinRemain(remainPct),
      exhausted: !stalePostReset && (remainPct <= 0 || Math.round(remainPct) <= 0),
      resetText: bar.resetText || "",
      alertSeverity: bar.alertSeverity,
    };
  });
}
