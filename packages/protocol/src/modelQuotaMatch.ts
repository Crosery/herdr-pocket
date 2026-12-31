/**
 * Pure multi-bucket model & harness quota badge matching helpers shared across
 * Desktop, HarmonyOS, Mobile-Web, and Expo Mobile model selectors.
 *
 * Shift-Left invariants:
 * 1. Within a single model bucket (e.g. Claude 5h + 7d windows), effective remaining
 *    quota is `min(windows)` so a tighter time window is respected honestly.
 * 2. Across independent model buckets under one multi-provider harness (e.g. Antigravity
 *    `Gemini` at 81% vs third-party `Claude/GPT` at 0%):
 *    - The currently selected model's top quota badge MUST strictly reflect ONLY the
 *      bucket belonging to the active `(harness, model)` (including `follow_main`
 *      resolved against the main assistant's active ACP harness/model), and NEVER be
 *      poisoned by an unrelated bucket's or unrelated harness's `0%`.
 *    - The harness overview badge MUST reflect the highest available bucket remaining
 *      (`max(buckets)`) so an exhausted third-party bucket never flashes the entire
 *      harness red `余 0%` while usable model buckets remain (only flashing `余 0%`
 *      when every bucket on that harness is exhausted).
 *    - Individual model rows on a multi-bucket harness expose their own bucket badge
 *      so exhausted models (e.g. `Claude/GPT` at `0%`) are still marked clearly per row.
 */

import { canonicalUnifloHarnessId } from "./harnessRegistry.ts";
import { isPrimaryQuotaBar } from "./quotaSummary.ts";

export type QuotaBadgeTone = "ok" | "warn" | "danger";

export interface ModelQuotaBadge {
  label: string;
  tone: QuotaBadgeTone;
}

export interface QuotaBarLike {
  readonly provider?: string;
  readonly label?: string;
  readonly source?: string;
  readonly originProvider?: string;
  readonly focusTier?: "primary" | "secondary";
  readonly note?: string;
  readonly usedPct: number;
}

export interface ActiveModelQuotaSelection {
  readonly executionMode?: "follow_main" | "acp" | "cloud" | "model";
  readonly acpHarness?: string;
  readonly acpModel?: string;
  readonly acpModelLabel?: string;
  readonly mainExecutionMode?: "acp" | "model";
  readonly mainAcpHarness?: string;
  readonly mainAcpModel?: string;
  readonly mainAcpModelLabel?: string;
}

/** Remaining percentage cutoffs matching `CollabBotModelControls` quota pill tones. */
export const MODEL_QUOTA_BADGE_DANGER_PCT = 10;
export const MODEL_QUOTA_BADGE_WARN_PCT = 25;

const AGY_CLAUDE_GPT_MODEL_RE =
  /(?:^|[-_.\s/])(?:claude|anthropic|sonnet|opus|haiku|gpt|openai|codex|o[134])(?:[-_.\s0-9/]|$)/i;
const AGY_SECONDARY_TEXT_RE =
  /(?:claude|anthropic|gpt|openai|3p|third[\s_-]?party)/i;
const AGY_GEMINI_TEXT_RE = /\bgemini\b/i;

function toQuotaBadgeTone(remPct: number): QuotaBadgeTone {
  return remPct <= MODEL_QUOTA_BADGE_DANGER_PCT
    ? "danger"
    : remPct <= MODEL_QUOTA_BADGE_WARN_PCT
      ? "warn"
      : "ok";
}

function formatModelQuotaBadge(remPct: number): ModelQuotaBadge {
  const clamped = Math.max(0, Math.min(100, Math.round(remPct)));
  return {
    label: `余 ${clamped}%`,
    tone: toQuotaBadgeTone(clamped),
  };
}

/** Normalizes any harness ID or quota bar origin/source/provider to the picker harness key. */
export function normalizeQuotaHarnessKey(raw?: string): string {
  const clean = (raw ?? "").trim().toLowerCase();
  if (!clean) return "";
  if (clean.includes("antigravity") || clean === "agy" || clean.startsWith("agy:") || clean.startsWith("agy-")) {
    return "antigravity";
  }
  const canonical = canonicalUnifloHarnessId(clean);
  if (canonical) return canonical;
  if (clean.includes("claude") || clean === "anthropic") return "claude";
  if (clean.includes("codex") || clean === "openai") return "codex";
  if (clean.includes("gemini") || clean === "google") return "gemini";
  return clean;
}

/** Resolves the picker harness key a quota bar belongs to (checking Antigravity origin/source first). */
export function normalizeQuotaBarHarnessKey(bar: QuotaBarLike): string {
  const origin = (bar.originProvider ?? "").trim().toLowerCase();
  const source = (bar.source ?? "").trim().toLowerCase();
  const provider = (bar.provider ?? "").trim().toLowerCase();
  if (
    origin.includes("antigravity") || origin === "agy" ||
    source.includes("antigravity") || source === "agy" ||
    provider.includes("antigravity") || provider === "agy"
  ) {
    return "antigravity";
  }
  return normalizeQuotaHarnessKey(origin || source || provider);
}

/** Classifies a quota bar into an independent model bucket key within its harness. */
export function classifyQuotaBarBucket(harnessKey: string, bar: QuotaBarLike): string {
  if (harnessKey === "antigravity") {
    if (bar.focusTier === "secondary") return "claude_gpt";
    if (bar.focusTier === "primary") return "gemini";
    if (!isPrimaryQuotaBar(bar)) return "claude_gpt";
    const providerLow = (bar.provider ?? "").trim().toLowerCase();
    const labelLow = (bar.label ?? "").trim().toLowerCase();
    if (
      !AGY_GEMINI_TEXT_RE.test(labelLow) &&
      (AGY_SECONDARY_TEXT_RE.test(providerLow) || AGY_SECONDARY_TEXT_RE.test(labelLow))
    ) {
      return "claude_gpt";
    }
    return "gemini";
  }
  return "default";
}

/** Maps a `(harnessId, modelId, modelLabel)` tuple to its independent quota bucket key. */
export function resolveModelBucketKey(
  harnessId?: string,
  modelId?: string,
  modelLabel?: string,
): string {
  const harnessKey = normalizeQuotaHarnessKey(harnessId);
  if (harnessKey === "antigravity") {
    const combined = `${modelId ?? ""} ${modelLabel ?? ""}`.trim();
    if (combined && AGY_CLAUDE_GPT_MODEL_RE.test(combined)) {
      return "claude_gpt";
    }
    return "gemini";
  }
  return "default";
}

/**
 * Aggregates raw quota bars into `harnessKey -> (bucketKey -> effectiveRemainingPct)`.
 * Within each `(harnessKey, bucketKey)`, multiple time windows (`5h`, `7d`, etc.) collapse via `min`.
 */
export function buildHarnessQuotaBucketMap(
  quotas: readonly QuotaBarLike[] | undefined,
): Map<string, Map<string, number>> {
  const byHarness = new Map<string, Map<string, number>>();
  if (!quotas || quotas.length === 0) return byHarness;

  for (const bar of quotas) {
    if (!bar || typeof bar.usedPct !== "number" || !Number.isFinite(bar.usedPct)) continue;
    const harnessKey = normalizeQuotaBarHarnessKey(bar);
    if (!harnessKey) continue;
    const bucketKey = classifyQuotaBarBucket(harnessKey, bar);
    const remPct = Math.max(0, Math.min(100, Math.round(100 - bar.usedPct)));

    let buckets = byHarness.get(harnessKey);
    if (!buckets) {
      buckets = new Map<string, number>();
      byHarness.set(harnessKey, buckets);
    }
    const prev = buckets.get(bucketKey);
    if (prev === undefined || remPct < prev) {
      buckets.set(bucketKey, remPct);
    }
  }

  return byHarness;
}

/**
 * Builds per-harness overview quota badges (`harnessId -> { label, tone }`).
 * - Single-bucket harnesses collapse their time windows (`5h`, `7d`) via `min`.
 * - Multi-bucket harnesses (e.g. Antigravity `gemini` + `claude_gpt`) show the highest
 *   available bucket (`max`) so an exhausted third-party bucket never paints the whole
 *   harness red `余 0%` while usable models remain; only shows `余 0%` when ALL buckets are 0%.
 */
export function buildHarnessOverviewQuotaBadges(
  quotas: readonly QuotaBarLike[] | undefined,
): Record<string, ModelQuotaBadge> {
  const byHarness = buildHarnessQuotaBucketMap(quotas);
  const out: Record<string, ModelQuotaBadge> = {};
  for (const [harnessKey, buckets] of byHarness.entries()) {
    let bestAvailable: number | undefined;
    for (const remPct of buckets.values()) {
      if (bestAvailable === undefined || remPct > bestAvailable) {
        bestAvailable = remPct;
      }
    }
    if (bestAvailable !== undefined) {
      out[harnessKey] = formatModelQuotaBadge(bestAvailable);
    }
  }
  return out;
}

/**
 * Resolves the quota badge strictly for the currently selected model (never falling back
 * to an unrelated bucket's or unrelated harness's `0%`).
 * Returns `null` for cloud HTTP API selections or when the selected bucket has no quota bar.
 */
export function resolveSelectedModelQuotaBadge(
  quotas: readonly QuotaBarLike[] | undefined,
  selection: ActiveModelQuotaSelection | null | undefined,
): ModelQuotaBadge | null {
  if (!selection || !quotas || quotas.length === 0) return null;

  let targetHarness = "";
  let targetModel = "";
  let targetLabel = "";

  if (selection.executionMode === "cloud" || selection.executionMode === "model") {
    return null;
  }
  if (selection.executionMode === "follow_main") {
    if (selection.mainExecutionMode !== "acp" || !selection.mainAcpHarness?.trim()) {
      return null;
    }
    targetHarness = selection.mainAcpHarness;
    targetModel = selection.mainAcpModel ?? "";
    targetLabel = selection.mainAcpModelLabel ?? "";
  } else if (selection.executionMode === "acp" || selection.acpHarness?.trim()) {
    targetHarness = selection.acpHarness ?? "";
    targetModel = selection.acpModel ?? "";
    targetLabel = selection.acpModelLabel ?? "";
  } else {
    return null;
  }

  const harnessKey = normalizeQuotaHarnessKey(targetHarness);
  if (!harnessKey) return null;
  const byHarness = buildHarnessQuotaBucketMap(quotas);
  const buckets = byHarness.get(harnessKey);
  if (!buckets || buckets.size === 0) return null;

  const bucketKey = resolveModelBucketKey(harnessKey, targetModel, targetLabel);
  const exact = buckets.get(bucketKey);
  if (exact !== undefined) return formatModelQuotaBadge(exact);
  const fallback = buckets.get("default");
  return fallback !== undefined ? formatModelQuotaBadge(fallback) : null;
}

/**
 * Resolves an optional per-model row quota badge inside a harness model list.
 * - On single-bucket harnesses (`<= 1` bucket), returns `null` so the header badge suffices.
 * - On multi-bucket harnesses (e.g. Antigravity with `gemini` + `claude_gpt`), returns
 *   the exact bucket badge for each model row (e.g. red `余 0%` on exhausted Claude/GPT
 *   rows and mint `余 81%` on Gemini rows).
 */
export function resolveModelRowQuotaBadge(
  quotas: readonly QuotaBarLike[] | undefined,
  harnessId: string,
  modelId: string,
  modelLabel?: string,
): ModelQuotaBadge | null {
  const harnessKey = normalizeQuotaHarnessKey(harnessId);
  if (!harnessKey) return null;
  const byHarness = buildHarnessQuotaBucketMap(quotas);
  const buckets = byHarness.get(harnessKey);
  if (!buckets || buckets.size < 2) return null;

  const bucketKey = resolveModelBucketKey(harnessKey, modelId, modelLabel);
  const remPct = buckets.get(bucketKey);
  return remPct !== undefined ? formatModelQuotaBadge(remPct) : null;
}
