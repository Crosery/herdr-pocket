/**
 * Shared pure helpers for OAuth quota normalization, per-agent provider matching
 * (with strict anti-cross-contamination rules), inline summary formatting, and
 * stable quota ordering across Hostd, Desktop, HarmonyOS, Mobile-Web, and Expo Mobile.
 */

import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import type { AgentQuotaBar } from "./index.ts";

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
}

export interface QuotaAlertItem {
  alertKey: string;
  providerKey: string;
  providerTitle: string;
  source?: string;
  account?: string;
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
  account?: string;
  note?: string;
  windowMinutes?: number;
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
  minRemainPct: number;
  maxUsedPct: number;
  tone: InlineQuotaTone;
  alertSeverity: QuotaAlertSeverity | null;
  primaryResetText: string;
  bars: HostQuotaGroupBar[];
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

const STATUS_BAR_GROUP_PRIORITY: Readonly<Record<string, number>> = {
  claude: 0,
  openai: 1,
  agy: 2,
  google: 3,
  copilot: 4,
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
};

const PROVIDER_TITLES: Readonly<Record<string, string>> = {
  google: "Gemini",
  claude: "Claude",
  openai: "OpenAI",
  copilot: "Copilot",
  deepseek: "DeepSeek",
  qwen: "Qwen",
  kimi: "Kimi",
  minimax: "MiniMax",
  zhipu: "Zhipu",
  mimo: "MiMo",
  grok: "Grok",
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

function sanitizeAccountLabel(raw?: string): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.includes("@") && !trimmed.includes("*")) {
    const [local, domain] = trimmed.split("@");
    const masked =
      local && local.length > ACCOUNT_VISIBLE_PREFIX_CHARS
        ? `${local.slice(0, ACCOUNT_VISIBLE_PREFIX_CHARS)}***`
        : "***";
    return domain ? `${masked}@${domain}` : masked;
  }
  return trimmed.slice(0, ACCOUNT_LABEL_MAX_CHARS);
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

  // Codex OAuth is strictly ChatGPT/OpenAI.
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

/**
 * Pure countdown formatter for a quota window reset timestamp.
 * Accepts explicit `nowMs` (defaulting to `Date.now()`) for deterministic testing across any clock skew.
 */
export function formatQuotaResetCountdown(resetAt?: number, nowMs: number = Date.now()): string {
  if (typeof resetAt !== "number" || !Number.isFinite(resetAt) || resetAt <= 0) return "";
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return "";
  const remainingMs = resetAt - nowMs;
  if (remainingMs <= 0) return "即将重置";
  const totalMinutes = Math.max(MIN_COUNTDOWN_MINUTES, Math.round(remainingMs / MS_PER_MINUTE));
  if (totalMinutes < MINUTES_PER_HOUR) return `${totalMinutes}m`;
  const totalHours = Math.floor(totalMinutes / MINUTES_PER_HOUR);
  const remMinutes = totalMinutes % MINUTES_PER_HOUR;
  if (totalHours < HOURS_PER_DAY) {
    return remMinutes > 0 ? `${totalHours}h${remMinutes}m` : `${totalHours}h`;
  }
  const totalDays = Math.floor(totalHours / HOURS_PER_DAY);
  const remHours = totalHours % HOURS_PER_DAY;
  return remHours > 0 ? `${totalDays}d${remHours}h` : `${totalDays}d`;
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
  const effectiveNow =
    typeof opts?.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();

  const deduped = new Map<string, { item: QuotaAlertItem; index: number }>();

  for (let index = 0; index < bars.length; index += 1) {
    const bar = bars[index];
    if (!isValidQuotaBar(bar)) continue;

    const usedPct = roundTenths(clampPct(bar.usedPct));
    const remainPct = roundTenths(clampPct(PCT_MAX - usedPct));
    const severity = classifyQuotaAlertSeverity(remainPct, thresholds);
    if (!severity) continue;

    const providerKey = normalizeQuotaProviderKey(bar.provider) || bar.provider.trim().toLowerCase();
    const providerTitle = quotaProviderTitle(providerKey || bar.provider);
    const source =
      typeof bar.source === "string" && bar.source.trim() ? bar.source.trim() : undefined;
    const account = sanitizeAccountLabel(bar.account);
    const win = classifyQuotaWindow(bar.label);
    const windowLabel = resolveAlertWindowLabel(bar.label, win);
    const resetAt =
      typeof bar.resetAt === "number" && Number.isFinite(bar.resetAt) && bar.resetAt > 0
        ? bar.resetAt
        : undefined;
    const resetText = formatQuotaResetCountdown(resetAt, effectiveNow);
    const windowMinutes = inferQuotaWindowMinutes(bar);
    const pace = computeQuotaPace(usedPct, resetAt, windowMinutes, effectiveNow);
    const alertKey = `${providerKey}|${account ?? ""}|${windowLabel}|${resetAt ?? 0}|${severity}`;

    const item: QuotaAlertItem = {
      alertKey,
      providerKey,
      providerTitle,
      ...(source ? { source } : {}),
      ...(account ? { account } : {}),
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
    if (!existing || item.remainPct < existing.item.remainPct) {
      deduped.set(alertKey, { item, index: existing ? existing.index : index });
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
  return {
    id: providerKey,
    providerKey,
    brandProvider: providerKey,
    shortLabel: title,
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
      const pace = computeQuotaPace(usedPct, resetAt, windowMinutes, effectiveNow);
      const alertSeverity = classifyQuotaAlertSeverity(remainPct, thresholds);
      const cleanLabel = (entry.bar.label ?? "").trim() || entry.win.tooltipLabel;
      const windowShort = resolveGroupBarWindowShort(
        bucket.descriptor.id,
        barProviderKey,
        cleanLabel,
        entry.win,
      );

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
        pace,
        alertSeverity,
      };

      const existingPos = seenIndexByKey.get(dedupKey);
      if (existingPos !== undefined) {
        const existing = dedupedBars[existingPos]!;
        const shouldUpgrade =
          (existing.resetAt === undefined && groupBar.resetAt !== undefined) ||
          (existing.windowMinutes === undefined && groupBar.windowMinutes !== undefined);
        if (shouldUpgrade) {
          dedupedBars[existingPos] = groupBar;
        }
        continue;
      }

      seenIndexByKey.set(dedupKey, dedupedBars.length);
      dedupedBars.push(groupBar);
    }

    if (dedupedBars.length === 0) continue;

    let minRemainPct = PCT_MAX;
    let maxUsedPct = PCT_MIN;
    let groupAlertSeverity: QuotaAlertSeverity | null = null;
    let lowestRemainBar: HostQuotaGroupBar = dedupedBars[0]!;
    let firstResetText = "";
    let firstAccount: string | undefined;

    for (const item of dedupedBars) {
      if (item.remainPct < minRemainPct) {
        minRemainPct = item.remainPct;
        lowestRemainBar = item;
      }
      if (item.usedPct > maxUsedPct) {
        maxUsedPct = item.usedPct;
      }
      groupAlertSeverity = worstAlertSeverity(groupAlertSeverity, item.alertSeverity);
      if (!firstResetText && item.resetText) firstResetText = item.resetText;
      if (!firstAccount && item.account) firstAccount = item.account;
    }

    const primaryResetText = lowestRemainBar.resetText || firstResetText;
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
        minRemainPct,
        maxUsedPct,
        tone: toneForMinRemain(minRemainPct),
        alertSeverity: groupAlertSeverity,
        primaryResetText,
        bars: dedupedBars,
      },
    });
  }

  return groups
    .sort((a, b) => a.priority - b.priority || a.firstSeen - b.firstSeen)
    .map((entry) => entry.group);
}
