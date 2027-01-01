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
let requests = 0;
window.fetch = async () => { requests++; throw new Error("初始化导航不应联网"); };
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
const el = id => document.querySelector('[data-testid="' + id + '"]');
const commands = () => document.querySelectorAll('.pk-dialog[role="dialog"] pre');
window.run = {
  closed: [], copied, el,
  requests: () => requests,
  step: () => el("onboarding-dialog")?.dataset.step,
  commandsOpen: () => commands().length > 0,
  commandsMatch() {
    const plan = quickRelaySetup();
    const shown = [...commands()].filter(node => node.checkVisibility()).map(node => node.textContent);
    return [plan.command, plan.setupCommand, plan.stopCommand].every(command => shown.includes(command));
  },
  mount(connected, onboarding = "new") {
    const server = connected ? "https://pocket.example.com" : null;
    updateSettings({ server, lastServer: server, deviceId: connected ? "viewer" : null, onboarding });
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

test("未连接不能跳过初始化；命令弹窗和邀请页按来路返回，已连接可进入工作台", async (t) => {
  await runRendererProbe(t, { entry, entries: ["src/views/OnboardingView.tsx"] }, async (page) => {
    const visible = (id: string) => page.waitFor(`run.shown("${id}")`);
    const step = (name: string) => page.waitFor(`run.step() === "${name}"`);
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
    await step("welcome");
    await visible("onboarding-quick-start");
    assert.doesNotMatch(await page.evalJson("document.body.innerText"), /稍后设置|返回工作台|更多选项|演示|导入/);
    assert.match(await page.evalJson('run.el("onboarding-quick-start").innerText'), /初始化|自建|搭建|部署|启动/);
    await escape();
    assert.equal(await page.evalJson("run.step()"), "welcome");
    assert.deepEqual(await page.evalJson("run.closed"), []);

    for (const back of [() => click("onboarding-back"), escape]) {
      await click("onboarding-quick-start");
      await step("quick");
      assert.equal(await page.evalJson('run.shown("onboarding-invite")'), false);
      const previous = await page.evalJson('run.copied.length');
      const copyLabel = await page.evalJson('run.el("onboarding-quick-copy").innerText');
      await click("onboarding-quick-copy");
      await page.waitFor(`run.copied.length > ${previous}`);
      assert.equal(await page.evalJson("run.copied.at(-1)"), true, "复制的是本机平台的启动命令");
      await page.waitFor(`run.el("onboarding-quick-copy").innerText !== ${JSON.stringify(copyLabel)} || !!document.querySelector('[role="status"],[role="alert"]')`);
      await click("onboarding-commands");
      await page.waitFor("run.commandsOpen()");
      assert.ok(await page.evalJson("run.commandsMatch()"), "弹窗应提供初始化、重新获取邀请和停止命令");
      await escape();
      await page.waitFor("!run.commandsOpen()");
      assert.equal(await page.evalJson("run.step()"), "quick", "Esc 只能关闭最上层弹窗");

      await click("onboarding-quick-continue");
      await step("relay");
      await visible("onboarding-invite");
      await back();
      await step("quick");
      await visible("onboarding-quick-continue");
      await back();
      await step("welcome");

      await click("onboarding-existing");
      await step("relay");
      await visible("onboarding-invite");
      await back();
      await step("welcome");
      assert.equal(await page.evalJson("run.onboarding()"), "new");
      assert.deepEqual(await page.evalJson("run.closed"), []);
    }

    assert.deepEqual(await page.evalJson("run.copied"), [true, true]);
    assert.equal(await page.evalJson("run.requests()"), 0);
    for (const progress of ["new", "done"]) {
      await page.evalJson(`run.mount(true, "${progress}")`);
      await step("computer");
      await click("setup-enter");
      await page.waitFor('!run.shown("onboarding-dialog")');
      assert.equal(await page.evalJson("run.onboarding()"), "done");
    }
    assert.deepEqual(await page.evalJson("run.closed"), [true, true]);
  });
});
