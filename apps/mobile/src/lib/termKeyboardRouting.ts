import { padChar, padSpecial, type PadKey, type PadSpecial } from "./termpad.ts";
import { encodeMobileCharKey, encodeMobileSpecialKey } from "./mobileKittyKeys.ts";

export function isTermArrowKey(key: string): boolean {
  return key === "up" || key === "down" || key === "left" || key === "right";
}

export interface DispatchTermKeyMods {
  ctrl: boolean;
  shift: boolean;
  alt?: boolean;
  kitty?: boolean;
}

/**
 * Dispatches one `TermKeyboard` key press: unmodified arrow keys go through
 * optional `onNamedKey` (so hostd encodes them for active DECCKM mode), while
 * modified arrows and all other keys emit raw bytes (honoring optional `alt`
 * and Kitty `CSI u` encoding when enabled).
 */
export function dispatchTermKeyboardKey(
  k: Exclude<PadKey, { kind: "shift" | "ctrl" | "page" }>,
  mods: DispatchTermKeyMods,
  onSend: (data: string) => void,
  onNamedKey?: (key: string) => void,
): void {
  const hasAlt = Boolean(mods.alt);
  if (onNamedKey && k.kind === "special" && !mods.ctrl && !mods.shift && !hasAlt && isTermArrowKey(k.key)) {
    onNamedKey(k.key);
    return;
  }
  if (hasAlt || mods.kitty) {
    const encoded =
      k.kind === "char"
        ? encodeMobileCharKey(k.ch, mods, Boolean(mods.kitty))
        : encodeMobileSpecialKey(k.key, mods, Boolean(mods.kitty));
    onSend(encoded);
    return;
  }
  onSend(k.kind === "char" ? padChar(k.ch, mods) : padSpecial(k.key, mods));
}

/**
 * Dispatches one long-press auto-repeat tick from `TermKeyboard`: held arrows
 * route through `onNamedKey` when supplied, while non-arrows (e.g. Backspace)
 * continue emitting raw bytes via `onSend`.
 */
export function dispatchTermKeyboardRepeat(
  key: PadSpecial,
  onSend: (data: string) => void,
  onNamedKey?: (key: string) => void,
): void {
  if (onNamedKey && isTermArrowKey(key)) {
    onNamedKey(key);
    return;
  }
  onSend(padSpecial(key, {}));
}
