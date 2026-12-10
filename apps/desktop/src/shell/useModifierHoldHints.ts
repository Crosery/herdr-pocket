import { createElement, useEffect } from "react";
import { native, type OsModifierState } from "../lib/native";
import { createStore, settingsStore } from "../lib/store";
import { isImeKeyEvent } from "../lib/terminalIme";
import { trackModifierGhostBlocked, trackModifierHudHide, trackModifierHudShow } from "../lib/uiTelemetry";
import {
  chordFromModifierEvent,
  chordIncludesPrefix,
  chordOfKeys,
  IS_MAC,
  remainingSuffixChip,
  SHORTCUTS,
  shortcutText,
  type ShortcutId,
  type ShortcutModifierChord,
} from "./shortcuts";

export const HOLD_DELAY_MS = 350;
const OS_MODIFIER_POLL_MS = 160;

export const modifierChordStore = createStore<ShortcutModifierChord | null>(null);

export function useActiveModifierChord(): ShortcutModifierChord | null {
  return modifierChordStore.use((s) => s);
}

/** Resolves the active shortcut chord from OS HID modifier flags (returns null if OS unsupported or Mod not held). */
export function chordFromOsModifiers(
  state: OsModifierState,
  isMac = IS_MAC,
): ShortcutModifierChord | null {
  if (!state.supported) return null;
  return chordFromModifierEvent(
    {
      metaKey: state.meta,
      ctrlKey: state.ctrl,
      altKey: state.alt,
      shiftKey: state.shift,
    },
    isMac,
  );
}

function isModifierKeyName(key: string): boolean {
  return key === "Meta" || key === "Control" || key === "Alt" || key === "Shift";
}

function isPrimaryModifierKeyName(key: string, isMac: boolean): boolean {
  return isMac ? key === "Meta" : key === "Control";
}

export interface ModifierKeyLike {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  repeat?: boolean;
  isTrusted?: boolean;
  isComposing?: boolean;
  keyCode?: number;
}

export interface ModifierPointerLike {
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

export interface ModifierHudTriggerMeta {
  trigger: "keydown" | "os_poll";
  lastInputEvent: "clipboard" | "ime" | "none";
  sinceLastPasteOrImeMs: number | null;
}

export interface ModifierHoldControllerDeps {
  isMac?: boolean;
  holdDelayMs?: number;
  pollIntervalMs?: number;
  /** Wall-clock reader used strictly for telemetry context reporting (never for gating decisions). */
  nowFn?: () => number;
  hasOpenDialog: () => boolean;
  isWindowActive: () => boolean;
  nativeAvailable: () => boolean;
  queryOsModifiers: () => Promise<OsModifierState>;
  onChordChange: (next: ShortcutModifierChord | null, reason?: string, meta?: ModifierHudTriggerMeta) => void;
  onGhostBlocked: (
    expected: ShortcutModifierChord,
    os: OsModifierState,
    source: "os_hid" | "unfocused" | "dom_mismatch",
  ) => void;
  setTimeoutFn?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimeoutFn?: (id: ReturnType<typeof setTimeout>) => void;
  setIntervalFn?: (fn: () => void, ms: number) => ReturnType<typeof setInterval>;
  clearIntervalFn?: (id: ReturnType<typeof setInterval>) => void;
}

export interface ModifierHoldController {
  onKeyDown: (e: ModifierKeyLike) => void;
  onKeyUp: (e: ModifierKeyLike) => void;
  onClipboard: () => void;
  onImeOrInput: () => void;
  onPointerDown: () => void;
  onWheel: () => void;
  onBlur: () => void;
  onVisibilityHidden: () => void;
  onPointerMove: (e: ModifierPointerLike) => void;
  dispose: () => void;
  getState: () => {
    activeChord: ShortcutModifierChord | null;
    pendingChord: ShortcutModifierChord | null;
    chordConsumed: boolean;
    timerArmed: boolean;
  };
}

/**
 * Deterministic modifier-hold state machine with causal `chordConsumed` lock (zero magic time windows):
 * - Once any non-modifier keydown, clipboard (`paste`/`copy`/`cut`), text input, IME composition,
 *   or voice insertion occurs, the current modifier press is causally consumed and CANNOT arm the
 *   hold HUD on subsequent non-modifier `keyup` (e.g. voice-IME synthetic `⌘V`) or key repeats.
 * - `chordConsumed` unlocks only when the primary modifier actually releases (`keyup`), window
 *   blurs/resets, or a fresh non-repeat primary modifier `keydown` begins.
 */
export function createModifierHoldController(deps: ModifierHoldControllerDeps): ModifierHoldController {
  const isMac = deps.isMac ?? IS_MAC;
  const holdDelayMs = deps.holdDelayMs ?? HOLD_DELAY_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? OS_MODIFIER_POLL_MS;
  const nowFn = deps.nowFn ?? Date.now;
  const scheduleTimeout = deps.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms));
  const cancelTimeout = deps.clearTimeoutFn ?? ((id) => clearTimeout(id));
  const scheduleInterval = deps.setIntervalFn ?? ((fn, ms) => setInterval(fn, ms));
  const cancelInterval = deps.clearIntervalFn ?? ((id) => clearInterval(id));

  let disposed = false;
  let gen = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let pollInFlight = false;
  let activeChord: ShortcutModifierChord | null = null;
  let pendingChord: ShortcutModifierChord | null = null;
  let chordConsumed = false;
  let lastInputEvent: "clipboard" | "ime" | "none" = "none";
  let lastInputAt: number | null = null;

  const buildTriggerMeta = (trigger: "keydown" | "os_poll"): ModifierHudTriggerMeta => ({
    trigger,
    lastInputEvent,
    sinceLastPasteOrImeMs: lastInputAt !== null ? Math.max(0, Math.round(nowFn() - lastInputAt)) : null,
  });

  const stopPolling = () => {
    if (pollTimer !== null) {
      cancelInterval(pollTimer);
      pollTimer = null;
    }
  };

  const applyChord = (
    next: ShortcutModifierChord | null,
    reason?: string,
    trigger: "keydown" | "os_poll" = "keydown",
  ) => {
    if (activeChord === next) return;
    const prev = activeChord;
    activeChord = next;
    if (next) {
      if (!prev) startPolling();
    } else {
      stopPolling();
    }
    deps.onChordChange(next, reason, next ? buildTriggerMeta(trigger) : undefined);
  };

  const cancel = (reason = "cancelled") => {
    gen += 1;
    if (timer !== null) {
      cancelTimeout(timer);
      timer = null;
    }
    pendingChord = null;
    applyChord(null, reason);
  };

  const consumeAndCancel = (reason: string) => {
    chordConsumed = true;
    cancel(reason);
  };

  const releaseAndCancel = (reason: string) => {
    chordConsumed = false;
    cancel(reason);
  };

  const startPolling = () => {
    if (pollTimer !== null || !deps.nativeAvailable()) return;
    pollTimer = scheduleInterval(() => {
      if (disposed || activeChord === null || pollInFlight) return;
      const myGen = gen;
      pollInFlight = true;
      void deps
        .queryOsModifiers()
        .then((os) => {
          if (disposed || myGen !== gen || activeChord === null) return;
          if (!deps.isWindowActive()) {
            releaseAndCancel("blur");
            return;
          }
          if (!os.supported) return;
          const osChord = chordFromOsModifiers(os, isMac);
          if (!osChord) {
            releaseAndCancel("os_poll_released");
            return;
          }
          if (osChord !== activeChord) {
            pendingChord = osChord;
            applyChord(osChord, undefined, "os_poll");
          }
        })
        .finally(() => {
          pollInFlight = false;
        });
    }, pollIntervalMs);
  };

  const armHoldTimer = (chord: ShortcutModifierChord) => {
    if (chordConsumed) return;
    pendingChord = chord;
    if (timer !== null) return;
    const scheduledGen = gen;
    timer = scheduleTimeout(() => {
      timer = null;
      if (disposed || scheduledGen !== gen || !pendingChord || chordConsumed) return;
      if (!deps.isWindowActive() || deps.hasOpenDialog()) {
        deps.onGhostBlocked(
          pendingChord,
          { supported: false, meta: false, ctrl: false, alt: false, shift: false },
          "unfocused",
        );
        releaseAndCancel("blur");
        return;
      }
      const expected = pendingChord;
      if (!deps.nativeAvailable()) {
        applyChord(expected);
        return;
      }
      void deps.queryOsModifiers().then((os) => {
        if (disposed || scheduledGen !== gen || !pendingChord || chordConsumed) return;
        if (!deps.isWindowActive() || deps.hasOpenDialog()) {
          deps.onGhostBlocked(expected, os, "unfocused");
          releaseAndCancel("blur");
          return;
        }
        if (os.supported) {
          const osChord = chordFromOsModifiers(os, isMac);
          if (!osChord) {
            deps.onGhostBlocked(expected, os, "os_hid");
            releaseAndCancel("os_poll_released");
            return;
          }
          pendingChord = osChord;
          applyChord(osChord, undefined, "os_poll");
          return;
        }
        applyChord(expected, undefined, "keydown");
      });
    }, holdDelayMs);
  };

  return {
    onKeyDown(e) {
      if (deps.hasOpenDialog()) {
        consumeAndCancel("dialog");
        return;
      }
      if (e.isTrusted === false || isImeKeyEvent(e as unknown as KeyboardEvent)) {
        consumeAndCancel("ime");
        return;
      }
      if (!isModifierKeyName(e.key)) {
        consumeAndCancel("chord_key");
        return;
      }
      const next = chordFromModifierEvent(e, isMac);
      if (!next) {
        releaseAndCancel("keyup");
        return;
      }
      if (e.repeat) {
        if (activeChord !== null) {
          pendingChord = next;
          applyChord(next);
        }
        return;
      }
      if (chordConsumed) {
        // Only a brand-new non-repeat press of the primary modifier unlocks a previously consumed chord.
        if (!isPrimaryModifierKeyName(e.key, isMac)) return;
        chordConsumed = false;
      }
      if (activeChord !== null) {
        pendingChord = next;
        applyChord(next);
        return;
      }
      armHoldTimer(next);
    },

    onKeyUp(e) {
      const remaining = chordFromModifierEvent(e, isMac);
      if (!remaining || isPrimaryModifierKeyName(e.key, isMac)) {
        releaseAndCancel("keyup");
        return;
      }
      // Never re-arm the hold timer on a non-modifier keyup (e.g. `keyup("v", metaKey=true)` after Cmd+V paste).
      if (activeChord !== null) {
        pendingChord = remaining;
        applyChord(remaining);
      } else if (pendingChord !== null && isModifierKeyName(e.key) && !chordConsumed) {
        pendingChord = remaining;
      }
    },

    onClipboard() {
      lastInputEvent = "clipboard";
      lastInputAt = nowFn();
      consumeAndCancel("clipboard");
    },

    onImeOrInput() {
      lastInputEvent = "ime";
      lastInputAt = nowFn();
      consumeAndCancel("ime");
    },

    onPointerDown() {
      releaseAndCancel("pointerdown");
    },

    onWheel() {
      cancel("wheel");
    },

    onBlur() {
      releaseAndCancel("blur");
    },

    onVisibilityHidden() {
      releaseAndCancel("blur");
    },

    onPointerMove(e) {
      if (pendingChord === null && activeChord === null) return;
      const modHeld = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
      if (!modHeld) {
        if (activeChord === null && pendingChord !== null) {
          deps.onGhostBlocked(
            pendingChord,
            {
              supported: false,
              meta: Boolean(e.metaKey),
              ctrl: Boolean(e.ctrlKey),
              alt: Boolean(e.altKey),
              shift: Boolean(e.shiftKey),
            },
            "dom_mismatch",
          );
        }
        releaseAndCancel("pointer_mismatch");
      }
    },

    dispose() {
      disposed = true;
      releaseAndCancel("unmount");
    },

    getState() {
      return { activeChord, pendingChord, chordConsumed, timerArmed: timer !== null };
    },
  };
}

function inferChordFromText(text: string): ShortcutModifierChord {
  if (/(?:⌥⇧|Alt\+Shift)/i.test(text)) return "Mod+Alt+Shift";
  if (/(?:⇧|Shift)/i.test(text)) return "Mod+Shift";
  if (/(?:⌥|Alt)/i.test(text)) return "Mod+Alt";
  return "Mod";
}

function parseDisplayKeys(displayText: string, chord: ShortcutModifierChord): string[] {
  const cleaned = displayText
    .replace(/^⌘/, "")
    .replace(/^Ctrl\+/i, "")
    .replace(/^[⌥⇧]+/, "")
    .replace(/^(?:Alt\+|Shift\+)+/i, "");
  const parts = chord.split("+");
  return [...parts, cleaned || displayText];
}

export type SpatialHintCorner = "tr" | "br" | "center" | "right" | "left" | "stack" | "top" | "top-right" | "bottom" | "bottom-right";

/** Pure CSS-toggled floating keycap badge matching held modifier prefix `[data-shortcut-hints]`. */
export function SpatialHint({
  text,
  shortcut,
  chord,
  corner = "tr",
  className = "",
}: {
  text?: string;
  shortcut?: ShortcutId;
  chord?: ShortcutModifierChord;
  corner?: SpatialHintCorner;
  className?: string;
}) {
  const displayText = text ?? (shortcut ? shortcutText(shortcut) : "");
  if (!displayText) return null;
  const def = shortcut ? SHORTCUTS.find((x) => x.id === shortcut) : undefined;
  const resolvedChord =
    chord ?? (def ? chordOfKeys(def.keys) ?? inferChordFromText(displayText) : inferChordFromText(displayText));
  const resolvedKeys = def?.keys ?? parseDisplayKeys(displayText, resolvedChord);
  const chipProps: Record<string, string> = {};
  if (chordIncludesPrefix(resolvedChord, "Mod")) {
    const chip = remainingSuffixChip(resolvedKeys, "Mod");
    chipProps["data-chip-mod"] = chip;
    if (chip.length > 2) chipProps["data-wide-mod"] = "1";
  }
  if (chordIncludesPrefix(resolvedChord, "Mod+Shift")) {
    const chip = remainingSuffixChip(resolvedKeys, "Mod+Shift");
    chipProps["data-chip-mod-shift"] = chip;
    if (chip.length > 2) chipProps["data-wide-shift"] = "1";
  }
  if (chordIncludesPrefix(resolvedChord, "Mod+Alt")) {
    const chip = remainingSuffixChip(resolvedKeys, "Mod+Alt");
    chipProps["data-chip-mod-alt"] = chip;
    if (chip.length > 2) chipProps["data-wide-alt"] = "1";
  }
  if (chordIncludesPrefix(resolvedChord, "Mod+Alt+Shift")) {
    const chip = remainingSuffixChip(resolvedKeys, "Mod+Alt+Shift");
    chipProps["data-chip-mod-alt-shift"] = chip;
    if (chip.length > 2) chipProps["data-wide-alt-shift"] = "1";
  }
  return createElement("kbd", {
    className: `v3-spatial-hint pos-${corner}${className ? ` ${className}` : ""}`,
    "data-chord": resolvedChord,
    "aria-hidden": "true",
    ...chipProps,
  });
}

/**
 * Progressive cmux-style modifier hold hints guarded by OS HID polling:
 * prevents WKWebView/NSMenu swallowed keyups or WeType XPC events from popping phantom ⌘ hints.
 */
export function useModifierHoldHints(): void {
  const enabled = settingsStore.use((s) => s.showModifierHoldHints);

  useEffect(() => {
    if (typeof document === "undefined" || typeof window === "undefined") return;
    if (!enabled) {
      const prev = modifierChordStore.get();
      delete document.documentElement.dataset.shortcutHints;
      if (prev !== null) {
        modifierChordStore.set(null);
        trackModifierHudHide(prev, 0, "disabled");
      }
      return;
    }

    let shownAt = 0;
    let prevChord: ShortcutModifierChord | null = null;
    const ctrl = createModifierHoldController({
      isMac: IS_MAC,
      holdDelayMs: HOLD_DELAY_MS,
      pollIntervalMs: OS_MODIFIER_POLL_MS,
      hasOpenDialog: () => Boolean(document.querySelector("[role=dialog][data-state=open]")),
      isWindowActive: () => !document.hidden && document.hasFocus(),
      nativeAvailable: () => native.available(),
      queryOsModifiers: () => native.queryOsModifiers(),
      onChordChange: (next, reason, meta) => {
        if (next) {
          if (!prevChord) {
            shownAt = Date.now();
            trackModifierHudShow(next, meta);
          }
          document.documentElement.dataset.shortcutHints = next;
        } else {
          delete document.documentElement.dataset.shortcutHints;
          if (prevChord) {
            trackModifierHudHide(prevChord, shownAt ? Date.now() - shownAt : 0, reason || "cancelled");
            shownAt = 0;
          }
        }
        prevChord = next;
        if (modifierChordStore.get() !== next) {
          modifierChordStore.set(next);
        }
      },
      onGhostBlocked: (expected, os, source) => {
        trackModifierGhostBlocked(expected, os, source);
      },
      setTimeoutFn: (fn, ms) => window.setTimeout(fn, ms) as unknown as ReturnType<typeof setTimeout>,
      clearTimeoutFn: (id) => window.clearTimeout(id as unknown as number),
      setIntervalFn: (fn, ms) => window.setInterval(fn, ms) as unknown as ReturnType<typeof setInterval>,
      clearIntervalFn: (id) => window.clearInterval(id as unknown as number),
    });

    const onKeyDown = (e: KeyboardEvent) => ctrl.onKeyDown(e);
    const onKeyUp = (e: KeyboardEvent) => ctrl.onKeyUp(e);
    const onClipboardCancel = () => ctrl.onClipboard();
    const onImeCancel = () => ctrl.onImeOrInput();
    const onPointerDown = () => ctrl.onPointerDown();
    const onWheel = () => ctrl.onWheel();
    const onBlur = () => ctrl.onBlur();
    const onPointerMove = (e: PointerEvent | MouseEvent) => ctrl.onPointerMove(e);
    const onVisibility = () => {
      if (document.hidden) ctrl.onVisibilityHidden();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("paste", onClipboardCancel, true);
    window.addEventListener("copy", onClipboardCancel, true);
    window.addEventListener("cut", onClipboardCancel, true);
    window.addEventListener("beforeinput", onImeCancel, true);
    window.addEventListener("input", onImeCancel, true);
    window.addEventListener("compositionstart", onImeCancel, true);
    window.addEventListener("compositionupdate", onImeCancel, true);
    window.addEventListener("compositionend", onImeCancel, true);
    window.addEventListener("contextmenu", onPointerDown, true);
    window.addEventListener("dragstart", onPointerDown, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("wheel", onWheel, true);
    window.addEventListener("pointermove", onPointerMove, true);
    window.addEventListener("blur", onBlur);
    window.addEventListener("pocket:voice-term-input", onImeCancel);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      ctrl.dispose();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("paste", onClipboardCancel, true);
      window.removeEventListener("copy", onClipboardCancel, true);
      window.removeEventListener("cut", onClipboardCancel, true);
      window.removeEventListener("beforeinput", onImeCancel, true);
      window.removeEventListener("input", onImeCancel, true);
      window.removeEventListener("compositionstart", onImeCancel, true);
      window.removeEventListener("compositionupdate", onImeCancel, true);
      window.removeEventListener("compositionend", onImeCancel, true);
      window.removeEventListener("contextmenu", onPointerDown, true);
      window.removeEventListener("dragstart", onPointerDown, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("wheel", onWheel, true);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("pocket:voice-term-input", onImeCancel);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled]);
}
