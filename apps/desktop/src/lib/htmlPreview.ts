import { logger } from "./log";

export type HtmlLocation = { url: string; size?: number };
export type HtmlPreview = { url?: string; size?: number; srcDoc?: string; message?: string };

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
}): Promise<HtmlPreview> {
  const empty = { message: "HTML 文件为空", size: 0 };
  if (opts.local || opts.direct) {
    let target: HtmlLocation | null | undefined;
    if (opts.local) {
      try {
        target = await opts.local();
      } catch (err) {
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
