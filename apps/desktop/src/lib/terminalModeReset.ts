import { SHELL_HARNESSES } from "@herdr-pocket/protocol";
import type { KittyKeyboardState } from "./kittyProtocol";

export interface TerminalReturnSnapshot {
  agentKey: string;
  harness: string;
  isShell: boolean;
  exitedToShell: boolean;
  programPid?: number;
}

function isShellHarness(harness: string): boolean {
  const h = harness.trim().toLowerCase();
  return !h || SHELL_HARNESSES.has(h);
}

/**
 * Pure transition detector: returns `true` ONLY when the same terminal pane transitions from
 * an active non-shell TUI/agent back to its bare interactive shell (e.g. after Ctrl+C exits a
 * raw-mode CLI back to zsh/bash).
 */
export function detectAgentTuiReturnToShell(
  prev: TerminalReturnSnapshot | null,
  next: TerminalReturnSnapshot,
): boolean {
  if (!prev || prev.agentKey !== next.agentKey) return false;
  const prevWasAtShell = prev.isShell || prev.exitedToShell || (prev.programPid === undefined && isShellHarness(prev.harness));
  const nextIsAtShell = next.isShell || next.exitedToShell;
  return !prevWasAtShell && nextIsAtShell;
}

export interface TerminalModeResetOptions {
  /** Whether xterm is currently stuck on the alternate screen buffer. */
  inAltScreen: boolean;
  /** True for an explicit user "重置终端" action (emits DECSTR `CSI ! p` too). */
  softReset?: boolean;
}

/**
 * Non-destructive local emulator escape sequence that cleans up leaked TUI terminal modes
 * when returning to a shell (alt-screen, mouse tracking, focus reporting, bracketed paste,
 * synchronized output, DECSTBM scroll margins while preserving cursor position via DECSC/DECRC,
 * hidden cursor, and SGR attributes). Never injects bytes into the PTY stdin and never enables
 * `convertEol`.
 */
export function buildTerminalModeResetSequence(opts: TerminalModeResetOptions): string {
  const parts: string[] = [];
  if (opts.inAltScreen) {
    // Exit alternate screen buffer cleanly so main scrollback and shell prompt resume.
    parts.push("\x1b[?1049l\x1b[?1047l\x1b[?47l");
  }
  // Disable leaked mouse tracking (X10/normal/button/any/SGR/urxvt) and focus reporting.
  parts.push("\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l");
  // Disable leaked bracketed paste and synchronized output; re-enable auto-wrap.
  parts.push("\x1b[?2004l\x1b[?2026l\x1b[?7h");
  if (opts.softReset) {
    // Soft Terminal Reset (DECSTR) for explicit user terminal reset.
    parts.push("\x1b[!p");
  } else {
    // Reset DECSTBM scroll margins without clobbering the current cursor position.
    parts.push("\x1b7\x1b[r\x1b8");
  }
  // Restore visible cursor and default SGR styling.
  parts.push("\x1b[?25h\x1b[0m");
  return parts.join("");
}

export interface ResettableXtermLike {
  buffer: {
    active: unknown;
    alternate: unknown;
  };
  write(data: string): void;
}

/**
 * Resets leaked frontend terminal emulator modes (`kittyKeys`, `bracketedPaste`, alt-screen,
 * mouse tracking, `DECSTBM` scroll margins, hidden cursor, SGR) strictly inside the local
 * xterm instance (zero PTY stdin bytes written).
 */
export function applyTerminalModeResetToXterm(
  term: ResettableXtermLike,
  kittyKeys: Pick<KittyKeyboardState, "reset">,
  setBracketedPaste: (enabled: boolean) => void,
  opts?: { softReset?: boolean },
): string {
  kittyKeys.reset();
  setBracketedPaste(false);
  const inAltScreen = term.buffer.active === term.buffer.alternate;
  const seq = buildTerminalModeResetSequence({
    inAltScreen,
    softReset: opts?.softReset === true,
  });
  term.write(seq);
  return seq;
}
