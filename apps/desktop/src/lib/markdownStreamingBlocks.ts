const FENCE_OPEN_RE = /^\s*(`{3,}|~{3,})([^\r\n]*)$/;

export interface FenceMarker {
  char: "`" | "~";
  len: number;
  lang: string;
}

export function matchFenceOpen(line: string): FenceMarker | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[1]!;
  const info = (m[2] ?? "").trim();
  const char = marker[0] as "`" | "~";
  // Per CommonMark: backtick fence info strings cannot contain backticks (prevents inline ```code``` false opens).
  if (char === "`" && info.includes("`")) return null;
  const lang = info ? (info.split(/\s+/)[0] ?? "") : "";
  return { char, len: marker.length, lang };
}

export function isFenceClose(line: string, open: FenceMarker): boolean {
  const trimmed = line.trim();
  if (trimmed.length < open.len) return false;
  for (let i = 0; i < trimmed.length; i += 1) {
    if (trimmed[i] !== open.char) return false;
  }
  return true;
}

/** A block is only immutable once *every* legal suffix starts a new block.
 * Space-only lines in a loose list, a nested quote or indented code are NOT
 * such a boundary. A closing fence itself is mutable until its line ends.
 * Do not try to independently sanitize fragments of raw HTML. */
const CONTAINER = /^(?:[ \t]*([>+*•◦▪‣-]|\d{1,9}[.)])(?:[ \t]|$)| {0,3}>| {4}|\t)/;
const POSSIBLE_CONTINUATION = /^[ \t>+*•◦▪‣\d-]/;
const RAW_TAG = /<(?:[!?/]|(?!https?:\/\/|mailto:)[a-z])/i;

export function sealedMarkdownEnd(text: string, start = 0): number {
  let seal = start;
  let fence: FenceMarker | null = null;
  let loose = false;
  let blank = false;
  let hold = false;
  for (let pos = start; pos < text.length;) {
    const end = text.indexOf("\n", pos);
    const line = text.slice(pos, end === -1 ? text.length : end).replace(/\r$/, "");
    if (line.includes("\r")) return -1;
    if (fence) {
      if (isFenceClose(line, fence)) {
        // A deeply indented closing marker is ambiguous between the block
        // parser and the line preprocessor; leave it with its opening block.
        if (/^(?: {4}|\t)/.test(line)) hold = true;
        fence = null;
        if (!hold && !loose && end !== -1) seal = end + 1;
      }
    } else {
      // A reference definition can retroactively change any earlier link or
      // footnote. Use document semantics, including global footnote numbering.
      if (line.includes("]:")) return -1;
      if (!line.trim()) {
        blank = true;
        if (!loose && !hold && end !== -1) seal = end + 1;
      } else {
        if (!hold && blank && loose && !POSSIBLE_CONTINUATION.test(line)) {
          seal = pos;
          loose = false;
        }
        blank = false;
        fence = matchFenceOpen(line);
        // A list may consume only the indented part of a fence. In that
        // case a delimiter that looks like a close here can be a new opener.
        if (fence ? /^(?: {4}|[ \t]*\t)/.test(line) || (loose && /^ /.test(line)) : RAW_TAG.test(line)) hold = true;
        if (CONTAINER.test(line)) loose = true;
      }
    }
    if (end < 0) break;
    pos = end + 1;
  }
  return seal;
}

export interface HeadingIds {
  has(id: string): boolean;
  add(id: string): void;
}

export interface MarkdownRun<T> {
  readonly previous: MarkdownRun<T> | null;
  readonly offset: number;
  readonly body: T;
}

type Compile<T> = (text: string, ids: HeadingIds, budget: {count: number}, open: boolean) => T;

/** Per mounted message. No global stream keys, history of partial strings, or
 * LRU entries for intermediate tokens. Keep one source for exact append
 * verification: a snapshot replacement must never repaint stale Markdown.
 *
 * Scanning, preprocessing, parsing, sanitization and AST rendering only touch
 * the open block and the delta. The native prefix comparison is separate:
 * callers supply snapshots, not a trustworthy append-only session cursor. */
export function createMarkdownBlocks<T>(compile: Compile<T>) {
  let source = "";
  let frozen: MarkdownRun<T> | null = null;
  let offset = 0;
  let whole = false;
  const ids = new Set<string>();
  const nodes = { count: 0 };
  function reset() {
    frozen = null;
    offset = nodes.count = 0;
    ids.clear();
    whole = false;
  }

  return (text: string, streaming = true) => {
    if (!text.startsWith(source)) reset();
    source = text;
    const end = whole ? -1 : sealedMarkdownEnd(text, offset);
    if (end < 0) {
      if (!whole) reset();
      whole = true;
    } else if (end > offset) {
      const chunk = text.slice(offset, end);
      if (chunk.trim()) {
        const body = compile(chunk, ids, nodes, false);
        frozen = { previous: frozen, offset, body };
      }
      offset = end;
    }

    let tail: T | null = null;
    if (offset < text.length) {
      // Provisional headings see committed slugs without copying them. Their
      // own IDs and node charges expire when this tail changes.
      const draft = new Set<string>();
      const scope = { has: (id: string) => ids.has(id) || draft.has(id), add: (id: string) => draft.add(id) };
      tail = compile(text.slice(offset), scope, { count: nodes.count }, streaming);
    }
    return { frozen, tail, offset };
  };
}
