import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";
import { ASSISTANT_ONBOARDING_FLOW_VERSION, type UserLifecycleState } from "@herdr-pocket/protocol";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";

class MemoryStorage {
  private map = new Map<string, string>();
  get length(): number {
    return this.map.size;
  }
  clear(): void {
    this.map.clear();
  }
  getItem(key: string): string | null {
    return this.map.has(key) ? this.map.get(key)! : null;
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.map.delete(key);
  }
  setItem(key: string, value: string): void {
    this.map.set(key, String(value));
  }
}

const memStorage = new MemoryStorage();
Object.defineProperty(globalThis, "localStorage", {
  value: memStorage,
  configurable: true,
  writable: true,
});

const { liveStore, settingsStore } = await import("../src/lib/store.ts");
const { RelayError, restRequest, shouldUseNativeRelayHttpFallback } = await import("../src/lib/relay.ts");
const {
  LEGACY_RELAY_ONBOARDING_LOCAL_TOAST,
  assistantConfigStore,
  clearLocalAssistantOnboardingDismissed,
  isLegacyRelayOnboardingError,
  isLocalAssistantOnboardingDismissed,
  markLocalAssistantOnboardingDismissed,
  patchOnboardingLifecycle,
  shouldAutoOpenDesktopAssistantOnboarding,
} = await import("../src/lib/assistant.ts");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

function makePendingLifecycle(): UserLifecycleState {
  return {
    onboarding: {
      status: "pending",
      flowVersion: ASSISTANT_ONBOARDING_FLOW_VERSION,
      lastStep: "identity",
      updatedAt: 1_700_000_000_000,
    },
  };
}

describe("Issue #92: legacy relay onboarding lockout, 404 native fallback, and PluginsPane SWR", () => {
  beforeEach(() => {
    memStorage.clear();
    clearLocalAssistantOnboardingDismissed();
    settingsStore.set({ server: "https://legacy-relay.example.com" });
    liveStore.set({
      lifecycle: null,
      lifecycleServerSynced: true,
      lifecycleLegacyFallback: true,
    });
    assistantConfigStore.set({ config: null, prompts: [], loaded: true, loading: false });
  });

  afterEach(() => {
    clearLocalAssistantOnboardingDismissed();
    memStorage.clear();
  });

  test("per-server local dismissal persists normalized server keys in localStorage and suppresses auto-open on legacy relays", () => {
    const server = "https://Legacy-Relay.example.com///";
    assert.equal(isLocalAssistantOnboardingDismissed(server), false);
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: null,
        lifecycleLegacyFallback: true,
        configLoaded: true,
        legacyOnboardingCompleted: false,
        server,
      }),
      true,
    );

    markLocalAssistantOnboardingDismissed(server, "skipped");
    assert.equal(isLocalAssistantOnboardingDismissed("https://legacy-relay.example.com"), true);
    assert.equal(isLocalAssistantOnboardingDismissed("https://other-relay.example.com"), false);

    // Must immediately close/suppress even on legacy relay with onboardingCompleted === undefined/false.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: null,
        lifecycleLegacyFallback: true,
        configLoaded: true,
        legacyOnboardingCompleted: undefined,
        server: "https://legacy-relay.example.com",
      }),
      false,
    );

    // Also acts as immediate local latch before modern server echo arrives.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: makePendingLifecycle(),
        lifecycleLegacyFallback: false,
        configLoaded: true,
        server: "https://legacy-relay.example.com",
      }),
      false,
    );

    // Unrelated server must remain unaffected.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: null,
        lifecycleLegacyFallback: true,
        configLoaded: true,
        legacyOnboardingCompleted: false,
        server: "https://other-relay.example.com",
      }),
      true,
    );
  });

  test("PBT (120 runs): per-server dismissal normalization isolates distinct servers and survives trailing slashes & case", () => {
    const gen = makeGen((rng) => {
      const hostA = `relay-${rng.int(1, 500)}.example.com`;
      const hostB = `relay-${rng.int(501, 1000)}.example.com`;
      const scheme = rng.bool() ? "https://" : "http://";
      const slashes = "/".repeat(rng.int(0, 3));
      const status = rng.bool() ? ("completed" as const) : ("skipped" as const);
      return {
        value: {
          serverA: `${scheme}${hostA.toUpperCase()}${slashes}`,
          canonicalA: `${scheme}${hostA}`,
          serverB: `${scheme}${hostB}`,
          status,
        },
        children: () => [],
      };
    });

    assertProperty(
      gen,
      ({ serverA, canonicalA, serverB, status }) => {
        clearLocalAssistantOnboardingDismissed();
        markLocalAssistantOnboardingDismissed(serverA, status);
        assert.equal(isLocalAssistantOnboardingDismissed(canonicalA), true);
        assert.equal(isLocalAssistantOnboardingDismissed(serverB), false);
      },
      { name: "issue92-per-server-dismissal-isolation", runs: 120 },
    );
  });

  test("patchOnboardingLifecycle skips redundant PATCH when lifecycleLegacyFallback is already true", async () => {
    liveStore.set({ lifecycleLegacyFallback: true, lifecycleServerSynced: true, lifecycle: null });
    const origFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = (async () => {
      fetchCalls += 1;
      throw new Error("should not call fetch on known legacy relay");
    }) as typeof fetch;
    try {
      const res = await patchOnboardingLifecycle({ status: "skipped", lastStep: "identity" });
      assert.equal(res, null);
      assert.equal(fetchCalls, 0);
      assert.equal(isLocalAssistantOnboardingDismissed("https://legacy-relay.example.com"), true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  test("restRequest NEVER retries explicit HTTP 404 or 400 via native HTTP fallback", async () => {
    assert.equal(shouldUseNativeRelayHttpFallback(new RelayError("not_found", "HTTP 404", false, false, 404)), false);
    assert.equal(shouldUseNativeRelayHttpFallback({ status: 404, message: "Not Found" }), false);
    assert.equal(shouldUseNativeRelayHttpFallback({ httpStatus: 400, message: "Bad Request" }), false);
    assert.equal(shouldUseNativeRelayHttpFallback(new TypeError("Load failed")), true);

    for (const statusCode of [404, 400, 422] as const) {
      let nativeCalls = 0;
      await assert.rejects(
        restRequest("https://legacy-relay.example.com", "/v1/lifecycle/onboarding", {
          method: "PATCH",
          body: JSON.stringify({ status: "skipped" }),
          fetchImpl: async () =>
            new Response(JSON.stringify({}), {
              status: statusCode,
              headers: { "content-type": "application/json" },
            }),
          nativeRequestImpl: async () => {
            nativeCalls += 1;
            return { status: statusCode, bodyText: "{}" };
          },
        }),
        (err: unknown) => {
          assert.ok(err instanceof RelayError);
          assert.equal(err.httpStatus, statusCode);
          if (statusCode === 404) assert.equal(err.code, "not_found");
          if (statusCode === 400) assert.equal(err.code, "bad_request");
          return true;
        },
      );
      assert.equal(nativeCalls, 0, `HTTP ${statusCode} must never invoke native HTTP fallback`);
    }

    assert.equal(isLegacyRelayOnboardingError(new RelayError("not_found", "HTTP 404", false, false, 404)), true);
    assert.equal(isLegacyRelayOnboardingError(new RelayError("bad_request", "HTTP 400", false, false, 400)), true);
    assert.equal(isLegacyRelayOnboardingError(new RelayError("offline", "timeout")), false);
  });

  test("AssistantOnboardingModal wires local dismissal + legacy toast on skip/finish and skips legacy redundant writes", () => {
    const modalSrc = readFileSync(resolve(DESKTOP_ROOT, "src/components/AssistantOnboardingModal.tsx"), "utf8");
    assert.match(modalSrc, /markLocalAssistantOnboardingDismissed\(/);
    assert.match(modalSrc, /closeAssistantOnboardingModal\(/);
    assert.match(modalSrc, /LEGACY_RELAY_ONBOARDING_LOCAL_TOAST/);
    assert.equal(
      LEGACY_RELAY_ONBOARDING_LOCAL_TOAST,
      "当前中继版本较旧，引导完成状态已保存在本机，建议升级中继",
    );
    assert.match(modalSrc, /lifecycleLegacyFallback/);
    // Must cleanly fall back to animated WebP on Linux `<video onError>`.
    assert.match(modalSrc, /setVideoFailed\(true\)/);
    assert.match(modalSrc, /motion\/\$\{characterId\}\/idle\.webp/);
  });

  test("onboarding NEVER auto-opens on app launch / work view (inAssistantView: false) and ONLY opens when entering Assistant (inAssistantView: true)", () => {
    const server = "https://fresh-relay.example.com";
    const pendingLifecycle = makePendingLifecycle();

    // Launch on work view (`inAssistantView: false`): MUST stay closed on both modern and legacy relays!
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: pendingLifecycle,
        lifecycleLegacyFallback: false,
        configLoaded: true,
        server,
        inAssistantView: false,
        localDismissed: false,
      }),
      false,
    );
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: null,
        lifecycleLegacyFallback: true,
        configLoaded: true,
        legacyOnboardingCompleted: false,
        server,
        inAssistantView: false,
        localDismissed: false,
      }),
      false,
    );

    // User clicks into `助理` (`inAssistantView: true`): opens when not completed/skipped/locally dismissed.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: pendingLifecycle,
        lifecycleLegacyFallback: false,
        configLoaded: true,
        server,
        inAssistantView: true,
        localDismissed: false,
      }),
      true,
    );

    // Explicit `localDismissed: true` suppresses auto-open even inside Assistant view.
    assert.equal(
      shouldAutoOpenDesktopAssistantOnboarding({
        bootReady: true,
        hasServer: true,
        guideOpen: false,
        lifecycleServerSynced: true,
        lifecycle: pendingLifecycle,
        lifecycleLegacyFallback: false,
        configLoaded: true,
        server,
        inAssistantView: true,
        localDismissed: true,
      }),
      false,
    );
  });

  test("PluginsPane & SettingsFrame persist cefStatus/cuStatus in localStorage SWR, pre-warm on Settings open, and lock card geometry", () => {
    const pluginsSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/PluginsPane.tsx"), "utf8");
    const frameSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/SettingsFrame.tsx"), "utf8");
    assert.match(pluginsSrc, /PLUGINS_CEF_STATUS_STORAGE_KEY/);
    assert.match(pluginsSrc, /PLUGINS_CU_STATUS_STORAGE_KEY/);
    assert.match(pluginsSrc, /export function prewarmPluginsPaneStatus/);
    assert.match(pluginsSrc, /CAPABILITY_PLUGIN_AVATAR_PX\s*=\s*36/);
    assert.match(pluginsSrc, /PLUGIN_CARD_BADGE_ROW_MIN_HEIGHT_PX/);
    assert.match(pluginsSrc, /PLUGIN_CARD_FOOT_MIN_HEIGHT_PX/);
    assert.match(frameSrc, /prewarmPluginsPaneStatus/);
  });

  test("App.tsx wires inAssistantView (workbenchMode === assistant) and dismissSeq so startup never ambushes work view", () => {
    const appSrc = readFileSync(resolve(DESKTOP_ROOT, "src/App.tsx"), "utf8");
    assert.match(appSrc, /assistantOnboardingModalStore\.use\(\(s\)\s*=>\s*s\.dismissSeq\)/);
    assert.match(
      appSrc,
      /inAssistantView\s*=\s*mobileLayout\s*\?\s*tab\s*===\s*"assistant"\s*:\s*workbenchMode\s*===\s*"assistant"/,
    );
    assert.match(
      appSrc,
      /shouldAutoOpenDesktopAssistantOnboarding\(\{[\s\S]*?server,[\s\S]*?inAssistantView,/,
    );
  });
});
