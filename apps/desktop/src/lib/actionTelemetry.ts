import { logger, redact } from "./log";
import { markGlobalErrorEventHandled, setActionErrorReporterActive } from "./globalErrorDedup";
import { isBenignMonacoCanceledRejection } from "./monacoCancelGuard";
import { getCurrentPageContext } from "./pageTelemetry";
import { recordClickPaintSample, recordKeyPaintSample } from "./perfTelemetry";

const INTERACTIVE_SELECTOR =
  "button, a, [role='button'], [role='tab'], [role='menuitem'], [role='option'], [role='switch'], [role='checkbox'], summary, .agent-card, .mp-tab, .mp-card-btn";

const SAFE_CHANGE_INPUT_TYPES = new Set(["checkbox", "radio", "range"]);

function sanitizeTelemetryLabel(raw: string, maxLen: number): string {
  const cleaned = redact(raw)
    .replace(/\/home\/[^/\s"'`]+/g, "~")
    .replace(/\b(https?:\/\/)[^/\s@]+@/gi, "$1***@")
    .replace(/\b(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, "jwt***")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, maxLen).trim();
}

function pageContextFields(): Record<string, unknown> {
  const ctx = getCurrentPageContext();
  return {
    l1: ctx.l1,
    ...(ctx.l2 ? { l2: ctx.l2 } : {}),
    ...(ctx.l3 ? { l3: ctx.l3 } : {}),
    pagePath: ctx.pagePath,
  };
}

/**
 * Extracts readable text from an interactive control while excluding `aria-hidden="true"`
 * decorative subtrees (e.g. shimmer sweep overlays or icons), preventing duplicate telemetry labels.
 */
export function extractAccessibleControlText(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      const val = node.nodeValue;
      if (val) parts.push(val);
      return;
    }
    if (node.nodeType === 1) {
      const elem = node as Element;
      if (elem.getAttribute("aria-hidden") === "true") return;
      const children = elem.childNodes;
      for (let i = 0; i < children.length; i += 1) {
        const child = children[i];
        if (child) walk(child);
      }
    }
  };
  walk(el);
  return parts.join("");
}

function safeControlLabel(el: Element): string {
  const tag = el.tagName.toLowerCase();
  if (
    tag === "input" ||
    tag === "textarea" ||
    (el as HTMLElement).isContentEditable ||
    el.closest?.("[data-sensitive='true']")
  ) {
    const attr = el.getAttribute("aria-label") || el.getAttribute("name") || el.getAttribute("data-testid") || tag;
    return sanitizeTelemetryLabel(attr, 48) || tag;
  }
  const aria = el.getAttribute("aria-label") || el.getAttribute("title") || "";
  if (aria.trim()) return sanitizeTelemetryLabel(aria, 48) || tag;
  const raw = extractAccessibleControlText(el);
  return sanitizeTelemetryLabel(raw, 48) || tag;
}

function safeFormLabel(form: Element): string {
  const raw =
    form.getAttribute("aria-label") ||
    form.getAttribute("name") ||
    form.getAttribute("data-testid") ||
    form.id ||
    "form";
  return sanitizeTelemetryLabel(raw, 48) || "form";
}

/**
 * Records a privacy-safe control value change (used by Pocket primitives such as PocketSwitch,
 * PocketCheckbox, and PocketSelect that do not emit native DOM change events).
 */
export function recordControlChange(opts: {
  control: "switch" | "checkbox" | "combobox" | "select";
  label?: string;
  checked?: boolean;
  option?: string;
  id?: string;
}): void {
  const label = sanitizeTelemetryLabel(opts.label || opts.control, 48) || opts.control;
  const option = opts.option ? sanitizeTelemetryLabel(opts.option, 32) || undefined : undefined;
  logger.info("ui.change", `${opts.control}: ${label}`, {
    role: opts.control,
    ...(opts.checked !== undefined ? { checked: opts.checked } : {}),
    ...(option ? { option } : {}),
    ...(opts.id ? { id: sanitizeTelemetryLabel(opts.id, 48) } : {}),
    ...pageContextFields(),
  });
}

/**
 * Installs global capture-phase telemetry for interactive clicks, safe non-text control changes,
 * form submissions, IME/voice composition overflow checks, file drops, and uncaught window/promise
 * errors (never logging sensitive input contents, passwords, tokens, or URL query secrets).
 */
export function installGlobalActionTelemetry(): () => void {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return () => {};
  }

  let compStartedAt = 0;

  const onClick = (ev: MouseEvent) => {
    const rawTarget = ev.target;
    if (typeof Element === "undefined" || !(rawTarget instanceof Element)) return;
    const hit = rawTarget.closest(INTERACTIVE_SELECTOR);
    if (!hit) return;
    const tag = hit.tagName.toLowerCase();
    const role = hit.getAttribute("role") || undefined;
    const label = safeControlLabel(hit);
    const id = hit.id || hit.getAttribute("data-testid") || undefined;
    const actionLabel = `${role ?? tag}: ${label}`;
    logger.info("ui.click", actionLabel, {
      tag,
      ...(role ? { role } : {}),
      ...(id ? { id } : {}),
      ...pageContextFields(),
    });
    if (
      typeof document !== "undefined" &&
      document.visibilityState === "visible" &&
      typeof requestAnimationFrame === "function"
    ) {
      const t0 = typeof performance !== "undefined" ? performance.now() : Date.now();
      requestAnimationFrame(() => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        recordClickPaintSample(now - t0, actionLabel);
      });
    }
  };

  const onChange = (ev: Event) => {
    const rawTarget = ev.target;
    if (typeof Element === "undefined" || !(rawTarget instanceof Element)) return;
    const tag = rawTarget.tagName.toLowerCase();
    if (tag === "textarea" || (rawTarget as HTMLElement).isContentEditable) return;

    const id = rawTarget.id || rawTarget.getAttribute("data-testid") || undefined;

    if (tag === "input") {
      const inputType = (rawTarget.getAttribute("type") || "text").toLowerCase();
      if (!SAFE_CHANGE_INPUT_TYPES.has(inputType)) return;
      const label = safeControlLabel(rawTarget);
      if (inputType === "range") {
        const num = Number((rawTarget as HTMLInputElement).value);
        logger.info("ui.change", `range: ${label}`, {
          tag,
          type: "range",
          ...(Number.isFinite(num) ? { value: num } : {}),
          ...(id ? { id } : {}),
          ...pageContextFields(),
        });
        return;
      }
      const checked = Boolean((rawTarget as HTMLInputElement).checked);
      logger.info("ui.change", `${inputType}: ${label}`, {
        tag,
        type: inputType,
        checked,
        ...(id ? { id } : {}),
        ...pageContextFields(),
      });
      return;
    }

    if (tag === "select") {
      const sel = rawTarget as HTMLSelectElement;
      const label = safeControlLabel(rawTarget);
      const selectedOpt =
        sel.selectedOptions?.[0] ??
        (typeof sel.selectedIndex === "number" && sel.selectedIndex >= 0 ? sel.options?.[sel.selectedIndex] : undefined);
      const option = sanitizeTelemetryLabel(selectedOpt?.label || selectedOpt?.textContent || "", 32) || undefined;
      logger.info("ui.change", `select: ${label}`, {
        tag,
        ...(option ? { option } : {}),
        ...(id ? { id } : {}),
        ...pageContextFields(),
      });
      return;
    }

    const role = rawTarget.getAttribute("role")?.toLowerCase() || "";
    if (role === "switch" || role === "checkbox") {
      const label = safeControlLabel(rawTarget);
      const ariaChecked = rawTarget.getAttribute("aria-checked");
      const checked = ariaChecked === "true" ? true : ariaChecked === "false" ? false : undefined;
      logger.info("ui.change", `${role}: ${label}`, {
        tag,
        role,
        ...(checked !== undefined ? { checked } : {}),
        ...(id ? { id } : {}),
        ...pageContextFields(),
      });
      return;
    }

    if (role === "combobox") {
      const label = safeControlLabel(rawTarget);
      const option =
        sanitizeTelemetryLabel(rawTarget.getAttribute("data-selected-label") || rawTarget.textContent || "", 32) ||
        undefined;
      logger.info("ui.change", `combobox: ${label}`, {
        tag,
        role,
        ...(option ? { option } : {}),
        ...(id ? { id } : {}),
        ...pageContextFields(),
      });
    }
  };

  const onSubmit = (ev: Event) => {
    const rawTarget = ev.target;
    if (typeof Element === "undefined" || !(rawTarget instanceof Element)) return;
    const form = rawTarget.tagName.toLowerCase() === "form" ? rawTarget : rawTarget.closest?.("form");
    if (!form) return;
    const label = safeFormLabel(form);
    const id = form.id || form.getAttribute("data-testid") || undefined;
    logger.info("ui.submit", `form: ${label}`, {
      tag: "form",
      ...(id ? { id } : {}),
      ...pageContextFields(),
    });
  };

  const onCompositionStart = () => {
    compStartedAt = Date.now();
  };

  const onCompositionEnd = (ev: CompositionEvent) => {
    const el = typeof HTMLElement !== "undefined" && ev.target instanceof HTMLElement ? ev.target : null;
    if (el && (el.classList.contains("xterm-helper-textarea") || el.closest(".xterm"))) {
      compStartedAt = 0;
      return;
    }
    const tag = el ? el.tagName.toLowerCase() : "unknown";
    const ms = compStartedAt > 0 ? Math.max(0, Date.now() - compStartedAt) : 0;
    compStartedAt = 0;
    const chars = typeof ev.data === "string" ? ev.data.length : 0;
    const overflowX = el ? Math.max(0, Math.round(el.scrollWidth - el.clientWidth)) : 0;
    const pageCtx = pageContextFields();
    logger.info("ui.ime", "ime.commit", {
      tag,
      ms,
      chars,
      overflowX,
      ...pageCtx,
    });
    if (overflowX > 2) {
      logger.warn("ui.ime", `ime.overflow_x ${tag} (+${overflowX}px)`, {
        tag,
        overflowX,
        chars,
        ...pageCtx,
      });
    }
  };

  const onDrop = (ev: DragEvent) => {
    const files = ev.dataTransfer?.files?.length ?? 0;
    const types = Array.from(ev.dataTransfer?.types ?? []).slice(0, 6).join(",");
    logger.info("ui.drop", "files.dropped", {
      files,
      types: types || undefined,
      ...pageContextFields(),
    });
  };

  const onError = (ev: ErrorEvent) => {
    markGlobalErrorEventHandled(ev);
    const stack = ev.error instanceof Error ? ev.error.stack : undefined;
    logger.error("app.error", ev.message || "window error", {
      file: ev.filename || undefined,
      line: ev.lineno || undefined,
      stack: stack ? stack.slice(0, 320) : undefined,
      ...pageContextFields(),
    });
  };

  const onRejection = (ev: PromiseRejectionEvent) => {
    markGlobalErrorEventHandled(ev);
    const reason = ev.reason;
    if (isBenignMonacoCanceledRejection(reason)) {
      ev.preventDefault();
      return;
    }
    const msg = reason instanceof Error ? reason.message : String(reason ?? "unhandled rejection");
    const stack = reason instanceof Error ? reason.stack : undefined;
    logger.error("app.error", `unhandledrejection: ${msg}`, {
      stack: stack ? stack.slice(0, 320) : undefined,
      ...pageContextFields(),
    });
  };

  document.addEventListener("click", onClick, { capture: true, passive: true });
  document.addEventListener("change", onChange, { capture: true, passive: true });
  document.addEventListener("submit", onSubmit, { capture: true, passive: true });
  const onKeyDown = (ev: KeyboardEvent) => {
    if (
      ev.key === "Meta" ||
      ev.key === "Control" ||
      ev.key === "Shift" ||
      ev.key === "Alt"
    ) {
      return;
    }
    if (
      typeof document === "undefined" ||
      document.visibilityState !== "visible" ||
      typeof requestAnimationFrame !== "function"
    ) {
      return;
    }
    const startMs = performance.now();
    const keyName = `${ev.metaKey ? "Cmd+" : ""}${ev.ctrlKey ? "Ctrl+" : ""}${ev.altKey ? "Alt+" : ""}${ev.key}`;
    requestAnimationFrame(() => {
      recordKeyPaintSample(performance.now() - startMs, keyName);
    });
  };
  document.addEventListener("keydown", onKeyDown, { capture: true, passive: true });
  document.addEventListener("compositionstart", onCompositionStart, { capture: true, passive: true });
  document.addEventListener("compositionend", onCompositionEnd, { capture: true, passive: true });
  document.addEventListener("drop", onDrop, { capture: true, passive: true });
  setActionErrorReporterActive(true);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);

  return () => {
    setActionErrorReporterActive(false);
    document.removeEventListener("click", onClick, { capture: true });
    document.removeEventListener("change", onChange, { capture: true });
    document.removeEventListener("submit", onSubmit, { capture: true });
    document.removeEventListener("keydown", onKeyDown, { capture: true });
    document.removeEventListener("compositionstart", onCompositionStart, { capture: true });
    document.removeEventListener("compositionend", onCompositionEnd, { capture: true });
    document.removeEventListener("drop", onDrop, { capture: true });
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
