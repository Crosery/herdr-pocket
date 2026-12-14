import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { MobileReleaseCandidate } from "../src/lib/updateChannel.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileUpdateR8CrashGuardHooks";
async function ensureHooks(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;
  const modSpec = "node:module";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "@herdr-pocket/protocol") return nextResolve(protoUrl, context);
      return nextResolve(specifier, context);
    },
  });
}

await ensureHooks();
const updateChannel = await import("../src/lib/updateChannel.ts");

const modSpecForReq = "node:module";
const { createRequire } = (await import(modSpecForReq)) as {
  createRequire: (url: string) => (id: string) => unknown;
};
const require = createRequire(import.meta.url);

test("BUG-MOBILE-R8-WEBRTC-SIGABRT-01: consumer-rules.pro preserves org.jni_zero, J.N, org.jitsi, and manifest updater classes", () => {
  const rules = readFileSync(new URL("../modules/pocket-native/android/consumer-rules.pro", import.meta.url), "utf8");
  for (const requiredRule of [
    /^-keep class org\.webrtc\.\*\* \{ \*; \}$/m,
    /^-keep class org\.jni_zero\.\*\* \{ \*; \}$/m,
    /^-keep class J\.N \{ \*; \}$/m,
    /^-keep class org\.jitsi\.\*\* \{ \*; \}$/m,
    /^-keep class dev\.crosery\.pocket\.UpdateFileProvider \{ \*; \}$/m,
    /^-keep class dev\.crosery\.pocket\.BootReceiver \{ \*; \}$/m,
    /^-keep class dev\.crosery\.pocket\.PocketService \{ \*; \}$/m,
    /^-keep class dev\.crosery\.pocket\.PocketRtc\*\* \{ \*; \}$/m,
  ]) {
    assert.match(rules, requiredRule, `missing R8 keep rule: ${requiredRule}`);
  }
});

test("BUG-MOBILE-VIVO-CERT-01: Release workflow signs APKs with v1+v2+v3 schemes and enforces DEX JNI survival gate", () => {
  const wf = readFileSync(new URL("../../../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.match(wf, /--v1-signing-enabled true/);
  assert.match(wf, /--v2-signing-enabled true/);
  assert.match(wf, /--v3-signing-enabled true/);
  assert.match(wf, /--min-sdk-version 21/);
  assert.match(wf, /"\$zipalign" -c -P 16 4 "\$apk"/);
  assert.match(wf, /Verified using v1 scheme \(JAR signing\): true/);
  assert.match(wf, /Verified using v2 scheme \(APK Signature Scheme v2\): true/);
  assert.match(wf, /Verified using v3 scheme \(APK Signature Scheme v3\): true/);
  assert.match(wf, /Lorg\/jni_zero\/JniZero;/);
  assert.match(wf, /Lorg\/jni_zero\/GEN_JNI;/);
  assert.match(wf, /LJ\/N;/);
  assert.match(wf, /Ldev\/crosery\/pocket\/UpdateFileProvider;/);
});

test("BUG-MOBILE-UPDATE-CONFLICT-01: Android versionCode increases monotonically across betas -> stable and exceeds legacy 3026", () => {
  const plugin = require("../plugins/withAndroidBuild.js") as (cfg: { version: string; android?: { versionCode?: number } }) => {
    android?: { versionCode?: number };
  };
  const codeOf = (version: string): number => {
    const out = plugin({ version, android: {} });
    return out.android?.versionCode ?? -1;
  };

  const c26 = 3026; // historical v0.3.26 versionCode
  const c27b1 = codeOf("0.3.27-beta.1");
  const c27b2 = codeOf("0.3.27-beta.2");
  const c27b10 = codeOf("0.3.27-beta.10");
  const c27 = codeOf("0.3.27");
  const c28b1 = codeOf("0.3.28-beta.1");
  const c100 = codeOf("1.0.0");

  assert.ok(c27b1 > c26, `0.3.27-beta.1 (${c27b1}) must exceed legacy 0.3.26 (${c26})`);
  assert.ok(c27b2 > c27b1, `beta.2 (${c27b2}) must exceed beta.1 (${c27b1})`);
  assert.ok(c27b10 > c27b2, `beta.10 (${c27b10}) must exceed beta.2 (${c27b2})`);
  assert.ok(c27 > c27b10, `stable 0.3.27 (${c27}) must exceed beta.10 (${c27b10})`);
  assert.ok(c28b1 > c27, `0.3.28-beta.1 (${c28b1}) must exceed 0.3.27 (${c27})`);
  assert.ok(c100 < 2_147_483_647, `1.0.0 (${c100}) must stay well below Android Int32 max`);
  assert.throws(() => codeOf("0.3.27-beta.99"), /1\.\.98/, "prerelease >98 must throw rather than colliding with beta.98");
  assert.throws(() => codeOf("0.3.27-beta.0"), /1\.\.98/, "prerelease <1 must throw");

  // Verify scripts/set-version.mjs uses the exact same monotonic formula
  const setVerSrc = readFileSync(new URL("../../../scripts/set-version.mjs", import.meta.url), "utf8");
  assert.match(setVerSrc, /major \* 100_000_000 \+ minor \* 100_000 \+ patch \* 100 \+ preSlot/);
});

test("BUG-MOBILE-UPDATE-CONFLICT-02: Updater.kt verifies signing cert + downgrade before handoff and never throws or uses CLEAR_TASK", () => {
  const updaterKt = readFileSync(
    new URL("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/Updater.kt", import.meta.url),
    "utf8",
  );
  const moduleKt = readFileSync(
    new URL("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/PocketNativeModule.kt", import.meta.url),
    "utf8",
  );
  const serviceKt = readFileSync(
    new URL("../modules/pocket-native/android/src/main/java/dev/crosery/pocket/PocketService.kt", import.meta.url),
    "utf8",
  );
  const updateTs = readFileSync(new URL("../src/lib/update.ts", import.meta.url), "utf8");

  assert.match(updaterKt, /classifyInstallConflict/);
  assert.match(updaterKt, /signature_mismatch/);
  assert.match(updaterKt, /downgrade/);
  assert.match(updaterKt, /GET_SIGNING_CERTIFICATES/);
  assert.match(updaterKt, /ACTION_APPLICATION_DETAILS_SETTINGS/);
  assert.doesNotMatch(updaterKt, /Intent\.FLAG_ACTIVITY_CLEAR_TASK/);
  assert.match(moduleKt, /Function\("installUpdate"\)[\s\S]{0,200}try\s*\{/);
  assert.match(serviceKt, /try\s*\{\s*ContextCompat\.startForegroundService/);
  assert.match(updateTs, /r === "signature_mismatch"/);
  assert.match(updateTs, /r === "downgrade"/);
  assert.match(updateTs, /openReleaseDownloadPage/);
});

test("FEAT-MOBILE-UPDATE-OPTIN-01: Mobile auto-update reminder defaults OFF while manual checks remain available", () => {
  const storeSrc = readFileSync(new URL("../src/lib/store.ts", import.meta.url), "utf8");
  const promptSrc = readFileSync(new URL("../src/components/UpdatePrompt.tsx", import.meta.url), "utf8");
  const settingsSrc = readFileSync(new URL("../src/app/(tabs)/settings.tsx", import.meta.url), "utf8");
  const updateSrc = readFileSync(new URL("../src/lib/update.ts", import.meta.url), "utf8");

  assert.match(storeSrc, /updateAutoPrompt:\s*false/);
  assert.match(promptSrc, /autoPromptEnabled:\s*updateAutoPrompt/);
  assert.match(promptSrc, /if\s*\(!updateAutoPrompt\)\s*return;/);
  assert.match(updateSrc, /if\s*\(!s\.updateAutoPrompt\)\s*return;/);
  assert.match(settingsSrc, /AutoUpdatePromptRow/);
  assert.match(settingsSrc, /自动弹出更新提醒/);

  const stableRelease: MobileReleaseCandidate = {
    version: "0.3.27",
    url: "https://github.com/Crosery/herdr-pocket/releases/download/v0.3.27/herdr-pocket-0.3.27-android-arm64.apk",
    fileName: "herdr-pocket-0.3.27-android-arm64.apk",
    size: 110_000_000,
    page: "https://github.com/Crosery/herdr-pocket/releases/tag/v0.3.27",
    notes: "Release notes",
    prerelease: false,
    channel: "stable",
  };
  assert.equal(
    updateChannel.shouldShowMobileAutoPrompt({
      release: stableRelease,
      phase: "available",
      promptedVersion: null,
      channel: "stable",
      currentVersion: "0.3.26",
      autoPromptEnabled: false,
    }),
    false,
    "auto-update popup must stay silent when updateAutoPrompt is false (default)",
  );
  assert.equal(
    updateChannel.shouldShowMobileAutoPrompt({
      release: stableRelease,
      phase: "available",
      promptedVersion: null,
      channel: "stable",
      currentVersion: "0.3.26",
      autoPromptEnabled: true,
    }),
    true,
    "auto-update popup shows for stable release when user explicitly enables updateAutoPrompt",
  );
});

test("BUG-MOBILE-DEFENSIVE-PARSE-01: harness.ts and Settings AssistantConfigCard guard undefined payload fields", () => {
  const harnessSrc = readFileSync(new URL("../src/lib/harness.ts", import.meta.url), "utf8");
  const settingsSrc = readFileSync(new URL("../src/app/(tabs)/settings.tsx", import.meta.url), "utf8");
  assert.match(harnessSrc, /typeof harness === "string"/);
  assert.match(settingsSrc, /Array\.isArray\(config\?\.models\)/);
  assert.match(settingsSrc, /Array\.isArray\(config\?\.warnings\)/);
});

test("BUG-MOBILE-DIRECT-WS-URL-01: DirectLink.open rejects malformed port/host/ticket before calling native WebSocketModule.connect", async () => {
  const { DirectLink } = await import("../src/lib/direct.ts");
  const origWs = globalThis.WebSocket;
  const constructedUrls: string[] = [];
  (globalThis as unknown as { WebSocket: unknown }).WebSocket = class MockWs {
    constructor(url: string) {
      constructedUrls.push(url);
    }
  };
  const validKey = "CQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQkJCQk=";
  const expiresAt = Date.now() + 60_000;
  const handlers = { onStream: () => {}, onClose: () => {} };
  try {
    // Missing / invalid port must reject cleanly without ever calling new WebSocket("ws://...:undefined/...")
    await assert.rejects(
      DirectLink.open("host-1", { addrs: ["192.0.2.1"], port: undefined as unknown as number, ticket: "t1", key: validKey, expiresAt }, handlers),
      /直连参数/,
    );
    await assert.rejects(
      DirectLink.open("host-1", { addrs: ["192.0.2.1"], port: 0, ticket: "t1", key: validKey, expiresAt }, handlers),
      /直连参数/,
    );
    await assert.rejects(
      DirectLink.open("host-1", { addrs: ["192.0.2.1"], port: 70000, ticket: "t1", key: validKey, expiresAt }, handlers),
      /直连参数/,
    );
    await assert.rejects(
      DirectLink.open("host-1", { addrs: ["192.0.2.1"], port: 7421, ticket: "", key: validKey, expiresAt }, handlers),
      /直连参数/,
    );
    await assert.rejects(
      DirectLink.open("host-1", { addrs: ["192.0.2.1"], port: 7421, ticket: "t1", key: "bad", expiresAt }, handlers),
      /直连密钥/,
    );
    // Scoped / malformed host strings must be rejected in JS before reaching OkHttp
    await assert.rejects(
      DirectLink.open("host-1", { addrs: ["fe80::1%eth0", "bad host", "192.0.2.1:9999"], port: 7421, ticket: "t1", key: validKey, expiresAt }, handlers),
      /直连地址无效/,
    );
    assert.deepEqual(constructedUrls, [], "WebSocket constructor must NEVER be invoked with invalid URLs");

    // Valid default ws: port 80 must be accepted even though URL.port is "" for port 80
    const abortCtrl = new AbortController();
    const p80 = DirectLink.open(
      "host-1",
      { addrs: ["192.0.2.1"], port: 80, ticket: "t80", key: validKey, expiresAt },
      handlers,
      abortCtrl.signal,
    );
    abortCtrl.abort();
    await assert.rejects(p80, /直连/);
    assert.equal(constructedUrls.length, 1, "valid port 80 must reach WebSocket constructor");
    assert.match(constructedUrls[0]!, /^ws:\/\/192\.0\.2\.1:80\//);
  } finally {
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = origWs;
  }
});

test("GUARD-MOBILE-SMOKE-01: emulator smoke script refuses non-emulator serials, requires ro.kernel.qemu=1, and enforces strict monotonic --prev-apk", () => {
  const smokeSrc = readFileSync(new URL("../../../scripts/verify/mobile-release-emulator-smoke.mjs", import.meta.url), "utf8");
  assert.match(smokeSrc, /\/\^emulator-\\d\+\$\/\.test\(serialArg\)/);
  assert.match(smokeSrc, /getprop",\s*"ro\.kernel\.qemu"/);
  assert.match(smokeSrc, /isQemu !== "1"/);
  assert.match(smokeSrc, /prevApkFlagPresent && \(!prevApkPath \|\| !existsSync\(prevApkPath\)\)/);
  assert.match(smokeSrc, /newVersionCode <= prevVc/);
});
