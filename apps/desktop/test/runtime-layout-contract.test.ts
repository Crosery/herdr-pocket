import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { registerHooks } from "node:module";
import ts from "typescript";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { runRendererProbe } from "./_v0347Renderer.mjs";

test("shared status glyphs render in the compact web shell without a CSS module loader", async t => {
  const hook = registerHooks({
    load(url, context, next) {
      if (!url.endsWith(".tsx")) return next(url, context);
      const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", source: outputText, shortCircuit: true };
    },
  });
  t.after(() => hook.deregister());
  const { StatusIndicatorGlyph } = await import("../src/components/StatusIndicator.tsx");
  const html = renderToStaticMarkup(createElement(StatusIndicatorGlyph, { kind: "working", skin: "radar" }));
  assert.match(html, /si-radar-svg/);
});

test("trace rows stay compact without a pointer; touch keeps the full 44px target", async t => {
  const entry = `
    import "/src/styles/tokens.css";
    import "/src/styles/collab-bot-stage.css";
    import "/src/styles/compact-trace.css";
    document.querySelector("#test").innerHTML =
      '<section style="flex:1" class="assistant-pane-root" data-conversation><div class="pk-trace-motion"><div class="ctv-root mode-deepseek"><button class="ctv-ds-row">查看步骤</button></div></div></section>';
    window.run = () => {
      const el = document.querySelector(".ctv-ds-row");
      const r = el.getBoundingClientRect();
      return { height: r.height, hit: document.elementFromPoint(r.x+r.width/2,r.y+r.height/2) === el,
        touch: matchMedia("(pointer: coarse)").matches,
        noPointerRule: Array.from(document.styleSheets).some(s => Array.from(s.cssRules).some(rule =>
          rule instanceof CSSMediaRule && rule.conditionText.includes("(pointer: none)") && rule.cssText.includes(".ctv-ds-row"))) };
    };
  `;
  await runRendererProbe(t, { entry, entries: [] }, async page => {
    for (const enabled of [false, true]) {
      await page.send("Emulation.setTouchEmulationEnabled", { enabled });
      const result = await page.evalJson("window.run()");
      assert.equal(result.noPointerRule, true);
      assert.equal(result.touch, enabled);
      assert.equal(result.hit, true);
      assert.ok(enabled ? result.height >= 44 : result.height <= 30, JSON.stringify(result));
    }
  });
});
