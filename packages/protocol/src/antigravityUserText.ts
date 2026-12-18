/**
 * Shared Antigravity user-request envelope unwrapping, compact-transcript hydration matching,
 * defense-in-depth metadata/skill sanitization, and truncated-echo structural reconciliation.
 *
 * Used identically across `hostd` (`uniflo.ts`), `desktop` (`chatFold.ts`, `chatQueueLogic.ts`),
 * and `mobile` (`chatFold.ts`, `mobileChatDedup.ts`).
 */

/** Matches Antigravity compact-transcript middle truncation markers (`\n<truncated N bytes>\n`). */
export const ANTIGRAVITY_TRUNCATED_RE = /\r?\n[ \t]*<truncated (\d+) bytes>[ \t]*(?:\r?\n|$)/;

const USER_REQUEST_OPEN_TAG = "<USER_REQUEST>";
const USER_REQUEST_CLOSE_TAG = "</USER_REQUEST>";

/** Known Antigravity outer metadata tags that may follow `</USER_REQUEST>` in `USER_INPUT` steps. */
const ANTIGRAVITY_TRAILING_META_TAG_RE =
  /^<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SKILL|PLAN|SYSTEM_MESSAGE|EPHEMERAL_MESSAGE|ENVIRONMENT_CONTEXT|CONTEXT)\b/i;

/** Uppercase ASCII tag names stripped from the trailing edge when matching/sanitizing Antigravity wrappers. */
const TRAILING_USER_SETTINGS_TAGS = ["USER_SETTINGS_CHANGE"] as const;
const TRAILING_OUTER_META_TAGS = ["ADDITIONAL_METADATA", "USER_SETTINGS_CHANGE"] as const;

/** Minimum normalized prefix length required for deterministic truncated-echo matching (zero time windows). */
export const MIN_TRUNCATED_ECHO_PREFIX_NORM_CHARS = 48;

/** Minimum trimmed tail length when verifying a metadata-region tail substring during hydration. */
const MIN_HYDRATION_META_TAIL_MATCH_CHARS = 16;

function equalsAsciiIgnoreCase(s: string, offset: number, upperAscii: string): boolean {
  if (offset < 0 || offset + upperAscii.length > s.length) return false;
  for (let i = 0; i < upperAscii.length; i += 1) {
    let c = s.charCodeAt(offset + i);
    if (c >= 97 && c <= 122) c -= 32; // a-z -> A-Z
    if (c !== upperAscii.charCodeAt(i)) return false;
  }
  return true;
}

function isTagNameBoundaryChar(ch: number): boolean {
  // '>' (62), space (32), tab (9), LF (10), CR (13), '/' (47)
  return ch === 62 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 47;
}

/**
 * Strips consecutive rightmost trailing `<TAG ...>...</TAG>` blocks in O(N) time by matching
 * each trailing closing tag ONLY to the last opening tag before it with no intervening closing
 * tag. Never deletes middle user prose between two blocks and avoids regex backtracking.
 */
function stripTrailingTagBlocks(
  input: string,
  tags: readonly string[],
  requireLineStart: boolean,
): { text: string; stripped: boolean } {
  let cur = input;
  let stripped = false;
  for (;;) {
    const trimmedEnd = cur.trimEnd();
    if (!trimmedEnd.endsWith(">")) break;
    let matchedTag: string | null = null;
    for (const tag of tags) {
      const closeTag = `</${tag}>`;
      if (
        trimmedEnd.length >= closeTag.length &&
        equalsAsciiIgnoreCase(trimmedEnd, trimmedEnd.length - closeTag.length, closeTag)
      ) {
        matchedTag = tag;
        break;
      }
    }
    if (!matchedTag) break;
    const closeTag = `</${matchedTag}>`;
    const openPrefix = `<${matchedTag}`;
    const closeIdx = trimmedEnd.length - closeTag.length;
    let cutIdx = -1;
    for (let i = closeIdx - 1; i >= 0; i -= 1) {
      if (trimmedEnd.charCodeAt(i) !== 60 /* '<' */) continue;
      if (equalsAsciiIgnoreCase(trimmedEnd, i, closeTag)) {
        // Intervening closing tag: trailing closeTag cannot pair past an already-closed block.
        break;
      }
      if (
        equalsAsciiIgnoreCase(trimmedEnd, i, openPrefix) &&
        i + openPrefix.length < closeIdx &&
        isTagNameBoundaryChar(trimmedEnd.charCodeAt(i + openPrefix.length))
      ) {
        const openEnd = trimmedEnd.indexOf(">", i + openPrefix.length);
        if (openEnd < 0 || openEnd >= closeIdx) break;
        if (requireLineStart) {
          let lineStart = i;
          while (
            lineStart > 0 &&
            (trimmedEnd.charCodeAt(lineStart - 1) === 32 || trimmedEnd.charCodeAt(lineStart - 1) === 9)
          ) {
            lineStart -= 1;
          }
          if (
            lineStart > 0 &&
            trimmedEnd.charCodeAt(lineStart - 1) !== 10 &&
            trimmedEnd.charCodeAt(lineStart - 1) !== 13
          ) {
            break;
          }
          cutIdx = lineStart;
        } else {
          cutIdx = i;
        }
        break;
      }
    }
    if (cutIdx < 0) break;
    let next = trimmedEnd.slice(0, cutIdx);
    if (requireLineStart) {
      next = next.trimEnd();
    } else {
      while (next.endsWith("\r\n") || next.endsWith("\n")) {
        next = next.endsWith("\r\n") ? next.slice(0, -2) : next.slice(0, -1);
      }
    }
    if (next === cur) break;
    cur = next;
    stripped = true;
  }
  return { text: cur, stripped };
}

function stripOneEdgeNewline(s: string): string {
  let out = s;
  if (out.startsWith("\r\n")) out = out.slice(2);
  else if (out.startsWith("\n")) out = out.slice(1);
  if (out.endsWith("\r\n")) out = out.slice(0, -2);
  else if (out.endsWith("\n")) out = out.slice(0, -1);
  return out;
}

function stripOneLeadingNewline(s: string): string {
  if (s.startsWith("\r\n")) return s.slice(2);
  if (s.startsWith("\n")) return s.slice(1);
  return s;
}

function stripLeadingUserRequestTag(s: string): string {
  const trimmed = s.trimStart();
  if (!trimmed.startsWith(USER_REQUEST_OPEN_TAG)) return s;
  return stripOneLeadingNewline(trimmed.slice(USER_REQUEST_OPEN_TAG.length));
}

function stripTrailingUserSettingsChanges(s: string): string {
  return stripTrailingTagBlocks(s, TRAILING_USER_SETTINGS_TAGS, false).text;
}

function findOuterUserRequestCloseIndex(trimmedStart: string): number {
  if (!trimmedStart.startsWith(USER_REQUEST_OPEN_TAG)) return -1;
  let searchFrom = trimmedStart.length;
  while (searchFrom >= USER_REQUEST_OPEN_TAG.length) {
    const end = trimmedStart.lastIndexOf(USER_REQUEST_CLOSE_TAG, searchFrom);
    if (end < USER_REQUEST_OPEN_TAG.length) return -1;
    const trailing = trimmedStart.slice(end + USER_REQUEST_CLOSE_TAG.length).trim();
    if (!trailing || ANTIGRAVITY_TRAILING_META_TAG_RE.test(trailing)) {
      return end;
    }
    searchFrom = end - 1;
  }
  return -1;
}

/**
 * Extracts the inner prompt body from Antigravity's outer `<USER_REQUEST>\n...\n</USER_REQUEST>`
 * wrapper in `transcript_full.jsonl` (stripping trailing `<ADDITIONAL_METADATA>`, `<SKILL>`,
 * `<PLAN>`, `<USER_SETTINGS_CHANGE>`, etc., while tolerating literal `</USER_REQUEST>` mentions
 * both inside the user prompt and inside trailing `<SKILL>` instructions).
 */
export function unwrapAntigravityUserRequest(raw: string): string | null {
  const trimmedStart = raw.trimStart();
  const end = findOuterUserRequestCloseIndex(trimmedStart);
  if (end < 0) return null;
  return stripOneEdgeNewline(trimmedStart.slice(USER_REQUEST_OPEN_TAG.length, end));
}

/**
 * Returns true when `tail` after `<truncated N bytes>` contains orphaned Antigravity metadata/skill
 * closing tags that were not opened in `head` (meaning the compact truncation cut crossed
 * `</USER_REQUEST>` into `<ADDITIONAL_METADATA>` / `<SKILL>` / `<PLAN>` / `<USER_SETTINGS_CHANGE>`).
 */
export function hasLeakedAntigravityMetaClosingTag(tail: string, head = ""): boolean {
  if (!tail) return false;
  if (/<\/ADDITIONAL_METADATA>/i.test(tail) && !/<ADDITIONAL_METADATA\b/i.test(head)) return true;
  if (/<\/USER_SETTINGS_CHANGE>/i.test(tail) && !/<USER_SETTINGS_CHANGE\b/i.test(head)) return true;
  for (const tag of ["SKILL", "PLAN"] as const) {
    const closeRe = new RegExp(`</${tag}>`, "i");
    const openRe = new RegExp(`<${tag}\\b`, "i");
    const closeMatch = closeRe.exec(tail);
    if (!closeMatch) continue;
    if (openRe.test(head)) continue;
    const beforeClose = tail.slice(0, closeMatch.index);
    if (!openRe.test(beforeClose)) return true;
  }
  return false;
}

/**
 * Matches a compact middle-truncated Antigravity transcript event (`compactText` + `truncMatch`)
 * against the full `transcript_full.jsonl` field (`fullText`).
 *
 * When `fullText` is a `<USER_REQUEST>...</USER_REQUEST>` envelope, handles both in-body
 * truncation and cross-boundary truncation (where compact truncation dropped `</USER_REQUEST>`
 * and resumed inside `<ADDITIONAL_METADATA>` / `<SKILL>` / `<PLAN>` / `<USER_SETTINGS_CHANGE>`),
 * ALWAYS returning ONLY the clean unwrapped user prompt and rejecting mismatched/tampered text.
 */
export function matchAntigravityHydration(
  compactText: string,
  truncMatch: RegExpExecArray,
  fullText: string | null,
): string | null {
  if (!fullText) return null;
  const head = compactText.slice(0, truncMatch.index);
  const tail = compactText.slice(truncMatch.index + truncMatch[0].length);
  const trimmedHead = head.trim();
  const trimmedTail = tail.trim();

  const fullTrimmedStart = fullText.trimStart();
  const outerCloseIdx = findOuterUserRequestCloseIndex(fullTrimmedStart);
  const unwrapped =
    outerCloseIdx >= 0
      ? stripOneEdgeNewline(fullTrimmedStart.slice(USER_REQUEST_OPEN_TAG.length, outerCloseIdx))
      : null;

  if (unwrapped !== null) {
    // 1. Standard in-body truncation: both head and tail lie inside <USER_REQUEST>.
    if ((!head || unwrapped.startsWith(head)) && (!tail || unwrapped.endsWith(tail))) {
      return unwrapped;
    }
    const trimmedUnwrapped = unwrapped.trim();
    if (
      (!trimmedHead || trimmedUnwrapped.startsWith(trimmedHead)) &&
      (!trimmedTail || trimmedUnwrapped.endsWith(trimmedTail))
    ) {
      return trimmedUnwrapped;
    }

    // 2. Cross-boundary truncation: head starts inside <USER_REQUEST> (or spans past </USER_REQUEST>
    //    for short prompts) while tail landed inside trailing <ADDITIONAL_METADATA>/<SKILL>/<PLAN>/<USER_SETTINGS_CHANGE>.
    const cleanHead = stripLeadingUserRequestTag(head);
    const trimmedCleanHead = cleanHead.trim();
    if (!trimmedCleanHead) return null;

    const fullWithoutOpen = stripOneLeadingNewline(fullTrimmedStart.slice(USER_REQUEST_OPEN_TAG.length));
    const headMatches =
      unwrapped.startsWith(cleanHead) ||
      unwrapped.trimStart().startsWith(cleanHead.trimStart()) ||
      fullWithoutOpen.startsWith(cleanHead) ||
      fullWithoutOpen.trimStart().startsWith(cleanHead.trimStart());
    if (!headMatches) return null;

    if (!trimmedTail) {
      return unwrapped;
    }

    const trailingMeta = fullTrimmedStart.slice(outerCloseIdx + USER_REQUEST_CLOSE_TAG.length);
    const fullWithoutTrailingSettings = stripTrailingUserSettingsChanges(fullWithoutOpen);
    const trailingWithoutSettings = stripTrailingUserSettingsChanges(trailingMeta);
    const tailEndCandidates = [
      fullText,
      fullText.trimEnd(),
      fullWithoutOpen,
      fullWithoutOpen.trimEnd(),
      fullWithoutTrailingSettings,
      fullWithoutTrailingSettings.trimEnd(),
      trailingMeta,
      trailingMeta.trimEnd(),
      trailingWithoutSettings,
      trailingWithoutSettings.trimEnd(),
    ];
    const tailMatchesEnd = tailEndCandidates.some((c) => c.endsWith(tail) || c.endsWith(trimmedTail));
    const tailMatchesTrailingMeta =
      trimmedTail.length >= MIN_HYDRATION_META_TAIL_MATCH_CHARS &&
      (trailingMeta.includes(tail) || trailingMeta.includes(trimmedTail));
    if (tailMatchesEnd || tailMatchesTrailingMeta) {
      return unwrapped;
    }
    return null;
  }

  // Non-<USER_REQUEST> events (assistant_message, reasoning, plain user_message): strict head & tail match.
  if ((!head || fullText.startsWith(head)) && (!tail || fullText.endsWith(tail))) {
    return fullText;
  }
  const trimmedFull = fullText.trim();
  if ((!trimmedHead || trimmedFull.startsWith(trimmedHead)) && (!trimmedTail || trimmedFull.endsWith(trimmedTail))) {
    return trimmedFull;
  }
  return null;
}

export interface SanitizedAntigravityUserText {
  text: string;
  stripped: boolean;
  strippedTruncatedMetaTail: boolean;
}

/**
 * Defense-in-depth sanitizer for Antigravity `user_message` text when `transcript_full.jsonl`
 * is missing/unavailable or when raw `<USER_REQUEST>` / `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>`
 * wrappers arrive on a `user_message` event.
 */
export function sanitizeAntigravityUserMessageText(raw: string): SanitizedAntigravityUserText {
  if (!raw) return { text: raw, stripped: false, strippedTruncatedMetaTail: false };

  // Fast exit when no angle-bracket markers exist at all.
  if (!raw.includes("<")) {
    return { text: raw, stripped: false, strippedTruncatedMetaTail: false };
  }

  // 1. Clean outer `<USER_REQUEST>...</USER_REQUEST>` wrapper (with optional trailing metadata blocks).
  const unwrapped = unwrapAntigravityUserRequest(raw);
  if (unwrapped !== null) {
    return { text: unwrapped, stripped: true, strippedTruncatedMetaTail: false };
  }

  // 2. Unhydrated compact truncation whose tail leaked into `<ADDITIONAL_METADATA>` / `<SKILL>` / `<PLAN>` / `<USER_SETTINGS_CHANGE>`.
  const truncMatch = ANTIGRAVITY_TRUNCATED_RE.exec(raw);
  if (truncMatch) {
    const headRaw = raw.slice(0, truncMatch.index);
    const tailRaw = raw.slice(truncMatch.index + truncMatch[0].length);
    if (hasLeakedAntigravityMetaClosingTag(tailRaw, headRaw)) {
      const headNoOpen = stripLeadingUserRequestTag(headRaw);
      // If a short prompt's compact head ALREADY closed `</USER_REQUEST>` before `<ADDITIONAL_METADATA>`, recover the full prompt cleanly.
      const headCloseIdx = headNoOpen.lastIndexOf(USER_REQUEST_CLOSE_TAG);
      if (headCloseIdx > 0) {
        const afterClose = headNoOpen.slice(headCloseIdx + USER_REQUEST_CLOSE_TAG.length).trim();
        if (!afterClose || ANTIGRAVITY_TRAILING_META_TAG_RE.test(afterClose)) {
          const recovered = headNoOpen.slice(0, headCloseIdx).trimEnd();
          if (recovered) {
            return { text: recovered, stripped: true, strippedTruncatedMetaTail: false };
          }
        }
      }
      const cleanHead = headNoOpen.trimEnd();
      return {
        text: cleanHead ? `${cleanHead}\n…` : "…",
        stripped: true,
        strippedTruncatedMetaTail: true,
      };
    }
  }

  // 3. Trailing outer `<ADDITIONAL_METADATA>...</ADDITIONAL_METADATA>` or `<USER_SETTINGS_CHANGE>...</USER_SETTINGS_CHANGE>` blocks.
  const trailingStripped = stripTrailingTagBlocks(raw, TRAILING_OUTER_META_TAGS, true);
  let cur = trailingStripped.text;
  const stripped = trailingStripped.stripped;
  if (stripped && cur.endsWith(USER_REQUEST_CLOSE_TAG) && cur.trimStart().startsWith(USER_REQUEST_OPEN_TAG)) {
    const inner = unwrapAntigravityUserRequest(cur);
    if (inner !== null) cur = inner;
  }
  return { text: cur, stripped, strippedTruncatedMetaTail: false };
}

function normalizeStructuralText(s: string): string {
  return s
    .replace(/[\s\u200B-\u200D\uFEFF\u2060\u00AD]+/g, "")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
}

/**
 * Deterministic structural matcher for reconciling an optimistic long user send against a
 * persisted `user_message` row that was truncated (`<truncated N bytes>` or trailing `…`) or
 * wrapped with Antigravity metadata/skill blocks.
 *
 * Uses zero time windows and requires a structurally unique normalized prefix
 * (`>= MIN_TRUNCATED_ECHO_PREFIX_NORM_CHARS`) plus explicit truncation/metadata evidence.
 */
export function matchesTruncatedOrExpandedUserEcho(persistedText: string, sentText: string): boolean {
  if (!persistedText || !sentText) return false;
  const sentNorm = normalizeStructuralText(sentText);
  if (sentNorm.length < MIN_TRUNCATED_ECHO_PREFIX_NORM_CHARS) return false;

  const checkDirect = (candidate: string): boolean => {
    const truncMatch = ANTIGRAVITY_TRUNCATED_RE.exec(candidate);
    if (truncMatch) {
      const headRaw = candidate.slice(0, truncMatch.index);
      const tailRaw = candidate.slice(truncMatch.index + truncMatch[0].length);
      const headNorm = normalizeStructuralText(stripLeadingUserRequestTag(headRaw));
      const tailNorm = normalizeStructuralText(tailRaw);
      if (headNorm.length >= MIN_TRUNCATED_ECHO_PREFIX_NORM_CHARS && sentNorm.startsWith(headNorm)) {
        if (!tailNorm || sentNorm.endsWith(tailNorm) || hasLeakedAntigravityMetaClosingTag(tailRaw, headRaw)) {
          return true;
        }
      }
    }

    if (/(?:\r?\n)?…\s*$/.test(candidate)) {
      const prefixNorm = normalizeStructuralText(candidate.replace(/(?:\r?\n)?…\s*$/, ""));
      if (
        prefixNorm.length >= MIN_TRUNCATED_ECHO_PREFIX_NORM_CHARS &&
        sentNorm.length > prefixNorm.length &&
        sentNorm.startsWith(prefixNorm)
      ) {
        return true;
      }
    }
    return false;
  };

  if (checkDirect(persistedText)) return true;

  const sanitized = sanitizeAntigravityUserMessageText(persistedText);
  if (sanitized.stripped) {
    if (normalizeStructuralText(sanitized.text) === sentNorm) return true;
    if (checkDirect(sanitized.text)) return true;
  }
  return false;
}
