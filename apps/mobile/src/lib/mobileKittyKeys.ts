/**
 * Mobile Kitty Keyboard Protocol (`CSI u`) & enhanced modifier (`Alt`, `Shift`, `Ctrl`)
 * encoder for `TermKeyboard` and terminal quick actions.
 *
 * Keeps default legacy `padSpecial` / `padChar` contracts intact while enabling unambiguous
 * `Shift+Enter`, `Ctrl+Enter`, `Alt+Enter`, `Alt+Arrow`, `Ctrl+Shift+Arrow`, and `CSI u`
 * sequences for modern terminal TUIs (Claude Code, Codex, OMP, Neovim, Helix, etc.).
 */
import { PAD_SEQ, padChar, padSpecial, type PadSpecial } from "./termpad.ts";

export interface MobileTermModifiers {
  ctrl?: boolean;
  shift?: boolean;
  alt?: boolean;
}

/**
 * Kitty keyboard modifier bitmask per spec:
 * `param = 1 + (shift ? 1 : 0) + (alt ? 2 : 0) + (ctrl ? 4 : 0)`.
 */
const MOD_SHIFT_BIT = 1;
const MOD_ALT_BIT = 2;
const MOD_CTRL_BIT = 4;
const CSI_MOD_BASE = 1;

const KEYCODE_ENTER = 13;
const KEYCODE_TAB = 9;
const KEYCODE_ESC = 27;
const KEYCODE_BACKSPACE = 127;

const CSI_CURSOR_FINAL: Partial<Record<PadSpecial, string>> = {
  up: "A",
  down: "B",
  right: "C",
  left: "D",
  home: "H",
  end: "F",
};

const KITTY_SPECIAL_CODEPOINT: Partial<Record<PadSpecial, number>> = {
  enter: KEYCODE_ENTER,
  tab: KEYCODE_TAB,
  esc: KEYCODE_ESC,
  backspace: KEYCODE_BACKSPACE,
};

export function computeTerminalModifierParam(mods: MobileTermModifiers): number {
  const bits =
    (mods.shift ? MOD_SHIFT_BIT : 0) +
    (mods.alt ? MOD_ALT_BIT : 0) +
    (mods.ctrl ? MOD_CTRL_BIT : 0);
  return bits > 0 ? CSI_MOD_BASE + bits : 0;
}

/**
 * Encodes a special terminal key with optional `Ctrl`/`Shift`/`Alt` modifiers.
 *
 * - When `kittyEnabled` is `true`, modified `Enter`/`Tab`/`Esc`/`Backspace` emit `CSI <code>;<mod>u`,
 *   and modified arrows/Home/End emit `CSI 1;<mod><final>`.
 * - When `kittyEnabled` is `false`, `Alt` uses standard Meta/xterm sequences (`ESC CR`, `CSI 1;3A..D`,
 *   `ESC DEL`) and `Ctrl`/`Shift` delegate to legacy `padSpecial` verbatim.
 */
export function encodeMobileSpecialKey(
  key: PadSpecial,
  mods: MobileTermModifiers,
  kittyEnabled: boolean,
): string {
  const modParam = computeTerminalModifierParam(mods);
  if (modParam === 0) return PAD_SEQ[key];

  const cursorFinal = CSI_CURSOR_FINAL[key];
  if (cursorFinal) {
    return `\x1b[1;${modParam}${cursorFinal}`;
  }

  const specialCp = KITTY_SPECIAL_CODEPOINT[key];
  if (specialCp !== undefined) {
    // Keep standard backtab (`ESC [ Z`) for bare Shift+Tab even in CSI u mode so existing TUIs keep mode-switching cleanly.
    if (key === "tab" && mods.shift && !mods.ctrl && !mods.alt) {
      return "\x1b[Z";
    }
    if (kittyEnabled) {
      return `\x1b[${specialCp};${modParam}u`;
    }
    if (key === "enter") {
      if (mods.alt && !mods.ctrl && !mods.shift) return "\x1b\r";
      if (mods.ctrl && !mods.shift && !mods.alt) return `\x1b[${KEYCODE_ENTER};${modParam}u`;
      if (mods.shift && !mods.ctrl && !mods.alt) return padSpecial("enter", { shift: true });
      return `\x1b[${KEYCODE_ENTER};${modParam}u`;
    }
    if (key === "backspace" && mods.alt && !mods.ctrl && !mods.shift) {
      return "\x1b\x7f";
    }
    if (mods.alt && !mods.ctrl && !mods.shift) {
      return `\x1b${PAD_SEQ[key]}`;
    }
  }

  return padSpecial(key, { ctrl: mods.ctrl, shift: mods.shift });
}

/**
 * Encodes a character key with optional `Ctrl`/`Shift`/`Alt` modifiers.
 *
 * - Plain characters (and `Shift` + letter) pass through unmodified.
 * - `Ctrl+Shift+letter` or `Ctrl+Alt+char` in Kitty mode emit unambiguous `CSI <cp>;<mod>u`.
 * - Single `Ctrl+letter` in legacy mode keeps classic C0 control bytes (`0x01`–`0x1A`, e.g. Ctrl+C `\x03`)
 *   so shells and TUI interrupt handlers always receive the expected byte.
 * - `Alt+char` emits `ESC <char>` in legacy mode or `CSI <cp>;<mod>u` in Kitty mode.
 */
export function encodeMobileCharKey(
  ch: string,
  mods: MobileTermModifiers,
  kittyEnabled: boolean,
): string {
  if (!ch) return "";
  if (!mods.ctrl && !mods.alt) {
    return padChar(ch, { shift: mods.shift });
  }
  const modParam = computeTerminalModifierParam(mods);
  const cp = ch.toLowerCase().codePointAt(0);
  if (kittyEnabled && cp !== undefined && ch.length === 1 && cp >= 0x20 && cp <= 0x7e) {
    // Keep single Ctrl+a..z as classic C0 control bytes (0x01..0x1A) so bash/zsh/tmux/vim/readline
    // shortcuts (Ctrl+C/D/Z/L/A/E/R/U/W) always work even when CSI u is enabled.
    if (mods.ctrl && !mods.shift && !mods.alt && /^[a-z]$/i.test(ch)) {
      return padChar(ch, { ctrl: true });
    }
    return `\x1b[${cp};${modParam}u`;
  }
  if (mods.alt) {
    const inner = mods.ctrl ? padChar(ch, { ctrl: true, shift: mods.shift }) : padChar(ch, { shift: mods.shift });
    return `\x1b${inner}`;
  }
  return padChar(ch, { ctrl: mods.ctrl, shift: mods.shift });
}

/** Quick helper for `Shift+Enter` newline action honoring active Kitty `CSI u` preference. */
export function encodeMobileShiftEnter(kittyEnabled: boolean): string {
  return encodeMobileSpecialKey("enter", { shift: true }, kittyEnabled);
}

/** Quick helper for `Ctrl+Enter` enhanced submit/newline action. */
export function encodeMobileCtrlEnter(kittyEnabled: boolean): string {
  return encodeMobileSpecialKey("enter", { ctrl: true }, kittyEnabled);
}
