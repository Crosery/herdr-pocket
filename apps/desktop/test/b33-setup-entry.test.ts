import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
window.__POCKET_OFFICIAL_RELAY_URL__ = "";
const policy = document.createElement("meta");
policy.httpEquiv = "Content-Security-Policy";
policy.content = "connect-src 'self'";
document.head.append(policy);
const workspace = {
  status: "unavailable", actions: [], copies: 0, invite: null,
  requests: [], streams: [], allowPairing: false, sessions: [],
};
window.__TAURI_INTERNALS__ = { async invoke(cmd, args) {
  if (cmd === "quick_workspace") {
    workspace.actions.push(args?.action);
    if (args?.action === "check") return { status: workspace.status };
    if (args?.action === "stop") {
      workspace.status = "ready";
      return { status: "stopped" };
    }
    if (args?.action !== "start") throw new Error("未知的工作台操作");
    workspace.status = "running";
    return { status: "started", link: workspace.invite ?? undefined };
  }
  if (cmd === "save_auth") {
    const { server, deviceId } = args.session;
    workspace.sessions.push({ server, deviceId });
    return;
  }
  if (cmd === "write_plain_clipboard") { workspace.copies++; return true; }
  return cmd === "hostd_status" ? { configured: false, running: false } : null;
} };
// Keep the real invite parser, relay client and onboarding state. Neither the
// native launcher nor the relay/clipboard is allowed out of this document.
Object.defineProperty(navigator, "clipboard", { value: {
  async writeText() { workspace.copies++; },
} });
window.WebSocket = class extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
  readyState = WebSocket.CONNECTING;
  close() { this.readyState = WebSocket.CLOSED; }
};
window.fetch = async (url, init = {}) => {
  if (new URL(url).pathname === "/v1/auth/stream-ticket") {
    workspace.streams.push({ url: String(url), method: init.method });
    return Response.json({ ticket: crypto.randomUUID() });
  }
  const { code, kind, via } = JSON.parse(init.body || "{}");
  workspace.requests.push({ url: String(url), method: init.method, code, kind, via });
  if (!workspace.allowPairing) {
    return Response.json({ error: { code: "bad_request", message: "邀请已过期" } }, { status: 400 });
  }
  if (workspace.pause) await new Promise(resolve => { workspace.resume = resolve; });
  return Response.json({
    token: crypto.randomUUID(),
    device: { id: "paired-viewer", kind: "viewer", name: "桌面端", online: true,
      createdAt: Date.now(), lastSeenAt: Date.now() },
  }, { status: 201 });
};
const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { OnboardingView } = await import("/src/views/OnboardingView.tsx");
const { settingsStore, updateSettings } = await import("/src/lib/store.ts");
const root = createRoot(document.getElementById("test"));
const el = id => document.querySelector('[data-testid="' + id + '"]');
window.run = {
  closed: [], workspace, el,
  step: () => el("onboarding-dialog")?.dataset.step,
  connection() {
    const { server, deviceId } = settingsStore.get();
    return { server, deviceId };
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
    assert.match(await page.evalJson('run.el("onboarding-quick-start").innerText'), /初始化|自建|搭建|部署|启动|创建/);
    await escape();
    assert.equal(await page.evalJson("run.step()"), "welcome");
    assert.deepEqual(await page.evalJson("run.closed"), []);

    assert.deepEqual(await page.evalJson("run.workspace.actions"), []);
    for (const [status, back] of [["unavailable", () => click("onboarding-back")], ["occupied", escape]] as const) {
      await page.evalJson(`run.workspace.status = "${status}"`);
      const previous = await page.evalJson("run.workspace.actions.length");
      await click("onboarding-quick-start");
      await step("quick");
      assert.equal(await page.evalJson('run.shown("onboarding-invite")'), false);
      await page.waitFor(`run.workspace.actions.length > ${previous}`);
      await visible("onboarding-quick-continue");
      assert.deepEqual(await page.evalJson(`run.workspace.actions.slice(${previous})`), ["check"]);
      assert.equal(await page.evalJson('run.el("onboarding-quick-stop")?.matches(":enabled") ?? false'), false);
      assert.doesNotMatch(await page.evalJson("document.body.innerText"), /打开终端|复制命令|--tunnel/);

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

    assert.deepEqual(await page.evalJson('run.workspace.actions.filter(a => a !== "check")'), []);
    assert.deepEqual(await page.evalJson("run.workspace.requests"), []);
    assert.equal(await page.evalJson("run.workspace.copies"), 0);
    for (const progress of ["new", "done"]) {
      await page.evalJson(`run.mount(true, "${progress}")`);
      await step("computer");
      await click("setup-enter");
      await page.waitFor('!run.shown("onboarding-dialog")');
      assert.equal(await page.evalJson("run.onboarding()"), "done");
    }
    assert.deepEqual(await page.evalJson("run.closed"), [true, true]);

    await t.test("只检查不启动；启动不等于接入，邀请缺失或配对失败可停止、重试，成功后才写入会话", async () => {
      const create = "onboarding-quick-create";
      const stop = "onboarding-quick-stop";
      const ready = (id: string) => page.waitFor(`run.shown("${id}") && !run.el("${id}").disabled`);
      const effects = () => page.evalJson('run.workspace.actions.filter(action => action !== "check")');
      const failed = async () => {
        await page.waitFor('document.querySelector(\'[role="alert"]\')?.innerText.trim()');
        await ready(create);
        assert.equal(await page.evalJson("run.step()"), "quick");
        assert.deepEqual(await page.evalJson("run.connection()"), { server: null, deviceId: null });
        assert.deepEqual(await page.evalJson("run.workspace.sessions"), []);
        assert.deepEqual(await page.evalJson("run.workspace.streams"), []);
        assert.equal(await page.evalJson("run.onboarding()"), "new");
        assert.equal(await page.evalJson('run.shown("setup-enter")'), false);
      };

      await page.evalJson('run.workspace.status = "ready"; run.mount(false)');
      await step("welcome");
      await click("onboarding-quick-start");
      await ready(create);
      assert.deepEqual(await effects(), []);
      assert.match(await page.evalJson("document.body.innerText"), /公开|公网|互联网/);
      // A started process without an invitation is stoppable, but not a session.
      await click(create);
      await failed();
      assert.deepEqual(await effects(), ["start"]);
      assert.deepEqual(await page.evalJson("run.workspace.requests"), []);
      await click(stop);
      await page.waitFor('!run.shown("onboarding-quick-stop")');
      await ready(create);
      assert.deepEqual(await effects(), ["start", "stop"]);

      // The native quick-launch contract is an HTTPS, single-label temporary
      // tunnel. A valid *manual* invitation on another origin must not be redeemed.
      const server = "https://pocket-setup.trycloudflare.com";
      const expired = "MEOW-4821";
      const fresh = "TEAM-4821";
      const start = async (origin: string, code: string) => {
        await page.evalJson(`run.workspace.invite = ${JSON.stringify(origin + "/p/" + code)}`);
        await click(create);
      };
      await start(server + ".example.com", expired);
      await failed();
      assert.deepEqual(await effects(), ["start", "stop", "start"]);
      assert.deepEqual(await page.evalJson("run.workspace.requests"), []);

      const request = (code: string) => ({ url: server + "/v1/pair", method: "POST", kind: "viewer", via: "link", code });
      await start(server, expired);
      await page.waitFor("run.workspace.requests.length > 0");
      await failed();
      assert.deepEqual(await page.evalJson("run.workspace.requests"), [request(expired)]);
      await page.evalJson("run.workspace.allowPairing = true");
      await start(server, fresh);
      await step("computer");
      const viewer = { server, deviceId: "paired-viewer" };
      assert.deepEqual(await page.evalJson("run.workspace.requests"), [request(expired), request(fresh)]);
      await page.waitFor("run.workspace.streams.length > 0");
      assert.deepEqual(await page.evalJson("run.workspace.streams"), [
        { url: server + "/v1/auth/stream-ticket", method: "POST" },
      ]);
      assert.deepEqual(await page.evalJson("run.workspace.sessions"), [viewer]);
      assert.deepEqual(await page.evalJson("run.connection()"), viewer);
      assert.deepEqual(await effects(), ["start", "stop", "start", "start", "start"]);
      assert.equal(await page.evalJson("run.workspace.copies"), 0);
      await click("setup-enter");
      await page.waitFor('!run.shown("onboarding-dialog")');
      assert.equal(await page.evalJson("run.onboarding()"), "done");
      assert.deepEqual(await page.evalJson("run.closed"), [true, true, true]);
    });

    await t.test("离开自建流程后返回的配对回包不覆盖已恢复的工作台", async () => {
      const saved = await page.evalJson("run.workspace.sessions");
      await page.evalJson('Object.assign(run.workspace, { pause:true, status:"ready", allowPairing:true, invite:"https://pocket-setup.trycloudflare.com/p/TEAM-4821" }); run.mount(false)');
      await step("welcome");
      await click("onboarding-quick-start");
      await click("onboarding-quick-create");
      await page.waitFor('typeof run.workspace.resume === "function"');
      await click("onboarding-back");
      await step("welcome");
      await page.evalJson('run.mount(true, "done")');
      await step("computer");
      const restored = await page.evalJson("run.connection()");
      await page.evalJson('run.workspace.resume(); new Promise(resolve => requestAnimationFrame(() => resolve(true)))');
      assert.deepEqual(await page.evalJson("run.connection()"), restored);
      assert.deepEqual(await page.evalJson("run.workspace.sessions"), saved);
      assert.equal(await page.evalJson("run.onboarding()"), "done");
    });
  });
});
