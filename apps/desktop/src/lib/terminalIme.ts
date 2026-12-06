export interface TerminalImeKeyLike {
  isComposing?: boolean;
  keyCode?: number;
  key?: string;
}

/** Returns true when a DOM KeyboardEvent belongs to an active IME or dead-key sequence. */
export function isImeKeyEvent(e: TerminalImeKeyLike): boolean {
  return Boolean(e.isComposing || e.keyCode === 229 || e.key === "Process" || e.key === "Dead");
}

/** Non-IME erase & navigation keys that invalidate any stale text left in `.xterm-helper-textarea`. */
export const TERMINAL_IME_RESET_KEYS: ReadonlySet<string> = new Set([
  "Backspace",
  "Delete",
  "Enter",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "PageUp",
  "PageDown",
  "Tab",
  "Escape",
]);

/** Returns true when a non-IME keydown should clear stale buffered text in `.xterm-helper-textarea`. */
export function shouldResetTerminalImeOnKeyDown(e: TerminalImeKeyLike): boolean {
  if (isImeKeyEvent(e)) return false;
  return Boolean(e.key && TERMINAL_IME_RESET_KEYS.has(e.key));
}

/**
 * Computes ONLY the newly inserted middle substring between `oldValue` and `newValue`
 * using UTF-16 surrogate-safe longest common prefix + longest common suffix.
 *
 * Returns `""` on identical text or pure deletions (never replaying historical prefix/suffix
 * when WebKitGTK + fcitx5 mutates `.xterm-helper-textarea` with a prefix mismatch or same-length edit).
 */
export function diffTerminalTextareaChange(oldValue: string, newValue: string): string {
  if (!newValue || oldValue === newValue) return "";
  if (!oldValue) return newValue;

  const oldLen = oldValue.length;
  const newLen = newValue.length;

  let prefix = 0;
  const minLen = Math.min(oldLen, newLen);
  while (prefix < minLen && oldValue.charCodeAt(prefix) === newValue.charCodeAt(prefix)) {
    prefix += 1;
  }
  // Never split a UTF-16 surrogate pair at the prefix boundary.
  if (prefix > 0) {
    const prevCode = newValue.charCodeAt(prefix - 1);
    if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
      const nextNew = prefix < newLen ? newValue.charCodeAt(prefix) : 0;
      const nextOld = prefix < oldLen ? oldValue.charCodeAt(prefix) : 0;
      if ((nextNew >= 0xdc00 && nextNew <= 0xdfff) || (nextOld >= 0xdc00 && nextOld <= 0xdfff)) {
        prefix -= 1;
      }
    }
  }

  let oldEnd = oldLen;
  let newEnd = newLen;
  while (oldEnd > prefix && newEnd > prefix && oldValue.charCodeAt(oldEnd - 1) === newValue.charCodeAt(newEnd - 1)) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  // Never split a UTF-16 surrogate pair at the suffix boundary.
  if (newEnd < newLen) {
    const firstSuffixCode = newValue.charCodeAt(newEnd);
    if (firstSuffixCode >= 0xdc00 && firstSuffixCode <= 0xdfff) {
      const prevNew = newEnd > 0 ? newValue.charCodeAt(newEnd - 1) : 0;
      const prevOld = oldEnd > 0 ? oldValue.charCodeAt(oldEnd - 1) : 0;
      if ((prevNew >= 0xd800 && prevNew <= 0xdbff) || (prevOld >= 0xd800 && prevOld <= 0xdbff)) {
        oldEnd += 1;
        newEnd += 1;
      }
    }
  }

  if (newEnd <= prefix) return "";
  return newValue.slice(prefix, newEnd);
}

export interface TerminalImeBridge {
  handleXtermData(data: string): void;
  isComposing(): boolean;
  syncCompositionOverlay(): void;
  resetBuffer(): number;
  getResetSeq(): number;
  getSyncedValue(): string;
  setSyncedValue(value: string): void;
  dispose(): void;
}

export interface XtermCompositionHelperLike {
  readonly isComposing?: boolean;
  _isComposing?: boolean;
  _isSendingComposition?: boolean;
  _textarea?: { value: string };
  _dataAlreadySent?: string;
  _coreService?: { triggerDataEvent(data: string, wasUserInput?: boolean): void };
  compositionstart?: () => void;
  _finalizeComposition?: (waitForPropagation: boolean) => void;
  _handleAnyTextareaChanges?: () => void;
  updateCompositionElements?: (recursed?: boolean) => void;
}

export type TerminalImeTelemetryEvent = "rescue_xpc" | "rescue_comp" | "paste_dedup";

export interface AttachTerminalImeOptions {
  onTelemetry?: (event: TerminalImeTelemetryEvent, meta: Record<string, number | string | boolean>) => void;
  idleCompactAfterMs?: number;
}

const INPUT_SETTLE_MS = 12;
const COMP_SETTLE_MS = 14;
const COMP_END_SUPPRESS_MS = 35;
const PASTE_SUPPRESS_MS = 80;
const COMMIT_MATCH_WINDOW_MS = 120;
const MAX_PENDING_XTERM_COMMITS = 64;
export const IDLE_COMPACT_AFTER_MS = 1_500;
export const IDLE_COMPACT_MIN_LEN = 0;
const COMMIT_INPUT_TYPES = new Set([
  "insertText",
  "insertFromComposition",
  "insertReplacementText",
]);

function unwrapTerminalCommitText(data: string): string {
  let out = data;
  if (out.startsWith("\x1b[200~")) out = out.slice(6);
  if (out.endsWith("\x1b[201~")) out = out.slice(0, -6);
  return out.replace(/\r\n?/g, "\n");
}

const utf8Encoder = new TextEncoder();

export interface CompositionOverlayMetrics {
  cursorLeft: number;
  cursorTop: number;
  cellHeight: number;
  screenWidth: number;
  screenHeight: number;
  naturalWidth: number;
  naturalHeight: number;
}

/** Keeps active IME / voice dictation preedit inline and strictly inside `.xterm-screen` bounds so long voice input wraps vertically without horizontal push. */
export function clampCompositionOverlayLayout(m: CompositionOverlayMetrics): {
  left: number;
  top: number;
  maxWidth: number;
} {
  const screenWidth = Math.max(80, m.screenWidth);
  const screenHeight = Math.max(24, m.screenHeight);
  const fullMaxWidth = Math.max(76, screenWidth - 4);
  const cursorLeft = Math.max(0, Math.min(m.cursorLeft, screenWidth - 2));
  const inlineAvail = screenWidth - cursorLeft - 4;
  let left: number;
  let maxWidth: number;
  let wrappedToNextRow = false;
  if (inlineAvail >= 160 || m.naturalWidth <= inlineAvail) {
    left = cursorLeft;
    maxWidth = Math.max(76, Math.round(inlineAvail));
  } else {
    left = 2;
    maxWidth = Math.round(fullMaxWidth);
    wrappedToNextRow = cursorLeft > 8;
  }
  const cellH = Math.max(1, m.cellHeight || 18);
  const height = Math.max(1, m.naturalHeight || cellH);
  const bottomMargin = 2;
  let top = Math.max(0, m.cursorTop + (wrappedToNextRow ? cellH : 0));
  if (top + height > screenHeight - bottomMargin) {
    top = Math.max(0, Math.min(m.cursorTop - height - 2, screenHeight - height - bottomMargin));
  }
  return { left: Math.round(left), top: Math.round(top), maxWidth: Math.round(maxWidth) };
}

/**
 * Splits long multi-character voice dictation / paste commits into <= 512-byte UTF-8 chunks
 * (below Darwin PTY canonical `MAX_INPUT = 1024`) and wraps plain multi-char text in bracketed paste when active.
 */
export function chunkTerminalInputPayload(
  data: string,
  bracketedPasteOrMaxBytes: boolean | number,
  maxChunkBytes = 512,
): string[] {
  if (!data) return [];
  const bracketedPaste = typeof bracketedPasteOrMaxBytes === "boolean" ? bracketedPasteOrMaxBytes : false;
  const cap =
    typeof bracketedPasteOrMaxBytes === "number"
      ? Math.max(4, Math.floor(bracketedPasteOrMaxBytes))
      : Math.max(64, maxChunkBytes);
  const dataBytes = utf8Encoder.encode(data).length;
  const shouldBracket =
    bracketedPaste &&
    dataBytes >= 6 &&
    Array.from(data).length >= 2 &&
    !data.includes("\x1b") &&
    !/[\x00-\x08\x0b-\x1f\x7f]/.test(data);
  const payload = shouldBracket ? `\x1b[200~${data}\x1b[201~` : data;
  if (utf8Encoder.encode(payload).length <= cap) return [payload];

  const chunks: string[] = [];
  let cur = "";
  let curBytes = 0;
  for (const ch of payload) {
    const chBytes = utf8Encoder.encode(ch).length;
    if (cur && curBytes + chBytes > cap) {
      chunks.push(cur);
      cur = ch;
      curBytes = chBytes;
    } else {
      cur += ch;
      curBytes += chBytes;
    }
  }
  if (cur) chunks.push(cur);
  return chunks;
}

type TerminalImeCommitChannel = "input" | "comp";

interface PendingXtermCommit {
  data: string;
  normData: string;
  inputRemaining: string;
  compRemaining: string;
  at: number;
}

interface TerminalImeBridgeInternals {
  isDisposed(): boolean;
  hasPendingInputRescue(): boolean;
  setPendingFlushCancel(cancel: (() => void) | null): void;
  trackTimer(id: ReturnType<typeof setTimeout>): void;
  untrackTimer(id: ReturnType<typeof setTimeout>): void;
}

const bridgeInternals = new WeakMap<TerminalImeBridge, TerminalImeBridgeInternals>();

/**
 * Bridges macOS WKWebView & desktop browser IME commits (`。`, `，`, `？`, `“”`, phrases, voice IME)
 * onto xterm.js without duplicate sends, wiped textarea offsets, or swallowed XPC commits.
 */
export function attachTerminalImeBridge(
  textarea: HTMLTextAreaElement | null | undefined,
  onCommit: (data: string) => void,
  opts?: AttachTerminalImeOptions,
): TerminalImeBridge {
  let composing = false;
  let disposed = false;
  let emittedSeq = 0;
  let resetSeq = 0;
  let beforeInputSeq: number | null = null;
  let captureSeq: number | null = null;
  let compStartedAt: number | null = null;
  let lastCompEnd: { data: string; at: number } | null = null;
  let lastPasteAt = 0;
  let lastActivityAt = Date.now();
  let lastTextareaValue = textarea?.value ?? "";
  let syncedValue = textarea?.value ?? "";
  let pendingInputRescues = 0;
  let pendingFlushCancel: (() => void) | null = null;
  let compactTimer: ReturnType<typeof setTimeout> | null = null;
  const idleCompactMs =
    typeof opts?.idleCompactAfterMs === "number" && Number.isFinite(opts.idleCompactAfterMs) && opts.idleCompactAfterMs > 0
      ? opts.idleCompactAfterMs
      : IDLE_COMPACT_AFTER_MS;
  const xtermCommits: PendingXtermCommit[] = [];
  const timers = new Set<ReturnType<typeof setTimeout>>();

  const emitTelemetry = (event: TerminalImeTelemetryEvent, meta: Record<string, number | string | boolean>) => {
    try {
      opts?.onTelemetry?.(event, meta);
    } catch {
      // ignore telemetry failures
    }
  };

  const cleanupConsumedCommits = () => {
    for (let i = xtermCommits.length - 1; i >= 0; i -= 1) {
      const c = xtermCommits[i]!;
      if (!c.inputRemaining && !c.compRemaining) {
        xtermCommits.splice(i, 1);
      }
    }
  };

  const pruneCommits = (now: number) => {
    while (xtermCommits.length > 0 && now - xtermCommits[0]!.at > COMMIT_MATCH_WINDOW_MS) {
      xtermCommits.shift();
    }
  };

  const pushCommitEntry = (data: string, inputRemaining: string, compRemaining: string, at: number) => {
    const normData = unwrapTerminalCommitText(data);
    if (!inputRemaining && !compRemaining) return;
    pruneCommits(at);
    xtermCommits.push({
      data,
      normData,
      inputRemaining,
      compRemaining,
      at,
    });
    if (xtermCommits.length > MAX_PENDING_XTERM_COMMITS) xtermCommits.shift();
  };

  /**
   * Matches `data` against xterm's pending commit stream for an independent `channel` (`input` vs `comp`),
   * preventing `onBubbleInput` (+12ms) from starving `onCompositionEnd` (+14ms), while supporting both:
   * - prefix-slice consumption on coalesced xterm commits (e.g. xterm `"flow"` vs DOM `"f","l","o","w"`), and
   * - multi-commit concatenation on split xterm commits (e.g. xterm `"调","研"` vs `compositionend` `"调研"`).
   */
  const consumeMatchingXtermCommit = (
    data: string,
    sinceAt: number,
    channel: TerminalImeCommitChannel,
  ): boolean => {
    const now = Date.now();
    pruneCommits(now);
    const normTarget = unwrapTerminalCommitText(data);
    if (!normTarget) return false;
    const field: "inputRemaining" | "compRemaining" = channel === "input" ? "inputRemaining" : "compRemaining";

    const eligible: PendingXtermCommit[] = [];
    for (const c of xtermCommits) {
      if (c.at < sinceAt - 4) continue;
      if (c[field].length > 0) eligible.push(c);
    }
    if (eligible.length === 0) return false;

    const tryConsumeStreamPrefix = (targetText: string): boolean => {
      for (let start = 0; start < eligible.length; start += 1) {
        let needed = targetText;
        const plan: Array<{ entry: PendingXtermCommit; consumeLen: number }> = [];
        for (let j = start; j < eligible.length && needed.length > 0; j += 1) {
          const entry = eligible[j]!;
          const rem = entry[field];
          if (rem.startsWith(needed)) {
            plan.push({ entry, consumeLen: needed.length });
            needed = "";
            break;
          }
          if (needed.startsWith(rem)) {
            plan.push({ entry, consumeLen: rem.length });
            needed = needed.slice(rem.length);
          } else {
            break;
          }
        }
        if (needed.length === 0) {
          for (const step of plan) {
            step.entry[field] = step.entry[field].slice(step.consumeLen);
          }
          cleanupConsumedCommits();
          return true;
        }
      }
      return false;
    };

    if (tryConsumeStreamPrefix(normTarget)) return true;

    // Hybrid split/coalesced composition boundary: if a recent compositionend text sits at the head of
    // inputRemaining (never consumed by an input event) immediately followed by normTarget, consume both.
    if (
      channel === "input" &&
      lastCompEnd &&
      now - lastCompEnd.at <= COMMIT_MATCH_WINDOW_MS
    ) {
      const normComp = unwrapTerminalCommitText(lastCompEnd.data);
      if (normComp && tryConsumeStreamPrefix(normComp + normTarget)) {
        return true;
      }
    }

    // Long voice dictation fallback when xterm slices slightly differently from CompositionEvent.data.
    if (normTarget.length >= 16) {
      const fallback = eligible.find((c) => {
        const rem = c[field];
        return rem.endsWith(normTarget) || (rem.length >= 8 && normTarget.endsWith(rem));
      });
      if (fallback) {
        fallback[field] = "";
        cleanupConsumedCommits();
        return true;
      }
    }

    return false;
  };

  const consumeLatestMatchingXtermCommit = (
    data: string,
    channel: TerminalImeCommitChannel,
    maxTailEntries: number,
  ): boolean => {
    const normTarget = unwrapTerminalCommitText(data);
    if (!normTarget || xtermCommits.length === 0 || maxTailEntries <= 0) return false;
    const field: "inputRemaining" | "compRemaining" = channel === "input" ? "inputRemaining" : "compRemaining";
    const startIdx = Math.max(0, xtermCommits.length - maxTailEntries);
    let combined = "";
    for (let i = startIdx; i < xtermCommits.length; i += 1) {
      combined += xtermCommits[i]![field];
    }
    if (combined === normTarget) {
      for (let i = startIdx; i < xtermCommits.length; i += 1) {
        xtermCommits[i]![field] = "";
      }
      cleanupConsumedCommits();
      return true;
    }
    const last = xtermCommits[xtermCommits.length - 1]!;
    if (last[field] === normTarget) {
      last[field] = "";
      cleanupConsumedCommits();
      return true;
    }
    return false;
  };

  const recordRescueCommit = (data: string, sourceChannel: TerminalImeCommitChannel) => {
    const normData = unwrapTerminalCommitText(data);
    if (!normData) return;
    const now = Date.now();
    // Satisfy ONLY the opposite channel so paired input/compositionend never double-rescue,
    // while repeated dropped commits on the same channel still rescue independently.
    pushCommitEntry(
      data,
      sourceChannel === "comp" ? normData : "",
      sourceChannel === "input" ? normData : "",
      now,
    );
  };

  let onPostXtermData: () => void = () => {};

  const handleXtermData = (data: string) => {
    if (!data) return;
    lastActivityAt = Date.now();
    emittedSeq += 1;
    const normData = unwrapTerminalCommitText(data);
    if (normData) {
      pushCommitEntry(data, normData, normData, lastActivityAt);
    }
    if (textarea && !composing) {
      const isPureControl = /^[\x00-\x1f\x7f]+$/.test(normData) || (data.startsWith("\x1b") && normData === data);
      if (!pendingFlushCancel || !isPureControl) {
        syncedValue = textarea.value;
      }
    }
    onCommit(data);
    onPostXtermData();
  };

  if (!textarea) {
    const nullBridge: TerminalImeBridge = {
      handleXtermData,
      isComposing: () => false,
      syncCompositionOverlay: () => {},
      resetBuffer: () => {
        if (disposed) return resetSeq;
        syncedValue = "";
        resetSeq += 1;
        return resetSeq;
      },
      getResetSeq: () => resetSeq,
      getSyncedValue: () => syncedValue,
      setSyncedValue: (value: string) => {
        syncedValue = value;
      },
      dispose: () => {
        disposed = true;
      },
    };
    return nullBridge;
  }

  textarea.setAttribute?.("autocorrect", "off");
  textarea.setAttribute?.("autocapitalize", "off");
  textarea.setAttribute?.("autocomplete", "off");
  textarea.spellcheck = false;

  const scheduleTimer = (ms: number, fn: () => void) => {
    const id = setTimeout(() => {
      timers.delete(id);
      if (!disposed) fn();
    }, ms);
    timers.add(id);
  };

  const resetBuffer = (): number => {
    if (disposed || composing) return resetSeq;
    pendingFlushCancel?.();
    if (compactTimer !== null) {
      clearTimeout(compactTimer);
      compactTimer = null;
    }
    textarea.value = "";
    lastTextareaValue = "";
    syncedValue = "";
    beforeInputSeq = null;
    captureSeq = null;
    resetSeq += 1;
    return resetSeq;
  };

  // Never reset textarea.value during active composition; xterm CompositionHelper relies on monotonic offsets.
  // Clear buffered text cleanly after a short idle pause so WebKitGTK/fcitx5 never accumulates stale history.
  const scheduleLongIdleCompact = () => {
    if (disposed || composing || textarea.value.length <= IDLE_COMPACT_MIN_LEN) return;
    if (compactTimer !== null) clearTimeout(compactTimer);
    const arm = (delayMs: number) => {
      compactTimer = setTimeout(() => {
        compactTimer = null;
        if (disposed || composing || textarea.value.length <= IDLE_COMPACT_MIN_LEN) return;
        const elapsed = Date.now() - lastActivityAt;
        if (elapsed >= idleCompactMs) {
          resetBuffer();
        } else {
          arm(Math.max(16, idleCompactMs - elapsed));
        }
      }, delayMs);
      (compactTimer as unknown as { unref?: () => void }).unref?.();
    };
    arm(idleCompactMs);
  };

  onPostXtermData = () => {
    if (!composing) scheduleLongIdleCompact();
  };

  const findCompositionView = (): HTMLElement | null => {
    const parent = textarea.parentElement as { querySelector?: (sel: string) => Element | null } | null;
    if (!parent || typeof parent.querySelector !== "function") return null;
    return parent.querySelector(".composition-view") as HTMLElement | null;
  };

  const findScreenElement = (): HTMLElement | null => {
    const closestScreen = (textarea as unknown as { closest?: (sel: string) => Element | null }).closest?.(
      ".xterm-screen",
    ) as HTMLElement | null;
    if (closestScreen && typeof closestScreen.getBoundingClientRect === "function") {
      const r = closestScreen.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return closestScreen;
    }
    let cur = textarea.parentElement as HTMLElement | null;
    for (let depth = 0; cur && depth < 4; depth += 1) {
      if (typeof cur.getBoundingClientRect === "function") {
        const r = cur.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return cur;
      }
      cur = cur.parentElement as HTMLElement | null;
    }
    return null;
  };

  const clearStuckCompositionView = () => {
    if (composing) return;
    const compView = findCompositionView();
    if (!compView) return;
    compView.classList?.remove("active");
    compView.classList?.remove("tp-ime-clamped");
    const styleObj = compView.style as CSSStyleDeclaration & Record<string, unknown>;
    if (typeof styleObj?.removeProperty === "function") {
      styleObj.removeProperty("--tp-ime-left");
      styleObj.removeProperty("--tp-ime-top");
      styleObj.removeProperty("--tp-ime-max-w");
      styleObj.removeProperty("--tp-ime-line-h");
    }
    if (compView.textContent) compView.textContent = "";
  };

  const clampCompositionOverlay = () => {
    if (!composing) return;
    const compView = findCompositionView();
    const screenEl = findScreenElement();
    if (!compView || !screenEl) return;
    if (typeof screenEl.scrollLeft === "number" && screenEl.scrollLeft !== 0) screenEl.scrollLeft = 0;
    const screenRect = screenEl.getBoundingClientRect();
    if (screenRect.width <= 0 || screenRect.height <= 0) return;

    const taLeft = textarea.style ? parseFloat(textarea.style.left || "") : Number.NaN;
    const taTop = textarea.style ? parseFloat(textarea.style.top || "") : Number.NaN;
    const curLeft = Number.isFinite(taLeft) && taLeft >= 0 ? taLeft : parseFloat(compView.style?.left || "0") || 0;
    const curTop = Number.isFinite(taTop) && taTop >= 0 ? taTop : parseFloat(compView.style?.top || "0") || 0;
    const cellH = parseFloat(compView.style?.lineHeight || compView.style?.height || "18") || 18;
    const initialHeight = compView.offsetHeight || cellH;
    const firstPass = clampCompositionOverlayLayout({
      cursorLeft: curLeft,
      cursorTop: curTop,
      cellHeight: cellH,
      screenWidth: screenRect.width,
      screenHeight: screenRect.height,
      naturalWidth: compView.offsetWidth || Math.min(screenRect.width, (compView.textContent?.length ?? 1) * 14),
      naturalHeight: initialHeight,
    });
    if (compView.style) {
      compView.classList?.add?.("tp-ime-clamped");
      const setCssVar = (name: string, val: string) => {
        const s = compView.style as CSSStyleDeclaration & Record<string, string>;
        if (typeof s.setProperty === "function") s.setProperty(name, val);
        else s[name] = val;
      };
      setCssVar("--tp-ime-max-w", `${firstPass.maxWidth}px`);
      setCssVar("--tp-ime-left", `${firstPass.left}px`);
      setCssVar("--tp-ime-line-h", `${Math.max(12, Math.round(cellH))}px`);
      compView.style.maxWidth = `${firstPass.maxWidth}px`;
      if (firstPass.left !== Math.round(curLeft)) {
        compView.style.left = `${firstPass.left}px`;
      }
      const wrappedHeight = compView.offsetHeight || cellH;
      const finalPass =
        wrappedHeight > initialHeight
          ? clampCompositionOverlayLayout({
              cursorLeft: curLeft,
              cursorTop: curTop,
              cellHeight: cellH,
              screenWidth: screenRect.width,
              screenHeight: screenRect.height,
              naturalWidth: compView.offsetWidth || firstPass.maxWidth,
              naturalHeight: wrappedHeight,
            })
          : firstPass;
      setCssVar("--tp-ime-top", `${finalPass.top}px`);
      setCssVar("--tp-ime-left", `${finalPass.left}px`);
      setCssVar("--tp-ime-max-w", `${finalPass.maxWidth}px`);
      if (finalPass.top !== Math.round(curTop)) {
        compView.style.top = `${finalPass.top}px`;
      }
    }
  };

  const captureHost: EventTarget = textarea.parentElement ?? textarea;

  const onCaptureInput = (ev: Event) => {
    if (ev.target !== textarea) return;
    lastActivityAt = Date.now();
    captureSeq = emittedSeq;
  };

  const onBeforeInput = (ev: Event) => {
    if (ev.target !== textarea) return;
    lastActivityAt = Date.now();
    beforeInputSeq = emittedSeq;
  };

  const onCompositionStart = () => {
    composing = true;
    pendingFlushCancel?.();
    if (compactTimer !== null) {
      clearTimeout(compactTimer);
      compactTimer = null;
    }
    const now = Date.now();
    lastActivityAt = now;
    compStartedAt = now;
    lastTextareaValue = textarea.value;
    syncedValue = textarea.value;
    beforeInputSeq = null;
    captureSeq = null;
    lastCompEnd = null;
    clampCompositionOverlay();
    scheduleTimer(0, clampCompositionOverlay);
  };

  const onCompositionUpdate = () => {
    lastActivityAt = Date.now();
    clampCompositionOverlay();
    scheduleTimer(0, clampCompositionOverlay);
    scheduleTimer(4, clampCompositionOverlay);
  };

  const onCompositionEnd = (ev: Event) => {
    composing = false;
    const endedAt = Date.now();
    lastActivityAt = endedAt;
    lastTextareaValue = textarea.value;
    const compData = (ev as CompositionEvent).data ?? "";
    const compSinceAt =
      compStartedAt !== null
        ? Math.min(endedAt, Math.max(compStartedAt, endedAt - COMMIT_MATCH_WINDOW_MS))
        : endedAt;
    compStartedAt = null;
    if (compData) lastCompEnd = { data: compData, at: endedAt };
    const settleMs = compData.length > 64 ? 20 : COMP_SETTLE_MS;
    scheduleTimer(settleMs, () => {
      if (composing) return;
      if (compData && !consumeMatchingXtermCommit(compData, compSinceAt, "comp")) {
        emitTelemetry("rescue_comp", { chars: compData.length });
        recordRescueCommit(compData, "comp");
        if (!composing && !pendingFlushCancel) {
          syncedValue = textarea.value;
        }
        onCommit(compData);
      }
      clearStuckCompositionView();
      scheduleLongIdleCompact();
    });
  };

  const onPaste = (ev: Event) => {
    composing = false;
    pendingFlushCancel?.();
    lastPasteAt = Date.now();
    lastActivityAt = lastPasteAt;
    syncedValue = textarea.value;
    if ((ev as ClipboardEvent).clipboardData) {
      ev.preventDefault?.();
    }
    scheduleTimer(0, () => {
      lastTextareaValue = textarea.value;
      syncedValue = textarea.value;
      clearStuckCompositionView();
    });
  };

  const onBubbleInput = (ev: Event) => {
    const inputEv = ev as InputEvent;
    lastActivityAt = Date.now();
    const curVal = textarea.value;
    if (composing || inputEv.isComposing) {
      beforeInputSeq = null;
      captureSeq = null;
      lastTextareaValue = curVal;
      if (composing) scheduleTimer(0, clampCompositionOverlay);
      return;
    }

    const inputType = typeof inputEv.inputType === "string" ? inputEv.inputType : "";
    if (inputType === "insertFromPaste" || Date.now() - lastPasteAt < PASTE_SUPPRESS_MS) {
      beforeInputSeq = null;
      captureSeq = null;
      lastTextareaValue = curVal;
      emitTelemetry("paste_dedup", { inputType: inputType || "recent_paste" });
      scheduleLongIdleCompact();
      return;
    }
    const baselineSeq = beforeInputSeq ?? captureSeq ?? emittedSeq;
    beforeInputSeq = null;
    captureSeq = null;

    const prevVal = lastTextareaValue;
    lastTextareaValue = curVal;

    const isAllowedCommitType =
      !inputType || COMMIT_INPUT_TYPES.has(inputType) || inputType === "insertCompositionText";
    let rawData = typeof inputEv.data === "string" ? inputEv.data : "";
    if (!rawData && inputEv.data == null && isAllowedCommitType && curVal.length > prevVal.length) {
      // Android / HarmonyOS WebViews often fire `input` with `e.data === null` after appending to textarea.value.
      rawData = diffTerminalTextareaChange(prevVal, curVal);
    }
    if (!rawData || !isAllowedCommitType) {
      scheduleLongIdleCompact();
      return;
    }

    const now = Date.now();
    if (
      (!inputType ||
        inputType === "insertText" ||
        inputType === "insertFromComposition" ||
        inputType === "insertCompositionText" ||
        inputType === "insertReplacementText") &&
      lastCompEnd &&
      lastCompEnd.data === rawData &&
      now - lastCompEnd.at < COMP_END_SUPPRESS_MS
    ) {
      scheduleLongIdleCompact();
      return;
    }

    // Preserve strict FIFO order across pending input rescues:
    // - If xterm emitted synchronously for THIS input event (`emittedSeq > baselineSeq`), consume its tail entry immediately.
    // - Otherwise, only consume immediately when no earlier input rescues are still queued ahead of us.
    if (emittedSeq > baselineSeq) {
      consumeLatestMatchingXtermCommit(rawData, "input", emittedSeq - baselineSeq);
      scheduleLongIdleCompact();
      return;
    }
    if (pendingInputRescues === 0 && consumeMatchingXtermCommit(rawData, now, "input")) {
      scheduleLongIdleCompact();
      return;
    }

    // Wait past xterm's 0ms _handleAnyTextareaChanges timer before rescuing dropped WKWebView/Android/Harmony commits.
    pendingInputRescues += 1;
    scheduleTimer(INPUT_SETTLE_MS, () => {
      pendingInputRescues = Math.max(0, pendingInputRescues - 1);
      if (composing) return;
      if (!consumeMatchingXtermCommit(rawData, now, "input")) {
        emitTelemetry("rescue_xpc", { chars: rawData.length, inputType: inputType || "unknown" });
        recordRescueCommit(rawData, "input");
        if (!composing && !pendingFlushCancel) {
          syncedValue = textarea.value;
        }
        onCommit(rawData);
      }
      scheduleLongIdleCompact();
    });
  };

  captureHost.addEventListener("input", onCaptureInput, true);
  textarea.addEventListener("beforeinput", onBeforeInput, true);
  textarea.addEventListener("compositionstart", onCompositionStart);
  textarea.addEventListener("compositionupdate", onCompositionUpdate);
  textarea.addEventListener("compositionend", onCompositionEnd);
  textarea.addEventListener("paste", onPaste);
  textarea.addEventListener("input", onBubbleInput);

  const bridge: TerminalImeBridge = {
    handleXtermData,
    isComposing: () => composing,
    syncCompositionOverlay: clampCompositionOverlay,
    resetBuffer,
    getResetSeq: () => resetSeq,
    getSyncedValue: () => syncedValue,
    setSyncedValue: (value: string) => {
      syncedValue = value;
    },
    dispose: () => {
      disposed = true;
      pendingFlushCancel?.();
      pendingInputRescues = 0;
      if (compactTimer !== null) {
        clearTimeout(compactTimer);
        compactTimer = null;
      }
      for (const id of timers) clearTimeout(id);
      timers.clear();
      captureHost.removeEventListener("input", onCaptureInput, true);
      textarea.removeEventListener("beforeinput", onBeforeInput, true);
      textarea.removeEventListener("compositionstart", onCompositionStart);
      textarea.removeEventListener("compositionupdate", onCompositionUpdate);
      textarea.removeEventListener("compositionend", onCompositionEnd);
      textarea.removeEventListener("paste", onPaste);
      textarea.removeEventListener("input", onBubbleInput);
    },
  };

  bridgeInternals.set(bridge, {
    isDisposed: () => disposed,
    hasPendingInputRescue: () => pendingInputRescues > 0,
    setPendingFlushCancel: (cancel) => {
      pendingFlushCancel = cancel;
    },
    trackTimer: (id) => {
      timers.add(id);
    },
    untrackTimer: (id) => {
      timers.delete(id);
    },
  });

  return bridge;
}

const patchedCompositionHelpers = new WeakSet<XtermCompositionHelperLike>();

/**
 * Patches xterm.js `CompositionHelper` so:
 * 1. `updateCompositionElements` keeps the inline preedit overlay clamped inside `.xterm-screen`.
 * 2. `compositionstart` and `_finalizeComposition` cancel any pending `_handleAnyTextareaChanges` flush
 *    and keep the shared `imeBridge` `syncedValue` baseline atomically synchronized across composition boundaries.
 * 3. `_handleAnyTextareaChanges` coalesces overlapping `keyCode === 229` calls into a SINGLE pending
 *    `setTimeout(0)` flush sharing one monotonic `syncedValue` baseline, skips while `_isComposing` or
 *    `_isSendingComposition` is active, and emits ONLY `diffTerminalTextareaChange(syncedValue, newValue)`
 *    guarded by monotonic `imeBridge.getResetSeq()`.
 */
export function patchXtermCompositionHelper(
  compHelper: XtermCompositionHelperLike | null | undefined,
  imeBridge: TerminalImeBridge,
): boolean {
  if (!compHelper || patchedCompositionHelpers.has(compHelper)) return false;
  const internals = bridgeInternals.get(imeBridge);
  let patched = false;

  let pendingTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingResetSeq = -1;

  const clearPendingFlush = () => {
    if (pendingTimer !== null) {
      clearTimeout(pendingTimer);
      pendingTimer = null;
    }
    pendingResetSeq = -1;
    internals?.setPendingFlushCancel(null);
  };

  if (typeof compHelper.updateCompositionElements === "function") {
    const origUpdate = compHelper.updateCompositionElements.bind(compHelper);
    compHelper.updateCompositionElements = (recursed?: boolean) => {
      origUpdate(recursed);
      imeBridge.syncCompositionOverlay();
    };
    patched = true;
  }

  if (typeof compHelper.compositionstart === "function") {
    const origCompositionStart = compHelper.compositionstart;
    compHelper.compositionstart = function patchedCompositionStart(this: XtermCompositionHelperLike) {
      clearPendingFlush();
      origCompositionStart.call(this);
      if (this._textarea) {
        imeBridge.setSyncedValue(this._textarea.value);
      }
    };
    patched = true;
  }

  if (typeof compHelper._finalizeComposition === "function") {
    const origFinalize = compHelper._finalizeComposition;
    compHelper._finalizeComposition = function patchedFinalizeComposition(
      this: XtermCompositionHelperLike,
      waitForPropagation: boolean,
    ) {
      clearPendingFlush();
      const myResetSeq = imeBridge.getResetSeq();
      origFinalize.call(this, waitForPropagation);
      const ta = this._textarea;
      if (!ta) return;
      if (!waitForPropagation) {
        if (
          !this._isComposing &&
          !this._isSendingComposition &&
          !imeBridge.isComposing() &&
          imeBridge.getResetSeq() === myResetSeq
        ) {
          imeBridge.setSyncedValue(ta.value);
        }
        return;
      }
      const syncId = setTimeout(() => {
        internals?.untrackTimer(syncId);
        if (internals?.isDisposed()) return;
        if (
          !this._isComposing &&
          !this._isSendingComposition &&
          !imeBridge.isComposing() &&
          imeBridge.getResetSeq() === myResetSeq &&
          pendingTimer === null
        ) {
          imeBridge.setSyncedValue(ta.value);
        }
      }, 0);
      internals?.trackTimer(syncId);
    };
    patched = true;
  }

  if (
    typeof compHelper._handleAnyTextareaChanges === "function" &&
    compHelper._textarea &&
    typeof compHelper._coreService?.triggerDataEvent === "function"
  ) {
    compHelper._handleAnyTextareaChanges = function patchedHandleAnyTextareaChanges(
      this: XtermCompositionHelperLike,
    ) {
      const ta = this._textarea;
      const coreService = this._coreService;
      if (!ta || !coreService) return;
      if (internals?.isDisposed()) return;
      if (this._isComposing || this.isComposing || this._isSendingComposition || imeBridge.isComposing()) {
        return;
      }
      const myResetSeq = imeBridge.getResetSeq();
      if (pendingTimer !== null) {
        if (pendingResetSeq === myResetSeq) {
          return;
        }
        clearPendingFlush();
      }

      const curVal = ta.value;
      const curSynced = imeBridge.getSyncedValue();
      const preservePendingInputBase =
        Boolean(internals?.hasPendingInputRescue()) &&
        curVal.length > curSynced.length &&
        curVal.startsWith(curSynced);
      if (!preservePendingInputBase) {
        imeBridge.setSyncedValue(curVal);
      }

      pendingResetSeq = myResetSeq;
      internals?.setPendingFlushCancel(clearPendingFlush);
      pendingTimer = setTimeout(() => {
        pendingTimer = null;
        pendingResetSeq = -1;
        internals?.setPendingFlushCancel(null);
        if (internals?.isDisposed()) return;
        if (this._isComposing || this.isComposing || this._isSendingComposition || imeBridge.isComposing()) {
          return;
        }
        if (imeBridge.getResetSeq() !== myResetSeq) return;
        const newValue = ta.value;
        const prevBaseValue = imeBridge.getSyncedValue();
        if (newValue === prevBaseValue) {
          this._dataAlreadySent = "";
          return;
        }
        const diff = diffTerminalTextareaChange(prevBaseValue, newValue);
        imeBridge.setSyncedValue(newValue);
        this._dataAlreadySent = diff;
        if (diff.length > 0) {
          coreService.triggerDataEvent(diff, true);
        } else if (newValue.length < prevBaseValue.length) {
          coreService.triggerDataEvent("\x7f", true);
        }
      }, 0);
    };
    patched = true;
  }

  if (patched) patchedCompositionHelpers.add(compHelper);
  return patched;
}
