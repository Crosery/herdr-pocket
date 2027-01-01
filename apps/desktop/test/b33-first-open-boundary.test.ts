import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Control resolution, not elapsed time: a completion can race the close action.
// The product benchmark measures click-to-paint separately on the built app.
const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { useLayoutEffect } from "react";
import { FirstOpenBoundary, onFirstMount } from "/src/components/FirstOpenBoundary.tsx";
const mount = document.createElement("div");
document.body.appendChild(mount);
const root = createRoot(mount);
let calls = 0, loads = 0, commits = 0;
const module = Promise.withResolvers();
const renders = [];
function Frame({open, section}) {
  renders.push([open,section]);
  return open ? h("div", {role:"region"}, section) : null;
}
const Surface = onFirstMount(() => {
  calls++;
  return module.promise;
}, () => {
  loads++;
  return h("div", {role:"status"}, "loading");
});
function Owner({mounted, open, section}) {
  useLayoutEffect(() => { commits++; });
  return mounted ? h(FirstOpenBoundary, {open}, h(Surface,{open,section})) : null;
}
window.run = {
  draw(open, section) { root.render(h(Owner, {mounted:true,open,section})); },
  remove() { root.render(h(Owner, {mounted:false})); },
  resolve() { module.resolve(Frame); },
  counts() {return {loads, commits};},
  read() { return {calls, renders, text:mount.textContent}; }
};
`;

test("首次打开才读取面板；关闭后迟到模块不能重开旧页，再次打开直接显示新页", async t => {
  await runRendererProbe(t, { entry, entries: ["src/components/FirstOpenBoundary.tsx"] }, async page => {
    const render = async (action: string) => {
      const previous = await page.evalJson("run.counts().commits");
      await page.evalJson("(() => {run." + action + "; return true})()");
      await page.waitFor("run.counts().commits > " + previous);
      return page.evalJson("run.read()");
    };
    assert.deepEqual(await render('draw(false, "look")'), { calls:0, renders:[], text:"" });
    await render('draw(true, "look")');
    await page.waitFor("run.read().calls > 0");
    assert.deepEqual(await page.evalJson("run.read()"), { calls:1, renders:[], text:"loading" });
    await render('draw(false, "look")');
    await page.evalJson("(() => {run.resolve(); return true})()");
    await page.waitFor("run.read().renders.length > 0");
    const closed = await page.evalJson("run.read()");
    assert.equal(closed.text, "");
    assert.ok(closed.renders.every(([open]: [boolean]) => !open));
    await render("remove()");
    const loads = await page.evalJson("run.counts().loads");
    const next = await render('draw(true, "machines")');
    assert.equal(next.calls, 1, "no repeated module load");
    assert.equal(next.text, "machines");
    assert.equal(await page.evalJson("run.counts().loads"), loads, "warm mount has no intermediate loading frame");
  });
});
