/**
 * Regression & adversarial chaos suite for GitHub Issue #38 (v0.3.13):
 * Linux WebKitGTK + fcitx5 Terminal IME character replay, compositionstart/finalize races,
 * short CJK coalesced-prefix dedup, post-commit buffer compaction, and Kitty/macOS custom-send flush.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  COMPOSITION_FINALIZE_DELAY_MS,
  IDLE_COMPACT_AFTER_MS,
  IDLE_COMPACT_MIN_LEN,
  POST_COMMIT_COMPACT_DELAY_MS,
  attachTerminalImeBridge,
  diffTerminalTextareaChange,
  patchXtermCompositionHelper,
  shouldResetTerminalImeOnKeyDown,
  type TerminalImeTelemetryEvent,
  type XtermCompositionHelperLike,
} from "../../apps/desktop/src/lib/terminalIme.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class MockTextarea extends EventTarget {
  value = "";
  selectionStart = 0;
  selectionEnd = 0;
  spellcheck = true;
  parentElement: EventTarget | null = null;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
}

class MockClassList {
  classes = new Set<string>();
  add(cls: string) {
    this.classes.add(cls);
  }
  remove(cls: string) {
    this.classes.delete(cls);
  }
  has(cls: string) {
    return this.classes.has(cls);
  }
}

/**
 * Faithful `@xterm/xterm@6.0.0` CompositionHelper replica with `_compositionPosition` and `_compositionView`
 * to prove unpatched `substring(pos.start)` replays historical text while patched logic stays 1:1 exact.
 */
class FakeXtermCompositionHelper implements XtermCompositionHelperLike {
  _textarea: MockTextarea;
  _isComposing = false;
  _isSendingComposition = false;
  _compositionPosition = { start: 0, end: 0 };
  _compositionView = { classList: new MockClassList() };
  _dataAlreadySent = "";
  _coreService: { triggerDataEvent(data: string, wasUserInput?: boolean): void };
  triggerCalls: string[] = [];

  constructor(textarea: MockTextarea, onData: (data: string) => void) {
    this._textarea = textarea;
    this._coreService = {
      triggerDataEvent: (data: string) => {
        this.triggerCalls.push(data);
        onData(data);
      },
    };
  }

  get isComposing(): boolean {
    return this._isComposing;
  }

  compositionstart(): void {
    this._isComposing = true;
    this._compositionPosition.start = this._textarea.value.length;
    this._compositionView.classList.add("active");
    this._dataAlreadySent = "";
  }

  compositionupdate(): void {
    this.updateCompositionElements();
    setTimeout(() => {
      this._compositionPosition.end = this._textarea.value.length;
    }, 0);
  }

  compositionend(): void {
    this._finalizeComposition(true);
  }

  keydown(e: { keyCode: number }): boolean {
    if (this._isComposing || this._isSendingComposition) {
      if (e.keyCode === 20 || e.keyCode === 229) return false;
      if (e.keyCode === 16 || e.keyCode === 17 || e.keyCode === 18) return false;
      this._finalizeComposition(false);
    }
    if (e.keyCode !== 229) return true;
    this._handleAnyTextareaChanges();
    return false;
  }

  _finalizeComposition(waitForPropagation: boolean): void {
    this._compositionView.classList.remove("active");
    this._isComposing = false;
    if (waitForPropagation) {
      const pos = { start: this._compositionPosition.start, end: this._compositionPosition.end };
      this._isSendingComposition = true;
      setTimeout(() => {
        if (this._isSendingComposition) {
          this._isSendingComposition = false;
          pos.start += this._dataAlreadySent.length;
          const data = this._isComposing
            ? this._textarea.value.substring(pos.start, this._compositionPosition.start)
            : this._textarea.value.substring(pos.start);
          if (data.length > 0) this._coreService.triggerDataEvent(data, true);
        }
      }, 0);
    } else {
      this._isSendingComposition = false;
      const data = this._textarea.value.substring(this._compositionPosition.start, this._compositionPosition.end);
      if (data.length > 0) this._coreService.triggerDataEvent(data, true);
    }
  }

  _handleAnyTextareaChanges(): void {
    const oldValue = this._textarea.value;
    setTimeout(() => {
      if (!this._isComposing) {
        const newValue = this._textarea.value;
        const diff = newValue.replace(oldValue, "");
        this._dataAlreadySent = diff;
        if (newValue.length > oldValue.length) {
          this._coreService.triggerDataEvent(diff, true);
        } else if (newValue.length < oldValue.length) {
          this._coreService.triggerDataEvent("\x7f", true);
        } else if (newValue.length === oldValue.length && newValue !== oldValue) {
          this._coreService.triggerDataEvent(newValue, true);
        }
      }
    }, 0);
  }

  updateCompositionElements(_recursed?: boolean): void {
    // no-op
  }
}

function dispatchCompositionEnd(ta: MockTextarea, data: string): void {
  const ev = new Event("compositionend", { bubbles: true });
  Object.assign(ev, { data });
  ta.dispatchEvent(ev);
}

function dispatchInput(ta: MockTextarea, data: string | null, inputType = "insertText", isComposing = false): void {
  const before = new Event("beforeinput", { bubbles: true });
  Object.assign(before, { inputType, data, isComposing });
  ta.dispatchEvent(before);
  const inp = new Event("input", { bubbles: true });
  Object.assign(inp, { inputType, data, isComposing });
  ta.dispatchEvent(inp);
}

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Issue #38: Linux WebKitGTK + fcitx5 terminal IME character replay & composition finalization", () => {
  test("preserves IDLE_COMPACT_AFTER_MS/IDLE_COMPACT_MIN_LEN constants and exports named finalize/post-commit constants", () => {
    assert.equal(IDLE_COMPACT_AFTER_MS, 1_500);
    assert.equal(IDLE_COMPACT_MIN_LEN, 0);
    assert.equal(COMPOSITION_FINALIZE_DELAY_MS, 0);
    assert.equal(POST_COMMIT_COMPACT_DELAY_MS, 50);
  });

  test("reproduces historical replay in unpatched _finalizeComposition(true/false) and proves patched diff-based finalize never replays", async () => {
    // 1) Unpatched upstream xterm CompositionHelper replays historical prefix when _compositionPosition.start drifts to 0
    const unpatchedTa = new MockTextarea();
    const unpatchedSent: string[] = [];
    const unpatchedHelper = new FakeXtermCompositionHelper(unpatchedTa, (d) => unpatchedSent.push(d));
    unpatchedTa.value = "历史前缀";
    unpatchedHelper.compositionstart();
    unpatchedHelper._compositionPosition.start = 0; // WebKitGTK/fcitx5 caret drift / stale offset
    unpatchedTa.value = "历史前缀你好";
    unpatchedHelper.compositionend();
    await sleep(10);
    assert.deepEqual(
      unpatchedSent,
      ["历史前缀你好"],
      "unpatched xterm _finalizeComposition(true) reproduces Issue #38 historical replay",
    );

    // 2) Patched helper computes ONLY diffTerminalTextareaChange(syncedValue, targetVal), removes active class, and syncs positions
    const ta = new MockTextarea();
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    assert.equal(patchXtermCompositionHelper(helper, bridge), true);

    ta.value = "历史前缀";
    ta.selectionStart = 0;
    ta.selectionEnd = 0;
    bridge.setSyncedValue("历史前缀");

    // compositionstart pins caret to end and aligns _compositionPosition.end = start
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    assert.equal(ta.selectionStart, 4, "patchedCompositionStart must force selectionStart to textarea.value.length");
    assert.equal(ta.selectionEnd, 4, "patchedCompositionStart must force selectionEnd to textarea.value.length");
    assert.equal(helper._compositionPosition.start, 4);
    assert.equal(helper._compositionPosition.end, 4);
    assert.equal(helper._compositionView.classList.has("active"), true);

    // Adversarially corrupt _compositionPosition.start back to 0 as WebKitGTK/fcitx5 does
    helper._compositionPosition.start = 0;
    ta.value = "历史前缀你好";
    helper.compositionend();
    dispatchCompositionEnd(ta, "你好");
    assert.equal(helper._compositionView.classList.has("active"), false, "_finalizeComposition must remove active class");
    await sleep(22);
    assert.deepEqual(sent, ["你好"], "patched _finalizeComposition(true) must emit ONLY '你好' with zero prefix replay");
    assert.deepEqual(telemetry, []);
    assert.equal(helper._dataAlreadySent, "");
    assert.deepEqual(helper._compositionPosition, { start: 6, end: 6 });

    // Also test prepend mutation (WebKitGTK inserts at index 0 despite caret hint) during synchronous _finalizeComposition(false)
    sent.length = 0;
    ta.value = "历史前缀你好";
    bridge.setSyncedValue("历史前缀你好");
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    helper._compositionPosition = { start: 0, end: 8 };
    ta.value = "世界历史前缀你好";
    helper._finalizeComposition(false);
    assert.deepEqual(sent, ["世界"], "patched _finalizeComposition(false) must emit ONLY inserted '世界'");
    assert.equal(helper._dataAlreadySent, "");
    assert.deepEqual(helper._compositionPosition, { start: 8, end: 8 });
    assert.equal(helper._compositionView.classList.has("active"), false);

    bridge.dispose();
  });

  test("back-to-back overlapping compositions (wasSending === true) neither swallow first commit nor replay it into second", async () => {
    const ta = new MockTextarea();
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    // Composition 1: "你好"
    ta.value = "pre";
    bridge.setSyncedValue("pre");
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    ta.value = "pre你好";
    helper.compositionend(); // _isSendingComposition = true, 0ms timer queued
    dispatchCompositionEnd(ta, "你好");
    assert.equal(helper._isSendingComposition, true);

    // Composition 2 starts IMMEDIATELY on the same tick BEFORE Composition 1's 0ms timer fires!
    ta.selectionStart = 0;
    ta.selectionEnd = 0;
    helper.compositionstart(); // wasSending === true -> preserves syncedValue === "pre"!
    ta.dispatchEvent(new Event("compositionstart")); // bridge must also preserve syncedValue while helperSending!
    assert.equal(bridge.getSyncedValue(), "pre", "syncedValue must NOT advance over unsent Composition 1");
    assert.equal(ta.selectionStart, 5);
    assert.equal(helper._compositionPosition.start, 5);
    assert.equal(helper._compositionPosition.end, 5);

    // Preedit for Composition 2 appears before Composition 1's 0ms timer fires
    ta.value = "pre你好shijie";
    await sleep(6);
    // Composition 1's timer must have sliced targetVal = ta.value.substring(0, 5) = "pre你好" -> emitted ONLY "你好"!
    assert.deepEqual(sent, ["你好"], "Composition 1 must flush cleanly without leaking Composition 2 preedit");
    assert.equal(bridge.getSyncedValue(), "pre你好");

    // Composition 2 now commits "世界"
    ta.value = "pre你好世界";
    helper.compositionend();
    dispatchCompositionEnd(ta, "世界");
    await sleep(22);
    assert.deepEqual(sent, ["你好", "世界"]);
    assert.deepEqual(telemetry, []);

    bridge.dispose();
  });

  test("resetBuffer guards helperBusy (_isComposing/_isSendingComposition), resets compHelper offsets, and post-commit compaction clears safely", async () => {
    const ta = new MockTextarea();
    const sent: string[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d));
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    // 1) Guard when compHelper._isComposing is true (even if bridge.isComposing() is false)
    ta.value = "abc";
    helper.compositionstart();
    assert.equal(bridge.isComposing(), false);
    assert.equal(helper._isComposing, true);
    const seq1 = bridge.getResetSeq();
    assert.equal(bridge.resetBuffer(), seq1, "resetBuffer must bail while compHelper._isComposing is true");
    assert.equal(ta.value, "abc");

    // 2) Guard when compHelper._isSendingComposition is true
    ta.value = "abc你好";
    helper.compositionend();
    assert.equal(helper._isComposing, false);
    assert.equal(helper._isSendingComposition, true);
    assert.equal(bridge.resetBuffer(), seq1, "resetBuffer must bail while compHelper._isSendingComposition is true");
    assert.equal(ta.value, "abc你好");

    await sleep(10);
    assert.deepEqual(sent, ["你好"]);
    assert.equal(helper._isSendingComposition, false);

    // 3) Once idle, explicit resetBuffer clears textarea AND resets _dataAlreadySent + _compositionPosition
    helper._dataAlreadySent = "stale";
    helper._compositionPosition = { start: 5, end: 5 };
    const seq2 = bridge.resetBuffer();
    assert.equal(seq2, seq1 + 1);
    assert.equal(ta.value, "");
    assert.equal(bridge.getSyncedValue(), "");
    assert.equal(helper._dataAlreadySent, "");
    assert.deepEqual(helper._compositionPosition, { start: 0, end: 0 });

    // 4) Safe post-commit compaction after POST_COMMIT_COMPACT_DELAY_MS clears committed CJK text once settled & idle
    sent.length = 0;
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    ta.value = "中文";
    helper.compositionend();
    dispatchCompositionEnd(ta, "中文");
    await sleep(22);
    assert.deepEqual(sent, ["中文"]);
    assert.equal(ta.value, "中文", "textarea stays intact right after settle within post-commit grace");

    await sleep(POST_COMMIT_COMPACT_DELAY_MS + 25);
    assert.equal(ta.value, "", "safe post-commit compaction must clear committed buffer once idle");
    assert.deepEqual(helper._compositionPosition, { start: 0, end: 0 });
    assert.equal(helper._dataAlreadySent, "");

    bridge.dispose();
  });

  test("consumeMatchingXtermCommit matches short CJK suffix coalesced after non-composition prefixes without rescue_comp double-emit", async () => {
    const ta = new MockTextarea();
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });

    // Case 1: Single coalesced xterm emit "a你好" vs compositionend("你好") (2 chars < 16!)
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value = "a你好";
    dispatchCompositionEnd(ta, "你好");
    setTimeout(() => bridge.handleXtermData("a你好"), 0);
    await sleep(24);
    assert.deepEqual(sent, ["a你好"], "short coalesced prefix+CJK must not trigger rescue_comp duplicate");
    assert.deepEqual(telemetry, []);

    // Case 2: Single-character CJK coalesced after space " 你" vs compositionend("你")
    sent.length = 0;
    telemetry.length = 0;
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value = " 你";
    dispatchCompositionEnd(ta, "你");
    setTimeout(() => bridge.handleXtermData(" 你"), 0);
    await sleep(24);
    assert.deepEqual(sent, [" 你"]);
    assert.deepEqual(telemetry, []);

    // Case 3: Split coalesced tail ["x调", "研"] vs compositionend("调研")
    sent.length = 0;
    telemetry.length = 0;
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value = "x调研";
    dispatchCompositionEnd(ta, "调研");
    setTimeout(() => {
      bridge.handleXtermData("x调");
      bridge.handleXtermData("研");
    }, 0);
    await sleep(24);
    assert.deepEqual(sent, ["x调", "研"]);
    assert.deepEqual(telemetry, []);

    // Case 4: Genuine dropped short CJK commit AFTER consumed commit MUST still rescue once!
    sent.length = 0;
    telemetry.length = 0;
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value += "好";
    dispatchCompositionEnd(ta, "好");
    await sleep(24);
    assert.deepEqual(sent, ["好"]);
    assert.deepEqual(telemetry, ["rescue_comp"]);

    bridge.dispose();
  });

  test("TerminalSurface.tsx guards compHelper._isComposing and flushes _isSendingComposition before Kitty & macOS custom sendInput", () => {
    const src = readFileSync(resolve(REPO_ROOT, "apps/desktop/src/components/TerminalSurface.tsx"), "utf8");
    const keyHandlerIdx = src.indexOf("term.attachCustomKeyEventHandler(");
    assert.ok(keyHandlerIdx >= 0, "TerminalSurface.tsx must register attachCustomKeyEventHandler");
    const keyHandlerEnd = src.indexOf("const dispData = term.onData(", keyHandlerIdx);
    assert.ok(keyHandlerEnd > keyHandlerIdx);
    const handlerBody = src.slice(keyHandlerIdx, keyHandlerEnd);

    // 1) Verbatim IME guard + immediate compHelper?._isComposing guard right after it
    const imeLine = "if (isImeKeyEvent(e) || imeBridge.isComposing()) return true;";
    const helperCompLine = "if (compHelper?._isComposing) return true;";
    const imeIdx = handlerBody.indexOf(imeLine);
    const helperCompIdx = handlerBody.indexOf(helperCompLine);
    assert.ok(imeIdx >= 0, "must preserve verbatim IME guard line");
    assert.ok(helperCompIdx > imeIdx && helperCompIdx - imeIdx < 120, "compHelper?._isComposing guard must immediately follow IME guard");

    // 2) flushSendingCompositionBeforeCustomSend helper defined & wired before Kitty AND all macOS custom sends
    assert.match(src, /const flushSendingCompositionBeforeCustomSend = \(shouldReset: boolean\) => \{/);
    assert.match(src, /if \(compHelper\?\._isSendingComposition\) \{\s*compHelper\._finalizeComposition\?\.\(false\);/);
    assert.match(
      handlerBody,
      /if \(encoded\) \{\s*flushSendingCompositionBeforeCustomSend\([^)]+\);\s*void sendInput\(encoded\);/,
      "Kitty keyboard protocol branch must synchronously flush _isSendingComposition before sendInput(encoded)",
    );
    for (const seq of ['"\\x01"', '"\\x05"', '"\\x15"', '"\\x1bb"', '"\\x1bf"', '"\\x17"']) {
      const escaped = seq.replace(/\\/g, "\\\\");
      assert.match(
        handlerBody,
        new RegExp(`flushSendingCompositionBeforeCustomSend\\([^)]+\\);\\s*void sendInput\\(${escaped}\\);`),
        `macOS custom sendInput(${seq}) must flush _isSendingComposition first`,
      );
    }
  });

  test("1,000-cycle adversarial IME + fcitx5 + Kitty/macOS custom-send interleaving stress storm: 0 replays, 0 drops, 0 lone surrogates", async () => {
    const rng = mulberry32(2026031338);
    const ta = new MockTextarea();
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    const flushSendingCompositionBeforeCustomSend = (shouldReset: boolean) => {
      if (helper._isSendingComposition) {
        helper._finalizeComposition(false);
      }
      if (shouldReset) {
        bridge.resetBuffer();
      }
    };

    const phrases = [
      "你",
      "好",
      "你好",
      "调研",
      "终端输入测试",
      "中文标点。",
      "😀",
      "开发🚀",
      "flow",
      "git",
      "a",
      "x",
    ];
    const pick = () => phrases[Math.floor(rng() * phrases.length)]!;
    const SENTINEL = "NEVER_REPLAY_HIST_";

    const BATCH_SIZE = 20;
    for (let cycle = 0; cycle < 1_000; cycle += 1) {
      sent.length = 0;
      telemetry.length = 0;
      const mode = cycle % 5;

      if (mode === 0) {
        // Composition with adversarial caret=0 and corrupted _compositionPosition.start=0 -> Kitty Enter same tick
        const phrase = pick();
        ta.value = SENTINEL;
        ta.selectionStart = 0;
        ta.selectionEnd = 0;
        bridge.setSyncedValue(SENTINEL);

        ta.dispatchEvent(new Event("compositionstart"));
        helper.compositionstart();
        assert.equal(ta.selectionStart, SENTINEL.length);
        helper._compositionPosition.start = 0; // adversarial WebKitGTK offset corruption
        ta.value = `${SENTINEL}${phrase}`;
        helper.compositionend();
        dispatchCompositionEnd(ta, phrase);

        // Same-tick Kitty Enter (\x1b[13u) intercepts before 0ms timer
        const shouldReset = shouldResetTerminalImeOnKeyDown({ key: "Enter", keyCode: 13, isComposing: false });
        assert.equal(shouldReset, true);
        flushSendingCompositionBeforeCustomSend(shouldReset);
        sent.push("\x1b[13u");

        assert.deepEqual(sent, [phrase, "\x1b[13u"], `cycle ${cycle}: Kitty Enter ordering/replay broken`);
        assert.equal(ta.value, "", `cycle ${cycle}: buffer must be cleared after Kitty Enter`);
        assert.deepEqual(helper._compositionPosition, { start: 0, end: 0 });
      } else if (mode === 1) {
        // Back-to-back overlapping compositions (wasSending === true) with adversarial caret=0
        const p1 = pick();
        const p2 = pick();
        ta.value = SENTINEL;
        bridge.setSyncedValue(SENTINEL);

        ta.dispatchEvent(new Event("compositionstart"));
        helper.compositionstart();
        ta.value = `${SENTINEL}${p1}`;
        helper.compositionend();
        dispatchCompositionEnd(ta, p1);

        // Start comp 2 synchronously while comp 1 is _isSendingComposition
        ta.selectionStart = 0;
        ta.selectionEnd = 0;
        helper.compositionstart();
        ta.dispatchEvent(new Event("compositionstart"));
        ta.value = `${SENTINEL}${p1}${p2}`;
        // End comp 2 synchronously -> single coalesced finalize (p1 + p2)
        helper._finalizeComposition(false);
        dispatchCompositionEnd(ta, p2);

        assert.equal(sent.join(""), `${p1}${p2}`, `cycle ${cycle}: overlapping compositions mismatched`);
      } else if (mode === 2) {
        // Prepend/mid-string WebKitGTK mutation on synchronous _finalizeComposition(false) + macOS Cmd+Backspace
        const phrase = pick();
        ta.value = SENTINEL;
        bridge.setSyncedValue(SENTINEL);
        ta.dispatchEvent(new Event("compositionstart"));
        helper.compositionstart();
        ta.value = `${phrase}${SENTINEL}`; // prepended at index 0
        helper.compositionend();
        dispatchCompositionEnd(ta, phrase);

        flushSendingCompositionBeforeCustomSend(true);
        sent.push("\x15");
        assert.deepEqual(sent, [phrase, "\x15"], `cycle ${cycle}: prepended commit replayed sentinel`);
      } else if (mode === 3) {
        // Pure diffTerminalTextareaChange stress against stale sentinel prefix & suffix
        const phrase = pick();
        assert.equal(diffTerminalTextareaChange(`${SENTINEL}OLD`, `${SENTINEL}${phrase}`), phrase);
        assert.equal(diffTerminalTextareaChange(`${SENTINEL}${phrase}`, SENTINEL), "");
      } else {
        // Synchronous flush with resetBuffer attempted mid-composition (must be ignored!) then finalized
        const phrase = pick();
        bridge.resetBuffer();
        ta.dispatchEvent(new Event("compositionstart"));
        helper.compositionstart();
        const seqBefore = bridge.getResetSeq();
        ta.value = phrase;
        assert.equal(bridge.resetBuffer(), seqBefore, `cycle ${cycle}: resetBuffer must ignore during active composition`);
        helper._finalizeComposition(false);
        dispatchCompositionEnd(ta, phrase);
        assert.deepEqual(sent, [phrase]);
      }

      for (const chunk of sent) {
        assert.equal(chunk.includes(SENTINEL), false, `cycle ${cycle}: leaked historical sentinel in ${JSON.stringify(chunk)}`);
        assert.equal(hasLoneSurrogate(chunk), false, `cycle ${cycle}: lone surrogate in ${JSON.stringify(chunk)}`);
      }

      // Let real COMP_SETTLE_MS timers fire every batch within MAX_PENDING_XTERM_COMMITS so every
      // compositionend settle check runs and proves zero false rescue_comp duplicates across all 1,000 cycles.
      if ((cycle + 1) % BATCH_SIZE === 0) {
        sent.length = 0;
        telemetry.length = 0;
        await sleep(20);
        assert.deepEqual(sent, [], `batch ending at cycle ${cycle}: lingering rescue emissions ${JSON.stringify(sent)}`);
        assert.deepEqual(telemetry, [], `batch ending at cycle ${cycle}: unexpected rescue telemetry ${JSON.stringify(telemetry)}`);
      }
    }

    bridge.dispose();
  });
});
