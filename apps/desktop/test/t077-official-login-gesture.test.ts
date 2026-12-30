import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Keep the authorization request pending until canceled. No provider navigation
// or credentials: the login flow only reserves the browser popup under a click.
const entry = `
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { OfficialServerLoginCard } from "/src/components/OfficialServerLoginCard.tsx";

const bubbled = [], gestures = [], aborted = [];
let lastClick;
const id = e => e.target.closest("button")?.dataset.testid;
document.addEventListener("click", e => { lastClick = e; }, true);
document.addEventListener("click", e => bubbled.push(id(e)));
window.open = url => {
  const click = lastClick;
  const popup = {closed: false, close() { this.closed = true; }};
  gestures.push(() => ({
    button: id(click), url, prevented: click.defaultPrevented, closed: popup.closed
  }));
  if (!navigator.userActivation.isActive || click.eventPhase === Event.NONE) throw Error("Missing user gesture");
  return popup;
};
window.fetch = async (url, { signal }) => {
  if (url === location.origin + "/v1/auth/providers") return Response.json({
    enabled: true, providers: { github: {enabled: true}, google: {enabled: true} },
    boundary: {authPlane: "control_plane", canDecryptE2eeContent: false}
  });
  if (!url.startsWith(location.origin + "/v1/auth/oauth/")) throw Error("Unexpected request");
  return new Promise((_,reject) => signal.addEventListener("abort", () => {
    aborted.push(new URL(url).pathname);
    reject(signal.reason);
  }, {once: true}));
};
createRoot(document.querySelector("#test")).render(createElement(OfficialServerLoginCard, {server:location.origin}));
window.run = {
  button: name => document.querySelector('[data-testid="official-' + name + '"]'),
  inspect: () => ({bubbled, aborted, gestures: gestures.map(read => read())})
};`;

test("only provider clicks reserve a popup without reaching document shortcuts; cancel remains usable", async t => {
  await runRendererProbe(t, {entry, entries:["src/components/OfficialServerLoginCard.tsx"]}, async page => {
    const click = async (name: string) => {
      const button = `run.button("${name}")`;
      await page.waitFor(button);
      const { x, y } = await page.evalJson(`(() => {
        const b = ${button};
        b.scrollIntoView({block:"center"});
        const r = b.getBoundingClientRect();
        return {x:r.left+r.width/2, y:r.top+r.height/2};
      })()`);
      for (const type of ["mousePressed","mouseReleased"]) {
        await page.send("Input.dispatchMouseEvent",{type,x,y,button:"left",clickCount:1});
      }
    };
    const providers = ["github", "google"];
    await click("login-toggle");
    for (const provider of providers) {
      await click("probe");
      await click("login-" + provider);
      await click("login-cancel");
      await page.waitFor('run.button("probe")');
    }
    await click("login-toggle");
    await page.waitFor('!run.button("probe")');
    assert.deepEqual(await page.evalJson("run.inspect()"), {
      bubbled: ["official-login-toggle", ...providers.flatMap(() => ["official-probe", "official-login-cancel"]), "official-login-toggle"],
      gestures: providers.map(provider => ({button:"official-login-" + provider, url:"about:blank", prevented:false, closed:true})),
      aborted: providers.map(provider => "/v1/auth/oauth/" + provider + "/start"),
    });
  });
});
