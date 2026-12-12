import { MOBILE_PREVIEW_MAX_EMBEDDED_IMAGE_BYTES, parseHtmlToDocBlocks, type DocPreviewData } from "./filePreview.ts";
import { decodeHtmlEntities } from "./markdownHtml.ts";
import { markdownImageKind } from "./markdownImages.ts";
import { MOBILE_THUMB_CONCURRENCY_PER_HOST, MOBILE_THUMB_RPC_TIMEOUT_MS } from "./mediaReadQueue.ts";

/** Keep a long document from enqueueing unbounded passive reads. The aggregate
 * expansion, including repeats, has the same byte budget as one embedded image. */
export const MOBILE_HTML_IMAGE_LIMIT = 24;
const INLINE_IMAGE_BUDGET = Math.ceil(MOBILE_PREVIEW_MAX_EMBEDDED_IMAGE_BYTES / 3) * 4;
const CONTENT_POLICY = "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'";
// Always precede the file with our policy, even if its head is missing or malformed.
const HEADER = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${CONTENT_POLICY}"><meta name="viewport" content="width=device-width,initial-scale=1"><style>:where(img,video,canvas,svg){max-width:100%}:where(body){overflow-wrap:anywhere}</style>`;

export type HtmlImageResolver = (relativePath: string, signal?: AbortSignal) => Promise<string | null>;
interface PreparedHtml {
  html: string;
  paths: string[];
  slots: { offset: number; path: string; key: "src" | "href" }[];
}

function isRelativeImage(src: string): boolean {
  if (markdownImageKind(src) !== "local") return false;
  try {
    const path = decodeURIComponent(src).trim();
    // The host resolver owns workspace containment and the one actual URI decode.
    return !/^[\\/~#?]|^[a-z][a-z\d+.-]*:|\\/i.test(path) && /\.(?:png|jpe?g|gif|webp|avif|bmp)(?:[?#]|$)/i.test(path);
  } catch {
    return false;
  }
}

/** Preserve page layout and SVG. Native navigation and resource blocks plus the
 * CSP are authoritative. This pass also removes interactive markup and replaces
 * workspace images with inert slots, never giving a path to the WebView. */
export function prepareMobileHtml(raw: string): PreparedHtml {
  const paths = new Set<string>();
  const slots: PreparedHtml["slots"] = [];
  const tag = /<!--|<(!doctype|\/?[a-z][\w:-]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi;
  const attr = /([^\s"'<>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>`=]+)))?/g;
  let html = HEADER;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = tag.exec(raw))) {
    html += raw.slice(cursor, match.index);
    cursor = tag.lastIndex;
    if (match[0] === "<!--") {
      const end = raw.indexOf("-->", cursor);
      cursor = tag.lastIndex = end < 0 ? raw.length : end + 3;
      continue;
    }
    const name = match[1]!.toLowerCase();
    if (name === "script" || name === "iframe" || name === "style") {
      const closing = new RegExp(`</${name}\\s*>`, "ig");
      closing.lastIndex = cursor;
      const end = closing.exec(raw);
      if (name === "style") {
        const media = /\smedia\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'<>`=]+)/i.exec(match[0]);
        html += `<style${media?.[0] ?? ""}>${raw.slice(cursor, end?.index)}</style>`;
      }
      cursor = tag.lastIndex = end ? closing.lastIndex : raw.length;
      continue;
    }
    if (name.startsWith("!") || /^\/?(?:meta|base|link|script|iframe|object|embed|applet|frame|frameset|portal|form|source|track|animate|set|animatetransform|animatemotion)$/.test(name)) continue;
    if (name.startsWith("/")) {
      html += `<${match[1]}>`;
      continue;
    }
    const attrs = match[0].slice(1 + name.length, -1);
    if (name === "input" && /\btype\s*=\s*["']?file\b/i.test(attrs)) continue;
    html += `<${match[1]}`;
    const isImage = name === "img" || name === "image";
    let imageFound = false;
    let field: RegExpExecArray | null;
    while ((field = attr.exec(attrs))) {
      const key = field[1]!.toLowerCase();
      if (/^(?:on|srcset$|srcdoc$|action$|formaction$|autofocus$|contenteditable$|target$|download$|ping$|poster$|background$|manifest$|autoplay$)/.test(key)) continue;
      if (key === "src" || key === "href" || key === "xlink:href") {
        const src = decodeHtmlEntities(field[2] ?? field[3] ?? field[4] ?? "").trim();
        if (name === "use" && /^#[\w:.-]+$/.test(src)) html += ` ${key}="${src}"`;
        if (!isImage || imageFound) continue;
        imageFound = true;
        const sourceAttr = name === "img" ? "src" : "href";
        if (markdownImageKind(src) === "raster") {
          html += ` ${sourceAttr}="${src}"`;
        } else if ((paths.size < MOBILE_HTML_IMAGE_LIMIT || paths.has(src)) && isRelativeImage(src)) {
          paths.add(src);
          slots.push({ offset: html.length, path: src, key: sourceAttr });
        }
        continue;
      }
      html += ` ${field[0]}`;
    }
    if (/^(?:input|select|button|textarea)$/.test(name)) html += " disabled";
    html += attrs.endsWith("/") ? "/>" : ">";
  }
  html += raw.slice(cursor);
  return { html, paths: [...paths], slots };
}

/** Resolve once per distinct path. Show the static page immediately and apply at
 * most one update. A stalled RPC never holds back the rest of the document. */
export async function resolveMobileHtmlImages(
  doc: PreparedHtml,
  resolve: HtmlImageResolver,
  signal: AbortSignal,
  timeoutMs = MOBILE_THUMB_RPC_TIMEOUT_MS,
): Promise<string> {
  if (signal.aborted || !doc.paths.length) return doc.html;
  const controller = new AbortController();
  const stop = () => controller.abort();
  const stopped = new Promise<void>((done) => controller.signal.addEventListener("abort", () => done(), { once: true }));
  signal.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(stop, timeoutMs);
  const images = new Map<string, string>();
  let budget = INLINE_IMAGE_BUDGET;
  const paths = doc.paths.values();
  const worker = async () => {
    for (const path of paths) {
      if (controller.signal.aborted || budget <= 0) return;
      try {
        const uri = await resolve(path, controller.signal);
        if (!controller.signal.aborted && uri && uri.length <= budget && markdownImageKind(uri) === "raster") {
          images.set(path, uri);
          budget -= uri.length;
        }
      } catch {
        // Missing or inaccessible files retain their original alt text.
      }
    }
  };
  try {
    await Promise.race([Promise.all(Array.from({ length: MOBILE_THUMB_CONCURRENCY_PER_HOST }, worker)), stopped]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", stop);
  }
  if (signal.aborted || images.size === 0) return doc.html;
  let html = "";
  let cursor = 0;
  let remaining = INLINE_IMAGE_BUDGET;
  for (const slot of doc.slots) {
    const uri = images.get(slot.path);
    if (!uri || uri.length > remaining) continue;
    html += doc.html.slice(cursor, slot.offset) + ` ${slot.key}="${uri}"`;
    cursor = slot.offset;
    remaining -= uri.length;
  }
  return html + doc.html.slice(cursor);
}

/** The document viewer normally supports external links and images. Keep those
 * capabilities off for previews even if native rendering is unavailable. */
export function mobileHtmlFallback(html: string): DocPreviewData | null {
  try {
    const doc = parseHtmlToDocBlocks(html);
    doc.blocks = doc.blocks.filter((block) => block.kind !== "image" || markdownImageKind(block.src) === "raster");
    for (const block of doc.blocks) {
      if (block.kind === "image") continue;
      if (block.kind === "table") {
        for (const row of block.rows) for (const cell of row) for (const run of cell.runs) delete run.href;
      } else {
        for (const run of block.runs) delete run.href;
      }
    }
    doc.mediaUrls = [];
    return doc;
  } catch {
    return null;
  }
}
