import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { SessionPortalPiP } = await import("../src/components/SessionPortalPiP.tsx");
const { ToastProvider } = await import("../src/components/PocketUI.tsx");
const { ingestPortalStreamEvent, resetPortalClientStateForTest } = await import("../src/lib/portalClient.ts");
const { settingsStore } = await import("../src/lib/store.ts");
const agent = { deviceId: "host-a", key: "host-a/hc:t1" };

function render(count: number, mode: "collapsed" | "fan") {
  resetPortalClientStateForTest();
  settingsStore.set({ portalDisplayMode: mode });
  for (let i = 0; i < count; i++) {
    const item = {
      id: `preview-${i}`, hostId: agent.deviceId, agentKey: agent.key, kind: "window" as const,
      title: `Preview ${i}`, windowId: `window-${i}`, canInteract: true, createdAt: 10, updatedAt: 20 + i,
    };
    ingestPortalStreamEvent({ kind: "portal_event", action: "opened", item, at: 30 + i }, agent.deviceId);
  }
  return renderToStaticMarkup(createElement(ToastProvider, null,
    createElement(SessionPortalPiP, { agent, mode: "term", onExpandPortal: () => {} })));
}

for (const count of [1, 2, 5]) {
  test(`collapsed portal with ${count} window(s) offers just inline expand and independent close`, () => {
    const html = render(count, "collapsed");
    assert.equal((html.match(/<button\b/g) ?? []).length, 2);
    assert.match(html, /aria-label="展开小窗预览"[^>]*>[^<]*展开/);
    assert.match(html, /aria-label="关闭浮窗"/);
    assert.doesNotMatch(html, /收入顶栏|放大|全部收起|<canvas/);
  });
}

test("expanded portal keeps docking, collapse, direct control, maximize and close", () => {
  const html = render(1, "fan");
  for (const label of ["统一收入标签页", "收入顶栏（不遮挡）", "收起成胶囊", "开启小窗直控", "放大进入交互操作", "关闭浮窗"]) {
    assert.ok(html.includes(`aria-label="${label}"`), label);
  }
});
