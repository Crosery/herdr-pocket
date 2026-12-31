/**
 * Deterministic P0 regression suite for Mobile ms-perf P0 + HarmonyOS ArkWeb cold-start optimizations:
 * - Metro `inlineRequires: true`
 * - Lightweight `mockFlag.ts` severing cold-start static imports of 4,000+ line `mock.ts`/`mockConfig.ts`
 * - `mobileColdStart.ts` `enableFreeze(true)`, parallel `loadToken()`, and deferred non-blocking font scheduling
 * - Deduplicated `loadAssistant()` on Relay `welcome` / mock start
 * - Fine-grained primitive Zustand selectors replacing raw `useLive(s => s.devices/agents)` in persistent overlays
 * - HarmonyOS `initializeWebEngine()` prewarm & immutable Cache-Control restoring ArkWeb V8 bytecode cache
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { Agent, Device } from "../../../packages/protocol/src/index.ts";
import { createLazyMockLink, isMockServer } from "../src/lib/mockFlag.ts";
import {
  MOBILE_QUERY_STALE_TIME_MS,
  initMobileColdStart,
  scheduleDeferredMobileFonts,
} from "../src/lib/mobileColdStart.ts";
import {
  selectAgentHarnessesSignature,
  selectOnlineHostsSignature,
} from "../src/lib/mobileOnboardingSelectors.ts";

const readMobile = (rel: string) => readFileSync(new URL(`../${rel}`, import.meta.url), "utf8");
const readRepo = (rel: string) => readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");

describe("B32 Mobile ms-Perf P0 & HarmonyOS ArkWeb Acceleration", () => {
  it("enables Metro inlineRequires: true in apps/mobile/metro.config.js", () => {
    const metroSrc = readMobile("metro.config.js");
    assert.match(metroSrc, /getTransformOptions/);
    assert.match(metroSrc, /inlineRequires:\s*true/);
  });

  it("decouples cold-start runtime libs from eager static mock.ts / mockConfig.ts imports via lightweight mockFlag.ts", async () => {
    assert.equal(isMockServer("mock://demo"), true);
    assert.equal(isMockServer("mock://perf"), true);
    assert.equal(isMockServer("https://pocket.example.com"), false);
    assert.equal(isMockServer(null), false);

    // Lazy mock link forwards calls & close cleanly once loaded
    let closed = false;
    const lazyLink = createLazyMockLink(async () => ({
      call: async (_to: string, m: string) => ({ ok: true, method: m }),
      subscribe: () => () => {},
      ping: () => {},
      close: () => { closed = true; },
    }));
    const res = await lazyLink.call("h1", "host.info");
    assert.deepEqual(res, { ok: true, method: "host.info" });
    lazyLink.close();
    assert.equal(closed, true);

    const mockFlagSrc = readMobile("src/lib/mockFlag.ts");
    assert.doesNotMatch(mockFlagSrc, /from\s+["']\.\/mock(?:Config)?["']/);

    // Verify cold-start runtime `.ts` libs NEVER statically import `./mock` or `./mockConfig`
    const coldStartLibs = [
      "src/lib/relay.ts",
      "src/lib/assistant.ts",
      "src/lib/assistantConfig.ts",
      "src/lib/voice.ts",
      "src/lib/alerts.ts",
      "src/lib/teaHouse.ts",
      "src/lib/session.ts",
      "src/lib/update.ts",
      "src/lib/assistantWorkspace.ts",
      "src/lib/mobilePairingMode.ts",
    ];
    for (const rel of coldStartLibs) {
      const src = readMobile(rel);
      assert.doesNotMatch(
        src,
        /^import\s+[^\n]*from\s+["']\.\/mock(?:Config)?["']/m,
        `${rel} must not statically import mock.ts or mockConfig.ts on cold start`,
      );
    }
  });

  it("enables enableFreeze(true), parallel loadToken(), non-blocking deferred font loading, and deduplicated loadAssistant on welcome", async () => {
    assert.ok(MOBILE_QUERY_STALE_TIME_MS >= 10_000);
    const freezeCalls: boolean[] = [];
    let splashPrevented = 0;
    let tokenReads = 0;
    const boot = initMobileColdStart({
      enableFreeze: (on) => freezeCalls.push(on),
      preventSplashAutoHide: async () => { splashPrevented += 1; },
      loadToken: async () => { tokenReads += 1; return "tok-prewarmed"; },
    });
    assert.equal(boot.freezeEnabled, true);
    assert.deepEqual(freezeCalls, [true]);
    assert.equal(splashPrevented, 1);
    assert.equal(tokenReads, 1);
    assert.equal(await boot.tokenPromise, "tok-prewarmed");

    // Deferred fonts execute asynchronously (never blocking synchronous Frame 0 render)
    let fontsLoaded = 0;
    const cancelDeferred = scheduleDeferredMobileFonts(async () => { fontsLoaded += 1; });
    assert.equal(fontsLoaded, 0, "deferred fonts must not execute synchronously before first paint");
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(fontsLoaded, 1);
    cancelDeferred();

    // Relay welcome & mock start must not fire duplicate loadAssistant() alongside hydrateMobileAssistantOnWelcome
    const relaySrc = readMobile("src/lib/relay.ts");
    const welcomeBlock = relaySrc.slice(relaySrc.indexOf('case "welcome":'), relaySrc.indexOf('case "tutorial_state":'));
    assert.equal(
      welcomeBlock.includes('void assistantMod.loadAssistant();\n        void import("./assistant")'),
      false,
      "welcome must not trigger duplicate loadAssistant() alongside hydrateMobileAssistantOnWelcome",
    );
    assert.match(welcomeBlock, /hydrateMobileAssistantOnWelcome\?\.\(\)/);
  });

  it("stabilizes persistent overlay subscriptions across unrelated heartbeat mutations via primitive selectors", () => {
    const devBase: Record<string, Device> = {
      h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 100 },
      p1: { id: "p1", name: "Phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 100 },
    };
    const devHeartbeat: Record<string, Device> = {
      h1: { id: "h1", name: "MacBook", kind: "host", online: true, createdAt: 1, lastSeenAt: 999 },
      p1: { id: "p1", name: "Phone", kind: "viewer", online: false, createdAt: 1, lastSeenAt: 999 },
    };
    assert.equal(
      selectOnlineHostsSignature(devBase),
      selectOnlineHostsSignature(devHeartbeat),
      "unrelated device heartbeat/lastSeenAt mutations must produce an identical signature",
    );
    assert.equal(selectOnlineHostsSignature(devBase, false), "", "inactive quota hook returns empty string");

    const agents1: Record<string, Agent[]> = {
      h1: [{ key: "h1/a1", localId: "a1", deviceId: "h1", source: "herdr", isShell: false, harness: "codex", title: "T1", status: "working", updatedAt: 100 }],
    };
    const agents2: Record<string, Agent[]> = {
      h1: [{ key: "h1/a1", localId: "a1", deviceId: "h1", source: "herdr", isShell: false, harness: "codex", title: "T1 updated", status: "done", updatedAt: 999 }],
    };
    assert.equal(
      selectAgentHarnessesSignature(agents1),
      selectAgentHarnessesSignature(agents2),
      "agent status/preview/updatedAt heartbeats must not churn onboarding selector",
    );
  });

  it("prewarms ArkWeb engine in EntryAbility.ets and restores immutable Cache-Control for static local assets in Index.ets", () => {
    const entryAbilitySrc = readRepo(
      "apps/harmony/entry/src/main/ets/entryability/EntryAbility.ets",
    );
    assert.match(entryAbilitySrc, /import\s+\{\s*webview\s*\}\s+from\s+'@kit\.ArkWeb'/);
    assert.match(entryAbilitySrc, /webview\.WebviewController\.initializeWebEngine\(\)/);

    const indexEtsSrc = readRepo(
      "apps/harmony/entry/src/main/ets/pages/Index.ets",
    );
    assert.match(indexEtsSrc, /cacheControlForRawPath\(/);
    assert.match(indexEtsSrc, /public,\s*max-age=31536000,\s*immutable/);
    assert.doesNotMatch(indexEtsSrc, /headerKey:\s*'Cache-Control',\s*headerValue:\s*'no-cache'/);
  });
});
