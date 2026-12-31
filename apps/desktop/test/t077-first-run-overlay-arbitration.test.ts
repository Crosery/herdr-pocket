import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  FIRST_RUN_HANDLED_STORAGE_KEY,
  FIRST_RUN_SESSION_DEFERRED_KEY,
  clearFirstRunPasskeyPrompt,
  firstRunOverlayScopeKey,
  getFirstRunOverlaySnapshot,
  getHandledFirstRunAutoOverlays,
  hydrateFirstRunOverlayStorage,
  isFirstRunSessionDeferred,
  markFirstRunAutoOverlayHandled,
  queueFirstRunPasskeyPrompt,
  resetAllFirstRunOverlays,
  resetFirstRunOverlaysForScope,
  resolveActiveFirstRunOverlay,
  type FirstRunOverlayInputs,
} from "../src/lib/firstRunOverlayCoordinator.ts";
import { classifyAccountServerTarget, resolveH5InstallCopy } from "../src/lib/entryScreenMeta.ts";
import { recognizeWebDevice } from "../src/lib/h5Identity.ts";

const DESKTOP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.has(key) ? map.get(key)! : null;
    },
    key(index: number) {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(String(key), String(value));
    },
  };
}

function withIsolatedStorages(fn: (storages: { local: Storage; session: Storage }) => void): void {
  const g = globalThis as Record<string, unknown>;
  const prevLocal = g.localStorage;
  const prevSession = g.sessionStorage;
  const local = makeMemoryStorage();
  const session = makeMemoryStorage();
  g.localStorage = local;
  g.sessionStorage = session;
  resetAllFirstRunOverlays();
  try {
    fn({ local, session });
  } finally {
    resetAllFirstRunOverlays();
    if (prevLocal === undefined) delete g.localStorage;
    else g.localStorage = prevLocal;
    if (prevSession === undefined) delete g.sessionStorage;
    else g.sessionStorage = prevSession;
  }
}

function makeInputs(patch: Partial<FirstRunOverlayInputs> = {}): FirstRunOverlayInputs {
  return {
    bootReady: true,
    scopeKey: firstRunOverlayScopeKey("https://pocket.example.com", "dev-1"),
    guideOpen: false,
    manualAssistantOnboardingOpen: false,
    tutorialReplayOpen: false,
    autoAssistantOnboardingEligible: false,
    autoTutorialEligible: false,
    autoPasskeyEligible: false,
    autoSyncSettled: true,
    sessionDeferred: false,
    handledAutoKinds: {},
    ...patch,
  };
}

function srgbToLuminance(hex: string): number {
  const clean = hex.replace("#", "");
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;
  const lin = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = srgbToLuminance(fgHex);
  const l2 = srgbToLuminance(bgHex);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

// ---------------------------------------------------------------------------
// 1. Strict Single-Layer Serialization & Priority Ordering
// ---------------------------------------------------------------------------

test("first-run coordinator enforces strict <= 1 active layer and never lets passkey collide with tutorial or onboarding", () => {
  // Wide desktop fresh pair: both tutorial and passkey are eligible -> ONLY tutorial wins.
  assert.equal(
    resolveActiveFirstRunOverlay(
      makeInputs({
        autoTutorialEligible: true,
        autoPasskeyEligible: true,
        autoSyncSettled: true,
      }),
    ),
    "tutorial",
  );

  // Narrow/mobile fresh pair: assistant_onboarding + tutorial + passkey all eligible -> ONLY assistant_onboarding wins.
  assert.equal(
    resolveActiveFirstRunOverlay(
      makeInputs({
        autoAssistantOnboardingEligible: true,
        autoTutorialEligible: true,
        autoPasskeyEligible: true,
        autoSyncSettled: true,
      }),
    ),
    "assistant_onboarding",
  );

  // Before relay welcome/grace settles, freshly queued passkey must NEVER flash ahead of higher-priority layers.
  assert.equal(
    resolveActiveFirstRunOverlay(
      makeInputs({
        autoPasskeyEligible: true,
        autoSyncSettled: false,
      }),
    ),
    null,
  );

  // Returning user (tutorial & onboarding already done): passkey wins once relay sync settles.
  assert.equal(
    resolveActiveFirstRunOverlay(
      makeInputs({
        autoPasskeyEligible: true,
        autoSyncSettled: true,
      }),
    ),
    "passkey",
  );

  // Explicit manual/replay triggers always preempt automatic layers and stay mutually exclusive.
  assert.equal(
    resolveActiveFirstRunOverlay(
      makeInputs({
        manualAssistantOnboardingOpen: true,
        tutorialReplayOpen: true,
        autoTutorialEligible: true,
        autoPasskeyEligible: true,
      }),
    ),
    "assistant_onboarding_manual",
  );
  assert.equal(
    resolveActiveFirstRunOverlay(
      makeInputs({
        tutorialReplayOpen: true,
        autoAssistantOnboardingEligible: true,
        autoPasskeyEligible: true,
      }),
    ),
    "tutorial_replay",
  );
});

// ---------------------------------------------------------------------------
// 2. One-Shot Session Deferral, Reload Persistence, and Sign-Out / Re-Pair Reset
// ---------------------------------------------------------------------------

test("dismissing assistant onboarding or skipping tutorial defers passkey for the session, survives reload, and resets on sign-out / re-pair", () => {
  withIsolatedStorages(({ local, session }) => {
    const server = "https://pocket.example.com";
    const deviceId = "dev-fresh-1";
    const scope = firstRunOverlayScopeKey(server, deviceId);
    assert.ok(scope);

    // Narrow viewport fresh pair queues passkey while assistant_onboarding is eligible.
    queueFirstRunPasskeyPrompt({ server, deviceId, deviceName: "iPhone · Safari (H5)" });
    let snap = getFirstRunOverlaySnapshot();
    assert.equal(
      resolveActiveFirstRunOverlay(
        makeInputs({
          scopeKey: scope,
          autoAssistantOnboardingEligible: true,
          autoPasskeyEligible: Boolean(snap.pendingPasskey),
          sessionDeferred: isFirstRunSessionDeferred(snap, scope),
          handledAutoKinds: getHandledFirstRunAutoOverlays(snap, scope),
        }),
      ),
      "assistant_onboarding",
    );

    // User clicks "稍后再说" on assistant onboarding -> must mark session deferred so passkey does NOT pop immediately!
    markFirstRunAutoOverlayHandled(scope, "assistant_onboarding", "dismissed");
    snap = getFirstRunOverlaySnapshot();
    assert.equal(isFirstRunSessionDeferred(snap, scope), true);
    assert.equal(
      resolveActiveFirstRunOverlay(
        makeInputs({
          scopeKey: scope,
          autoAssistantOnboardingEligible: false,
          autoTutorialEligible: true,
          autoPasskeyEligible: Boolean(snap.pendingPasskey),
          sessionDeferred: isFirstRunSessionDeferred(snap, scope),
          handledAutoKinds: getHandledFirstRunAutoOverlays(snap, scope),
        }),
      ),
      null,
      "passkey and tutorial must NOT bombard the user right after dismissing assistant onboarding",
    );

    // Simulate page reload (in-memory pending passkey cleared, localStorage & sessionStorage preserved).
    clearFirstRunPasskeyPrompt();
    snap = hydrateFirstRunOverlayStorage();
    assert.ok(local.getItem(FIRST_RUN_HANDLED_STORAGE_KEY));
    assert.ok(session.getItem(FIRST_RUN_SESSION_DEFERRED_KEY));
    assert.equal(isFirstRunSessionDeferred(snap, scope), true);
    assert.equal(getHandledFirstRunAutoOverlays(snap, scope).assistant_onboarding, "dismissed");

    // Manual replay still works even while session is deferred.
    assert.equal(
      resolveActiveFirstRunOverlay(
        makeInputs({
          scopeKey: scope,
          tutorialReplayOpen: true,
          sessionDeferred: isFirstRunSessionDeferred(snap, scope),
          handledAutoKinds: getHandledFirstRunAutoOverlays(snap, scope),
        }),
      ),
      "tutorial_replay",
    );

    // Sign-out completely resets coordinator storage and deferral state.
    resetAllFirstRunOverlays();
    snap = getFirstRunOverlaySnapshot();
    assert.equal(snap.pendingPasskey, null);
    assert.equal(isFirstRunSessionDeferred(snap, scope), false);
    assert.equal(local.getItem(FIRST_RUN_HANDLED_STORAGE_KEY), null);
    assert.equal(session.getItem(FIRST_RUN_SESSION_DEFERRED_KEY), null);

    // Re-pairing the same scope starts fresh and can show passkey cleanly if tutorial/onboarding are already done.
    resetFirstRunOverlaysForScope(scope);
    queueFirstRunPasskeyPrompt({ server, deviceId, deviceName: "Mac · Chrome (H5)" });
    snap = getFirstRunOverlaySnapshot();
    assert.equal(
      resolveActiveFirstRunOverlay(
        makeInputs({
          scopeKey: scope,
          autoPasskeyEligible: Boolean(snap.pendingPasskey),
          sessionDeferred: isFirstRunSessionDeferred(snap, scope),
          handledAutoKinds: getHandledFirstRunAutoOverlays(snap, scope),
        }),
      ),
      "passkey",
    );

    // Deferring passkey persists across reload and clears pendingPasskey.
    markFirstRunAutoOverlayHandled(scope, "passkey", "deferred");
    snap = hydrateFirstRunOverlayStorage();
    assert.equal(snap.pendingPasskey, null);
    assert.equal(getHandledFirstRunAutoOverlays(snap, scope).passkey, "deferred");
  });
});

// ---------------------------------------------------------------------------
// 3. Entry Screen Copy: Self-Hosted vs Cloud Server Distinction
// ---------------------------------------------------------------------------

test("classifyAccountServerTarget distinguishes local/LAN self-hosted relays concisely without claiming unverified OAuth", () => {
  const localLoopback = classifyAccountServerTarget("http://127.0.0.1:41957");
  assert.equal(localLoopback.kind, "local");
  assert.equal(localLoopback.host, "127.0.0.1:41957");
  assert.equal(localLoopback.shortLabel, "自建中继 · 127.0.0.1:41957");
  assert.equal(localLoopback.heading.includes("官方服务器"), false);
  assert.equal(JSON.stringify(localLoopback).includes("GitHub"), false);
  assert.equal(JSON.stringify(localLoopback).includes("Google"), false);

  const lanHost = classifyAccountServerTarget("http://192.168.1.25:8787");
  assert.equal(lanHost.kind, "local");
  assert.equal(lanHost.shortLabel, "自建中继 · 192.168.1.25:8787");
  assert.equal(lanHost.heading.includes("官方服务器"), false);

  const customDomain = classifyAccountServerTarget("https://pocket.example.com/relay");
  assert.equal(customDomain.kind, "self_hosted");
  assert.equal(customDomain.host, "pocket.example.com");
  assert.equal(customDomain.shortLabel, "当前服务 · pocket.example.com");
  assert.equal(customDomain.heading.includes("官方服务器"), false);

  const empty = classifyAccountServerTarget("");
  assert.equal(empty.kind, "unset");
  assert.equal(empty.shortLabel, "");
  assert.equal(empty.heading.includes("官方服务器"), false);
});

// ---------------------------------------------------------------------------
// 4. Entry Screen Copy: Desktop vs Mobile PWA Install Prompt
// ---------------------------------------------------------------------------

test("resolveH5InstallCopy adapts Mac/Windows/Linux desktop browsers to desktop-window copy instead of phone copy", () => {
  const macChromeUa =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/136.0.0.0 Safari/537.36";
  const macDev = recognizeWebDevice({ userAgent: macChromeUa, platform: "MacIntel", maxTouchPoints: 0 });
  const macCopy = resolveH5InstallCopy(macDev, macChromeUa, false);
  assert.equal(macCopy.isDesktop, true);
  assert.equal(macCopy.compactTitle, "安装为桌面应用（独立窗口）");
  assert.equal(macCopy.compactTitle.includes("手机"), false);
  assert.equal(macCopy.compactDesc.includes("主屏幕"), false);
  assert.equal(macCopy.ctaLabel.includes("主屏幕"), false);
  assert.equal(macCopy.modalTitle.includes("手机"), false);

  const macSafariUa =
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";
  const macSafariDev = recognizeWebDevice({ userAgent: macSafariUa, platform: "MacIntel", maxTouchPoints: 0 });
  const macSafariCopy = resolveH5InstallCopy(macSafariDev, macSafariUa, false);
  assert.equal(macSafariCopy.isDesktop, true);
  assert.equal(macSafariCopy.guideLabel.includes("程序坞"), true);

  const iphoneUa =
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
  const iphoneDev = recognizeWebDevice({ userAgent: iphoneUa, platform: "iPhone", maxTouchPoints: 5 });
  const iphoneCopy = resolveH5InstallCopy(iphoneDev, iphoneUa, false);
  assert.equal(iphoneCopy.isDesktop, false);
  assert.equal(iphoneCopy.compactTitle.includes("手机桌面应用"), true);
  assert.equal(iphoneCopy.ctaLabel, "添加到主屏幕");
});

// ---------------------------------------------------------------------------
// 5. Entry Screen Dark & Light Contrast Guardrail (WCAG AA >= 4.5:1)
// ---------------------------------------------------------------------------

test("entry-polish.css meets WCAG AA (>= 4.5:1) contrast on dark and light entry surfaces", () => {
  const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/entry-polish.css"), "utf8");
  const tokens = readFileSync(resolve(DESKTOP_ROOT, "src/styles/tokens.css"), "utf8");
  assert.equal(css.includes(".h5-choice-stack"), true);
  assert.equal(css.includes("color: var(--muted)"), true);
  assert.equal(css.includes("background: var(--surface)"), true);
  assert.equal(css.includes("background: var(--surface-2)"), true);

  const darkBlock = tokens.split(':root[data-theme="dark"]')[1] ?? "";
  const lightBlock = tokens.split(':root[data-theme="dark"]')[0] ?? "";
  const readHex = (block: string, name: string): string => {
    const m = block.match(new RegExp(`${name}:\\s*(#[0-9a-fA-F]{6})`));
    assert.ok(m?.[1], `missing hex token ${name}`);
    return m[1];
  };
  const darkSurface = readHex(darkBlock, "--surface");
  const darkSurface2 = readHex(darkBlock, "--surface-2");
  const darkMuted = readHex(darkBlock, "--muted");
  const darkInk = readHex(darkBlock, "--ink");
  const lightSurface = readHex(lightBlock, "--surface");
  const lightAccentSoft = readHex(lightBlock, "--accent-soft");
  const lightMuted = readHex(lightBlock, "--muted");

  // Dark secondary copy (--muted) against dark card (--surface) & elevated card (--surface-2).
  assert.ok(contrastRatio(darkMuted, darkSurface) >= 4.5, "dark card secondary text must pass WCAG AA");
  assert.ok(contrastRatio(darkMuted, darkSurface2) >= 4.5, "dark elevated card secondary text must pass WCAG AA");
  assert.ok(contrastRatio(darkInk, darkSurface) >= 7.0, "dark heading text must pass WCAG AAA");

  // Light secondary copy (--muted) against light tinted card (--accent-soft) and white card (--surface).
  assert.ok(contrastRatio(lightMuted, lightAccentSoft) >= 4.5, "light tinted card secondary text must pass WCAG AA");
  assert.ok(contrastRatio(lightMuted, lightSurface) >= 4.5, "light card secondary text must pass WCAG AA");
});
