import assert from "node:assert/strict";
import test from "node:test";
import { officialServerAddress } from "../src/lib/officialServerAuth.ts";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const GLOBAL_KEY = "__POCKET_OFFICIAL_RELAY_URL__";

function withInjectedRelay(value: unknown, fn: () => void) {
  const g = globalThis as Record<string, unknown>;
  const had = Object.prototype.hasOwnProperty.call(g, GLOBAL_KEY);
  const prev = g[GLOBAL_KEY];
  if (value === undefined) delete g[GLOBAL_KEY];
  else g[GLOBAL_KEY] = value;
  try {
    fn();
  } finally {
    if (had) g[GLOBAL_KEY] = prev;
    else delete g[GLOBAL_KEY];
  }
}

test("officialServerAddress falls back to injected official relay URL only when server arg is omitted or empty", () => {
  withInjectedRelay(undefined, () => {
    assert.equal(officialServerAddress(), "");
    assert.equal(officialServerAddress(""), "");
    assert.equal(officialServerAddress(null), "");
    assert.equal(officialServerAddress("https://relay.atmamis.app/"), "https://relay.atmamis.app");
  });

  withInjectedRelay("https://cloud.atmamis.app///", () => {
    assert.equal(officialServerAddress(), "https://cloud.atmamis.app");
    assert.equal(officialServerAddress(""), "https://cloud.atmamis.app");
    assert.equal(officialServerAddress("   "), "https://cloud.atmamis.app");
    assert.equal(officialServerAddress(null), "https://cloud.atmamis.app");
    // Explicit valid server still takes precedence; invalid explicit server is rejected without fallback.
    assert.equal(officialServerAddress("https://self-hosted.atmamis.app/"), "https://self-hosted.atmamis.app");
    assert.equal(officialServerAddress("http://self-hosted.atmamis.app"), "");
  });

  withInjectedRelay("https://pocket.example.com", () => {
    assert.equal(officialServerAddress(), "");
    assert.equal(officialServerAddress(""), "");
  });
});

function buildProbeEntry(injectedRaw?: string) {
  const injectedAssign = injectedRaw === undefined
    ? `delete window.${GLOBAL_KEY};`
    : `window.${GLOBAL_KEY} = ${JSON.stringify(injectedRaw)};`;
  return `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
${injectedAssign}
window.fetch = async (url) => {
  if (String(url) === "https://cloud.atmamis.app/v1/auth/providers") {
    return Response.json({
      enabled: true,
      providers: { github: { enabled: true }, google: { enabled: true } },
      boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
    });
  }
  return new Response("not found", { status: 404 });
};
const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { ConnectRelayPanel } = await import("/src/components/ConnectRelayPanel.tsx");
createRoot(document.querySelector("#test")).render(
  createElement(ToastProvider, null, createElement(ConnectRelayPanel)),
);
window.run = {
  inspectPanel: () => {
  const officialCard = document.querySelector('[data-testid="official-server-login"]');
  const fixedAddr = document.querySelector('[data-testid="official-fixed-address"]');
  const editableAddr = document.querySelector('[data-testid="official-server-address"]');
  const changeBtn = document.querySelector('[data-testid="official-change-server"]');
  const githubBtn = document.querySelector('[data-testid="official-login-github"]');
  const googleBtn = document.querySelector('[data-testid="official-login-google"]');
  const advCard = document.querySelector('[data-testid="self-hosted-advanced"]');
  const advToggle = document.querySelector('[data-testid="self-hosted-advanced-toggle"]');
  const advBody = document.querySelector('[data-testid="self-hosted-advanced-body"]');
  const manualCard = document.querySelector('[data-testid="h5-manual-connect-card"]');
  const serverInput = document.querySelector('[data-testid="connect-server-input"]');
  return {
    hasOfficialCard: Boolean(officialCard),
    officialKind: officialCard?.getAttribute("data-server-kind") ?? null,
    officialIsPrimary: officialCard?.className.includes("primary") ?? false,
    officialHeading: officialCard?.querySelector(".choice-title")?.textContent?.trim() ?? null,
    fixedAddress: fixedAddr?.textContent?.trim() ?? null,
    hasEditableOfficialInput: Boolean(editableAddr),
    hasChangeServerBtn: Boolean(changeBtn),
    hasGithubBtn: Boolean(githubBtn),
    hasGoogleBtn: Boolean(googleBtn),
    hasAdvancedSection: Boolean(advCard),
    advancedExpanded: advToggle?.getAttribute("aria-expanded") ?? null,
    advancedToggleText: advToggle?.textContent?.trim() ?? null,
    hasAdvancedBody: Boolean(advBody),
    hasManualCard: Boolean(manualCard),
    hasSelfHostedInput: Boolean(serverInput),
  };
  },
};
`;
}

test("ConnectRelayPanel hides official entry completely when uninjected", async (t) => {
  await runRendererProbe(
    t,
    { entry: buildProbeEntry(undefined), entries: ["src/components/ConnectRelayPanel.tsx"] },
    async (page) => {
      await page.waitFor('document.querySelector("[data-testid=\\"h5-manual-connect-card\\"]")');
      const state = await page.evalJson("window.run.inspectPanel()");
      assert.equal(state.hasOfficialCard, false);
      assert.equal(state.hasAdvancedSection, false);
      assert.equal(state.hasManualCard, true);
    },
  );
});

test("ConnectRelayPanel rejects placeholder official relay domains and falls back to self-hosted", async (t) => {
  await runRendererProbe(
    t,
    { entry: buildProbeEntry("https://pocket.example.com"), entries: ["src/components/ConnectRelayPanel.tsx"] },
    async (page) => {
      await page.waitFor('document.querySelector("[data-testid=\\"h5-manual-connect-card\\"]")');
      const state = await page.evalJson("window.run.inspectPanel()");
      assert.equal(state.hasOfficialCard, false);
      assert.equal(state.hasAdvancedSection, false);
      assert.equal(state.hasManualCard, true);
    },
  );
});

test("ConnectRelayPanel shows fixed official login card by default and collapses self-hosted under Advanced when valid HTTPS is injected", async (t) => {
  await runRendererProbe(
    t,
    { entry: buildProbeEntry("https://cloud.atmamis.app/"), entries: ["src/components/ConnectRelayPanel.tsx"] },
    async (page) => {
      await page.waitFor('document.querySelector("[data-testid=\\"official-login-github\\"]")');
      const initial = await page.evalJson("window.run.inspectPanel()");
      assert.equal(initial.hasOfficialCard, true);
      assert.equal(initial.officialKind, "official");
      assert.equal(initial.officialIsPrimary, true);
      assert.equal(initial.officialHeading, "官方服务器登录");
      assert.equal(initial.fixedAddress, "https://cloud.atmamis.app");
      assert.equal(initial.hasEditableOfficialInput, false);
      assert.equal(initial.hasChangeServerBtn, false);
      assert.equal(initial.hasGithubBtn, true);
      assert.equal(initial.hasGoogleBtn, true);
      assert.equal(initial.hasAdvancedSection, true);
      assert.equal(initial.advancedExpanded, "false");
      assert.match(initial.advancedToggleText, /高级/);
      assert.equal(initial.hasAdvancedBody, false);
      assert.equal(initial.hasManualCard, false);

      // Expand "高级" to reveal self-hosted form.
      await page.evalJson('document.querySelector("[data-testid=\\"self-hosted-advanced-toggle\\"]").click()');
      await page.waitFor('document.querySelector("[data-testid=\\"self-hosted-advanced-body\\"]")');
      const expanded = await page.evalJson("window.run.inspectPanel()");
      assert.equal(expanded.advancedExpanded, "true");
      assert.equal(expanded.hasAdvancedBody, true);
      assert.equal(expanded.hasManualCard, true);
      assert.equal(expanded.hasSelfHostedInput, true);
    },
  );
});
