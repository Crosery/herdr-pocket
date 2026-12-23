/**
 * Word-boundary agent handle clipping and meaningful collapsible detail labeling
 * for Assistant proactive notices.
 *
 * Keeps CJK-dominant titles compact (preserving 8-char collision parity) while
 * preventing mid-word Latin chops (e.g. "Colleagu", "AI Real-", "Uniflo F") and
 * replacing mechanical numbered detail labels with natural headings.
 */

/** Maximum code points for CJK-dominant agent handles (preserves legacy 8-char collision disambiguation). */
export const MAX_CJK_HANDLE_CHARS = 8;

/** Maximum code points for Latin/ASCII-word or mixed agent handles clipped at word boundaries. */
export const MAX_ASCII_HANDLE_CHARS = 22;

/** Display width ceiling for whole-word Latin/mixed anchor labels recovered at runtime. */
export const READABLE_ANCHOR_MAX_ASCII_CHARS = 18;

/** Maximum code points allowed for an inline `Label: summary` prefix on a collapsible detail line. */
export const MAX_DETAIL_LABEL_CHARS = 14;

/** Calm, natural fallback labels for detail lines without an explicit `Label: summary` prefix. */
export const FALLBACK_DETAIL_LABELS = ["进展", "详情", "补充", "参考"] as const;

const CJK_CHAR_RE = /\p{Script=Han}/u;
const ASCII_WORD_CHAR_RE = /[A-Za-z0-9]/;
const HANDLE_BOUNDARY_SEP_RE = /[\s\-_/·:,，、;；—–]/;
const TRAILING_DANGLING_PUNCT_RE = /[\s\-_/·:,，、;；—–]+$/;
const TRAILING_TRUNCATION_MARK_RE = /(?:\.{2,}|…)+$/;
const TRAILING_SINGLE_LETTER_ORPHAN_RE = /[\s\-_/·:,，、;；—–]+[A-Za-z]$/;
const DETAIL_BULLET_PREFIX_RE = /^[-*•·]\s+/;
const DETAIL_URL_SCHEME_RE = /^(?:https?|wss?|ftp|file|mailto|ssh)$/i;
const DETAIL_CLOCK_TIME_KEY_RE = /(?:^|[\s[（(])\d{1,2}$/;
const DETAIL_ASCII_PATH_OR_HOST_RE = /^[A-Za-z0-9._/\\-]+$/;
const DETAIL_LABEL_HAS_WORD_RE = /[\p{L}\p{N}]/u;

export interface MeaningfulDetailEntry {
  label: string;
  summary: string;
}

function normalizeSingleLine(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function isCjkDominantHandle(chars: readonly string[]): boolean {
  if (chars.length === 0) return false;
  if (CJK_CHAR_RE.test(chars[0]!)) return true;
  const sampleLen = Math.min(chars.length, MAX_CJK_HANDLE_CHARS);
  let cjkCount = 0;
  for (let i = 0; i < sampleLen; i += 1) {
    if (CJK_CHAR_RE.test(chars[i]!)) cjkCount += 1;
  }
  return cjkCount > Math.floor(sampleLen / 2);
}

function stripTrailingDanglingPunct(text: string): string {
  const cleaned = text.replace(TRAILING_DANGLING_PUNCT_RE, "").trimEnd();
  return cleaned || text;
}

/**
 * Clips an agent title into a readable handle:
 * - CJK-leading or strictly CJK-majority titles (>50% Han in first 8 chars) clip at 8 code points.
 * - Latin/ASCII-word and mixed titles (e.g. "Colleague Communication", "VOD开发 性能压测") budget
 *   up to 22 code points, clip strictly on word/separator boundaries without slicing words mid-token,
 *   strip trailing dangling punctuation, and drop truncated trailing single-letter orphans.
 */
export function clipAgentTitleHandle(
  rawTitle: string,
  maxAsciiChars: number = MAX_ASCII_HANDLE_CHARS,
): string {
  const normalized = normalizeSingleLine(rawTitle);
  if (!normalized) return "";

  const chars = Array.from(normalized);
  if (isCjkDominantHandle(chars)) {
    const clipped = chars.slice(0, MAX_CJK_HANDLE_CHARS).join("").trimEnd();
    return stripTrailingDanglingPunct(clipped);
  }

  const asciiLimit =
    Number.isInteger(maxAsciiChars) && maxAsciiChars > 0 ? maxAsciiChars : MAX_ASCII_HANDLE_CHARS;
  if (chars.length <= asciiLimit) {
    return stripTrailingDanglingPunct(normalized);
  }

  const head = chars.slice(0, asciiLimit);
  const nextChar = chars[asciiLimit]!;
  const lastHeadChar = head[head.length - 1]!;
  const midWordCut = ASCII_WORD_CHAR_RE.test(lastHeadChar) && ASCII_WORD_CHAR_RE.test(nextChar);

  let candidate: string;
  if (midWordCut) {
    let boundaryIdx = -1;
    for (let i = head.length - 1; i >= 0; i -= 1) {
      if (HANDLE_BOUNDARY_SEP_RE.test(head[i]!)) {
        boundaryIdx = i;
        break;
      }
    }
    candidate = boundaryIdx > 0 ? head.slice(0, boundaryIdx).join("") : head.join("");
  } else {
    candidate = head.join("");
  }

  candidate = stripTrailingDanglingPunct(candidate);
  while (TRAILING_SINGLE_LETTER_ORPHAN_RE.test(candidate)) {
    const withoutOrphan = stripTrailingDanglingPunct(
      candidate.replace(TRAILING_SINGLE_LETTER_ORPHAN_RE, ""),
    );
    if (Array.from(withoutOrphan).length < 2) break;
    candidate = withoutOrphan;
  }

  return candidate || head.join("");
}

/**
 * Recovers historically persisted mid-word clipped handles (e.g. `Assistan`, `Colleagu`,
 * `First Pr`, `Uniflo F`, `AI Real-`) when the live store provides `liveAgentTitle`.
 */
export function resolveReadableAnchorLabel(
  rawLabel: string,
  liveAgentTitle?: string | null,
): string {
  const cleanRaw = normalizeSingleLine(rawLabel);
  const cleanLive = normalizeSingleLine(liveAgentTitle ?? "");
  if (!cleanLive) return cleanRaw;
  if (!cleanRaw) return clipAgentTitleHandle(cleanLive, READABLE_ANCHOR_MAX_ASCII_CHARS);

  const rawStem = stripTrailingDanglingPunct(cleanRaw.replace(TRAILING_TRUNCATION_MARK_RE, "").trim());
  const rawStemChars = Array.from(rawStem);
  if (rawStemChars.length < 2) return cleanRaw;
  if (!cleanLive.toLowerCase().startsWith(rawStem.toLowerCase())) return cleanRaw;

  const liveChars = Array.from(cleanLive);
  const hasArtifact = rawStem.length < cleanRaw.length || TRAILING_SINGLE_LETTER_ORPHAN_RE.test(cleanRaw);
  const nextLiveChar = liveChars[rawStemChars.length];
  const lastStemChar = rawStemChars[rawStemChars.length - 1] ?? "";
  const isMidWordCut = Boolean(
    nextLiveChar && ASCII_WORD_CHAR_RE.test(lastStemChar) && ASCII_WORD_CHAR_RE.test(nextLiveChar),
  );
  if (!hasArtifact && rawStemChars.length >= liveChars.length) return cleanRaw;

  const recovered = clipAgentTitleHandle(cleanLive, READABLE_ANCHOR_MAX_ASCII_CHARS);
  if (!recovered) return cleanRaw;
  return hasArtifact || isMidWordCut || Array.from(recovered).length > Array.from(cleanRaw).length
    ? recovered
    : cleanRaw;
}

/** Calm fallback label for detail index when a line carries no natural `Label: summary` prefix. */
export function fallbackDetailLabel(index: number): string {
  const safeIndex = Number.isInteger(index) && index >= 0 ? index : 0;
  return FALLBACK_DETAIL_LABELS[safeIndex] ?? `要点 ${safeIndex + 1}`;
}

/**
 * Derives a natural `{ label, summary }` pair for an assistant collapsible detail line:
 * - Extracts `Label：summary` / `Label: summary` when `Label` is 1..14 code points and not a URL
 *   scheme, clock timestamp (`15:47`), Windows drive path, or `host:port` / `file:line` token.
 * - Falls back to calm positional headings (`进展`, `详情`, `补充`, `参考`, then `要点 N`).
 */
export function deriveMeaningfulDetailLabel(line: string, index: number): MeaningfulDetailEntry {
  const trimmed = line.replace(DETAIL_BULLET_PREFIX_RE, "").trim();
  const fallback = fallbackDetailLabel(index);
  if (!trimmed) {
    return { label: fallback, summary: "" };
  }

  const fullColonIdx = trimmed.indexOf("：");
  const asciiColonIdx = trimmed.indexOf(":");
  let colonIdx = -1;
  if (fullColonIdx >= 0 && asciiColonIdx >= 0) {
    colonIdx = Math.min(fullColonIdx, asciiColonIdx);
  } else {
    colonIdx = fullColonIdx >= 0 ? fullColonIdx : asciiColonIdx;
  }

  if (colonIdx > 0) {
    const colonChar = trimmed[colonIdx]!;
    const rawKey = trimmed.slice(0, colonIdx).trim();
    const afterColonRaw = trimmed.slice(colonIdx + 1);
    const summary = afterColonRaw.trim();
    const keyLen = Array.from(rawKey).length;

    const isUrl =
      colonChar === ":" &&
      (afterColonRaw.startsWith("//") || DETAIL_URL_SCHEME_RE.test(rawKey));
    const isClockTime =
      DETAIL_CLOCK_TIME_KEY_RE.test(rawKey) && /^\d{2}(?:\b|[^\d]|$)/.test(afterColonRaw);
    const isDrivePath =
      colonChar === ":" && /^[A-Za-z]$/.test(rawKey) && /^[\\/]/.test(afterColonRaw);
    const isCodeOrHostPort =
      colonChar === ":" && DETAIL_ASCII_PATH_OR_HOST_RE.test(rawKey) && /^\d/.test(afterColonRaw);

    if (
      !isUrl &&
      !isClockTime &&
      !isDrivePath &&
      !isCodeOrHostPort &&
      keyLen >= 1 &&
      keyLen <= MAX_DETAIL_LABEL_CHARS &&
      DETAIL_LABEL_HAS_WORD_RE.test(rawKey) &&
      summary.length > 0
    ) {
      return { label: rawKey, summary };
    }
  }

  return { label: fallback, summary: trimmed };
}
