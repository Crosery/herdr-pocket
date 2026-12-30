import { resolveMobileRemoteLink } from "./mobileRemoteLinkRouter.ts";

export function isSourceWebUrl(url: string): boolean {
  return resolveMobileRemoteLink(url).kind === "browser";
}

/** Web-only shortcuts. File references are intentionally left to the host's file viewer. */
export function isQuickWebUrl(url: string): boolean {
  if (!/^https?:\/\/[^/\s]/i.test(url) || /[\s\\\u0000-\u001f\u007f]/.test(url)) return false;
  try {
    const target = new URL(url);
    return !!target.hostname && !target.username && !target.password;
  } catch {
    return false;
  }
}

export interface WebSpan { start: number; end: number; href: string }

export function webSpans(text: string): WebSpan[] {
  if (!text.includes(":") && !text.includes("localhost") && !text.includes("127.")) return [];
  const result: WebSpan[] = [];
  for (const match of text.matchAll(/(?:https?:\/\/|localhost\.?(?=[:/?#]|$)|(?:\d{1,3}\.){3}\d{1,3}(?=[:/?#]|$)|\[[\da-f:.]+\]|(?:[a-z\d-]+\.)+(?:local|lan|internal)(?=:\d)|:(?=\d))[^\s<>"'`\\，。；！？、【】「」“”‘’（）]*/gi)) {
    const start = match.index;
    if (start && /[\w+./:@%-]/.test(text[start - 1]!)) continue;
    // Keep balanced URL path parentheses and IPv6 literals, not prose/Markdown delimiters.
    let round = 0, square = 0, end = match[0].length;
    for (let i = 0; i < match[0].length; i++) {
      const c = match[0][i];
      if (c === "(") round++;
      if (c === "[") square++;
      if ((c === ")" && --round < 0) || (c === "]" && --square < 0) || c === "}") {
        end = i;
        break;
      }
    }
    const href = match[0].slice(0, end).replace(/[.,;:!?]+$/, "");
    if (isSourceWebUrl(href)) result.push({ start, end: start + href.length, href });
  }
  return result;
}

/** Preserve every character (including punctuation) when rendering a mixed command inline. */
export function splitWebText(text: string) {
  const spans = webSpans(text);
  const parts: { text: string; href?: string }[] = [];
  let from = 0;
  for (const { start, end, href } of spans) {
    if (start > from) parts.push({ text: text.slice(from, start) });
    parts.push({ text: href, href });
    from = end;
  }
  if (from < text.length) parts.push({ text: text.slice(from) });
  return parts;
}

const LIST = /^( *)(?:[-+*]|\d{1,9}[.)])[ \t]+(?=\S)/;
const IMAGE_LINE = /^ *(?:\[)?!\[[^\n]*\]\(.+\)/;
const CODE_INDENT = 4; // Markdown's indented-code threshold, not a display margin.

/**
 * A chunk starting after an extracted image can retain its former list indentation.
 * Remove only the detached baseline. Don't flatten nested items, quoted examples,
 * fenced code, or ordinary indented source blocks.
 */
export function normalizeDetachedLists(markdown: string): string {
  if (!/^ {4,}(?:[-+*]|\d{1,9}[.)])[ \t]+\S/m.test(markdown)) return markdown;
  const lines = markdown.split("\n");
  let detached = true;
  let base = 0;
  let fence = "";
  let parentList = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (fence) {
      const closing = line.trim();
      if (closing.startsWith(fence) && [...closing].every(c => c === fence[0])) fence = "";
      continue;
    }
    if (!line.trim()) continue;
    const marker = LIST.exec(line);
    const indent = line.length - line.trimStart().length;
    if (base && indent < base) base = 0;
    const startsDetachedList = !base && detached && marker && marker[1]!.length >= CODE_INDENT;
    if (startsDetachedList) base = marker[1]!.length;
    const normalized = base && line.startsWith(" ".repeat(base)) ? line.slice(base) : line;
    // An ordered continuation such as "2." cannot interrupt the preceding
    // image paragraph. Separate those two blocks, without re-numbering the list.
    lines[i] = startsDetachedList && i > 0 && lines[i - 1]!.trim() ? "\n" + normalized : normalized;
    const opening = /^ {0,3}(`{3,}|~{3,})/.exec(normalized);
    if (opening) fence = opening[1]!;
    if (marker && indent < CODE_INDENT) parentList = true;
    else if (!indent && !IMAGE_LINE.test(line)) parentList = false;
    detached = !parentList && IMAGE_LINE.test(normalized);
  }
  return lines.join("\n");
}
