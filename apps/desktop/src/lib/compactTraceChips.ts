import { buildMinimalSettledSummary, classifyMinimalTraceAction, type ChatDisplayMode } from "@herdr-pocket/protocol";
import type { ToolStep } from "./chatFold";
import {
  COMPACT_TRACE_MAX_T3_FILE_PILLS,
  type CompactTraceStyle,
  type T3FileDiffPill,
} from "./compactTraceMode";

export interface T3CommandChip {
  key: string;
  label: string;
  title: string;
}

const MAX_COMMAND_CHIP_CHARS = 24;

/**
 * Single source of truth connecting the user's Execution Trace Style (`极简` / `精简流` / `完整`)
 * to the `chatFold` display mode so selecting `极简` (`"t3"`) ALWAYS folds every turn's
 * interleaved reasoning, tool calls, and commands into exactly ONE expandable block.
 */
export function resolveEffectiveChatFoldMode(
  chatDisplayMode: ChatDisplayMode,
  traceStyle: CompactTraceStyle,
): ChatDisplayMode {
  return traceStyle === "t3" ? "compact" : chatDisplayMode;
}

function readCommandString(input: unknown): string {
  if (typeof input === "string") return input.trim();
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const rec = input as Record<string, unknown>;
  for (const key of ["command", "CommandLine", "cmd", "script"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim();
  }
  return "";
}

function compactCommandChipLabel(raw: string): string {
  const cleaned = raw
    .replace(/^\s*(?:cd\s+[^\s;&|]+(?:\s*&&\s*|\s*;\s*))+/i, "")
    .replace(/^echo\s+["']?[^"';&|]*["']?\s*;\s*/i, "")
    .split(/\r?\n|&&|\|\||;|\|/)[0]
    ?.replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "";
  // Strip outer quotes around single quoted command labels.
  const unwrapped =
    (cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))
      ? cleaned.slice(1, -1).trim()
      : cleaned;
  if (!unwrapped) return "";
  return unwrapped.length > MAX_COMMAND_CHIP_CHARS
    ? `${unwrapped.slice(0, MAX_COMMAND_CHIP_CHARS - 1)}…`
    : unwrapped;
}

/**
 * Extracts concise, deduplicated command chips (e.g. `pnpm test`, `git status`) from `run`
 * steps to fill remaining chip slots in minimal grouped cards when fewer than `maxChips`
 * file diff pills exist.
 */
export function extractT3CommandChips(
  tools: readonly ToolStep[],
  maxChips = 2,
): T3CommandChip[] {
  if (maxChips <= 0) return [];
  const seen = new Set<string>();
  const chips: T3CommandChip[] = [];
  for (const step of tools) {
    if (step.category !== "run") continue;
    const rawCmd = readCommandString(step.input) || step.summary || "";
    const label = compactCommandChipLabel(rawCmd);
    if (!label) continue;
    const norm = label.toLowerCase();
    if (seen.has(norm)) continue;
    seen.add(norm);
    chips.push({ key: `${step.id}:${norm}`, label, title: rawCmd.trim() || label });
    if (chips.length >= maxChips) break;
  }
  return chips;
}

export function extractT3SupplementalCommandChips(
  tools: readonly ToolStep[],
  filePills: readonly T3FileDiffPill[],
  maxTotal = COMPACT_TRACE_MAX_T3_FILE_PILLS,
): T3CommandChip[] {
  const remaining = Math.max(0, maxTotal - filePills.length);
  if (remaining <= 0) return [];
  return extractT3CommandChips(tools, Math.min(remaining, filePills.length === 0 ? 2 : 1));
}

export function resolveT3ThinkingSummaryTitle(opts: {
  thoughtCount: number;
  snippet: string;
  headline?: string;
  groupActive: boolean;
}): string {
  const cleanSnippet = opts.snippet.trim();
  if (opts.groupActive) {
    return cleanSnippet ? `思考中… ${cleanSnippet}` : "思考中…";
  }
  if (opts.thoughtCount <= 1) {
    return cleanSnippet ? `思考过程 · ${cleanSnippet}` : "思考过程";
  }
  return opts.headline?.trim() || `思考与分析（${opts.thoughtCount} 段）`;
}

export function resolveT3BarTitle(opts: {
  groupActive: boolean;
  hasActiveStep: boolean;
  activeLabel: string;
  toolNamesAndCategories: ReadonlyArray<{ name: string; category: ToolStep["category"] }>;
  thoughtCount: number;
  noteCount: number;
  failedCount: number;
  snippet: string;
  headline?: string;
  fallbackLead: string;
}): string {
  if (opts.groupActive) {
    return opts.hasActiveStep ? opts.activeLabel : opts.fallbackLead;
  }
  if (opts.toolNamesAndCategories.length > 0) {
    return buildMinimalSettledSummary(
      opts.toolNamesAndCategories.map((t) => classifyMinimalTraceAction(t.name, t.category)),
      { thoughtCount: opts.thoughtCount, failedCount: opts.failedCount },
    );
  }
  if (opts.thoughtCount > 0) {
    return resolveT3ThinkingSummaryTitle({
      thoughtCount: opts.thoughtCount,
      snippet: opts.snippet,
      headline: opts.headline,
      groupActive: false,
    });
  }
  if (opts.noteCount > 0) {
    return opts.headline?.trim() || opts.fallbackLead;
  }
  return opts.headline?.trim() || opts.fallbackLead;
}
