export interface MarkdownPrefixSplit {
  /** Completed leading Markdown blocks whose AST cannot be altered by future appended text. */
  stable: string;
  /** Active trailing Markdown block currently receiving streamed tokens. */
  tail: string;
  /** Character index of the `\n` immediately before the blank line separating `stable` and `tail` (0 when unsplit). */
  splitIndex: number;
}

/**
 * Splits a streaming Markdown document at the latest blank line outside any fenced code block
 * (``` or ~~~) so completed historical blocks stay memoized (`===` stable prefix) while only the
 * active trailing block re-parses at 60-120fps.
 *
 * Strictly obeys CommonMark's 0-3 ASCII space fence indentation rule: 4+ spaces or tabs never open
 * or close a fenced code block.
 *
 * Pass `fromOffset` (a previously verified `splitIndex + 1` where no fence was open) to scan only
 * newly streamed bytes in O(delta) per frame.
 */
export function splitStableMarkdownPrefix(text: string, fromOffset = 0): MarkdownPrefixSplit {
  const len = text.length;
  if (len === 0) return { stable: "", tail: "", splitIndex: 0 };

  let pos = fromOffset > 0 && fromOffset < len ? fromOffset : 0;
  let fenceChar = 0; // 0 = none, 96 = '`', 126 = '~'
  let fenceLen = 0;
  let lastSafeSplit = 0;

  while (pos < len) {
    const nl = text.indexOf("\n", pos);
    const lineEnd = nl < 0 ? len : nl;

    // Trim leading horizontal whitespace (spaces / tabs) to classify blank lines.
    let s = pos;
    while (s < lineEnd) {
      const c = text.charCodeAt(s);
      if (c !== 32 && c !== 9) break;
      s += 1;
    }

    // Trim trailing horizontal whitespace & CR.
    let e = lineEnd;
    while (e > s) {
      const c = text.charCodeAt(e - 1);
      if (c !== 32 && c !== 9 && c !== 13) break;
      e -= 1;
    }

    // Per CommonMark: ONLY 0-3 leading ASCII spaces (never tabs, never >= 4 spaces) may open/close a fence.
    let indentSpaces = 0;
    while (pos + indentSpaces < s && indentSpaces < 4 && text.charCodeAt(pos + indentSpaces) === 32) {
      indentSpaces += 1;
    }
    const validFenceIndent = indentSpaces <= 3 && pos + indentSpaces === s;

    if (fenceLen > 0) {
      // Closing fence: 0-3 leading ASCII spaces followed solely by >= fenceLen of fenceChar.
      if (validFenceIndent && e - s >= fenceLen) {
        let allMatch = true;
        for (let k = s; k < e; k += 1) {
          if (text.charCodeAt(k) !== fenceChar) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          fenceChar = 0;
          fenceLen = 0;
        }
      }
    } else if (s === e) {
      // Blank line outside a code fence terminates paragraphs, tables, blockquotes, and wrapped links.
      // Only split when content follows after this blank line and there is a preceding line.
      if (pos > 0 && nl >= 0 && nl + 1 < len) {
        lastSafeSplit = pos - 1;
      }
    } else if (validFenceIndent) {
      const firstCh = text.charCodeAt(s);
      if (firstCh === 96 || firstCh === 126) {
        let run = 0;
        while (s + run < e && text.charCodeAt(s + run) === firstCh) run += 1;
        if (run >= 3) {
          // Per CommonMark: backtick fence info strings cannot contain backticks.
          let validFence = true;
          if (firstCh === 96) {
            for (let k = s + run; k < e; k += 1) {
              if (text.charCodeAt(k) === 96) {
                validFence = false;
                break;
              }
            }
          }
          if (validFence) {
            fenceChar = firstCh;
            fenceLen = run;
          }
        }
      }
    }

    if (nl < 0) break;
    pos = nl + 1;
  }

  if (lastSafeSplit <= 0) {
    return { stable: "", tail: text, splitIndex: 0 };
  }

  const stableEnd = lastSafeSplit > 0 && text.charCodeAt(lastSafeSplit - 1) === 13 ? lastSafeSplit - 1 : lastSafeSplit;
  return {
    stable: text.slice(0, stableEnd),
    tail: text.slice(lastSafeSplit + 1),
    splitIndex: lastSafeSplit,
  };
}

const CONCAT_BOLD_HEADER_RE = /([^\s*])\*\*\*\*(?=[^\s*])/g;

function stripLeadingSignatures(text: string): string {
  const len = text.length;
  if (len < 23 || !text.includes("<")) return text;
  let pos = 0;
  let lower: string | null = null;
  let stripped = false;
  while (pos < len) {
    let ws = pos;
    while (ws < len) {
      const c = text.charCodeAt(ws);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      ws += 1;
    }
    if (ws >= len || text.charCodeAt(ws) !== 60) break;
    if (lower === null) lower = text.toLowerCase();
    if (!lower.startsWith("<signature>", ws)) break;
    const closeIdx = lower.indexOf("</signature>", ws + 11);
    if (closeIdx < 0) break;
    pos = closeIdx + 12;
    while (pos < len) {
      const c = text.charCodeAt(pos);
      if (c !== 32 && c !== 9 && c !== 10 && c !== 13) break;
      pos += 1;
    }
    stripped = true;
  }
  return stripped ? text.slice(pos) : text;
}

function splitConcatenatedBoldLine(line: string, replacement: string): string {
  if (!line.includes("****")) return line;
  if (!line.includes("`")) {
    return line.replace(CONCAT_BOLD_HEADER_RE, replacement);
  }
  const len = line.length;
  let out = "";
  let segStart = 0;
  let i = 0;
  let unclosedRuns: Set<number> | null = null;
  while (i < len) {
    if (line.charCodeAt(i) !== 96) {
      i += 1;
      continue;
    }
    let run = 1;
    while (i + run < len && line.charCodeAt(i + run) === 96) run += 1;
    let closeStart = -1;
    if (!unclosedRuns?.has(run)) {
      let search = i + run;
      while (search < len) {
        const nextTick = line.indexOf("`", search);
        if (nextTick < 0) break;
        let closeRun = 1;
        while (nextTick + closeRun < len && line.charCodeAt(nextTick + closeRun) === 96) closeRun += 1;
        if (closeRun === run) {
          closeStart = nextTick;
          break;
        }
        search = nextTick + closeRun;
      }
    }
    if (closeStart >= 0) {
      if (i > segStart) {
        out += line.slice(segStart, i).replace(CONCAT_BOLD_HEADER_RE, replacement);
      }
      const codeEnd = closeStart + run;
      out += line.slice(i, codeEnd);
      segStart = codeEnd;
      i = codeEnd;
    } else {
      if (!unclosedRuns) unclosedRuns = new Set<number>();
      unclosedRuns.add(run);
      i += run;
    }
  }
  if (segStart < len) {
    out += line.slice(segStart).replace(CONCAT_BOLD_HEADER_RE, replacement);
  }
  return out;
}

/**
 * Normalizes raw reasoning/thinking text before Markdown rendering:
 * - Strips leaked leading `<signature>...</signature>` headers in O(n).
 * - Splits adjacent concatenated Codex summary headers (`**TitleA****TitleB**` -> `**TitleA**\n\n**TitleB**`)
 *   while preserving fenced code blocks (` ``` ` / ` ~~~ `), inline code spans, horizontal rules, and normal prose.
 */
export function normalizeReasoningText(text: string): string {
  if (!text) return "";
  const out = stripLeadingSignatures(text);
  if (!out.includes("****")) return out;
  if (!out.includes("`") && !out.includes("~")) {
    return out.replace(CONCAT_BOLD_HEADER_RE, "$1**\n\n**");
  }

  const len = out.length;
  let pos = 0;
  let fenceChar = 0;
  let fenceLen = 0;
  let changed = false;
  const parts: string[] = [];

  while (pos < len) {
    const nl = out.indexOf("\n", pos);
    const lineEnd = nl < 0 ? len : nl;
    const rawLine = out.slice(pos, lineEnd);

    let s = pos;
    while (s < lineEnd && out.charCodeAt(s) === 32 && s - pos < 4) s += 1;
    let e = lineEnd;
    while (e > s) {
      const c = out.charCodeAt(e - 1);
      if (c !== 32 && c !== 9 && c !== 13) break;
      e -= 1;
    }
    const validFenceIndent = s - pos <= 3 && (s === lineEnd || (out.charCodeAt(s) !== 32 && out.charCodeAt(s) !== 9));

    if (fenceLen > 0) {
      if (validFenceIndent && e - s >= fenceLen) {
        let allMatch = true;
        for (let k = s; k < e; k += 1) {
          if (out.charCodeAt(k) !== fenceChar) {
            allMatch = false;
            break;
          }
        }
        if (allMatch) {
          fenceChar = 0;
          fenceLen = 0;
        }
      }
      parts.push(rawLine);
    } else {
      let openedFence = false;
      if (validFenceIndent && s < e) {
        const firstCh = out.charCodeAt(s);
        if (firstCh === 96 || firstCh === 126) {
          let run = 0;
          while (s + run < e && out.charCodeAt(s + run) === firstCh) run += 1;
          if (run >= 3) {
            let validFence = true;
            if (firstCh === 96) {
              for (let k = s + run; k < e; k += 1) {
                if (out.charCodeAt(k) === 96) {
                  validFence = false;
                  break;
                }
              }
            }
            if (validFence) {
              fenceChar = firstCh;
              fenceLen = run;
              openedFence = true;
            }
          }
        }
      }
      if (openedFence || !rawLine.includes("****")) {
        parts.push(rawLine);
      } else {
        const nextLine = splitConcatenatedBoldLine(rawLine, "$1**\n\n**");
        if (nextLine !== rawLine) changed = true;
        parts.push(nextLine);
      }
    }

    if (nl < 0) break;
    pos = nl + 1;
  }

  if (!changed) return out;
  if (len > 0 && out.charCodeAt(len - 1) === 10) {
    parts.push("");
  }
  return parts.join("\n");
}

function cleanThinkingPreviewSegment(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const noBold = trimmed.includes("**") ? trimmed.replace(/\*\*/g, "").trim() : trimmed;
  if (!noBold) return "";
  return noBold.charCodeAt(0) === 35 ? noBold.replace(/^#+\s+/, "").trim() : noBold;
}

function extractPreviewFromLine(rawLine: string, streaming: boolean): string {
  if (!rawLine) return "";
  if (rawLine.includes("****")) {
    const split = splitConcatenatedBoldLine(rawLine, "$1**\n**");
    if (split !== rawLine) {
      const segs = split.split("\n");
      if (!streaming) {
        for (let i = 0; i < segs.length; i += 1) {
          const clean = cleanThinkingPreviewSegment(segs[i]!);
          if (clean) return clean;
        }
        return "";
      }
      for (let i = segs.length - 1; i >= 0; i -= 1) {
        const clean = cleanThinkingPreviewSegment(segs[i]!);
        if (clean) return clean;
      }
      return "";
    }
  }
  return cleanThinkingPreviewSegment(rawLine);
}

/**
 * Extracts a single-line preview from thinking text in O(line length) without splitting the whole
 * document: strips leading `<signature>`, splits concatenated Codex `****` boundaries, cleans
 * Markdown `#` / `**` tokens, and returns the LATEST non-empty line while actively streaming
 * or the FIRST non-empty line once finalized.
 */
export function extractThinkingPreview(text: string, streaming: boolean): string {
  const cleaned = stripLeadingSignatures(text);
  const len = cleaned.length;
  if (len === 0) return "";

  if (!streaming) {
    let pos = 0;
    while (pos < len) {
      const nl = cleaned.indexOf("\n", pos);
      const end = nl < 0 ? len : nl;
      const line = extractPreviewFromLine(cleaned.slice(pos, end), false);
      if (line) return line;
      if (nl < 0) break;
      pos = nl + 1;
    }
    return "";
  }

  let end = len;
  while (end > 0) {
    const nl = cleaned.lastIndexOf("\n", end - 1);
    const start = nl < 0 ? 0 : nl + 1;
    const line = extractPreviewFromLine(cleaned.slice(start, end), true);
    if (line) return line;
    if (nl < 0) break;
    end = nl;
  }
  return "";
}

export interface CollapsibleToggleState {
  open: boolean;
  userToggled: boolean;
}

/**
 * Syncs a collapsible thinking/activity block with `defaultOpen` changes WITHOUT ever overriding
 * an explicit user expand/collapse across streaming deltas or `partial -> final` transitions.
 */
export function syncCollapsibleDefaultOpen(
  prev: CollapsibleToggleState,
  defaultOpen: boolean,
): CollapsibleToggleState {
  if (prev.userToggled) return prev;
  if (prev.open === defaultOpen) return prev;
  return { open: defaultOpen, userToggled: false };
}

/** Records an explicit user toggle so subsequent streaming updates preserve their choice. */
export function toggleCollapsibleOpen(prev: CollapsibleToggleState): CollapsibleToggleState {
  return { open: !prev.open, userToggled: true };
}
