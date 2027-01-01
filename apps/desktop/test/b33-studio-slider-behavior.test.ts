import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = `
import { createElement as h, useState } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { LiveAvatarSlider } from "/src/components/LiveAvatarSlider.tsx";
import { FACE_CONTROLS } from "/src/lib/liveAvatar/faceShaping.ts";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/live-avatar.css";

const policy = document.createElement("meta");
policy.httpEquiv = "Content-Security-Policy";
policy.content = "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'";
document.head.append(policy);
const root = createRoot(document.getElementById("test"));
const control = FACE_CONTROLS.separation;
const step = 1; // FaceControl is edited in whole percentage points.
const testId = "live-avatar-slider-separation";
let changes = [];
let wheels = 0;
function Editor() {
  const [value, setValue] = useState(control.initial);
  // Same grid, scroll owner and modal width as the studio. No slider styles in the fixture.
  return h("div", { className: "la-studio-root", style: { width: "100%", maxWidth: 880 } },
    h("div", { className: "la-studio-body" },
      h("section", { className: "la-stage" }),
      h("section", { className: "la-controls" },
        h("div", { className: "la-studio-scroll", onWheel: () => wheels++ },
          h(LiveAvatarSlider, {
            testId, label: control.label, value, min: control.min, max: control.max, step,
            defaultValue: control.initial, formatValue: n => n + "%",
            onChange(n) { changes.push(n); setValue(n); },
          })))));
}
const frame = () => new Promise(resolve => requestAnimationFrame(() => resolve()));
window.run = {
  async mount(theme) {
    document.documentElement.dataset.theme = theme;
    changes = [];
    wheels = 0;
    flushSync(() => root.render(h(Editor, { key: theme + innerWidth })));
    await document.fonts.ready;
    await frame();
    return { ...control, step };
  },
  get wheels() { return wheels; },
  async read() {
    await frame();
    const row = document.querySelector('.la-slider-row[data-testid="' + testId + '"]');
    const get = sel => row.querySelector(sel);
    const track = get(".la-slider-track");
    const rail = get(".la-slider-rail");
    const fill = get(".la-slider-fill");
    const thumb = get(".la-slider-thumb[role=slider]");
    const label = get(".la-slider-label");
    const output = get(".la-slider-val");
    const scroller = row.closest(".la-studio-scroll");
    const box = el => el.getBoundingClientRect().toJSON();
    const rect = box(thumb);
    const x = (rect.left + rect.right) / 2;
    const y = (rect.top + rect.bottom) / 2;
    return {
      value: Number(thumb.ariaValueNow), min: Number(thumb.ariaValueMin), max: Number(thumb.ariaValueMax),
      name: thumb.ariaLabel, valueText: thumb.ariaValueText, text: output.textContent, changes,
      theme: getComputedStyle(document.documentElement).colorScheme,
      track: box(track), rail: box(rail), fill: box(fill), thumb: rect, x, y,
      visible: [rail, thumb, label, output].every(el => el.checkVisibility({checkOpacity:true, checkVisibilityCSS:true})),
      painted: fill.checkVisibility({checkOpacity:true, checkVisibilityCSS:true}) &&
        getComputedStyle(fill).backgroundColor !== getComputedStyle(rail).backgroundColor &&
        getComputedStyle(fill).backgroundColor !== "rgba(0, 0, 0, 0)",
      focused: document.activeElement === thumb, hit: thumb.contains(document.elementFromPoint(x, y)),
      stable: [box(row), box(track), box(rail), box(label), box(output).right, scroller.scrollLeft],
      contained: [document.documentElement, scroller].every(el => el.scrollWidth <= el.clientWidth && el.scrollLeft === 0) &&
        box(row).left >= 0 && box(row).right <= innerWidth && box(label).right <= box(output).left &&
        rect.top >= 0 && rect.bottom <= innerHeight,
    };
  },
};
`;

// The phone portrait and wide desktop exercise different studio container layouts.
const screens = [{ width: 390, height: 844 }, { width: 1440, height: 900 }];
const virtualKeys = { Tab: 9, End: 35, Home: 36, ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Backspace: 8, "0": 48 };

test("studio slider keeps its fill, thumb, labels and scroller aligned during real drag, keyboard steps and resets", async (t) => {
  await runRendererProbe(t, {
    // Include the real chooser in the dependency scan so React and ReactDOM share one Vite prebundle.
    entry, entries: ["src/components/AssistantAvatarChooser.tsx", "src/components/LiveAvatarSlider.tsx"],
  }, async page => {
    const railWidths = new Set<number>();
    for (const { width, height } of screens) {
      await page.setViewport(width, height);
      for (const theme of ["light", "dark"]) {
        const { label, min, max, initial, step } = await page.evalJson(`run.mount("${theme}")`);
        const read = () => page.evalJson("run.read()");
        assert.deepEqual(page.pageErrors, []);
        assert.deepEqual(page.consoleErrors, []);
        const first = await read();
        railWidths.add(first.rail.width);
        const check = async (value: number, action: string) => {
          const state = await read();
          const at = [width, theme, action].join("/");
          const { thumb, rail, fill, track } = state;
          const ratio = (value - min) / (max - min);
          // Browser percentage layout can round to a neighbouring device pixel.
          const close = (actual: number, expected: number) =>
            assert.ok(Math.abs(actual - expected) <= 1, at + ": " + actual + " vs " + expected);
          assert.equal(state.theme, theme, at);
          assert.deepEqual([state.name, state.min, state.max, state.value], [label, min, max, value], at);
          assert.equal(state.valueText, state.text, at);
          assert.equal(state.text, value + "%", at);
          assert.ok(state.visible && state.hit && state.contained, at + ": clipped or occluded control");
          assert.deepEqual(state.stable, first.stable, at + ": horizontal or vertical layout shift");
          assert.ok(rail.width > thumb.width && thumb.width > 0 && rail.height > 0 && thumb.height > 0, at);
          assert.ok(thumb.left >= track.left && thumb.right <= track.right && thumb.top >= track.top && thumb.bottom <= track.bottom, at);
          close(rail.left, track.left);
          close(rail.right, track.right);
          close(thumb.left, track.left + (track.width - thumb.width) * ratio);
          close(state.y, (rail.top + rail.bottom) / 2);
          close(fill.left, rail.left);
          close(fill.right, rail.left + rail.width * ratio);
          if (value !== min) {
            assert.ok(state.painted && fill.height > 0 && fill.width > 0, at + ": unpainted fill");
            close(fill.top, rail.top);
            close(fill.bottom, rail.bottom);
          } else assert.equal(fill.width, 0, at);
          return state;
        };
        const key = async (key: keyof typeof virtualKeys, expected: number) => {
          for (const type of ["rawKeyDown", "keyUp"]) {
            await page.send("Input.dispatchKeyEvent", {
              type, key, code: key === "0" ? "Digit0" : key, windowsVirtualKeyCode: virtualKeys[key],
            });
          }
          const state = await check(expected, key);
          assert.ok(state.focused, key + ": thumb lost keyboard focus");
        };
        const { x, y, track } = await check(initial, "mount");
        const mouse = (type: string, pos: number, buttons = 0, clickCount = 0) =>
          page.send("Input.dispatchMouseEvent", { type, x: pos, y, buttons, clickCount,
            button: buttons || clickCount ? "left" : "none" });
        for (const pos of [track.left, track.right, x]) await mouse("mouseMoved", pos);
        await page.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX: 0, deltaY: track.height });
        await page.waitFor("run.wheels > 0");
        assert.deepEqual((await check(initial, "hover and wheel")).changes, []);
        await key("Tab", initial);
        await key("Home", min);
        await key("ArrowLeft", min);
        await key("ArrowRight", min + step);
        await key("End", max);
        await key("ArrowUp", max);
        await key("ArrowDown", max - step);
        await key("Backspace", initial);
        await key("ArrowLeft", initial - step);
        await key("0", initial);

        await mouse("mousePressed", x, 1, 1);
        await mouse("mouseMoved", track.left, 1);
        await check(min, "drag left");
        await mouse("mouseMoved", x, 1);
        await check(initial, "drag across centre");
        await mouse("mouseMoved", track.right, 1);
        await check(max, "drag right");
        await mouse("mouseReleased", track.right, 0, 1);
        const end = await check(max, "release");
        await mouse("mouseMoved", track.left);
        assert.deepEqual((await check(max, "released sweep")).changes, end.changes);
        for (const count of [1, 2]) {
          await mouse("mousePressed", end.x, 1, count);
          await mouse("mouseReleased", end.x, 0, count);
        }
        await check(initial, "double click");
      }
    }
    assert.equal(railWidths.size, screens.length, "compact and wide editors must exercise distinct slider widths");
  });
});
