import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
window.__POCKET_OFFICIAL_RELAY_URL__ = "";
window.__TAURI_INTERNALS__ = { async invoke(cmd) {
  return cmd === "hostd_status" ? { configured: false, running: false } : null;
} };
window.fetch = async () => { throw new Error("初始化导航不应联网"); };
const { quickRelaySetup } = await import("/src/lib/quickRelaySetup.ts");
// Exercise the real copy action without touching the OS clipboard or executing the command.
const copied = [];
Object.defineProperty(navigator, "clipboard", { value: {
  async writeText(text) { copied.push(text === quickRelaySetup().command); },
} });
const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { OnboardingView } = await import("/src/views/OnboardingView.tsx");
const { settingsStore, updateSettings } = await import("/src/lib/store.ts");
const root = createRoot(document.getElementById("test"));
const el = id => id === "返回工作台"
  ? [...document.querySelectorAll("button")].find(b => b.innerText.trim() === id)
  : document.querySelector('[data-testid="onboarding-' + id + '"]');
window.run = {
  closed: [], copied, el,
  mount(connected) {
    const server = connected ? "https://pocket.example.com" : null;
    updateSettings({ server, lastServer: server, deviceId: connected ? "viewer" : null, onboarding: connected ? "done" : "new" });
    root.render(h(ToastProvider, { key: String(connected) }, h(OnboardingView, {
      overlay: true, frame: true, onClose(finished) { run.closed.push(finished); root.render(null); }
    })));
  },
  shown: id => !!el(id)?.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
  onboarding: () => settingsStore.get().onboarding,
  point(id) {
    const node = el(id);
    node.scrollIntoView({block:"nearest", behavior:"instant"});
    const r = node.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    return !node.disabled && node.contains(document.elementFromPoint(x, y)) ? { x, y } : null;
  },
};
`;

test("未连接不能跳过初始化；快速初始化与邀请同页且可一步返回，已连接可返回工作台", async (t) => {
  await runRendererProbe(t, { entry, entries: ["src/views/OnboardingView.tsx"] }, async (page) => {
    const visible = (id: string) => page.waitFor(`run.shown("${id}")`);
    const click = async (id: string) => {
      await visible(id);
      const point = await page.evalJson(`run.point("${id}")`);
      assert.ok(point, id + " 不可点击");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, ...point, button: "left", clickCount: 1 });
      }
    };
    const escape = async () => {
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key: "Escape", code: "Escape" });
    };
    await page.evalJson("run.mount(false)");
    await visible("connect-relay-btn");
    assert.doesNotMatch(await page.evalJson("document.body.innerText"), /稍后设置|返回工作台/);
    assert.match(await page.evalJson('run.el("connect-relay-btn").innerText'), /快速初始化/);
    await escape();
    assert.deepEqual(await page.evalJson("run.closed"), []);

    for (const back of [() => click("back"), escape]) {
      await click("connect-relay-btn");
      await visible("quick-setup");
      await visible("invite");
      await click("quick-copy");
      await page.waitFor('run.el("quick-copy").innerText.includes("已复制")');
      await back();
      await visible("connect-relay-btn");
      assert.equal(await page.evalJson("run.onboarding()"), "new");
      assert.deepEqual(await page.evalJson("run.closed"), []);
    }

    assert.deepEqual(await page.evalJson("run.copied"), [true, true]);
    await page.evalJson("run.mount(true)");
    await click("返回工作台");
    await page.waitFor('!run.shown("dialog")');
    assert.deepEqual(await page.evalJson("run.closed"), [false]);
    assert.equal(await page.evalJson("run.onboarding()"), "done");
  });
});
