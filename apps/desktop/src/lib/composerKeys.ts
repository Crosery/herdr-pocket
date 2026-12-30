import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ChangeEvent,
  type CompositionEvent,
  type FocusEvent,
  type KeyboardEvent,
} from "react";

/**
 * Window (ms) right after `compositionend` during which a `keydown("Enter")`
 * is still treated as the IME confirming raw characters (e.g. English words
 * inside macOS Pinyin) rather than the user sending the message.
 */
export const IME_GUARD_MS = 80;

export const MIN_TEXTAREA_PX = 36;
export const MAX_TEXTAREA_PX = 200;
const MIN_MEASURABLE_WIDTH_PX = 32;
const DEFAULT_FONT_SIZE_PX = 14;
const MIN_FONT_SIZE_PX = 12;
const SINGLE_LINE_SAFETY_PADDING_PX = 24;
const ASCII_MAX_CHAR_WIDTH_EM = 0.9;
const WIDE_CHAR_WIDTH_EM = 1.2;

export interface ReconcileAttachmentsResult<T> {
  kept: T[];
  removed: T[];
}

/**
 * Reconciles staged attachments against a composer text transition (`prevText` -> `nextText`).
 * Removes any non-pending inline-placeholder attachment whose placeholder disappeared from
 * `nextText` (via Cmd+A + Backspace/Delete, selection delete/replace, Cut, Cmd/Opt+Backspace,
 * partial token corruption, paste-over-selection, or Cmd+Z undo), while preserving attachments
 * without inline placeholders and tokens still queued in `pendingTokens` during IME composition.
 */
export function reconcileAttachmentsWithComposerText<
  T extends { id: string; placeholder?: string },
>(
  prevText: string,
  nextText: string,
  attachments: readonly T[],
  pendingTokens?: ReadonlySet<string>,
): ReconcileAttachmentsResult<T> {
  if (attachments.length === 0 || prevText === nextText) {
    return { kept: attachments.length === 0 ? [] : [...attachments], removed: [] };
  }
  const clearedAll = prevText.length > 0 && nextText.trim() === "";
  const kept: T[] = [];
  const removed: T[] = [];
  for (const att of attachments) {
    const token = att.placeholder;
    if (!token || pendingTokens?.has(token) || nextText.includes(token)) {
      kept.push(att);
    } else if (prevText.includes(token) || clearedAll) {
      removed.push(att);
    } else {
      kept.push(att);
    }
  }
  return { kept, removed };
}

export interface ComposerImeGate {
  composing: boolean;
  compositionEndedAt: number;
}

export function createImeGate(): ComposerImeGate {
  return { composing: false, compositionEndedAt: 0 };
}

export interface ImeKeyEventLike {
  key?: string;
  isComposing?: boolean;
  keyCode?: number;
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
}

/**
 * Shared CJK IME composition guard across all inputs/popups/modals:
 * blocks active composition (`isComposing`, `keyCode === 229`, `key === "Process"`, `gate.composing`)
 * and the post-`compositionend` WKWebView guard window (`IME_GUARD_MS`).
 */
export function isImeComposingKeyEvent(
  event: ImeKeyEventLike,
  gate?: ComposerImeGate | null,
  now = Date.now(),
): boolean {
  const native = event.nativeEvent;
  const isComposing = Boolean(event.isComposing ?? native?.isComposing);
  const keyCode = event.keyCode ?? native?.keyCode;
  if (isComposing || keyCode === 229 || event.key === "Process") return true;
  if (gate) {
    if (gate.composing) return true;
    if (gate.compositionEndedAt > 0 && now - gate.compositionEndedAt < IME_GUARD_MS) return true;
  }
  return false;
}

/** Lightweight React hook exposing composition handlers and an `isBlocked(e)` keydown guard for `<input>`/`<textarea>`. */
export function useImeKeyGuard() {
  const gateRef = useRef<ComposerImeGate>(createImeGate());
  const onCompositionStart = useCallback(() => {
    gateRef.current.composing = true;
  }, []);
  const onCompositionEnd = useCallback(() => {
    gateRef.current.composing = false;
    gateRef.current.compositionEndedAt = Date.now();
  }, []);
  const onBlur = useCallback(() => {
    gateRef.current.composing = false;
  }, []);
  const isBlocked = useCallback((event: ImeKeyEventLike, now = Date.now()): boolean => {
    return isImeComposingKeyEvent(event, gateRef.current, now);
  }, []);
  return {
    gateRef,
    isBlocked,
    compositionProps: {
      onCompositionStart,
      onCompositionEnd,
    },
    onCompositionStart,
    onCompositionEnd,
    onBlur,
  };
}

export interface ComposerEnterFacts {
  key: string;
  shiftKey: boolean;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}

export type ComposerEnterAction = "submit" | "steer" | "pass" | "swallow";

/**
 * Pure decision for Enter inside a desktop composer textarea:
 * - While IME composition is active (`isComposing`, `gate.composing`, or `keyCode === 229`),
 *   let the IME handle Enter (`"pass"`).
 * - Immediately after `compositionend` (< 80 ms, macOS WKWebView ordering quirk),
 *   swallow Enter without submitting (`"swallow"`).
 * - `Shift+Enter` inserts a newline (`"pass"`).
 * - Repeat `Enter` or `Ctrl+Meta+Enter` swallow without submitting.
 * - `Alt+Enter` returns `"steer"` when `allowSteer` is true, else `"swallow"`.
 * - `Cmd/Ctrl+Enter` returns `"steer"` when `allowSteer` is true, else `"submit"`.
 */
export function composerEnterAction(
  event: ComposerEnterFacts,
  gate: ComposerImeGate,
  now = Date.now(),
  allowSteer = false,
): ComposerEnterAction {
  if (event.key !== "Enter") return "pass";
  if (event.shiftKey) return "pass";
  if (event.isComposing || gate.composing || event.keyCode === 229) return "pass";
  if (gate.compositionEndedAt > 0 && now - gate.compositionEndedAt < IME_GUARD_MS) return "swallow";
  if (event.repeat) return "swallow";
  if (event.ctrlKey && event.metaKey) return "swallow";
  if (event.altKey && (event.ctrlKey || event.metaKey)) return "swallow";
  if (event.altKey) return allowSteer ? "steer" : "swallow";
  if (allowSteer && (event.metaKey || event.ctrlKey)) return "steer";
  return "submit";
}

export interface ResizeComposerTextareaOptions {
  forceMeasure?: boolean;
}

interface TextareaStyleMetrics {
  minPx: number;
  maxPx: number;
  fontSizePx: number;
  horizontalInsetPx: number;
}

interface TextareaLayoutCache extends TextareaStyleMetrics {
  value: string;
  width: number;
  height: number;
  overflowY: string;
  styleValid: boolean;
}

const textareaLayoutCache = new WeakMap<HTMLTextAreaElement, TextareaLayoutCache>();
const observedTextareas = new WeakSet<HTMLTextAreaElement>();

export function invalidateComposerTextareaCache(el: HTMLTextAreaElement | null): void {
  if (!el) return;
  const entry = textareaLayoutCache.get(el);
  if (entry) entry.styleValid = false;
}

function readTextareaStyleMetrics(el: HTMLTextAreaElement): TextareaStyleMetrics {
  let minPx = MIN_TEXTAREA_PX;
  let maxPx = MAX_TEXTAREA_PX;
  let fontSizePx = DEFAULT_FONT_SIZE_PX;
  let horizontalInsetPx = SINGLE_LINE_SAFETY_PADDING_PX;
  if (typeof window !== "undefined" && typeof window.getComputedStyle === "function") {
    try {
      const cs = window.getComputedStyle(el);
      const cssMax = Number.parseFloat(cs.maxHeight);
      if (Number.isFinite(cssMax) && cssMax > 0) {
        maxPx = Math.min(cssMax, MAX_TEXTAREA_PX);
      }
      const cssMin = Number.parseFloat(cs.minHeight);
      if (Number.isFinite(cssMin) && cssMin > 0) {
        minPx = Math.min(cssMin, MIN_TEXTAREA_PX);
      }
      const cssFont = Number.parseFloat(cs.fontSize);
      if (Number.isFinite(cssFont) && cssFont > 0) {
        fontSizePx = Math.max(cssFont, MIN_FONT_SIZE_PX);
      }
      const padL = Number.parseFloat(cs.paddingLeft);
      const padR = Number.parseFloat(cs.paddingRight);
      const indent = Number.parseFloat(cs.textIndent);
      const extraInset =
        (Number.isFinite(padL) && padL > 0 ? padL : 0) +
        (Number.isFinite(padR) && padR > 0 ? padR : 0) +
        (Number.isFinite(indent) && indent > 0 ? indent : 0);
      horizontalInsetPx = extraInset + SINGLE_LINE_SAFETY_PADDING_PX;
    } catch {
      // Synthetic non-DOM test elements fall back to default bounds.
    }
  }
  minPx = Math.min(minPx, maxPx);
  return { minPx, maxPx, fontSizePx, horizontalInsetPx };
}

export function resolveTextareaBoundsPx(el: HTMLTextAreaElement): { minPx: number; maxPx: number } {
  const { minPx, maxPx } = readTextareaStyleMetrics(el);
  return { minPx, maxPx };
}

function fitsConservativelyOnSingleLine(
  value: string,
  clientWidth: number,
  fontSizePx: number,
  horizontalInsetPx: number,
): boolean {
  if (clientWidth < MIN_MEASURABLE_WIDTH_PX) return false;
  const availPx = clientWidth - horizontalInsetPx;
  if (availPx <= 0) return false;
  const em = Math.max(fontSizePx, MIN_FONT_SIZE_PX);
  if (value.length * em * ASCII_MAX_CHAR_WIDTH_EM > availPx) return false;
  let estPx = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 10 || code === 13 || code === 9) return false;
    estPx += code <= 0x7f ? em * ASCII_MAX_CHAR_WIDTH_EM : em * WIDE_CHAR_WIDTH_EM;
    if (estPx > availPx) return false;
  }
  return true;
}

export function resizeComposerTextarea(
  el: HTMLTextAreaElement | null,
  composing = false,
  opts?: ResizeComposerTextareaOptions,
): void {
  if (!el) return;
  const forceMeasure = Boolean(opts?.forceMeasure);
  const val = el.value;
  const cached = textareaLayoutCache.get(el);
  const isObserved = observedTextareas.has(el);

  if (cached && cached.styleValid && !forceMeasure) {
    const externalWidthChanged =
      !isObserved &&
      typeof el.clientWidth === "number" &&
      Number.isFinite(el.clientWidth) &&
      el.clientWidth !== cached.width;

    if (!externalWidthChanged) {
      const inlineHeightMatches = el.style.height === `${cached.height}px`;
      const inlineOverflowMatches = el.style.overflowY === cached.overflowY;

      if (val.length === 0) {
        const emptyHeight = `${cached.minPx}px`;
        if (el.style.height !== emptyHeight) el.style.height = emptyHeight;
        if (el.style.overflowY !== "hidden") el.style.overflowY = "hidden";
        if (el.scrollTop !== 0) el.scrollTop = 0;
        if (el.scrollLeft !== 0) el.scrollLeft = 0;
        cached.value = "";
        cached.height = cached.minPx;
        cached.overflowY = "hidden";
        return;
      }

      if (
        val === cached.value &&
        inlineHeightMatches &&
        inlineOverflowMatches &&
        cached.width >= MIN_MEASURABLE_WIDTH_PX
      ) {
        if (cached.overflowY === "hidden" && el.scrollTop !== 0) el.scrollTop = 0;
        if (el.scrollLeft !== 0) el.scrollLeft = 0;
        return;
      }

      if (
        cached.height === cached.minPx &&
        cached.overflowY === "hidden" &&
        inlineHeightMatches &&
        inlineOverflowMatches &&
        fitsConservativelyOnSingleLine(val, cached.width, cached.fontSizePx, cached.horizontalInsetPx)
      ) {
        if (el.scrollTop !== 0) el.scrollTop = 0;
        if (el.scrollLeft !== 0) el.scrollLeft = 0;
        cached.value = val;
        return;
      }
    }
  }

  if (el.scrollLeft !== 0) el.scrollLeft = 0;

  const metrics =
    cached && cached.styleValid && !forceMeasure
      ? {
          minPx: cached.minPx,
          maxPx: cached.maxPx,
          fontSizePx: cached.fontSizePx,
          horizontalInsetPx: cached.horizontalInsetPx,
        }
      : readTextareaStyleMetrics(el);
  const { minPx, maxPx, fontSizePx, horizontalInsetPx } = metrics;
  const rawWidth = el.clientWidth;
  const measuredWidth = typeof rawWidth === "number" && Number.isFinite(rawWidth) ? rawWidth : 0;

  // Invariant: an empty textarea MUST always sit at single-line height, even if
  // voice/IME composition was cancelled, cleared, blurred, or a cached tab was hidden.
  if (val.length === 0) {
    const emptyHeight = `${minPx}px`;
    if (el.style.height !== emptyHeight) el.style.height = emptyHeight;
    if (el.style.overflowY !== "hidden") el.style.overflowY = "hidden";
    if (el.scrollTop !== 0) el.scrollTop = 0;
    textareaLayoutCache.set(el, {
      value: "",
      width: measuredWidth >= MIN_MEASURABLE_WIDTH_PX ? measuredWidth : 0,
      height: minPx,
      overflowY: "hidden",
      minPx,
      maxPx,
      fontSizePx,
      horizontalInsetPx,
      styleValid: true,
    });
    return;
  }

  // Skip scrollHeight measurement while hidden or collapsed to a tiny width so
  // off-screen/mid-transition reflows can never inflate the composer to MAX_TEXTAREA_PX.
  if (rawWidth < MIN_MEASURABLE_WIDTH_PX) return;

  if (composing) {
    // Never collapse height to 0px during active voice/IME composition, which shifts cursor baseline.
    const curH = el.clientHeight || minPx;
    const sh = el.scrollHeight;
    const nextH = Math.min(Math.max(curH, sh, minPx), maxPx);
    const appliedH = nextH > curH || curH > maxPx ? nextH : curH;
    if (nextH > curH || curH > maxPx) el.style.height = `${nextH}px`;
    const nextOverflow = sh > maxPx ? "auto" : "hidden";
    el.style.overflowY = nextOverflow;
    if (nextOverflow === "hidden" && el.scrollTop !== 0) el.scrollTop = 0;
    textareaLayoutCache.set(el, {
      value: val,
      width: measuredWidth >= MIN_MEASURABLE_WIDTH_PX ? measuredWidth : 0,
      height: appliedH,
      overflowY: nextOverflow,
      minPx,
      maxPx,
      fontSizePx,
      horizontalInsetPx,
      styleValid: true,
    });
    return;
  }
  const prevTop = el.scrollTop;
  const isFocused = typeof document !== "undefined" && document.activeElement === el;
  const savedSelStart = isFocused && typeof el.selectionStart === "number" ? el.selectionStart : null;
  const savedSelEnd = isFocused && typeof el.selectionEnd === "number" ? el.selectionEnd : null;
  const savedSelDir = isFocused ? (el.selectionDirection ?? undefined) : undefined;
  el.style.height = `${minPx}px`;
  const sh = el.scrollHeight;
  const h = Math.min(Math.max(sh, minPx), maxPx);
  const nextOverflow = sh > maxPx ? "auto" : "hidden";
  el.style.height = `${h}px`;
  el.style.overflowY = nextOverflow;
  if (sh > maxPx) el.scrollTop = prevTop;
  else if (el.scrollTop !== 0) el.scrollTop = 0;
  if (
    isFocused &&
    typeof document !== "undefined" &&
    document.activeElement === el &&
    savedSelStart !== null &&
    savedSelEnd !== null &&
    typeof el.setSelectionRange === "function" &&
    (el.selectionStart !== savedSelStart || el.selectionEnd !== savedSelEnd)
  ) {
    const len = el.value.length;
    try {
      el.setSelectionRange(Math.min(savedSelStart, len), Math.min(savedSelEnd, len), savedSelDir);
    } catch {
      // ignore synthetic or non-selectable textarea states
    }
  }
  textareaLayoutCache.set(el, {
    value: val,
    width: measuredWidth >= MIN_MEASURABLE_WIDTH_PX ? measuredWidth : 0,
    height: h,
    overflowY: nextOverflow,
    minPx,
    maxPx,
    fontSizePx,
    horizontalInsetPx,
    styleValid: true,
  });
}

/**
 * Binds IME-safe Enter-to-send (and optional Alt+Enter steer submit) and auto-grow sizing to a composer `<textarea>`.
 * When `onValueChange` is supplied, keeps the DOM `<textarea>` uncontrolled during active voice/IME composition
 * so React re-renders never reset WebKit `NSTextInputClient` `markedTextRange` or displace pre-existing text.
 */
export function useComposerInput(
  value: string,
  onSubmit: () => void,
  onSteerSubmit?: () => void,
  onCompositionChange?: (composing: boolean) => void,
  onValueChange?: (next: string, inputType?: string) => void,
) {
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const roRef = useRef<ResizeObserver | null>(null);
  const lastWidthRef = useRef<number>(-1);
  const lastMaxPxRef = useRef<number>(MAX_TEXTAREA_PX);
  const gateRef = useRef<ComposerImeGate>(createImeGate());
  const pendingCaretRef = useRef<{ value: string; pos: number } | null>(null);
  const valueRef = useRef(value);
  const onSubmitRef = useRef(onSubmit);
  const onSteerRef = useRef(onSteerSubmit);
  const onCompChangeRef = useRef(onCompositionChange);
  const onValueChangeRef = useRef(onValueChange);
  valueRef.current = value;
  onSubmitRef.current = onSubmit;
  onSteerRef.current = onSteerSubmit;
  onCompChangeRef.current = onCompositionChange;
  onValueChangeRef.current = onValueChange;

  const [isComposing, setIsComposing] = useState(false);
  const [hasComposingText, setHasComposingText] = useState(false);
  const unmanagedDuringIme = Boolean(onValueChange);
  const unmanagedRef = useRef(unmanagedDuringIme);
  unmanagedRef.current = unmanagedDuringIme;

  const setTextareaNode = useCallback((node: HTMLTextAreaElement | null) => {
    if (roRef.current) {
      roRef.current.disconnect();
      roRef.current = null;
    }
    if (textareaRef.current && textareaRef.current !== node) {
      observedTextareas.delete(textareaRef.current);
    }
    textareaRef.current = node;
    lastWidthRef.current = node ? node.clientWidth : -1;
    lastMaxPxRef.current = node ? resolveTextareaBoundsPx(node).maxPx : MAX_TEXTAREA_PX;
    if (!node) return;
    if (unmanagedRef.current && !gateRef.current.composing && node.value !== valueRef.current) {
      node.value = valueRef.current;
    }
    resizeComposerTextarea(node, gateRef.current.composing, { forceMeasure: true });
    if (typeof ResizeObserver !== "undefined") {
      observedTextareas.add(node);
      let roRaf: number | null = null;
      const runResize = () => {
        if (textareaRef.current !== node) return;
        const w = node.clientWidth;
        if (w < MIN_MEASURABLE_WIDTH_PX && node.value.length > 0) {
          lastWidthRef.current = w;
          invalidateComposerTextareaCache(node);
          return;
        }
        const widthChanged = w !== lastWidthRef.current;
        if (widthChanged) lastWidthRef.current = w;
        const nextBounds = resolveTextareaBoundsPx(node);
        const maxChanged = nextBounds.maxPx !== lastMaxPxRef.current;
        if (maxChanged) lastMaxPxRef.current = nextBounds.maxPx;
        const emptyBloated = node.value.length === 0 && node.clientHeight > nextBounds.minPx + 2;
        if (widthChanged || maxChanged || emptyBloated) {
          resizeComposerTextarea(node, gateRef.current.composing, { forceMeasure: true });
        }
      };
      const ro = new ResizeObserver(() => {
        // Defer textarea style.height mutation to the next animation frame so observing
        // the textarea never feeds back synchronously into Chrome's ResizeObserver loop check.
        if (typeof requestAnimationFrame !== "function") {
          runResize();
          return;
        }
        if (roRaf !== null) return;
        roRaf = requestAnimationFrame(() => {
          roRaf = null;
          runResize();
        });
      });
      const origDisconnect = ro.disconnect.bind(ro);
      ro.disconnect = () => {
        if (roRaf !== null && typeof cancelAnimationFrame === "function") {
          cancelAnimationFrame(roRaf);
          roRaf = null;
        }
        origDisconnect();
      };
      ro.observe(node);
      // The compact assistant caps draft lines against the available stage.
      // Restoring height may not resize a textarea carrying its old inline cap.
      const stage = node.closest?.(".mp-shell .asst-stage-lower");
      if (stage) ro.observe(stage);
      roRef.current = ro;
    }
  }, []);

  useEffect(
    () => () => {
      if (roRef.current) {
        roRef.current.disconnect();
        roRef.current = null;
      }
      if (textareaRef.current) {
        observedTextareas.delete(textareaRef.current);
      }
    },
    [],
  );

  useLayoutEffect(() => {
    const el = textareaRef.current;
    if (unmanagedDuringIme && !gateRef.current.composing && el && el.value !== value) {
      el.value = value;
    }
    const pending = pendingCaretRef.current;
    if (el && pending && pending.value === value && el.value === value) {
      pendingCaretRef.current = null;
      const clamped = Math.max(0, Math.min(pending.pos, el.value.length));
      if (document.activeElement === el) {
        el.setSelectionRange(clamped, clamped);
      }
    }
    resizeComposerTextarea(el, gateRef.current.composing);
  }, [unmanagedDuringIme, value]);

  const syncSize = useCallback(() => {
    resizeComposerTextarea(textareaRef.current, gateRef.current.composing, { forceMeasure: true });
  }, []);

  /**
   * Synchronously writes a programmatic value (such as inserting an inline `[图片 #1]` token) into
   * the uncontrolled textarea and locks the caret to `caretPos`, preventing React/WebKit commit
   * races from resetting selection back to index 0.
   */
  const applyValue = useCallback((nextValue: string, caretPos?: number, focus = true) => {
    if (gateRef.current.composing) {
      gateRef.current.composing = false;
      setIsComposing(false);
      setHasComposingText(false);
      onCompChangeRef.current?.(false);
    }
    const el = textareaRef.current;
    const pos = typeof caretPos === "number" ? Math.max(0, Math.min(caretPos, nextValue.length)) : nextValue.length;
    pendingCaretRef.current = { value: nextValue, pos };
    if (!el) return;
    if (el.value !== nextValue) {
      el.value = nextValue;
    }
    if (focus) {
      el.focus({ preventScroll: true });
    }
    if (document.activeElement === el || focus) {
      el.setSelectionRange(pos, pos);
    }
    resizeComposerTextarea(el, false);
  }, []);

  /** Clears a stale `composing` flag (e.g. when a macOS voice tool pastes without firing compositionend). */
  const cancelStaleComposition = useCallback(() => {
    if (!gateRef.current.composing) return;
    gateRef.current.composing = false;
    setIsComposing(false);
    setHasComposingText(false);
    onCompChangeRef.current?.(false);
  }, []);

  const syncHasText = (raw: string) => {
    const next = raw.trim().length > 0;
    setHasComposingText((prev) => (prev === next ? prev : next));
  };

  const onCompositionStart = (e: CompositionEvent<HTMLTextAreaElement>) => {
    gateRef.current.composing = true;
    setIsComposing(true);
    syncHasText(e.currentTarget?.value ?? "");
    onCompChangeRef.current?.(true);
  };

  const onCompositionUpdate = (e: CompositionEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    if (el) {
      syncHasText(el.value);
      resizeComposerTextarea(el, true);
    }
  };

  const onCompositionEnd = (e: CompositionEvent<HTMLTextAreaElement>) => {
    gateRef.current.composing = false;
    gateRef.current.compositionEndedAt = Date.now();
    setIsComposing(false);
    setHasComposingText(false);
    onCompChangeRef.current?.(false);
    const el = e.currentTarget ?? textareaRef.current;
    if (el) {
      onValueChangeRef.current?.(el.value);
      resizeComposerTextarea(el, false);
    }
    requestAnimationFrame(() => resizeComposerTextarea(textareaRef.current, false));
  };

  const onBlur = () => {
    const wasComposing = gateRef.current.composing;
    gateRef.current.composing = false;
    setIsComposing(false);
    setHasComposingText(false);
    onCompChangeRef.current?.(false);
    const el = textareaRef.current;
    if (el) {
      if (wasComposing) {
        onValueChangeRef.current?.(el.value);
      }
      resizeComposerTextarea(el, false);
    }
  };

  const onFocus = (e: FocusEvent<HTMLTextAreaElement>) => {
    resizeComposerTextarea(e.currentTarget, gateRef.current.composing);
  };

  const onChange = (e: ChangeEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const nativeEv = e.nativeEvent as unknown as { isComposing?: boolean; inputType?: string } | undefined;
    const nativeComposing = Boolean(nativeEv?.isComposing);
    const inputType = nativeEv?.inputType ?? "";
    // Self-heal stuck composition when a non-IME edit (e.g. voice tool synthetic Cmd+V paste or
    // deletion) arrives with `isComposing === false`.
    if (
      gateRef.current.composing &&
      !nativeComposing &&
      (inputType === "insertFromPaste" ||
        inputType === "insertFromDrop" ||
        inputType === "deleteByCut" ||
        inputType === "deleteContentBackward" ||
        inputType === "deleteContentForward" ||
        inputType === "insertText")
    ) {
      gateRef.current.composing = false;
      setIsComposing(false);
      onCompChangeRef.current?.(false);
    }
    const evComposing = gateRef.current.composing || nativeComposing;
    if (evComposing) {
      syncHasText(el.value);
      resizeComposerTextarea(el, true);
      return;
    }
    pendingCaretRef.current = null;
    setHasComposingText(false);
    onValueChangeRef.current?.(el.value, inputType);
    resizeComposerTextarea(el, false);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const native = e.nativeEvent as unknown as { isComposing?: boolean; keyCode?: number };
    const action = composerEnterAction(
      {
        key: e.key,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        isComposing: native?.isComposing,
        keyCode: native?.keyCode,
        repeat: e.repeat,
      },
      gateRef.current,
      Date.now(),
      Boolean(onSteerRef.current),
    );
    if (action === "pass") return;
    e.preventDefault();
    if (action === "steer") onSteerRef.current?.();
    else if (action === "submit") onSubmitRef.current();
  };

  const readValue = (): string => textareaRef.current?.value ?? valueRef.current;

  const clearValue = (): void => {
    gateRef.current.composing = false;
    setIsComposing(false);
    setHasComposingText(false);
    onCompChangeRef.current?.(false);
    const el = textareaRef.current;
    if (el) {
      el.value = "";
      resizeComposerTextarea(el, false);
    }
  };

  const isImeGuarded = useCallback(
    (event: ImeKeyEventLike, now = Date.now()): boolean => isImeComposingKeyEvent(event, gateRef.current, now),
    [],
  );

  return {
    textareaRef,
    isComposing,
    hasText: Boolean(value.trim()) || (isComposing && hasComposingText),
    isImeGuarded,
    readValue,
    clearValue,
    applyValue,
    setValue: applyValue,
    cancelStaleComposition,
    syncSize,
    textareaProps: {
      ref: setTextareaNode,
      rows: 1,
      ...(unmanagedDuringIme ? { defaultValue: value, onChange } : {}),
      onCompositionStart,
      onCompositionUpdate,
      onCompositionEnd,
      onBlur,
      onFocus,
      onKeyDown,
    },
  };
}
