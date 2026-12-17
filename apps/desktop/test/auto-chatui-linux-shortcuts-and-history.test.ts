import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  INITIAL_COMPOSER_HISTORY_STATE,
  MAX_HISTORY_AGENTS,
  MAX_HISTORY_PER_AGENT,
  buildMergedPromptHistory,
  canCycleHistoryAtCaret,
  computeHistoryCaretPosition,
  readComposerHistory,
  recordComposerHistory,
  resetComposerHistoryForTest,
  shouldInterruptChatOnEscape,
  stepComposerHistory,
  type ChatEscapeInterruptGuardInput,
} from "../src/lib/composerHistory.ts";
import { lookSettings } from "../src/lib/interactionScope.ts";
import { canUseChatUi, shouldAutoSwitchShellToChat } from "../src/shell/agentInfo.ts";
import {
  buildShortcutsForPlatform,
  matchShortcut,
  shortcutsForChord,
  shortcutsMatchingChordPrefix,
  type ShortcutModifierChord,
} from "../src/shell/shortcuts.ts";

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makeKeyEvent(opts: {
  key: string;
  code?: string;
  isMac: boolean;
  altKey?: boolean;
  shiftKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  isComposing?: boolean;
}): KeyboardEvent {
  return {
    key: opts.key,
    code: opts.code ?? "",
    metaKey: opts.metaKey ?? opts.isMac,
    ctrlKey: opts.ctrlKey ?? !opts.isMac,
    altKey: Boolean(opts.altKey),
    shiftKey: Boolean(opts.shiftKey),
    isComposing: Boolean(opts.isComposing),
    keyCode: 0,
  } as KeyboardEvent;
}

describe("1. Cmd+T Shell -> Auto-Switch to ChatUI opt-in state machine", () => {
  it("switches strictly on false -> true transition when enabled & in term mode, never fighting manual Mod+E", () => {
    // Exhaustive truth table for all 24 combinations
    for (const prev of [null, false, true] as const) {
      for (const next of [false, true]) {
        for (const enabled of [false, true]) {
          for (const mode of ["chat", "term"] as const) {
            const expected = prev === false && next === true && enabled && mode === "term";
            assert.equal(
              shouldAutoSwitchShellToChat(prev, next, enabled, mode),
              expected,
              `prev=${String(prev)} next=${next} enabled=${enabled} mode=${mode}`,
            );
          }
        }
      }
    }

    // Simulated pane lifecycle: Cmd+T shell -> start claude -> user hits Mod+E back to term -> exit -> start codex
    let prevEligible: boolean | null = null;
    let mode: "chat" | "term" = "term";
    const enabled = true;

    const step = (agent: { isShell: boolean; harness: string; exitedToShell?: boolean }) => {
      const nextEligible = canUseChatUi(agent);
      const switched = shouldAutoSwitchShellToChat(prevEligible, nextEligible, enabled, mode);
      prevEligible = nextEligible;
      if (switched) mode = "chat";
      return switched;
    };

    // 1. Mount bare shell
    assert.equal(step({ isShell: true, harness: "zsh" }), false);
    assert.equal(mode, "term");
    // 2. User launches claude inside that terminal -> auto-switch fires once!
    assert.equal(step({ isShell: false, harness: "claude-code" }), true);
    assert.equal(mode, "chat");
    // 3. User manually toggles back to terminal with Mod+E -> subsequent updates MUST NOT fight user!
    mode = "term";
    assert.equal(step({ isShell: false, harness: "claude-code" }), false);
    assert.equal(mode, "term");
    // 4. Agent exits back to bare shell
    assert.equal(step({ isShell: false, harness: "claude-code", exitedToShell: true }), false);
    assert.equal(mode, "term");
    // 5. User later starts codex in the same terminal -> auto-switch fires once again!
    assert.equal(step({ isShell: false, harness: "codex" }), true);
    assert.equal(mode, "chat");
  });

  it("wires terminal.autoSwitchToChat in FramePanes, interactionScope, and ShellWork", () => {
    const framePanesSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/FramePanes.tsx"), "utf8");
    const shellWorkSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");

    assert.match(framePanesSrc, /k="terminal\.autoSwitchToChat"/);
    assert.match(lookSettings(true), /终端启动 Agent 后自动切换对话视图/);
    assert.match(shellWorkSrc, /useClientConfig\(\)\.terminal\.autoSwitchToChat/);
    assert.match(shellWorkSrc, /shouldAutoSwitchShellToChat\(/);
    assert.match(shellWorkSrc, /setPaneAgentMode\(tabId,\s*leaf\.id,\s*"chat"\)/);
  });
});

describe("2. Linux/Windows & macOS Shortcut Parity + Zero Collisions + Chord HUD Coverage", () => {
  it("matches all Linux/Windows and macOS shortcuts without collisions and preserves Mod+. & modifierHoldHints parity", () => {
    const linuxTable = buildShortcutsForPlatform(false);
    const macTable = buildShortcutsForPlatform(true);

    // Linux / Windows parity (shell-safe Shift/Alt combos + bare fallbacks outside terminals)
    assert.equal(matchShortcut(makeKeyEvent({ key: "t", shiftKey: true, isMac: false }), false, linuxTable), "newAgent");
    assert.equal(matchShortcut(makeKeyEvent({ key: "t", isMac: false }), false, linuxTable), "newAgent");
    assert.equal(matchShortcut(makeKeyEvent({ key: "w", shiftKey: true, isMac: false }), false, linuxTable), "closeTab");
    assert.equal(matchShortcut(makeKeyEvent({ key: "w", isMac: false }), false, linuxTable), "closeTab");
    assert.equal(matchShortcut(makeKeyEvent({ key: "x", shiftKey: true, isMac: false }), false, linuxTable), "closeWholeTab");
    assert.equal(matchShortcut(makeKeyEvent({ key: "w", altKey: true, isMac: false }), false, linuxTable), "closeWholeTab");
    assert.equal(matchShortcut(makeKeyEvent({ key: "c", altKey: true, isMac: false }), false, linuxTable), "interruptAgent");
    assert.equal(matchShortcut(makeKeyEvent({ key: ".", code: "Period", isMac: false }), false, linuxTable), "interruptAgent");
    assert.equal(matchShortcut(makeKeyEvent({ key: "e", altKey: true, isMac: false }), false, linuxTable), "togglePaneMode");
    assert.equal(matchShortcut(makeKeyEvent({ key: "e", isMac: false }), false, linuxTable), "togglePaneMode");

    // macOS bindings stay untouched
    assert.equal(matchShortcut(makeKeyEvent({ key: "t", isMac: true }), true, macTable), "newAgent");
    assert.equal(matchShortcut(makeKeyEvent({ key: "w", isMac: true }), true, macTable), "closeTab");
    assert.equal(matchShortcut(makeKeyEvent({ key: "w", shiftKey: true, isMac: true }), true, macTable), "closeWholeTab");
    assert.equal(matchShortcut(makeKeyEvent({ key: ".", code: "Period", isMac: true }), true, macTable), "interruptAgent");
    assert.equal(matchShortcut(makeKeyEvent({ key: "e", isMac: true }), true, macTable), "togglePaneMode");

    // Zero duplicate combo collisions across ALL primary + alt bindings on BOTH platforms!
    for (const [label, table] of [
      ["linux/windows", linuxTable],
      ["macos", macTable],
    ] as const) {
      const seen = new Map<string, string>();
      for (const s of table) {
        if (s.helpOnly) continue;
        const combos = [s.keys, ...(s.alt ?? [])];
        for (const combo of combos) {
          const mods = combo.slice(0, -1).sort().join("+");
          const key = combo[combo.length - 1]!.toLowerCase();
          const sig = `${mods}+${key}`;
          const prev = seen.get(sig);
          assert.equal(prev, undefined, `${label}: shortcut collision on ${sig} between ${prev} and ${s.id}`);
          seen.set(sig, s.id);
        }
      }

      // 100% ModifierChordHud coverage across the 4 modifier chords
      const chords: ShortcutModifierChord[] = ["Mod", "Mod+Shift", "Mod+Alt", "Mod+Alt+Shift"];
      const covered = new Set<string>();
      for (const chord of chords) {
        for (const entry of shortcutsForChord(chord, table, label === "macos")) {
          covered.add(entry.shortcut.id);
        }
      }
      const missing = table.filter((s) => !covered.has(s.id)).map((s) => s.id);
      assert.deepEqual(missing, [], `${label}: every shortcut must appear in ModifierChordHud`);

      // Preserve modifierHoldHints prefix invariant on BOTH macOS and Linux CI
      const modShiftPrefix = new Set(
        shortcutsMatchingChordPrefix("Mod+Shift", label === "macos", table).map((x) => x.shortcut.id),
      );
      assert.equal(modShiftPrefix.has("newAgent"), false, `${label}: newAgent must stay in Mod prefix`);
    }
  });
});

describe("3. ChatUI Fast Escape Interrupt Guard & AgentsView Wiring", () => {
  function baseEscapeInput(overrides: Partial<ChatEscapeInterruptGuardInput> = {}): ChatEscapeInterruptGuardInput {
    return {
      key: "Escape",
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      shiftKey: false,
      repeat: false,
      defaultPrevented: false,
      isComposing: false,
      keyCode: 27,
      imeGuarded: false,
      visible: true,
      activeMode: "chat",
      focused: true,
      hostOnline: true,
      isShell: false,
      exitedToShell: false,
      sessionEnded: false,
      viewingSubagent: false,
      agentStatus: "working",
      slashOpen: false,
      usageOpen: false,
      modelMenuOpen: false,
      findOpen: false,
      portalOpen: false,
      rewindOpen: false,
      killConfirmOpen: false,
      shellOverlayOpen: false,
      overlayOpenCount: 0,
      hasBlockingDomOverlay: false,
      targetIsOtherEditable: false,
      targetInPaneOrBody: true,
      ...overrides,
    };
  }

  it("triggers ONLY on bare Escape in focused working ChatUI with zero open popups/modals/IME", () => {
    assert.equal(shouldInterruptChatOnEscape(baseEscapeInput()), true);

    const blockers: Array<[string, Partial<ChatEscapeInterruptGuardInput>]> = [
      ["non-Escape key", { key: "Enter" }],
      ["meta modifier", { metaKey: true }],
      ["ctrl modifier", { ctrlKey: true }],
      ["alt modifier", { altKey: true }],
      ["shift modifier", { shiftKey: true }],
      ["key repeat", { repeat: true }],
      ["already defaultPrevented", { defaultPrevented: true }],
      ["IME composing", { isComposing: true }],
      ["IME keyCode 229", { keyCode: 229 }],
      ["imeGuarded", { imeGuarded: true }],
      ["not visible", { visible: false }],
      ["terminal mode", { activeMode: "term" }],
      ["unfocused split pane", { focused: false }],
      ["host offline", { hostOnline: false }],
      ["plain shell", { isShell: true }],
      ["exited to shell", { exitedToShell: true }],
      ["session ended", { sessionEnded: true }],
      ["viewing subagent", { viewingSubagent: true }],
      ["idle status", { agentStatus: "idle" }],
      ["done status", { agentStatus: "done" }],
      ["blocked status", { agentStatus: "blocked" }],
      ["slash menu open", { slashOpen: true }],
      ["usage popup open", { usageOpen: true }],
      ["model menu open", { modelMenuOpen: true }],
      ["find bar open", { findOpen: true }],
      ["portal modal open", { portalOpen: true }],
      ["rewind modal open", { rewindOpen: true }],
      ["kill confirm open", { killConfirmOpen: true }],
      ["shell overlay open", { shellOverlayOpen: true }],
      ["overlayStore count > 0", { overlayOpenCount: 1 }],
      ["DOM dialog/menu open", { hasBlockingDomOverlay: true }],
      ["other input focused", { targetIsOtherEditable: true }],
      ["target outside pane", { targetInPaneOrBody: false }],
    ];

    for (const [name, override] of blockers) {
      assert.equal(shouldInterruptChatOnEscape(baseEscapeInput(override)), false, `must block when ${name}`);
    }
  });

  it("wires bare Escape fast-interrupt and prompt history cleanly in AgentsView.tsx", () => {
    const agentsSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/AgentsView.tsx"), "utf8");

    assert.match(agentsSrc, /shouldInterruptChatOnEscape\(/);
    assert.match(agentsSrc, /interruptTurnRef\.current\(\)/);
    assert.match(agentsSrc, /buildMergedPromptHistory\(agent\.key,\s*foldedRows,\s*outgoing,\s*queued\)/);
    assert.match(agentsSrc, /stepComposerHistory\(/);
    assert.match(agentsSrc, /canCycleHistoryAtCaret\(/);
    assert.match(agentsSrc, /computeHistoryCaretPosition\(/);
    assert.match(agentsSrc, /setSlashDismissedFor\(nextFullText\.startsWith\("\/"\) \? nextFullText : null\)/);
    assert.match(agentsSrc, /recordComposerHistory\(agent\.key,/);
    assert.match(agentsSrc, /resetPromptHistoryBrowse\(\)/);

    // Ensure Up/Down history cycling appears AFTER composer.isImeGuarded(e) AND active slashOpen menu
    const imeIdx = agentsSrc.indexOf("if (composer.isImeGuarded(e))");
    const slashIdx = agentsSrc.indexOf("if (slashOpen && matchedSlash.length > 0)");
    const histIdx = agentsSrc.indexOf("canCycleHistoryAtCaret(");
    assert.ok(imeIdx > 0 && slashIdx > imeIdx && histIdx > slashIdx, "history cycling must run after IME & slash menu");
  });
});

describe("4. ChatUI Composer Prompt History (Up / Down Cycling, Draft Preservation & Bounds)", () => {
  afterEach(() => {
    resetComposerHistoryForTest(true);
  });

  it("cycles Up/Down cleanly, preserves and restores unsent draft, clamps at oldest, and handles /commands", () => {
    const agentKey = "mac/hc:t1";
    recordComposerHistory(agentKey, "first prompt", 1000);
    recordComposerHistory(agentKey, "/model sonnet", 2000);
    recordComposerHistory(agentKey, "third prompt", 3000);

    const merged = buildMergedPromptHistory(
      agentKey,
      [
        { kind: "user", text: "from phone", ts: 1500 },
        { kind: "assistant", text: "ignored assistant text", ts: 1600 },
      ],
      [{ text: "in-flight prompt", ts: 3500 }],
      [{ text: "queued prompt", createdAt: 4000 }],
    );

    assert.deepEqual(merged, [
      "queued prompt",
      "in-flight prompt",
      "third prompt",
      "/model sonnet",
      "from phone",
      "first prompt",
    ]);

    let state = INITIAL_COMPOSER_HISTORY_STATE;
    // Stepping Down before browsing is a no-op
    const noopDown = stepComposerHistory(state, "down", merged, "my unsent draft");
    assert.equal(noopDown.handled, false);

    // Step Up #1: captures unsent draft and recalls newest
    const up1 = stepComposerHistory(state, "up", merged, "my unsent draft");
    assert.equal(up1.handled, true);
    assert.equal(up1.nextText, "queued prompt");
    assert.equal(up1.restoredDraft, false);
    assert.equal(up1.nextState.draft, "my unsent draft");
    state = up1.nextState;

    // Step Up through all entries down to oldest and clamp
    for (let i = 1; i < merged.length; i += 1) {
      const res = stepComposerHistory(state, "up", merged, merged[i - 1]!);
      assert.equal(res.handled, true);
      assert.equal(res.nextText, merged[i]);
      state = res.nextState;
    }
    const clamped = stepComposerHistory(state, "up", merged, "first prompt");
    assert.equal(clamped.handled, true);
    assert.equal(clamped.nextText, "first prompt");
    assert.equal(clamped.nextState.cursor, merged.length - 1);

    // Step Down back to index 0, then one more Down restores unsent draft!
    for (let i = merged.length - 2; i >= 0; i -= 1) {
      const res = stepComposerHistory(state, "down", merged, merged[i + 1]!);
      assert.equal(res.handled, true);
      assert.equal(res.nextText, merged[i]);
      assert.equal(res.restoredDraft, false);
      state = res.nextState;
    }
    const restored = stepComposerHistory(state, "down", merged, "queued prompt");
    assert.equal(restored.handled, true);
    assert.equal(restored.restoredDraft, true);
    assert.equal(restored.nextText, "my unsent draft");
    assert.deepEqual(restored.nextState, INITIAL_COMPOSER_HISTORY_STATE);
  });

  it("handles multiline caret positioning so repeated Up/Down never traps the user", () => {
    const multi = "line 1\nline 2\nline 3";

    // On "up", caret lands at end of line 1 (index 6) -> next ArrowUp can cycle immediately!
    const upCaret = computeHistoryCaretPosition(multi, "up");
    assert.equal(upCaret, 6);
    assert.equal(canCycleHistoryAtCaret(multi, upCaret, upCaret, "up", true), true);
    assert.equal(canCycleHistoryAtCaret(multi, 0, 0, "up", false), true);
    // Caret on line 2 (index 10) -> ArrowUp moves caret natively inside multiline draft
    assert.equal(canCycleHistoryAtCaret(multi, 10, 10, "up", true), false);
    assert.equal(canCycleHistoryAtCaret(multi, 10, 10, "down", true), false);

    // On "down", caret lands at end of text (index 20) -> next ArrowDown can cycle immediately!
    const downCaret = computeHistoryCaretPosition(multi, "down");
    assert.equal(downCaret, multi.length);
    assert.equal(canCycleHistoryAtCaret(multi, downCaret, downCaret, "down", true), true);
    // ArrowDown when NOT browsing must not hijack
    assert.equal(canCycleHistoryAtCaret(multi, downCaret, downCaret, "down", false), false);
    // Non-collapsed selection must not hijack arrows
    assert.equal(canCycleHistoryAtCaret(multi, 0, 4, "up", true), false);
    assert.equal(canCycleHistoryAtCaret(multi, 16, 20, "down", true), false);
  });

  it("enforces MAX_HISTORY_PER_AGENT (100) and MAX_HISTORY_AGENTS (128) bounds with safe localStorage persistence", () => {
    const bag = new Map<string, string>();
    const prevStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => bag.get(k) ?? null,
        setItem: (k: string, v: string) => {
          bag.set(k, String(v));
        },
        removeItem: (k: string) => {
          bag.delete(k);
        },
      },
    });

    try {
      resetComposerHistoryForTest(true);

      // Push 140 entries into one agent -> strictly capped at 100 newest
      for (let i = 1; i <= 140; i += 1) {
        recordComposerHistory("agent-bound", `cmd-${i}`, 10_000 + i);
      }
      const list = readComposerHistory("agent-bound");
      assert.equal(list.length, MAX_HISTORY_PER_AGENT);
      assert.equal(list[0], "cmd-41");
      assert.equal(list[list.length - 1], "cmd-140");

      // Re-recording an existing entry deduplicates and moves it to newest
      recordComposerHistory("agent-bound", "cmd-50", 20_000);
      const afterDupe = readComposerHistory("agent-bound");
      assert.equal(afterDupe.length, MAX_HISTORY_PER_AGENT);
      assert.equal(afterDupe[afterDupe.length - 1], "cmd-50");
      assert.equal(afterDupe.filter((x) => x === "cmd-50").length, 1);

      // Reload from localStorage fresh
      resetComposerHistoryForTest(false);
      const rehydrated = readComposerHistory("agent-bound");
      assert.equal(rehydrated.length, MAX_HISTORY_PER_AGENT);
      assert.equal(rehydrated[rehydrated.length - 1], "cmd-50");

      // Stress 150 distinct agents -> strictly bounded to MAX_HISTORY_AGENTS (128) via LRU
      for (let a = 0; a < 150; a += 1) {
        recordComposerHistory(`agent-${a}`, `hello-${a}`, 30_000 + a);
      }
      assert.equal(readComposerHistory("agent-0").length, 0, "oldest evicted agent should be purged");
      assert.equal(readComposerHistory("agent-149")[0], "hello-149");
      assert.equal(MAX_HISTORY_AGENTS, 128);
    } finally {
      if (prevStorage) {
        Object.defineProperty(globalThis, "localStorage", prevStorage);
      } else {
        delete (globalThis as { localStorage?: unknown }).localStorage;
      }
      resetComposerHistoryForTest(false);
    }
  });
});
