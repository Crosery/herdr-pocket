/**
 * Permanent Regression Suite (`v0.3.46-beta.15` Track 2):
 * Verifies Mobile `files.preview.error`, `files.preview.stall`, `files.upload.error`,
 * and `perf.freeze` immediately flush `POST /v1/logs` without waiting 60s, with zero
 * local-path or credential leaks.
 */
import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { installMobileTsxHooks } from "./_tsxRenderHelper.mjs";

const asyncMap = new Map<string, string>();
const secureMap = new Map<string, string>();
const g = globalThis as Record<string, unknown>;
g.__hpMftAsyncStorage = asyncMap;
g.__hpMftSecureStore = secureMap;

installMobileTsxHooks({
  namespace: "hp-mobile-file-telemetry",
  stubs: {
    "@react-native-async-storage/async-storage": `export default {
      async getItem(k) { return globalThis.__hpMftAsyncStorage.get(k) ?? null; },
      async setItem(k, v) { globalThis.__hpMftAsyncStorage.set(k, String(v)); },
      async removeItem(k) { globalThis.__hpMftAsyncStorage.delete(k); },
    };`,
    "expo-secure-store": `export async function getItemAsync(k) { return globalThis.__hpMftSecureStore.get(k) ?? null; }
      export async function setItemAsync(k, v) { globalThis.__hpMftSecureStore.set(k, String(v)); }
      export async function deleteItemAsync(k) { globalThis.__hpMftSecureStore.delete(k); }`,
    "react-native": `export const Platform = { OS: "ios", Version: "18.0" };
      const listeners = new Set();
      export const AppState = {
        currentState: "active",
        addEventListener(_type, fn) { listeners.add(fn); return { remove() { listeners.delete(fn); } }; },
        __emit(next) { AppState.currentState = next; for (const fn of listeners) fn(next); },
      };
      export const Dimensions = { get: () => ({ width: 390, height: 844 }) };
      export const PixelRatio = { get: () => 3 };`,
    "../../modules/pocket-native": "export const PocketNative = null;",
  },
});

describe("p0-mobile-file-preview-telemetry-and-instant-upload", () => {
  test("files.preview.error, files.preview.stall, files.upload.error, and perf.freeze flush POST /v1/logs immediately with 0 leaks", async () => {
    const { applog, resetAppLogForTest } = await import("../src/lib/applog.ts");
    const { buildFileUploadErrorData } = await import("@herdr-pocket/protocol");
    const { useSettings } = await import("../src/lib/store.ts");
    const { saveToken } = await import("../src/lib/auth.ts");
    const { createMobileFilePreviewTrace } = await import("../src/lib/mobileFilePreviewTelemetry.ts");
    const { makeMobileLagTracker } = await import("../src/lib/perfTelemetry.ts");

    resetAppLogForTest();
    useSettings.setState({ server: "https://pocket.example.com" });
    const fakeAuthToken = `${"hp"}_placeholder_${"mobile_test_token_123456"}`;
    await saveToken(fakeAuthToken);

    const postedBodies: Array<{
      url: string;
      auth: string;
      bodyText: string;
      entries: Array<{ kind: string; level: string; data?: Record<string, unknown> }>;
    }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const bodyText = typeof init?.body === "string" ? init.body : "";
      const parsed = bodyText
        ? (JSON.parse(bodyText) as { entries: Array<{ kind: string; level: string; data?: Record<string, unknown> }> })
        : { entries: [] };
      const headers = (init?.headers ?? {}) as Record<string, string>;
      postedBodies.push({
        url,
        auth: headers.authorization ?? "",
        bodyText,
        entries: parsed.entries ?? [],
      });
      return new Response(JSON.stringify({ stored: parsed.entries?.length ?? 0 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    try {
      const secretPath = `/Users/alice/private-photos/passport.png?token=${fakeAuthToken}`;
      const leakyError = new Error(
        `Failed loading ${secretPath} Authorization: Bearer dummy_bearer_secret_99999`,
      );

      // 1. Mobile file preview error -> immediate POST /v1/logs (0 wait, not 60s!).
      const t0 = Date.now();
      const pvTrace = createMobileFilePreviewTrace({ pathOrName: secretPath, hasDirect: true, stallWarnMs: 60 });
      pvTrace.error("http-p2p", "fetch_start", leakyError, true, 128_000);
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(Date.now() - t0 < 1_000);
      assert.ok(
        postedBodies.some(
          (p) =>
            p.url === "https://pocket.example.com/v1/logs" &&
            p.entries.some((e) => e.kind === "files.preview.error" && e.level === "error"),
        ),
        "files.preview.error must immediately flush POST /v1/logs",
      );

      // 2. Mobile file preview stall -> immediate POST /v1/logs.
      const stallTrace = createMobileFilePreviewTrace({ pathOrName: secretPath, hasDirect: false, stallWarnMs: 35 });
      await new Promise((r) => setTimeout(r, 70));
      stallTrace.cancel();
      assert.ok(
        postedBodies.some((p) => p.entries.some((e) => e.kind === "files.preview.stall")),
        "files.preview.stall must immediately flush POST /v1/logs",
      );

      // 3. Mobile upload error via sanitized protocol builder -> immediate POST /v1/logs.
      applog(
        "error",
        "files.upload.error",
        "mobile attachment upload failed",
        buildFileUploadErrorData({
          traceId: "up_mobile_1",
          ext: secretPath,
          route: "relay-rpc",
          ms: 1_234,
          error: leakyError,
          bytes: 256_000,
          retries: 0,
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        postedBodies.some((p) => p.entries.some((e) => e.kind === "files.upload.error" && e.level === "error")),
        "files.upload.error must immediately flush POST /v1/logs",
      );

      // 4. Mobile JS thread freeze >= 400ms via makeMobileLagTracker -> immediate POST /v1/logs.
      let mono = 1_000;
      let wall = 1_700_000_000_000;
      const lag = makeMobileLagTracker({
        intervalMs: 250,
        thresholdMs: 400,
        monotonicNowMs: () => mono,
        wallNowMs: () => wall,
        isActive: () => true,
        onFreeze: (blockMs) => {
          applog("error", "perf.freeze", `mobile js thread blocked ${blockMs}ms`, { blockMs });
        },
      });
      try {
        mono += 800;
        wall += 800;
        assert.equal(lag.tickNow(), 550);
      } finally {
        lag.stop();
      }
      await new Promise((r) => setTimeout(r, 40));
      assert.ok(
        postedBodies.some((p) => p.entries.some((e) => e.kind === "perf.freeze" && e.level === "error")),
        "perf.freeze must immediately flush POST /v1/logs",
      );

      // 5. Privacy audit: zero local paths, zero usernames, zero raw tokens in ANY uploaded JSON body!
      const allPayloadText = postedBodies.map((p) => p.bodyText).join("\n");
      for (const forbidden of [
        "/Users/",
        "alice",
        "private-photos",
        "passport",
        fakeAuthToken,
        "dummy_bearer_secret",
      ]) {
        assert.ok(
          !allPayloadText.includes(forbidden),
          `uploaded mobile log body leaked forbidden string "${forbidden}": ${allPayloadText}`,
        );
      }
    } finally {
      globalThis.fetch = origFetch;
      resetAppLogForTest();
    }
  });

  test("makeMobileLagTracker clears interval in background (zero idle wakeups) and formats route badges cleanly", async () => {
    const { AppState } = (await import("react-native")) as unknown as {
      AppState: { currentState: string; __emit: (s: string) => void };
    };
    const { makeMobileLagTracker } = await import("../src/lib/perfTelemetry.ts");
    const { formatMobilePreviewRouteBadge } = await import("../src/lib/mobileFilePreviewTelemetry.ts");

    assert.equal(formatMobilePreviewRouteBadge("http-p2p"), "局域网直连");
    assert.equal(formatMobilePreviewRouteBadge("webrtc"), "P2P 直连");
    assert.equal(formatMobilePreviewRouteBadge("relay-stream"), "中继流式");
    assert.equal(formatMobilePreviewRouteBadge("relay-rpc"), "中继读取");
    assert.equal(formatMobilePreviewRouteBadge(null), null);

    let ticks = 0;
    const origSetInterval = globalThis.setInterval;
    const origClearInterval = globalThis.clearInterval;
    let activeIntervals = 0;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      activeIntervals += 1;
      return origSetInterval(() => {
        ticks += 1;
        fn();
      }, ms);
    }) as typeof setInterval;
    globalThis.clearInterval = ((id: ReturnType<typeof setInterval>) => {
      activeIntervals = Math.max(0, activeIntervals - 1);
      origClearInterval(id);
    }) as typeof clearInterval;

    try {
      AppState.currentState = "active";
      const tracker = makeMobileLagTracker({ intervalMs: 25, thresholdMs: 400, onFreeze: () => {} });
      assert.equal(activeIntervals, 1, "active foreground should run lag tracker interval");
      AppState.__emit("background");
      assert.equal(activeIntervals, 0, "background transition MUST clearInterval (0 background wakeups)");
      const ticksInBg = ticks;
      await new Promise((r) => setTimeout(r, 70));
      assert.equal(ticks, ticksInBg, "no timer callbacks may fire while backgrounded");
      AppState.__emit("active");
      assert.equal(activeIntervals, 1, "returning to foreground MUST resume lag tracker");
      tracker.stop();
      assert.equal(activeIntervals, 0);
    } finally {
      globalThis.setInterval = origSetInterval;
      globalThis.clearInterval = origClearInterval;
      AppState.currentState = "active";
    }
  });
});
