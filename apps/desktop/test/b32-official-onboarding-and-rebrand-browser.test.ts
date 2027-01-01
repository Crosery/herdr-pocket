import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import {
  isSameOfficialRelayServer,
  OFFICIAL_RELAY_DISPLAY_NAME,
  OFFICIAL_RELAY_REGION_BADGE,
  resolveOfficialRelayBuildEnv,
} from "@herdr-pocket/protocol";
import {
  acceptedAppAuthReturns,
  appAuthReturn,
  handleOfficialOpenUrl,
  OfficialServerAuth,
} from "../src/lib/officialServerAuth.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const readRepo = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf8");

describe("b32 official relay env resolution, dual-scheme OAuth callback & rebrand contracts", () => {
  test("resolveOfficialRelayBuildEnv respects env priority and rejects placeholder domains", () => {
    assert.equal(
      resolveOfficialRelayBuildEnv({
        OFFICIAL_RELAY_URL: "https://hk-fallback.atmamis.app/",
        VITE_OFFICIAL_RELAY_URL: "https://hk-vite.atmamis.app/",
        VITE_POCKET_OFFICIAL_RELAY_URL: "https://hk-primary.atmamis.app///",
      }),
      "https://hk-primary.atmamis.app",
    );
    assert.equal(
      resolveOfficialRelayBuildEnv({
        OFFICIAL_RELAY_URL: "https://hk-fallback.atmamis.app/",
        VITE_OFFICIAL_RELAY_URL: "https://hk-vite.atmamis.app/",
      }),
      "https://hk-vite.atmamis.app",
    );
    assert.equal(
      resolveOfficialRelayBuildEnv({
        OFFICIAL_RELAY_URL: "https://hk-fallback.atmamis.app/",
      }),
      "https://hk-fallback.atmamis.app",
    );
    assert.equal(
      resolveOfficialRelayBuildEnv({
        VITE_POCKET_OFFICIAL_RELAY_URL: "https://pocket.example.com",
        OFFICIAL_RELAY_URL: "https://hk-real.atmamis.app/",
      }),
      "https://hk-real.atmamis.app",
    );
    assert.equal(resolveOfficialRelayBuildEnv({ OFFICIAL_RELAY_URL: "https://placeholder.atmamis.app" }), "");
    assert.equal(resolveOfficialRelayBuildEnv({}), "");
    assert.equal(isSameOfficialRelayServer("https://Cloud.Atmamis.App///", "https://cloud.atmamis.app"), true);
    assert.equal(isSameOfficialRelayServer("https://self-hosted.atmamis.app", "https://cloud.atmamis.app"), false);
  });

  test("OfficialServerAuth accepts both atmamis:// and herdrpocket:// callbacks while keeping strict state validation", async () => {
    const server = "https://cloud.atmamis.app";
    const futureExp = Date.now() + 300_000;
    const state = "A".repeat(43);
    const challenge = "B".repeat(43);
    const sessionToken = "ps_" + "C".repeat(43);
    const owner = Symbol("dual-scheme");

    assert.ok(acceptedAppAuthReturns.includes("herdrpocket://auth/callback"));
    assert.ok(acceptedAppAuthReturns.includes("atmamis://auth/callback"));
    assert.equal(handleOfficialOpenUrl("https://evil.example/auth/callback#sessionToken=x"), false);

    for (const returnScheme of ["atmamis://auth/callback", appAuthReturn] as const) {
      let clock = Date.now();
      const auth = new OfficialServerAuth(async (input) => {
        const url = String(input);
        if (url === `${server}/v1/auth/providers`) {
          return Response.json({
            enabled: true,
            providers: { github: { enabled: true }, google: { enabled: true } },
            boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
          });
        }
        if (url === `${server}/v1/auth/oauth/google/start`) {
          const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
          authUrl.searchParams.set("client_id", "google-client-id");
          authUrl.searchParams.set("redirect_uri", `${server}/v1/auth/oauth/google/callback`);
          authUrl.searchParams.set("response_type", "code");
          authUrl.searchParams.set("scope", "openid email profile");
          authUrl.searchParams.set("state", state);
          authUrl.searchParams.set("code_challenge", challenge);
          authUrl.searchParams.set("code_challenge_method", "S256");
          authUrl.searchParams.set("nonce", "nonce-123");
          return Response.json({
            provider: "google",
            state,
            codeChallenge: challenge,
            codeChallengeMethod: "S256",
            authorizeUrl: authUrl.href,
            expiresAt: futureExp,
          });
        }
        if (url === `${server}/v1/auth/me`) {
          return Response.json({
            authPlane: "control_plane",
            canDecryptE2eeContent: false,
            provider: "google",
            tenantId: "ten_hk_1",
            expiresAt: futureExp,
            account: { id: "acc_1", tenantId: "ten_hk_1", displayName: "云帆" },
            identities: [{ provider: "google", accountId: "acc_1" }],
          });
        }
        return new Response("not found", { status: 404 });
      }, () => clock);

      await auth.probe(server, owner);
      assert.equal(auth.snapshot().phase, "ready");
      await auth.start("google", () => ({
        callback: appAuthReturn,
        open: async () => {},
        close() {},
      }), owner);
      assert.equal(auth.snapshot().phase, "waiting");

      // Query-string leak must still be rejected.
      await auth.receive(`${returnScheme}?sessionToken=${sessionToken}&provider=google&tenantId=ten_hk_1&expiresAt=${futureExp}&state=${state}`);
      assert.equal(auth.snapshot().phase, "waiting");

      // Valid fragment callback on either scheme must succeed.
      await auth.receive(`${returnScheme}#sessionToken=${sessionToken}&provider=google&tenantId=ten_hk_1&expiresAt=${futureExp}&state=${state}`);
      const snap = auth.snapshot();
      assert.equal(snap.phase, "signedIn");
      if (snap.phase === "signedIn") {
        assert.equal(snap.account.name, "云帆");
        assert.equal(snap.account.provider, "google");
      }
      clock = Number.MAX_SAFE_INTEGER;
      auth.checkExpiry();
      auth.cancel();
    }
  });

  test("CI/release workflows wire OFFICIAL_RELAY_URL cleanly and all user-visible layers contain zero Herdr Pocket residue", () => {
    const releaseYml = readRepo(".github/workflows/release.yml");
    const iosYml = readRepo(".github/workflows/ios.yml");
    const testflightYml = readRepo(".github/workflows/testflight.yml");
    const ciYml = readRepo(".github/workflows/ci.yml");

    assert.ok(releaseYml.includes("EXPO_PUBLIC_OFFICIAL_RELAY_URL"), "release.yml must pass EXPO_PUBLIC_OFFICIAL_RELAY_URL");
    assert.ok(releaseYml.includes("VITE_POCKET_OFFICIAL_RELAY_URL"), "release.yml must pass VITE_POCKET_OFFICIAL_RELAY_URL");
    assert.ok(releaseYml.includes("VITE_OFFICIAL_RELAY_URL"), "release.yml must pass VITE_OFFICIAL_RELAY_URL");
    assert.ok(releaseYml.includes("OFFICIAL_RELAY_URL"), "release.yml must pass OFFICIAL_RELAY_URL");
    assert.ok(iosYml.includes("EXPO_PUBLIC_OFFICIAL_RELAY_URL"), "ios.yml must pass EXPO_PUBLIC_OFFICIAL_RELAY_URL");
    assert.equal(iosYml.includes("HerdrPocket.xcworkspace"), false, "ios.yml must not hardcode legacy HerdrPocket.xcworkspace");
    assert.equal(iosYml.includes("HerdrPocket.app"), false, "ios.yml must not hardcode legacy HerdrPocket.app");
    assert.ok(testflightYml.includes("EXPO_PUBLIC_OFFICIAL_RELAY_URL"), "testflight.yml must pass EXPO_PUBLIC_OFFICIAL_RELAY_URL");
    assert.ok(ciYml.includes("VITE_POCKET_OFFICIAL_RELAY_URL"), "ci.yml must pass VITE_POCKET_OFFICIAL_RELAY_URL");

    // Desktop deep-link dual-scheme support (atmamis:// + herdrpocket://)
    const infoPlist = readRepo("apps/desktop/src-tauri/Info.plist");
    assert.ok(infoPlist.includes("<string>herdrpocket</string>"));
    assert.ok(infoPlist.includes("<string>atmamis</string>"));
    const commandsRs = readRepo("apps/desktop/src-tauri/src/commands.rs");
    assert.ok(commandsRs.includes('"atmamis://"'));
    assert.ok(commandsRs.includes('"atmamis" | "herdrpocket" | "herdr"'));

    // Zero user-visible "Herdr Pocket" residue across Desktop/Mobile/H5/Harmony/Tauri config & UI surfaces
    const userFacingFiles = [
      "apps/desktop/index.html",
      "apps/desktop/public/manifest.webmanifest",
      "apps/desktop/public/voice-hud.html",
      "apps/desktop/src-tauri/tauri.conf.json",
      "apps/desktop/src-tauri/Info.plist",
      "apps/desktop/src-tauri/src/local_hostd_rescue.rs",
      "apps/desktop/src/components/ConnectRelayPanel.tsx",
      "apps/desktop/src/components/OfficialServerLoginCard.tsx",
      "apps/desktop/src/views/OnboardingView.tsx",
      "apps/desktop/src/mobile/MobileSettingsTab.tsx",
      "apps/desktop/src/mobile/ExperimentalSettingsWeb.tsx",
      "apps/mobile/app.json",
      "apps/mobile/src/app/connect.tsx",
      "apps/mobile/src/components/MobileOfficialServerEntry.tsx",
      "apps/mobile/src/components/MobileOfficialServerCard.tsx",
      "apps/mobile/src/components/MobileOfficialServerSwitchCard.tsx",
      "apps/harmony/AppScope/resources/base/element/string.json",
      "apps/harmony/entry/src/main/resources/base/element/string.json",
    ];
    for (const rel of userFacingFiles) {
      const src = readRepo(rel);
      assert.equal(
        /\bHerdr\s+Pocket\b/i.test(src),
        false,
        `${rel} must not contain user-visible "Herdr Pocket" text`,
      );
    }
  });
});

function buildBrowserProbeEntry() {
  return `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/welcome.css";
import "/src/styles/entry-polish.css";

const OFFICIAL = "https://cloud.atmamis.app";
window.__POCKET_OFFICIAL_RELAY_URL__ = OFFICIAL;

const stateVal = "S".repeat(43);
const challengeVal = "C".repeat(43);
const sessToken = "ps_" + "T".repeat(43);
const devToken = "hp_" + "D".repeat(43);
const futureExp = Date.now() + 600_000;
const calls = [];
let openedAuthUrl = null;

window.open = () => {
  const popup = {
    closed: false,
    opener: null,
    location: { replace(u) { openedAuthUrl = u; } },
    close() { this.closed = true; },
  };
  return popup;
};

window.fetch = async (input, init) => {
  const url = String(input);
  calls.push((init?.method || "GET") + " " + url);
  if (url === OFFICIAL + "/v1/auth/providers") {
    return Response.json({
      enabled: true,
      providers: { github: { enabled: true }, google: { enabled: true } },
      boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
    });
  }
  if (url === OFFICIAL + "/v1/auth/oauth/github/start") {
    const authUrl = new URL("https://github.com/login/oauth/authorize");
    authUrl.searchParams.set("client_id", "gh-official-client");
    authUrl.searchParams.set("redirect_uri", OFFICIAL + "/v1/auth/oauth/github/callback");
    authUrl.searchParams.set("scope", "read:user user:email");
    authUrl.searchParams.set("state", stateVal);
    authUrl.searchParams.set("code_challenge", challengeVal);
    authUrl.searchParams.set("code_challenge_method", "S256");
    return Response.json({
      provider: "github",
      state: stateVal,
      codeChallenge: challengeVal,
      codeChallengeMethod: "S256",
      authorizeUrl: authUrl.href,
      expiresAt: futureExp,
    });
  }
  if (url === OFFICIAL + "/v1/auth/oauth/google/start") {
    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", "gg-official-client");
    authUrl.searchParams.set("redirect_uri", OFFICIAL + "/v1/auth/oauth/google/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "openid email profile");
    authUrl.searchParams.set("state", stateVal);
    authUrl.searchParams.set("code_challenge", challengeVal);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("nonce", "nonce-browser-1");
    return Response.json({
      provider: "google",
      state: stateVal,
      codeChallenge: challengeVal,
      codeChallengeMethod: "S256",
      authorizeUrl: authUrl.href,
      expiresAt: futureExp,
    });
  }
  if (url === OFFICIAL + "/v1/auth/me") {
    return Response.json({
      authPlane: "control_plane",
      canDecryptE2eeContent: false,
      provider: "github",
      tenantId: "ten_hk_live",
      expiresAt: futureExp,
      account: { id: "acc_hk_1", tenantId: "ten_hk_live", displayName: "晨曦" },
      identities: [{ provider: "github", accountId: "acc_hk_1" }],
    });
  }
  if (url === OFFICIAL + "/v1/auth/device") {
    return Response.json({
      ok: true,
      tenantId: "ten_hk_live",
      provider: "github",
      account: { id: "acc_hk_1", tenantId: "ten_hk_live" },
      token: devToken,
      device: {
        id: "dev_hk_viewer",
        name: "测试桌面端",
        kind: "viewer",
        online: true,
        createdAt: Date.now(),
        lastSeenAt: Date.now(),
      },
    }, { status: 201 });
  }
  return new Response("not found", { status: 404 });
};

const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { OnboardingView } = await import("/src/views/OnboardingView.tsx");
const { ConnectRelayPanel } = await import("/src/components/ConnectRelayPanel.tsx");
const { OfficialServerLoginCard } = await import("/src/components/OfficialServerLoginCard.tsx");
const { settingsStore, updateSettings } = await import("/src/lib/store.ts");
const { handleOfficialOpenUrl, officialServerAuth } = await import("/src/lib/officialServerAuth.ts");

const mount = document.querySelector("#test");
const root = createRoot(mount);
let mountSeq = 0;

function hitCheck(selector) {
  const el = document.querySelector(selector);
  if (!el) return { found: false };
  el.scrollIntoView({ block: "center", inline: "nearest" });
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2;
  const cy = r.top + r.height / 2;
  const hit = document.elementFromPoint(cx, cy);
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  return {
    found: true,
    text: (el.textContent || "").trim(),
    width: Math.round(r.width),
    height: Math.round(r.height),
    inViewport: r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= vw + 1 && r.top >= -1 && r.bottom <= vh + 1,
    hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
    cursor: getComputedStyle(el).cursor,
    enabled: !el.matches(':disabled, [aria-disabled="true"]'),
    cx, cy,
  };
}

window.run = {
  setTheme(mode) {
    document.documentElement.setAttribute("data-theme", mode);
  },
  mountOnboarding() {
    officialServerAuth.cancel();
    updateSettings({ server: null, deviceId: null, onboarding: "new" });
    flushSync(() => root.render(createElement(ToastProvider, { key: ++mountSeq }, createElement(OnboardingView, { frame: true, onClose: () => {} }))));
  },
  mountH5Connect() {
    officialServerAuth.cancel();
    updateSettings({ server: null, deviceId: null });
    root.render(
      createElement(
        ToastProvider,
        { key: ++mountSeq },
        createElement("div", { className: "h5-auth-screen", style: { width: "100%", minHeight: "100vh", padding: 12, boxSizing: "border-box" } },
          createElement("div", { className: "h5-auth-card", style: { width: "100%", boxSizing: "border-box" } },
            createElement(ConnectRelayPanel, null),
          ),
        ),
      ),
    );
  },
  mountSettingsAlreadyBound() {
    officialServerAuth.cancel();
    updateSettings({ server: "https://self-hosted.atmamis.app", deviceId: "dev_self_old" });
    root.render(
      createElement(
        ToastProvider,
        { key: ++mountSeq },
        createElement("div", { style: { width: "100%", maxWidth: 640, padding: 16, boxSizing: "border-box" } },
          createElement(OfficialServerLoginCard, { server: "https://self-hosted.atmamis.app" }),
        ),
      ),
    );
  },
  hitCheck,
  click(selector) {
    const el = document.querySelector(selector);
    if (!el) throw new Error("missing " + selector);
    el.click();
  },
  deliverBrowserCallback() {
    const ch = new BroadcastChannel("official-login:" + stateVal);
    ch.postMessage(
      location.origin + "/auth/callback#sessionToken=" + sessToken + "&provider=github&tenantId=ten_hk_live&expiresAt=" + futureExp + "&state=" + stateVal,
    );
    ch.close();
    return true;
  },
  state() {
    const s = settingsStore.get();
    return {
      server: s.server,
      deviceId: s.deviceId,
      phase: officialServerAuth.snapshot().phase,
      openedAuthUrl,
      bodyText: document.body.textContent || "",
      calls: [...calls],
    };
  },
};
`;
}

describe("b32 real Headless Chromium onboarding, H5 & already-bound switch acceptance", () => {
  test("Desktop OnboardingView (Light/Dark × Wide/Narrow) + H5 (390×844) + 1-click official HK switch pass zero-clipping & zero-occlusion gates", async (t) => {
    await runRendererProbe(
      t,
      {
        entry: buildBrowserProbeEntry(),
        entries: [
          "src/views/OnboardingView.tsx",
          "src/components/ConnectRelayPanel.tsx",
          "src/components/OfficialServerLoginCard.tsx",
        ],
      },
      async (page) => {
        const selector = (id: string) => JSON.stringify(`[data-testid="${id}"]`);
        const has = (id: string) => `!!document.querySelector(${selector(id)})`;
        const probeCount = () => page.evalJson('window.run.state().calls.filter(url => url.endsWith("/v1/auth/providers")).length');
        const tap = async (id: string) => {
          await page.waitFor(has(id));
          const el = await page.evalJson(`window.run.hitCheck(${selector(id)})`);
          assert.ok(el.found && el.inViewport && el.hitSelf && el.enabled, "Unreachable button: " + id);
          assert.equal(el.cursor, "pointer", id);
          const point = { x: el.cx, y: el.cy };
          await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
          await page.send("Input.dispatchMouseEvent", { type: "mousePressed", ...point, button: "left", clickCount: 1 });
          await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...point, button: "left", clickCount: 1 });
        };
        const unauthenticated = async () => {
          const { bodyText } = await page.evalJson("window.run.state()");
          assert.doesNotMatch(bodyText, /更多选项|稍后设置/);
          assert.doesNotMatch(bodyText, /\bHerdr\s+Pocket\b/i);
          assert.doesNotMatch(bodyText, /\p{Extended_Pictographic}/u);
        };

        // 1. Desktop OnboardingView across Light/Dark × Wide (1280×800) & Narrow (640×760)
        for (const [vw, vh] of [[1280, 800], [640, 760]] as const) {
          await page.send("Emulation.setDeviceMetricsOverride", {
            width: vw,
            height: vh,
            deviceScaleFactor: 1,
            mobile: false,
          });
          for (const theme of ["light", "dark"] as const) {
            await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
            const before = await probeCount();
            await page.evalJson("window.run.mountOnboarding()");
            await page.waitFor(has("onboarding-official-btn"));
            await unauthenticated();
            const options = await page.evalJson(`[...document.querySelectorAll('[data-testid="onboarding-dialog"] button')].map(b => b.dataset.testid).sort()`);
            for (const choice of ["onboarding-connect-relay-btn", "onboarding-official-btn"]) assert.ok(options.includes(choice));
            assert.ok(!options.some(id => ["onboarding-more", "onboarding-demo-btn", "onboarding-commands", "onboarding-existing"].includes(id)));
            assert.equal(await page.evalJson(has("official-server-login")), false, "official provider probe must be opt-in");
            assert.equal(await probeCount(), before);
            const selfBtn = await page.evalJson(`window.run.hitCheck(${selector("onboarding-connect-relay-btn")})`);
            assert.equal(selfBtn.found, true);
            assert.equal(selfBtn.inViewport, true);
            assert.equal(selfBtn.hitSelf, true);

            await tap("onboarding-connect-relay-btn");
            await page.waitFor(has("onboarding-quick-start"));
            await unauthenticated();
            assert.equal(await page.evalJson(has("official-server-login")), false);
            assert.equal(await page.evalJson(has("onboarding-official-btn")), false);
            assert.equal(await probeCount(), before, "self-hosting must not probe official providers");
            await tap("onboarding-back");
            await page.waitFor(has("onboarding-connect-relay-btn"));
            assert.equal(await page.evalJson(has("onboarding-quick-start")), false);
            await tap("onboarding-official-btn");
            await page.waitFor(has("official-login-github"));
            await unauthenticated();
            assert.equal(await probeCount(), before + 1);
            assert.equal(await page.evalJson(has("onboarding-connect-relay-btn")), false);
            assert.equal(await page.evalJson(has("onboarding-quick-start")), false);

            const badge = await page.evalJson('window.run.hitCheck("[data-testid=\\"official-hk-node-badge\\"]")');
            const gh = await page.evalJson('window.run.hitCheck("[data-testid=\\"official-login-github\\"]")');
            const gg = await page.evalJson('window.run.hitCheck("[data-testid=\\"official-login-google\\"]")');

            assert.equal(badge.found, true);
            assert.ok(badge.text.includes(OFFICIAL_RELAY_REGION_BADGE), `expected HK badge, got ${badge.text}`);
            assert.equal(gh.found, true);
            assert.equal(gh.text, "使用 GitHub 登录");
            assert.equal(gh.inViewport, true, `GitHub button clipped at ${vw}x${vh} ${theme}`);
            assert.equal(gh.hitSelf, true, `GitHub button occluded at ${vw}x${vh} ${theme}`);
            assert.equal(gg.found, true);
            assert.equal(gg.text, "使用 Google 登录");
            assert.equal(gg.inViewport, true, `Google button clipped at ${vw}x${vh} ${theme}`);
            assert.equal(gg.hitSelf, true, `Google button occluded at ${vw}x${vh} ${theme}`);
            assert.equal(gg.cursor, "pointer");
            assert.equal(gh.cursor, "pointer");
            assert.equal(gg.enabled && gh.enabled, true);

            const st = await page.evalJson("window.run.state()");
            assert.equal(/\bHerdr\s+Pocket\b/i.test(st.bodyText), false, "zero Herdr Pocket in onboarding UI");
            assert.equal(/\p{Extended_Pictographic}/u.test(st.bodyText), false, "zero Emoji in onboarding UI");
            await tap("onboarding-back");
            await page.waitFor(has("onboarding-official-btn"));
            assert.equal(await page.evalJson(has("official-server-login")), false);
            assert.equal(await probeCount(), before + 1);
          }
        }

        // 2. H5 mobile viewport (390×844) Light & Dark
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 390,
          height: 844,
          deviceScaleFactor: 1,
          mobile: true,
        });
        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
          await page.evalJson("window.run.mountH5Connect()");
          await page.waitFor('document.querySelector("[data-testid=\\"official-login-google\\"]")');

          const gh = await page.evalJson('window.run.hitCheck("[data-testid=\\"official-login-github\\"]")');
          const gg = await page.evalJson('window.run.hitCheck("[data-testid=\\"official-login-google\\"]")');
          const adv = await page.evalJson('window.run.hitCheck("[data-testid=\\"self-hosted-advanced-toggle\\"]")');

          assert.equal(gh.inViewport, true, `H5 GitHub clipped in ${theme}`);
          assert.equal(gh.hitSelf, true, `H5 GitHub occluded in ${theme}`);
          assert.equal(gg.inViewport, true, `H5 Google clipped in ${theme}`);
          assert.equal(gg.hitSelf, true, `H5 Google occluded in ${theme}`);
          assert.equal(adv.inViewport, true, `H5 self-hosted toggle clipped in ${theme}`);
          assert.equal(adv.hitSelf, true, `H5 self-hosted toggle occluded in ${theme}`);

          // Expand collapsible self-hosted entry and verify reversible toggle
          await page.evalJson('window.run.click("[data-testid=\\"self-hosted-advanced-toggle\\"]")');
          await page.waitFor('document.querySelector("[data-testid=\\"self-hosted-advanced-body\\"]")');
          await page.evalJson('window.run.click("[data-testid=\\"self-hosted-advanced-toggle\\"]")');
          await page.waitFor('!document.querySelector("[data-testid=\\"self-hosted-advanced-body\\"]")');
        }

        // 3. Already-bound self-hosted user 1-click switch to Official HK server via atmamis:// callback
        await page.send("Emulation.setDeviceMetricsOverride", {
          width: 1024,
          height: 760,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await page.evalJson('window.run.setTheme("light")');
        await page.evalJson("window.run.mountSettingsAlreadyBound()");
        await page.waitFor('document.querySelector("[data-testid=\\"official-quick-switch-btn\\"]")');
        const quickBtn = await page.evalJson('window.run.hitCheck("[data-testid=\\"official-quick-switch-btn\\"]")');
        assert.equal(quickBtn.inViewport, true);
        assert.equal(quickBtn.hitSelf, true);
        assert.ok(quickBtn.text.includes("一键切用官方香港服务器"));

        await page.evalJson('window.run.click("[data-testid=\\"official-quick-switch-btn\\"]")');
        await page.waitFor('document.querySelector("[data-testid=\\"official-login-github\\"]")');
        const backBtn = await page.evalJson('window.run.hitCheck("[data-testid=\\"official-quick-switch-back\\"]")');
        assert.equal(backBtn.found, true, "quick-switch must expose reversible return control");

        // Trigger GitHub login -> deliver browser loopback callback via BroadcastChannel -> auto-enroll & switch active relay!
        await page.evalJson('window.run.click("[data-testid=\\"official-login-github\\"]")');
        await page.waitFor('window.run.state().phase === "waiting"');
        const accepted = await page.evalJson("window.run.deliverBrowserCallback()");
        assert.equal(accepted, true);
        await page.waitFor('window.run.state().server === "https://cloud.atmamis.app"');
        const finalState = await page.evalJson("window.run.state()");
        assert.equal(finalState.server, "https://cloud.atmamis.app");
        assert.equal(finalState.deviceId, "dev_hk_viewer");
        assert.ok(finalState.bodyText.includes(OFFICIAL_RELAY_DISPLAY_NAME));
        assert.ok(finalState.bodyText.includes("晨曦"));
      },
    );
  });
});
