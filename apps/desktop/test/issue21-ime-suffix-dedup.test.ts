import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  attachTerminalImeBridge,
  patchXtermCompositionHelper,
  type TerminalImeTelemetryEvent,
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
 * Faithful replica of `@xterm/xterm@6.0.0` `CompositionHelper` for testing
 * WebKitGTK + fcitx5 `keyCode === 229`, `compositionstart`, and `_finalizeComposition` races.
 */
class FakeXtermCompositionHelper implements XtermCompositionHelperLike {
  _textarea: MockTextarea;
  _isComposing = false;
  _isSendingComposition = false;
  _compositionPosition = { start: 0, end: 0 };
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

function dispatchInput(
  ta: MockTextarea,
  data: string | null,
  inputType: string = "insertText",
  isComposing = false,
): void {
  const before = new Event("beforeinput", { bubbles: true });
  Object.assign(before, { inputType, data, isComposing });
  ta.dispatchEvent(before);

  const inp = new Event("input", { bubbles: true });
  Object.assign(inp, { inputType, data, isComposing });
  ta.dispatchEvent(inp);
}

function dispatchCompositionEnd(ta: MockTextarea, data: string): void {
  const ev = new Event("compositionend", { bubbles: true });
  Object.assign(ev, { data });
  ta.dispatchEvent(ev);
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

describe("Issue #21 Bug 1: Linux WebKitGTK + fcitx5 IME suffix dedup & channel starvation", () => {
  test("overlapping keyCode=229 rapid bursts emit exact text ONCE (flow != flowlow, 调研 != 调研研)", async () => {
    const host = new EventTarget();
    const ta = new MockTextarea();
    ta.parentElement = host;
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    assert.equal(patchXtermCompositionHelper(helper, bridge), true);

    // 1) Same-tick rapid burst "flow" -> single coalesced emit ["flow"], ZERO rescue_xpc, NEVER "flowlow"/"flowflow".
    for (const ch of ["f", "l", "o", "w"]) {
      helper.keydown({ keyCode: 229 });
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    await sleep(25);
    assert.deepEqual(sent, ["flow"], `expected single coalesced ["flow"], got ${JSON.stringify(sent)}`);
    assert.equal(helper.triggerCalls.length, 1, "overlapping keyCode=229 burst must coalesce into ONE flush");
    assert.deepEqual(telemetry, [], `unexpected rescue telemetry: ${JSON.stringify(telemetry)}`);

    // 2) Exact two-burst "f" + coalesced "low" -> joined "flow", NEVER "flowlow"!
    sent.length = 0;
    helper.triggerCalls.length = 0;
    telemetry.length = 0;
    bridge.resetBuffer();

    helper.keydown({ keyCode: 229 });
    ta.value += "f";
    dispatchInput(ta, "f", "insertText", false);
    await sleep(2); // "f" flushes via 0ms timer

    for (const ch of ["l", "o", "w"]) {
      helper.keydown({ keyCode: 229 });
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    await sleep(25);
    assert.deepEqual(sent, ["f", "low"], `two-burst typing must emit ["f","low"], got ${JSON.stringify(sent)}`);
    assert.equal(sent.join(""), "flow", "must never duplicate suffix into 'flowlow'");
    assert.deepEqual(telemetry, [], `unexpected rescue telemetry: ${JSON.stringify(telemetry)}`);

    // 3) Same-tick rapid CJK burst "调研" -> exact ["调研"], NEVER "调研研"!
    sent.length = 0;
    helper.triggerCalls.length = 0;
    telemetry.length = 0;
    bridge.resetBuffer();

    for (const ch of ["调", "研"]) {
      helper.keydown({ keyCode: 229 });
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    await sleep(25);
    assert.deepEqual(sent, ["调研"], `expected single coalesced ["调研"], got ${JSON.stringify(sent)}`);
    assert.equal(helper.triggerCalls.length, 1);
    assert.deepEqual(telemetry, []);

    // 4) Repeated-character two-burst ("p" flushes, then "n","p","m" coalesces -> MUST preserve FIFO and emit "pnpm", NEVER "pnpmpm"!)
    sent.length = 0;
    helper.triggerCalls.length = 0;
    telemetry.length = 0;
    bridge.resetBuffer();

    helper.keydown({ keyCode: 229 });
    ta.value += "p";
    dispatchInput(ta, "p", "insertText", false);
    await sleep(2);
    for (const ch of ["n", "p", "m"]) {
      helper.keydown({ keyCode: 229 });
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    await sleep(25);
    assert.deepEqual(sent, ["p", "npm"], `repeated-char two-burst must preserve FIFO order, got ${JSON.stringify(sent)}`);
    assert.equal(sent.join(""), "pnpm");
    assert.deepEqual(telemetry, []);

    // 5) Repeated characters ("哈哈哈哈") + genuine dropped 5th "哈" -> exact 5 chars total.
    sent.length = 0;
    telemetry.length = 0;
    bridge.resetBuffer();

    for (const ch of ["哈", "哈", "哈", "哈"]) {
      helper.keydown({ keyCode: 229 });
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    await sleep(25);
    assert.equal(sent.join(""), "哈哈哈哈");
    assert.deepEqual(telemetry, []);

    // Now a 5th "哈" genuinely dropped by xterm MUST still be rescued once.
    ta.value += "哈";
    dispatchInput(ta, "哈", "insertText", false);
    await sleep(25);
    assert.equal(sent.join(""), "哈哈哈哈哈");
    assert.deepEqual(telemetry, ["rescue_xpc"]);

    // 6) dispose() cancels any pending coalesced keyCode=229 flush cleanly.
    sent.length = 0;
    bridge.resetBuffer();
    helper.keydown({ keyCode: 229 });
    ta.value += "z";
    bridge.dispose();
    await sleep(15);
    assert.deepEqual(sent, [], "dispose() must cancel pending coalesced flush");
  });

  test("_finalizeComposition() + _handleAnyTextareaChanges() race with _isSendingComposition=true never duplicates suffixes", async () => {
    const host = new EventTarget();
    const ta = new MockTextarea();
    ta.parentElement = host;
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    // Case A: keydown(229) schedules _handleAnyTextareaChanges right before compositionstart + compositionend("调研")
    ta.value = "调";
    bridge.handleXtermData("调");
    sent.length = 0;

    helper.keydown({ keyCode: 229 }); // schedules pending 0ms flush with baseline "调"
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    ta.value = "调研";
    helper._compositionPosition.end = ta.value.length;
    helper.compositionend(); // sets _isSendingComposition = true, schedules _finalizeComposition(true)
    dispatchCompositionEnd(ta, "研");
    dispatchInput(ta, "研", "insertText", false);
    await sleep(25);
    assert.deepEqual(sent, ["研"], `expected ["研"] once, got ${JSON.stringify(sent)}`);
    assert.deepEqual(telemetry, []);

    // Case B: _handleAnyTextareaChanges() invoked directly while _isSendingComposition === true MUST skip!
    sent.length = 0;
    telemetry.length = 0;
    bridge.resetBuffer();
    ta.value = "";
    ta.dispatchEvent(new Event("compositionstart"));
    helper.compositionstart();
    ta.value = "调研";
    helper._compositionPosition.end = ta.value.length;
    helper.compositionend();
    dispatchCompositionEnd(ta, "调研");
    assert.equal(helper._isSendingComposition, true);
    // Directly invoke _handleAnyTextareaChanges while _isSendingComposition is true:
    helper._handleAnyTextareaChanges();
    await sleep(25);
    assert.deepEqual(sent, ["调研"], `_handleAnyTextareaChanges during _isSendingComposition duplicated: ${JSON.stringify(sent)}`);
    assert.deepEqual(telemetry, []);

    // Case C: Pending _handleAnyTextareaChanges() before synchronous _finalizeComposition(false) MUST NOT double-emit!
    sent.length = 0;
    telemetry.length = 0;
    bridge.resetBuffer();
    ta.value = "调";
    bridge.handleXtermData("调");
    sent.length = 0;

    helper._handleAnyTextareaChanges(); // pending flush with baseline "调"
    helper._compositionPosition = { start: 1, end: 2 };
    ta.value = "调研";
    helper._finalizeComposition(false); // synchronous emit "研"
    await sleep(10);
    assert.deepEqual(sent, ["研"], `synchronous _finalizeComposition(false) raced with _handleAnyTextareaChanges: ${JSON.stringify(sent)}`);

    // Follow-up keydown(229) with unchanged textarea after _finalizeComposition(false) must emit nothing.
    sent.length = 0;
    helper.keydown({ keyCode: 229 });
    await sleep(10);
    assert.deepEqual(sent, []);

    // Case D: Pending _handleAnyTextareaChanges() + synchronous handleXtermData (xterm._inputEvent) updates shared syncedValue!
    sent.length = 0;
    bridge.resetBuffer();
    helper.keydown({ keyCode: 229 }); // schedules pending 0ms flush with baseline ""
    ta.value = "调";
    bridge.handleXtermData("调"); // synchronous xterm._inputEvent emit -> advances syncedValue to "调"
    ta.value = "调研"; // second char arrives before 0ms flush
    await sleep(10);
    assert.deepEqual(sent, ["调", "研"], `shared syncedValue must prevent re-emitting "调": ${JSON.stringify(sent)}`);

    // Case E: Pending _handleAnyTextareaChanges() cancelled cleanly when paste occurs in the same tick.
    sent.length = 0;
    bridge.resetBuffer();
    helper.keydown({ keyCode: 229 });
    const pasteEv = new Event("paste", { bubbles: true, cancelable: true });
    Object.assign(pasteEv, { clipboardData: { getData: () => "pasted" } });
    ta.dispatchEvent(pasteEv);
    ta.value = "pasted";
    bridge.handleXtermData("pasted");
    await sleep(15);
    assert.deepEqual(sent, ["pasted"]);

    bridge.dispose();
  });

  test("PendingXtermCommit dual-channel tracking eliminates +12ms/+14ms channel starvation and broadens lastCompEnd suppression (<35ms)", async () => {
    const host = new EventTarget();
    const ta = new MockTextarea();
    ta.parentElement = host;
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });

    // Case 1: WebKitGTK compositionend("调研") + input(inputType="insertText", data="调研") + single xterm emit "调研"
    ta.value = "调研";
    ta.dispatchEvent(new Event("compositionstart"));
    dispatchCompositionEnd(ta, "调研");
    dispatchInput(ta, "调研", "insertText", false);
    setTimeout(() => bridge.handleXtermData("调研"), 0);
    await sleep(25);
    assert.deepEqual(sent, ["调研"], `channel starvation / insertText after compositionend duplicated: ${JSON.stringify(sent)}`);
    assert.deepEqual(telemetry, [], `expected ZERO rescue telemetry, got ${JSON.stringify(telemetry)}`);

    // Case 2: Empty inputType ("") arriving 28ms after compositionend (inside broadened <35ms window, outside old 25ms window)
    sent.length = 0;
    telemetry.length = 0;
    ta.value = "测试";
    ta.dispatchEvent(new Event("compositionstart"));
    dispatchCompositionEnd(ta, "测试");
    setTimeout(() => bridge.handleXtermData("测试"), 0);
    await sleep(28);
    dispatchInput(ta, "测试", "", false);
    await sleep(22);
    assert.deepEqual(sent, ["测试"]);
    assert.deepEqual(telemetry, []);

    // Case 3: Pure channel starvation test WITHOUT lastCompEnd text-equality suppression!
    // compositionend("调研") + split DOM input("调") and input("研") (neither equals lastCompEnd.data "调研"!)
    // + single xterm emit "调研".
    // +12ms onBubbleInput consumes inputRemaining ("调" then "研"), MUST NOT starve +14ms onCompositionEnd ("调研")!
    sent.length = 0;
    telemetry.length = 0;
    ta.value = "调研";
    ta.dispatchEvent(new Event("compositionstart"));
    dispatchCompositionEnd(ta, "调研");
    dispatchInput(ta, "调", "insertText", false);
    dispatchInput(ta, "研", "insertText", false);
    setTimeout(() => bridge.handleXtermData("调研"), 0);
    await sleep(25);
    assert.deepEqual(sent, ["调研"], `onBubbleInput (+12ms) starved onCompositionEnd (+14ms): ${JSON.stringify(sent)}`);
    assert.deepEqual(telemetry, [], `expected ZERO rescue_comp/rescue_xpc, got ${JSON.stringify(telemetry)}`);

    // Case 4: Even when xterm genuinely drops the commit AND a non-matching-window input event accompanies compositionend,
    // rescue fires ONCE (never double-rescuing both rescue_xpc and rescue_comp).
    sent.length = 0;
    telemetry.length = 0;
    ta.value = "落单";
    ta.dispatchEvent(new Event("compositionstart"));
    dispatchCompositionEnd(ta, "落单");
    dispatchInput(ta, "落", "insertText", false);
    dispatchInput(ta, "单", "insertText", false);
    // xterm emits NOTHING!
    await sleep(25);
    assert.equal(sent.join(""), "落单", `dropped commit must rescue exact text once, got ${JSON.stringify(sent)}`);

    // Case 5: Synchronous xterm._inputEvent emit of "a" followed 2ms later by genuinely dropped XPC "a" -> exact ["a", "a"].
    sent.length = 0;
    telemetry.length = 0;
    bridge.resetBuffer();
    ta.value = "a";
    ta.addEventListener("input", () => bridge.handleXtermData("a"), { capture: true, once: true });
    dispatchInput(ta, "a", "insertText", false);
    await sleep(2);
    ta.value = "aa";
    dispatchInput(ta, "a", "insertText", false); // genuinely dropped by xterm
    await sleep(22);
    assert.deepEqual(sent, ["a", "a"], `immediate input check must consume its commit so next dropped char rescues cleanly: ${JSON.stringify(sent)}`);

    bridge.dispose();
  });

  test("coalesced commits (xterm:'flow' vs DOM 'f','l','o','w') and split commits (xterm:'调','研' vs compositionend:'调研')", async () => {
    const host = new EventTarget();
    const ta = new MockTextarea();
    ta.parentElement = host;
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });

    // 1) Coalesced ASCII commit: DOM fires "f","l","o","w", xterm emits single "flow"
    for (const ch of ["f", "l", "o", "w"]) {
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    setTimeout(() => bridge.handleXtermData("flow"), 0);
    await sleep(25);
    assert.deepEqual(sent, ["flow"]);
    assert.deepEqual(telemetry, []);

    // 2) Coalesced CJK + surrogate-pair emoji commit: DOM fires "调","研","🚀", xterm emits "调研🚀"
    sent.length = 0;
    telemetry.length = 0;
    for (const ch of ["调", "研", "🚀"]) {
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    setTimeout(() => bridge.handleXtermData("调研🚀"), 0);
    await sleep(25);
    assert.deepEqual(sent, ["调研🚀"]);
    assert.deepEqual(telemetry, []);

    // 3) Split commit on compositionend: xterm emits "调" and "研", compositionend checks "调研"
    sent.length = 0;
    telemetry.length = 0;
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value += "调研";
    dispatchCompositionEnd(ta, "调研");
    setTimeout(() => {
      bridge.handleXtermData("调");
      bridge.handleXtermData("研");
    }, 0);
    await sleep(25);
    assert.deepEqual(sent, ["调", "研"]);
    assert.equal(sent.join(""), "调研");
    assert.deepEqual(telemetry, [], `split commit triggered false rescue_comp: ${JSON.stringify(telemetry)}`);

    // 4) 4-way split commit on both compositionend and bubble input
    sent.length = 0;
    telemetry.length = 0;
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value += "你好世界";
    dispatchCompositionEnd(ta, "你好世界");
    setTimeout(() => {
      for (const ch of ["你", "好", "世", "界"]) bridge.handleXtermData(ch);
    }, 0);
    await sleep(25);
    assert.equal(sent.join(""), "你好世界");
    assert.deepEqual(telemetry, []);

    // 5) Split commit on bubble input (xterm emits "调", "研" while DOM input delivers "调研")
    sent.length = 0;
    telemetry.length = 0;
    await sleep(40); // outside lastCompEnd window
    ta.value += "调研";
    dispatchInput(ta, "调研", "insertText", false);
    setTimeout(() => {
      bridge.handleXtermData("调");
      bridge.handleXtermData("研");
    }, 0);
    await sleep(25);
    assert.equal(sent.join(""), "调研");
    assert.deepEqual(telemetry, []);

    // 6) Hybrid split + coalesced (xterm emits "调", "研啊" while compositionend checks "调研" and input checks "啊")
    sent.length = 0;
    telemetry.length = 0;
    ta.dispatchEvent(new Event("compositionstart"));
    ta.value += "调研";
    dispatchCompositionEnd(ta, "调研");
    ta.value += "啊";
    dispatchInput(ta, "啊", "insertText", false);
    setTimeout(() => {
      bridge.handleXtermData("调");
      bridge.handleXtermData("研啊");
    }, 0);
    await sleep(25);
    assert.equal(sent.join(""), "调研啊");
    assert.deepEqual(telemetry, []);

    // 7) FIFO prefix consumption with repeated characters (xterm emits "ab", "a" vs DOM "a", "b", "a")
    sent.length = 0;
    telemetry.length = 0;
    for (const ch of ["a", "b", "a"]) {
      ta.value += ch;
      dispatchInput(ta, ch, "insertText", false);
    }
    setTimeout(() => {
      bridge.handleXtermData("ab");
      bridge.handleXtermData("a");
    }, 0);
    await sleep(25);
    assert.deepEqual(sent, ["ab", "a"]);
    assert.equal(sent.join(""), "aba");
    assert.deepEqual(telemetry, [], `FIFO prefix mismatch triggered false rescue: ${JSON.stringify(telemetry)}`);

    bridge.dispose();
  });

  test("300-iteration randomized rapid WebKitGTK/fcitx5 CJK+ASCII burst & composition fuzzing proves exact 1:1 output equality", async () => {
    const rng = mulberry32(2026120621);
    const asciiWords = ["flow", "test", "hello", "abc", "oo", "letter", "git", "pnpm", "aaab", "xyz"];
    const cjkPhrases = ["调研", "测试", "你好世界", "哈哈哈哈", "终端输入", "代码审查", "开发😀", "火箭🚀"];
    const inputTypes = ["insertText", "", "insertFromComposition", "insertCompositionText"];
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rng() * arr.length)]!;

    const host = new EventTarget();
    const ta = new MockTextarea();
    ta.parentElement = host;
    const sent: string[] = [];
    const telemetry: TerminalImeTelemetryEvent[] = [];
    const bridge = attachTerminalImeBridge(ta as unknown as HTMLTextAreaElement, (d) => sent.push(d), {
      onTelemetry: (ev) => telemetry.push(ev),
    });
    const helper = new FakeXtermCompositionHelper(ta, (d) => bridge.handleXtermData(d));
    patchXtermCompositionHelper(helper, bridge);

    for (let iter = 0; iter < 300; iter += 1) {
      sent.length = 0;
      telemetry.length = 0;
      if (iter % 7 === 0) bridge.resetBuffer();

      const mode = iter % 6;
      let expected = "";
      let expectNoRescue = true;

      if (mode === 0) {
        // Rapid same-tick keyCode=229 ASCII/CJK burst + per-char DOM input events
        const word = rng() < 0.5 ? pick(asciiWords) : pick(cjkPhrases);
        expected = word;
        for (const ch of Array.from(word)) {
          helper.keydown({ keyCode: 229 });
          ta.value += ch;
          dispatchInput(ta, ch, "insertText", false);
        }
      } else if (mode === 1) {
        // Two-stage burst: first char flushes, remaining chars coalesce in second burst
        const word = rng() < 0.5 ? pick(asciiWords) : pick(cjkPhrases);
        const cps = Array.from(word);
        expected = word;
        helper.keydown({ keyCode: 229 });
        ta.value += cps[0]!;
        dispatchInput(ta, cps[0]!, "insertText", false);
        await sleep(1);
        for (let k = 1; k < cps.length; k += 1) {
          helper.keydown({ keyCode: 229 });
          ta.value += cps[k]!;
          dispatchInput(ta, cps[k]!, "insertText", false);
        }
      } else if (mode === 2) {
        // keydown(229) immediately followed by compositionstart -> compositionend + WebKitGTK paired input event
        const phrase = pick(cjkPhrases);
        expected = phrase;
        helper.keydown({ keyCode: 229 });
        ta.dispatchEvent(new Event("compositionstart"));
        helper.compositionstart();
        ta.value += phrase;
        helper._compositionPosition.end = ta.value.length;
        helper.compositionend();
        dispatchCompositionEnd(ta, phrase);
        if (rng() < 0.7) {
          dispatchInput(ta, phrase, pick(inputTypes), false);
        } else {
          // Split DOM inputs for the composed phrase (stresses dual-channel non-starvation!)
          for (const ch of Array.from(phrase)) {
            dispatchInput(ta, ch, "insertText", false);
          }
        }
      } else if (mode === 3) {
        // Split xterm commits vs single compositionend
        const phrase = pick(cjkPhrases);
        expected = phrase;
        ta.dispatchEvent(new Event("compositionstart"));
        ta.value += phrase;
        dispatchCompositionEnd(ta, phrase);
        const cps = Array.from(phrase);
        setTimeout(() => {
          for (const ch of cps) bridge.handleXtermData(ch);
        }, 0);
      } else if (mode === 4) {
        // Synchronous xterm._inputEvent for first char + keyCode=229 flush for remaining chars
        const word = rng() < 0.5 ? pick(asciiWords) : pick(cjkPhrases);
        const cps = Array.from(word);
        expected = word;
        helper.keydown({ keyCode: 229 });
        ta.value += cps[0]!;
        ta.addEventListener("input", () => bridge.handleXtermData(cps[0]!), { capture: true, once: true });
        dispatchInput(ta, cps[0]!, "insertText", false);
        for (let k = 1; k < cps.length; k += 1) {
          helper.keydown({ keyCode: 229 });
          ta.value += cps[k]!;
          dispatchInput(ta, cps[k]!, "insertText", false);
        }
      } else {
        // Race: _finalizeComposition(true) + stray _handleAnyTextareaChanges() while _isSendingComposition=true
        const phrase = pick(cjkPhrases);
        expected = phrase;
        ta.dispatchEvent(new Event("compositionstart"));
        helper.compositionstart();
        ta.value += phrase;
        helper._compositionPosition.end = ta.value.length;
        helper.compositionend();
        dispatchCompositionEnd(ta, phrase);
        helper._handleAnyTextareaChanges();
        if (rng() < 0.5) dispatchInput(ta, phrase, "insertText", false);
      }

      // Wait past both INPUT_SETTLE_MS (12ms) and COMP_SETTLE_MS (14ms)
      await sleep(18);
      const actual = sent.join("");
      assert.equal(
        actual,
        expected,
        `iter #${iter} (mode=${mode}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)} (chunks=${JSON.stringify(sent)}, telemetry=${JSON.stringify(telemetry)})`,
      );
      assert.equal(hasLoneSurrogate(actual), false, `iter #${iter}: lone surrogate in ${JSON.stringify(actual)}`);
      if (expectNoRescue) {
        assert.deepEqual(
          telemetry,
          [],
          `iter #${iter} (mode=${mode}): unexpected rescue telemetry ${JSON.stringify(telemetry)} for ${JSON.stringify(expected)}`,
        );
      }
    }

    bridge.dispose();
  });

  test("guards upstream @xterm/xterm internal tokens required by compositionstart/_finalizeComposition patching", () => {
    const xtermPath = resolve(ROOT, "node_modules/@xterm/xterm/lib/xterm.js");
    if (existsSync(xtermPath)) {
      const xtermSrc = readFileSync(xtermPath, "utf8");
      for (const token of [
        "compositionstart",
        "_finalizeComposition",
        "_handleAnyTextareaChanges",
        "_isComposing",
        "_isSendingComposition",
      ]) {
        assert.ok(xtermSrc.includes(token), `@xterm/xterm internal token missing: ${token}`);
      }
    }
  });
});
