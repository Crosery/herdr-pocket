/**
 * Executable regression & adversarial attack ledger for ChatUI 60-120fps SSE streaming (`B-SSE-01`..`B-SSE-08`).
 *
 * Run:
 *   node --import ./apps/desktop/test/_loader.mjs --test tests/bugs/chatui-sse-stream-120fps-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ConvEvent } from "@herdr-pocket/protocol";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const PROTO_URL = pathToFileURL(resolve(ROOT, "packages/protocol/src/index.ts")).href;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@herdr-pocket/protocol") {
      return { url: PROTO_URL, shortCircuit: true };
    }
    if ((specifier.startsWith("./") || specifier.startsWith("../")) && context.parentURL?.startsWith("file:")) {
      const parentDir = dirname(fileURLToPath(context.parentURL));
      for (const suffix of ["", ".ts", ".tsx", "/index.ts", "/index.tsx"]) {
        const cand = resolve(parentDir, specifier + suffix);
        if (existsSync(cand) && !cand.endsWith("/")) {
          try {
            return nextResolve(pathToFileURL(cand).href, context);
          } catch {
            // continue
          }
        }
      }
    }
    return nextResolve(specifier, context);
  },
});

const {
  clampSurrogateSafeIndex: desktopClamp,
  createSmoothStreamState: desktopCreate,
  isStreamingPrefixCompatible: desktopPrefixOk,
  splitStableMarkdownPrefix: desktopSplitMd,
  stepSmoothStream: desktopStep,
  syncCollapsibleDefaultOpen: desktopSyncToggle,
  toggleCollapsibleOpen: desktopToggle,
} = await import("../../apps/desktop/src/lib/smoothStream.ts");
const {
  foldConvEvents,
  foldConvEventsIncremental,
  splitInlineThinking,
} = await import("../../apps/desktop/src/lib/chatFold.ts");
const {
  clampSurrogateSafeIndex: mobileClamp,
  createSmoothStreamState: mobileCreate,
  isStreamingPrefixCompatible: mobilePrefixOk,
  splitStableMarkdownPrefix: mobileSplitMd,
  stepSmoothStream: mobileStep,
  syncCollapsibleDefaultOpen: mobileSyncToggle,
  toggleCollapsibleOpen: mobileToggle,
} = await import("../../apps/mobile/src/lib/smoothStream.ts");
const {
  foldEvents: mobileFoldEvents,
  markMobileTailStreaming,
  splitMobileInlineThinking,
} = await import("../../apps/mobile/src/lib/chatFold.ts");

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("ChatUI 60-120fps SSE Streaming Bug Ledger (B-SSE-01..B-SSE-08)", () => {
  test("B-SSE-01: 120Hz fractional carry prevents sub-1-char stall across Desktop & Mobile engines", () => {
    const engines = [
      { name: "desktop", create: desktopCreate, step: desktopStep },
      { name: "mobile", create: mobileCreate, step: mobileStep },
    ];
    for (const eng of engines) {
      let state = eng.create(0);
      const text = "Slow steady 120Hz token reveal test.";
      let now = 0;
      for (let f = 0; f < 240; f += 1) {
        now += 8.333;
        // Intentionally low speed (< 120 chars/s) so every single 120Hz frame is < 1 char
        const res = eng.step(state, text, now, { minCharsPerSec: 45, targetLagMs: 2000 });
        state = res.state;
        if (!res.active) break;
      }
      assert.equal(state.displayedLen, text.length, `${eng.name}: stalled at ${state.displayedLen}/${text.length}`);
    }
  });

  test("B-SSE-02: UTF-16 surrogate pairs, astral CJK, variation selectors, and CRLF never split", () => {
    const adversarial = "🚀🔥🎉𠀀𪛖𫝀⚡️☀️\r\n👨‍👩‍👧‍👦🇺🇸end";
    for (const clamp of [desktopClamp, mobileClamp]) {
      for (let idx = 0; idx <= adversarial.length; idx += 1) {
        const safe = clamp(adversarial, idx);
        assert.equal(hasLoneSurrogate(adversarial.slice(0, safe)), false, `lone surrogate at ${idx} -> ${safe}`);
      }
    }
  });

  test("B-SSE-03: User expand/collapse state survives 50 streaming ticks and partial -> final", () => {
    for (const pair of [
      { sync: desktopSyncToggle, toggle: desktopToggle },
      { sync: mobileSyncToggle, toggle: mobileToggle },
    ]) {
      let st = { open: false, userToggled: false };
      st = pair.toggle(st); // User expands live 思考中…
      for (let i = 0; i < 50; i += 1) {
        st = pair.sync(st, i % 3 === 0);
        assert.equal(st.open, true);
      }
      // partial -> final where defaultOpen is false
      st = pair.sync(st, false);
      assert.equal(st.open, true);
    }
  });

  test("B-SSE-04: Historical mount renders 100% instantly (zero fake replay) and instant snaps immediately", () => {
    const history = "Historical message already in transcript";
    for (const eng of [
      { create: desktopCreate, step: desktopStep },
      { create: mobileCreate, step: mobileStep },
    ]) {
      const r0 = eng.step(eng.create(history.length), history, 50);
      assert.equal(r0.active, false);
      assert.equal(r0.displayedText, history);

      const snap = eng.step(eng.create(3), history, 60, { instant: true });
      assert.equal(snap.active, false);
      assert.equal(snap.displayedText, history);
    }
  });

  test("B-SSE-05: splitStableMarkdownPrefix never splits inside open backtick or tilde code fences", () => {
    const openFence = "Paragraph 1\n\n```python\ndef f():\n\n    return 1\n\n    # still streaming";
    const nestedTicks = "Para A\n\n````md\n```ts\n\nconst a = 1;\n```\n\nstill inside 4-tick fence";
    for (const splitMd of [desktopSplitMd, mobileSplitMd]) {
      const r1 = splitMd(openFence);
      assert.equal(r1.stable, "Paragraph 1");
      assert.ok(r1.tail.includes("```python"));
      assert.ok(r1.tail.includes("# still streaming"));

      const r2 = splitMd(nestedTicks);
      assert.equal(r2.stable, "Para A");
      assert.ok(r2.tail.includes("````md"));
    }
  });

  test("B-SSE-06: Adversarial clock jitter, suspend spikes, shrink, and non-prefix rewrites stay monotonic and safe", () => {
    for (const eng of [
      { create: desktopCreate, step: desktopStep, prefixOk: desktopPrefixOk },
      { create: mobileCreate, step: mobileStep, prefixOk: mobilePrefixOk },
    ]) {
      const longText = "x".repeat(500);
      let s = eng.step(eng.create(0), longText, 500).state;
      const len1 = s.displayedLen;
      // Backward clock & NaN
      s = eng.step(s, longText, 400).state;
      assert.equal(s.displayedLen, len1);
      s = eng.step(s, longText, Number.NaN).state;
      assert.equal(s.displayedLen, len1);
      // 60s suspend spike clamped
      const spike = eng.step(s, longText, 60_500, { maxFrameDtMs: 50 });
      assert.ok(spike.state.displayedLen < longText.length);
      // Shrink snaps cleanly
      const shrunk = eng.step(spike.state, "tiny", 60_516);
      assert.equal(shrunk.displayedText, "tiny");
      assert.equal(shrunk.active, false);
      // Non-prefix rewrite detected
      assert.equal(eng.prefixOk("Alpha beta gamma", "Zeta omega delta", 12), false);
    }
  });

  test("B-SSE-07: Inline <think> streaming -> closed + answer preserves row ID and keeps splitInlineThinking public shape", () => {
    // Public return shapes MUST stay exact `{ thoughts, answer }`
    assert.deepEqual(Object.keys(splitInlineThinking("<think>abc")).sort(), ["answer", "thoughts"]);
    assert.deepEqual(Object.keys(splitMobileInlineThinking("<think>abc")).sort(), ["answer", "thoughts"]);

    const frame1: ConvEvent[] = [
      { id: "u1", session: "s", ts: 1, pos: "1", kind: "user_message", text: "go" },
      { id: "a1", session: "s", ts: 2, pos: "2", kind: "assistant_message", text: "<think>step 1", partial: true },
    ];
    const frame2: ConvEvent[] = [
      { id: "u1", session: "s", ts: 1, pos: "1", kind: "user_message", text: "go" },
      {
        id: "a1",
        session: "s",
        ts: 2,
        pos: "2",
        kind: "assistant_message",
        text: "<think>step 1 done</think>\n\nStreaming reply...",
        partial: true,
      },
    ];

    const d1 = foldConvEventsIncremental(null, frame1, "standard");
    const d2 = foldConvEventsIncremental(d1.cache, frame2, "standard");
    assert.deepEqual(d2.rows, foldConvEvents(frame2, "standard"));
    assert.equal(d1.rows[1]?.id, "a1:think:0");
    assert.equal(d2.rows[1]?.id, "a1:think:0");
    if (d1.rows[1]?.kind === "thinking") assert.equal(d1.rows[1].streaming, true);
    if (d2.rows[1]?.kind === "thinking") assert.equal(d2.rows[1].streaming, undefined);
    if (d2.rows[2]?.kind === "assistant") assert.equal(d2.rows[2].streaming, true);

    const m1 = mobileFoldEvents(frame1, "standard");
    const m2 = mobileFoldEvents(frame2, "standard");
    assert.equal(m1[1]?.id, "a1:think:0");
    assert.equal(m2[1]?.id, "a1:think:0");
    if (m1[1]?.type === "thinking") assert.equal(m1[1].streaming, true);
    if (m2[1]?.type === "thinking") assert.equal(m2[1].streaming, undefined);
    if (m2[2]?.type === "assistant") assert.equal(m2[2].streaming, true);

    const tailMarked = markMobileTailStreaming([...m2].reverse(), true);
    assert.equal(tailMarked[0]?.type, "assistant");
  });

  test("B-SSE-08: Leaf rAF isolation & Desktop/Mobile live wiring contracts", () => {
    const timeline = readFileSync(resolve(ROOT, "apps/desktop/src/components/ChatTimeline.tsx"), "utf8");
    const agents = readFileSync(resolve(ROOT, "apps/desktop/src/views/AgentsView.tsx"), "utf8");
    const mobileChat = readFileSync(resolve(ROOT, "apps/mobile/src/components/chat.tsx"), "utf8");

    // useSmoothStreamText MUST NOT be called inside parent ChatTimelineRows
    const rowsFnIdx = timeline.indexOf("export const ChatTimelineRows");
    assert.ok(rowsFnIdx > 0);
    assert.equal(
      timeline.slice(rowsFnIdx).includes("useSmoothStreamText"),
      false,
      "ChatTimelineRows parent must NEVER subscribe to 120fps rAF hook directly",
    );
    assert.match(timeline, /const\s+StreamingThinkingDetail\s*=\s*memo\(/);
    assert.match(timeline, /const\s+StreamingAssistantBody\s*=\s*memo\(/);

    // AgentsView wires isWorking into ChatTimelineRows without inline closures
    const callIdx = agents.indexOf("<ChatTimelineRows");
    assert.ok(callIdx > 0);
    assert.match(agents.slice(callIdx, callIdx + 650), /isWorking=/);

    // Mobile isolates rAF inside StreamingMobileThinkingBody & StreamingMobileAssistantBody
    const renderRowIdx = mobileChat.indexOf("const renderRow:");
    assert.ok(renderRowIdx > 0);
    assert.equal(
      mobileChat.slice(renderRowIdx).includes("useSmoothStreamText"),
      false,
      "Mobile SessionChatView/renderRow must NEVER subscribe to 120fps rAF hook directly",
    );
  });
});
