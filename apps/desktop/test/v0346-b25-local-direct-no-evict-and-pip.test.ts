/**
 * Permanent Deterministic Regression Suite (`v0.3.46-beta.25` T-067 & T-068 Desktop):
 * 1. T-068a: `127.0.0.1` loopback WS is NEVER evicted on slow backend RPCs (`browser.status`,
 *    `portal.*`, `session.*`, `agent.*`, `files.*`, `spaces.*`) while open & pong-healthy,
 *    and never fails over local `browser.status` timeouts to remote cloud Relay.
 * 2. T-068b: Transient `native-udp-p2p` stall backoff recovers rapidly (`15s -> 45s -> 120s`,
 *    capped at `120s`, resetting to `15s` after sustained healthy traffic), and clears on
 *    Portal open (`nudgeDirectForPortal`) or focus/network wake while preserving strict
 *    proxy-hairpin WebRTC cooldowns.
 * 3. T-067: `pipFastStart` parallel one-shot `capturePortalFrameOnce` + `subscribePortalFrames`,
 *    plus `<SessionPortalPiP />` live-loading visual skeleton (`"正在加载实时画面…"`) for
 *    previewable `egoSpace` (`pagePreview: true`) while preserving `"EG 浏览器空间状态"` for
 *    metadata-only read-only spaces.
 */
import assert from "node:assert/strict";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  DIRECT_FROM_HOST,
  DirectCipher,
  type DirectAead,
  type RpcMethod,
} from "@herdr-pocket/protocol";
import {
  DirectLink,
  WEBRTC_LONG_SERVER_METHODS,
  WS_LONG_RPC_HEALTHY_BUFFER_BYTES,
  shouldDeferLocalLongRpcEvictionToPing,
  shouldFailoverDirectErrorToRelay,
} from "../src/lib/direct.ts";
import {
  NATIVE_UDP_STABLE_RESET_MS,
  NATIVE_UDP_TRANSIENT_STALL_BACKOFF_STEPS_MS,
  computeNativeUdpTransientStallBackoffMs,
  shouldResetNativeUdpBackoffOnRecovery,
} from "../src/lib/directNativeP2p.ts";
import {
  resolveSessionPipPlaceholderMode,
  shouldTriggerPipFastStartCapture,
  startPipStreamWithFastFirstFrame,
} from "../src/lib/pipFastStart.ts";
import { native } from "../src/lib/native.ts";
import {
  getDirectLink,
  nudgeDirectForPortal,
  startRelayLink,
  stopRelayLink,
} from "../src/lib/relay.ts";
import { liveStore, settingsStore } from "../src/lib/store.ts";

registerHooks({
  load(url, context, next) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { SessionPortalPiP } = await import("../src/components/SessionPortalPiP.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { ingestPortalStreamEvent, resetPortalClientStateForTest } = await import("../src/lib/portalClient.ts");

const nodeAead: DirectAead = {
  seal(key, nonce, plain) {
    const c = createCipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
    return Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
  },
  open(key, nonce, sealed) {
    if (sealed.length < 16) return null;
    try {
      const d = createDecipheriv("chacha20-poly1305", key, nonce, { authTagLength: 16 });
      d.setAuthTag(sealed.subarray(sealed.length - 16));
      return Buffer.concat([d.update(sealed.subarray(0, sealed.length - 16)), d.final()]);
    } catch {
      return null;
    }
  },
};

describe("v0.3.46-beta.25 T-067 & T-068 Desktop: Local Loopback Immunity, Fast UDP Recovery & PiP Fast-Start", () => {
  test("1. T-068a: 127.0.0.1 loopback NEVER evicts on slow browser.status / portal.* / session.* / agent.* / files.* / spaces.* RPCs while pong-healthy", async (t) => {
    for (const m of ["browser.status", "browser.act", "browser.run", "browser.net"] as RpcMethod[]) {
      assert.equal(WEBRTC_LONG_SERVER_METHODS.has(m), true, `${m} must be in WEBRTC_LONG_SERVER_METHODS`);
    }
    assert.equal(WEBRTC_LONG_SERVER_METHODS.has("terminal.input"), false);
    assert.equal(WEBRTC_LONG_SERVER_METHODS.has("portal.list"), false);

    // Every non-interactive backend RPC on proven-bidirectional 127.0.0.1 loopback defers to ping watchdog
    const nonInteractiveMethods: RpcMethod[] = [
      "browser.status",
      "browser.act",
      "portal.list",
      "portal.frame",
      "session.events",
      "agent.runtime",
      "files.read",
      "spaces.list",
    ];
    for (const method of nonInteractiveMethods) {
      assert.equal(
        shouldDeferLocalLongRpcEvictionToPing({
          transportKind: "ws",
          linkKind: "local",
          method,
          wsOpen: true,
          missedPongs: 0,
          bufferedBytes: 0,
          hasProvenBidirectional: true,
        }),
        true,
        `healthy 127.0.0.1 loopback must NEVER evict on slow ${method}`,
      );
    }

    // Strict boundaries remain intact: interactive input, unverified zombie, missedPongs>=2, congestion, non-local
    assert.equal(
      shouldDeferLocalLongRpcEvictionToPing({
        transportKind: "ws",
        linkKind: "local",
        method: "terminal.input",
        wsOpen: true,
        missedPongs: 0,
        bufferedBytes: 0,
        hasProvenBidirectional: true,
      }),
      false,
    );
    assert.equal(
      shouldDeferLocalLongRpcEvictionToPing({
        transportKind: "ws",
        linkKind: "local",
        method: "browser.status",
        wsOpen: true,
        missedPongs: 0,
        bufferedBytes: 0,
        hasProvenBidirectional: false,
      }),
      false,
    );
    assert.equal(
      shouldDeferLocalLongRpcEvictionToPing({
        transportKind: "ws",
        linkKind: "local",
        method: "browser.status",
        wsOpen: true,
        missedPongs: 2,
        bufferedBytes: 0,
        hasProvenBidirectional: true,
      }),
      false,
    );
    assert.equal(
      shouldDeferLocalLongRpcEvictionToPing({
        transportKind: "ws",
        linkKind: "local",
        method: "browser.status",
        wsOpen: true,
        missedPongs: 0,
        bufferedBytes: WS_LONG_RPC_HEALTHY_BUFFER_BYTES + 1,
        hasProvenBidirectional: true,
      }),
      false,
    );
    assert.equal(
      shouldFailoverDirectErrorToRelay({
        linkKind: "local",
        linkOpen: true,
        method: "browser.status",
        errCode: "timeout",
        errUncertain: true,
        safeToRetry: true,
      }),
      false,
      "open 127.0.0.1 timeout on browser.status must NEVER fail over to cloud Relay",
    );

    // Live DirectLink loopback reproduction of the 10:26:51 Beijing log incident:
    // 3 consecutive browser.status 15s timeouts on pong-healthy 127.0.0.1 MUST keep link open!
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 29, 10, 26, 0) });
    const savedWs = globalThis.WebSocket;
    const key = randomBytes(32);
    const hostId = "local-host-b25";
    let closedCount = 0;

    class LoopbackSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = LoopbackSocket.OPEN;
      binaryType = "arraybuffer";
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: (() => void) | null = null;
      onerror: (() => void) | null = null;
      private hostCipher = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);

      constructor() {
        queueMicrotask(() => {
          const w = this.hostCipher.seal(JSON.stringify({ type: "welcome", device: hostId }));
          this.onmessage?.({ data: Uint8Array.from(w).buffer });
        });
      }

      send(data: unknown): void {
        if (!(data instanceof Uint8Array)) return;
        const text = this.hostCipher.open(data);
        if (!text) return;
        const msg = JSON.parse(text) as { type?: string; id?: string; method?: string; t?: number };
        if (msg.type === "ping") {
          const p = this.hostCipher.seal(JSON.stringify({ type: "pong", t: msg.t ?? Date.now() }));
          queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(p).buffer }));
        } else if (msg.type === "rpc" && msg.method === "host.info" && msg.id) {
          const r = this.hostCipher.seal(JSON.stringify({ type: "rpc_result", id: msg.id, result: { ok: true } }));
          queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(r).buffer }));
        }
        // browser.status intentionally never replies (simulating slow host CPU spike!)
      }

      close(): void {
        this.readyState = LoopbackSocket.CLOSED;
        this.onclose?.({ code: 1000 });
      }
    }

    (globalThis as unknown as { WebSocket: typeof LoopbackSocket }).WebSocket = LoopbackSocket;
    try {
      const link = await DirectLink.open(
        hostId,
        {
          port: 7421,
          addrs: ["127.0.0.1"],
          endpoints: [{ host: "127.0.0.1", port: 7421, kind: "loopback" }],
          ticket: "tkt-local",
          key: key.toString("base64"),
          expiresAt: Date.now() + 60_000,
        },
        {
          onStream: () => {},
          onClose: () => {
            closedCount += 1;
          },
        },
        { preferLoopback: true },
      );
      assert.equal(link.linkKind, "local");

      // Prove bidirectional liveness with one fast RPC + pong
      await link.call("host.info", {}, 5_000);

      for (let i = 0; i < 3; i += 1) {
        const p = link.call("browser.status", {}, 15_000);
        clock.tick(15_050);
        await assert.rejects(() => p, /直连请求超时/);
        await flush();
        assert.equal(link.open, true, `127.0.0.1 loopback MUST stay open after browser.status timeout #${i + 1}`);
        assert.equal(link.wasEvictedForStall, false);
      }
      assert.equal(closedCount, 0);
      link.close();
    } finally {
      clock.reset();
      globalThis.WebSocket = savedWs;
    }
  });

  test("2. T-068b: transient native-udp-p2p stall backoff uses 15s->45s->120s (cap 120s), resets on healthy duration/portal-open/focus, and keeps hairpin strict", async (t) => {
    assert.deepEqual([...NATIVE_UDP_TRANSIENT_STALL_BACKOFF_STEPS_MS], [15_000, 45_000, 120_000]);
    assert.equal(computeNativeUdpTransientStallBackoffMs({ evictions: 1 }).backoffMs, 15_000);
    assert.equal(computeNativeUdpTransientStallBackoffMs({ evictions: 2 }).backoffMs, 45_000);
    assert.equal(computeNativeUdpTransientStallBackoffMs({ evictions: 3 }).backoffMs, 120_000);
    assert.equal(computeNativeUdpTransientStallBackoffMs({ evictions: 9 }).backoffMs, 120_000);

    // Sustained healthy connection resets escalation back to step 1 (15s)
    assert.deepEqual(
      computeNativeUdpTransientStallBackoffMs({
        evictions: 5,
        connectedDurationMs: NATIVE_UDP_STABLE_RESET_MS,
        hasProvenHealthyTraffic: true,
      }),
      { backoffMs: 15_000, effectiveEvictions: 1 },
    );

    // Recovery reset honors proxy-hairpin immunity!
    assert.equal(
      shouldResetNativeUdpBackoffOnRecovery({
        nativeUdpBlockedUntil: 20_000,
        hairpinBlockedUntil: 0,
        now: 10_000,
      }),
      true,
    );
    assert.equal(
      shouldResetNativeUdpBackoffOnRecovery({
        nativeUdpBlockedUntil: 20_000,
        hairpinBlockedUntil: 300_000,
        now: 10_000,
      }),
      false,
      "hairpin cooldown must remain strict",
    );

    // Live SocketClient verification: native-udp-p2p eviction recovers in 15s AND resets immediately on nudgeDirectForPortal!
    const clock = t.mock.timers;
    clock.enable({ apis: ["setTimeout", "setInterval", "Date"], now: Date.UTC(2026, 11, 29, 10, 20, 0) });
    const savedWs = globalThis.WebSocket;
    const savedWin = (globalThis as Record<string, unknown>).window;
    const savedDoc = (globalThis as Record<string, unknown>).document;
    const origAvail = native.available;
    const origOpenTcp = native.openDirectTunnel;
    const origProbeStun = native.probePhysicalStun;
    const origOpenUdp = native.openP2pUdpTunnel;

    const hostId = "host-udp-fast-recover";
    const key = randomBytes(32);
    let relayWs: FakeSocket | null = null;
    let udpBlackhole = false;
    let udpPunchCount = 0;

    class FakeSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = FakeSocket.OPEN;
      binaryType = "arraybuffer";
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      private isRelay: boolean;
      private hostCipher?: DirectCipher;

      constructor(url: string) {
        this.isRelay = url.includes("/v1/ws");
        if (this.isRelay) {
          relayWs = this;
          queueMicrotask(() => {
            this.onopen?.();
            this.onmessage?.({ data: JSON.stringify({ type: "welcome", serverVersion: "0.3.46" }) });
          });
        } else if (url.includes("/v1/direct")) {
          this.hostCipher = new DirectCipher(nodeAead, key, DIRECT_FROM_HOST);
          queueMicrotask(() => {
            const w = this.hostCipher!.seal(JSON.stringify({ type: "welcome", device: hostId }));
            this.onmessage?.({ data: Uint8Array.from(w).buffer });
          });
        }
      }

      send(data: unknown): void {
        if (this.isRelay && typeof data === "string") {
          const f = JSON.parse(data) as { type?: string; id?: string; method?: string; t?: number; params?: { sessionToken?: string; nonce?: string } };
          if (f.type === "ping") {
            queueMicrotask(() => this.onmessage?.({ data: JSON.stringify({ type: "pong", t: f.t }) }));
          } else if (f.type === "rpc" && f.id) {
            if (f.method === "direct.offer") {
              queueMicrotask(() =>
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    result: {
                      port: 7421,
                      addrs: [],
                      endpoints: [],
                      udpPunch: { port: 47422, sessionToken: "tok-udp-fast", publicEndpoints: [{ host: "198.51.100.88", port: 47422 }] },
                      ticket: "tkt-udp-fast",
                      key: key.toString("base64"),
                      expiresAt: Date.now() + 60_000,
                    },
                  }),
                }),
              );
            } else if (f.method === "direct.udp_punch") {
              udpPunchCount += 1;
              queueMicrotask(() =>
                this.onmessage?.({
                  data: JSON.stringify({
                    type: "rpc_result",
                    id: f.id,
                    result: {
                      accepted: true,
                      hostPort: 47422,
                      hostEndpoints: [{ host: "198.51.100.88", port: 47422 }],
                      sessionToken: f.params?.sessionToken ?? "tok-udp-fast",
                      nonce: f.params?.nonce ?? "0123456789abcdef",
                    },
                  }),
                }),
              );
            }
          }
          return;
        }
        if (this.hostCipher && data instanceof Uint8Array) {
          const text = this.hostCipher.open(data);
          if (!text || udpBlackhole) return;
          const msg = JSON.parse(text) as { type?: string; t?: number };
          if (msg.type === "ping") {
            const p = this.hostCipher.seal(JSON.stringify({ type: "pong", t: msg.t ?? Date.now() }));
            queueMicrotask(() => this.onmessage?.({ data: Uint8Array.from(p).buffer }));
          }
        }
      }

      close(): void {
        this.readyState = FakeSocket.CLOSED;
        this.onclose?.({ code: 1000 });
      }

      push(frame: Record<string, unknown>): void {
        this.onmessage?.({ data: JSON.stringify(frame) });
      }
    }

    native.available = () => true;
    native.openDirectTunnel = async () => { throw new Error("tcp unavailable"); };
    native.probePhysicalStun = async () => ({ probeId: "p-fast", localPort: 54100, publicEndpoints: [{ host: "203.0.113.22", port: 54100 }] });
    native.openP2pUdpTunnel = async () => ({ localPort: 54101, remoteAddr: "198.51.100.88", remotePort: 47422, endpointKind: "native-udp-p2p" });
    (globalThis as unknown as { WebSocket: typeof FakeSocket }).WebSocket = FakeSocket;
    (globalThis as Record<string, unknown>).window = { location: { protocol: "http:" }, addEventListener() {}, removeEventListener() {} };
    (globalThis as Record<string, unknown>).document = { visibilityState: "visible", hasFocus: () => true, querySelectorAll: () => [], addEventListener() {}, removeEventListener() {} };

    try {
      startRelayLink("https://pocket.example.com", "tok-udp-fast");
      await flush();
      liveStore.set({ rttMs: 20 });
      relayWs!.push({
        type: "snapshot",
        devices: [{ id: hostId, name: "StudioMac", kind: "host", platform: "darwin", online: true }],
        agents: [],
      });
      for (let i = 0; i < 6; i += 1) {
        await flush();
        clock.tick(20);
      }
      const firstUdp = getDirectLink(hostId);
      assert.ok(firstUdp?.open && firstUdp.linkKind === "native-udp-p2p");
      assert.equal(udpPunchCount, 1);

      // Evict UDP for transient stall -> enters 15s backoff
      udpBlackhole = true;
      firstUdp.evictForStall("evict");
      await flush();
      assert.equal(getDirectLink(hostId), null);

      // Opening Remote Desktop Portal (`nudgeDirectForPortal`) immediately clears transient UDP backoff & redials!
      udpBlackhole = false;
      clock.tick(500);
      assert.equal(nudgeDirectForPortal(hostId), true, "opening Portal must clear transient UDP backoff and dial immediately");
      for (let i = 0; i < 8; i += 1) {
        await flush();
        clock.tick(25);
      }
      assert.equal(udpPunchCount, 2, "native-udp-p2p must recover immediately when Portal opens instead of waiting 300s-600s");
      assert.equal(getDirectLink(hostId)?.linkKind, "native-udp-p2p");
    } finally {
      stopRelayLink();
      clock.reset();
      native.available = origAvail;
      native.openDirectTunnel = origOpenTcp;
      native.probePhysicalStun = origProbeStun;
      native.openP2pUdpTunnel = origOpenUdp;
      globalThis.WebSocket = savedWs;
      if (savedWin === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = savedWin;
      if (savedDoc === undefined) delete (globalThis as Record<string, unknown>).document;
      else (globalThis as Record<string, unknown>).document = savedDoc;
    }
  });

  test("3. T-067: pipFastStart fires parallel one-shot capture + stream subscribe, and SessionPortalPiP renders live skeleton for pagePreview while preserving EG status card for metadata-only spaces", () => {
    const calls: string[] = [];
    let unsubbed = 0;
    const stop = startPipStreamWithFastFirstFrame({
      hostId: "h1",
      portalId: "ptl-1",
      fps: 24,
      maxWidth: 960,
      quality: 58,
      allowVideoCodecs: false,
      hasCachedFrame: false,
      hasBitmapCache: false,
      subscribeFrames: (_h, _p, opts) => {
        calls.push(`sub:${opts.fps}:${opts.quality}`);
        return () => { unsubbed += 1; };
      },
      captureOnce: async (_h, _p, opts) => {
        calls.push(`cap:${opts?.maxWidth}:${opts?.quality}`);
        return null;
      },
    });
    assert.deepEqual(calls, ["cap:960:58", "sub:24:58"], "cold PiP must fire one-shot capture IN PARALLEL with stream subscribe");
    stop();
    assert.equal(unsubbed, 1);

    // Already cached frame skips redundant one-shot capture
    const warmCalls: string[] = [];
    startPipStreamWithFastFirstFrame({
      hostId: "h1",
      portalId: "ptl-1",
      fps: 24,
      maxWidth: 960,
      quality: 58,
      hasCachedFrame: true,
      subscribeFrames: () => { warmCalls.push("sub"); return () => {}; },
      captureOnce: async () => { warmCalls.push("cap"); return null; },
    });
    assert.deepEqual(warmCalls, ["sub"]);
    assert.equal(
      shouldTriggerPipFastStartCapture({ visible: true, collapsed: false, canPreview: true, hasCachedFrame: false }),
      true,
    );
    assert.equal(
      shouldTriggerPipFastStartCapture({ visible: true, collapsed: true, canPreview: true, hasCachedFrame: false }),
      false,
    );

    // Placeholder state classification + real SessionPortalPiP SSR render check
    assert.equal(
      resolveSessionPipPlaceholderMode({
        item: { kind: "window", egoSpace: { pagePreview: true, spaceName: "demo", phase: "running" } },
        canPreview: true,
        hasStreamFrame: false,
      }),
      "loading_live_preview",
    );
    assert.equal(
      resolveSessionPipPlaceholderMode({
        item: { kind: "window", egoSpace: { pagePreview: false, spaceName: "demo", phase: "idle" } },
        canPreview: false,
        hasStreamFrame: false,
      }),
      "ego_status_card",
    );
    assert.equal(
      resolveSessionPipPlaceholderMode({
        item: { kind: "window", streamError: "捕获失败", egoSpace: { pagePreview: true, spaceName: "demo", phase: "running" } },
        canPreview: true,
        hasStreamFrame: false,
      }),
      "error",
    );

    const agent = { deviceId: "h-pip", key: "h-pip/hc:1", localId: "1", source: "hc" as const, harness: "codex" as const, isShell: false, status: "working" as const, updatedAt: 1 };
    resetPortalClientStateForTest();
    settingsStore.set({ portalDisplayMode: "fan" });
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: {
          id: "ptl-ego-live",
          hostId: agent.deviceId,
          agentKey: agent.key,
          kind: "window",
          title: "EG 空间 · 实时预览",
          canInteract: false,
          egoSpace: { pagePreview: true, spaceName: "实时预览", phase: "running", activeTabTitle: "首页" },
          createdAt: 10,
          updatedAt: 10,
        },
        at: 10,
      },
      agent.deviceId,
    );
    const liveLoadingHtml = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(SessionPortalPiP, { agent, mode: "term", onExpandPortal: () => {} })),
    );
    assert.ok(liveLoadingHtml.includes("正在加载实时画面…"), "pagePreview Ego PiP loading frame #1 must show live loading skeleton");
    assert.ok(!liveLoadingHtml.includes("EG 浏览器空间状态"), "pagePreview Ego PiP must NOT appear stuck on static EG status card");

    // Metadata-only Ego space (!canPreview) cleanly keeps EG status card
    resetPortalClientStateForTest();
    ingestPortalStreamEvent(
      {
        kind: "portal_event",
        action: "opened",
        item: {
          id: "ptl-ego-meta",
          hostId: agent.deviceId,
          agentKey: agent.key,
          kind: "window",
          title: "EG 空间 · 仅状态",
          canInteract: false,
          egoSpace: { pagePreview: false, spaceName: "仅状态", phase: "idle" },
          createdAt: 11,
          updatedAt: 11,
        },
        at: 11,
      },
      agent.deviceId,
    );
    const metaOnlyHtml = renderToStaticMarkup(
      createElement(ToastProvider, null, createElement(SessionPortalPiP, { agent, mode: "term", onExpandPortal: () => {} })),
    );
    assert.ok(metaOnlyHtml.includes("EG 浏览器空间状态"), "metadata-only Ego space must preserve EG status card");
  });
});
