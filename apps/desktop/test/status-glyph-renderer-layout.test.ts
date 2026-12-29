import assert from "node:assert/strict";
import test from "node:test";
import { STATUS_INDICATOR_SKINS } from "@herdr-pocket/protocol";
import { runRendererProbe } from "./_v0347Renderer.mjs";

test("standalone renderers have measurable working glyphs without importing the desktop entry point", async t => {
  const entry = `
    import {createElement} from "react";
    import {createRoot} from "react-dom/client";
    import {StatusIndicatorGlyph} from "/src/components/StatusIndicator.tsx";
    import "/src/styles/tokens.css";
    import "/src/styles/app.css";
    const root = createRoot(document.getElementById("test"));
    window.run = async skins => {
      const container = await new Promise(resolve => root.render(createElement("div", {ref: resolve},
        skins.map(skin => createElement(StatusIndicatorGlyph, {kind:"working", key:skin, skin})))));
      return [...container.querySelectorAll("[data-status-kind=working]")].filter(el => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }).map(el => el.dataset.statusSkin);
    };
  `;
  await runRendererProbe(t, { entry, entries: ["src/components/StatusIndicator.tsx"] }, async page => {
    assert.deepEqual(await page.evalJson(`run(${JSON.stringify(STATUS_INDICATOR_SKINS)})`), [...STATUS_INDICATOR_SKINS]);
  });
});
