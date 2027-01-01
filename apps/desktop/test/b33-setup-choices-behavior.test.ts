import assert from "node:assert/strict";
import { test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

// Use the production owner for both the available width and the navigation stack.
// Only the native shell and the read-only provider discovery request are local fixtures.
const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
window.__TAURI_INTERNALS__ = { async invoke() { return null; } };
window.__POCKET_OFFICIAL_RELAY_URL__ = "";
const unexpected = [];
window.fetch = async (url, init) => {
  if (String(url) !== location.origin + "/v1/auth/providers" || (init?.method ?? "GET") !== "GET") {
    unexpected.push("unexpected request");
    throw new Error("Only local provider discovery is expected");
  }
  return Response.json({
    enabled: true, providers: { github: { enabled: true }, google: { enabled: true } },
    boundary: { authPlane: "control_plane", canDecryptE2eeContent: false },
  });
};
const { ToastProvider } = await import("/src/components/PocketUI.tsx");
const { OnboardingView } = await import("/src/views/OnboardingView.tsx");
const root = createRoot(document.getElementById("test"));
const by = id => document.querySelector('[data-testid="' + id + '"]');
const step = () => by("onboarding-dialog")?.dataset.step;
const hero = () => by("onboarding-hero");
const activations = [];
document.addEventListener("click", e => {
  if (!hero()?.contains(e.target)) return;
  activations.push(e.isTrusted && e.target.closest("[data-testid]")?.dataset.testid);
}, true);
const frame = () => new Promise(done => requestAnimationFrame(() => done()));
let generation = 0;
window.run = {
  step, unexpected,
  async mount(official, theme) {
    window.__POCKET_OFFICIAL_RELAY_URL__ = official ? location.origin : "";
    document.documentElement.dataset.theme = theme;
    flushSync(() => root.render(h(ToastProvider, { key: ++generation },
      h(OnboardingView, { frame: true, onClose: () => unexpected.push("closed") }))));
    await document.fonts.ready;
    await frame();
  },
  focused: () => document.activeElement?.dataset.testid,
  async take() { await frame(); return activations.splice(0); },
  read() {
    const area = hero();
    const bounds = area.getBoundingClientRect();
    const controls = [...area.querySelectorAll('button,[role="button"]')].map(button => {
      const r = button.getBoundingClientRect();
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      // Check the edges as well as the center: the whole choice is actionable, not just the text.
      const points = [[x,y], [r.left+1,y], [r.right-1,y], [x,r.top+1], [x,r.bottom-1]];
      return {
        id: button.dataset.testid, x, y, left:r.left, top:r.top, right:r.right, bottom:r.bottom, width:r.width,
        visible: button.checkVisibility({opacityProperty:true, visibilityProperty:true}) &&
          !!button.innerText.trim() && !button.disabled && r.width > 0 && r.height > 0 &&
          r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight,
        contained: button.scrollWidth <= button.clientWidth && button.scrollHeight <= button.clientHeight,
        hit: points.every(([x,y]) => button.contains(document.elementFromPoint(x,y))),
      };
    });
    return {
      controls, left: bounds.left, right: bounds.right,
      contained: [area, by("onboarding-dialog"), document.documentElement]
        .every(el => el.scrollWidth <= el.clientWidth && el.scrollLeft === 0),
      theme: getComputedStyle(document.documentElement).colorScheme,
    };
  },
};
`;

const branches = [
  { official: true, actions: [["onboarding-official-btn", "official"], ["onboarding-connect-relay-btn", "self"]] },
  { official: false, actions: [["onboarding-quick-start", "quick"], ["onboarding-existing", "relay"]] },
] as const;
const screens = [{ width: 390, height: 844 }, { width: 1440, height: 900 }];
// CDP's standard virtual key codes; Enter and Space exercise different native activation phases.
const codes = { Tab: 9, Enter: 13, Space: 32, Escape: 27 };

test("接入选择在宽窄屏明暗两种主题下占满可点区域；鼠标、回车、空格各只前进一层", async t => {
  await runRendererProbe(t, { entry, entries: ["src/views/OnboardingView.tsx", "src/views/SetupChoices.tsx"] }, async page => {
    const key = async (code: keyof typeof codes) => {
      for (const type of ["keyDown", "keyUp"]) {
        const text = code === "Space" ? " " : code === "Enter" ? "\r" : "";
        await page.send("Input.dispatchKeyEvent", {
          type, code, key: code === "Space" ? " " : code, windowsVirtualKeyCode: codes[code],
          text: type === "keyDown" ? text : "",
        });
      }
    };
    for (const { width, height } of screens) {
      await page.setViewport(width, height);
      for (const theme of ["light", "dark"]) {
        for (const { official, actions } of branches) {
          const at = [width, theme, official ? "official" : "self"].join("/");
          await page.evalJson('run.mount(' + official + ', "' + theme + '")');
          const view = await page.evalJson("run.read()");
          const [a, b] = view.controls;
          assert.equal(view.theme, theme, at);
          assert.deepEqual(view.controls.map(c => c.id), actions.map(([id]) => id), at);
          assert.ok(view.contained && view.controls.every(c => c.visible && c.contained && c.hit), at + JSON.stringify(view));
          // Fractional grid tracks can round by one CSS pixel.
          const same = (x: number, y: number) => assert.ok(Math.abs(x - y) <= 1, at + ": " + x + " vs " + y);
          same(a.left, view.left);
          same(b.right, view.right);
          same(a.width, b.width);
          if (width < height) {
            same(a.right, view.right);
            same(b.left, view.left);
            assert.ok(a.bottom < b.top, at);
          } else {
            same(a.top, b.top);
            same(a.bottom, b.bottom);
            assert.ok(a.right < b.left && b.left - a.right < a.width, at);
          }

          for (const [index, [id, target]] of actions.entries()) {
            for (const via of ["mouse", "Enter", "Space"] as const) {
              if (via === "mouse") {
                const { x, y } = view.controls[index];
                for (const type of ["mousePressed", "mouseReleased"]) {
                  await page.send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
                }
              } else {
                for (let i = 0; i <= index; i++) await key("Tab");
                assert.equal(await page.evalJson("run.focused()"), id, at + "/" + via);
                await key(via);
              }
              await page.waitFor('run.step() === "' + target + '"');
              assert.deepEqual(await page.evalJson("run.take()"), [id], at + "/" + via);
              // A doubled callback would push two entries even if only one click was observed.
              await key("Escape");
              await page.waitFor('run.step() === "welcome"');
              assert.deepEqual(await page.evalJson("run.unexpected"), [], at);
            }
          }
        }
      }
    }
  });
});
