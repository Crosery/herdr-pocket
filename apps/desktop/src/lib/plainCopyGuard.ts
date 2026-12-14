import { copyToClipboard, detectPlatform, isTauri } from "./bridge";
import { logger } from "./log";

/**
 * Character threshold at which macOS WKWebView offloads plain-text copy to Tauri's
 * background `write_plain_clipboard` command instead of marshaling synchronously through
 * WebKit's IPC pasteboard bridge.
 */
export const PLAIN_COPY_NATIVE_OFFLOAD_CHARS = 4_096;

/** Latency threshold (ms) above which a `copy` event emits a `perf.copy` warning log. */
export const PLAIN_COPY_SLOW_WARN_MS = 35;

export type PlainCopySource = "input" | "selection";

export type PlainCopyExtraction =
  | { kind: "skip"; reason: "terminal" | "rich" | "password" | "empty" }
  | { kind: "copy"; text: string; source: PlainCopySource };

export interface PlainCopyOutcome {
  handled: boolean;
  reason?: "default_prevented" | "terminal" | "rich" | "password" | "empty";
  source?: PlainCopySource;
  chars?: number;
  offloaded?: boolean;
  elapsedMs?: number;
}

export interface PlainCopyDeps {
  getSelection?: () => Pick<Selection, "isCollapsed" | "rangeCount" | "toString"> | null;
  writeAsync?: (text: string) => Promise<boolean>;
  shouldOffloadNative?: () => boolean;
  now?: () => number;
  onTelemetry?: (data: {
    ms: number;
    chars: number;
    source: PlainCopySource;
    offloaded: boolean;
  }) => void;
}

function isElementLike(v: unknown): v is Element {
  return Boolean(v && typeof v === "object" && "tagName" in v && typeof (v as Element).closest === "function");
}

function isTextControl(v: unknown): v is HTMLInputElement | HTMLTextAreaElement {
  if (!isElementLike(v)) return false;
  const tag = v.tagName.toUpperCase();
  return tag === "TEXTAREA" || tag === "INPUT";
}

function isInsideTerminal(el: Element | null): boolean {
  return Boolean(el && el.closest(".xterm, [data-terminal-surface='1']"));
}

function isInsideRichCopyRegion(el: Element | null): boolean {
  if (!el) return false;
  if (el.closest("[data-rich-copy='true']")) return true;
  const htmlEl = el as HTMLElement;
  if (htmlEl.isContentEditable) return true;
  return Boolean(el.closest("[contenteditable='true'], [contenteditable='']"));
}

function defaultShouldOffloadNative(): boolean {
  return isTauri() && detectPlatform() === "macos";
}

function defaultNow(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

/**
 * Extracts plain text from the active control or DOM selection in O(N) without cloning DOM
 * nodes or computing CSS styles (preventing WKWebView's WebArchive/RTF main-thread stall).
 */
export function extractPlainCopyText(
  target: EventTarget | null,
  activeElement: Element | null,
  selection: Pick<Selection, "isCollapsed" | "rangeCount" | "toString"> | null,
): PlainCopyExtraction {
  const el = isElementLike(target) ? target : activeElement;

  if (isInsideTerminal(el)) {
    return { kind: "skip", reason: "terminal" };
  }

  if (isInsideRichCopyRegion(el)) {
    return { kind: "skip", reason: "rich" };
  }

  if (isTextControl(el)) {
    if (el.tagName.toUpperCase() === "INPUT") {
      const inputType = ((el as HTMLInputElement).type || "text").toLowerCase();
      if (inputType === "password") {
        return { kind: "skip", reason: "password" };
      }
    }
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end <= start) return { kind: "skip", reason: "empty" };
    const slice = el.value.slice(start, end);
    return slice.length > 0
      ? { kind: "copy", text: slice, source: "input" }
      : { kind: "skip", reason: "empty" };
  }

  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return { kind: "skip", reason: "empty" };
  }
  const text = selection.toString();
  if (!text) return { kind: "skip", reason: "empty" };
  return { kind: "copy", text, source: "selection" };
}

/**
 * Handles a DOM `copy` event by writing plain text only, completely bypassing macOS WKWebView's
 * synchronous `WebArchive` / `NSHTMLPboardType` / `NSRTFPboardType` style-tree serialization
 * that causes multi-second freezes across large ChatTimeline / Markdown / FileViewer DOMs.
 */
export function handlePlainCopyEvent(
  event: Pick<ClipboardEvent, "defaultPrevented" | "target" | "clipboardData" | "preventDefault">,
  deps: PlainCopyDeps = {},
): PlainCopyOutcome {
  if (event.defaultPrevented) {
    return { handled: false, reason: "default_prevented" };
  }
  const now = deps.now ?? defaultNow;
  const t0 = now();
  const activeElement = typeof document !== "undefined" ? document.activeElement : null;
  const selection =
    deps.getSelection !== undefined
      ? deps.getSelection()
      : typeof window !== "undefined"
        ? window.getSelection()
        : null;

  const extracted = extractPlainCopyText(event.target, activeElement, selection);
  if (extracted.kind === "skip") {
    return { handled: false, reason: extracted.reason };
  }

  const { text, source } = extracted;
  const offload =
    text.length >= PLAIN_COPY_NATIVE_OFFLOAD_CHARS &&
    (deps.shouldOffloadNative ?? defaultShouldOffloadNative)();
  const writeAsync = deps.writeAsync ?? copyToClipboard;

  event.preventDefault();
  if (offload) {
    void writeAsync(text);
  } else {
    let wroteSync = false;
    try {
      if (event.clipboardData) {
        event.clipboardData.setData("text/plain", text);
        wroteSync = true;
      }
    } catch {
      wroteSync = false;
    }
    if (!wroteSync) {
      void writeAsync(text);
    }
  }

  const elapsedMs = Math.max(0, Math.round((now() - t0) * 100) / 100);
  const telemetry = {
    ms: elapsedMs,
    chars: text.length,
    source,
    offloaded: offload,
  };
  if (deps.onTelemetry) {
    deps.onTelemetry(telemetry);
  } else if (elapsedMs >= PLAIN_COPY_SLOW_WARN_MS) {
    logger.warn("perf.copy", `slow plain copy (${elapsedMs}ms, ${text.length} chars)`, telemetry);
  } else {
    logger.info("perf.copy", `plain copy (${elapsedMs}ms, ${text.length} chars)`, telemetry);
  }

  return {
    handled: true,
    source,
    chars: text.length,
    offloaded: offload,
    elapsedMs,
  };
}

/**
 * Installs a document-level bubble-phase plain-text copy guard so component-specific `onCopy`
 * handlers (such as `WorkbenchView`'s logical select-all and `TerminalSurface`'s xterm copy)
 * run first, while every remaining DOM copy (ChatUI, Assistant, Markdown, popovers, inputs)
 * bypasses WKWebView's rich HTML/WebArchive freeze.
 */
export function installPlainCopyGuard(deps: PlainCopyDeps = {}): () => void {
  if (typeof document === "undefined") return () => {};
  const listener = (event: ClipboardEvent) => {
    handlePlainCopyEvent(event, deps);
  };
  document.addEventListener("copy", listener, false);
  return () => {
    document.removeEventListener("copy", listener, false);
  };
}
