import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";

const source = (name: string) => readFileSync(new URL(`../../apps/site/src/${name}`, import.meta.url), "utf8");

// Run the shipped atmosphere controller, isolated from the rest of page initialization.
function atmosphere() {
  const hero = source("hero.ts");
  const controller = hero.slice(hero.indexOf("function watchMediaQuery"), hero.indexOf("function initLiveWorkbench"));
  const frames = new Map<number, FrameRequestCallback>();
  const queries = new Map<string, EventTarget>();
  let sequence = 0;
  let reduce = false;
  const style = () => {
    const values: Record<string, string> = {};
    return Object.assign(values, {
      setProperty(key: string, value: string) { values[key] = value; },
      removeProperty(key: string) { delete values[key]; },
    });
  };
  const root = Object.assign(new EventTarget(), { style: style(), scrollHeight: 3600 });
  const nodes = new Map<string, { style: ReturnType<typeof style> }>();
  function select(selector: string) {
    if (!nodes.has(selector)) nodes.set(selector, { style: style() });
    return nodes.get(selector)!;
  }
  const doc = Object.assign(new EventTarget(), { documentElement: root, hidden: false, querySelector: select });
  const win = Object.assign(new EventTarget(), {
    document: doc, innerWidth: 1440, innerHeight: 900, scrollY: 0,
    matchMedia(query: string) {
      if (!queries.has(query)) queries.set(query, new EventTarget());
      return queries.get(query)!;
    },
  });
  runInNewContext(stripTypeScriptTypes(controller) + "\ninitAtmosphere()", {
    document: doc, window: win, performance, $: select, reducedMotion: () => reduce, finePointer: () => true,
    requestAnimationFrame: (cb: FrameRequestCallback) => { frames.set(++sequence, cb); return sequence; },
    cancelAnimationFrame: (id: number) => frames.delete(id),
  });
  return {
    root, win, doc, frames, select,
    frame() {
      const batch = Array.from(frames.values());
      frames.clear();
      for (const fn of batch) fn(sequence * (1000 / 60));
    },
    move(x: number) {
      win.dispatchEvent(Object.assign(new Event("pointermove"), { pointerType: "mouse", clientX: x, clientY: 0 }));
    },
    reduce(on: boolean) {
      reduce = on;
      queries.get("(prefers-reduced-motion: reduce)")!.dispatchEvent(new Event("change"));
    },
  };
}

test("site atmosphere settles without a frame loop and coalesces pointer and scroll input away from :root", () => {
  const ui = atmosphere();
  ui.frame();
  assert.equal(ui.frames.size, 0, "idle atmosphere must not continually invalidate the page");
  for (let i = 0; i < 4096; i++) {
    ui.move(i);
    ui.win.scrollY = i;
    ui.win.dispatchEvent(new Event("scroll"));
  }
  assert.equal(ui.frames.size, 1);
  ui.frame();
  assert.equal(ui.frames.size, 0);
  assert.equal(ui.select(".atmo-manga-sky").style["--px"], "1");
  assert.equal(ui.select(".atmo-grid").style["--scroll-p"], "1");
  for (const key of ["--px", "--py", "--mx", "--my", "--scroll-p"]) assert.equal(ui.root.style[key], undefined);
});

test("live motion changes cancel pending writes, restore neutral layers and resume on input", () => {
  const ui = atmosphere();
  ui.move(1440);
  ui.frame();
  const sky = ui.select(".atmo-manga-sky").style;
  assert.equal(Number(sky["--px"]), 1);
  ui.move(0);
  ui.reduce(true);
  ui.move(1440);
  ui.win.dispatchEvent(new Event("scroll"));
  assert.equal(ui.frames.size, 0);
  assert.equal(Number(sky["--px"] || 0), 0);
  ui.reduce(false);
  ui.move(0);
  ui.frame();
  assert.equal(Number(sky["--px"]), -1);
  ui.doc.hidden = true;
  ui.doc.dispatchEvent(new Event("visibilitychange"));
  ui.move(1440);
  assert.equal(ui.frames.size, 0);
});

test("ambient rails, beam and illustration do not repaint large surfaces on every frame", () => {
  const css = source("styles/base.css") + source("styles/sections.css");
  assert.doesNotMatch(css, /animation:\s*rail-drift|stroke-dashoffset:/);
  assert.doesNotMatch(css, /radial-gradient\([^;]*var\(--m[xy]\)|drop-shadow\([^;]*var\(--p[xy]\)/);
});

test("automatic desktop chapters decode the lazy stills before switching, preserving low-data and manual loading", async () => {
  const hero = source("hero.ts");
  const start = hero.indexOf("async function prepareChapterImages");
  assert.ok(start > -1, "the first switch must not synchronously decode a full capture");
  const prepare = stripTypeScriptTypes(hero.slice(start, hero.indexOf("function initLiveWorkbench", start)));
  for (const option of ["automatic", "slow", "narrow", "reduce"]) {
    const decoded: number[] = [];
    const images = [0, 1, 2].map(index => ({
      loading: "lazy", decoding: "auto",
      async decode() {
        decoded.push(index);
        if (index === 1) throw new Error("unavailable still");
      },
    }));
    await runInNewContext(prepare + "\nprepareChapterImages(root)", {
      root: { querySelectorAll: () => images },
      slowNetwork: () => option === "slow", isNarrow: () => option === "narrow", reducedMotion: () => option === "reduce",
    });
    assert.deepEqual(decoded, option === "automatic" ? [0, 1, 2] : []);
    assert.ok(images.every(img => img.loading === (option === "automatic" ? "eager" : "lazy")));
  }
});

// Exercise the real render loop with deterministic display timestamps. WebKit can
// deliver slightly early frames even when the display itself runs at 60 Hz.
test("field tracks jittery refreshes, follows the first pointer frame and bounds high-refresh idle work", () => {
  const field = source("hero3d.ts");
  const draw = field.slice(field.indexOf("  function draw(now:"), field.indexOf("  function refresh()"));
  const constants = field.slice(field.indexOf("const AMBIENT_HZ"), field.indexOf("// Order follows"));
  const states = field.slice(field.indexOf("  let raf ="), field.indexOf("  function chapter()"));
  const run = (rate: number, moving: (index: number) => boolean) => {
    let index = 0;
    const rendered: number[] = [];
    const update = runInNewContext(stripTypeScriptTypes(constants + states + draw) + "\ndraw", {
      width: 1920, height: 1080, document: { hidden: false },
      renderer: { getContext: () => ({ isContextLost: () => false }), render: () => rendered.push(index) },
      scene: {}, camera: {}, canvas: { classList: { contains: () => true } },
      position: { distanceToSquared: () => Number(moving(index)), lerp() {} }, target: {},
      view: { pose() {} }, requestAnimationFrame: () => 1,
    });
    for (; index < rate * 10; index++) update(100 + index * 1000 / rate + (index % 2) * 2);
    return rendered;
  };
  assert.deepEqual(run(60, index => index > 0).slice(0, 3), [0, 1, 2]);
  for (const rate of [60, 120, 144]) {
    assert.equal(run(rate, () => true).length, 600);
    assert.equal(run(rate, () => false).length, 300);
  }
});
