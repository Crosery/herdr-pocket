import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Drive the real settings pane; only the native runtime is substituted. On reopen
// the status RPC stays pending, so the first badge must come from the warm cache.
const entry = `
import { createElement as h } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { PluginsPane } from "/src/views/settings/PluginsPane.tsx";
import { native } from "/src/lib/native.ts";
import { setConfig } from "/src/lib/config.ts";
const root = createRoot(document.querySelector("#test"));
const card = '[data-testid="sdk-plugin-card-browser"]';
const detail = '[data-testid="ext-detail-ai-browser"]';
const status = (source, running) => ({
  source, installed: source !== "none", running, installDir: "", downloading: false,
  progress: 0, nativeSurfaceSupported: false
});
const none = status("none", false);
const ready = status("installed", false);
const running = status("installed", true);
let current, reads, calls, generation = 0;
Object.assign(native, {
  cefSupported: () => true,
  onCefProgress: () => () => {},
  cefEngineStatus: async () => ++reads === 1 ? current : new Promise(() => {}),
  cefEngineInstall: async () => { calls.push("install"); return ready; },
  cefEngineStart: async () => { calls.push("start"); return running; },
  cefEngineUninstall: async () => { calls.push("uninstall"); return none; },
  cefEngineStop: async () => { calls.push("stop"); return status("dev", false); }
});
function mount() {
  flushSync(() => root.render(h(ToastProvider, null, h(PluginsPane, {key: ++generation, initialTab: "plugins"}))));
}
function open() {
  flushSync(() => document.querySelector(card + " .mkt-card-open-hit").click());
}
window.run = {
  async begin(action) {
    await setConfig("plugins.aiBrowser", true);
    current = { install: none, start: ready, uninstall: running, stop: status("dev", true) }[action];
    reads = 0;
    calls = [];
    mount();
  },
  badge: () => document.querySelector(detail + " .pk-badge")?.textContent,
  saved: () => JSON.parse(localStorage.getItem("herdr.plugins.cefStatus.v1")),
  act(label) {
    if (!label) document.querySelector(card + ' button[title="卸载"]').click();
    else {
      open();
      const button = [...document.querySelectorAll(detail + " button")].find(b => b.textContent.trim() === label);
      button.click();
    }
  },
  done: () => calls.length > 0,
  reopen() {
    mount();
    open();
    return { badge: this.badge(), reads, calls, saved: this.saved() };
  }
};`;

test("CEF changes survive reopening the marketplace before the next native status refresh", async t => {
  await runRendererProbe(t, { entry, entries: ["src/views/settings/PluginsPane.tsx"] }, async page => {
    const cases = [
      ["install", "下载内核", "none", "installed", false, "CEF 就绪"],
      ["start", "启动内核", "installed", "installed", true, "CEF 运行中"],
      ["uninstall", "", "installed", "none", false, "未安装"],
      ["stop", "", "dev", "dev", false, "CEF 就绪"],
    ] as const;
    for (const [action, button, initial, source, running, badge] of cases) {
      await t.test(action, async () => {
        await page.evalJson(`run.begin("${action}")`);
        await page.waitFor(`run.saved()?.source === "${initial}" && run.saved().running === ${!button}`);
        await page.evalJson(`run.act("${button}")`);
        await page.waitFor("run.done()");
        if (button) await page.waitFor(`run.badge() === "${badge}"`);
        const result = await page.evalJson("run.reopen()");
        assert.deepEqual(result.calls, [action]);
        assert.equal(result.reads, 2, "reopen must have initiated a pending revalidation");
        assert.deepEqual({
          badge: result.badge,
          source: result.saved.source,
          installed: result.saved.installed,
          running: result.saved.running,
        }, { badge, source, installed: source !== "none", running });
      });
    }
  });
});
