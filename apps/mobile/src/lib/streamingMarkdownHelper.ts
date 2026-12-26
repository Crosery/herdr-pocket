/**
 * Streaming Markdown stabilizer for Mobile ChatUI.
 *
 * Auto-closes unfinished code fences, inline code spans, inline emphasis tokens,
 * and incomplete link syntax on an active streaming tail so MarkdownIt renders
 * smoothly without raw syntax flicker while leaving balanced documents untouched.
 */

interface FenceState {
  char: "`" | "~";
  len: number;
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;

function matchFenceClose(line: string, fence: FenceState): boolean {
  let i = 0;
  while (i < line.length && i < 3 && line[i] === " ") i += 1;
  let run = 0;
  while (i + run < line.length && line[i + run] === fence.char) run += 1;
  if (run < fence.len) return false;
  let tail = i + run;
  while (tail < line.length && (line[tail] === " " || line[tail] === "\t" || line[tail] === "\r")) {
    tail += 1;
  }
  return tail === line.length;
}

function scanFences(raw: string): { openFence: FenceState | null; lastNonFenceOffset: number } {
  const lines = raw.split("\n");
  let openFence: FenceState | null = null;
  let offset = 0;
  let lastNonFenceOffset = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (openFence) {
      if (matchFenceClose(line, openFence)) {
        openFence = null;
        lastNonFenceOffset = offset + line.length + 1;
      }
    } else {
      const m = FENCE_OPEN_RE.exec(line);
      if (m) {
        const marker = m[1]!;
        const ch = marker[0] as "`" | "~";
        const info = line.slice(m[0].length);
        // CommonMark: backtick fence info strings cannot contain backticks (otherwise it is inline code).
        if (ch !== "`" || !info.includes("`")) {
          openFence = { char: ch, len: marker.length };
        }
      }
    }
    offset += line.length + 1;
  }

  return { openFence, lastNonFenceOffset: Math.min(lastNonFenceOffset, raw.length) };
}

function closeTrailingInlineSyntax(segment: string): string {
  if (!segment) return segment;

  let inlineCodeTickLen = 0;
  const openTokens: Array<"**" | "~~" | "*"> = [];
  let inLinkBracket = false;
  let inLinkParen = false;
  let linkParenDepth = 0;

  let i = 0;
  while (i < segment.length) {
    const ch = segment[i]!;

    // Respect backslash escapes outside inline code.
    if (inlineCodeTickLen === 0 && ch === "\\" && i + 1 < segment.length) {
      i += 2;
      continue;
    }

    // Inline code backtick runs.
    if (ch === "`") {
      let run = 1;
      while (i + run < segment.length && segment[i + run] === "`") run += 1;
      if (inlineCodeTickLen === 0) {
        inlineCodeTickLen = run;
      } else if (inlineCodeTickLen === run) {
        inlineCodeTickLen = 0;
      }
      i += run;
      continue;
    }

    if (inlineCodeTickLen > 0) {
      i += 1;
      continue;
    }

    // Paragraph break resets unclosed inline emphasis and link syntax.
    if (ch === "\n" && segment[i + 1] === "\n") {
      openTokens.length = 0;
      inLinkBracket = false;
      inLinkParen = false;
      linkParenDepth = 0;
      i += 2;
      continue;
    }

    if (inLinkParen) {
      if (ch === "\n") {
        inLinkParen = false;
        linkParenDepth = 0;
      } else if (ch === "(") {
        linkParenDepth += 1;
      } else if (ch === ")") {
        linkParenDepth -= 1;
        if (linkParenDepth <= 0) {
          inLinkParen = false;
          linkParenDepth = 0;
        }
      }
      i += 1;
      continue;
    }

    if (ch === "[") {
      inLinkBracket = true;
      i += 1;
      continue;
    }

    if (ch === "]" && inLinkBracket) {
      inLinkBracket = false;
      if (segment[i + 1] === "(") {
        inLinkParen = true;
        linkParenDepth = 1;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    // Bold (`**`) or italic (`*`). Skip list bullet markers (`* ` at line start).
    if (ch === "*") {
      if (segment[i + 1] === "*") {
        const idx = openTokens.lastIndexOf("**");
        if (idx >= 0) openTokens.splice(idx, 1);
        else openTokens.push("**");
        i += 2;
        continue;
      }
      const prev = i > 0 ? segment[i - 1] : "\n";
      const next = segment[i + 1] ?? "";
      const isBullet = (prev === "\n" || prev === " " || prev === "\t") && (next === " " || next === "\t");
      if (!isBullet) {
        const idx = openTokens.lastIndexOf("*");
        if (idx >= 0) openTokens.splice(idx, 1);
        else openTokens.push("*");
      }
      i += 1;
      continue;
    }

    // Strikethrough (`~~`).
    if (ch === "~" && segment[i + 1] === "~") {
      const idx = openTokens.lastIndexOf("~~");
      if (idx >= 0) openTokens.splice(idx, 1);
      else openTokens.push("~~");
      i += 2;
      continue;
    }

    i += 1;
  }

  let suffix = "";
  if (inlineCodeTickLen > 0) {
    suffix += "`".repeat(inlineCodeTickLen);
  }
  if (inLinkParen) {
    suffix += ")".repeat(Math.max(1, linkParenDepth));
  }
  for (let k = openTokens.length - 1; k >= 0; k -= 1) {
    suffix += openTokens[k]!;
  }
  return suffix ? segment + suffix : segment;
}

/**
 * Returns a render-safe streaming Markdown snapshot by closing unfinished code fences,
 * inline code backticks, incomplete links, and dangling emphasis delimiters on the tail.
 */
export function closeStreamingMarkdown(raw: string): string {
  if (!raw) return raw;
  const { openFence, lastNonFenceOffset } = scanFences(raw);
  if (openFence) {
    const closeLine = openFence.char.repeat(openFence.len);
    return raw.endsWith("\n") ? `${raw}${closeLine}` : `${raw}\n${closeLine}`;
  }
  if (lastNonFenceOffset === 0) {
    return closeTrailingInlineSyntax(raw);
  }
  const head = raw.slice(0, lastNonFenceOffset);
  const tail = raw.slice(lastNonFenceOffset);
  const closedTail = closeTrailingInlineSyntax(tail);
  return closedTail === tail ? raw : head + closedTail;
}
