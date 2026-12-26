/**
 * Pure `writtenSoFar` streaming Markdown normalizer.
 * Auto-closes unclosed fences and trailing-paragraph inline syntax while leaving
 * completed code blocks and earlier paragraphs untouched.
 */

interface FenceState {
  char: "`" | "~";
  len: number;
}

const FENCE_LINE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;

function scanFences(raw: string): { openFence: FenceState | null; lastFenceEnd: number } {
  let openFence: FenceState | null = null;
  let lastFenceEnd = 0;
  let offset = 0;
  const n = raw.length;
  while (offset <= n) {
    let nl = raw.indexOf("\n", offset);
    if (nl < 0) nl = n;
    const rawLine = raw.slice(offset, nl);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const match = FENCE_LINE_RE.exec(line);
    if (!openFence) {
      if (match) {
        const marker = match[2]!;
        const info = match[3] ?? "";
        const ch = marker[0] as "`" | "~";
        if (!(ch === "`" && info.includes("`"))) {
          openFence = { char: ch, len: marker.length };
        }
      }
    } else if (match) {
      const marker = match[2]!;
      const rest = match[3] ?? "";
      if (marker[0] === openFence.char && marker.length >= openFence.len && rest.trim() === "") {
        openFence = null;
        lastFenceEnd = nl < n ? nl + 1 : n;
      }
    }
    if (nl >= n) break;
    offset = nl + 1;
  }
  return { openFence, lastFenceEnd };
}

function findTrailingParagraphStart(raw: string, minOffset: number): number {
  let start = minOffset;
  const re = /\r?\n[ \t]*\r?\n/g;
  re.lastIndex = minOffset;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    start = m.index + m[0].length;
  }
  return start;
}

interface InlineScanResult {
  openBackticks: number;
  openBacktickPos: number;
  lastCodeEnd: number;
}

function scanInlineBackticks(text: string): InlineScanResult {
  let i = 0;
  const n = text.length;
  let openLen = 0;
  let openPos = -1;
  let lastCodeEnd = 0;
  while (i < n) {
    const ch = text[i]!;
    if (ch === "\\" && openLen === 0 && i + 1 < n) {
      i += 2;
      continue;
    }
    if (ch === "`") {
      let run = 1;
      while (i + run < n && text[i + run] === "`") run += 1;
      if (openLen === 0) {
        openLen = run;
        openPos = i;
      } else if (run === openLen) {
        openLen = 0;
        openPos = -1;
        lastCodeEnd = i + run;
      }
      i += run;
      continue;
    }
    i += 1;
  }
  return { openBackticks: openLen, openBacktickPos: openPos, lastCodeEnd };
}

function stripIncompleteTrailingLink(tail: string, safeStart: number): string {
  const head = tail.slice(0, safeStart);
  const rest = tail.slice(safeStart);
  const m = /!?\[([^\]\n]+)\]\([^)\n]*$/.exec(rest);
  if (!m) return tail;
  const isImage = m[0]!.startsWith("!");
  const replacement = isImage ? "" : m[1]!;
  return `${head}${rest.slice(0, m.index)}${replacement}`;
}

type EmphasisMarker = "**" | "~~" | "*";

function isListBulletStar(text: string, idx: number): boolean {
  let lineStart = text.lastIndexOf("\n", idx - 1) + 1;
  while (lineStart < idx && (text[lineStart] === " " || text[lineStart] === "\t")) {
    lineStart += 1;
  }
  if (lineStart !== idx) return false;
  const after = text[idx + 1];
  return after === " " || after === "\t";
}

function closeDanglingInlineEmphasis(tail: string): string {
  const stack: Array<{ marker: EmphasisMarker; idx: number }> = [];
  let i = 0;
  const n = tail.length;
  let inCodeLen = 0;

  while (i < n) {
    const ch = tail[i]!;
    if (ch === "`") {
      let run = 1;
      while (i + run < n && tail[i + run] === "`") run += 1;
      if (inCodeLen === 0) inCodeLen = run;
      else if (run === inCodeLen) inCodeLen = 0;
      i += run;
      continue;
    }
    if (inCodeLen > 0) {
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < n) {
      i += 2;
      continue;
    }
    let marker: EmphasisMarker | null = null;
    if (ch === "*" && tail[i + 1] === "*") {
      marker = "**";
    } else if (ch === "~" && tail[i + 1] === "~") {
      marker = "~~";
    } else if (ch === "*") {
      const prev = i > 0 ? tail[i - 1] : "";
      const next = i + 1 < n ? tail[i + 1] : "";
      if (!isListBulletStar(tail, i) && !(prev === " " && next === " ")) {
        marker = "*";
      }
    }
    if (marker) {
      let existing = -1;
      for (let k = stack.length - 1; k >= 0; k -= 1) {
        if (stack[k]!.marker === marker) { existing = k; break; }
      }
      if (existing >= 0) {
        stack.splice(existing);
      } else {
        stack.push({ marker, idx: i });
      }
      i += marker.length;
      continue;
    }
    i += 1;
  }

  if (stack.length === 0) return tail;

  let out = tail;
  let suffix = "";
  for (let s = stack.length - 1; s >= 0; s -= 1) {
    const entry = stack[s]!;
    const afterStart = entry.idx + entry.marker.length;
    if (out.slice(afterStart).trim().length === 0) {
      out = out.slice(0, entry.idx) + out.slice(afterStart);
    } else {
      suffix += entry.marker;
    }
  }
  return out + suffix;
}

/**
 * Repairs incomplete Markdown tokens at the active streaming tail without mutating
 * completed fenced code blocks or earlier settled paragraphs.
 */
export function closeStreamingMarkdown(raw: string): string {
  if (!raw || !raw.trim()) return raw;

  const { openFence, lastFenceEnd } = scanFences(raw);
  if (openFence) {
    const closing = openFence.char.repeat(openFence.len);
    return raw.endsWith("\n") ? `${raw}${closing}` : `${raw}\n${closing}`;
  }

  const paraStart = findTrailingParagraphStart(raw, lastFenceEnd);
  const prefix = raw.slice(0, paraStart);
  let tail = raw.slice(paraStart);
  if (!tail) return raw;

  const bt = scanInlineBackticks(tail);
  if (bt.openBackticks > 0) {
    const afterOpen = tail.slice(bt.openBacktickPos + bt.openBackticks);
    if (afterOpen.length === 0) {
      return prefix + tail.slice(0, bt.openBacktickPos);
    }
    return prefix + tail + "`".repeat(bt.openBackticks);
  }

  tail = stripIncompleteTrailingLink(tail, bt.lastCodeEnd);
  tail = closeDanglingInlineEmphasis(tail);
  return prefix + tail;
}
