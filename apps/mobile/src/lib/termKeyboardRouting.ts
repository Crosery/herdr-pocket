import { padChar, padSpecial, type PadKey, type PadSpecial } from "./termpad.ts";

export function isTermArrowKey(key: string): boolean {
  return key === "up" || key === "down" || key === "left" || key === "right";
}

/**
 * Dispatches one `TermKeyboard` key press: unmodified arrow keys go through
 * optional `onNamedKey` (so hostd encodes them for active DECCKM mode), while
 * modified arrows and all other keys continue sending raw bytes via `onSend`.
 */
export function dispatchTermKeyboardKey(
  k: Exclude<PadKey, { kind: "shift" | "ctrl" | "page" }>,
  mods: { ctrl: boolean; shift: boolean },
  onSend: (data: string) => void,
  onNamedKey?: (key: string) => void,
): void {
  if (onNamedKey && k.kind === "special" && !mods.ctrl && !mods.shift && isTermArrowKey(k.key)) {
    onNamedKey(k.key);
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
