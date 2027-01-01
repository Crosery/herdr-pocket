import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Real app, invitation UI, QR encoding/decoding, session vault and pairing client.
// The isolated page owns its clipboard, clock and all transport boundaries.
const entry = `
import { createElement as h, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import jsQR from "jsqr";
import { pairAppLink, pairLink } from "@herdr-pocket/protocol";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
const origin = location.origin;
const base = origin + "/team";
let generation = 0;
let issued = 0;
let clipboard = "";
let now = Date.now();
const pairings = [], requests = [], connects = [];
const invites = new Map();
const read = id => document.querySelector('[data-testid="' + id + '"]');
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
const root = createRoot(document.getElementById("test"));
Object.defineProperty(navigator, "clipboard", { value: { async writeText(text) { clipboard = text; } } });
Object.defineProperty(navigator, "serviceWorker", { value: undefined });
window.WebSocket = class extends EventTarget {
  static CONNECTING = 0; static OPEN = 1; static CLOSED = 3;
  readyState = 0;
  constructor(url) { super(); connects.push(new URL(url).pathname); }
  send() {}
  close() { this.readyState = 3; }
};
function issue(server) {
  const code = "TEAM-" + String(++issued).padStart(4, "0");
  // Match the relay's default pairing lifetime. The clock advances explicitly in expire().
  const expiresAt = now + 10 * 60 * 1000;
  invites.set(code, { server, expiresAt });
  return { code, link: pairLink(server, code), invitationId: "invite-" + issued, expiresAt };
}
window.fetch = async (input, init = {}) => {
  const url = new URL(input.url ?? input, location.href);
  if (url.origin !== origin) throw Error("No external requests");
  const headers = new Headers(init.headers);
  if (url.pathname === "/team/v1/pair/codes") {
    requests.push([init.method, JSON.parse(init.body).kind, headers.has("authorization")]);
    return Response.json(issue(base));
  }
  if (url.pathname.endsWith("/v1/pair")) {
    const body = JSON.parse(init.body);
    const invite = invites.get(body.code);
    pairings.push([url.pathname, init.method, body.kind, body.via, headers.has("authorization")]);
    if (!invite || invite.expiresAt <= now || url.href !== invite.server + "/v1/pair") {
      return Response.json({error:{code:"unauthorized", message:"邀请已失效"}}, {status:401});
    }
    invites.delete(body.code);
    return Response.json({
      token: "viewer-fixture", tutorialStatus: 2,
      device: { id:"paired-" + pairings.length, name:"Viewer", kind:"viewer", passkeyLinked:true },
    });
  }
  if (url.pathname.endsWith("/v1/identity/hint")) return Response.json({anchored:false});
  return Response.json({});
};

const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { PairPhoneModal } = await import("/src/components/PairPhoneModal.tsx");
const { loadSession, clearSession } = await import("/src/lib/bridge.ts");
const { settingsStore, updateSettings, liveStore } = await import("/src/lib/store.ts");
const { startRelayLink, stopRelayLink } = await import("/src/lib/relay.ts");
const { setNativeWindowVisibility } = await import("/src/lib/energyClock.ts");
const { App } = await import("/src/App.tsx");
function mount(child) {
  flushSync(() => root.render(h(StrictMode,{key:++generation}, child)));
}
const image = () => document.querySelector('[data-tour="pair-phone-modal"] img');
window.run = {
  read, requests, pairings, connects,
  async sender(theme) {
    updateSettings({ server:base, deviceId:"sender", theme, tutorialStatus:2 });
    startRelayLink(base, "issuer-fixture");
    liveStore.set({link:"online"});
    document.documentElement.dataset.theme = theme;
    mount(h(ToastProvider,null,h(PairPhoneModal, { open:true, onOpenChange() {} })));
    await frame();
  },
  async scan() {
    const img = image();
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth; canvas.height = img.naturalHeight;
    const ctx = canvas.getContext("2d");
    ctx.drawImage(img, 0, 0);
    const data = ctx.getImageData(0,0,canvas.width,canvas.height).data;
    const payload = jsQR(data, canvas.width, canvas.height)?.data;
    const code = new URL(clipboard).hash.slice("#pair=".length);
    return { valid: payload === pairLink(base,code) && invites.has(code),
      address: clipboard === base + "/app/#pair=" + code,
      hidden: !document.body.innerText.includes(code),
      theme: getComputedStyle(document.documentElement).colorScheme };
  },
  image, copied: () => clipboard,
  expire() {
    now = Math.max(...Array.from(invites.values(), item => item.expiresAt));
    Date.now = () => now;
    setNativeWindowVisibility(false);
    setNativeWindowVisibility(true);
  },
  point(id) {
    const button = read(id);
    if (!button || button.disabled) return null;
    const r = button.getBoundingClientRect();
    const x = r.left + r.width/2, y = r.top + r.height/2;
    if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) return null;
    return button.contains(document.elementFromPoint(x,y)) ? {x,y} : null;
  },
  async boot(saved) {
    flushSync(() => root.render(null));
    stopRelayLink();
    if (!saved) await clearSession();
    updateSettings({server:null, deviceId:null});
    connects.length = 0;
    const url = saved ? origin + "/next/app/?pair=" + issue(origin + "/next").code : clipboard;
    history.replaceState(null, "", url);
    mount(h(App));
  },
  async current() {
    const saved = await loadSession();
    return {saved:saved?.deviceId, active:settingsStore.get().deviceId, clean:!location.hash && !location.search};
  },
  offerNative() {
    const server = origin + "/next";
    const url = pairAppLink(server, issue(server).code);
    window.__POCKET_OPEN_URL__(url);
    window.__POCKET_OPEN_URL__(url);
  },
};
`;

test("同一查看端邀请可扫码或浏览器直达；到期换码、已保存连接和原生邀请均不能误用旧状态", async t => {
  await runRendererProbe(t, { entry, entries: ["src/main.tsx", "src/components/PairPhoneModal.tsx"] }, async page => {
    const copy = "viewer-invite-copy", refresh = "viewer-invite-refresh";
    const cancel = "viewer-invite-cancel", accept = "viewer-invite-accept";
    const click = async (id: string) => {
      const point = await page.evalJson('run.point("' + id + '")');
      assert.ok(point, id + " must be visible, enabled and unobstructed");
      for (const type of ["mousePressed", "mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent", { type, ...point, button:"left", clickCount:1 });
      }
    };
    let count = 0;
    for (const [width, height] of [[1440,900], [390,844]]) {
      await page.setViewport(width, height);
      for (const theme of ["light", "dark"]) {
        await page.evalJson('run.sender("' + theme + '")');
        await page.waitFor("run.image()?.complete");
        await click(copy);
        assert.deepEqual(await page.evalJson("run.scan()"), { valid:true, address:true, hidden:true, theme });
        assert.equal(await page.evalJson("run.requests.length"), ++count);
        await page.evalJson("run.expire()");
        await page.waitFor('!run.image() && run.read("viewer-invite-copy").disabled');
        const previous = await page.evalJson("run.copied()");
        await click(refresh);
        await page.waitFor("run.image()?.complete");
        await click(copy);
        assert.notEqual(await page.evalJson("run.copied()"), previous);
        assert.deepEqual(await page.evalJson("run.scan()"), { valid:true, address:true, hidden:true, theme });
        assert.equal(await page.evalJson("run.requests.length"), ++count);
      }
    }
    assert.deepEqual(await page.evalJson("run.requests"), Array(count).fill(["POST", "viewer", true]));

    // Boot the actual H5 App at the copied /app/#pair= address. A fresh browser
    // redeems once; another incoming link must wait for stored-session restoration.
    await page.evalJson("run.boot(false)");
    await page.waitFor('run.connects.includes("/team/v1/ws") && run.pairings.length > 0 && !location.hash');
    assert.deepEqual(await page.evalJson("run.current()"), { saved:"paired-1", active:"paired-1", clean:true });
    const expected = [["/team/v1/pair", "POST", "viewer", "qr", false]];
    assert.deepEqual(await page.evalJson("run.pairings"), expected);

    await page.evalJson("run.boot(true)");
    await page.waitFor('run.point("viewer-invite-cancel")');
    assert.deepEqual(await page.evalJson("run.pairings"), expected);
    await click(cancel);
    await page.waitFor('!run.read("viewer-invite-accept")');
    assert.deepEqual(await page.evalJson("run.current()"), { saved:"paired-1", active:"paired-1", clean:true });

    await page.evalJson("run.offerNative()");
    await page.waitFor('run.point("viewer-invite-accept")');
    assert.deepEqual(await page.evalJson("run.pairings"), expected);
    await click(accept);
    await page.waitFor('run.connects.includes("/next/v1/ws")');
    assert.deepEqual(await page.evalJson("run.current()"), { saved:"paired-2", active:"paired-2", clean:true });
    assert.deepEqual(await page.evalJson("run.pairings"), [...expected, ["/next/v1/pair","POST","viewer","link",false]]);
  });
});
