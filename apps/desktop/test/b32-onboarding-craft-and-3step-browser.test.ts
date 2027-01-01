/**
 * Real Headless Chromium acceptance suite for the redesigned first-run onboarding
 * and Google/GitHub sign-in experience across Wide (1440x900), Narrow (640x760),
 * and H5 (390x844) x Light & Dark themes.
 *
 * Verifies:
 *   1. Official 4-color Google G SVG & GitHub Octocat SVG render visibly inside buttons.
 *   2. Zero clipping, elementFromPoint zero occlusion, zero horizontal overflow, zero errors.
 *   3. Real OAuth click -> waiting state -> callback -> automatic transition to Post-Login
 *      standalone tasks (computer, workbench, assistant, phone) with a reversible
 *      path, on-demand QR and "进入工作台" on every page; browser invite fallback.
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
import "/src/styles/tokens.css";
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
let providerRequests = 0;
const pairKinds = [];

// Enrolling the viewer starts a background socket. Keep it offline; do not
// simulate a connected computer or allow the probe to open a real relay link.
window.WebSocket = class extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = WebSocket.CONNECTING;
  close() { this.readyState = WebSocket.CLOSED; }
};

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

window.fetch = async (input, init) => {
  const url = String(input);
  if (url === OFFICIAL + "/v1/auth/providers") {
    providerRequests++;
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
  if (url === OFFICIAL + "/v1/pair/codes") {
    const { kind } = JSON.parse(init?.body ?? "{}");
    pairKinds.push(kind);
    if (init?.method !== "POST" || !["host", "viewer"].includes(kind)) throw new Error("unexpected pairing request");
    const code = kind === "host" ? "HOST-1234" : "PHONE-1234";
    return Response.json({ code, link: OFFICIAL + "/p/" + code, expiresAt: futureExp });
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
    cursor: getComputedStyle(el).cursor,
    enabled: !el.matches(':disabled, [aria-disabled="true"]'),
    cx, cy,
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
      pairKinds: [...pairKinds],
      providerRequests,
      bodyText: document.body.textContent || "",
    };
  },
};
`;
}

describe("b32 onboarding craft, Google/GitHub brand SVGs & 4-step post-login flow (real Chromium)", () => {
  test("Wide/Narrow/H5 x Light/Dark render official Google G & GitHub Octocat SVGs with zero clipping/occlusion and complete 4-step onboarding + retry flow", async (t) => {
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
        const byId = (id: string) => `[data-testid="${id}"]`;
        const query = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`;
        const has = (id: string) => `!!${query(byId(id))}`;
        const button = async (id: string) => {
          const selector = id.startsWith("[") ? id : byId(id);
          await page.waitFor(query(selector));
          const el = await page.evalJson(`window.run.inspectElement(${JSON.stringify(selector)})`);
          assert.equal(el.found, true, id);
          assert.equal(el.inViewport, true, id + " clipped");
          assert.equal(el.hitSelf, true, id + " occluded");
          assert.equal(el.enabled, true, id + " disabled");
          assert.equal(el.cursor, "pointer", id);
          return el;
        };
        const tap = async (id: string) => {
          const { cx: x, cy: y } = await button(id);
          await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
          for (const type of ["mousePressed", "mouseReleased"]) {
            await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
          }
        };
        const probeCount = () => page.evalJson("window.run.state().providerRequests");
        const checkWelcome = async () => {
          await page.waitFor(has("onboarding-official-btn"));
          assert.equal(await page.evalJson(has("official-server-login")), false);
          assert.equal(await page.evalJson(has("onboarding-value-prop")), false);
          assert.doesNotMatch(await page.evalJson("window.run.state().bodyText"), /更多选项|稍后设置/);
          assert.equal(await page.evalJson("window.run.overflowPx()"), 0);
        };

        // 1. Wide (1440x900) & Narrow (640x760) Desktop Onboarding across Light & Dark
        for (const [vw, vh] of [[1440, 900], [640, 760]] as const) {
          await page.send("Emulation.setDeviceMetricsOverride", { width: vw, height: vh, deviceScaleFactor: 1, mobile: false });
          for (const theme of ["light", "dark"] as const) {
            await page.evalJson(`window.run.setTheme(${JSON.stringify(theme)})`);
            const before = await probeCount();
            await page.evalJson("window.run.mountOnboarding(true)");
            await checkWelcome();
            assert.equal(await probeCount(), before);
            await tap("onboarding-official-btn");
            await page.waitFor('document.querySelector("[data-testid=\\"official-login-google\\"]")');

            assert.equal(await probeCount(), before + 1);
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

        // 3. A browser without the native launcher can still join by invitation.
        await page.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
        await page.evalJson('window.run.setTheme("light")');
        await page.evalJson("window.run.setFailProvidersOnce(true)");
        await page.evalJson("window.run.mountOnboarding(true)");
        await checkWelcome();
        const before = await probeCount();
        await tap("onboarding-connect-relay-btn");
        await tap("onboarding-quick-start");
        await page.waitFor(has("onboarding-quick-continue"));
        assert.equal(await page.evalJson(`!!${query(byId("onboarding-quick-create") + ":enabled")}`), false);
        assert.doesNotMatch(await page.evalJson("window.run.state().bodyText"), /更多选项|稍后设置|打开终端|复制命令|--tunnel/);
        await tap("onboarding-quick-continue");
        await page.waitFor(has("onboarding-invite"));
        assert.equal(await page.evalJson("window.run.state().server"), null);
        await tap("onboarding-back");
        await button("onboarding-quick-continue");
        assert.deepEqual(await page.evalJson("window.run.state().copiedTexts"), []);
        await tap("onboarding-back");
        await page.waitFor(has("onboarding-quick-start"));
        assert.equal(await page.evalJson(has("onboarding-quick-continue")), false);
        await tap("onboarding-back");
        await checkWelcome();
        assert.equal(await probeCount(), before);

        // 4. OAuth failure & 1-click retry recovery.
        await tap("onboarding-official-btn");
        await page.waitFor(`window.run.state().providerRequests === ${before + 1} && window.run.state().phase === "idle" && ${has("official-probe")}`);
        assert.equal(await page.evalJson(has("official-login-google")), false);
        await tap("official-probe");
        await page.waitFor(has("official-login-google"));
        assert.equal(await probeCount(), before + 2);

        // 5. Full Google OAuth flow -> automatic post-login tasks.
        await tap("official-login-google");
        await page.waitFor('document.querySelector("[data-testid=\\"official-oauth-status\\"]") && window.run.state().phase === "waiting"');
        await page.evalJson("window.run.deliverGoogleCallback()");

        const steps = [
          ["computer", "setup-computer"],
          ["workbench", "setup-tour"],
          ["assistant", "setup-assistant"],
          ["phone", "setup-phone"],
        ] as const;
        const tasks = steps.map(([, id]) => byId(id)).join(",");
        const checkPage = async (index: number) => {
          const [name, action] = steps[index];
          await page.waitFor(query(`${byId("onboarding-dialog")}[data-step="${name}"]`));
          const actions = await page.evalJson(`[...document.querySelectorAll(${JSON.stringify(tasks)})].map(el => el.dataset.testid)`);
          assert.deepEqual(actions, [action]);
          await button(action);
          assert.equal(await page.evalJson(has("setup-next")), index < steps.length - 1);
          assert.equal(await page.evalJson(has("onboarding-back")), index > 0);
          assert.match((await button("setup-enter")).text, /工作台/);
          assert.equal(await page.evalJson("window.run.overflowPx()"), 0);
          assert.equal(await page.evalJson(has("onboarding-step-phone")), false);
          assert.equal(await page.evalJson("window.run.state().closedWith"), null);
        };
        await checkPage(0);
        assert.deepEqual(await page.evalJson("window.run.state().pairKinds"), []);
        await tap("setup-computer");
        const modal = '[data-tour="add-device-modal"]';
        await page.waitFor(query(modal));
        const hostPrompt = await page.evalJson(`${query(modal)}.innerText`);
        assert.match(hostPrompt, /电脑/);
        assert.doesNotMatch(hostPrompt, /选择新设备类型|接入手机/);
        assert.equal(await page.evalJson(`!!${query(modal + " .segmented")}`), false);
        await page.waitFor(query(byId("setup-host-copy") + ":enabled"));
        assert.match((await button("setup-host-copy")).text, /复制|拷贝/);
        await tap("setup-host-copy");
        await page.waitFor("window.run.state().copiedTexts.length === 1");
        const [hostCommand] = await page.evalJson("window.run.state().copiedTexts");
        assert.ok(hostCommand.includes("install-host.") && hostCommand.includes("HOST-1234"));
        assert.deepEqual(await page.evalJson("window.run.state().pairKinds"), ["host"]);
        await tap(modal + ' [aria-label="关闭"]');
        await page.waitFor("!" + query(modal));
        await checkPage(0);

        for (let index = 1; index < steps.length; index++) {
          await tap("setup-next");
          await checkPage(index);
          await tap("onboarding-back");
          await checkPage(index - 1);
          await tap("setup-next");
          await checkPage(index);
        }
        assert.deepEqual(await page.evalJson("window.run.state().pairKinds"), ["host"], "phone QR must be opt-in");
        await tap("setup-phone");
        const qr = byId("onboarding-step-phone") + ' img[alt="手机配对二维码"]';
        await page.waitFor(`${query(qr)}?.naturalWidth > 0`);
        assert.deepEqual(await page.evalJson("window.run.state().pairKinds"), ["host", "viewer"]);
        await tap("setup-enter");
        await page.waitFor("window.run.state().closedWith === true");

        const finalState = await page.evalJson("window.run.state()");
        assert.equal(finalState.onboarding, "done");
        assert.equal(finalState.deviceId, "dev_craft_viewer");
        assert.equal(finalState.closedWith, true);
        assert.equal(finalState.server, "https://cloud.atmamis.app");
        assert.equal(/\bHerdr\s+Pocket\b/i.test(finalState.bodyText), false);
        assert.equal(/\p{Extended_Pictographic}/u.test(finalState.bodyText), false);
      },
    );
  });
});
