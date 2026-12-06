import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { encodeKittyKey } from "../src/lib/kittyProtocol.ts";
import { isImeKeyEvent, shouldResetTerminalImeOnKeyDown } from "../src/lib/terminalIme.ts";
import {
  createTerminalWheelController,
  focusTerminalWithoutScroll,
  isTerminalBareModifierKey,
  isTerminalMouseReport,
  isTerminalNonInputReport,
  reconcileTerminalBottomSticky,
} from "../src/lib/terminalScroll.ts";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const DEFAULT_BASE_Y = 240;
const DEFAULT_ROWS = 40;
const DEFAULT_CELL_HEIGHT_PX = 18;
const SCROLL_INTENT_WINDOW_MS = 900;
const WHEEL_UP_DELTA_PX = -36;
const WHEEL_DOWN_DELTA_PX = 36;
const CHAOS_STEPS = 200;

function makeScrollableTerm({
  baseY = DEFAULT_BASE_Y,
  viewportY = DEFAULT_BASE_Y,
  rows = DEFAULT_ROWS,
  cellHeight = DEFAULT_CELL_HEIGHT_PX,
} = {}) {
  let curTop = viewportY * cellHeight;
  let curViewportY = viewportY;
  const scrollHeight = (baseY + rows) * cellHeight;
  const height = rows * cellHeight;
  let scrollToBottomCalls = 0;

  const normalBuf = {
    get baseY() {
      return baseY;
    },
    get viewportY() {
      return curViewportY;
    },
    get length() {
      return baseY + rows;
    },
  };
  const altBuf = { baseY: 0, viewportY: 0, length: rows };

  const term = {
    rows,
    options: { scrollSensitivity: 1, fastScrollSensitivity: 5, scrollOnUserInput: false },
    buffer: {
      normal: normalBuf,
      alternate: altBuf,
      active: normalBuf,
    },
    scrollToBottom() {
      scrollToBottomCalls += 1;
      curViewportY = baseY;
      curTop = baseY * cellHeight;
    },
    _core: {
      _renderService: {
        _isPaused: false,
        hasRenderer: () => true,
        dimensions: {
          css: {
            cell: { height: cellHeight },
            canvas: { height },
          },
        },
      },
      _bufferService: {
        buffer: {
          get ydisp() {
            return curViewportY;
          },
          get ybase() {
            return baseY;
          },
          lines: { length: baseY + rows },
        },
      },
      _viewport: {
        _sync() {
          /* no-op in mock */
        },
        _scrollableElement: {
          getScrollPosition: () => ({ scrollTop: curTop }),
          getScrollDimensions: () => ({ height, scrollHeight }),
          setScrollPosition(pos: { scrollTop: number }) {
            curTop = Math.max(0, Math.min(Math.max(0, scrollHeight - height), pos.scrollTop));
            curViewportY = Math.round(curTop / cellHeight);
          },
        },
      },
    },
  };

  return {
    term,
    getScrollTop: () => curTop,
    getViewportY: () => curViewportY,
    getScrollToBottomCalls: () => scrollToBottomCalls,
  };
}

describe("Terminal Command-hold & Cmd+Scroll / Cmd+Click never forces scroll-to-bottom", () => {
  test("RC-1: wheel scrolling while holding Command (metaKey) scrolls smoothly and never snaps back to bottom", () => {
    let nowMs = 10_000;
    const mock = makeScrollableTerm({ baseY: DEFAULT_BASE_Y, viewportY: DEFAULT_BASE_Y });
    const ctrl = createTerminalWheelController({ now: () => nowMs });

    // Holding macOS Command (metaKey) and scrolling UP from bottom must be handled by smooth controller.
    const upRes = ctrl.handleNormalWheel(mock.term as never, {
      deltaX: 0,
      deltaY: WHEEL_UP_DELTA_PX,
      deltaMode: 0,
      metaKey: true,
    });
    assert.deepEqual(upRes, { handled: true, direction: "up", animated: false });
    assert.equal(mock.getScrollTop(), DEFAULT_BASE_Y * DEFAULT_CELL_HEIGHT_PX + WHEEL_UP_DELTA_PX);
    assert.equal(mock.getViewportY(), DEFAULT_BASE_Y - 2);

    // Sticky reconciliation with Command-scroll upward intent detaches cleanly (must NOT snap back to bottom).
    const stickyAfterCmdUp = reconcileTerminalBottomSticky({
      prev: { wasAtBottom: true, savedOffsetFromBottom: 0 },
      isAltBuffer: false,
      baseY: DEFAULT_BASE_Y,
      viewportY: mock.getViewportY(),
      hasUserScrollUpIntent: true,
      hasUserScrollAdjustIntent: true,
    });
    assert.deepEqual(stickyAfterCmdUp, {
      wasAtBottom: false,
      savedOffsetFromBottom: 2,
      shouldSnapToBottom: false,
    });

    // Continuing to scroll UP while holding Command from scrolled-up position moves further up without snapping.
    nowMs += 16;
    const upRes2 = ctrl.handleNormalWheel(mock.term as never, {
      deltaX: 0,
      deltaY: WHEEL_UP_DELTA_PX,
      deltaMode: 0,
      metaKey: true,
    });
    assert.deepEqual(upRes2, { handled: true, direction: "up", animated: false });
    assert.equal(mock.getViewportY(), DEFAULT_BASE_Y - 4);

    // Alt-screen wheel ticks also work while holding Command (metaKey), while ctrlKey (pinch zoom) stays ignored.
    const altTicksMeta = ctrl.consumeAltWheelTicks(
      { deltaX: 0, deltaY: WHEEL_UP_DELTA_PX, deltaMode: 0, metaKey: true },
      DEFAULT_CELL_HEIGHT_PX,
    );
    assert.equal(altTicksMeta, -1);

    // Pinch-to-zoom (ctrlKey) MUST remain unhandled so existing pinch-zoom contract is untouched.
    assert.equal(
      ctrl.handleNormalWheel(mock.term as never, {
        deltaX: 0,
        deltaY: WHEEL_UP_DELTA_PX,
        deltaMode: 0,
        ctrlKey: true,
      }).handled,
      false,
    );
    assert.equal(
      ctrl.consumeAltWheelTicks(
        { deltaX: 0, deltaY: WHEEL_UP_DELTA_PX, deltaMode: 0, ctrlKey: true },
        DEFAULT_CELL_HEIGHT_PX,
      ),
      0,
    );

    ctrl.dispose();
  });

  test("RC-2: bare modifier keys (Meta/Control/Alt/Shift, including IME/composing & chords) never snap viewport or emit input", () => {
    const bareModifiers = ["Meta", "Control", "Alt", "Shift"] as const;
    for (const key of bareModifiers) {
      assert.equal(isTerminalBareModifierKey({ key }), true, `${key} must be classified as bare modifier`);
      assert.equal(
        encodeKittyKey(
          { key, shiftKey: key === "Shift", altKey: key === "Alt", ctrlKey: key === "Control", metaKey: key === "Meta" },
          15,
          2,
          true,
          true,
          false,
        ),
        null,
        `encodeKittyKey must never emit bytes for bare ${key}`,
      );
      assert.equal(
        shouldResetTerminalImeOnKeyDown({ key }),
        false,
        `bare ${key} must never reset IME textarea buffer`,
      );
    }

    for (const nonModifier of ["a", "Enter", "Backspace", "c", "v", "PageUp", "Process", "Dead"]) {
      assert.equal(
        isTerminalBareModifierKey({ key: nonModifier }),
        false,
        `${nonModifier} must not be treated as a bare modifier`,
      );
    }

    // Simulate xterm _keyDown / _keyUp custom handler contract when scrolled up with Chinese IME active.
    const scrolledUpViewportY = 120;
    let viewportY = scrolledUpViewportY;
    const sentInputs: string[] = [];
    let imeResets = 0;
    let preventDefaultCalls = 0;
    let xtermScrollToBottomCalls = 0;
    let xtermKeyUpFocusCalls = 0;
    let globalModifierHintEvents = 0;

    const runCustomHandler = (e: {
      type: "keydown" | "keyup";
      key: string;
      keyCode?: number;
      isComposing?: boolean;
      metaKey?: boolean;
      shiftKey?: boolean;
      altKey?: boolean;
      ctrlKey?: boolean;
      preventDefault: () => void;
    }): boolean => {
      if (isTerminalBareModifierKey(e)) return false;
      if (e.type === "keyup") return true;
      if (isImeKeyEvent(e)) return true;
      if (shouldResetTerminalImeOnKeyDown(e)) imeResets += 1;
      return true;
    };

    const dispatchTerminalKey = (
      type: "keydown" | "keyup",
      ev: { key: string; keyCode?: number; isComposing?: boolean; metaKey?: boolean; shiftKey?: boolean; altKey?: boolean; ctrlKey?: boolean },
    ) => {
      // Global capture listener (useModifierHoldHints) runs before xterm textarea handler.
      if (isTerminalBareModifierKey(ev)) globalModifierHintEvents += 1;
      const domEv = { ...ev, type, preventDefault: () => { preventDefaultCalls += 1; } };
      const allowXterm = runCustomHandler(domEv);
      if (!allowXterm) return;
      if (type === "keydown") {
        // Even if xterm had scrollOnUserInput or IME compositionHelper.keydown returned false, this branch is bypassed for modifiers.
        if (ev.isComposing || ev.keyCode === 229) {
          xtermScrollToBottomCalls += 1;
          viewportY = DEFAULT_BASE_Y;
          return;
        }
        // Genuine typed character goes to sendInput (without preserveViewport), which snaps back to bottom.
        if (ev.key.length === 1 || ev.key === "Enter") {
          sentInputs.push(ev.key === "Enter" ? "\r" : ev.key);
          viewportY = DEFAULT_BASE_Y;
        }
      } else if (type === "keyup" && ev.key === "Meta") {
        xtermKeyUpFocusCalls += 1;
      }
    };

    // Bare Command press/release, IME-flagged Command, Command+Shift, Command+Alt, bare Control/Alt/Shift.
    dispatchTerminalKey("keydown", { key: "Meta", keyCode: 91, metaKey: true });
    dispatchTerminalKey("keydown", { key: "Meta", keyCode: 229, isComposing: true, metaKey: true });
    dispatchTerminalKey("keydown", { key: "Shift", keyCode: 16, metaKey: true, shiftKey: true });
    dispatchTerminalKey("keydown", { key: "Alt", keyCode: 18, metaKey: true, altKey: true });
    dispatchTerminalKey("keydown", { key: "Control", keyCode: 17, ctrlKey: true });
    dispatchTerminalKey("keyup", { key: "Meta", keyCode: 91, metaKey: false });

    assert.equal(viewportY, scrolledUpViewportY, "holding/releasing modifiers must preserve scrolled-up viewportY");
    assert.equal(xtermScrollToBottomCalls, 0);
    assert.equal(xtermKeyUpFocusCalls, 0);
    assert.equal(preventDefaultCalls, 0, "bare modifiers must not call preventDefault so hints & Cmd+Click keep working");
    assert.equal(imeResets, 0);
    assert.deepEqual(sentInputs, []);
    assert.equal(globalModifierHintEvents, 6, "global modifier hold hints listener must still receive all events");

    // Genuine user typing MUST still snap back to bottom as expected.
    dispatchTerminalKey("keydown", { key: "a", keyCode: 65 });
    assert.deepEqual(sentInputs, ["a"]);
    assert.equal(viewportY, DEFAULT_BASE_Y, "real typed input must still snap to bottom");
  });

  test("RC-3: focusTerminalWithoutScroll always passes { preventScroll: true } to textarea", () => {
    const focusOpts: Array<FocusOptions | undefined> = [];
    let fallbackFocusCalls = 0;

    focusTerminalWithoutScroll({
      textarea: {
        focus(opts?: FocusOptions) {
          focusOpts.push(opts);
        },
      },
      focus() {
        fallbackFocusCalls += 1;
      },
    });
    assert.deepEqual(focusOpts, [{ preventScroll: true }]);
    assert.equal(fallbackFocusCalls, 0);

    focusTerminalWithoutScroll({
      textarea: null,
      focus() {
        fallbackFocusCalls += 1;
      },
    });
    assert.equal(fallbackFocusCalls, 1);
    focusTerminalWithoutScroll(null);
  });

  test("RC-5: non-user protocol reports (focus in/out, DA, window size, OSC colors) preserve viewport and never collide with user keys", () => {
    const protocolReplies = [
      "\x1b[I",
      "\x1b[O",
      "\x1b[I\x1b[O",
      "\x1b[?1;2c",
      "\x1b[>0;276;0c",
      "\x1b[4;720;1280t",
      "\x1b[6;18;9t",
      "\x1b[8;40;120t",
      "\x1b]10;rgb:e6e6/eded/f3f3\x07",
      "\x1b]11;rgb:1717/1919/1d1d\x1b\\",
    ];
    for (const seq of protocolReplies) {
      assert.equal(isTerminalNonInputReport(seq), true, `protocol reply ${JSON.stringify(seq)} must preserve viewport`);
      assert.equal(isTerminalMouseReport(seq), false);
    }

    const userInputs = [
      "a",
      "ls -la\r",
      "\r",
      "\x03",
      "\x1b[A",
      "\x1b[B",
      "\x1b[C",
      "\x1b[D",
      "\x1b[1;2R",
      "\x1b[13;2u",
      "你好世界",
    ];
    for (const input of userInputs) {
      assert.equal(isTerminalNonInputReport(input), false, `user input ${JSON.stringify(input)} must NOT be treated as protocol reply`);
    }
  });

  test("Source wiring & RC-4 CSS audit: TerminalSurface, shell.css, and terminal.css enforce all guards", () => {
    const surfaceSrc = readFileSync(resolve(ROOT, "src/components/TerminalSurface.tsx"), "utf8");
    const shellCss = readFileSync(resolve(ROOT, "src/styles/shell.css"), "utf8");
    const termCss = readFileSync(resolve(ROOT, "src/styles/terminal.css"), "utf8");

    // RC-1: wheel handlers must check e.ctrlKey only (not e.metaKey).
    const wheelCaptureIdx = surfaceSrc.indexOf("const onHostWheelCapture = (e: WheelEvent) => {");
    const wheelAltIdx = surfaceSrc.indexOf("const onHostWheel = (e: WheelEvent) => {");
    assert.ok(wheelCaptureIdx >= 0 && wheelAltIdx > wheelCaptureIdx);
    const wheelCaptureBlock = surfaceSrc.slice(wheelCaptureIdx, wheelAltIdx);
    assert.match(wheelCaptureBlock, /if\s*\(\s*e\.ctrlKey\s*\)\s*return;/);
    assert.doesNotMatch(wheelCaptureBlock, /e\.ctrlKey\s*\|\|\s*e\.metaKey/);
    const wheelAltBlock = surfaceSrc.slice(wheelAltIdx, wheelAltIdx + 400);
    assert.match(wheelAltBlock, /if\s*\(\s*e\.ctrlKey\s*\)\s*return;/);
    assert.doesNotMatch(wheelAltBlock, /e\.ctrlKey\s*\|\|\s*e\.metaKey/);

    // RC-2: XTerm disables scrollOnUserInput and attachCustomKeyEventHandler short-circuits bare modifiers before IME guard.
    assert.match(surfaceSrc, /scrollOnUserInput:\s*false\s*,/);
    const keyHandlerIdx = surfaceSrc.indexOf("term.attachCustomKeyEventHandler(");
    assert.ok(keyHandlerIdx >= 0);
    const keyHandlerSlice = surfaceSrc.slice(keyHandlerIdx, keyHandlerIdx + 2000);
    const modGuardIdx = keyHandlerSlice.indexOf("if (isTerminalBareModifierKey(e)) return false;");
    const imeGuardIdx = keyHandlerSlice.indexOf("if (isImeKeyEvent(e) || imeBridge.isComposing()) return true;");
    assert.ok(modGuardIdx >= 0 && imeGuardIdx > modGuardIdx);

    // RC-3: Cmd+Click link activation and terminal container mousedown use focusTerminalWithoutScroll.
    const linkJumpIdx = surfaceSrc.indexOf("if (e.button === 0 && hasFileJumpModifier(e))");
    assert.ok(linkJumpIdx >= 0);
    const linkJumpSlice = surfaceSrc.slice(linkJumpIdx, linkJumpIdx + 600);
    assert.match(linkJumpSlice, /focusTerminalWithoutScroll\(term\)/);
    assert.doesNotMatch(linkJumpSlice, /\bterm\.focus\(\)/);

    const wrapMouseDownIdx = surfaceSrc.indexOf('className={`tp-term-wrap${dragOver ? " drop-over" : ""}`}');
    assert.ok(wrapMouseDownIdx >= 0);
    const wrapMouseDownSlice = surfaceSrc.slice(wrapMouseDownIdx, wrapMouseDownIdx + 400);
    assert.match(wrapMouseDownSlice, /focusTerminalWithoutScroll\(termRef\.current\)/);

    // RC-4: ModifierChordHud is fixed/pointer-events:none and xterm-cursor-pointer only changes cursor.
    assert.match(shellCss, /\.v3-chord-hud\s*\{[^}]*position:\s*fixed;[^}]*pointer-events:\s*none;/s);
    assert.match(
      termCss,
      /\.tp-term-host\s+\.xterm\.xterm-cursor-pointer[\s\S]*?\{\s*cursor:\s*pointer\s*!important;\s*\}/,
    );

    // RC-5: term.onData preserves viewport for non-user protocol reports.
    assert.match(surfaceSrc, /if\s*\(\s*isTerminalNonInputReport\(data\)\s*\)\s*\{[\s\S]*?preserveViewport:\s*true/);
  });

  test("Adversarial 200-step chaos: interleaved Cmd+Scroll, bare modifiers, IME, focus reports, and Cmd+Click never yank scrolled-up viewport", () => {
    let clockMs = 50_000;
    const mock = makeScrollableTerm({ baseY: DEFAULT_BASE_Y, viewportY: DEFAULT_BASE_Y });
    const ctrl = createTerminalWheelController({ now: () => clockMs });
    let sticky = { wasAtBottom: true, savedOffsetFromBottom: 0 };
    let userScrollUpUntil = 0;
    let userScrollAdjustUntil = 0;

    // First, user holds Command and scrolls UP 10 notches to locate a file link in scrollback.
    for (let i = 0; i < 10; i += 1) {
      clockMs += 16;
      userScrollUpUntil = clockMs + SCROLL_INTENT_WINDOW_MS;
      userScrollAdjustUntil = clockMs + SCROLL_INTENT_WINDOW_MS;
      const res = ctrl.handleNormalWheel(mock.term as never, {
        deltaX: 0,
        deltaY: WHEEL_UP_DELTA_PX,
        deltaMode: 0,
        metaKey: true,
      });
      assert.equal(res.handled, true);
      const next = reconcileTerminalBottomSticky({
        prev: sticky,
        isAltBuffer: false,
        baseY: DEFAULT_BASE_Y,
        viewportY: mock.getViewportY(),
        hasUserScrollUpIntent: clockMs <= userScrollUpUntil,
        hasUserScrollAdjustIntent: clockMs <= userScrollAdjustUntil,
      });
      assert.equal(next.shouldSnapToBottom, false);
      sticky = { wasAtBottom: next.wasAtBottom, savedOffsetFromBottom: next.savedOffsetFromBottom };
    }

    const anchoredViewportY = mock.getViewportY();
    assert.equal(sticky.wasAtBottom, false);
    assert.ok(anchoredViewportY < DEFAULT_BASE_Y - 10);

    // Interleave 200 adversarial steps: Command hold/release, IME Meta, DECSET 1004 focus-in/out, passive scroll reconcile, small Cmd+Wheel adjustments.
    for (let step = 0; step < CHAOS_STEPS; step += 1) {
      clockMs += 25;
      const kind = step % 5;
      if (kind === 0) {
        assert.equal(isTerminalBareModifierKey({ key: "Meta" }), true);
      } else if (kind === 1) {
        assert.equal(isTerminalNonInputReport("\x1b[I"), true);
      } else if (kind === 2) {
        assert.equal(isTerminalNonInputReport("\x1b[O"), true);
      } else if (kind === 3) {
        // Passive scroll event while scrolled up must never snap back to bottom.
        const next = reconcileTerminalBottomSticky({
          prev: sticky,
          isAltBuffer: false,
          baseY: DEFAULT_BASE_Y,
          viewportY: mock.getViewportY(),
          hasUserScrollUpIntent: clockMs <= userScrollUpUntil,
          hasUserScrollAdjustIntent: clockMs <= userScrollAdjustUntil,
        });
        assert.equal(next.shouldSnapToBottom, false);
        assert.equal(next.wasAtBottom, false);
        sticky = { wasAtBottom: next.wasAtBottom, savedOffsetFromBottom: next.savedOffsetFromBottom };
      } else {
        // Alternating small Cmd+Scroll up/down keeps viewport anchored near target without snapping to bottom.
        const delta = step % 10 === 4 ? WHEEL_UP_DELTA_PX : WHEEL_DOWN_DELTA_PX;
        userScrollAdjustUntil = clockMs + SCROLL_INTENT_WINDOW_MS;
        userScrollUpUntil = delta < 0 ? clockMs + SCROLL_INTENT_WINDOW_MS : 0;
        const res = ctrl.handleNormalWheel(mock.term as never, {
          deltaX: 0,
          deltaY: delta,
          deltaMode: 0,
          metaKey: true,
        });
        assert.equal(res.handled, true);
      }
      assert.ok(
        mock.getViewportY() < DEFAULT_BASE_Y,
        `step ${step} unexpectedly snapped viewportY=${mock.getViewportY()} to baseY=${DEFAULT_BASE_Y}`,
      );
    }

    assert.equal(mock.getScrollToBottomCalls(), 0);
    ctrl.dispose();
  });
});
