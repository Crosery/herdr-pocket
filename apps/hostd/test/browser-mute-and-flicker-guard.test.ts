import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, test } from "node:test";
import vm from "node:vm";
import { WebSocketServer, type WebSocket as WsSocket } from "ws";
import type { PortalFramePayload } from "@herdr-pocket/protocol";
import {
  BACKING_ECHO_ASPECT_MISMATCH_THRESHOLD,
  CdpSession,
  MUTE_MEDIA_SCRIPT,
  buildChromiumLaunchArgs,
  shouldFilterBackingSurfaceEchoFrame,
} from "../src/portal/cdpBrowser.ts";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

/** Builds a minimal deterministic browser-like VM context to exercise MUTE_MEDIA_SCRIPT end-to-end. */
function createMockBrowserAudioEnv() {
  const docListeners = new Map<string, Array<(ev: { target: unknown }) => void>>();
  let observerCb: ((records: Array<{ addedNodes: unknown[] }>) => void) | null = null;
  const domMedia: MockMediaElement[] = [];

  class MockMediaElement {
    nodeType = 1;
    defaultMuted = false;
    muted = false;
    volume = 1;
    playCalls = 0;
    querySelectorAll() {
      return [];
    }
    play() {
      this.playCalls += 1;
      return Promise.resolve();
    }
  }

  class MockAudioContext {
    state: "running" | "suspended" | "closed" = "running";
    suspendCalls = 0;
    resumeCalls = 0;
    closeCalls = 0;
    suspend() {
      this.suspendCalls += 1;
      if (this.state !== "closed") this.state = "suspended";
      return Promise.resolve();
    }
    resume() {
      this.resumeCalls += 1;
      if (this.state !== "closed") this.state = "running";
      return Promise.resolve();
    }
    close() {
      this.closeCalls += 1;
      this.state = "closed";
      return Promise.resolve();
    }
  }

  let speechSpeakCalls = 0;
  const speechSynthesis = {
    speak(_u: unknown) {
      speechSpeakCalls += 1;
    },
  };

  class MockMutationObserver {
    constructor(cb: (records: Array<{ addedNodes: unknown[] }>) => void) {
      observerCb = cb;
    }
    observe() {}
  }

  const doc = {
    querySelectorAll(sel: string) {
      return sel.includes("audio") ? [...domMedia] : [];
    },
    addEventListener(type: string, fn: (ev: { target: unknown }) => void) {
      const list = docListeners.get(type) ?? [];
      list.push(fn);
      docListeners.set(type, list);
    },
  };

  const sandbox: Record<string, unknown> = {
    HTMLMediaElement: MockMediaElement,
    AudioContext: MockAudioContext,
    webkitAudioContext: MockAudioContext,
    MutationObserver: MockMutationObserver,
    document: doc,
    speechSynthesis,
    Promise,
    Set,
    WeakMap,
    WeakSet,
    Number,
    Boolean,
    Object,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  return {
    ctx,
    sandbox,
    MockMediaElement,
    domMedia,
    fireDocEvent(type: string, target: unknown) {
      for (const fn of docListeners.get(type) ?? []) fn({ target });
    },
    emitAddedNodes(nodes: unknown[]) {
      observerCb?.([{ addedNodes: nodes }]);
    },
    getSpeechSpeakCalls: () => speechSpeakCalls,
  };
}

describe("AI Browser airtight default mute & host-side flicker guards", () => {
  test("MUTE_MEDIA_SCRIPT silences DOM media, re-unmute attempts, detached new Audio().play(), AudioContext/webkitAudioContext, and speechSynthesis — and restores cleanly on explicit unmute", async () => {
    const env = createMockBrowserAudioEnv();
    const existingVideo = new env.MockMediaElement();
    existingVideo.volume = 0.75;
    env.domMedia.push(existingVideo);

    vm.runInContext(MUTE_MEDIA_SCRIPT, env.ctx);

    // 1. Existing DOM media muted immediately
    assert.equal(existingVideo.defaultMuted, true);
    assert.equal(existingVideo.muted, true);
    assert.equal(existingVideo.volume, 0);

    // 2. Page JS attempts to unmute + raise volume -> volumechange/play re-enforces mute
    existingVideo.muted = false;
    existingVideo.volume = 0.9;
    env.fireDocEvent("volumechange", existingVideo);
    assert.equal(existingVideo.muted, true);
    assert.equal(existingVideo.volume, 0);

    // 3. Dynamically inserted media muted via MutationObserver
    const lazyAudio = new env.MockMediaElement();
    env.emitAddedNodes([lazyAudio]);
    assert.equal(lazyAudio.muted, true);
    assert.equal(lazyAudio.volume, 0);

    // 4. Detached `new Audio()` (never added to DOM) silenced on `.play()`
    const detachedSfx = new env.MockMediaElement();
    await detachedSfx.play();
    assert.equal(detachedSfx.muted, true);
    assert.equal(detachedSfx.volume, 0);

    // 5. Web Audio AudioContext & webkitAudioContext auto-suspended & blocked from resuming while muted
    const AudioCtxCtor = env.sandbox.AudioContext as new () => {
      state: string;
      suspendCalls: number;
      resumeCalls: number;
      resume: () => Promise<void>;
      close: () => Promise<void>;
    };
    const WebkitCtxCtor = env.sandbox.webkitAudioContext as typeof AudioCtxCtor;
    const ac1 = new AudioCtxCtor();
    const ac2 = new WebkitCtxCtor();
    assert.equal(ac1.state, "suspended");
    assert.equal(ac2.state, "suspended");
    await ac1.resume();
    assert.equal(ac1.state, "suspended", "resume() while muted must keep AudioContext suspended");
    assert.equal(ac1.resumeCalls, 0);

    // 6. Web Speech API blocked while muted
    (env.sandbox.speechSynthesis as { speak: (u: unknown) => void }).speak({ text: "ping" });
    assert.equal(env.getSpeechSpeakCalls(), 0);

    // 7. Re-running MUTE_MEDIA_SCRIPT is idempotent (no double-wrap / no crash)
    vm.runInContext(MUTE_MEDIA_SCRIPT, env.ctx);

    // 8. Explicit runtime unmute restores media & resumes tracked AudioContexts cleanly
    const toggle = env.sandbox.__pocketSetAudioMuted as (muted: boolean) => void;
    toggle(false);
    assert.equal(existingVideo.muted, false);
    assert.equal(existingVideo.volume, 0.75);
    assert.equal(ac1.state, "running");
    assert.equal(ac2.state, "running");
    (env.sandbox.speechSynthesis as { speak: (u: unknown) => void }).speak({ text: "hello" });
    assert.equal(env.getSpeechSpeakCalls(), 1);

    // 9. Re-muting silences everything again
    toggle(true);
    assert.equal(existingVideo.muted, true);
    assert.equal(existingVideo.volume, 0);
    assert.equal(ac1.state, "suspended");
  });

  test("CdpSession.connect() injects main-world MUTE_MEDIA_SCRIPT + immediate Runtime.evaluate by default (including external CEF) and skips when muteAudio=false", async () => {
    for (const scenario of [
      { name: "default-managed", opts: { skipInitialNavigate: true }, expectMute: true },
      { name: "external-cef-default", opts: { skipInitialNavigate: true, skipDeviceMetricsOverride: true }, expectMute: true },
      { name: "explicit-unmute", opts: { skipInitialNavigate: true, muteAudio: false }, expectMute: false },
    ]) {
      const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
      const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
      await once(wss, "listening");
      const addr = wss.address();
      assert.ok(addr && typeof addr === "object");

      wss.on("connection", (ws: WsSocket) => {
        ws.on("message", (raw) => {
          const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> };
          if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
          seen.push({ method: msg.method, params: msg.params ?? {} });
          ws.send(JSON.stringify({ id: msg.id, result: {} }));
        });
      });

      const session = new CdpSession(`ptl-${scenario.name}`, `t-${scenario.name}`, "about:blank");
      try {
        await session.connect(`ws://127.0.0.1:${addr.port}`, scenario.opts);
        const addScriptCalls = seen.filter((c) => c.method === "Page.addScriptToEvaluateOnNewDocument");
        assert.ok(
          String(addScriptCalls[0]?.params.source ?? "").includes("Navigator.prototype"),
          `${scenario.name}: stealth script must remain the first new-document script`,
        );
        const muteDocCall = addScriptCalls.find((c) => String(c.params.source ?? "").includes("__pocketAudioMuted"));
        const muteEvalCall = seen.find(
          (c) => c.method === "Runtime.evaluate" && String(c.params.expression ?? "").includes("__pocketAudioMuted"),
        );

        if (scenario.expectMute) {
          assert.ok(muteDocCall, `${scenario.name}: must register MUTE_MEDIA_SCRIPT on new document`);
          assert.equal(
            muteDocCall.params.worldName,
            undefined,
            `${scenario.name}: MUTE_MEDIA_SCRIPT must execute in main world so AudioContext/HTMLMediaElement.prototype are wrapped`,
          );
          assert.ok(muteEvalCall, `${scenario.name}: must immediately evaluate MUTE_MEDIA_SCRIPT on already-loaded page`);
        } else {
          assert.equal(muteDocCall, undefined, `${scenario.name}: explicit muteAudio=false must skip MUTE_MEDIA_SCRIPT`);
          assert.equal(muteEvalCall, undefined, `${scenario.name}: explicit muteAudio=false must skip immediate mute eval`);
        }
      } finally {
        session.close();
        for (const peer of wss.clients) peer.terminate();
        await new Promise<void>((resolve) => wss.close(() => resolve()));
      }
    }
  });

  test("buildChromiumLaunchArgs supports forceMuteHeaded while preserving default headless mute & existing headed contract", () => {
    const base = {
      isHeadlessShell: false,
      runtimeDir: "/workspace/demo-browser-profile",
      viewportW: 1280,
      viewportH: 820,
      needsNoSandbox: false,
    };
    assert.equal(buildChromiumLaunchArgs(base).includes("--mute-audio"), true);
    assert.equal(buildChromiumLaunchArgs({ ...base, muteAudio: false }).includes("--mute-audio"), false);
    assert.equal(buildChromiumLaunchArgs({ ...base, headed: true, forceMuteHeaded: true }).includes("--mute-audio"), true);
    assert.equal(
      buildChromiumLaunchArgs({ ...base, headed: true, forceMuteHeaded: true, muteAudio: false }).includes("--mute-audio"),
      false,
    );
  });

  test("CdpSession keyboard dispatch (pressKey + holdKeys) uses pure CDP Input.dispatchKeyEvent with zero BEL/OS bell triggers", async () => {
    const dispatched: Array<Record<string, unknown>> = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    wss.on("connection", (ws: WsSocket) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string; params?: Record<string, unknown> };
        if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
        if (msg.method === "Input.dispatchKeyEvent") dispatched.push(msg.params ?? {});
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const session = new CdpSession("ptl-keys", "t-keys", "about:blank");
    try {
      await session.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true });
      await session.pressKey("ArrowRight");
      await session.holdKeys(["KeyW"], 70);
      assert.ok(dispatched.length >= 4, "expected keyDown/keyUp events");
      for (const ev of dispatched) {
        const text = typeof ev.text === "string" ? ev.text : "";
        assert.equal(text.includes("\x07"), false, "CDP key dispatch must never emit ASCII BEL");
      }
    } finally {
      session.close();
      for (const peer of wss.clients) peer.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  test("PBT (300 runs): shouldFilterBackingSurfaceEchoFrame drops sub-scale, 2x upscaled, and fullPage aspect-jump echoes while preserving genuine frames", () => {
    const gen = makeGen((rng) => {
      const viewportW = rng.int(400, 1920);
      const viewportH = rng.int(300, 1200);
      const backingScale = 2 as const;
      const viewportDpr = rng.pick([1, 1.5, 2]);
      const echoKind = rng.pick(["subscale", "upscale2x", "fullpage_tall", "fullpage_wide"] as const);
      let effDpr = viewportDpr;
      let echoW = viewportW;
      let echoH = viewportH;
      if (echoKind === "subscale") {
        effDpr = viewportDpr === 2 ? 1 : viewportDpr;
        const scale = effDpr / backingScale;
        echoW = Math.round(viewportW * scale);
        echoH = Math.round(viewportH * scale);
      } else if (echoKind === "upscale2x") {
        const upScale = viewportDpr < backingScale ? backingScale / viewportDpr : backingScale;
        echoW = Math.round(viewportW * upScale);
        echoH = Math.round(viewportH * upScale);
      } else if (echoKind === "fullpage_tall") {
        echoW = viewportW;
        echoH = Math.round(viewportH * rng.int(2, 5));
      } else {
        echoW = Math.round(viewportW * rng.int(2, 4));
        echoH = viewportH;
      }
      return {
        value: { viewportW, viewportH, viewportDpr: effDpr, backingScale, echoKind, echoW, echoH },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      (c) => {
        const dropEcho = shouldFilterBackingSurfaceEchoFrame({
          meta: { deviceWidth: c.echoW, deviceHeight: c.echoH },
          viewportW: c.viewportW,
          viewportH: c.viewportH,
          viewportDpr: c.viewportDpr,
          backingScale: c.backingScale,
          hasSharpenedJpeg: false,
          screenshotActiveCount: 1,
          awaitingPostScreenshotViewportFrame: true,
          lastCastMatchedViewport: true,
          hasExplicitViewport: true,
          managedExternally: false,
          isLoading: false,
        });
        assert.equal(
          dropEcho,
          true,
          `Expected ${c.echoKind} echo (${c.echoW}x${c.echoH}) for ${c.viewportW}x${c.viewportH}@${c.viewportDpr} to be dropped`,
        );

        const dropGenuine = shouldFilterBackingSurfaceEchoFrame({
          meta: { deviceWidth: c.viewportW, deviceHeight: c.viewportH },
          viewportW: c.viewportW,
          viewportH: c.viewportH,
          viewportDpr: c.viewportDpr,
          backingScale: c.backingScale,
          hasSharpenedJpeg: false,
          screenshotActiveCount: 1,
          awaitingPostScreenshotViewportFrame: true,
          lastCastMatchedViewport: true,
          hasExplicitViewport: true,
          managedExternally: false,
          isLoading: false,
        });
        assert.equal(dropGenuine, false, "Genuine viewport frame must NEVER be dropped");
      },
      { name: "host-backing-echo-all-classes", runs: 300 },
    );

    assert.ok(BACKING_ECHO_ASPECT_MISMATCH_THRESHOLD > 0 && BACKING_ECHO_ASPECT_MISMATCH_THRESHOLD < 0.5);
  });

  test("CdpSession.rawCdp('Page.captureScreenshot') activates echo guard and suppresses 2x / tall backing echoes", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await once(wss, "listening");
    const addr = wss.address();
    assert.ok(addr && typeof addr === "object");

    const image = (v: number) => Buffer.alloc(1024, v).toString("base64");
    const emitted: PortalFramePayload[] = [];
    let pageWs: WsSocket | null = null;
    let castSeq = 0;

    wss.on("connection", (ws: WsSocket) => {
      pageWs = ws;
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as { id?: number; method?: string };
        if (typeof msg.id !== "number" || typeof msg.method !== "string") return;
        if (msg.method === "Page.captureScreenshot") {
          // Emit both a 2x echo and a tall fullPage echo DURING rawCdp('Page.captureScreenshot')
          ws.send(
            JSON.stringify({
              method: "Page.screencastFrame",
              params: { sessionId: ++castSeq, data: image(2), metadata: { deviceWidth: 2560, deviceHeight: 1600 } },
            }),
          );
          ws.send(
            JSON.stringify({
              method: "Page.screencastFrame",
              params: { sessionId: ++castSeq, data: image(3), metadata: { deviceWidth: 1280, deviceHeight: 3400 } },
            }),
          );
          ws.send(JSON.stringify({ id: msg.id, result: { data: image(9) } }));
          return;
        }
        ws.send(JSON.stringify({ id: msg.id, result: {} }));
      });
    });

    const session = new CdpSession("ptl-rawshot", "t-rawshot", "about:blank", undefined, false, { width: 1280, height: 800, dpr: 1 }, 2);
    session.onFrame((f) => emitted.push(f));
    try {
      await session.connect(`ws://127.0.0.1:${addr.port}`, { skipInitialNavigate: true });
      // Establish proven viewport frame
      pageWs!.send(
        JSON.stringify({
          method: "Page.screencastFrame",
          params: { sessionId: ++castSeq, data: image(1), metadata: { deviceWidth: 1280, deviceHeight: 800 } },
        }),
      );
      await session.rawCdp("Runtime.evaluate", { expression: "0" });
      assert.equal(emitted.length, 1);

      await session.rawCdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: true });
      // Post-screenshot echo before recovery frame
      pageWs!.send(
        JSON.stringify({
          method: "Page.screencastFrame",
          params: { sessionId: ++castSeq, data: image(4), metadata: { deviceWidth: 640, deviceHeight: 400 } },
        }),
      );
      // Genuine recovery frame
      pageWs!.send(
        JSON.stringify({
          method: "Page.screencastFrame",
          params: { sessionId: ++castSeq, data: image(5), metadata: { deviceWidth: 1280, deviceHeight: 800 } },
        }),
      );
      await session.rawCdp("Runtime.evaluate", { expression: "0" });
      await session.rawCdp("Runtime.evaluate", { expression: "0" });

      assert.deepEqual(
        emitted.map((f) => f.rawBytes?.[0]),
        [1, 5],
        "All transient 2x, tall fullPage, and 1/4-size backing echoes around rawCdp('Page.captureScreenshot') must be dropped",
      );
    } finally {
      session.close();
      for (const peer of wss.clients) peer.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
