import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Reproduce the observed 56-tab session without connecting a host or sending keys.
const TAB_COUNT = 56;
const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { DesktopShell } from "/src/shell/DesktopShell.tsx";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { DEMO_URL } from "/src/lib/mock.ts";
import { liveStore, settingsStore } from "/src/lib/store.ts";
import { shellStore, openAgentTab, setActiveTab, setWorkbenchMode, openSettingsFrame, closeSettingsFrame } from "/src/shell/shellStore.ts";
import { collectShellContext } from "/src/lib/perfTelemetry.ts";
import { fontCatalogStore } from "/src/lib/fonts.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";

settingsStore.set({ ...settingsStore.get(), server: DEMO_URL });
const agents = Array.from({ length: ${TAB_COUNT} }, (_, i) => ({
  key: "demo/hc:t" + i, localId: "t" + i, deviceId: "demo", source: "hc", harness: "codex",
  title: "Session " + i, where: "Example / " + i, status: "idle", isShell: false,
  updatedAt: i + 1, sessionKey: "example-" + i,
}));
liveStore.set({ ...liveStore.get(), agents: { demo: agents },
  spaces: { demo: [{ id: "example", name: "Example", active: true, tabs: agents.length, terminals: agents.length }] },
});
for (const a of agents) openAgentTab(a.key, "chat", { trigger: "auto" });
const noop = () => {};
createRoot(document.querySelector("#test")).render(h(ToastProvider, null, h(DesktopShell, {
  collapsed: false, canToggleSidebar: true, onToggleSidebar: noop, onPairPhone: noop, onConnectRelay: noop, onReopenGuide: noop,
})));
window.run = async () => {
  const paint = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const count = () => document.querySelectorAll(".v3-tab-layer").length;
  const pressure = (level, source) => window.dispatchEvent(new CustomEvent(
    level ? "pocket:memory-pressure" : "pocket:memory-pressure-clear", { detail: { level, source } },
  ));
  setWorkbenchMode("assistant", { sync: false });
  await paint();
  pressure("hard");
  pressure("soft", "macos-kernel");
  pressure(null, "macos-kernel");
  const hidden = count();
  const hiddenLayout = collectShellContext().layout;
  setWorkbenchMode("work", { sync: false });
  await paint();
  const tabs = shellStore.get().tabs;
  const mounts = [];
  for (const tab of [tabs[0], tabs.at(-1), tabs[1]]) {
    setActiveTab(tab.id);
    await paint();
    mounts.push(count());
  }
  const activeLayout = collectShellContext().layout;
  pressure(null);
  await paint();
  setActiveTab(tabs[0].id);
  await paint();
  const released = count();
  // Both fallback detectors compare a candidate font to the generic sans and mono
  // metrics. Count only those probes, not unrelated text rendered by the app.
  const ctx = CanvasRenderingContext2D.prototype;
  const measure = ctx.measureText;
  let probes = 0;
  ctx.measureText = function(text) {
    if (this.font.endsWith(", monospace") || this.font.endsWith(", sans-serif")) probes++;
    return measure.call(this, text);
  };
  const checkFonts = async catalog => {
    probes = 0;
    fontCatalogStore.set(catalog);
    openSettingsFrame("look");
    await paint();
    const controls = document.querySelectorAll(".sf-term-font-ctrl").length;
    closeSettingsFrame();
    await paint();
    return { controls, probes };
  };
  const nativeCatalog = await checkFonts({ uiFamilies: ["Example UI"], families: ["Example Mono"] });
  const fallback = await checkFonts(null);
  ctx.measureText = measure;
  return { hidden, hiddenLayout, mounts, activeLayout, released, logical: shellStore.get().tabs.length, nativeCatalog, fallback };
};
`;

test("T-063: memory pressure received while the workbench is unmounted survives tab switches until its own clear", async t => {
  await runRendererProbe(t, { entry, entries: ["src/shell/DesktopShell.tsx"] }, async page => {
    await page.waitFor("document.querySelector('.v3-tab-layer.is-active')");
    const result = await page.evalJson("window.run()");
    assert.equal(result.logical, TAB_COUNT);
    assert.equal(result.hidden, 0);
    assert.deepEqual(result.mounts, [1, 1, 1]);
    assert.equal(result.hiddenLayout.mountedTabs, result.hidden);
    assert.equal(result.hiddenLayout.splitPanes, 0);
    assert.equal(result.activeLayout.mountedTabs, 1);
    assert.equal(result.activeLayout.totalTabs, TAB_COUNT);
    assert.ok(result.released > 1, "warm tabs resume after real recovery");
    assert.deepEqual(result.nativeCatalog, { controls: 2, probes: 0 }, "installed UI and terminal lists must bypass canvas discovery");
    assert.equal(result.fallback.controls, 2);
    assert.ok(result.fallback.probes > 0, "browser and unavailable native catalogs retain detection");
  });
});
