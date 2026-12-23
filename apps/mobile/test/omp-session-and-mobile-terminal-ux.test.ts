import assert from "node:assert/strict";
import test from "node:test";
import {
  builtinSlashCommands,
  classifySlashAction,
  getBuiltinSlashCommands,
  slashCommandIconKind,
} from "../src/lib/slashCommands.ts";
import {
  dispatchTermKeyboardKey,
  dispatchTermKeyboardRepeat,
  isTermArrowKey,
} from "../src/lib/termKeyboardRouting.ts";
import {
  formatTerminalModelButtonLabel,
  shouldShowModelPicker,
  shouldShowTerminalModelButton,
} from "../src/lib/terminalModeUi.ts";

test("OMP builtin slash commands include /session with viewer classification and status icon", () => {
  const fromProtocol = getBuiltinSlashCommands("omp");
  const fromMobile = builtinSlashCommands("omp");

  const sessionCmd = fromProtocol.find((item) => item.name === "/session");
  assert.ok(sessionCmd, "expected /session in OMP builtin slash catalog");
  assert.equal(sessionCmd.category, "session");
  assert.equal(sessionCmd.argHint, "[info]");
  assert.equal(sessionCmd.description, "查看当前会话信息、路径与状态");

  assert.deepEqual(
    fromMobile.find((item) => item.name === "/session"),
    sessionCmd,
    "mobile slash SSOT wrapper must re-export OMP /session identically",
  );
  assert.equal(slashCommandIconKind(sessionCmd), "status");

  assert.equal(classifySlashAction("/session", "omp")?.actionKind, "viewer");
  assert.equal(classifySlashAction("/session info", "omp")?.actionKind, "viewer");
  assert.equal(classifySlashAction("/session explain this", "omp")?.actionKind, "prompt_turn");
});

test("termKeyboardRouting sends unmodified arrow presses and repeats via onNamedKey while preserving onSend", () => {
  const sent: string[] = [];
  const named: string[] = [];
  const onSend = (data: string) => sent.push(data);
  const onNamedKey = (key: string) => named.push(key);

  assert.equal(isTermArrowKey("up"), true);
  assert.equal(isTermArrowKey("down"), true);
  assert.equal(isTermArrowKey("left"), true);
  assert.equal(isTermArrowKey("right"), true);
  assert.equal(isTermArrowKey("backspace"), false);

  dispatchTermKeyboardKey({ kind: "special", key: "up", label: "↑", a11y: "向上" }, { ctrl: false, shift: false }, onSend, onNamedKey);
  dispatchTermKeyboardKey({ kind: "special", key: "down", label: "↓", a11y: "向下" }, { ctrl: false, shift: false }, onSend, onNamedKey);
  dispatchTermKeyboardKey({ kind: "special", key: "left", label: "←", a11y: "向左" }, { ctrl: false, shift: false }, onSend, onNamedKey);
  dispatchTermKeyboardKey({ kind: "special", key: "right", label: "→", a11y: "向右" }, { ctrl: false, shift: false }, onSend, onNamedKey);
  assert.deepEqual(named, ["up", "down", "left", "right"]);
  assert.deepEqual(sent, []);

  // Modified arrows and non-arrow keys stay on onSend raw bytes.
  dispatchTermKeyboardKey({ kind: "special", key: "left", label: "←", a11y: "向左" }, { ctrl: true, shift: false }, onSend, onNamedKey);
  dispatchTermKeyboardKey({ kind: "special", key: "right", label: "→", a11y: "向右" }, { ctrl: false, shift: true }, onSend, onNamedKey);
  dispatchTermKeyboardKey({ kind: "special", key: "enter", label: "回车", a11y: "回车" }, { ctrl: false, shift: false }, onSend, onNamedKey);
  dispatchTermKeyboardKey({ kind: "char", ch: "c" }, { ctrl: true, shift: false }, onSend, onNamedKey);
  assert.deepEqual(sent, ["\x1b[1;5D", "\x1b[1;2C", "\r", "\x03"]);
  assert.deepEqual(named, ["up", "down", "left", "right"]);

  // Without onNamedKey, unmodified arrows remain backward compatible on onSend.
  const fallbackSent: string[] = [];
  dispatchTermKeyboardKey({ kind: "special", key: "up", label: "↑", a11y: "向上" }, { ctrl: false, shift: false }, (d) => fallbackSent.push(d));
  assert.deepEqual(fallbackSent, ["\x1b[A"]);

  // Long-press repeat routes arrows via onNamedKey and backspace via onSend.
  dispatchTermKeyboardRepeat("down", onSend, onNamedKey);
  dispatchTermKeyboardRepeat("backspace", onSend, onNamedKey);
  assert.deepEqual(named, ["up", "down", "left", "right", "down"]);
  assert.equal(sent[sent.length - 1], "\x7f");
});

test("terminalModeUi enables model picker and button for non-shell terminal agents", () => {
  assert.equal(shouldShowModelPicker(false, false), false);
  assert.equal(shouldShowModelPicker(false, "model"), true);
  assert.equal(shouldShowModelPicker(false, "thinking"), true);
  assert.equal(shouldShowModelPicker(true, "model"), false);

  assert.equal(shouldShowTerminalModelButton("terminal", false), true);
  assert.equal(shouldShowTerminalModelButton("terminal", true), false);
  assert.equal(shouldShowTerminalModelButton("chat", false), false);

  assert.equal(formatTerminalModelButtonLabel("anthropic/claude-sonnet-4"), "claude-sonnet-4");
  assert.equal(formatTerminalModelButtonLabel("gpt-5"), "gpt-5");
  assert.equal(formatTerminalModelButtonLabel(undefined), "模型");
  assert.equal(formatTerminalModelButtonLabel("  "), "模型");
});
