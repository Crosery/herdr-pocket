/** Classify a markdown-it destination without modifying it. File resolution owns the single URI decode. */
export function markdownImageKind(src: string): "network" | "local" | "raster" | null {
  if (!src || /[\u0000-\u001f\u007f]|%(?:[01][a-f\d]|7f)/i.test(src)) return null;
  if (/^https?:\/\/[^\s/?#\\]+(?:[/?#]|$)/i.test(src)) return "network";
  if (/^data:image\/(?:png|gif|jpe?g|webp|bmp|avif);base64,[a-z0-9+/]+={0,2}$/i.test(src)) return "raster";
  if (/^file:\/\/(?:localhost)?\/(?![\\/])/i.test(src)) return "local";
  if (/^[a-z]:[\\/]/i.test(src)) return "local";
  // Reject schemes hidden by whitespace or URL escaping before passing anything to a host-file renderer.
  const probe = src.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/[\s\u0000-\u001f\u007f]/g, "");
  if (!probe || /^(?:[a-z][a-z\d+.-]*:|[\\/]{2}|#)/i.test(probe)) return null;
  return "local";
}

/** The subset of markdown-it's inline API used by the fallback image rule. */
interface ImageToken {
  content: string;
  attrs: string[][];
  children: ImageToken[];
}
interface InlineState {
  src: string;
  pos: number;
  posMax: number;
  env: unknown;
  push(type: string, tag: string, nesting: number): ImageToken;
  md: {
    helpers: {
      parseLinkLabel: (state: InlineState, start: number, disableNested: boolean) => number;
      parseLinkTitle: (src: string, start: number, max: number) => { ok: boolean; pos: number; str: string };
    };
    inline: { parse: (src: string, md: InlineState["md"], env: unknown, out: ImageToken[]) => void };
    normalizeLink: (src: string) => string;
    validateLink: (src: string) => boolean;
  };
}

/** Only run after CommonMark rejects the image. Code spans and fences never enter this rule. */
function parseExtraImage(state: InlineState, silent: boolean): boolean {
  const { src, pos, posMax, md } = state;
  if (src[pos] !== "!" || src[pos + 1] !== "[") return false;
  const labelEnd = md.helpers.parseLinkLabel(state, pos + 1, false);
  if (labelEnd < 0 || src[labelEnd + 1] !== "(") return false;
  const start = labelEnd + 2;
  let end = start;
  let depth = 0;
  let title: string | undefined;
  let destEnd: number | undefined;
  for (; end < posMax; end++) {
    const ch = src[end];
    if (ch === "\n" || ch === "\r") return false;
    if (ch === "\\" && (src[end + 1] === "(" || src[end + 1] === ")")) {
      end++;
      continue;
    }
    if (depth === 0 && end > start && src[end - 1] === " " && (ch === '"' || ch === "'" || ch === "(")) {
      const parsed = md.helpers.parseLinkTitle(src, end, posMax);
      if (parsed.ok) {
        let close = parsed.pos;
        while (close < posMax && /[ \t]/.test(src[close]!)) close++;
        if (close < posMax && src[close] === ")") {
          title = parsed.str;
          destEnd = end;
          end = close;
          break;
        }
      }
    }
    if (ch === "(") depth++;
    if (ch === ")") {
      if (depth === 0) break;
      depth--;
    }
  }
  if (end >= posMax) return false;
  let raw = src.slice(start, destEnd ?? end).trim();
  if (raw.startsWith("<") && raw.endsWith(">")) raw = raw.slice(1, -1);
  if (/[<>]/.test(raw)) return false;
  if (/^[a-z]:\\/i.test(raw)) raw = raw.replace(/\\/g, "/");
  else raw = raw.replace(/\\([ ()])/g, "$1");
  const href = md.normalizeLink(raw);
  const kind = markdownImageKind(href);
  if (!kind || (kind !== "raster" && !md.validateLink(href))) return false;
  if (!silent) {
    const token = state.push("image", "img", 0);
    token.attrs = [["src", href], ["alt", ""]];
    if (title) token.attrs.push(["title", title]);
    token.content = src.slice(pos + 2, labelEnd);
    token.children = [];
    md.inline.parse(token.content, md, state.env, token.children);
  }
  state.pos = end + 1;
  return true;
}

export function installMarkdownImageRule(parser: {
  inline: { ruler: { after: (after: string, name: string, rule: typeof parseExtraImage) => void } };
}): void {
  parser.inline.ruler.after("image", "pocket_image", parseExtraImage);
}
