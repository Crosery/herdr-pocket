/**
 * Permanent regression & high-load chaos tests for Mobile Track B:
 * 1. Immediate foreground AppState -> "active" fast liveness probe & millisecond reconnect.
 * 2. High-frequency foreground/background flapping anti-storm guard (zero timer leaks).
 * 3. Weak-network priority isolation: deferring host.metrics / direct.offer / webrtc.offer
 *    during foreground recovery and active assistant sends/streaming.
 * 4. hello.appBuild resolution & wire transmission (iOS CFBundleVersion / Android versionCode / graceful fallback).
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { describe } from "node:test";
import {
  ASSISTANT_PRIORITY_RELEASE_GRACE_MS,
  FOREGROUND_RECONNECT_COOLDOWN_MS,
  FOREGROUND_RECOVERY_DEFER_MS,
  FOREGROUND_RESUME_PROBE_TIMEOUT_MS,
  SOCKET_READY_STATE,
  createMobileLinkPriorityController,
} from "../src/lib/mobileLinkPriority.ts";
import { createMobileHeartbeatPolicy } from "../src/lib/netResilience.ts";
import { shouldPollHostMetrics } from "../src/lib/hostMetricsFormat.ts";

const nodeModuleSpec = "node:module";
const { registerHooks: registerProtocolHook } = (await import(nodeModuleSpec)) as {
  registerHooks: (hooks: {
    resolve: (
      id: string,
      ctx: { parentURL?: string },
      next: (id: string, ctx: { parentURL?: string }) => { url: string; shortCircuit?: boolean },
    ) => { url: string; shortCircuit?: boolean };
  }) => { deregister: () => void };
};
const protocolEntryUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
const protoHook = registerProtocolHook({
  resolve(id, ctx, next) {
    if (id === "@herdr-pocket/protocol") return { url: protocolEntryUrl, shortCircuit: true };
    return next(id, ctx);
  },
});
const { resolveAppBuild } = (await import("../src/lib/updateChannel.ts")) as typeof import("../src/lib/updateChannel.ts");
protoHook.deregister();

interface FakeTimerEntry {
  id: number;
  at: number;
  fn: () => void;
  cleared: boolean;
}

function createVirtualClock(startMs = 10_000) {
  let currentMs = startMs;
  let seq = 1;
  const timers: FakeTimerEntry[] = [];

  const setTimeoutFn = (fn: () => void, ms: number) => {
    const entry: FakeTimerEntry = {
      id: seq++,
      at: currentMs + Math.max(0, ms),
      fn,
      cleared: false,
    };
    timers.push(entry);
    return entry.id as unknown as ReturnType<typeof setTimeout>;
  };

  const clearTimeoutFn = (id: ReturnType<typeof setTimeout>) => {
    const found = timers.find((t) => t.id === (id as unknown as number));
    if (found) found.cleared = true;
  };

  const advanceBy = (deltaMs: number) => {
    const target = currentMs + Math.max(0, deltaMs);
    while (true) {
      let nextIdx = -1;
      let earliest = Infinity;
      for (let i = 0; i < timers.length; i += 1) {
        const t = timers[i]!;
        if (!t.cleared && t.at <= target && t.at < earliest) {
          earliest = t.at;
          nextIdx = i;
        }
      }
      if (nextIdx < 0) break;
      const item = timers[nextIdx]!;
      item.cleared = true;
      currentMs = item.at;
      item.fn();
    }
    currentMs = target;
  };

  return {
    now: () => currentMs,
    setTimeoutFn,
    clearTimeoutFn,
    advanceBy,
    activeTimerCount: () => timers.filter((t) => !t.cleared).length,
  };
}

describe("Track B: Mobile foreground instant reconnect, anti-storm flapping & priority isolation", () => {
  test("AppState -> active triggers fast 1.5s liveness probe on OPEN sockets and 0ms reconnect on CLOSED/stale-CONNECTING sockets", () => {
    const clock = createVirtualClock();
    const priority = createMobileLinkPriorityController({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    let pings = 0;
    let deadEvents = 0;
    const hb = createMobileHeartbeatPolicy({
      pongWaitMs: 9_000,
      maxMissedPongs: 2,
      sendPing: () => {
        pings += 1;
        return true;
      },
      onDead: () => {
        deadEvents += 1;
      },
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    // 1. Healthy socket returns from background -> probe_fast fires -> inbound pong cancels probe in 60ms -> 0 disconnects!
    priority.onSocketConnecting();
    priority.onSocketOpen();
    priority.onSocketWelcome();
    clock.advanceBy(FOREGROUND_RECOVERY_DEFER_MS);
    assert.equal(priority.shouldDeferBackgroundProbe("direct"), false);

    assert.equal(priority.onAppStateChange("background", SOCKET_READY_STATE.OPEN).kind, "suspend");
    const openResume = priority.onAppStateChange("active", SOCKET_READY_STATE.OPEN);
    assert.deepEqual(openResume, { kind: "probe_fast", timeoutMs: FOREGROUND_RESUME_PROBE_TIMEOUT_MS });
    assert.equal(openResume.kind, "probe_fast");
    assert.equal(priority.getSnapshot().recoveryPhase, "probing");
    assert.equal(priority.shouldDeferBackgroundProbe("direct"), true);
    assert.equal(priority.shouldDeferRpcMethod("host.metrics"), true);
    assert.equal(priority.shouldDeferRpcMethod("webrtc.offer"), true);
    assert.equal(priority.shouldDeferRpcMethod("terminal.input"), false, "interactive RPCs must NEVER defer");

    hb.probeFast(openResume.kind === "probe_fast" ? openResume.timeoutMs : FOREGROUND_RESUME_PROBE_TIMEOUT_MS);
    assert.equal(pings, 1);
    clock.advanceBy(60);
    hb.onInboundActivity();
    priority.onInboundActivity();
    assert.equal(priority.getSnapshot().recoveryPhase, "stabilizing");
    clock.advanceBy(FOREGROUND_RESUME_PROBE_TIMEOUT_MS);
    assert.equal(deadEvents, 0, "live socket answering probe must never disconnect");
    assert.equal(priority.getSnapshot().recoveryPhase, "ready");
    assert.equal(priority.shouldDeferBackgroundProbe("direct"), false);

    // 2. Half-open silent dead cellular socket returns from background -> detected in 1.5s (not 18s!)
    priority.onAppStateChange("background", SOCKET_READY_STATE.OPEN);
    const deadResume = priority.onAppStateChange("active", SOCKET_READY_STATE.OPEN);
    assert.equal(deadResume.kind, "probe_fast");
    hb.probeFast(FOREGROUND_RESUME_PROBE_TIMEOUT_MS);
    clock.advanceBy(FOREGROUND_RESUME_PROBE_TIMEOUT_MS - 1);
    assert.equal(deadEvents, 0);
    clock.advanceBy(1);
    assert.equal(deadEvents, 1, "silent half-open socket must trigger immediate reconnect at 1.5s deadline");

    // 3. Socket already CLOSED on resume -> 0ms reconnect_now!
    clock.advanceBy(FOREGROUND_RECONNECT_COOLDOWN_MS);
    priority.onAppStateChange("background", SOCKET_READY_STATE.CLOSED);
    const closedResume = priority.onAppStateChange("active", SOCKET_READY_STATE.CLOSED);
    assert.equal(closedResume.kind, "reconnect_now");

    // 4. Socket stuck in pre-background CONNECTING handshake -> stale epoch detected deterministically -> reconnect_now!
    clock.advanceBy(FOREGROUND_RECONNECT_COOLDOWN_MS);
    priority.onSocketConnecting();
    priority.onAppStateChange("background", SOCKET_READY_STATE.CONNECTING);
    const staleConnectingResume = priority.onAppStateChange("active", SOCKET_READY_STATE.CONNECTING);
    assert.equal(staleConnectingResume.kind, "reconnect_now");

    priority.dispose();
    assert.equal(clock.activeTimerCount(), 0);
  });

  test("STRESS: 200 rapid background<->active flapping cycles coalesce reconnects without storming or leaking timers", () => {
    const clock = createVirtualClock();
    const priority = createMobileLinkPriorityController({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    let immediateReconnects = 0;
    let deferredReconnects = 0;
    let ignoredOpenDuplicates = 0;

    for (let i = 0; i < 200; i += 1) {
      priority.onAppStateChange("background", SOCKET_READY_STATE.CLOSED);
      clock.advanceBy(20);
      const act = priority.onAppStateChange("active", SOCKET_READY_STATE.CLOSED);
      if (act.kind === "reconnect_now") immediateReconnects += 1;
      else if (act.kind === "defer_reconnect") deferredReconnects += 1;

      // Duplicate active notification while socket is OPEN must be cleanly ignored
      const dupOpen = priority.onAppStateChange("active", SOCKET_READY_STATE.OPEN);
      if (dupOpen.kind === "ignore") ignoredOpenDuplicates += 1;
      // Duplicate active notification while socket is still CLOSED within cooldown stays deferred (0 storm)
      const dupClosed = priority.onAppStateChange("active", SOCKET_READY_STATE.CLOSED);
      assert.equal(dupClosed.kind, "defer_reconnect");
      clock.advanceBy(20);
    }

    // 200 cycles × 40ms = 8,000ms total; with 400ms cooldown floor, immediate reconnects stay bounded (<= 22, never 200!)
    assert.equal(ignoredOpenDuplicates, 200);
    assert.ok(immediateReconnects >= 15 && immediateReconnects <= 25, `expected bounded reconnects, got ${immediateReconnects}`);
    assert.ok(deferredReconnects >= 170, `expected anti-storm deferral on rapid flaps, got ${deferredReconnects}`);

    // Once a replacement socket opens cleanly, a subsequent real drop recovers immediately at 0ms
    priority.onSocketOpen();
    const afterOpenDrop = priority.onAppStateChange("active", SOCKET_READY_STATE.CLOSED);
    assert.equal(afterOpenDrop.kind, "reconnect_now");

    priority.dispose();
    assert.equal(clock.activeTimerCount(), 0, "dispose must clear every scheduled timer");
  });

  test("defers host.metrics & direct/WebRTC probes while assistant sends/streams and resumes cleanly after release grace", () => {
    const clock = createVirtualClock();
    const priority = createMobileLinkPriorityController({
      now: clock.now,
      setTimeoutFn: clock.setTimeoutFn,
      clearTimeoutFn: clock.clearTimeoutFn,
    });

    let wakeCount = 0;
    const unsub = priority.subscribe((snap) => {
      if (!snap.deferringBackgroundProbes) wakeCount += 1;
    });

    assert.equal(priority.shouldDeferBackgroundProbe("host.metrics"), false);
    assert.equal(
      shouldPollHostMetrics({ visible: true, hostOnline: true, unsupported: false, paused: false }),
      true,
    );

    // User presses Send -> pending send engages priority immediately
    priority.setAssistantActivity({ pendingSendCount: 1, busy: true, streaming: false });
    assert.equal(priority.isAssistantPriorityActive(), true);
    assert.equal(priority.shouldDeferBackgroundProbe("host.metrics"), true);
    assert.equal(priority.shouldDeferBackgroundProbe("webrtc.offer"), true);
    assert.equal(
      shouldPollHostMetrics({
        visible: true,
        hostOnline: true,
        unsupported: false,
        paused: priority.shouldDeferBackgroundProbe("host.metrics"),
      }),
      false,
    );

    // HTTP POST settles while assistant stream is still receiving tokens -> stays deferred!
    priority.setAssistantActivity({ pendingSendCount: 0, busy: true, streaming: true });
    assert.equal(priority.shouldDeferBackgroundProbe("direct"), true);

    // Stream completes -> brief release grace prevents immediate probe collision, then wakes cleanly!
    priority.setAssistantActivity({ pendingSendCount: 0, busy: false, streaming: false });
    assert.equal(priority.shouldDeferBackgroundProbe("host.metrics"), true, "grace hold keeps trailing frames clean");
    clock.advanceBy(ASSISTANT_PRIORITY_RELEASE_GRACE_MS);
    assert.equal(priority.shouldDeferBackgroundProbe("host.metrics"), false);
    assert.equal(priority.shouldDeferBackgroundProbe("direct"), false);
    assert.ok(wakeCount >= 1, "listeners must wake when priority clears");

    unsub();
    priority.dispose();
  });

  test("resolveAppBuild resolves iOS CFBundleVersion, Android versionCode, Expo fallbacks, and gracefully returns undefined in web/test runtimes", () => {
    assert.equal(resolveAppBuild({ nativeBuild: "304601", platformOs: "ios" }), "304601");
    assert.equal(resolveAppBuild({ nativeBuild: 304601, platformOs: "android" }), "304601");
    assert.equal(
      resolveAppBuild({ nativeBuild: null, expoNativeBuild: "304602", iosBuildNumber: "304599", platformOs: "ios" }),
      "304602",
    );
    assert.equal(
      resolveAppBuild({ nativeBuild: null, iosBuildNumber: "304601", androidVersionCode: 304500, platformOs: "ios" }),
      "304601",
    );
    assert.equal(
      resolveAppBuild({ nativeBuild: null, iosBuildNumber: "304500", androidVersionCode: 304601, platformOs: "android" }),
      "304601",
    );
    // Web / unit-test runtime with zero native build metadata degrades cleanly to undefined
    assert.equal(resolveAppBuild({ nativeBuild: null, expoNativeBuild: null, platformOs: "web" }), undefined);
    assert.equal(resolveAppBuild({ nativeBuild: "   ", androidVersionCode: 0 }), undefined);
  });
});

describe("Track B: Real SocketLink integration — hello.appBuild, foreground probe & host.metrics/direct deferral", () => {
  test("SocketLink sends hello.appBuild, catches silent half-open foreground sockets quickly, and yields host.metrics/direct.offer while assistant is streaming", async () => {
    const modSpec = "node:module";
    const fsSpec = "node:fs";
    const pathSpec = "node:path";
    const urlSpec = "node:url";
    const { createRequire, registerHooks } = (await import(modSpec)) as {
      createRequire: (p: string) => (id: string) => unknown;
      registerHooks: (hooks: Record<string, unknown>) => { deregister: () => void };
    };
    const { existsSync, readFileSync: readFs, statSync } = (await import(fsSpec)) as {
      existsSync: (p: string) => boolean;
      readFileSync: (p: string, enc: string) => string;
      statSync: (p: string) => { isFile: () => boolean };
    };
    const pathMod = (await import(pathSpec)) as { join: (...p: string[]) => string; resolve: (...p: string[]) => string };
    const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

    const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
    const repoRoot = pathMod.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

    const resolveTs = () => {
      const roots = [repoRoot];
      try {
        const dotGit = pathMod.resolve(repoRoot, ".git");
        if (existsSync(dotGit) && statSync(dotGit).isFile()) {
          const m = /^gitdir:\s*(.+)$/m.exec(readFs(dotGit, "utf8"));
          if (m?.[1]) {
            const gitDir = pathMod.resolve(repoRoot, m[1].trim());
            const commonDir = pathMod.join(gitDir, "commondir");
            const mainRoot = existsSync(commonDir)
              ? pathMod.resolve(gitDir, readFs(commonDir, "utf8").trim(), "..")
              : pathMod.resolve(gitDir, "..", "..", "..");
            if (mainRoot !== repoRoot) roots.push(mainRoot);
          }
        }
      } catch {
        // ignore
      }
      for (const root of roots) {
        for (const rel of ["apps/mobile/package.json", "package.json"]) {
          const pkgPath = pathMod.resolve(root, rel);
          if (!existsSync(pkgPath)) continue;
          try {
            return createRequire(pkgPath)("typescript") as {
              transpileModule: (
                input: string,
                opts: { fileName: string; compilerOptions: Record<string, unknown> },
              ) => { outputText: string };
              ModuleKind: { ESNext: number };
              ScriptTarget: { ES2022: number };
            };
          } catch {
            // next
          }
        }
      }
      return null;
    };
    const tsCompiler = resolveTs();

    const appStateListeners = new Set<(s: string) => void>();
    const g = globalThis as Record<string, unknown>;
    const appStateHolder = {
      currentState: "active",
      listeners: appStateListeners,
      emit(next: string) {
        appStateHolder.currentState = next;
        for (const fn of [...appStateListeners]) fn(next);
      },
    };
    g.__hpTrackBAppState = appStateHolder;
    g.__hpTrackBNativeBuild = "304601";

    const virtualModules = new Map<string, string>([
      ["@react-native-async-storage/async-storage", `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`],
      [
        "react-native",
        `
          const holder = globalThis.__hpTrackBAppState;
          export const Platform = { OS: "ios", Version: "18.0", constants: {} };
          export const Linking = { openURL: async () => true, canOpenURL: async () => true };
          export const PermissionsAndroid = { PERMISSIONS: { RECORD_AUDIO: "RECORD_AUDIO" }, RESULTS: { GRANTED: "granted" }, request: async () => "granted" };
          export const AppState = {
            get currentState() { return holder.currentState; },
            addEventListener(_evt, fn) { holder.listeners.add(fn); return { remove() { holder.listeners.delete(fn); } }; },
          };
        `,
      ],
      ["expo-constants", `export default { expoConfig: { version: "0.3.46", ios: { buildNumber: "304601" } } };`],
      ["expo-secure-store", `export async function getItemAsync() { return null; } export async function setItemAsync() {} export async function deleteItemAsync() {}`],
      ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } }; export function useFocusEffect() {}`],
      ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t }; export function makeMutable(v) { return { value: v }; } export function withTiming(v) { return v; }`],
      ["@noble/ciphers/chacha.js", `export function chacha20poly1305() { return { encrypt: (b) => b, decrypt: (b) => b }; }`],
      [
        "zustand",
        `
          function createImpl(initializer) {
            let state;
            const listeners = new Set();
            const getState = () => state;
            const setState = (partial, replace) => {
              const next = typeof partial === "function" ? partial(state) : partial;
              if (next === state) return;
              state = replace ? next : Object.assign({}, state, next);
              for (const l of listeners) l(state);
            };
            const subscribe = (l) => { listeners.add(l); return () => listeners.delete(l); };
            const api = { getState, setState, subscribe };
            state = initializer(setState, getState, api);
            const useStore = (selector) => (typeof selector === "function" ? selector(state) : state);
            Object.assign(useStore, api);
            return useStore;
          }
          export function create(initializer) { return typeof initializer === "function" ? createImpl(initializer) : createImpl; }
        `,
      ],
      [
        "zustand/middleware",
        `
          export function createJSONStorage(getStorage) {
            return {
              getItem: async (n) => { const r = await getStorage().getItem(n); return r ? JSON.parse(r) : null; },
              setItem: async (n, v) => { await getStorage().setItem(n, JSON.stringify(v)); },
              removeItem: async (n) => { await getStorage().removeItem(n); },
            };
          }
          export function persist(initializer) { return (set, get, api) => initializer(set, get, api); }
        `,
      ],
    ]);

    const hooks = registerHooks({
      resolve(
        specifier: string,
        context: { parentURL?: string },
        nextResolve: (s: string, c: { parentURL?: string }) => { url: string; shortCircuit?: boolean },
      ) {
        if (specifier === "@herdr-pocket/protocol") return { url: protoUrl, shortCircuit: true };
        if (specifier.endsWith("modules/pocket-native")) return { url: "virtual-tb:pocket-native", shortCircuit: true };
        if (virtualModules.has(specifier)) return { url: `virtual-tb:${specifier}`, shortCircuit: true };
        if (
          (specifier.startsWith("./") || specifier.startsWith("../")) &&
          !/\.[a-z0-9]+$/i.test(specifier) &&
          context.parentURL
        ) {
          const base = new URL(specifier, context.parentURL);
          for (const ext of [".ts", ".tsx"]) {
            const candidate = new URL(base.href + ext);
            if (existsSync(fileURLToPath(candidate))) {
              return nextResolve(candidate.href, context);
            }
          }
        }
        return nextResolve(specifier, context);
      },
      load(
        url: string,
        context: Record<string, unknown>,
        nextLoad: (u: string, c: Record<string, unknown>) => { format: string; source: string; shortCircuit?: boolean },
      ) {
        if (url === "virtual-tb:pocket-native") {
          return {
            format: "module",
            source: `export const PocketNative = { appVersion: () => "0.3.46", appBuild: () => globalThis.__hpTrackBNativeBuild };`,
            shortCircuit: true,
          };
        }
        if (url.startsWith("virtual-tb:")) {
          return { format: "module", source: virtualModules.get(url.slice("virtual-tb:".length))!, shortCircuit: true };
        }
        if (tsCompiler && url.startsWith("file://") && !url.includes("/node_modules/")) {
          const clean = url.split("?")[0]!.split("#")[0]!;
          if (clean.endsWith(".ts") || clean.endsWith(".tsx")) {
            const fsPath = fileURLToPath(new URL(clean));
            const out = tsCompiler.transpileModule(readFs(fsPath, "utf8"), {
              fileName: fsPath,
              compilerOptions: { module: tsCompiler.ModuleKind.ESNext, target: tsCompiler.ScriptTarget.ES2022 },
            });
            return { format: "module", source: out.outputText, shortCircuit: true };
          }
        }
        return nextLoad(url, context);
      },
    });

    const createdSockets: FakeMobileWs[] = [];
    const sentFrames: Array<{ socketIdx: number; frame: Record<string, unknown> }> = [];

    class FakeMobileWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeMobileWs.CONNECTING;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code: number; reason: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      readonly idx: number;
      constructor(_url: string) {
        this.idx = createdSockets.length;
        createdSockets.push(this);
      }
      openNow() {
        this.readyState = FakeMobileWs.OPEN;
        this.onopen?.();
      }
      deliver(frame: Record<string, unknown>) {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
      send(raw: string) {
        sentFrames.push({ socketIdx: this.idx, frame: JSON.parse(raw) as Record<string, unknown> });
      }
      close() {
        this.readyState = FakeMobileWs.CLOSED;
      }
    }

    const prevWs = globalThis.WebSocket;
    const prevFetch = globalThis.fetch;
    Object.assign(globalThis, {
      WebSocket: FakeMobileWs,
      fetch: async () => new Response(JSON.stringify({}), { status: 200 }),
    });

    try {
      const relaySpec = "../src/lib/relay.ts?trackb=1";
      const relayMod = (await import(relaySpec)) as typeof import("../src/lib/relay.ts");
      const priorityMod = (await import("../src/lib/mobileLinkPriority.ts")) as typeof import("../src/lib/mobileLinkPriority.ts");

      relayMod.startLink("https://pocket.example.com", "tok_test_1");
      assert.equal(createdSockets.length, 1);
      const ws0 = createdSockets[0]!;
      ws0.openNow();

      // 1. Verify hello frame includes BOTH appVersion AND appBuild
      const helloEntry = sentFrames.find((x) => x.socketIdx === 0 && x.frame.type === "hello");
      assert.ok(helloEntry, "expected hello frame on socket open");
      assert.equal(helloEntry.frame.appVersion, "0.3.46");
      assert.equal(helloEntry.frame.appBuild, "304601");

      // Deliver welcome + snapshot with an online host
      ws0.deliver({
        type: "welcome",
        version: 1,
        seq: 1,
        device: { id: "v1", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
      });
      ws0.deliver({
        type: "snapshot",
        seq: 2,
        devices: [
          { id: "v1", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1 },
          { id: "h1", name: "Mac", kind: "host", online: true, createdAt: 1, lastSeenAt: 1 },
        ],
        agents: [],
      });

      // 2. During foreground recovery stabilization, direct.offer / webrtc.offer MUST be deferred!
      const directOffersDuringStabilize = sentFrames.filter(
        (x) => x.frame.type === "rpc" && (x.frame.method === "direct.offer" || x.frame.method === "webrtc.offer"),
      );
      assert.equal(
        directOffersDuringStabilize.length,
        0,
        "direct.offer / webrtc.offer must defer during post-welcome recovery stabilization",
      );

      // 3. While assistant is actively streaming, host.metrics MUST stay off the wire until assistant finishes!
      priorityMod.mobileLinkPriority.setAssistantActivity({ pendingSendCount: 1, busy: true, streaming: true });
      const metricsPromise = relayMod.call("h1", "host.metrics", {}, 4_000);
      await new Promise((r) => setTimeout(r, 40));
      const metricsWhileStreaming = sentFrames.filter(
        (x) => x.frame.type === "rpc" && x.frame.method === "host.metrics",
      );
      assert.equal(metricsWhileStreaming.length, 0, "host.metrics must stay off the wire during active assistant streaming");

      // Release assistant priority & wait for stabilization + release grace -> host.metrics dispatches cleanly!
      priorityMod.mobileLinkPriority.setAssistantActivity({ pendingSendCount: 0, busy: false, streaming: false });
      await new Promise((r) => setTimeout(r, FOREGROUND_RECOVERY_DEFER_MS + ASSISTANT_PRIORITY_RELEASE_GRACE_MS + 120));

      const metricsAfterRelease = sentFrames.find(
        (x) => x.frame.type === "rpc" && x.frame.method === "host.metrics",
      );
      assert.ok(metricsAfterRelease, "deferred host.metrics must dispatch once recovery and assistant priority clear");
      ws0.deliver({
        type: "rpc_result",
        id: String(metricsAfterRelease.frame.id),
        result: { sampledAt: Date.now(), cpu: { cores: 8 }, memory: { totalBytes: 1, usedBytes: 0, availableBytes: 1 }, disks: [], temperatures: [] },
      });
      const metricsResult = await metricsPromise;
      assert.ok(metricsResult && typeof metricsResult === "object");

      // 4. AppState background -> active on a silent half-open OPEN socket reconnects in ~1.5s (not 18s!)
      const beforePings = sentFrames.filter((x) => x.frame.type === "ping").length;
      (g.__hpTrackBAppState as { emit: (s: string) => void }).emit("background");
      (g.__hpTrackBAppState as { emit: (s: string) => void }).emit("active");
      const afterPings = sentFrames.filter((x) => x.frame.type === "ping").length;
      assert.equal(afterPings, beforePings + 1, "AppState -> active on OPEN socket must fire immediate fast liveness ping");

      // Do NOT answer the ping -> fast foreground probe triggers reconnect within ~1.6s!
      await new Promise((r) => setTimeout(r, FOREGROUND_RESUME_PROBE_TIMEOUT_MS + 150));
      assert.equal(
        createdSockets.length,
        2,
        "half-open silent socket must reconnect immediately after 1.5s foreground probe timeout",
      );

      // 5. Closing link while host.metrics is waiting in deferral gate rejects cleanly with RelayError("offline")
      priorityMod.mobileLinkPriority.setAssistantActivity({ pendingSendCount: 1, busy: true, streaming: true });
      const waitingMetrics = relayMod.call("h1", "host.metrics", {}, 5_000);
      relayMod.stopLink();
      await assert.rejects(waitingMetrics, (err: unknown) => {
        const e = err as { code?: string };
        return e?.code === "offline";
      });
    } finally {
      Object.assign(globalThis, { WebSocket: prevWs, fetch: prevFetch });
      hooks.deregister();
    }
  });

  test("devices.tsx and HostMetricsSheet.tsx subscribe to mobileLinkPriority to defer background host.metrics polling", () => {
    const devicesSrc = readFileSync(new URL("../src/app/(tabs)/devices.tsx", import.meta.url), "utf8");
    const sheetSrc = readFileSync(new URL("../src/components/HostMetricsSheet.tsx", import.meta.url), "utf8");
    assert.match(devicesSrc, /mobileLinkPriority\.subscribe/);
    assert.match(devicesSrc, /!metricsDeferred/);
    assert.match(sheetSrc, /mobileLinkPriority\.subscribe/);
    assert.match(sheetSrc, /paused:\s*metricsDeferred/);
  });
});
