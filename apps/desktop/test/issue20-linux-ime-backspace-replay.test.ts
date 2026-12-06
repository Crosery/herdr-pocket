import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  IDLE_COMPACT_AFTER_MS,
  IDLE_COMPACT_MIN_LEN,
  TERMINAL_IME_RESET_KEYS,
  attachTerminalImeBridge,
  diffTerminalTextareaChange,
  patchXtermCompositionHelper,
  shouldResetTerminalImeOnKeyDown,
  type XtermCompositionHelperLike,
} from "../src/lib/terminalIme.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class MockTextarea extends EventTarget {
  value = "";
  spellcheck = true;
  parentElement: EventTarget | null = null;
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
}

/**
 * Faithful replica of `@xterm/xterm@6.0.0` `CompositionHelper` so tests reproduce the exact
 * upstream `_handleAnyTextareaChanges()` replay bug when unpatched and validate `patchXtermCompositionHelper()`.
 */
class FakeXtermCompositionHelper implements XtermCompositionHelperLike {
  _textarea: MockTextarea;
  _isComposing = false;
  _isSendingComposition = false;
  _compositionPosition = { start: 0, end: 0 };
  _dataAlreadySent = "";
  _coreService: { triggerDataEvent(data: string, wasUserInput?: boolean): void };
  updateCalls = 0;

  constructor(textarea: MockTextarea, onData: (data: string) => void) {
    this._textarea = textarea;
    this._coreService = {
      triggerDataEvent: (data: string) => {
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
      this._coreService.triggerDataEvent(data, true);
    }
  }

  /** Exact upstream xterm.js 6.0.0 implementation that causes Issue #20 Bug 3 replay. */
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
    this.updateCalls += 1;
  }
}

/** Reference Unicode code-point LCP + LCS diff used as an oracle for property-based fuzzing. */
function referenceCodePointDiff(oldValue: string, newValue: string): string {
  if (!newValue || oldValue === newValue) return "";
  if (!oldValue) return newValue;
  const oldCps = Array.from(oldValue);
  const newCps = Array.from(newValue);
  let prefix = 0;
  const minLen = Math.min(oldCps.length, newCps.length);
  while (prefix < minLen && oldCps[prefix] === newCps[prefix]) {
    prefix += 1;
  }
  let oldEnd = oldCps.length;
  let newEnd = newCps.length;
  while (oldEnd > prefix && newEnd > prefix && oldCps[oldEnd - 1] === newCps[newEnd - 1]) {
    oldEnd -= 1;
    newEnd -= 1;
  }
  if (newEnd <= prefix) return "";
  return newCps.slice(prefix, newEnd).join("");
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

describe("Issue #20 Bug 3: diffTerminalTextareaChange", () => {
  test("handles append, prepend, mid-edit, replacement, pure deletion, and pathological prefix mismatches", () => {
    // Identical & empty
    assert.equal(diffTerminalTextareaChange("", ""), "");
    assert.equal(diffTerminalTextareaChange("hello", "hello"), "");
    assert.equal(diffTerminalTextareaChange("", "abc"), "abc");
    assert.equal(diffTerminalTextareaChange("abc", ""), "");

    // Append (incl. repeated text)
    assert.equal(diffTerminalTextareaChange("ab", "abc"), "c");
    assert.equal(diffTerminalTextareaChange("a", "aa"), "a");
    assert.equal(diffTerminalTextareaChange("ab", "abab"), "ab");
    assert.equal(diffTerminalTextareaChange("你好", "你好世界"), "世界");

    // Prepend & mid-edit
    assert.equal(diffTerminalTextareaChange("bc", "abc"), "a");
    assert.equal(diffTerminalTextareaChange("ac", "abc"), "b");
    assert.equal(diffTerminalTextareaChange("hello world", "hello big world"), "big ");

    // Same-length & cross-length replacements (the exact Linux WebKitGTK/fcitx5 replay triggers!)
    assert.equal(diffTerminalTextareaChange("abc", "abd"), "d");
    assert.equal(diffTerminalTextareaChange("hello", "hellx"), "x");
    assert.equal(diffTerminalTextareaChange("hello", "hxllo"), "x");
    assert.equal(diffTerminalTextareaChange("abc", "abde"), "de");
    assert.equal(diffTerminalTextareaChange("hello", "helworld"), "world");
    assert.equal(diffTerminalTextareaChange("hello world", "hello worlx"), "x");
    assert.equal(diffTerminalTextareaChange("hello world", "hello worlxy"), "xy");
    assert.equal(diffTerminalTextareaChange("foo bar baz", "foo bxz"), "x");
    assert.equal(diffTerminalTextareaChange("abc", "def"), "def");
    assert.equal(diffTerminalTextareaChange("nihao", "你好"), "你好");
    assert.equal(diffTerminalTextareaChange("abcdef", "abxef"), "x");
    assert.equal(diffTerminalTextareaChange("中文输入测试", "中文输入测验"), "验");
    assert.equal(diffTerminalTextareaChange("中文输入测试", "中文输入测验啦"), "验啦");

    // Pure deletions (end, start, middle, repeated, multi-char) MUST return ""
    assert.equal(diffTerminalTextareaChange("abc", "ab"), "");
    assert.equal(diffTerminalTextareaChange("abc", "bc"), "");
    assert.equal(diffTerminalTextareaChange("abc", "ac"), "");
    assert.equal(diffTerminalTextareaChange("abcdef", "ab"), "");
    assert.equal(diffTerminalTextareaChange("aaa", "aa"), "");
    assert.equal(diffTerminalTextareaChange("你好世界", "你好"), "");
  });

  test("preserves CJK and UTF-16 emoji surrogate pairs without ever emitting lone surrogates", () => {
    const cases: Array<[string, string, string]> = [
      // Shared high surrogate 0xD83D: 😀 (U+1F600) vs 😁 (U+1F601)
      ["😀", "😁", "😁"],
      ["a😀b", "a😁b", "😁"],
      ["你好😀", "你好🚀", "🚀"],
      // Shared low surrogate 0xDE00: \uD83D\uDE00 vs \uD83E\uDE00
      ["\uD83D\uDE00", "\uD83E\uDE00", "\uD83E\uDE00"],
      ["前\uD83D\uDE00后", "前\uD83E\uDE00后", "\uD83E\uDE00"],
      // Simultaneous shared high on left and shared low on right
      ["\uD83D\uDE00", "\uD83D\uDE01\uD83E\uDE00", "\uD83D\uDE01\uD83E\uDE00"],
      ["\uD83D\uDE01\uD83E\uDE00", "\uD83D\uDE00", "\uD83D\uDE00"],
      // Append & mid-insert of surrogate pairs sharing high surrogate
      ["😀", "😀😁", "😁"],
      ["😀😀", "😀😁😀", "😁"],
      // Pure deletions of surrogate pairs sharing high or low surrogate
      ["😀😁", "😁", ""],
      ["😀😁", "😀", ""],
      ["\uD83D\uDE00\uD83E\uDE00", "\uD83E\uDE00", ""],
      ["\uD83D\uDE00\uD83E\uDE00", "\uD83D\uDE00", ""],
      // Multi-codepoint emoji sequences
      ["hi 👨‍👩‍👧‍👦", "hi 👨‍👩‍👧‍👦!", "!"],
      ["🇺🇸", "🇯🇵", "🇯🇵"],
    ];

    for (const [oldVal, newVal, expected] of cases) {
      const actual = diffTerminalTextareaChange(oldVal, newVal);
      assert.equal(actual, expected, `diff(${JSON.stringify(oldVal)}, ${JSON.stringify(newVal)})`);
      assert.equal(hasLoneSurrogate(actual), false, `lone surrogate in ${JSON.stringify(actual)}`);
      assert.equal(Buffer.from(actual, "utf8").toString("utf8"), actual, "must round-trip cleanly as UTF-8");
    }
  });

  test("seeded property-based fuzzing (1,000 cases) matches Unicode code-point LCP+LCS oracle with zero lone surrogates", () => {
    const rng = mulberry32(20260420);
    const alphabet = [
      "a",
      "b",
      "c",
      "x",
      " ",
      "你",
      "好",
      "测",
      "试",
      "。",
      "😀",
      "😁",
      "😂",
      "🚀",
      "\uD83E\uDE00",
      "\uD83D\uDE80",
    ];
    const randStr = (maxLen: number) => {
      const n = Math.floor(rng() * (maxLen + 1));
      let out = "";
      for (let i = 0; i < n; i += 1) out += alphabet[Math.floor(rng() * alphabet.length)]!;
      return out;
    };

    for (let i = 0; i < 1_000; i += 1) {
      const base = randStr(10);
      const baseCps = Array.from(base);
      let next: string;
      const mode = i % 5;
      if (mode === 0) {
        // Pure random insertion
        const pos = Math.floor(rng() * (baseCps.length + 1));
        const ins = randStr(4);
        next = baseCps.slice(0, pos).join("") + ins + baseCps.slice(pos).join("");
      } else if (mode === 1 && baseCps.length > 0) {
        // Pure random deletion
        const start = Math.floor(rng() * baseCps.length);
        const end = start + 1 + Math.floor(rng() * (baseCps.length - start));
        next = baseCps.slice(0, start).join("") + baseCps.slice(end).join("");
        assert.equal(
          diffTerminalTextareaChange(base, next),
          "",
          `pure deletion must return "" for seed case #${i}: ${JSON.stringify(base)} -> ${JSON.stringify(next)}`,
        );
      } else if (mode === 2 && baseCps.length > 0) {
        // Random span replacement (fcitx5 / IME mutation)
        const start = Math.floor(rng() * baseCps.length);
        const end = start + Math.floor(rng() * (baseCps.length - start + 1));
        const repl = randStr(4);
        next = baseCps.slice(0, start).join("") + repl + baseCps.slice(end).join("");
      } else {
        // Completely independent pair
        next = randStr(10);
      }

      const actual = diffTerminalTextareaChange(base, next);
      const expected = referenceCodePointDiff(base, next);
      assert.equal(
        actual,
        expected,
        `mismatch at case #${i}: old=${JSON.stringify(base)} new=${JSON.stringify(next)}`,
      );
      assert.equal(hasLoneSurrogate(actual), false, `lone surrogate at case #${i}`);
      assert.equal(Buffer.from(actual, "utf8").toString("utf8"), actual, `UTF-8 round-trip failed at case #${i}`);
    }
  });
});

describe("Issue #20 Bug 3: Linux WebKitGTK + fcitx5 backspace replay prevention", () => {
  test("reproduces replay on unpatched xterm CompositionHelper and eliminates it completely when patched", async () => {
    // 1) Prove the upstream xterm _handleAnyTextareaChanges bug genuinely replays historical text when unpatched.
    const unpatchedTa = new MockTextarea();
    const unpatchedSent: string[] = [];
    const unpatchedHelper = new FakeXtermCompositionHelper(unpatchedTa, (d) => unpatchedSent.push(d));
    unpatchedTa.value = "hello";
    unpatchedHelper.keydown({ keyCode: 229 });
    unpatchedTa.value = "hellx"; // same-length replacement after backspace
    await sleep(10);
    unpatchedHelper.keydown({ keyCode: 229 });
    unpatchedTa.value = "hellab"; // prefix mismatch + growth
    await sleep(10);
    assert.deepEqual(
      unpatchedSent,
      ["hellx", "hellab"],
      "unpatched xterm.js reproduces Issue #20 Bug 3 by replaying historical 'hell' prefix",
    );

    // 2) Now apply our real patchXtermCompositionHelper + attachTerminalImeBridge and replay adversarial sequences.
    const ta = new MockTextarea();
    const pty: string[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => pty.push(d));
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    assert.equal(patchXtermCompositionHelper(helper, bridge), true);
    assert.equal(patchXtermCompositionHelper(helper, bridge), false, "patching must be idempotent");

    // 2a) Same-length replacement with stale history -> emits ONLY "x", zero replay of "hell"
    ta.value = "hello";
    helper.keydown({ keyCode: 229 });
    ta.value = "hellx";
    await sleep(10);
    assert.deepEqual(pty, ["x"]);
    assert.equal(helper._dataAlreadySent, "x");

    // 2b) Prefix mismatch + growth -> emits ONLY "ab", zero replay of "hell"
    pty.length = 0;
    helper.keydown({ keyCode: 229 });
    ta.value = "hellab";
    await sleep(10);
    assert.deepEqual(pty, ["ab"]);
    assert.equal(helper._dataAlreadySent, "ab");

    // 2c) CJK backspace + fcitx5 replacement & append -> emits ONLY "验", then "啦"
    pty.length = 0;
    ta.value = "中文测试";
    helper.keydown({ keyCode: 229 });
    ta.value = "中文测验";
    await sleep(10);
    helper.keydown({ keyCode: 229 });
    ta.value = "中文测验啦";
    await sleep(10);
    assert.deepEqual(pty, ["验", "啦"]);

    // 2d) Full end-to-end typing -> Backspace (non-IME resetBuffer) -> fcitx5 keyCode=229 commit
    pty.length = 0;
    let ptyLine = "";
    const applyPty = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\x7f") ptyLine = ptyLine.slice(0, -1);
        else ptyLine += ch;
      }
    };
    const ta2 = new MockTextarea();
    const bridge2 = attachTerminalImeBridge(ta2 as unknown as HTMLTextAreaElement, (d) => {
      pty.push(d);
      applyPty(d);
    });
    const helper2 = new FakeXtermCompositionHelper(ta2, (d) => bridge2.handleXtermData(d));
    patchXtermCompositionHelper(helper2, bridge2);

    // Type "abc" via fcitx5 keyCode=229
    for (const ch of ["a", "b", "c"]) {
      helper2.keydown({ keyCode: 229 });
      ta2.value += ch;
      await sleep(6);
    }
    assert.equal(ptyLine, "abc");
    assert.equal(ta2.value, "abc");

    // Press non-IME Backspace twice: TerminalSurface keydown handler resets textarea buffer, xterm sends DEL
    for (let i = 0; i < 2; i += 1) {
      const bsEvent = { key: "Backspace", keyCode: 8, isComposing: false };
      assert.equal(shouldResetTerminalImeOnKeyDown(bsEvent), true);
      bridge2.resetBuffer();
      bridge2.handleXtermData("\x7f");
    }
    assert.equal(ta2.value, "", "Backspace must clear stale textarea.value");
    assert.equal(ptyLine, "a");

    // Now type "xy" via fcitx5 keyCode=229: ZERO replay of backspaced "bc"
    for (const ch of ["x", "y"]) {
      helper2.keydown({ keyCode: 229 });
      ta2.value += ch;
      await sleep(6);
    }
    assert.equal(ptyLine, "axy");
    assert.deepEqual(pty, ["a", "b", "c", "\x7f", "\x7f", "x", "y"]);

    // 2e) keyCode=229 Backspace pure deletion still emits DEL ("\x7f")
    pty.length = 0;
    helper2.keydown({ keyCode: 229 });
    ta2.value = "x"; // deleted "y"
    await sleep(10);
    assert.deepEqual(pty, ["\x7f"]);

    // 2f) Shorter replacement ("nihao" -> "你好") emits "你好" instead of swallowing as DEL
    pty.length = 0;
    ta2.value = "nihao";
    helper2.keydown({ keyCode: 229 });
    ta2.value = "你好";
    await sleep(10);
    assert.deepEqual(pty, ["你好"]);

    // 2g) Unchanged textarea on keyCode=229 emits nothing
    pty.length = 0;
    helper2.keydown({ keyCode: 229 });
    await sleep(10);
    assert.deepEqual(pty, []);
    assert.equal(helper2._dataAlreadySent, "");

    // 2h) Rapid same-tick burst of multiple keyCode=229 events before 0ms timer fires does not double-emit
    pty.length = 0;
    ta2.value = "a";
    helper2.keydown({ keyCode: 229 });
    ta2.value = "ab";
    helper2.keydown({ keyCode: 229 });
    ta2.value = "abc";
    await sleep(10);
    assert.equal(pty.join(""), "bc", "same-tick burst must emit 'bc' exactly once without duplicating 'c'");

    bridge.dispose();
    bridge2.dispose();
  });

  test("resetSeq race guard suppresses stale 0ms timers when resetBuffer() fires before xterm timer", async () => {
    const ta = new MockTextarea();
    const sent: string[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d));
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    // Case 1: keydown(229) captures "hello", then resetBuffer() clears textarea before 0ms timer fires.
    // Without resetSeq guard, xterm sees "" < "hello" and emits a spurious DEL ("\x7f")!
    ta.value = "hello";
    const seq0 = bridge.getResetSeq();
    helper.keydown({ keyCode: 229 });
    const seq1 = bridge.resetBuffer();
    assert.equal(seq1, seq0 + 1);
    assert.equal(ta.value, "");
    await sleep(12);
    assert.deepEqual(sent, [], "stale 0ms timer after resetBuffer() must be suppressed completely");

    // Case 2: keydown(229) pre-reset + resetBuffer() + new keydown(229) post-reset in the SAME tick.
    ta.value = "stale-history";
    helper.keydown({ keyCode: 229 }); // captured at seq1
    const seq2 = bridge.resetBuffer(); // clears to "", advances to seq2
    assert.equal(seq2, seq1 + 1);
    helper.keydown({ keyCode: 229 }); // captured at seq2 with base ""
    ta.value = "z";
    await sleep(12);
    assert.deepEqual(sent, ["z"], "pre-reset timer must be dropped while post-reset typing emits cleanly");

    // Case 3: resetBuffer() MUST be a no-op while composing so active IME offsets are never broken.
    ta.value = "prefix";
    ta.dispatchEvent(new Event("compositionstart"));
    assert.equal(bridge.isComposing(), true);
    const seqDuringComp = bridge.resetBuffer();
    assert.equal(seqDuringComp, seq2, "resetSeq must not advance during active composition");
    assert.equal(ta.value, "prefix", "textarea.value must not be cleared during active composition");

    ta.value = "prefix你好";
    const endEv = new Event("compositionend");
    Object.assign(endEv, { data: "你好" });
    ta.dispatchEvent(endEv);
    assert.equal(bridge.isComposing(), false);
    await sleep(25);
    assert.deepEqual(sent, ["z", "你好"]);

    // Case 4: resetBuffer() after dispose() is a safe no-op.
    const seqBeforeDispose = bridge.getResetSeq();
    ta.value = "keep-after-dispose";
    bridge.dispose();
    assert.equal(bridge.resetBuffer(), seqBeforeDispose);
    assert.equal(ta.value, "keep-after-dispose");

    // Case 5: Null textarea bridge still exposes monotonic resetBuffer/getResetSeq safely.
    const nullBridge = attachTerminalImeBridge(null, () => {});
    assert.equal(nullBridge.getResetSeq(), 0);
    assert.equal(nullBridge.resetBuffer(), 1);
    assert.equal(nullBridge.getResetSeq(), 1);
    nullBridge.dispose();
  });

  test("tightened idle compaction clears short buffers after idle without disrupting active typing or composition", async () => {
    assert.equal(IDLE_COMPACT_AFTER_MS, 1_500);
    assert.equal(IDLE_COMPACT_MIN_LEN, 0);

    const ta = new MockTextarea();
    const sent: string[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      idleCompactAfterMs: 45,
    });

    // Short 2-char buffer (far smaller than old 16,384 threshold) stays intact during active typing,
    // then compacts cleanly once idle and increments resetSeq.
    ta.value = "ab";
    bridge.handleXtermData("ab");
    await sleep(15);
    assert.equal(ta.value, "ab", "must stay intact while still within idle window");
    const seqBeforeIdle = bridge.getResetSeq();

    await sleep(55);
    assert.equal(ta.value, "", "idle compaction must clear short textarea buffer");
    assert.equal(bridge.getResetSeq(), seqBeforeIdle + 1, "idle compaction must increment resetSeq");

    // Active composition must cancel/block idle compaction.
    ta.value = "pin";
    bridge.handleXtermData("x");
    ta.dispatchEvent(new Event("compositionstart"));
    await sleep(75);
    assert.equal(ta.value, "pin", "idle compaction must never wipe active composition");
    ta.dispatchEvent(Object.assign(new Event("compositionend"), { data: "" }));
    await sleep(80);
    assert.equal(ta.value, "", "idle compaction resumes after compositionend");

    // Android/Harmony e.data === null commit after resetBuffer() rescues ONLY newly appended text.
    sent.length = 0;
    ta.value = "世界";
    const nullDataEv = new Event("input", { bubbles: true });
    Object.assign(nullDataEv, { inputType: "insertText", data: null, isComposing: false });
    ta.dispatchEvent(nullDataEv);
    await sleep(22);
    assert.deepEqual(sent, ["世界"]);

    bridge.dispose();
  });

  test("shouldResetTerminalImeOnKeyDown covers all non-IME erase/navigation keys and ignores IME & printable keys", () => {
    const expectedKeys = [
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
    ];
    assert.equal(TERMINAL_IME_RESET_KEYS.size, expectedKeys.length);

    for (const key of expectedKeys) {
      assert.equal(shouldResetTerminalImeOnKeyDown({ key, keyCode: 8, isComposing: false }), true, `non-IME ${key}`);
      assert.equal(shouldResetTerminalImeOnKeyDown({ key, keyCode: 229, isComposing: false }), false, `229 ${key}`);
      assert.equal(shouldResetTerminalImeOnKeyDown({ key, keyCode: 8, isComposing: true }), false, `composing ${key}`);
    }

    for (const key of ["Process", "Dead", "a", "Z", "0", " ", "。", "你", "Shift", "Control", "Alt", "Meta"]) {
      assert.equal(shouldResetTerminalImeOnKeyDown({ key, keyCode: 65, isComposing: false }), false, `ignore ${key}`);
    }
  });

  test("preserves macOS WKWebView XPC rescue, voice/CJK composition overlay sync, and TerminalSurface wiring", async () => {
    // 1) Patched updateCompositionElements still invokes syncCompositionOverlay and does not break compositionend.
    const screen = new EventTarget() as EventTarget & {
      getBoundingClientRect?: () => { width: number; height: number };
    };
    screen.getBoundingClientRect = () => ({ width: 800, height: 600 });
    const compView = {
      textContent: "测试",
      offsetWidth: 40,
      offsetHeight: 20,
      classList: { add() {}, remove() {} },
      style: { left: "16px", top: "40px", lineHeight: "20px" } as Record<string, string>,
    };
    const helpers = new EventTarget() as EventTarget & {
      parentElement?: EventTarget | null;
      querySelector?: (sel: string) => unknown;
      getBoundingClientRect?: () => { width: number; height: number };
    };
    helpers.parentElement = screen;
    helpers.getBoundingClientRect = () => ({ width: 0, height: 0 });
    helpers.querySelector = (sel: string) => (sel === ".composition-view" ? compView : null);

    const ta = new MockTextarea() as MockTextarea & { closest?: (sel: string) => unknown };
    ta.parentElement = helpers;
    ta.closest = (sel: string) => (sel === ".xterm-screen" ? screen : null);

    const sent: string[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d));
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    // Active composition -> updateCompositionElements triggers overlay clamp -> compositionend emits once (no dup).
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    ta.value = "你好";
    helper.compositionupdate();
    assert.equal(helper.updateCalls, 1);
    assert.equal(compView.style.maxWidth, "780px");
    helper.compositionend();
    ta.dispatchEvent(Object.assign(new Event("compositionend"), { data: "你好" }));
    await sleep(25);
    assert.deepEqual(sent, ["你好"]);

    // WKWebView XPC dropped punctuation commit still rescues cleanly.
    sent.length = 0;
    ta.value += "。";
    ta.dispatchEvent(Object.assign(new Event("beforeinput", { bubbles: true }), { inputType: "insertText", data: "。", isComposing: false }));
    ta.dispatchEvent(Object.assign(new Event("input", { bubbles: true }), { inputType: "insertText", data: "。", isComposing: false }));
    await sleep(22);
    assert.deepEqual(sent, ["。"]);
    bridge.dispose();

    // 2) Verify TerminalSurface.tsx wires patchXtermCompositionHelper and non-IME keydown resetBuffer() cleanly.
    const surfaceSrc = readFileSync(resolve(ROOT, "src/components/TerminalSurface.tsx"), "utf8");
    assert.match(
      surfaceSrc,
      /patchXtermCompositionHelper\(\s*compHelper\s*,\s*imeBridge\s*\)/,
      "TerminalSurface.tsx must patch compHelper via patchXtermCompositionHelper(compHelper, imeBridge)",
    );
    const keyHandlerIdx = surfaceSrc.indexOf("term.attachCustomKeyEventHandler(");
    assert.ok(keyHandlerIdx >= 0, "TerminalSurface.tsx must register attachCustomKeyEventHandler");
    const keyHandlerSlice = surfaceSrc.slice(keyHandlerIdx, keyHandlerIdx + 2400);
    const imeGuardIdx = keyHandlerSlice.indexOf("if (isImeKeyEvent(e) || imeBridge.isComposing()) return true;");
    const resetIdx = keyHandlerSlice.indexOf("shouldResetTerminalImeOnKeyDown(e)");
    assert.ok(imeGuardIdx >= 0, "keydown handler must guard IME events and active composition first");
    assert.ok(resetIdx > imeGuardIdx, "resetBuffer() must only run after IME/composing guard");
    assert.match(keyHandlerSlice, /imeBridge\.resetBuffer\(\)/, "keydown handler must invoke imeBridge.resetBuffer()");
    assert.match(
      keyHandlerSlice,
      /compHelper\?\._isSendingComposition/,
      "keydown handler must defer resetBuffer() if xterm is mid-_finalizeComposition on the same tick",
    );

    // 3) Guard against upstream @xterm/xterm internal API drift when node_modules is installed.
    const xtermPath = resolve(ROOT, "node_modules/@xterm/xterm/lib/xterm.js");
    if (existsSync(xtermPath)) {
      const xtermSrc = readFileSync(xtermPath, "utf8");
      for (const token of [
        "CompositionHelper",
        "_handleAnyTextareaChanges",
        "_isComposing",
        "_isSendingComposition",
        "_dataAlreadySent",
        "_coreService",
        "triggerDataEvent",
        "updateCompositionElements",
      ]) {
        assert.ok(xtermSrc.includes(token), `@xterm/xterm internal token missing: ${token}`);
      }
    }
  });

  test("adversarial 200-step WebKitGTK/fcitx5 chaos storm: interleaved typing, backspace resets, mid-timer races, CJK/emoji, and same-tick compositionend", async () => {
    const rng = mulberry32(20261206);
    const ta = new MockTextarea();
    const emitted: string[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => emitted.push(d), {
      idleCompactAfterMs: 120,
    });
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    const tokens = ["a", "b", "x", "你", "好", "测", "试", "😀", "😁", "🚀"];
    const pick = () => tokens[Math.floor(rng() * tokens.length)]!;

    // Verify same-tick Enter right after compositionend preserves order when resetBuffer is deferred during _isSendingComposition.
    ta.value = "old";
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    ta.value = "old中文";
    helper._compositionPosition.end = ta.value.length;
    helper.compositionend();
    ta.dispatchEvent(Object.assign(new Event("compositionend"), { data: "中文" }));
    assert.equal(helper._isSendingComposition, true);
    // Simulate TerminalSurface's deferred reset check when _isSendingComposition is true:
    setTimeout(() => {
      if (!helper._isSendingComposition && !bridge.isComposing()) bridge.resetBuffer();
    }, 0);
    helper.keydown({ keyCode: 13 }); // Enter triggers _finalizeComposition(false) synchronously!
    bridge.handleXtermData("\r");
    await sleep(24);
    assert.deepEqual(emitted, ["中文", "\r"], "same-tick Enter after compositionend must preserve exact commit order");
    assert.equal(ta.value, "", "deferred resetBuffer must clear textarea once _isSendingComposition clears");

    // 200-step seeded chaos storm mixing fcitx5 keyCode=229 edits, stale prefix mismatches, non-IME resets, and active compositions.
    emitted.length = 0;
    const SENTINEL_PREFIX = "HIST_NEVER_REPLAY_";
    for (let step = 0; step < 200; step += 1) {
      const op = Math.floor(rng() * 6);
      const beforeCount = emitted.length;
      if (op === 0) {
        // Stale prefix + same-length replacement via fcitx5 keyCode=229: MUST emit only the single new token.
        const fresh = pick();
        const prevTail = fresh === "x" ? "z" : "x";
        ta.value = `${SENTINEL_PREFIX}${prevTail}`;
        helper.keydown({ keyCode: 229 });
        ta.value = `${SENTINEL_PREFIX}${fresh}`;
        await sleep(2);
        const added = emitted.slice(beforeCount).join("");
        assert.equal(added, fresh, `step ${step}: same-length fcitx5 edit replayed stale prefix: ${JSON.stringify(added)}`);
      } else if (op === 1) {
        // Stale prefix + prefix-mismatch growth via fcitx5 keyCode=229: MUST emit only the two new tokens.
        const fresh = pick() + pick();
        ta.value = `${SENTINEL_PREFIX}OLD`;
        helper.keydown({ keyCode: 229 });
        ta.value = `${SENTINEL_PREFIX}${fresh}`;
        await sleep(2);
        const added = emitted.slice(beforeCount).join("");
        assert.equal(added, fresh, `step ${step}: prefix-mismatch growth replayed stale prefix: ${JSON.stringify(added)}`);
      } else if (op === 2) {
        // Mid-timer resetBuffer() race: keydown(229) followed synchronously by non-IME Backspace resetBuffer().
        ta.value = `${SENTINEL_PREFIX}abc`;
        helper.keydown({ keyCode: 229 });
        bridge.resetBuffer();
        await sleep(2);
        assert.deepEqual(emitted.slice(beforeCount), [], `step ${step}: stale pre-reset timer emitted spurious data`);
        assert.equal(ta.value, "");
      } else if (op === 3) {
        // keyCode=229 pure deletion -> single DEL, never replaying prefix.
        ta.value = `${SENTINEL_PREFIX}ab`;
        helper.keydown({ keyCode: 229 });
        ta.value = `${SENTINEL_PREFIX}a`;
        await sleep(2);
        assert.deepEqual(emitted.slice(beforeCount), ["\x7f"]);
      } else if (op === 4) {
        // Active composition with adversarial resetBuffer() attempt mid-composition.
        const phrase = `${pick()}${pick()}`;
        ta.value = "pre";
        ta.dispatchEvent(new Event("compositionstart"));
        helper.compositionstart();
        const seqBefore = bridge.getResetSeq();
        bridge.resetBuffer(); // MUST be ignored during composition
        assert.equal(bridge.getResetSeq(), seqBefore);
        assert.equal(ta.value, "pre");
        ta.value = `pre${phrase}`;
        helper._compositionPosition.end = ta.value.length;
        helper.compositionend();
        ta.dispatchEvent(Object.assign(new Event("compositionend"), { data: phrase }));
        await sleep(20);
        assert.deepEqual(emitted.slice(beforeCount), [phrase]);
      } else {
        // Same-tick burst of 3 keyCode=229 appends after resetBuffer().
        bridge.resetBuffer();
        const t1 = pick();
        const t2 = pick();
        const t3 = pick();
        helper.keydown({ keyCode: 229 });
        ta.value = t1;
        helper.keydown({ keyCode: 229 });
        ta.value = t1 + t2;
        helper.keydown({ keyCode: 229 });
        ta.value = t1 + t2 + t3;
        await sleep(2);
        assert.equal(emitted.slice(beforeCount).join(""), t1 + t2 + t3);
      }

      for (let i = beforeCount; i < emitted.length; i += 1) {
        const chunk = emitted[i]!;
        assert.equal(chunk.includes(SENTINEL_PREFIX), false, `step ${step}: leaked sentinel prefix in ${JSON.stringify(chunk)}`);
        assert.equal(hasLoneSurrogate(chunk), false, `step ${step}: lone surrogate in ${JSON.stringify(chunk)}`);
      }
    }

    bridge.dispose();
  });
});
