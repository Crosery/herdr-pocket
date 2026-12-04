/**
 * Executable regression & adversarial stress suite for Uncapped Refresh Rate (144/165/240/360/480Hz+)
 * & Comfortable Streaming Visuals (`B-UHZ-01`..`B-UHZ-05`).
 *
 * Paired bug ledger:
 *   `tests/bugs/uncapped-hz-stream-comfort-bugs.md`
 *
 * Run:
 *   node --test tests/bugs/uncapped-hz-stream-comfort-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const { createSmoothStreamState: desktopCreate, stepSmoothStream: desktopStep } = await import(
  "../../apps/desktop/src/lib/smoothStream.ts"
);
const { createSmoothStreamState: mobileCreate, stepSmoothStream: mobileStep } = await import(
  "../../apps/mobile/src/lib/smoothStream.ts"
);
const { PortalManager } = await import("../../apps/hostd/src/portal/index.ts");

function createTestPortalManager() {
  return new PortalManager({
    hostId: () => "host-uhz",
    getAgents: () => [],
    getTerminals: () => new Map(),
    getFilesOptions: () => ({}),
    getDirectInfo: () => ({ port: null, addrs: [], connectedCount: 0 }),
    hasRemoteViewers: () => false,
    onPortalEvent: () => {},
  });
}

describe("Uncapped Native Refresh Rate & Streaming Visual Comfort (B-UHZ-01..B-UHZ-05)", () => {
  test("B-UHZ-01: PortalManager, portalClient, AiBrowserTabPane, CEF host & engine honor 144/165/240/360/480fps without 60/120 caps", () => {
    const pm = createTestPortalManager();
    try {
      const watchers = (pm as unknown as { streamWatchers: Map<string, { fps: number; maxWidth: number }> }).streamWatchers;
      for (const targetHz of [144, 165, 240, 360, 480]) {
        const id = `stream-${targetHz}`;
        const stop = pm.subscribe(id, { portalId: `ptl-${targetHz}`, fps: targetHz, maxWidth: 3840 }, () => {});
        const w = watchers.get(id);
        assert.ok(w, `watcher for ${targetHz}fps must be registered`);
        assert.equal(w.fps, targetHz, `PortalManager must preserve ${targetHz}fps without artificial 60/120fps ceiling`);
        assert.equal(w.maxWidth, 3840);
        stop();
      }
    } finally {
      pm.stop();
    }

    const hostdPortalSrc = readFileSync(resolve(ROOT, "apps/hostd/src/portal/index.ts"), "utf8");
    assert.ok(!/Math\.max\(\s*16\s*,\s*Math\.floor\(\s*1000\s*\//.test(hostdPortalSrc), "hostd window loop must not floor intervalMs at 16ms");
    assert.ok(!/Math\.min\(\s*60\s*,\s*Math\.max\(\s*1\s*,\s*Math\.round\(\s*input\.fps/.test(hostdPortalSrc), "hostd dynamic config must not cap fps at 60");
    assert.ok(!/Math\.min\(\s*120\s*,\s*Math\.max\(\s*1\s*,\s*Number\(\s*params\.fps/.test(hostdPortalSrc), "hostd subscribe must not cap fps at 120");

    const portalClientSrc = readFileSync(resolve(ROOT, "apps/desktop/src/lib/portalClient.ts"), "utf8");
    assert.ok(!/Math\.min\(\s*120\s*,\s*opts\.fps/.test(portalClientSrc), "portalClient must not cap fps at 120");
    assert.ok(!/Math\.max\(\s*8\s*,\s*Math\.floor\(\s*1000\s*\/\s*fps\s*\)\s*\)/.test(portalClientSrc), "portalClient must not floor frame interval at 8ms");

    const aiPaneSrc = readFileSync(resolve(ROOT, "apps/desktop/src/components/AiBrowserTabPane.tsx"), "utf8");
    assert.ok(!/Math\.min\(\s*120\s*,\s*Math\.max\(\s*60\s*,\s*displayHz\s*\)\s*\)/.test(aiPaneSrc), "AiBrowserTabPane must not cap localFps at 120");

    const cefHostSrc = readFileSync(resolve(ROOT, "apps/desktop/src-tauri/src/cef_host.rs"), "utf8");
    assert.ok(!/cached_display_refresh_rate_hz\(\)\.clamp\(\s*30\s*,\s*120\s*\)/.test(cefHostSrc), "cef_host.rs must not cap default CEF tab frame_rate at 120");

    const engineSrc = readFileSync(resolve(ROOT, "plugins/pocket/ai-browser/cef/engine/src/engine.rs"), "utf8");
    assert.ok(!/\.clamp\(\s*30\s*,\s*120\s*\)/.test(engineSrc), "CEF engine must not cap windowless_frame_rate at 120");

    const osCaptureSrc = readFileSync(resolve(ROOT, "apps/hostd/src/portal/osCapture.ts"), "utf8");
    assert.ok(!/Math\.min\(\s*60\s*,\s*Math\.round\(\s*explicitFps/.test(osCaptureSrc), "osCapture.ts must not cap fps at 60");
    assert.ok(!/let clampedFps = max\(1,\s*min\(60,\s*fps\)\)/.test(osCaptureSrc), "ScreenCaptureKit helper must not cap fps at 60");
  });

  test("B-UHZ-02: Desktop & Mobile smoothStream converge identically across 60/120/144/240/360/480Hz with uncapped exponential ease-out", () => {
    for (const [label, createFn, stepFn] of [
      ["desktop", desktopCreate, desktopStep],
      ["mobile", mobileCreate, mobileStep],
    ] as const) {
      const simulate = (hz: number) => {
        const dt = 1000 / hz;
        const chunk = "高刷流式自然丝滑输出 token ".repeat(2);
        let state = createFn(0);
        let emitted = "";
        let nextChunk = 0;
        let chunks = 0;
        let snap500 = 0;
        let prevLen = 0;
        for (let f = 0; f < hz * 3; f += 1) {
          const now = f * dt;
          while (chunks < 28 && now >= nextChunk) {
            emitted += chunk;
            chunks += 1;
            nextChunk += 35;
          }
          const res = stepFn(state, emitted, now);
          assert.ok(res.state.displayedLen >= prevLen, `${label} ${hz}Hz backward jump`);
          prevLen = res.state.displayedLen;
          state = res.state;
          if (Math.abs(now - 500) <= dt * 0.6) snap500 = state.displayedLen;
          if (chunks === 28 && !res.active) {
            return { snap500, finalLen: state.displayedLen, targetLen: emitted.length };
          }
        }
        throw new Error(`${label} ${hz}Hz failed to converge`);
      };

      const r60 = simulate(60);
      const r144 = simulate(144);
      const r240 = simulate(240);
      const r360 = simulate(360);
      const r480 = simulate(480);

      for (const r of [r60, r144, r240, r360, r480]) {
        assert.equal(r.finalLen, r.targetLen);
      }
      assert.ok(
        Math.abs(r60.snap500 - r480.snap500) <= 18,
        `${label}: 60Hz (${r60.snap500}) and 480Hz (${r480.snap500}) must stay analytically synchronized`,
      );
      assert.ok(
        Math.abs(r144.snap500 - r240.snap500) <= 10,
        `${label}: 144Hz (${r144.snap500}) and 240Hz (${r240.snap500}) must track smoothly`,
      );

      // Uncapped huge burst (24,000 chars): single 16.67ms frame advances > 1,500 chars (not stuck at legacy 8,000/s = 133 chars/frame)
      const hugeBurst = "A".repeat(24_000);
      const s0 = createFn(0);
      const f0 = stepFn(s0, hugeBurst, 1000);
      const f1 = stepFn(f0.state, hugeBurst, 1016.667);
      const burstDelta = f1.state.displayedLen - f0.state.displayedLen;
      assert.ok(
        burstDelta > 1500,
        `${label}: uncapped exponential burst must advance >1500 chars on 24k backlog (got ${burstDelta})`,
      );
    }
  });

  test("B-UHZ-03: displayRefreshRate probeViaRaf accepts sub-3ms high-Hz deltas (240/360/480Hz)", () => {
    const src = readFileSync(resolve(ROOT, "apps/desktop/src/lib/displayRefreshRate.ts"), "utf8");
    assert.match(src, /if\s*\(\s*dt\s*>=\s*2\s*&&\s*dt\s*<=\s*50\s*\)/);
  });

  test("B-UHZ-04: Desktop & Mobile streaming visuals enforce liquid sheen, soft breathing orb, zero-jump reading card, edge fade, elapsed timer, and blurred/idle pause", () => {
    const css = readFileSync(resolve(ROOT, "apps/desktop/src/styles/chat-stream.css"), "utf8");
    assert.match(css, /@keyframes\s+chatStreamSheen/);
    assert.match(css, /@keyframes\s+chatStreamOrbBreath/);
    assert.match(css, /@keyframes\s+chatStreamRevealIn/);
    assert.match(css, /\.t3-thinking-block\s*>\s*\.t3-thought-detail/);
    assert.match(css, /\.t3-thought-detail\.has-fade-top/);
    assert.match(css, /\.t3-thought-detail\.has-fade-bottom/);
    assert.match(css, /border-radius:\s*999px/);
    assert.match(css, /prefers-reduced-motion:\s*reduce/);
    assert.match(css, /:root\[data-blurred\]/);
    assert.match(css, /html\[data-app-focused="false"\]/);
    assert.equal(/#(?:fff|ffffff|000|000000)\b/i.test(css), false, "chat-stream.css must contain zero hardcoded #fff/#000 literals");

    const timeline = readFileSync(resolve(ROOT, "apps/desktop/src/components/ChatTimeline.tsx"), "utf8");
    assert.match(timeline, /const StreamingElapsed = memo/);
    assert.match(timeline, /has-fade-top/);
    assert.match(timeline, /has-fade-bottom/);
    // Both standalone ThinkingRowItem and InlineThinkingEntry render StreamingElapsed
    const elapsedUses = timeline.match(/<StreamingElapsed\s+active=\{streaming\}\s*\/>/g) ?? [];
    assert.ok(elapsedUses.length >= 2, `expected StreamingElapsed in both ThinkingRowItem & InlineThinkingEntry, got ${elapsedUses.length}`);

    const mobileChat = readFileSync(resolve(ROOT, "apps/mobile/src/components/chat.tsx"), "utf8");
    assert.match(mobileChat, /borderRadius:\s*999/);
    assert.match(mobileChat, /lineHeight:\s*21/);
  });

  test("B-UHZ-05: Destructive 480Hz / 64KB adversarial burst + sub-millisecond jitter + NaN/Infinity stress never stalls, throws, or slows down", () => {
    const payload64k = ("核心系统极限流式渲染🚀👨‍👩‍👧‍👦🇺🇸𠀀\r\n" + "x".repeat(48)).repeat(800); // > 64KB UTF-8 with astral & ZWJ clusters
    assert.ok(Buffer.byteLength(payload64k, "utf8") > 60_000);

    for (const [label, createFn, stepFn] of [
      ["desktop", desktopCreate, desktopStep],
      ["mobile", mobileCreate, mobileStep],
    ] as const) {
      let state = createFn(0);
      let now = 0;
      const t0 = performance.now();
      let prevLen = 0;
      // 1,440 frames at 480Hz (= 3s simulated) with adversarial micro-jitter & NaN injections
      for (let f = 0; f < 1440; f += 1) {
        const dt = f % 17 === 0 ? 0.4 : f % 29 === 0 ? 4.2 : 1000 / 480;
        now += dt;
        const ts = f % 73 === 0 ? Number.NaN : f % 97 === 0 ? now - 10 : now;
        const res = stepFn(state, payload64k, ts);
        assert.ok(res.state.displayedLen >= prevLen, `${label}: monotonic violation at frame ${f}`);
        prevLen = res.state.displayedLen;
        state = res.state;
        if (!res.active) break;
      }
      const elapsedMs = performance.now() - t0;
      assert.equal(state.displayedLen, payload64k.length, `${label}: failed to drain 64KB burst at 480Hz`);
      assert.ok(elapsedMs < 80, `${label}: 480Hz 64KB burst drain took too long (${elapsedMs.toFixed(2)}ms)`);
    }
  });
});
