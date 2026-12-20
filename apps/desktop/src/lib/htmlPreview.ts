import { logger } from "./log";

export type HtmlLocation = { url: string; size?: number };
export type HtmlPreview = { url?: string; size?: number; srcDoc?: string; message?: string };

/**
 * Maximum HTML payload size (`2 MiB`) safe to auto-mount inside an in-process `<iframe className="viewer-html-frame">`.
 * On macOS `WKWebView`, an in-DOM `<iframe>` shares the main window's `com.apple.WebKit.WebContent` process and UI thread;
 * multi-megabyte HTML reports packed with base64 Retina PNGs or thousands of layers trigger recursive
 * `RenderLayerCompositor::computeCompositingRequirements` + synchronous image decoding that stalls the entire app.
 * Above `2 MiB`, `FileViewer` routes the user to the process-isolated Built-in Native Browser child `WKWebView` or system browser.
 */
export const INLINE_HTML_IFRAME_MAX_BYTES = 2 * 1024 * 1024;

/**
 * Hard ceiling (`8 MiB`) above which same-process main-WebContent `<iframe>` mounting is unconditionally disabled
 * (even if an inline override is requested), guaranteeing multi-10MB self-contained reports can never freeze the app.
 */
export const HARD_BLOCK_INLINE_HTML_IFRAME_BYTES = 8 * 1024 * 1024;

export interface InlineHtmlPreviewDecision {
  mode: "hidden" | "inline-iframe" | "heavy-guard";
  byteSize: number | null;
  allowForceInline: boolean;
}

export function resolveInlineHtmlPreviewDecision(opts: {
  isHtml: boolean;
  preview: boolean;
  isTabActive?: boolean;
  byteSize?: number | null;
  forceInline?: boolean;
}): InlineHtmlPreviewDecision {
  const normalizedSize =
    typeof opts.byteSize === "number" && Number.isFinite(opts.byteSize) && opts.byteSize >= 0
      ? opts.byteSize
      : null;
  if (!opts.isHtml || !opts.preview || opts.isTabActive === false) {
    return {
      mode: "hidden",
      byteSize: normalizedSize,
      allowForceInline: normalizedSize === null || normalizedSize <= HARD_BLOCK_INLINE_HTML_IFRAME_BYTES,
    };
  }
  if (normalizedSize !== null && normalizedSize > HARD_BLOCK_INLINE_HTML_IFRAME_BYTES) {
    return {
      mode: "heavy-guard",
      byteSize: normalizedSize,
      allowForceInline: false,
    };
  }
  if (normalizedSize !== null && normalizedSize > INLINE_HTML_IFRAME_MAX_BYTES) {
    if (opts.forceInline) {
      return {
        mode: "inline-iframe",
        byteSize: normalizedSize,
        allowForceInline: true,
      };
    }
    return {
      mode: "heavy-guard",
      byteSize: normalizedSize,
      allowForceInline: true,
    };
  }
  return {
    mode: "inline-iframe",
    byteSize: normalizedSize,
    allowForceInline: true,
  };
}

const LOCAL_FILE_MISSING_RE =
  /\bENOENT\b|no such file|cannot find the file|system cannot find|not\s+found|没有这个文件|找不到|不存在/i;

/** Returns true when a local preview lookup error definitively indicates the file does not exist on disk. */
export function isDefiniteLocalFileMissingError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? "");
  return Boolean(msg && LOCAL_FILE_MISSING_RE.test(msg));
}

/** Only one transport owns a document. Source and editing use a separate, explicit read. */
export async function resolveHtmlPreview(opts: {
  local?: () => Promise<HtmlLocation | null>;
  direct?: HtmlLocation;
  bundle?: () => Promise<{ html: string; title?: string }>;
  register?: (title: string, html: string) => Promise<string | null>;
  /** Optional diagnostic callback invoked whenever local preview lookup fails instead of silently swallowing. */
  onLocalError?: (error: unknown) => void;
  /** When true and `local` misses, falls back to `bundle` (e.g. hostd `smartResolveFile` / `portal.bundleHtml`). */
  fallbackBundleOnLocalMiss?: boolean;
  /** When true and `local` fails with ENOENT / missing file on the same host, fail fast instead of waiting 15s on `portal.bundleHtml`. */
  fastFailLocalMissing?: boolean;
}): Promise<HtmlPreview> {
  const empty = { message: "HTML 文件为空", size: 0 };
  if (opts.local || opts.direct) {
    let target: HtmlLocation | null | undefined;
    let localErr: unknown = null;
    if (opts.local) {
      try {
        target = await opts.local();
      } catch (err) {
        localErr = err;
        logger.warn("files", "htmlPreview.local.failed", {
          error: err instanceof Error ? err.message : String(err),
        });
        opts.onLocalError?.(err);
        target = null;
      }
    } else {
      target = opts.direct;
    }
    if (target) {
      return target.size === 0 ? empty : target;
    }
    if (opts.fastFailLocalMissing && localErr && isDefiniteLocalFileMissingError(localErr)) {
      return { message: "本地 HTML 文件不存在或已被移动，无法预览" };
    }
    if (!opts.fallbackBundleOnLocalMiss || !opts.bundle) {
      return { message: "无法预览本地文件，请用系统默认应用打开" };
    }
    logger.warn("files", "htmlPreview.local.miss.fallback");
  }
  if (!opts.bundle) return { message: "文件所在的 Agent 已离线" };
  try {
    const { html, title } = await opts.bundle();
    if (!html) return empty;
    const url = await opts.register?.(title || "preview.html", html).catch((err) => {
      logger.warn("files", "htmlPreview.register.failed", {
        error: err instanceof Error ? err.message : String(err),
      });
      return null;
    });
    return url ? { url } : { srcDoc: html };
  } catch (error) {
    logger.warn("files", "htmlPreview.bundle.failed", {
      error: error instanceof Error ? error.message : String(error),
    });
    return {
      message:
        error instanceof Error && error.message.includes("上限")
          ? "超过中继预览上限，请用直连或下载查看"
          : "预览失败，请查看源码或下载文件",
    };
  }
}

/** The existing LAN probe budget covers both issuing the ticket and reaching its HTTP port. */
export const DIRECT_PREVIEW_TIMEOUT_MS = 1_500;
export function waitForDirectTicket<T>(request: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    request.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export function isWebHtmlPreview(url: string, origin: string): boolean {
  if (!url.startsWith("blob:") || origin === "null") return false;
  try {
    return new URL(url).origin === origin;
  } catch {
    return false;
  }
}

/** Local file grants and object URLs expire with their issuing process. */
export function omitPreviewLocation(key: string, value: unknown): unknown {
  if (key !== "url" || typeof value !== "string") return value;
  if (
    /^(?:blob:|pocket-local:\/\/localhost\/cap\/|http:\/\/pocket-local\.localhost\/cap\/|http:\/\/127\.0\.0\.1:\d+\/preview\/[a-f0-9]{32}\/document(?:[?#]|$))/i.test(
      value,
    )
  ) {
    return "about:blank";
  }
  return value;
}
