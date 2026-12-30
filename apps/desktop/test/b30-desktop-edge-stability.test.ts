import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import {
  canMarkAgentSeenWhenActive,
  shouldShowWorkbenchToolboxDrawer,
} from "../src/lib/agentSeenOptimistic.ts";
import { createAutoCookieSyncController } from "../src/lib/autoCookieSync.ts";
import {
  NATIVE_COOKIE_AUTO_SYNC_COALESCE_MS,
  createBurstFocusCoalescer,
  shouldCoalesceNativeAutoCookieSync,
} from "../src/lib/cookieSyncCoalescer.ts";
import { logStore } from "../src/lib/log.ts";
import {
  VOICE_TERMINAL_CHUNK_MAX_BYTES,
  dispatchVoiceTranscriptToTerminal,
  resetTerminalHorizontalDisplacement,
} from "../src/lib/terminalVoiceGuard.ts";
import {
  WINDOW_BLUR_DEBOUNCE_MS,
  installWindowFocusTelemetry,
  resetUiTelemetryForTest,
} from "../src/lib/uiTelemetry.ts";

describe("B-12 / B-13 / B-16: focus debounce, cookie diff coalescing, terminal switch/voice guards, and QA static boundaries", () => {
  test("B-12: installWindowFocusTelemetry debounces brief child-surface focus flips and still detects sustained blur loops", (t) => {
    resetUiTelemetryForTest();
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "Date"], now: 100_000 });
    const winListeners = new Map<string, Set<(ev?: unknown) => void>>();
    const docListeners = new Map<string, Set<(ev?: unknown) => void>>();
    let docFocused = true;
    const g = globalThis as Record<string, unknown>;
    const prevWin = g.window;
    const prevDoc = g.document;
    const fakeWin = {
      addEventListener: (type: string, fn: (ev?: unknown) => void) => {
        if (!winListeners.has(type)) winListeners.set(type, new Set());
        winListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
        winListeners.get(type)?.delete(fn);
      },
    };
    g.window = fakeWin;
    g.document = {
      hidden: false,
      visibilityState: "visible",
      hasFocus: () => docFocused,
      addEventListener: (type: string, fn: (ev?: unknown) => void) => {
        if (!docListeners.has(type)) docListeners.set(type, new Set());
        docListeners.get(type)!.add(fn);
      },
      removeEventListener: (type: string, fn: (ev?: unknown) => void) => {
        docListeners.get(type)?.delete(fn);
      },
    };

    const emitWin = (type: string) => {
      for (const fn of winListeners.get(type) ?? []) fn({ target: fakeWin });
    };

    const dispose = installWindowFocusTelemetry();
    const baseId = logStore.get().entries.at(-1)?.id ?? 0;
    try {
      // 10 rapid macOS child-WebView / popover blur->focus handoffs (< WINDOW_BLUR_DEBOUNCE_MS) -> 0 warnings!
      for (let i = 0; i < 10; i += 1) {
        docFocused = false;
        emitWin("blur");
        clock.tick(Math.max(10, Math.floor(WINDOW_BLUR_DEBOUNCE_MS / 3)));
        docFocused = true;
        emitWin("focus");
        clock.tick(20);
      }
      const afterJitter = logStore.get().entries.filter((e) => e.id > baseId && e.msg === "ui.window.rapid_focus_flip");
      assert.equal(afterJitter.length, 0, "transient <120ms focus handoffs must not trigger ui.window.rapid_focus_flip");

      // 3 genuine sustained blurs (>= WINDOW_BLUR_DEBOUNCE_MS) within 5s -> warns cleanly once.
      for (let i = 0; i < 3; i += 1) {
        docFocused = false;
        emitWin("blur");
        clock.tick(WINDOW_BLUR_DEBOUNCE_MS + 10);
        docFocused = true;
        emitWin("focus");
        clock.tick(100);
      }
      const afterReal = logStore.get().entries.filter((e) => e.id > baseId && e.msg === "ui.window.rapid_focus_flip");
      assert.equal(afterReal.length, 1, "genuine sustained rapid blur oscillation must still warn once");
    } finally {
      dispose();
      clock.reset();
      g.window = prevWin;
      g.document = prevDoc;
      resetUiTelemetryForTest();
    }
  });

  test("B-13: automatic native cookie diff sync coalesces repeated first-panel opens and paired focus/visibility bursts", async (t) => {
    assert.equal(
      shouldCoalesceNativeAutoCookieSync({
        target: "native",
        trigger: "first-panel",
        hasExistingSyncRecord: true,
        lastCheckAtMs: 1_000,
        nowMs: 1_000 + NATIVE_COOKIE_AUTO_SYNC_COALESCE_MS - 1,
      }),
      true,
    );
    assert.equal(
      shouldCoalesceNativeAutoCookieSync({
        target: "native",
        trigger: "first-panel",
        hasExistingSyncRecord: false,
        lastCheckAtMs: 1_000,
        nowMs: 2_000,
      }),
      false,
      "initial first-panel sync with no prior record must not be throttled",
    );
    assert.equal(
      shouldCoalesceNativeAutoCookieSync({
        target: "native",
        trigger: "manual",
        hasExistingSyncRecord: true,
        lastCheckAtMs: 1_000,
        nowMs: 1_050,
      }),
      false,
      "manual sync always runs immediately",
    );

    let now = 10_000;
    let backendRuns = 0;
    const ctrl = createAutoCookieSyncController({
      now: () => now,
      getConfig: () => ({ cookieImport: "ask", autoImportCookies: true, autoImportSource: "auto" }),
      backend: {
        getSourceFingerprint: async () => ({ sourceId: "chrome", label: "Chrome", fingerprint: `fp-${now}` }),
        runAutoSync: async () => {
          backendRuns += 1;
          return { status: "synced", sourceId: "chrome", sourceLabel: "Chrome", fingerprint: `fp-${now}`, imported: 5, domains: 2, durationMs: 210 };
        },
      },
    });

    const first = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "first-panel", targetUrl: "https://pocket.example.com" });
    assert.equal(first.status, "synced");
    assert.equal(backendRuns, 1);

    // Opening 5 more native browser tabs within 60s coalesces cleanly with 0 redundant SQLite diffs.
    for (let i = 0; i < 5; i += 1) {
      now += 2_000;
      const next = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "first-panel", targetUrl: `https://pocket.example.com/t/${i}` });
      assert.equal(next.status, "throttled");
    }
    assert.equal(backendRuns, 1);

    // After 60s coalesce window expires, next first-panel sync runs cleanly.
    now += NATIVE_COOKIE_AUTO_SYNC_COALESCE_MS;
    const afterCooldown = await ctrl.syncTarget({ target: "native", isLocalHost: true, trigger: "first-panel", targetUrl: "https://pocket.example.com/later" });
    assert.equal(afterCooldown.status, "synced");
    assert.equal(backendRuns, 2);

    // Paired focus + visibilitychange burst coalesces into a single invocation.
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout"] });
    try {
      let fired = 0;
      const coalescer = createBurstFocusCoalescer(() => {
        fired += 1;
      }, 200);
      coalescer.trigger();
      coalescer.trigger();
      coalescer.trigger();
      clock.tick(199);
      assert.equal(fired, 0);
      clock.tick(1);
      assert.equal(fired, 1);
      coalescer.cancel();
    } finally {
      clock.reset();
    }
  });

  test("B-16: long voice transcript chunks safely under Darwin PTY limit and resets horizontal terminal displacement", async () => {
    const longTranscript = "这是一段非常长的语音输入测试内容，用来验证桌面终端在接收大段中文与英文混排语音转写时不会被向右挤出视口。".repeat(25);
    const enc = new TextEncoder();
    assert.ok(enc.encode(longTranscript).byteLength > 2_000);

    const hostBox = { scrollLeft: 184 };
    const xtermRoot = { scrollLeft: 96 };
    const helperTextarea = { scrollLeft: 420 };
    const paneBody = { scrollLeft: 64 };
    const sent: string[] = [];

    const chunkCount = await dispatchVoiceTranscriptToTerminal({
      text: longTranscript,
      bracketedPaste: true,
      sendChunk: (c) => {
        sent.push(c);
      },
      clampTargets: [hostBox, xtermRoot, helperTextarea, paneBody],
    });

    assert.ok(chunkCount > 1, "long transcript must be split into multiple safe chunks");
    for (const chunk of sent) {
      assert.ok(
        enc.encode(chunk).byteLength <= VOICE_TERMINAL_CHUNK_MAX_BYTES,
        `chunk exceeded ${VOICE_TERMINAL_CHUNK_MAX_BYTES} bytes`,
      );
    }
    const reassembled = sent.join("");
    assert.equal(reassembled, `\x1b[200~${longTranscript}\x1b[201~`, "round-trip transcript must remain lossless");
    assert.equal(hostBox.scrollLeft, 0);
    assert.equal(xtermRoot.scrollLeft, 0);
    assert.equal(helperTextarea.scrollLeft, 0);
    assert.equal(paneBody.scrollLeft, 0);
    assert.equal(resetTerminalHorizontalDisplacement([hostBox, null, undefined]), 0);

    // Verify shell.css flex containment & hidden-layer paint invariants.
    const shellCss = readFileSync(new URL("../src/styles/shell.css", import.meta.url), "utf8");
    assert.match(shellCss, /\.v3-pane-body\s*\{[\s\S]*?min-width:\s*0;[\s\S]*?overflow-x:\s*hidden;/);
    assert.match(shellCss, /\.v3-pane-body\s*>\s*\*\s*\{[\s\S]*?min-width:\s*0;/);
    assert.match(shellCss, /\.v3-tab-layer\.is-hidden\s*\{[\s\S]*?content-visibility:\s*hidden;[\s\S]*?contain-intrinsic-size:\s*auto 100%;/);
    assert.match(shellCss, /\.v3-tab-layer\.is-active\s*\{[\s\S]*?background:\s*var\(--v3-canvas,\s*var\(--page\)\);/);

    // Verify TerminalSurface & terminalFrameHandoff protect 30s stream-drop reconnect from blank flash.
    const handoffSrc = readFileSync(new URL("../src/lib/terminalFrameHandoff.ts", import.meta.url), "utf8");
    assert.match(handoffSrc, /canvas\[data-terminal-backing\]/);
    const termSrc = readFileSync(new URL("../src/components/TerminalSurface.tsx", import.meta.url), "utf8");
    assert.match(termSrc, /pendingResetBeforeRawFlush && decodedText\.length > 0/);
    assert.match(termSrc, /dispatchVoiceTranscriptToTerminal\(/);
  });

  test("QA static audit boundaries: hidden workbench never fires agent.seen and keyboard assistant switch closes tool drawer", () => {
    // 1. Hidden workbench behind assistant mode MUST block agent.seen even when visible/focused are true.
    assert.equal(
      canMarkAgentSeenWhenActive({
        visible: true,
        workbenchMode: "work",
        overlayOpenCount: 0,
        settingsOpen: false,
        paletteOpen: false,
        winFocused: true,
      }),
      true,
    );
    assert.equal(
      canMarkAgentSeenWhenActive({
        visible: true,
        workbenchMode: "assistant",
        overlayOpenCount: 0,
        settingsOpen: false,
        paletteOpen: false,
        winFocused: true,
      }),
      false,
      "hidden workbench in assistant mode must NEVER dispatch agent.seen",
    );
    assert.equal(
      canMarkAgentSeenWhenActive({
        visible: true,
        workbenchMode: "work",
        overlayOpenCount: 1,
        settingsOpen: false,
        paletteOpen: false,
        winFocused: true,
      }),
      false,
    );

    // 2. Switching to assistant (mouse OR keyboard) MUST close/hide topbar tool drawer portal.
    assert.equal(shouldShowWorkbenchToolboxDrawer({ toolboxOpen: true, workbenchMode: "work" }), true);
    assert.equal(shouldShowWorkbenchToolboxDrawer({ toolboxOpen: true, workbenchMode: "assistant" }), false);
    assert.equal(shouldShowWorkbenchToolboxDrawer({ toolboxOpen: false, workbenchMode: "work" }), false);

    // Source wiring checks in AgentsView.tsx & ShellWork.tsx.
    const agentsSrc = readFileSync(new URL("../src/views/AgentsView.tsx", import.meta.url), "utf8");
    assert.match(agentsSrc, /canMarkAgentSeenWhenActive\(/);
    assert.match(agentsSrc, /workbenchMode !== "assistant"/);

    const shellWorkSrc = readFileSync(new URL("../src/shell/ShellWork.tsx", import.meta.url), "utf8");
    assert.match(shellWorkSrc, /if \(workbenchMode === "assistant"\) setToolboxOpen\(false\)/);
    assert.match(shellWorkSrc, /shouldShowWorkbenchToolboxDrawer\(\{\s*toolboxOpen,\s*workbenchMode\s*\}\)/);
  });
});
