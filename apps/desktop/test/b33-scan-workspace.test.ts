import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Simulate only unavailable native hardware, OS file selection and the network.
// Real QR pixels go through the production image loader, decoder, parser and pairing client.
const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import QRCode from "qrcode";
import { pairLink } from "@herdr-pocket/protocol";
import "/src/styles/tokens.css";
import "/src/styles/app.css";

window.__POCKET_OFFICIAL_RELAY_URL__ = "";
let denied = 0, selected = null, repeats = 0;
const attempts = [], lessons = [], releases = [];
const base = location.origin + "/team";
const code = "TEAM-4821";
Object.defineProperty(navigator, "mediaDevices", { value: {
  async getUserMedia() {
    denied++;
    throw new DOMException("denied", "NotAllowedError");
  },
} });
window.WebSocket = class extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
  readyState = 0;
  close() { this.readyState = 3; }
};
window.fetch = async (url, init = {}) => {
  if (new URL(url, location.href).pathname.endsWith("/v1/identity/hint")) return Response.json({ anchored:false });
  if (String(url).endsWith("/v1/pair")) {
    const body = JSON.parse(init.body);
    attempts.push([url === base + "/v1/pair", init.method, body.kind, body.via, body.code === code]);
    await new Promise(resolve => releases.push(resolve));
    return Response.json({ token: "viewer-fixture", device: { id:"viewer", name:"Viewer", kind:"viewer" } });
  }
  throw Error("unexpected network request");
};
document.addEventListener("click", e => {
  const input = e.target;
  if (!input.matches('input[type="file"]')) return;
  e.preventDefault();
  const data = new DataTransfer();
  data.items.add(selected);
  for (let i = 0; i < repeats; i++) {
    input.files = data.files;
    input.dispatchEvent(new Event("change", { bubbles:true }));
  }
}, true);
const { OnboardingView } = await import("/src/views/OnboardingView.tsx");
const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { settingsStore, updateSettings } = await import("/src/lib/store.ts");
const { stopRelayLink } = await import("/src/lib/relay.ts");
const { clearSession } = await import("/src/lib/bridge.ts");
const root = createRoot(document.getElementById("test"));
const by = id => document.querySelector('[data-testid="' + id + '"]');
const modal = () => document.querySelector('input[type="file"][accept="image/*"]')?.closest('[role="dialog"]');
const button = id => {
  if (id === "file" || id === "close") {
    const label = id === "file" ? /相册|截图|图片/ : /关闭|取消/;
    return [...(modal()?.querySelectorAll("button") ?? [])].find(b => label.test(b.innerText));
  }
  return by(id);
};
window.run = {
  attempts, lessons, modal, button, denied: () => denied,
  step: () => by("onboarding-dialog")?.dataset.step,
  connected: () => settingsStore.get().server === base && settingsStore.get().deviceId === "viewer",
  async mount(theme, official = false) {
    window.__POCKET_OFFICIAL_RELAY_URL__ = official ? location.origin : "";
    flushSync(() => root.render(null));
    stopRelayLink();
    await clearSession();
    updateSettings({ server:null, lastServer:null, deviceId:null, theme });
    document.documentElement.dataset.theme = theme;
    attempts.length = lessons.length = 0;
    flushSync(() => root.render(h(ToastProvider,null,h(OnboardingView, {
      frame:true, onLessonChange: id => lessons.push(id), onClose() { throw Error("unexpected close"); }
    }))));
  },
  async select(valid, viaWeb) {
    const raw = !valid ? base + "/unrelated?pair=" + code :
      viaWeb ? base + "/app/#pair=" + code : pairLink(base, code);
    const canvas = document.createElement("canvas");
    await QRCode.toCanvas(canvas, raw);
    const blob = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
    selected = new File([blob], "invite.png", { type:blob.type });
    // Two immediately consecutive deliveries must still redeem only once.
    repeats = valid ? 2 : 1;
  },
  release() { for (const done of releases.splice(0)) done(); },
  point(id) {
    const el = button(id);
    if (!el || el.disabled) return null;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width/2, y = r.top + r.height/2;
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return null;
    return el.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
  },
};
`;

test("加入工作台：相机被拒仍可导入二维码，拒收无关网址、关闭返回并只兑换一次", async t => {
  await runRendererProbe(t, {
    entry, entries: ["src/views/OnboardingView.tsx", "src/components/H5QrScannerModal.tsx"],
  }, async page => {
    const click = async (id: string) => {
      const point = await page.evalJson('run.point("' + id + '")');
      assert.ok(point, id + " must be visible, enabled and unobstructed");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, ...point, button:"left", clickCount:1 });
      }
    };
    const escape = async () => {
      for (const type of ["keyDown", "keyUp"]) await page.send("Input.dispatchKeyEvent", { type, key:"Escape", code:"Escape" });
    };
    const open = async () => {
      const before = await page.evalJson("run.denied()");
      await click("onboarding-scan");
      await page.waitFor('run.denied() > ' + before + ' && run.modal()?.querySelector("[role=alert]") && run.point("file")');
    };
    for (const [width, height] of [[390,844], [1440,900]]) {
      await page.setViewport(width, height);
      for (const theme of ["light", "dark"]) {
        await page.evalJson('run.mount("' + theme + '", true)');
        await page.waitFor('run.point("onboarding-invited")');
        await click("onboarding-invited");
        await page.waitFor('run.step() === "relay" && run.point("onboarding-scan")');
        await click("onboarding-back");
        await page.waitFor('run.step() === "welcome" && run.point("onboarding-official-btn")');
        assert.deepEqual(await page.evalJson("run.attempts"), []);
        await page.evalJson('run.mount("' + theme + '")');
        await click("onboarding-existing");
        await open();
        await escape();
        await page.waitFor('!run.modal() && run.point("onboarding-scan")');
        assert.equal(await page.evalJson("run.step()"), "relay");
        await open();
        await page.evalJson("run.select(false)");
        await click("file");
        await page.waitFor('/不是|无效|不支持|无法识别/.test(run.modal()?.innerText ?? "")');
        assert.deepEqual(await page.evalJson("run.attempts"), []);
        await click("close");
        await page.waitFor('!run.modal() && run.point("onboarding-back")');
        await click("onboarding-back");
        assert.equal(await page.evalJson("run.step()"), "welcome");

        await click("onboarding-existing");
        await open();
        await page.evalJson("run.select(true," + (theme === "dark") + ")");
        await click("file");
        await page.waitFor('run.attempts.length > 0 && run.button("file")?.disabled');
        assert.equal(await page.evalJson('run.button("close")?.disabled'), true, "兑换中关闭按钮不得绕过关退保护");
        await escape();
        assert.equal(await page.evalJson("!!run.modal()"), true);
        assert.equal(await page.evalJson("run.connected()"), false);
        await page.evalJson("run.release()");
        await page.waitFor('run.connected() && run.step() === "computer" && !run.modal()');
        assert.deepEqual(await page.evalJson("run.attempts"), [[true, "POST", "viewer", "qr", true]]);
        assert.deepEqual(await page.evalJson("run.lessons"), ["computer"]);
      }
    }
  });
});
