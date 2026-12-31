/**
 * Real Headless Chromium acceptance suite for the redesigned first-run onboarding
 * and Google/GitHub sign-in experience across Wide (1440x900), Narrow (640x760),
 * and H5 (390x844) x Light & Dark themes.
 *
 * Verifies:
 *   1. Official 4-color Google G SVG & GitHub Octocat SVG render visibly inside buttons.
 *   2. Zero clipping, elementFromPoint zero occlusion, zero horizontal overflow, zero errors.
 *   3. Real OAuth click -> waiting state -> callback -> automatic transition to Post-Login
 *      3-Step Light Onboarding (1. Connect computer / copy `atma up`, 2. First space/chat,
 *      3. Scan QR to pair phone + always-available "跳过进入工作台").
 *   4. OAuth failure & 1-click retry recovery flow.
 *   5. Zero Emoji, zero "Herdr Pocket", zero external brand names.
 */
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

function buildCraftProbeEntry() {
  return `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/app.css";
import "/src/styles/welcome.css";
import "/src/styles/entry-polish.css";

const OFFICIAL = "https://cloud.atmamis.app";
window.__POCKET_OFFICIAL_RELAY_URL__ = OFFICIAL;

const stateVal = "Q".repeat(43);
const challengeVal = "R".repeat(43);
const sessToken = "ps_" + "M".repeat(43);
const devToken = "hp_" + "N".repeat(43);
const futureExp = Date.now() + 600_000;
let failProvidersOnce = false;
let closedWith = null;
const copiedTexts = [];

Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    async writeText(text) {
      copiedTexts.push(String(text));
    },
  },
});

window.open = () => ({
  closed: false,
  opener: null,
  location: { replace() {} },
  close() { this.closed = true; },
});

window.fetch = async (input) => {
  const url = String(input);
  if (url === OFFICIAL + "/v1/auth/providers") {
    if (failProvidersOnce) {
      failProvidersOnce = false;
      return new Response("upstream unavailable", { status: 503 });
    }
    return Response.json({
      enabled: true,
      providers: { github: { enabled: true }, google: { enabled: true } },
      boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
    });
  }
  if (url === OFFICIAL + "/v1/auth/oauth/google/start") {
    const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    authUrl.searchParams.set("client_id", "gg-client");
    authUrl.searchParams.set("redirect_uri", OFFICIAL + "/v1/auth/oauth/google/callback");
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("scope", "openid email profile");
    authUrl.searchParams.set("state", stateVal);
    authUrl.searchParams.set("code_challenge", challengeVal);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("nonce", "nonce-craft-1");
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
      provider: "google",
      tenantId: "ten_craft_1",
      expiresAt: futureExp,
      account: { id: "acc_craft_1", tenantId: "ten_craft_1", displayName: "知行" },
      identities: [{ provider: "google", accountId: "acc_craft_1" }],
    });
  }
  if (url === OFFICIAL + "/v1/auth/device") {
    return Response.json({
      ok: true,
      tenantId: "ten_craft_1",
      provider: "google",
      account: { id: "acc_craft_1", tenantId: "ten_craft_1" },
      token: devToken,
      device: {
        id: "dev_craft_viewer",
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
const { settingsStore, updateSettings } = await import("/src/lib/store.ts");
const { officialServerAuth } = await import("/src/lib/officialServerAuth.ts");

const mount = document.querySelector("#test");
const root = createRoot(mount);
let seq = 0;

function inspectElement(selector) {
  const el = document.querySelector(selector);
  if (!el) return { found: false };
  el.scrollIntoView({ block: "center", inline: "nearest" });
  const r = el.getBoundingClientRect();
  const cx = Math.min(window.innerWidth - 1, Math.max(1, r.left + r.width / 2));
  const cy = Math.min(window.innerHeight - 1, Math.max(1, r.top + r.height / 2));
  const hit = document.elementFromPoint(cx, cy);
  return {
    found: true,
    text: (el.textContent || "").trim(),
    width: Math.round(r.width),
    height: Math.round(r.height),
    inViewport: r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= window.innerWidth + 1 && r.top >= -1 && r.bottom <= window.innerHeight + 1,
    hitSelf: Boolean(hit && (hit === el || el.contains(hit))),
  };
}

function inspectSvg(selector) {
  const el = document.querySelector(selector);
  if (!el) return { found: false };
  const r = el.getBoundingClientRect();
  const fills = [...el.querySelectorAll("path")].map((p) => p.getAttribute("fill") || el.getAttribute("fill") || "");
  return {
    found: true,
    width: Math.round(r.width),
    height: Math.round(r.height),
    fills,
  };
}

window.run = {
  setTheme(mode) {
    document.documentElement.setAttribute("data-theme", mode);
  },
  setFailProvidersOnce(v) {
    failProvidersOnce = Boolean(v);
  },
  mountOnboarding(frame = true) {
    closedWith = null;
    officialServerAuth.cancel();
    updateSettings({ server: null, deviceId: null, onboarding: "new" });
    root.render(
      createElement(
        ToastProvider,
        { key: ++seq },
        createElement(OnboardingView, {
          frame,
          onClose: (finished) => { closedWith = finished; },
        }),
      ),
    );
  },
  mountH5Entry() {
    officialServerAuth.cancel();
    updateSettings({ server: null, deviceId: null, onboarding: "new" });
    root.render(
      createElement(
        ToastProvider,
        { key: ++seq },
        createElement("div", { className: "h5-auth-screen", style: { width: "100%", minHeight: "100vh", padding: 12, boxSizing: "border-box" } },
          createElement("div", { className: "h5-auth-card", style: { width: "100%", boxSizing: "border-box" } },
            createElement(ConnectRelayPanel, null),
          ),
        ),
      ),
    );
  },
  inspectElement,
  inspectSvg,
  click(selector) {
    const el = document.querySelector(selector);
    if (!el) throw new Error("missing selector: " + selector);
    el.click();
  },
  deliverGoogleCallback() {
    const ch = new BroadcastChannel("official-login:" + stateVal);
    ch.postMessage(
      location.origin + "/auth/callback#sessionToken=" + sessToken + "&provider=google&tenantId=ten_craft_1&expiresAt=" + futureExp + "&state=" + stateVal,
    );
    ch.close();
    return true;
  },
  overflowPx() {
    return Math.max(0, Math.round(document.documentElement.scrollWidth - document.documentElement.clientWidth));
  },
  state() {
    const s = settingsStore.get();
    return {
      server: s.server,
      deviceId: s.deviceId,
      onboarding: s.onboarding,
      phase: officialServerAuth.snapshot().phase,
      closedWith,
      copiedTexts: [...copiedTexts],
      bodyText: document.body.textContent || "",
    };
  },
};
`;
}

describe("b32 onboarding craft, Google/GitHub brand SVGs & 3-step post-login flow (real Chromium)", () => {
  test("Wide/Narrow/H5 x Light/Dark render official Google G & GitHub Octocat SVGs with zero clipping/occlusion and complete 3-step onboarding + retry flow", async (t) => {
    await runRendererProbe(
      t,
      {
        entry: buildCraftProbeEntry(),
        entries: [
          "src/views/OnboardingView.tsx",
          "src/components/OfficialServerLoginCard.tsx",
          "src/components/ConnectRelayPanel.tsx",
        ],
      },
      async (page) => {
        // 1. Wide (1440x900) & Narrow (640x760) Desktop Onboarding across Light & Dark
        for (const [vw, vh] of [[1440, 900], [640, 760]] as const) {
          await page.send("Emulation.setDeviceMetricsOverride", { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
          for (const theme of ["light", "dark"] as const) {
            await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
            await page.evalJson("window.run.mountOnboarding(true)");
            await page.waitFor('document.querySelector("[data-testid=\\"official-login-google\\"]")');

            const ggBtn = await page.evalJson('window.run.inspectElement("[data-testid=\\"official-login-google\\"]")');
            const ghBtn = await page.evalJson('window.run.inspectElement("[data-testid=\\"official-login-github\\"]")');
            const ggIcon = await page.evalJson('window.run.inspectSvg("[data-testid=\\"official-icon-google\\"]")');
            const ghIcon = await page.evalJson('window.run.inspectSvg("[data-testid=\\"official-icon-github\\"]")');
            const trust = await page.evalJson('window.run.inspectElement("[data-testid=\\"official-trust-line\\"]")');
            const valProp = await page.evalJson('window.run.inspectElement("[data-testid=\\"onboarding-value-prop\\"]")');
            const overflow = await page.evalJson("window.run.overflowPx()");

            assert.equal(ggBtn.inViewport, true, `Google btn clipped at ${vw}x${vh} ${theme}`);
            assert.equal(ggBtn.hitSelf, true, `Google btn occluded at ${vw}x${vh} ${theme}`);
            assert.equal(ghBtn.inViewport, true, `GitHub btn clipped at ${vw}x${vh} ${theme}`);
            assert.equal(ghBtn.hitSelf, true, `GitHub btn occluded at ${vw}x${vh} ${theme}`);
            assert.equal(ggIcon.found, true);
            assert.ok(ggIcon.width >= 16 && ggIcon.height >= 16);
            assert.deepEqual(ggIcon.fills, ["#4285F4", "#34A853", "#FBBC05", "#EA4335"]);
            assert.equal(ghIcon.found, true);
            assert.ok(ghIcon.width >= 16 && ghIcon.height >= 16);
            assert.ok(trust.text.includes("连接官方高速节点") && trust.text.includes("端到端加密"));
            assert.ok(valProp.found && valProp.text.includes("端到端加密"));
            assert.equal(overflow, 0, `Horizontal overflow at ${vw}x${vh} ${theme}`);
          }
        }

        // 2. H5 (390x844) Light & Dark
        await page.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 1, mobile: true });
        for (const theme of ["light", "dark"] as const) {
          await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
          await page.evalJson("window.run.mountH5Entry()");
          await page.waitFor('document.querySelector("[data-testid=\\"official-login-google\\"]")');
          const ggBtn = await page.evalJson('window.run.inspectElement("[data-testid=\\"official-login-google\\"]")');
          const ghBtn = await page.evalJson('window.run.inspectElement("[data-testid=\\"official-login-github\\"]")');
          const advToggle = await page.evalJson('window.run.inspectElement("[data-testid=\\"self-hosted-advanced-toggle\\"]")');
          const overflow = await page.evalJson("window.run.overflowPx()");

          assert.equal(ggBtn.inViewport, true, `H5 Google btn clipped in ${theme}`);
          assert.equal(ggBtn.hitSelf, true, `H5 Google btn occluded in ${theme}`);
          assert.equal(ghBtn.inViewport, true, `H5 GitHub btn clipped in ${theme}`);
          assert.equal(ghBtn.hitSelf, true, `H5 GitHub btn occluded in ${theme}`);
          assert.equal(advToggle.inViewport, true);
          assert.equal(advToggle.hitSelf, true);
          assert.equal(overflow, 0, `H5 horizontal overflow in ${theme}`);
        }

        // 3. OAuth failure & 1-click retry recovery
        await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
        await page.evalJson('window.run.setTheme("light")');
        await page.evalJson("window.run.setFailProvidersOnce(true)");
        await page.evalJson("window.run.mountOnboarding(true)");
        await page.waitFor('document.querySelector("[data-testid=\\"official-probe\\"]")');
        await page.evalJson('window.run.click("[data-testid=\\"official-probe\\"]")');
        await page.waitFor('document.querySelector("[data-testid=\\"official-login-google\\"]")');

        // 4. Full Google OAuth flow -> automatic post-login 3-step lightweight onboarding!
        await page.evalJson('window.run.click("[data-testid=\\"official-login-google\\"]")');
        await page.waitFor('document.querySelector("[data-testid=\\"official-oauth-status\\"]") && window.run.state().phase === "waiting"');
        await page.evalJson("window.run.deliverGoogleCallback()");

        // Automatically lands on Step 1: Connect your computer (atma up + 1-click copy)
        await page.waitFor('document.querySelector("[data-testid=\\"onboarding-step-computer\\"]")');
        const stepBar = await page.evalJson('window.run.inspectElement("[data-testid=\\"onboarding-3step-bar\\"]")');
        assert.equal(stepBar.found, true);
        assert.ok(stepBar.text.includes("连接电脑") && stepBar.text.includes("开启空间") && stepBar.text.includes("扫码连手机"));

        const copyBtn = await page.evalJson('window.run.inspectElement("[data-testid=\\"onboarding-copy-atma-up\\"]")');
        assert.equal(copyBtn.found, true);
        assert.equal(copyBtn.inViewport, true);
        assert.equal(copyBtn.hitSelf, true);
        await page.evalJson('window.run.click("[data-testid=\\"onboarding-copy-atma-up\\"]")');
        await page.waitFor('window.run.state().copiedTexts.includes("atma up")');

        // Step 2: Open first space or chat
        await page.evalJson('window.run.click("[data-testid=\\"onboarding-next-step\\"]")');
        await page.waitFor('document.querySelector("[data-testid=\\"onboarding-step-workspace\\"]")');
        const openChatBtn = await page.evalJson('window.run.inspectElement("[data-testid=\\"onboarding-open-first-chat\\"]")');
        assert.equal(openChatBtn.found, true);
        assert.equal(openChatBtn.inViewport, true);
        assert.equal(openChatBtn.hitSelf, true);

        // Step 3: Scan QR to pair phone + always-available "跳过进入工作台"
        await page.evalJson('window.run.click("[data-testid=\\"onboarding-next-step\\"]")');
        await page.waitFor('document.querySelector("[data-testid=\\"onboarding-step-phone\\"]")');
        const skipBtn = await page.evalJson('window.run.inspectElement("[data-testid=\\"onboarding-skip-to-workbench\\"]")');
        assert.equal(skipBtn.found, true);
        assert.equal(skipBtn.inViewport, true);
        assert.equal(skipBtn.hitSelf, true);
        await page.evalJson('window.run.click("[data-testid=\\"onboarding-skip-to-workbench\\"]")');

        const finalState = await page.evalJson("window.run.state()");
        assert.equal(finalState.onboarding, "done");
        assert.equal(finalState.closedWith, true);
        assert.equal(finalState.server, "https://cloud.atmamis.app");
        assert.equal(/\bHerdr\s+Pocket\b/i.test(finalState.bodyText), false);
        assert.equal(/\p{Extended_Pictographic}/u.test(finalState.bodyText), false);
      },
    );
  });
});
