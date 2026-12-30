import { flushLogsNow, logger, redact } from "./log";
import { markGlobalErrorEventHandled, setActionErrorReporterActive } from "./globalErrorDedup";
import { isBenignMonacoCanceledRejection } from "./monacoCancelGuard";
import { getCurrentPageContext } from "./pageTelemetry";
import { recordClickPaintSample, recordKeyPaintSample } from "./perfTelemetry";

const INTERACTIVE_SELECTOR =
  "button, a, [role='button'], [role='tab'], [role='menuitem'], [role='option'], [role='switch'], [role='checkbox'], summary, .agent-card, .mp-tab, .mp-card-btn";

/** Containers whose visible text may hold user notes, shell commands, messages, or filenames. */
const USER_CONTENT_CONTAINER_SELECTOR =
  "[data-sensitive='true'], [data-user-content='true'], .phone-memo-row, .compact-trace-root, .t3-work-block, .chat-bubble, .bubble-row, .monaco-editor, .xterm";

const SAFE_CHANGE_INPUT_TYPES = new Set(["checkbox", "radio", "range"]);
let corrSeq = 0;

export type UiTelemetryTrigger =
  | "user_click"
  | "user_touch"
  | "user_pen"
  | "user_key"
  | "shortcut"
  | "auto"
  | "remount"
  | "stream"
  | "system";

export type UiTelemetryOutcome = "ok" | "fail" | "cancel" | "triggered";

export interface UiTransitionTelemetryEvent {
  domain: string;
  action: string;
  trigger: UiTelemetryTrigger;
  outcome?: UiTelemetryOutcome;
  prevState?: string | boolean;
  nextState?: string | boolean;
  blockKind?: string;
  mode?: string;
  surface?: string;
  controlId?: string;
  reasonCode?: string;
  corrId?: string;
}

/** Generates a short anonymous correlation ID tying a user gesture to downstream state/disk logs. */
export function createTelemetryCorrId(prefix = "c"): string {
  corrSeq += 1;
  const rand = Math.floor(Math.random() * 0xffff)
    .toString(36)
    .padStart(3, "0");
  return `${prefix.replace(/[^a-z0-9_-]/gi, "").slice(0, 6) || "c"}_${corrSeq.toString(36)}_${rand}`;
}

function sanitizeTelemetryToken(raw: string | undefined, maxLen: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_.:-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, maxLen);
  return cleaned || undefined;
}

/**
 * Records a privacy-safe, unsampled UI/business state transition with anonymous correlation ID.
 * Never accepts or logs raw commands, message bodies, image data, typed text, real paths, or secrets.
 */
export function recordUiTransition(ev: UiTransitionTelemetryEvent): string {
  const corrId = sanitizeTelemetryToken(ev.corrId, 32) ?? createTelemetryCorrId("t");
  const domain = sanitizeTelemetryToken(ev.domain, 24) ?? "ui";
  const action = sanitizeTelemetryToken(ev.action, 40) ?? "transition";
  logger.info(`ui.${domain}`, action, {
    trigger: ev.trigger,
    outcome: ev.outcome ?? "ok",
    corrId,
    ...(ev.prevState !== undefined ? { prevState: typeof ev.prevState === "boolean" ? ev.prevState : sanitizeTelemetryToken(ev.prevState, 24) } : {}),
    ...(ev.nextState !== undefined ? { nextState: typeof ev.nextState === "boolean" ? ev.nextState : sanitizeTelemetryToken(ev.nextState, 24) } : {}),
    ...(ev.blockKind ? { blockKind: sanitizeTelemetryToken(ev.blockKind, 24) } : {}),
    ...(ev.mode ? { mode: sanitizeTelemetryToken(ev.mode, 24) } : {}),
    ...(ev.surface ? { surface: sanitizeTelemetryToken(ev.surface, 24) } : {}),
    ...(ev.controlId ? { controlId: sanitizeTelemetryToken(ev.controlId, 48) } : {}),
    ...(ev.reasonCode ? { reasonCode: sanitizeTelemetryToken(ev.reasonCode, 32) } : {}),
    ...pageContextFields(),
  });
  return corrId;
}

/** Records an anonymous collapsible execution/thinking block state transition (zero text/command/id copy). */
export function recordTraceBlockStateChange(opts: {
  blockKind: string;
  mode: string;
  surface: string;
  prevOpen: boolean;
  nextOpen: boolean;
  trigger: UiTelemetryTrigger;
  outcome?: UiTelemetryOutcome;
  corrId?: string;
}): string {
  return recordUiTransition({
    domain: "trace",
    action: "state",
    trigger: opts.trigger,
    outcome: opts.outcome ?? "ok",
    prevState: opts.prevOpen,
    nextState: opts.nextOpen,
    blockKind: opts.blockKind,
    mode: opts.mode,
    surface: opts.surface,
    corrId: opts.corrId,
  });
}

/** Records an app visibility/background/refresh/unload lifecycle transition and flushes on leave. */
export function recordLifecycleEvent(
  phase: "boot" | "visible" | "hidden" | "pagehide" | "beforeunload" | "pageshow_restore",
  corrId?: string,
): string {
  const id = recordUiTransition({
    domain: "lifecycle",
    action: phase,
    trigger: "system",
    outcome: "ok",
    corrId,
  });
  if (phase === "hidden" || phase === "pagehide" || phase === "beforeunload") {
    flushLogsNow();
  }
  return id;
}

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
  const explicitId = el.getAttribute("data-telemetry-id") || el.getAttribute("data-testid") || el.id || "";
  if (
    (tag === "input" && !SAFE_CHANGE_INPUT_TYPES.has((el.getAttribute("type") || "text").toLowerCase())) ||
    tag === "textarea" ||
    (el as HTMLElement).isContentEditable ||
    el.closest?.(USER_CONTENT_CONTAINER_SELECTOR)
  ) {
    // Inside user-content/command/memo/trace areas: NEVER copy visible text or commands.
    const safeId = sanitizeTelemetryToken(explicitId || el.getAttribute("role") || tag, 48);
    return safeId || tag;
  }
  if (explicitId) return sanitizeTelemetryToken(explicitId, 48) || tag;
  const aria = el.getAttribute("aria-label") || el.getAttribute("title") || "";
  if (aria.trim()) return sanitizeTelemetryLabel(aria, 36) || tag;
  const raw = extractAccessibleControlText(el);
  return sanitizeTelemetryLabel(raw, 32) || tag;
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
  let lastPointerType: "mouse" | "touch" | "pen" = "mouse";
  let lastPointerAt = 0;

  const onPointerDown = (ev: PointerEvent) => {
    const pt = ev.pointerType;
    lastPointerType = pt === "touch" || pt === "pen" ? pt : "mouse";
    lastPointerAt = Date.now();
  };

  const onClick = (ev: MouseEvent) => {
    const rawTarget = ev.target;
    if (typeof Element === "undefined" || !(rawTarget instanceof Element)) return;
    const hit = rawTarget.closest(INTERACTIVE_SELECTOR);
    if (!hit) return;
    const tag = hit.tagName.toLowerCase();
    const role = hit.getAttribute("role") || undefined;
    const label = safeControlLabel(hit);
    const id = hit.getAttribute("data-telemetry-id") || hit.getAttribute("data-testid") || hit.id || undefined;
    const ariaExpanded = hit.getAttribute("aria-expanded");
    const isKeyboard = ev.detail === 0;
    const inputSource: UiTelemetryTrigger = isKeyboard
      ? "user_key"
      : Date.now() - lastPointerAt < 1_500 && lastPointerType === "touch"
        ? "user_touch"
        : Date.now() - lastPointerAt < 1_500 && lastPointerType === "pen"
          ? "user_pen"
          : "user_click";
    const corrId = createTelemetryCorrId("clk");
    const actionLabel = `${role ?? tag}: ${label}`;
    logger.info("ui.click", actionLabel, {
      tag,
      inputSource,
      trigger: inputSource,
      outcome: "triggered",
      corrId,
      ...(role ? { role } : {}),
      ...(id ? { id: sanitizeTelemetryToken(id, 48) } : {}),
      ...(ariaExpanded === "true" || ariaExpanded === "false" ? { prevExpanded: ariaExpanded === "true" } : {}),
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

  document.addEventListener("pointerdown", onPointerDown, { capture: true, passive: true });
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
    const rawTarget = ev.target;
    const targetEl = typeof Element !== "undefined" && rawTarget instanceof Element ? rawTarget : null;
    const targetTag = targetEl?.tagName.toLowerCase() ?? "";
    const inEditable =
      targetTag === "input" ||
      targetTag === "textarea" ||
      Boolean((targetEl as HTMLElement | null)?.isContentEditable) ||
      Boolean(targetEl?.closest?.(".xterm, .monaco-editor"));
    const isShortcut = ev.metaKey || ev.ctrlKey || ev.altKey;
    const isNamedActionKey = ev.key === "Escape" || /^F(?:[1-9]|1[0-2])$/.test(ev.key);
    const isInteractiveActivate =
      !inEditable && (ev.key === "Enter" || ev.key === " ") && Boolean(targetEl?.closest?.(INTERACTIVE_SELECTOR));
    if (isShortcut || isNamedActionKey || isInteractiveActivate) {
      const keyClass = isShortcut
        ? `${ev.metaKey || ev.ctrlKey ? "mod+" : ""}${ev.altKey ? "alt+" : ""}${ev.shiftKey ? "shift+" : ""}${ev.key.length === 1 ? (/^[a-z0-9]$/i.test(ev.key) ? ev.key.toLowerCase() : "sym") : ev.key.toLowerCase()}`
        : ev.key === " "
          ? "space"
          : ev.key.toLowerCase();
      const hit = targetEl?.closest?.(INTERACTIVE_SELECTOR) ?? null;
      const controlId = hit
        ? sanitizeTelemetryToken(hit.getAttribute("data-telemetry-id") || hit.getAttribute("data-testid") || hit.id || hit.getAttribute("role") || hit.tagName.toLowerCase(), 48)
        : undefined;
      logger.info("ui.key", isShortcut ? "shortcut" : "key.action", {
        keyClass,
        trigger: isShortcut ? "shortcut" : "user_key",
        outcome: "triggered",
        corrId: createTelemetryCorrId("key"),
        ...(controlId ? { controlId } : {}),
        ...pageContextFields(),
      });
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
  const onVisibilityChange = () => {
    recordLifecycleEvent(document.visibilityState === "hidden" ? "hidden" : "visible");
  };
  const onPageHide = () => recordLifecycleEvent("pagehide");
  const onBeforeUnload = () => recordLifecycleEvent("beforeunload");
  const onPageShow = (ev: PageTransitionEvent) => {
    recordLifecycleEvent(ev.persisted ? "pageshow_restore" : "boot");
  };
  document.addEventListener("keydown", onKeyDown, { capture: true, passive: true });
  document.addEventListener("compositionstart", onCompositionStart, { capture: true, passive: true });
  document.addEventListener("compositionend", onCompositionEnd, { capture: true, passive: true });
  document.addEventListener("drop", onDrop, { capture: true, passive: true });
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("pagehide", onPageHide);
  window.addEventListener("beforeunload", onBeforeUnload);
  window.addEventListener("pageshow", onPageShow);
  setActionErrorReporterActive(true);
  window.addEventListener("error", onError);
  window.addEventListener("unhandledrejection", onRejection);

  return () => {
    document.removeEventListener("pointerdown", onPointerDown, { capture: true });
    setActionErrorReporterActive(false);
    document.removeEventListener("click", onClick, { capture: true });
    document.removeEventListener("change", onChange, { capture: true });
    document.removeEventListener("submit", onSubmit, { capture: true });
    document.removeEventListener("keydown", onKeyDown, { capture: true });
    document.removeEventListener("compositionstart", onCompositionStart, { capture: true });
    document.removeEventListener("compositionend", onCompositionEnd, { capture: true });
    document.removeEventListener("drop", onDrop, { capture: true });
    document.removeEventListener("visibilitychange", onVisibilityChange);
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("beforeunload", onBeforeUnload);
    window.removeEventListener("pageshow", onPageShow);
    window.removeEventListener("error", onError);
    window.removeEventListener("unhandledrejection", onRejection);
  };
}
