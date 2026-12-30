/**
 * Cross-platform compact action card schema, validation, and builders shared
 * across Relay assistant, Hostd recovery receipts, Desktop, HarmonyOS, and Mobile.
 * Zero secrets/raw emails allowed; bounded actions/facts; zero emoji.
 */

import {
  containsRawEmail, isManagedAccountProvider, isSecretLikeAccountString,
  managedAccountProviderTitle, type ManagedAccountProvider,
} from "./accountRegistry.ts";

export const COMPACT_ACTION_CARD_SCHEMA_VERSION = 1 as const;
export const COMPACT_ACTION_CARD_MAX_ACTIONS = 4;
export const COMPACT_ACTION_CARD_MAX_FACTS = 4;
export const COMPACT_ACTION_CARD_MAX_TITLE_CHARS = 80;
export const COMPACT_ACTION_CARD_MAX_SUMMARY_CHARS = 240;
export const COMPACT_ACTION_CARD_MAX_BUTTON_CHARS = 28;
export const COMPACT_ACTION_CARD_MAX_FACT_CHARS = 64;
export const COMPACT_ACTION_CARD_MAX_PROMPT_CHARS = 400;

export type CompactActionCardKind = "quota_recovery" | "approval" | "choice" | "session_jump" | "task_edit" | "info";
export type CompactActionButtonTone = "primary" | "secondary" | "danger";
export type CompactActionCardTone = "ok" | "warn" | "bad" | "neutral";

export type CompactActionIntent =
  | { type: "send_chat"; text: string; prefillOnly?: boolean }
  | { type: "open_agent"; agentKey: string; deviceId?: string }
  | { type: "rpc_switch_account"; provider: ManagedAccountProvider; deviceId?: string; accountId?: string; recoverStuck?: boolean; autoContinue?: boolean }
  | { type: "rpc_recover_stuck"; provider?: ManagedAccountProvider; deviceId?: string; agentKeys?: string[]; autoContinue?: boolean }
  | { type: "open_quotas"; provider?: ManagedAccountProvider; deviceId?: string };

export interface CompactActionButton {
  id: string;
  label: string;
  subtitle?: string;
  tone?: CompactActionButtonTone;
  intent: CompactActionIntent;
}

export interface CompactActionFact { label: string; value: string; }

export interface CompactActionCard {
  version: typeof COMPACT_ACTION_CARD_SCHEMA_VERSION;
  id: string;
  kind: CompactActionCardKind;
  title: string;
  summary?: string;
  statusTone?: CompactActionCardTone;
  facts?: CompactActionFact[];
  actions: CompactActionButton[];
  createdAt?: number;
}

const CARD_KINDS = new Set<string>(["quota_recovery", "approval", "choice", "session_jump", "task_edit", "info"]);
const BUTTON_TONES = new Set<string>(["primary", "secondary", "danger"]);
const CARD_TONES = new Set<string>(["ok", "warn", "bad", "neutral"]);
const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function cleanText(raw: unknown, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.replace(/\s+/g, " ").trim();
  if (!s || isSecretLikeAccountString(s) || containsRawEmail(s)) return undefined;
  return s.slice(0, maxLen);
}

function validateIntent(raw: unknown): CompactActionIntent | null {
  if (!isRec(raw) || typeof raw.type !== "string") return null;
  if (raw.type === "send_chat") {
    const text = cleanText(raw.text, COMPACT_ACTION_CARD_MAX_PROMPT_CHARS);
    return text ? { type: "send_chat", text, ...(raw.prefillOnly === true ? { prefillOnly: true } : {}) } : null;
  }
  if (raw.type === "open_agent") {
    const agentKey = cleanText(raw.agentKey, 160);
    const deviceId = cleanText(raw.deviceId, 96);
    return agentKey ? { type: "open_agent", agentKey, ...(deviceId ? { deviceId } : {}) } : null;
  }
  if (raw.type === "rpc_switch_account") {
    if (!isManagedAccountProvider(raw.provider)) return null;
    const deviceId = cleanText(raw.deviceId, 96);
    const accountId = cleanText(raw.accountId, 96);
    return {
      type: "rpc_switch_account",
      provider: raw.provider,
      ...(deviceId ? { deviceId } : {}),
      ...(accountId ? { accountId } : {}),
      ...(typeof raw.recoverStuck === "boolean" ? { recoverStuck: raw.recoverStuck } : {}),
      ...(typeof raw.autoContinue === "boolean" ? { autoContinue: raw.autoContinue } : {}),
    };
  }
  if (raw.type === "rpc_recover_stuck") {
    if (raw.provider !== undefined && !isManagedAccountProvider(raw.provider)) return null;
    const deviceId = cleanText(raw.deviceId, 96);
    const agentKeys = Array.isArray(raw.agentKeys)
      ? raw.agentKeys.map((k) => cleanText(k, 160)).filter((k): k is string => Boolean(k)).slice(0, 16)
      : undefined;
    return {
      type: "rpc_recover_stuck",
      ...(raw.provider ? { provider: raw.provider } : {}),
      ...(deviceId ? { deviceId } : {}),
      ...(agentKeys && agentKeys.length > 0 ? { agentKeys } : {}),
      ...(typeof raw.autoContinue === "boolean" ? { autoContinue: raw.autoContinue } : {}),
    };
  }
  if (raw.type === "open_quotas") {
    if (raw.provider !== undefined && !isManagedAccountProvider(raw.provider)) return null;
    const deviceId = cleanText(raw.deviceId, 96);
    return { type: "open_quotas", ...(raw.provider ? { provider: raw.provider } : {}), ...(deviceId ? { deviceId } : {}) };
  }
  return null;
}

/** Validates and sanitizes an untrusted compact action card payload. */
export function validateCompactActionCard(
  raw: unknown,
): { ok: true; card: CompactActionCard } | { ok: false; error: string } {
  if (!isRec(raw)) return { ok: false, error: "card must be an object" };
  if (raw.version !== COMPACT_ACTION_CARD_SCHEMA_VERSION) return { ok: false, error: "unsupported card schema version" };
  const id = cleanText(raw.id, 96);
  if (!id) return { ok: false, error: "card id is required" };
  if (typeof raw.kind !== "string" || !CARD_KINDS.has(raw.kind)) return { ok: false, error: "invalid card kind" };
  const title = cleanText(raw.title, COMPACT_ACTION_CARD_MAX_TITLE_CHARS);
  if (!title) return { ok: false, error: "card title is required and must be non-secret" };
  const summary = raw.summary === undefined ? undefined : cleanText(raw.summary, COMPACT_ACTION_CARD_MAX_SUMMARY_CHARS);
  if (raw.summary !== undefined && !summary) return { ok: false, error: "card summary contains disallowed content" };
  const statusTone = typeof raw.statusTone === "string" && CARD_TONES.has(raw.statusTone) ? (raw.statusTone as CompactActionCardTone) : undefined;
  const facts: CompactActionFact[] = [];
  if (Array.isArray(raw.facts)) {
    for (const item of raw.facts.slice(0, COMPACT_ACTION_CARD_MAX_FACTS)) {
      if (!isRec(item)) continue;
      const label = cleanText(item.label, COMPACT_ACTION_CARD_MAX_FACT_CHARS);
      const value = cleanText(item.value, COMPACT_ACTION_CARD_MAX_FACT_CHARS);
      if (label && value) facts.push({ label, value });
    }
  }
  if (!Array.isArray(raw.actions)) return { ok: false, error: "card actions must be an array" };
  const actions: CompactActionButton[] = [];
  for (const item of raw.actions.slice(0, COMPACT_ACTION_CARD_MAX_ACTIONS)) {
    if (!isRec(item)) return { ok: false, error: "invalid action button" };
    const btnId = cleanText(item.id, 64);
    const label = cleanText(item.label, COMPACT_ACTION_CARD_MAX_BUTTON_CHARS);
    const intent = validateIntent(item.intent);
    if (!btnId || !label || !intent) return { ok: false, error: "action button missing valid id, label, or intent" };
    const subtitle = cleanText(item.subtitle, COMPACT_ACTION_CARD_MAX_FACT_CHARS);
    const tone = typeof item.tone === "string" && BUTTON_TONES.has(item.tone) ? (item.tone as CompactActionButtonTone) : undefined;
    actions.push({ id: btnId, label, ...(subtitle ? { subtitle } : {}), ...(tone ? { tone } : {}), intent });
  }
  const createdAt = typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) && raw.createdAt > 0 ? raw.createdAt : undefined;
  return {
    ok: true,
    card: {
      version: COMPACT_ACTION_CARD_SCHEMA_VERSION, id, kind: raw.kind as CompactActionCardKind, title,
      ...(summary ? { summary } : {}), ...(statusTone ? { statusTone } : {}),
      ...(facts.length > 0 ? { facts } : {}), actions, ...(createdAt !== undefined ? { createdAt } : {}),
    },
  };
}

/** Builds a compact 1-tap action card for quota exhaustion switching or post-recovery summary. */
export function buildQuotaRecoveryActionCard(opts: {
  id: string; provider: ManagedAccountProvider; deviceId?: string;
  mode: "prompt_switch" | "completed" | "no_available_account";
  targetAccountId?: string; targetLabel?: string; targetRemainPct?: number;
  stuckCount?: number; resumedCount?: number; continuedCount?: number;
  skippedHealthyCount?: number; failedCount?: number; summaryText?: string; createdAt?: number;
}): CompactActionCard {
  const titleBase = managedAccountProviderTitle(opts.provider);
  const summary = opts.summaryText ? opts.summaryText.slice(0, COMPACT_ACTION_CARD_MAX_SUMMARY_CHARS) : undefined;
  const openQuotasIntent: CompactActionIntent = { type: "open_quotas", provider: opts.provider, ...(opts.deviceId ? { deviceId: opts.deviceId } : {}) };
  const facts: CompactActionFact[] = [];
  if (opts.targetLabel) {
    const pct = typeof opts.targetRemainPct === "number" ? `（剩 ${Math.round(opts.targetRemainPct)}%）` : "";
    facts.push({ label: "目标账号", value: `${opts.targetLabel}${pct}` });
  }
  if (opts.mode === "completed") {
    if (typeof opts.resumedCount === "number") facts.push({ label: "重拉会话", value: `${opts.resumedCount} 个` });
    if ((opts.skippedHealthyCount ?? 0) > 0) facts.push({ label: "保护跳过", value: `${opts.skippedHealthyCount} 个运行中` });
    if ((opts.failedCount ?? 0) > 0) facts.push({ label: "未恢复", value: `${opts.failedCount} 个` });
    const actions: CompactActionButton[] = [];
    if ((opts.failedCount ?? 0) > 0) {
      actions.push({ id: "retry-recover", label: "重试受阻会话", tone: "primary", intent: { type: "rpc_recover_stuck", provider: opts.provider, ...(opts.deviceId ? { deviceId: opts.deviceId } : {}), autoContinue: true } });
    }
    actions.push({ id: "open-quotas", label: "查看额度", tone: "secondary", intent: openQuotasIntent });
    return { version: COMPACT_ACTION_CARD_SCHEMA_VERSION, id: opts.id, kind: "quota_recovery", title: `${titleBase} 已换号并续跑`, ...(summary ? { summary } : {}), statusTone: (opts.failedCount ?? 0) > 0 ? "warn" : "ok", ...(facts.length > 0 ? { facts } : {}), actions, ...(opts.createdAt ? { createdAt: opts.createdAt } : {}) };
  }
  if (opts.mode === "no_available_account") {
    return { version: COMPACT_ACTION_CARD_SCHEMA_VERSION, id: opts.id, kind: "quota_recovery", title: `${titleBase} 暂无可用备用账号`, ...(summary ? { summary } : {}), statusTone: "warn", actions: [{ id: "open-quotas", label: "查看额度与重置", tone: "primary", intent: openQuotasIntent }], ...(opts.createdAt ? { createdAt: opts.createdAt } : {}) };
  }
  const stuck = opts.stuckCount ?? 0;
  if (stuck > 0) facts.push({ label: "受阻会话", value: `${stuck} 个` });
  return {
    version: COMPACT_ACTION_CARD_SCHEMA_VERSION, id: opts.id, kind: "quota_recovery", title: `${titleBase} 额度已耗尽`,
    ...(summary ? { summary } : {}), statusTone: "bad", ...(facts.length > 0 ? { facts } : {}),
    actions: [
      { id: "switch-and-recover", label: stuck > 0 ? `换号并续跑 ${stuck} 个` : "一键切高额号", tone: "primary", intent: { type: "rpc_switch_account", provider: opts.provider, ...(opts.deviceId ? { deviceId: opts.deviceId } : {}), ...(opts.targetAccountId ? { accountId: opts.targetAccountId } : {}), recoverStuck: true, autoContinue: true } },
      { id: "open-quotas", label: "查看额度", tone: "secondary", intent: openQuotasIntent },
    ],
    ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
  };
}
