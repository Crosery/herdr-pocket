/**
 * Shared cross-platform helpers for Assistant proactive inline-prose rendering:
 * 1. Eliminating double-prefix stuttering when an unreferenced lead anchor pill is
 *    prepended to prose that already opens with the same agent handle.
 * 2. Classifying notice visual hierarchy tones (`urgent`, `waiting`, `quiet`, `normal`)
 *    and grouping runs of consecutive routine Tier-0 background notices using the
 *    exact single-source predicate from `assistantUnread.ts`.
 */
import { isActionableUnreadNotice } from "./assistantUnread.ts";
import { deriveMeaningfulDetailLabel } from "./assistantProseHandles.ts";
import { stripModelToolCallMarkup } from "./modelToolMarkup.ts";
import type { AssistantCollapsibleDetail, AssistantTriageTier } from "./assistantTriage.ts";
import type { AssistantItem, Notice } from "./assistantMessages.ts";

/** Maximum concise inline detail rows rendered directly beneath a notice without folding. */
export const MAX_INLINE_DETAIL_ROWS = 3;

const EMPTY_INLINE_DETAIL_FILLER_RE =
  /^(?:无|暂无|无补充|无详情|无额外(?:信息|细节|说明)|正常|一切正常|仍在运行|还在跑|继续运行|运行正常|暂时不用管|不用管|无需(?:操作|介入|处理)|无异常|ok|none|n\/a)$/i;
const MECHANICAL_DETAIL_LABEL_RE = /^(?:细节|要点)\s*\d+$/;
const INLINE_DETAIL_ANCHOR_TOKEN_RE = /\[\[anchor:[^\]]+\]\]/g;
const INLINE_DETAIL_DEDUP_STRIP_RE = /[\s`*_~，。、；：！？,.;:!?·•—–\-（）()「」【】"'/\\]+/g;
const INLINE_DETAIL_OVERLAP_THRESHOLD = 0.78;

/** Minimum visible non-whitespace characters that must survive prefix stripping. */
export const MIN_STRIPPED_PROSE_VISIBLE_CHARS = 4;

/** Minimum length for a candidate anchor prefix or first segment to be stripped. */
const MIN_ANCHOR_PREFIX_CHARS = 2;

/** Legacy 8-codepoint agent handle truncation width used in historical persisted notices. */
const LEGACY_TRUNCATED_HANDLE_CHARS = 8;

/** Minimum consecutive routine Tier-0 background notices required before folding into a quiet group. */
export const QUIET_NOTICE_GROUP_MIN_RUN = 3;

const ASCII_ALNUM_RE = /^[A-Za-z0-9]$/;
const ASCII_WORD_JOIN_RE = /^[A-Za-z0-9_-]$/;
const SEGMENT_SPLIT_RE = /[\s·•/|—–:：,，、]+/;
const LEADING_CONNECTOR_RE = /^[\s:：—–\-，,、]+/;
const PAIRED_HANDLE_WRAPPERS: ReadonlyArray<readonly [string, string]> = [
  ["**", "**"],
  ["`", "`"],
  ["「", "」"],
  ["【", "】"],
];

export type NoticeVisualTone = "urgent" | "waiting" | "quiet" | "normal";

export type QuietNoticeGroupEntry<T extends AssistantItem = AssistantItem> =
  | { kind: "item"; item: T }
  | { kind: "quiet_group"; key: string; items: readonly T[] };

function countVisibleChars(text: string): number {
  let count = 0;
  for (const ch of text) {
    if (!/\s/.test(ch)) count += 1;
  }
  return count;
}

function buildAnchorPrefixCandidates(cleanLabel: string): string[] {
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const trimmed = value.trim();
    if (Array.from(trimmed).length < MIN_ANCHOR_PREFIX_CHARS) return;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(trimmed);
  };

  add(cleanLabel);

  const cps = Array.from(cleanLabel);
  if (cps.length > LEGACY_TRUNCATED_HANDLE_CHARS) {
    add(cps.slice(0, LEGACY_TRUNCATED_HANDLE_CHARS).join(""));
  }

  const parts = cleanLabel.split(SEGMENT_SPLIT_RE).filter(Boolean);
  if (parts.length > 1 && parts[0]) {
    add(parts[0]);
  }

  return candidates;
}

function breaksAsciiCompoundBoundary(candidate: string, afterRaw: string): boolean {
  const lastCandChar = candidate[candidate.length - 1] ?? "";
  const firstAfterChar = afterRaw[0] ?? "";
  if (ASCII_WORD_JOIN_RE.test(lastCandChar) && ASCII_ALNUM_RE.test(firstAfterChar)) {
    return true;
  }
  if (ASCII_ALNUM_RE.test(lastCandChar)) {
    if (firstAfterChar === "_") return true;
    if (
      (firstAfterChar === "-" || firstAfterChar === "." || firstAfterChar === "/") &&
      ASCII_ALNUM_RE.test(afterRaw[1] ?? "")
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strips a redundant leading agent/anchor label from natural prose when the UI already
 * prepends an unreferenced clickable lead anchor pill (`[• <handle> ↗]`).
 *
 * Supports bare leading handles and strictly paired wrappers (`**<h>**`, `` `<h>` ``,
 * `「<h>」`, `【<h>】`), strips only pure punctuation/whitespace connectors immediately
 * following the handle (never meaningful verbs/particles), guards ASCII word/compound/
 * filename/path boundaries, and preserves original prose when fewer than 4 visible chars remain.
 */
export function stripLeadingDuplicateAnchorPrefix(prose: string, leadAnchorLabel: string): string {
  if (!prose || !leadAnchorLabel) return prose;
  const trimmedProse = prose.trimStart();
  const cleanLabel = leadAnchorLabel.replace(/\s+/g, " ").trim();
  if (!trimmedProse || Array.from(cleanLabel).length < MIN_ANCHOR_PREFIX_CHARS) return prose;

  const lowerProse = trimmedProse.toLowerCase();
  const candidates = buildAnchorPrefixCandidates(cleanLabel);

  const wrapper = PAIRED_HANDLE_WRAPPERS.find(([open]) => trimmedProse.startsWith(open));
  if (wrapper) {
    const [open, close] = wrapper;
    for (const candidate of candidates) {
      const wrappedPrefix = `${open}${candidate.toLowerCase()}${close}`;
      if (!lowerProse.startsWith(wrappedPrefix)) continue;
      const afterRaw = trimmedProse.slice(open.length + candidate.length + close.length);
      const stripped = afterRaw.replace(LEADING_CONNECTOR_RE, "");
      return countVisibleChars(stripped) >= MIN_STRIPPED_PROSE_VISIBLE_CHARS ? stripped : prose;
    }
    return prose;
  }

  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const lowerCand = candidate.toLowerCase();
    if (!lowerProse.startsWith(lowerCand)) continue;

    const afterRaw = trimmedProse.slice(candidate.length);
    if (breaksAsciiCompoundBoundary(candidate, afterRaw)) {
      // If the full anchor label itself matched inside a longer word/compound/path
      // (e.g. "AI Real-" vs "AI Real-time", "AI" vs "AI-Agent", "Monitor" vs "Monitor.ts"),
      // stop rather than splitting the label into a shorter sub-token.
      if (i === 0) return prose;
      continue;
    }

    const stripped = afterRaw.replace(LEADING_CONNECTOR_RE, "");
    if (countVisibleChars(stripped) >= MIN_STRIPPED_PROSE_VISIBLE_CHARS) {
      return stripped;
    }
    return prose;
  }

  return prose;
}

function collectMultiWordPrefixes(label: string): string[] {
  const out: string[] = [];
  const wsRe = /\s+/g;
  const breakIndices: number[] = [];
  let m: RegExpExecArray | null;
  while ((m = wsRe.exec(label)) !== null) {
    if (m.index > 0) breakIndices.push(m.index);
  }
  // Keep multi-word prefixes (>= 2 words) from longest to shortest.
  for (let i = breakIndices.length - 1; i >= 1; i -= 1) {
    const prefix = label.slice(0, breakIndices[i]!).trim();
    if (Array.from(prefix).length >= MIN_ANCHOR_PREFIX_CHARS) {
      out.push(prefix);
    }
  }
  return out;
}

/**
 * A stop notice can be just a handle followed immediately by a short, complete
 * sentence. Never retry with a shorter alias after a longer match: that would
 * turn the last word of the handle into part of the message. The single-label
 * helper above deliberately keeps its more conservative four-character rule.
 */
export function stripLeadingDuplicateAnchorPrefixFromCandidates(
  prose: string,
  candidateLabels: readonly (string | null | undefined)[],
): string {
  if (!prose || !candidateLabels.length) return prose;
  const body = prose.trimStart();
  if (!body) return prose;

  const wrapper = PAIRED_HANDLE_WRAPPERS.find(([open]) => body.startsWith(open));
  const [open, close] = wrapper ?? ["", ""];
  const inner = body.slice(open.length);
  let longest = 0;
  for (const raw of candidateLabels) {
    const label = raw?.replace(/\s+/g, " ").trim();
    if (!label || Array.from(label).length < MIN_ANCHOR_PREFIX_CHARS) continue;
    // A prefix of a compound (e.g. a path or a hyphenated name) isn't
    // evidence of an anchor. Do not salvage shorter tokens from it.
    const match = (candidate: string) => {
      const end = candidate.length;
      if (inner.slice(0, end).toLowerCase() !== candidate.toLowerCase()) return false;
      if (wrapper ? !inner.startsWith(close, end) : breaksAsciiCompoundBoundary(candidate, inner.slice(end))) return true;
      longest = Math.max(longest, end);
      return true;
    };
    if (match(label)) continue;
    // Resolve stale live titles, display names and legacy clipped handles
    // together. A complete but shorter alias must not beat a longer prefix.
    for (const prefix of collectMultiWordPrefixes(label)) {
      if (match(prefix)) break;
    }
    for (const alias of buildAnchorPrefixCandidates(label)) {
      if (alias.length > longest) match(alias);
    }
  }
  if (!longest) return prose;
  const suffix = inner.slice(longest + close.length).replace(LEADING_CONNECTOR_RE, "");
  const shortSentence = /^\p{Script=Han}{2}[。！？]\s*$/u.test(suffix);
  return shortSentence || countVisibleChars(suffix) >= MIN_STRIPPED_PROSE_VISIBLE_CHARS ? suffix : prose;
}

/**
 * Resolves the semantic visual hierarchy tone of a proactive notice for Desktop and Mobile:
 * - `"urgent"`: `urgent === true` or `verdict === "failed"`
 * - `"waiting"`: `kind === "blocked"` or `verdict === "decide"`
 * - `"quiet"`: non-urgent Tier-0 routine background notice (`!isActionableUnreadNotice`)
 * - `"normal"`: all other routine Tier >= 1 or reminder notices
 */
export function resolveNoticeVisualTone(
  notice: Notice,
  itemTriageTier?: AssistantTriageTier,
): NoticeVisualTone {
  if (notice.urgent === true || notice.verdict === "failed") return "urgent";
  if (notice.kind === "blocked" || notice.verdict === "decide") return "waiting";
  const tier = itemTriageTier ?? notice.triageTier;
  if (tier === 0 && notice.kind !== "reminder") {
    const probe: AssistantItem = {
      id: notice.id,
      ts: notice.ts,
      role: "notice",
      text: notice.body,
      triageTier: tier,
      notice: { ...notice, acknowledged: false },
    };
    if (!isActionableUnreadNotice(probe)) return "quiet";
  }
  return "normal";
}

/**
 * Returns true if an `AssistantItem` is a routine Tier-0 background monitoring notice
 * eligible for consecutive quiet-group folding.
 *
 * Reuses `isActionableUnreadNotice` as the single source of truth and strictly excludes
 * `reminder`, `blocked`, `decide`, `failed`, `urgent`, `action`, `user`, and `assistant` items.
 */
export function isQuietBackgroundNoticeItem(item: AssistantItem): boolean {
  if (item.role !== "notice") return false;
  if (item.action) return false;
  const notice = item.notice;
  if (!notice) return false;
  if (notice.urgent === true) return false;
  const tier = item.triageTier ?? notice.triageTier;
  if (tier !== 0) return false;
  const kind = notice.kind;
  const verdict = notice.verdict;
  if (kind === "reminder" || kind === "blocked") return false;
  if (verdict === "decide" || verdict === "failed") return false;
  return !isActionableUnreadNotice(item);
}

/**
 * Folds runs of >= 3 consecutive routine Tier-0 background notices into calm reversible
 * `quiet_group` entries while leaving runs of 1-2 items and every actionable/conversation
 * entry untouched in exact chronological order.
 */
export function groupQuietBackgroundNotices<T extends AssistantItem>(
  items: readonly T[],
): ReadonlyArray<QuietNoticeGroupEntry<T>> {
  const result: QuietNoticeGroupEntry<T>[] = [];
  const usedGroupKeys = new Set<string>();

  let i = 0;
  while (i < items.length) {
    const current = items[i]!;
    if (!isQuietBackgroundNoticeItem(current)) {
      result.push({ kind: "item", item: current });
      i += 1;
      continue;
    }

    let j = i + 1;
    while (j < items.length && isQuietBackgroundNoticeItem(items[j]!)) {
      j += 1;
    }

    const runLen = j - i;
    if (runLen >= QUIET_NOTICE_GROUP_MIN_RUN) {
      const baseKey = `quiet-group:${current.id}`;
      const key = usedGroupKeys.has(baseKey) ? `${baseKey}:${i}` : baseKey;
      usedGroupKeys.add(key);
      result.push({
        kind: "quiet_group",
        key,
        items: items.slice(i, j),
      });
    } else {
      for (let k = i; k < j; k += 1) {
        result.push({ kind: "item", item: items[k]! });
      }
    }
    i = j;
  }

  return result;
}

function normalizeInlineDetailDedupText(text: string): string {
  return text
    .replace(INLINE_DETAIL_ANCHOR_TOKEN_RE, " ")
    .replace(INLINE_DETAIL_DEDUP_STRIP_RE, "")
    .toLowerCase();
}

function bigramContainmentRatio(needle: string, haystack: string): number {
  const needleChars = Array.from(needle);
  const hayChars = Array.from(haystack);
  if (needleChars.length < 2 || hayChars.length < 2) return 0;
  const hayBigrams = new Set<string>();
  for (let i = 0; i < hayChars.length - 1; i += 1) {
    hayBigrams.add(`${hayChars[i]!}${hayChars[i + 1]!}`);
  }
  let hits = 0;
  const total = needleChars.length - 1;
  for (let i = 0; i < total; i += 1) {
    if (hayBigrams.has(`${needleChars[i]!}${needleChars[i + 1]!}`)) hits += 1;
  }
  return hits / total;
}

function isRedundantInlineDetail(normSummary: string, normCombined: string, normMain: string): boolean {
  if (!normMain || normMain.length < 4 || normSummary.length < 4) return false;
  if (normMain.includes(normSummary) || normMain.includes(normCombined)) return true;
  if (normSummary.includes(normMain) && normSummary.length <= normMain.length + 6) return true;
  if (normSummary.length >= 8 && normMain.length >= 8) {
    return bigramContainmentRatio(normSummary, normMain) >= INLINE_DETAIL_OVERLAP_THRESHOLD;
  }
  return false;
}

/**
 * Selects genuinely useful, non-redundant detail rows for direct inline rendering (no
 * forced click-to-expand): drops empty filler (while preserving jumpable agent/task rows),
 * drops lines that merely repeat the main prose summary, isolates inter-row deduplication
 * by `targetKind:targetId` for jumpable targets, replaces historical mechanical `细节 N` /
 * `要点 N` labels with natural headings re-indexed after filtering, and caps at `maxItems` (3).
 */
export function selectUsefulInlineDetails(
  rows: readonly AssistantCollapsibleDetail[] | undefined,
  mainProse?: string | null,
  maxItems: number = MAX_INLINE_DETAIL_ROWS,
): AssistantCollapsibleDetail[] {
  if (!rows?.length || maxItems <= 0) return [];
  const normMain = normalizeInlineDetailDedupText(stripModelToolCallMarkup(mainProse ?? ""));
  const kept: AssistantCollapsibleDetail[] = [];
  const seenByBucket = new Map<string, string[]>();

  for (const row of rows) {
    const cleanSummary = stripModelToolCallMarkup(row.summary).trim();
    if (!cleanSummary) continue;
    const trimmedLabel = stripModelToolCallMarkup(row.label).trim();
    const hasJumpTarget =
      (row.targetKind === "agent" || row.targetKind === "task") &&
      Boolean(row.targetId?.trim()) &&
      trimmedLabel.length > 0;
    const fillerProbe = cleanSummary.replace(/[。！!.]+$/g, "").trim();
    if (!hasJumpTarget && EMPTY_INLINE_DETAIL_FILLER_RE.test(fillerProbe)) continue;

    const normSummary = normalizeInlineDetailDedupText(cleanSummary);
    if (!normSummary) continue;
    const normCombined = normalizeInlineDetailDedupText(`${trimmedLabel}${cleanSummary}`);

    if (hasJumpTarget) {
      if (normMain.length >= 4 && normCombined.length >= 4 && normMain.includes(normCombined)) {
        continue;
      }
    } else if (isRedundantInlineDetail(normSummary, normCombined, normMain)) {
      continue;
    }

    const bucketKey = hasJumpTarget ? `${row.targetKind}:${row.targetId!.trim()}` : "";
    const bucket = seenByBucket.get(bucketKey) ?? [];
    if (
      bucket.some(
        (prev) =>
          prev === normSummary ||
          (normSummary.length >= 8 && prev.includes(normSummary)) ||
          (prev.length >= 8 && normSummary.includes(prev)),
      )
    ) {
      continue;
    }

    bucket.push(normSummary);
    seenByBucket.set(bucketKey, bucket);

    if (MECHANICAL_DETAIL_LABEL_RE.test(trimmedLabel)) {
      const derived = deriveMeaningfulDetailLabel(cleanSummary, kept.length);
      kept.push({ ...row, label: derived.label, summary: derived.summary || cleanSummary });
    } else if (cleanSummary !== row.summary || trimmedLabel !== row.label) {
      kept.push({ ...row, label: trimmedLabel || row.label, summary: cleanSummary });
    } else {
      kept.push(row);
    }
    if (kept.length >= maxItems) break;
  }

  return kept;
}

export * from "./assistantProseHandles.ts";
