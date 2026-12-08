import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { describe, test } from "node:test";
import { DIRECT_FROM_HOST, DirectCipher, jsChaCha20Poly1305 } from "@herdr-pocket/protocol";
import {
  DIRECT_INDEPENDENT_FRESH_MS,
  DirectLink,
  shouldCloseDirectOnRelayHostOffline,
  shouldPreserveVerifiedDirectOnRelayHostOffline,
} from "../src/lib/direct.ts";
import { localHostIdStore } from "../src/lib/fonts.ts";
import { native } from "../src/lib/native.ts";
import {
  ingestPortalStreamEvent,
  isLocalBinaryCaptureCommandMissingError,
  isLocalBinaryCaptureSupported,
  portalStore,
  resetPortalClientStateForTest,
  subscribePortalFrames,
} from "../src/lib/portalClient.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function encodeLocalCapturePacket(status: number, meta: string, payloadBytes: Uint8Array = new Uint8Array(0)): ArrayBuffer {
  const metaBytes = new TextEncoder().encode(meta);
  const out = new Uint8Array(5 + metaBytes.byteLength + payloadBytes.byteLength);
  out[0] = status;
  new DataView(out.buffer).setUint32(1, metaBytes.byteLength, false);
  out.set(metaBytes, 5);
  out.set(payloadBytes, 5 + metaBytes.byteLength);
  return out.buffer;
}

function withFakeMacTauriEnv<T>(fn: () => Promise<T>): Promise<T> {
  const savedWindow = (globalThis as Record<string, unknown>).window;
  const savedNavDesc = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  (globalThis as Record<string, unknown>).window = {
    __TAURI_INTERNALS__: {},
    location: { protocol: "http:" },
  };
  Object.defineProperty(globalThis, "navigator", {
    value: { platform: "MacIntel", userAgent: "Macintosh" },
    configurable: true,
    writable: true,
  });
  return fn().finally(() => {
    if (savedWindow === undefined) {
      delete (globalThis as Record<string, unknown>).window;
    } else {
      (globalThis as Record<string, unknown>).window = savedWindow;
    }
    if (savedNavDesc) {
      Object.defineProperty(globalThis, "navigator", savedNavDesc);
    } else {
      delete (globalThis as Record<string, unknown>).navigator;
    }
  });
}

describe("portalClient local binary capture resilience & permission verification", () => {
  test("isLocalBinaryCaptureCommandMissingError classifies missing/unsupported commands vs transient capture errors", () => {
    assert.equal(isLocalBinaryCaptureCommandMissingError(new Error("unknown command local_portal_capture_frame")), true);
    assert.equal(isLocalBinaryCaptureCommandMissingError("Command local_portal_capture_frame not found"), true);
    assert.equal(isLocalBinaryCaptureCommandMissingError("command 'local_portal_capture_frame' not found"), true);
    assert.equal(isLocalBinaryCaptureCommandMissingError({ message: "unsupported on this build" }), true);
    assert.equal(isLocalBinaryCaptureCommandMissingError("NOT FOUND"), true);

    // Transient invoke/capture errors must NEVER poison localBinaryCaptureSupported globally
    assert.equal(isLocalBinaryCaptureCommandMissingError(new Error("window temporarily unavailable")), false);
    assert.equal(isLocalBinaryCaptureCommandMissingError("bridge busy"), false);
    assert.equal(isLocalBinaryCaptureCommandMissingError("ScreenCaptureKit timeout"), false);
    assert.equal(isLocalBinaryCaptureCommandMissingError({ message: "IPC channel stalled" }), false);
    assert.equal(isLocalBinaryCaptureCommandMissingError(null), false);
    assert.equal(isLocalBinaryCaptureCommandMissingError(undefined), false);
    assert.equal(isLocalBinaryCaptureCommandMissingError({}), false);
  });

  test("subscribePortalFrames: transient reject keeps localBinaryCaptureSupported=true, missing cmd sets false, status=2 checks permissions, status=0 clears streamError", async () => {
    const savedCapture = native.localPortalCaptureFrame;
    const savedPerms = native.getPermissions;
    const prevLocalHostId = localHostIdStore.get();

    await withFakeMacTauriEnv(async () => {
      try {
        resetPortalClientStateForTest();
        localHostIdStore.set("mac-local");

        const seedPortal = (id: string, streamError?: string) => {
          ingestPortalStreamEvent(
            {
              kind: "portal_event",
              action: "opened",
              item: {
                id,
                hostId: "mac-local",
                kind: "window",
                title: "ego lite",
                windowId: "42",
                canInteract: true,
                transportHint: "p2p",
                ...(streamError ? { streamError } : {}),
                createdAt: Date.now(),
                updatedAt: Date.now(),
              },
              at: Date.now(),
            },
            "mac-local",
          );
        };

        // 1) Transient invoke error does NOT disable global localBinaryCaptureSupported
        seedPortal("p-transient");
        native.localPortalCaptureFrame = async () => {
          throw new Error("ScreenCaptureKit transient busy");
        };
        const stop1 = subscribePortalFrames("mac-local", "p-transient", { fps: 10 });
        await sleep(30);
        assert.equal(
          isLocalBinaryCaptureSupported(),
          true,
          "transient invoke error must NOT poison global localBinaryCaptureSupported",
        );
        stop1();

        // 2) status=2 when screenRecording === "granted" emits retry copy (NO permission copy!)
        seedPortal("p-granted");
        native.getPermissions = async () => ({
          platform: "macos",
          microphone: "granted",
          accessibility: "granted",
          inputMonitoring: "granted",
          screenRecording: "granted",
          notes: [],
        });
        let callIdx = 0;
        native.localPortalCaptureFrame = async () => {
          callIdx += 1;
          if (callIdx === 1) {
            return encodeLocalCapturePacket(2, "screen_recording_denied");
          }
          return encodeLocalCapturePacket(0, "dims:800x600\nseq:5\n", new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
        };
        const stop2 = subscribePortalFrames("mac-local", "p-granted", { fps: 10 });
        await sleep(40);
        assert.equal(portalStore.get().itemsById["p-granted"]?.streamError, "窗口暂时不可捕获，正在重试");
        assert.equal(
          /屏幕录制|抓屏权限|screen_recording/i.test(portalStore.get().itemsById["p-granted"]?.streamError ?? ""),
          false,
          "granted macOS app must never receive permission prompt copy on status=2",
        );
        stop2();

        // 3) status=0 immediately clears any prior stale streamError via portal_event updated
        seedPortal("p-recover", "需开启 Herdr Pocket「屏幕录制」权限以捕获窗口画面");
        assert.ok(portalStore.get().itemsById["p-recover"]?.streamError);
        native.localPortalCaptureFrame = async () =>
          encodeLocalCapturePacket(0, "dims:1024x768\nseq:7\n", new Uint8Array([0xff, 0xd8, 0xaa, 0xff, 0xd9]));
        const stop3 = subscribePortalFrames("mac-local", "p-recover", { fps: 10 });
        await sleep(40);
        assert.equal(
          portalStore.get().itemsById["p-recover"]?.streamError,
          undefined,
          "receiving a valid status=0 frame must immediately clear stale streamError",
        );
        stop3();

        // 4) status=2 when screenRecording === "denied" still emits permission prompt copy
        seedPortal("p-denied");
        native.getPermissions = async () => ({
          platform: "macos",
          microphone: "granted",
          accessibility: "granted",
          inputMonitoring: "granted",
          screenRecording: "denied",
          notes: [],
        });
        native.localPortalCaptureFrame = async () => encodeLocalCapturePacket(2, "screen_recording_denied");
        const stop4 = subscribePortalFrames("mac-local", "p-denied", { fps: 10 });
        await sleep(40);
        assert.equal(
          portalStore.get().itemsById["p-denied"]?.streamError,
          "需开启 Herdr Pocket「屏幕录制」权限以捕获窗口画面",
        );
        stop4();

        // 5) Missing native command error DOES set localBinaryCaptureSupported = false
        seedPortal("p-missing-cmd");
        native.localPortalCaptureFrame = async () => {
          throw new Error("unknown command local_portal_capture_frame");
        };
        const stop5 = subscribePortalFrames("mac-local", "p-missing-cmd", { fps: 10 });
        await sleep(30);
        assert.equal(
          isLocalBinaryCaptureSupported(),
          false,
          "missing Tauri command must disable localBinaryCaptureSupported",
        );
        stop5();
      } finally {
        native.localPortalCaptureFrame = savedCapture;
        native.getPermissions = savedPerms;
        localHostIdStore.set(prevLocalHostId);
        resetPortalClientStateForTest();
      }
    });
  });
});

describe("direct link Relay-independent survival & legacy contract preservation", () => {
  test("shouldPreserveVerifiedDirectOnRelayHostOffline keeps healthy local/LAN/VPN/WebRTC links and rejects stale/unhealthy/closed links", () => {
    assert.equal(DIRECT_INDEPENDENT_FRESH_MS, 45_000);

    // Null/undefined and closed links are never preserved
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline(null), false);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline(undefined), false);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: false, linkKind: "local", healthy: true }), false);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: false, linkKind: "lan-p2p", healthy: true }), false);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: false, linkKind: "vpn-p2p", healthy: true }), false);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: false, linkKind: "webrtc-p2p", healthy: true }), false);

    // Open local loopback is always preserved
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "local", healthy: true }), true);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "local", healthy: false }), true);

    // Open remote direct links survive iff independently verified healthy
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "lan-p2p", healthy: true }), true);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "vpn-p2p", healthy: true }), true);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "webrtc-p2p", healthy: true }), true);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "lan-p2p", healthy: false }), false);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "vpn-p2p", healthy: false }), false);
    assert.equal(shouldPreserveVerifiedDirectOnRelayHostOffline({ open: true, linkKind: "webrtc-p2p", healthy: false }), false);

    // Legacy shouldCloseDirectOnRelayHostOffline contract remains 100% untouched
    assert.equal(shouldCloseDirectOnRelayHostOffline(null), false);
    assert.equal(shouldCloseDirectOnRelayHostOffline(undefined), false);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "local" }), false);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: false, linkKind: "local" }), true);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "lan-p2p" }), true);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "vpn-p2p" }), true);
    assert.equal(shouldCloseDirectOnRelayHostOffline({ open: true, linkKind: "webrtc-p2p" }), true);
  });

  test("DirectLink.isHealthyForRelayIndependence enforces freshness window on LAN/VPN links and open invariant on loopback", async () => {
    const savedWs = globalThis.WebSocket;
    const key = randomBytes(32);

    class MockWs {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = MockWs.OPEN;
      binaryType: BinaryType = "arraybuffer";
      bufferedAmount = 0;
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      onerror: (() => void) | null = null;
      private hostCipher = new DirectCipher(jsChaCha20Poly1305, key, DIRECT_FROM_HOST);

      constructor(_url: string) {
        queueMicrotask(() => {
          const welcome = this.hostCipher.seal(JSON.stringify({ type: "welcome" }));
          this.onmessage?.({
            data: welcome.buffer.slice(welcome.byteOffset, welcome.byteOffset + welcome.byteLength),
          });
        });
      }

      send(_data: unknown): void {}

      close(): void {
        if (this.readyState === MockWs.CLOSED) return;
        this.readyState = MockWs.CLOSED;
        this.onclose?.({ code: 1000 });
      }
    }

    try {
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = MockWs as unknown as typeof WebSocket;

      const lanLink = await DirectLink.open(
        "h-lan",
        { addrs: ["192.168.1.88"], port: 49210, ticket: "t1", key: key.toString("base64") },
        { onStream: () => {}, onClose: () => {} },
      );
      const lanOpenedAt = Date.now();
      const localLink = await DirectLink.open(
        "h-local",
        { addrs: ["127.0.0.1"], port: 49210, ticket: "t2", key: key.toString("base64") },
        { onStream: () => {}, onClose: () => {} },
        { preferLoopback: true },
      );

      assert.equal(lanLink.linkKind, "lan-p2p");
      assert.equal(lanLink.isHealthyForRelayIndependence(lanOpenedAt), true);
      assert.equal(lanLink.isHealthyForRelayIndependence(lanOpenedAt + DIRECT_INDEPENDENT_FRESH_MS - 10), true);
      assert.equal(
        lanLink.isHealthyForRelayIndependence(lanOpenedAt + DIRECT_INDEPENDENT_FRESH_MS + 50),
        false,
        "stale non-loopback direct link beyond DIRECT_INDEPENDENT_FRESH_MS must not claim relay-independent health",
      );

      assert.equal(localLink.linkKind, "local");
      assert.equal(
        localLink.isHealthyForRelayIndependence(lanOpenedAt + DIRECT_INDEPENDENT_FRESH_MS * 10),
        true,
        "open local loopback link always qualifies for relay independence",
      );

      lanLink.close();
      localLink.close();
      assert.equal(lanLink.isHealthyForRelayIndependence(lanOpenedAt), false);
      assert.equal(localLink.isHealthyForRelayIndependence(lanOpenedAt), false);
    } finally {
      (globalThis as unknown as { WebSocket: typeof WebSocket }).WebSocket = savedWs;
    }
  });
});
