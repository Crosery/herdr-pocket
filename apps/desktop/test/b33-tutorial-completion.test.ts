import assert from "node:assert/strict";
import test from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";

const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import { ToastProvider } from "/src/components/PocketUI.tsx";
import { TutorialSandboxStage } from "/src/components/TutorialSandboxStage.tsx";
import { useAssistantVisit } from "/src/views/useWorkspaceGuide.ts";

const root = createRoot(document.getElementById("test"));
let seq = 0;
function Visit({ scope, active }) {
  const offered = useAssistantVisit(scope, active, false);
  return h("output", null, scope + ":" + active + ":" + offered);
}
window.run = {
  outcome: null,
  visit(scope, active) { root.render(h(Visit, {scope, active})); },
  mount() {
    this.outcome = null;
    root.render(h(ToastProvider, {key: ++seq}, h(TutorialSandboxStage, {
      mode: "replay",
      onComplete: () => this.outcome = "completed",
      onSkip: () => this.outcome = "skipped",
    })));
  },
  last() { document.querySelector(".tour-dot:last-child").click(); },
  close() { document.querySelector(".tour-exit-btn").click(); },
  finish() { document.querySelector(".tour-foot-right button:last-child").click(); },
};
`;

test("恢复助理页不打断；主动进入才有资格；退出演练不能写成已完成", async t => {
  await runRendererProbe(t, {
    entry, entries: ["src/components/TutorialSandboxStage.tsx", "src/views/useWorkspaceGuide.ts"],
  }, async page => {
    const visit = async (scope: string, active: boolean, expected: boolean) => {
      await page.evalJson(`run.visit("${scope}", ${active})`);
      await page.waitFor(`document.querySelector("output")?.textContent === "${scope}:${active}:${expected}"`);
    };
    await visit("first", true, false);
    await visit("first", false, false);
    await visit("first", true, true);
    await visit("other", true, false);

    for (const action of ["exit", "escape", "finish"]) {
      await page.evalJson("run.mount()");
      await page.waitFor('document.querySelector(".tour-dot:first-child.is-cur")');
      if (action === "exit") await page.evalJson("run.close()");
      else {
        await page.evalJson("run.last()");
        await page.waitFor('document.querySelector(".tour-dot:last-child.is-cur")');
        if (action === "finish") await page.evalJson("run.finish()");
        else await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape" });
      }
      await page.waitFor("run.outcome !== null");
      assert.equal(await page.evalJson("run.outcome"), action === "finish" ? "completed" : "skipped");
    }
  });
});
