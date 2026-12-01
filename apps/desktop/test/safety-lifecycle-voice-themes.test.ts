/**
 * L2 Hermetic Safety-Net Suite: Host Upgrade, Updates, Voice AI/Call Loops,
 * Themes Security, Portal Geometry, Store Primitives, Telemetry & Assistant.
 */
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import type { Agent, AssistantItem, PortalItem, VoiceAiState } from "@herdr-pocket/protocol";

// Allow running in bare worktrees without node_modules while deferring to real react when installed.
registerHooks({
  resolve(specifier, context, nextResolve) {
    try {
      return nextResolve(specifier, context);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code === "ERR_MODULE_NOT_FOUND" && specifier === "react") {
        return { url: "herdr-test-stub:react", shortCircuit: true };
      }
      throw err;
    }
  },
  load(url, context, nextLoad) {
    if (url === "herdr-test-stub:react") {
      return {
        format: "module",
        shortCircuit: true,
        source: [
          "export function useSyncExternalStore(_sub, getSnap) { return getSnap(); }",
          "export function useState(init) { return [typeof init === 'function' ? init() : init, () => {}]; }",
          "export function useEffect() {}",
          "export function useLayoutEffect() {}",
          "export function useRef(init) { return { current: init }; }",
          "export function useCallback(fn) { return fn; }",
          "export function useMemo(fn) { return fn(); }",
          "export default { useSyncExternalStore, useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo };",
        ].join("\n"),
      };
    }
    return nextLoad(url, context);
  },
});

const {
  HOST_UPGRADE_TIMEOUT_MS,
  bareVersion,
  evaluateHostUpgradeDevice,
  isHostUpgradeActive,
} = await import("../src/lib/hostUpgrade.ts");
const {
  dismissUpdatePrompt,
  lastSourceSentence,
  minimizeUpdatePrompt,
  notifyReleaseAvailable,
  orderSentence,
  regionReason,
  restoreUpdatePrompt,
  updateStore,
} = await import("../src/lib/updates.ts");
const {
  createVoiceAiDownloadController,
  defaultVoiceAiDownloadLabel,
  isVoiceAiCancelMessage,
  pickVoiceAiState,
  sameVoiceAiState,
} = await import("../src/lib/voiceAiDownload.ts");
const {
  ECHO_BARGE_IN_HOLDOVER_MS,
  ECHO_TAIL_GUARD_MS,
  computePlayoutStartTime,
  createEchoGate,
  createHudSyncScheduler,
  createPlayoutTracker,
  formatHudCaption,
  shouldPublishMeterUpdate,
} = await import("../src/lib/voiceCall.ts");
const { matchVoicePresetId } = await import("../src/lib/voicePresets.ts");
const { isSafeCssValue, sha256Hex, validateThemePack } = await import("../src/lib/themes.ts");
const {
  buildPortalP2pSiblingUrl,
  computeContainedRect,
  encodePortalRelPath,
  filterVisiblePortalItems,
  isLoopbackPortalUrl,
  mapContainedPointer,
  mapZoomedStagePointer,
  stepTrackpadCursor,
} = await import("../src/lib/portalClient.ts");
const {
  agentSpace,
  agentTitle,
  clampSidebarWidth,
  createStore,
  mergeTutorialStatus,
  normalizeTutorialStatus,
  spacedTitle,
} = await import("../src/lib/store.ts");
const { FocusFlipTracker } = await import("../src/lib/uiTelemetry.ts");
const { computeFrameStats } = await import("../src/lib/perfTelemetry.ts");
const { isWindowDragTarget } = await import("../src/lib/windowDrag.ts");
const { BP, tierFor } = await import("../src/lib/layout.ts");
const { modelErrorText } = await import("../src/lib/modelErrors.ts");
const {
  applyAssistantState,
  assistantStore,
  onAssistantFrame,
  resolveAssistantPlugins,
  setAssistantWatching,
  upsertAssistantItem,
} = await import("../src/lib/assistant.ts");

function makeVoiceAiState(overrides: Partial<VoiceAiState> = {}): VoiceAiState {
  return {
    available: true,
    dpdfReady: false,
    vadReady: false,
    ortReady: false,
    svReady: false,
    tseReady: false,
    svSizeMb: 68,
    tseSizeMb: 142,
    downloading: false,
    ...overrides,
  } as VoiceAiState;
}

describe("hostUpgrade & updates state machines", () => {
  test("evaluateHostUpgradeDevice covers success, restart->offline->old-version grace fail & 180s timeout", () => {
    assert.equal(bareVersion("v0.2.73-rc1"), "0.2.73-rc1");
    assert.equal(bareVersion("hostd 0.2.74 (abc)"), "0.2.74");
    assert.equal(bareVersion(undefined), "");

    const baseEntry = {
      hostId: "h1",
      hostName: "DevMac",
      phase: "restarting" as const,
      fromVersion: "0.2.72",
      targetVersion: "0.2.73",
      message: "upgrading",
      startedAt: 10_000,
      updatedAt: 10_000,
    };
    assert.equal(isHostUpgradeActive(baseEntry), true);
    assert.equal(isHostUpgradeActive({ ...baseEntry, phase: "done" }), false);
    assert.equal(isHostUpgradeActive({ ...baseEntry, phase: "failed" }), false);

    // 1. Device comes online with newer version -> done immediately.
    const doneEval = evaluateHostUpgradeDevice(baseEntry, { online: true, version: "0.2.73" }, 15_000);
    assert.ok(doneEval);
    assert.equal(doneEval.next.phase, "done");
    assert.equal(doneEval.next.targetVersion, "0.2.73");
    assert.ok(doneEval.toast && !doneEval.toast.isError);

    // 2. Restarting -> goes offline -> sawOffline=true -> reconnects with OLD version -> fails after grace.
    const offlineEval = evaluateHostUpgradeDevice(baseEntry, { online: false, version: "0.2.72" }, 12_000);
    assert.ok(offlineEval && offlineEval.next.sawOffline === true);

    const reconOld1 = evaluateHostUpgradeDevice(offlineEval.next, { online: true, version: "0.2.72" }, 20_000);
    assert.ok(reconOld1 && reconOld1.next.reconnectedOldAt === 20_000 && reconOld1.next.phase === "restarting");

    // Still within grace at +11_999ms.
    assert.equal(evaluateHostUpgradeDevice(reconOld1.next, { online: true, version: "0.2.72" }, 31_999), null);
    // At exact +12_000ms grace boundary -> fails cleanly.
    const reconOldFail = evaluateHostUpgradeDevice(reconOld1.next, { online: true, version: "0.2.72" }, 32_000);
    assert.ok(reconOldFail && reconOldFail.next.phase === "failed" && reconOldFail.toast?.isError === true);

    // 3. Hard timeout at exact HOST_UPGRADE_TIMEOUT_MS (180_000ms).
    assert.equal(
      evaluateHostUpgradeDevice(baseEntry, { online: true, version: "0.2.72" }, 10_000 + HOST_UPGRADE_TIMEOUT_MS - 1),
      null,
    );
    const timeoutEval = evaluateHostUpgradeDevice(
      baseEntry,
      { online: true, version: "0.2.72" },
      10_000 + HOST_UPGRADE_TIMEOUT_MS,
    );
    assert.ok(timeoutEval && timeoutEval.next.phase === "failed" && timeoutEval.toast?.isError === true);
  });

  test("updates formatting & release notification prompt lifecycle", () => {
    assert.ok(regionReason({ region: "cn", reason: "tz" } as never).length > 0);
    assert.ok(orderSentence("cn").length > 0);
    assert.ok(orderSentence("global").length > 0);
    assert.equal(
      lastSourceSentence({
        hasUpdate: true,
        latest: "9.9.9",
        current: "0.2.73",
        releaseUrl: "https://pocket.example.com/releases/v9.9.9",
        checkedAt: 1_000,
        source: "GitHub",
        probes: [{ source: "GitHub", ok: true, ms: 500 }],
      } as never),
      "上次检查走的是 GitHub，0.5 秒响应",
    );
    assert.equal(
      lastSourceSentence({
        hasUpdate: true,
        latest: "9.9.9",
        current: "0.2.73",
        releaseUrl: "https://pocket.example.com/releases/v9.9.9",
        checkedAt: 1_000,
        source: "GitHub",
      } as never),
      "上次检查直接用了之前测出最快的 GitHub",
    );

    const prev = updateStore.get();
    try {
      // Seed an already-known newer release so invalid/older/same-version notifications are pure no-ops (zero network).
      updateStore.set({
        info: {
          hasUpdate: true,
          current: "0.2.73",
          latest: "99.0.0",
          releaseUrl: "https://pocket.example.com/releases/v99.0.0",
          checkedAt: 1_000,
          source: "github",
        },
        dismissed: false,
        minimized: false,
      });
      notifyReleaseAvailable("invalid-ver");
      notifyReleaseAvailable("0.0.1");
      notifyReleaseAvailable("99.0.0");
      assert.equal(updateStore.get().info?.latest, "99.0.0");
      minimizeUpdatePrompt();
      assert.equal(updateStore.get().minimized, true);
      restoreUpdatePrompt();
      assert.equal(updateStore.get().minimized, false);
      updateStore.set({ installPhase: "error", installError: "disk full" });
      dismissUpdatePrompt();
      assert.equal(updateStore.get().dismissedVersion, "99.0.0");
      assert.equal(updateStore.get().minimized, false);
      assert.equal(updateStore.get().installPhase, "idle");
      assert.equal(updateStore.get().installError, null);
    } finally {
      updateStore.set(prev);
    }
  });
});

describe("voiceAiDownload, voiceCall & voicePresets loop invariants", () => {
  test("voiceAiDownload prevents echo loops, deduplicates in-flight downloads, and handles cancel/errors", async () => {
    assert.equal(isVoiceAiCancelMessage("下载已取消"), true);
    assert.equal(isVoiceAiCancelMessage("cancelled by user"), true);
    assert.equal(isVoiceAiCancelMessage("network timeout"), false);
    assert.equal(defaultVoiceAiDownloadLabel("base").includes("DPDFNet"), true);
    assert.equal(defaultVoiceAiDownloadLabel("sv", { svSizeMb: 70, tseSizeMb: 150 }).includes("70 MB"), true);

    // Reference stability invariant prevents React #185 update loops.
    const s1 = makeVoiceAiState({ dpdfReady: true });
    const s2 = makeVoiceAiState({ dpdfReady: true });
    const s3 = makeVoiceAiState({ dpdfReady: true, vadReady: true });
    assert.equal(sameVoiceAiState(s1, s2), true);
    assert.equal(sameVoiceAiState(s1, s3), false);
    assert.equal(pickVoiceAiState(s1, s2), s1); // exact same object reference kept!
    assert.equal(pickVoiceAiState(s1, s3), s3);

    // Controller deduplicates concurrent startDownload calls and updates progress cleanly.
    let progressCb: ((e: { downloading: boolean; done?: boolean; progress: number; received: number; total: number }) => void) | null = null;
    let downloadCalls = 0;
    let resolveDownload!: (st: VoiceAiState) => void;
    const ctrl = createVoiceAiDownloadController({
      voiceAiState: async () => makeVoiceAiState(),
      voiceAiDownload: () => {
        downloadCalls += 1;
        return new Promise<VoiceAiState>((resolve) => {
          resolveDownload = resolve;
        });
      },
      voiceAiCancelDownload: async () => true,
      onVoiceAiProgress: (cb) => {
        progressCb = cb as never;
        return () => {
          progressCb = null;
        };
      },
    });

    const p1 = ctrl.startDownload("base");
    const p2 = ctrl.startDownload("base");
    assert.equal(downloadCalls, 1);
    assert.equal(ctrl.store.get().downloading, true);
    progressCb?.({ downloading: true, progress: 0.5, received: 50, total: 100 });
    assert.equal(ctrl.store.get().progress, 0.5);

    const ready = makeVoiceAiState({ dpdfReady: true, vadReady: true, ortReady: true });
    resolveDownload(ready);
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.dpdfReady, true);
    assert.equal(r2.dpdfReady, true);
    assert.equal(ctrl.store.get().downloading, false);
    assert.equal(ctrl.store.get().completedSeq, 1);
  });

  test("voiceCall echoGate exact tail/holdover boundaries, playoutTracker & meter/HUD schedulers", () => {
    assert.equal(formatHudCaption([]), "");
    assert.equal(formatHudCaption([{ role: "user", text: " 你好 " } as never]), "你：你好");
    assert.equal(formatHudCaption([{ role: "assistant", text: "收到" } as never]), "小羊：收到");

    // EchoGate: exact ECHO_TAIL_GUARD_MS (260ms) & ECHO_BARGE_IN_HOLDOVER_MS (280ms) boundaries.
    const gate = createEchoGate();
    // 259ms after speaker ended -> speakerActive=true, soft mic blocked.
    const tailBlocked = gate.evaluate({
      frameRms: 0.01,
      outRms: 0.05,
      speakerPlaying: false,
      lastSpeakerEndedAt: 1_000,
      aecMode: "webrtc-aec",
      now: 1_000 + ECHO_TAIL_GUARD_MS - 1,
    });
    assert.equal(tailBlocked.speakerActive, true);
    assert.equal(tailBlocked.allow, false);

    // Exact 260ms after speaker ended -> tail expired -> allow=true.
    const tailCleared = gate.evaluate({
      frameRms: 0.01,
      outRms: 0.05,
      speakerPlaying: false,
      lastSpeakerEndedAt: 1_000,
      aecMode: "webrtc-aec",
      now: 1_000 + ECHO_TAIL_GUARD_MS,
    });
    assert.equal(tailCleared.speakerActive, false);
    assert.equal(tailCleared.allow, true);

    // WebRTC AEC requires 3 consecutive loud frames to trigger barge-in, then holds open for 280ms.
    for (let f = 1; f <= 3; f += 1) {
      const dec = gate.evaluate({
        frameRms: 0.2,
        outRms: 0.1,
        speakerPlaying: true,
        lastSpeakerEndedAt: null,
        aecMode: "webrtc-aec",
        now: 2_000 + f * 10,
      });
      assert.equal(dec.allow, f === 3);
    }
    // At +279ms after barge-in frame (2030 + 279 = 2309) -> still allowed via holdover even on quiet frame.
    assert.equal(
      gate.evaluate({
        frameRms: 0.001,
        outRms: 0.1,
        speakerPlaying: true,
        lastSpeakerEndedAt: null,
        aecMode: "webrtc-aec",
        now: 2_030 + ECHO_BARGE_IN_HOLDOVER_MS - 1,
      }).allow,
      true,
    );
    // At exact +280ms (2310) -> holdover expired -> blocked again.
    assert.equal(
      gate.evaluate({
        frameRms: 0.001,
        outRms: 0.1,
        speakerPlaying: true,
        lastSpeakerEndedAt: null,
        aecMode: "webrtc-aec",
        now: 2_030 + ECHO_BARGE_IN_HOLDOVER_MS,
      }).allow,
      false,
    );

    // PlayoutTracker: completion fires only after BOTH markAudioDone AND all chunks ended.
    const pt = createPlayoutTracker();
    assert.equal(pt.enqueueChunk("run-1", "turn-1", 120), true);
    assert.equal(pt.enqueueChunk("run-1", "turn-1", 80), true);
    assert.equal(pt.pendingCount("run-1"), 2);
    assert.deepEqual(pt.markAudioDone("run-1", "turn-1"), { emitCompleted: false, allIdle: false });
    assert.equal(pt.onChunkEnded("run-1").runCompleted, false);
    assert.deepEqual(pt.onChunkEnded("run-1"), { runCompleted: true, turnId: "turn-1", allIdle: true });

    // Stopping a run rejects future chunks and reports exact accumulated playedMs.
    assert.equal(pt.enqueueChunk("run-2", "turn-2", 250), true);
    assert.deepEqual(pt.markStopped("run-2"), { playedMs: 250, turnId: "turn-2", allIdle: true });
    assert.equal(pt.enqueueChunk("run-2", "turn-2", 50), false);
    assert.equal(pt.isStopped("run-2"), true);

    // Playout start time lead & meter update threshold.
    assert.equal(computePlayoutStartTime(1.0, 1.0), 1.065);
    assert.equal(computePlayoutStartTime(1.0, 1.5), 1.5);
    assert.equal(shouldPublishMeterUpdate({ micLevel: 0.1, outLevel: 0.1 }, { micLevel: 0.11, outLevel: 0.11 }), false);
    assert.equal(shouldPublishMeterUpdate({ micLevel: 0.1, outLevel: 0.1 }, { micLevel: 0.12, outLevel: 0.1 }), true);

    // HUD sync scheduler fires immediately on transition key change and disposes cleanly.
    const emitted: boolean[] = [];
    const sched = createHudSyncScheduler((open) => emitted.push(open), () => 1_000, 85);
    sched.sync("ready:1");
    assert.equal(emitted.length, 1);
    sched.dispose();

    // voicePresets matcher falls back to "custom" on unknown provider/model.
    assert.equal(matchVoicePresetId("unknown-provider", "https://pocket.example.com", "unknown-model"), "custom");
  });
});

describe("themes security, portal geometry, store, telemetry, windowDrag, layout & assistant", () => {
  test("themes blocks CSS injection vectors, validates theme packs & computes deterministic SHA-256", async () => {
    assert.equal(isSafeCssValue("#ff88aa"), true);
    assert.equal(isSafeCssValue("rgb(255, 128, 170)"), true);
    assert.equal(isSafeCssValue("url(https://evil.example/x)"), false);
    assert.equal(isSafeCssValue("expression(alert(1))"), false);
    assert.equal(isSafeCssValue("red; background: blue"), false);
    assert.equal(isSafeCssValue("red} body{color:blue"), false);
    assert.equal(isSafeCssValue("@import 'x'"), false);
    assert.equal(isSafeCssValue(""), false);
    assert.equal(isSafeCssValue("a".repeat(601)), false);

    const invalid = validateThemePack({ schemaVersion: 2 });
    assert.equal(invalid.ok, false);
    assert.ok(!invalid.ok && invalid.errors.length > 0);

    // Standard SHA-256 test vector for "abc".
    assert.equal(
      await sha256Hex("abc"),
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  test("portalClient path encoding, loopback check, visible filtering, zoom mapping & trackpad clamping", () => {
    assert.equal(encodePortalRelPath("dir/a b#1/c?.png"), "dir/a%20b%231/c%3F.png");
    assert.equal(buildPortalP2pSiblingUrl("http://127.0.0.1:8000/files/index.html", "a b.js"), "http://127.0.0.1:8000/files/a%20b.js");

    assert.equal(isLoopbackPortalUrl("http://127.0.0.1:3000/app"), true);
    assert.equal(isLoopbackPortalUrl("http://localhost:5173"), true);
    assert.equal(isLoopbackPortalUrl("http://[::1]:8080"), true);
    assert.equal(isLoopbackPortalUrl("https://pocket.example.com"), false);
    assert.equal(isLoopbackPortalUrl("file:///tmp/a.html"), false);

    const itemsById: Record<string, PortalItem> = {
      i1: { id: "i1", hostId: "h1", agentKey: "h1/hc:1", updatedAt: 100 } as PortalItem,
      i2: { id: "i2", hostId: "h1", agentKey: "h1/hc:1", updatedAt: 300 } as PortalItem,
      i3: { id: "i3", hostId: "h1", agentKey: "h1/hc:1", updatedAt: 400 } as PortalItem,
      i4: { id: "i4", hostId: "h2", agentKey: "h2/hc:1", updatedAt: 500 } as PortalItem,
    };
    const visible = filterVisiblePortalItems({
      itemsById,
      dismissedIds: { i3: true },
      agent: { deviceId: "h1", key: "h1/hc:1" },
    });
    assert.deepEqual(
      visible.map((v) => v.id),
      ["i2", "i1"],
    );

    // Letterboxed 16:9 image inside 800x800 stage -> drawH = 450, drawTop = 175.
    assert.deepEqual(computeContainedRect(800, 800, 1600, 900), {
      drawLeft: 0,
      drawTop: 175,
      drawW: 800,
      drawH: 450,
    });
    const center = mapContainedPointer({
      clientX: 400,
      clientY: 400,
      rectLeft: 0,
      rectTop: 0,
      rectWidth: 800,
      rectHeight: 800,
      imageWidth: 1600,
      imageHeight: 900,
    });
    assert.ok(Math.abs(center.nx - 0.5) < 1e-9 && Math.abs(center.ny - 0.5) < 1e-9);

    const outside = mapZoomedStagePointer({
      clientX: 400,
      clientY: 10,
      rectLeft: 0,
      rectTop: 0,
      rectWidth: 800,
      rectHeight: 800,
      imageWidth: 1600,
      imageHeight: 900,
    });
    assert.equal(outside.inside, false);
    assert.equal(outside.ny, 0);

    // stepTrackpadCursor clamps inside [0, 1].
    const clamped = stepTrackpadCursor({ nx: 0.99, ny: 0.01 }, 500, -500, 400, 400);
    assert.equal(clamped.nx, 1);
    assert.equal(clamped.ny, 0);
  });

  test("store, FocusFlipTracker, computeFrameStats, windowDrag, layout, modelErrors & assistant", () => {
    const s = createStore({ count: 0, label: "a" });
    let hits = 0;
    const unsub = s.subscribe(() => {
      hits += 1;
    });
    s.set({ count: 1 });
    assert.equal(s.get().count, 1);
    assert.equal(s.get().label, "a");
    assert.equal(hits, 1);
    unsub();
    s.set({ count: 2 });
    assert.equal(hits, 1);

    assert.equal(normalizeTutorialStatus(0), 0);
    assert.equal(normalizeTutorialStatus(2), 2);
    assert.equal(normalizeTutorialStatus(99), 0);
    assert.equal(mergeTutorialStatus(1, 2), 2);
    assert.equal(mergeTutorialStatus(2, 1), 2); // monotonic
    assert.ok(clampSidebarWidth(10) >= 180 && clampSidebarWidth(9999) <= 600);

    const ag = { key: "h1/hc:1", deviceId: "h1", name: "coder", title: "Fix tests", where: "repo" } as Agent;
    assert.equal(agentTitle(ag), "coder");
    assert.equal(agentTitle({ ...ag, name: "" }), "Fix tests");
    assert.equal(agentSpace(ag), "repo");
    assert.ok(spacedTitle(ag).includes("coder"));

    // FocusFlipTracker warns only once threshold reached within window and throttles repeat warns.
    const fft = new FocusFlipTracker();
    let warned = 0;
    for (let i = 0; i < 10; i += 1) {
      if (fft.recordBlurOrFlip(10_000 + i * 100)) warned += 1;
    }
    assert.equal(warned, 1);
    assert.equal(fft.recentCount(10_900), 10);

    // computeFrameStats exact frame classification & empty safety.
    assert.equal(computeFrameStats([]).frames, 0);
    const stats = computeFrameStats([16.6, 16.7, 26, 40, 120, NaN, -5]);
    assert.equal(stats.frames, 5);
    assert.equal(stats.droppedFrames, 3); // > 25ms: 26, 40, 120
    assert.equal(stats.jankFrames, 2); // > 33.4ms: 40, 120
    assert.equal(stats.severeFreezeFrames, 1); // >= 100ms: 120
    assert.equal(stats.frameMaxMs, 120);

    // isWindowDragTarget respects deep/true/false and blocks clicks inside interactive controls.
    const el = (tagName: string, attrs: Record<string, string | null> = {}) => ({
      tagName,
      getAttribute: (k: string) => attrs[k] ?? null,
      hasAttribute: (k: string) => Object.hasOwn(attrs, k) && attrs[k] !== null,
    });
    assert.equal(isWindowDragTarget([]), false);
    assert.equal(isWindowDragTarget([el("DIV", { "data-tauri-drag-region": "" })]), true);
    assert.equal(isWindowDragTarget([el("SPAN"), el("DIV", { "data-tauri-drag-region": "" })]), false);
    assert.equal(isWindowDragTarget([el("SPAN"), el("DIV", { "data-tauri-drag-region": "deep" })]), true);
    assert.equal(isWindowDragTarget([el("SPAN"), el("BUTTON"), el("DIV", { "data-tauri-drag-region": "deep" })]), false);
    assert.equal(isWindowDragTarget([el("DIV", { "data-tauri-drag-region": "false" }), el("DIV", { "data-tauri-drag-region": "deep" })]), false);

    // layout tierFor exact breakpoint boundaries.
    assert.equal(tierFor(BP.mobile - 1), "mobile");
    assert.equal(tierFor(BP.mobile), "rail");
    assert.equal(tierFor(BP.rail - 1), "rail");
    assert.equal(tierFor(BP.rail), "regular");
    assert.equal(tierFor(BP.wide - 1), "regular");
    assert.equal(tierFor(BP.wide), "wide");

    // modelErrorText classifies all major HTTP/network/rate-limit errors cleanly.
    assert.equal(modelErrorText("").title, "没有回话");
    assert.ok(modelErrorText("HTTP 401 unauthorized").title.includes("密钥"));
    assert.ok(modelErrorText("HTTP 404 model_not_found").title.includes("模型名"));
    assert.ok(modelErrorText("HTTP 429 rate_limit exceeded").title.includes("限流"));
    assert.ok(modelErrorText("HTTP 502 bad gateway").title.includes("出错"));
    assert.ok(modelErrorText("request timed out").title.includes("太久"));
    assert.ok(modelErrorText("ECONNREFUSED").title.includes("连不上"));
    assert.ok(modelErrorText("HTTP 400 bad request").title.includes("不接受"));

    // assistant store: plugins, unread tracking & frame routing.
    assert.deepEqual(resolveAssistantPlugins({ browser: true, herdr: false }), {
      herdr: false,
      uniflo: true,
      browser: true,
      workspace: false,
      webfetch: false,
      webhooks: false,
    });
    const prevAssistant = assistantStore.get();
    try {
      setAssistantWatching(false);
      applyAssistantState({
        items: [],
        busy: false,
        ready: true,
        voice: false,
        model: "m1",
        reminders: [],
      } as never);
      const item: AssistantItem = { id: "n1", role: "notice", text: "Build done", ts: 100 } as AssistantItem;
      assert.equal(onAssistantFrame({ type: "assistant_item", item } as never), true);
      assert.equal(assistantStore.get().unread, 1);
      // Upsert existing id updates in place without duplicating.
      upsertAssistantItem({ ...item, text: "Updated" });
      assert.equal(assistantStore.get().items.length, 1);
      setAssistantWatching(true);
      assert.equal(assistantStore.get().unread, 0);
      assert.equal(onAssistantFrame({ type: "assistant_busy", busy: true, label: "Thinking" } as never), true);
      assert.equal(assistantStore.get().busyLabel, "Thinking");
      assert.equal(onAssistantFrame({ type: "pong" } as never), false);
    } finally {
      assistantStore.set(prevAssistant);
      setAssistantWatching(false);
    }
  });
});
