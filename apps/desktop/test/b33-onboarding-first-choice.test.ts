import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Only the native host and HTTP boundary are simulated. In particular, exercise
// the real invite parser, controlled fields, form submission and relay client.
const entry = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/welcome.css";
import "/src/styles/entry-polish.css";

let statusRead = false;
const requests = [];
window.__POCKET_OFFICIAL_RELAY_URL__ = "";
window.__TAURI_INTERNALS__ = {
  async invoke(cmd) {
    if (cmd === "hostd_status") {
      statusRead = true;
      return { configured: false, running: false };
    }
    return null;
  },
};
window.fetch = async (url, init = {}) => {
  const { code, via } = JSON.parse(init.body || "{}");
  requests.push({ url: String(url), method: init.method, code, via });
  return Response.json({ error: { code: "bad_request", message: "配对码已过期" } }, { status: 400 });
};

const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { OnboardingView } = await import("/src/views/OnboardingView.tsx");
const { settingsStore, updateSettings } = await import("/src/lib/store.ts");
const root = createRoot(document.getElementById("test"));
const by = id => document.querySelector('[data-testid="' + id + '"]');
const visible = el => !!el && el.checkVisibility({ opacityProperty: true, visibilityProperty: true })
  && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
const dialog = () => by("onboarding-dialog");
let generation = 0;
let closed = false;
window.run = {
  mount(theme) {
    statusRead = false;
    closed = false;
    document.documentElement.dataset.theme = theme;
    updateSettings({ server: null, lastServer: null, deviceId: null, onboarding: "new", theme });
    root.render(createElement(ToastProvider, { key: ++generation },
      createElement(OnboardingView, { frame: true, onClose: () => { closed = true; } })));
  },
  by, requests,
  ready: () => statusRead && visible(by("onboarding-connect-relay-btn")),
  signedOut: () => !closed && !settingsStore.get().server && !settingsStore.get().deviceId,
  text: () => dialog().innerText,
  shown: id => visible(by(id)),
  error() {
    const el = dialog().querySelector('[role="alert"]');
    return visible(el) ? el.innerText : "";
  },
  ids: selector => [...dialog().querySelectorAll(selector)].filter(visible).map(el => el.dataset.testid || el.tagName).sort(),
  point(id) {
    const el = by(id);
    if (!visible(el)) return null;
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      x, y, enabled: !el.disabled,
      inBounds: r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight,
      hit: el.contains(hit),
    };
  },
};
`;

test("未登录桌面首屏只给出连接、演示与更多；邀请和手动配对不串用隐藏草稿，错误后可返回", async (t) => {
  await runRendererProbe(t, {
    entry,
    entries: ["src/views/OnboardingView.tsx", "src/components/ConnectRelayPanel.tsx"],
  }, async (page) => {
    const connect = "onboarding-connect-relay-btn";
    const demo = "onboarding-demo-btn";
    const more = "onboarding-more";
    const workspace = "onboarding-workspace-import-btn";
    const invite = "onboarding-invite";
    const server = "connect-server-input";
    const code = "onboarding-code";
    const pair = "onboarding-pair";
    const relay = "https://pocket.example.com";
    const typedRelay = "https://team.example.com";
    const linkCode = "MEOW-4821";
    const typedCode = "TEAM-4821";
    const expected: { url: string; method: string; code: string; via: string }[] = [];

    const point = async (id: string) => {
      const p = await page.evalJson(`run.point(${JSON.stringify(id)})`);
      assert.ok(p?.inBounds && p.hit, `${id} 不可见、越界或被遮挡：${JSON.stringify(p)}`);
      return p;
    };
    const click = async (id: string) => {
      const { x, y, enabled } = await point(id);
      assert.ok(enabled, id + " 不可用");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      }
    };
    const fill = async (id: string, text: string) => {
      await click(id);
      const field = `run.by(${JSON.stringify(id)})`;
      assert.ok(await page.evalJson(`document.activeElement === ${field}`), id + " 未获焦");
      await page.evalJson(`${field}.select()`);
      await page.send("Input.insertText", { text });
      await page.waitFor(`${field}.value === ${JSON.stringify(text)}`);
    };
    const fields = async (...ids: string[]) => {
      assert.deepEqual(await page.evalJson('run.ids("input, textarea")'), ids.sort());
      assert.doesNotMatch(await page.evalJson("run.text()"), /Google|GitHub/i);
    };
    const welcome = async () => {
      await page.waitFor("run.ready()");
      await fields();
      assert.deepEqual(await page.evalJson('run.ids("button, summary, a[href]")'), [connect, demo, more].sort());
      for (const id of [connect, demo, more]) assert.ok((await point(id)).enabled);
      assert.equal(await page.evalJson(`run.shown("${workspace}")`), false);
      assert.ok(await page.evalJson("run.signedOut()"));
    };
    const rejectPair = async (address: string, value: string, via: "typed" | "link") => {
      expected.push({ url: address + "/v1/pair", method: "POST", code: value, via });
      await click(pair);
      await page.waitFor('run.error() && !run.by("onboarding-pair").disabled');
      assert.match(await page.evalJson("run.error()"), /过期/);
      assert.deepEqual(await page.evalJson("run.requests"), expected);
      assert.ok(await page.evalJson("run.signedOut()"));
    };

    const rejectIncompleteInvite = async (text: string) => {
      await fill(invite, text);
      assert.equal(await page.evalJson("run.error()"), "");
      await click(pair);
      await page.waitFor('run.error() && !run.by("onboarding-pair").disabled');
      assert.match(await page.evalJson("run.error()"), /邀请链接/);
      assert.deepEqual(await page.evalJson("run.requests"), expected, "无完整邀请时不能改用隐藏或过期的配对信息");
      assert.ok(await page.evalJson("run.signedOut()"));
    };

    // Same wide and narrow desktop sizes as the existing sign-in browser suite.
    for (const [width, height] of [[640, 760], [1440, 900]]) {
      for (const theme of ["light", "dark"]) {
        await page.send("Emulation.setDeviceMetricsOverride", { width, height, mobile: false, deviceScaleFactor: 1 });
        await page.evalJson(`run.mount("${theme}")`);
        await welcome();
        await click(more);
        await page.waitFor(`run.shown("${workspace}")`);
        assert.ok((await point(workspace)).enabled);
        await click(more);
        await welcome();

        await click(connect);
        await page.waitFor(`run.shown("${invite}")`);
        await fields(invite);
        await fill(invite, relay + "/p/" + linkCode);
        await rejectPair(relay, linkCode, "link");
        await rejectIncompleteInvite("这不是邀请链接");

        await click("onboarding-use-code");
        await fields(server, code);
        await fill(server, typedRelay);
        await fill(code, typedCode);
        await rejectPair(typedRelay, typedCode, "typed");
        await click("onboarding-use-invite");
        await fields(invite);
        // A valid bare code is not a complete invite: never borrow the hidden server.
        await rejectIncompleteInvite(linkCode);
        await click("onboarding-back");
        await welcome();
        assert.deepEqual(await page.evalJson("run.requests"), expected);
      }
    }
  });
});
