import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import { runRendererProbe } from "./_v0347Renderer.mjs";
import ts from "typescript";
import {
  detectActiveShortcutSurface,
  formatAltChord,
  formatAltShiftChord,
  getSurfaceExtraHints,
  isShortcutRelevantForSurface,
  SHORTCUT_SURFACES,
  shouldShowWorkspaceSpatialBadges,
  SURFACE_LABELS,
} from "../src/lib/contextualShortcutHints.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css") || /\.(?:png|webp|svg|jpg|jpeg|gif|ico|woff2?|ttf)$/.test(url)) {
      return { format: "module", source: "export default '';", shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
const { buildChordHudModel, buildContextualChordHudModel } = await import("../src/shell/ModifierChordHud.tsx");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

const entry = `
import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import "/src/styles/tokens.css";
import "/src/styles/app.css";
import "/src/styles/shell.css";
const policy = document.createElement("meta");
policy.httpEquiv = "Content-Security-Policy";
policy.content = "default-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'";
document.head.append(policy);
const platform = sessionStorage.getItem("platform") || "MacIntel";
Object.defineProperties(navigator, { platform: {value:platform}, userAgent: {value: platform} });
window.__TAURI_INTERNALS__ = {};
await import("/src/lib/contextualShortcutHints.ts");
delete window.__TAURI_INTERNALS__;
const { AssistantQuickRail } = await import("/src/components/AssistantQuickRail.tsx");
const { ModifierChordHud } = await import("/src/shell/ModifierChordHud.tsx");
const root = createRoot(document.getElementById("test"));
const slot = () => document.querySelector('[data-testid^=quick-rail-item-]');
const hud = () => document.querySelector('.v3-chord-hud');
const sheet = () => document.querySelector('[data-testid=modifier-chord-sheet]');
const hints = () => [...document.querySelectorAll('.v3-pane-actions .v3-spatial-hint')];
window.run = {
  platform,
  show(surface, chord = "Mod") {
    document.documentElement.dataset.shortcutHints = chord || "";
    root.render(h("div", {className:"v3-stage-surface"},
      h("section", {className:"v3-assistant-stage"}, h(AssistantQuickRail)),
      h("div", {className:"v3-pane-actions"},
        h("button", {className:"v3-icon-btn has-hint"},
          h("span", {className:"v3-spatial-hint", "data-chord":"Mod+Alt", "data-wide-mod":"1"}, "1"))),
      h(ModifierChordHud, {surfaceOverride:surface, chordOverride:chord})
    ));
  },
  rail() {
    const button = slot();
    const rect = button.getBoundingClientRect();
    const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2;
    return {x, y, hit:button.contains(document.elementFromPoint(x,y)), label:button.getAttribute("aria-label")};
  },
  check() {
    const root = getComputedStyle(document.documentElement);
    const panels = [hud(), sheet()];
    return {
      shown:panels.every(el => el?.getBoundingClientRect().height > 0 && el.textContent.trim()),
      stack:panels.every(el => getComputedStyle(el).zIndex === root.getPropertyValue("--z-tour").trim()),
      clickThrough:panels.every(el => getComputedStyle(el).pointerEvents === "none"),
      blurred:getComputedStyle(sheet().firstElementChild).backdropFilter.includes("blur("),
      hints:hints().filter(el => el.getClientRects().length > 0).length,
      contained:[".v3-stage-surface",".v3-assistant-stage"].every(sel =>
        ["hidden","clip"].includes(getComputedStyle(document.querySelector(sel)).overflowY)),
    };
  }
};
`;

describe("Round 2: Context-aware Hold-Command HUD & native platform keycaps", () => {
  test("formatAltChord and formatAltShiftChord render native macOS Option glyphs and Windows/Linux Alt+", () => {
    assert.equal(formatAltChord("2", true), "⌥2");
    assert.equal(formatAltChord("[", true), "⌥[");
    assert.equal(formatAltChord("]", true), "⌥]");
    assert.equal(formatAltChord("2", false), "Alt+2");
    assert.equal(formatAltChord("[", false), "Alt+[");
    assert.equal(formatAltShiftChord("K", true), "⌥⇧K");
    assert.equal(formatAltShiftChord("K", false), "Alt+Shift+K");
    assert.equal(formatAltChord("  ", true), "");
  });

  test("detectActiveShortcutSurface resolves all 8 surfaces deterministically", () => {
    assert.equal(detectActiveShortcutSurface({ workbenchMode: "assistant" }), "assistant");
    assert.equal(
      detectActiveShortcutSurface({ workbenchMode: "assistant", hasAssistantInlineBrowser: true }),
      "browser",
    );
    assert.equal(detectActiveShortcutSurface({ workbenchMode: "tasks" }), "tasks");
    assert.equal(detectActiveShortcutSurface({ settingsSection: "look" }), "settings");
    assert.equal(detectActiveShortcutSurface({ settingsSection: "quotas" }), "usage");
    assert.equal(detectActiveShortcutSurface({ browserHubOpen: true }), "browser");
    assert.equal(
      detectActiveShortcutSurface({ workbenchMode: "work", activeTabKind: "agent", activePaneMode: "chat" }),
      "workspace-chat",
    );
    assert.equal(
      detectActiveShortcutSurface({ workbenchMode: "work", activeTabKind: "agent", activePaneMode: "term" }),
      "workspace-terminal",
    );
    assert.equal(
      detectActiveShortcutSurface({ workbenchMode: "work", activeTabKind: "file" }),
      "files",
    );
    assert.equal(
      detectActiveShortcutSurface({ workbenchMode: "work", activeTabKind: "web" }),
      "browser",
    );
    assert.equal(
      detectActiveShortcutSurface({ workbenchMode: "work", domSurface: "usage" }),
      "usage",
    );
  });

  test("Assistant surface filters out terminal/split noise and includes native Option hints", () => {
    const macModel = buildContextualChordHudModel("Mod", "assistant", true);
    const macIds = new Set(macModel.sheetGroups.flatMap((g) => g.items.map((it) => it.id)));
    assert.equal(macModel.surfaceLabel, "主助理");
    assert.ok(macIds.has("palette"));
    assert.ok(macIds.has("toggleSidebar"));
    assert.ok(macIds.has("settings"));
    assert.ok(macIds.has("shortcutHelp"));
    assert.ok(macIds.has("ctx-asst-switch"));
    assert.ok(macIds.has("ctx-asst-topic"));

    // ZERO terminal/split noise on Assistant!
    assert.equal(macIds.has("splitRight"), false);
    assert.equal(macIds.has("splitDown"), false);
    assert.equal(macIds.has("terminalSearch"), false);
    assert.equal(macIds.has("swapPaneLeft"), false);

    // Native glyphs on macOS vs Windows/Linux
    const ctxItems = macModel.sheetGroups.find((g) => g.category === "context")?.items ?? [];
    assert.equal(ctxItems[0]?.key, "⌥1–9");
    assert.equal(ctxItems[1]?.key, "⌥[ / ⌥]");

    const winExtra = getSurfaceExtraHints("assistant", "Mod", false);
    assert.equal(winExtra[0]?.key, "Alt+1–9");
    assert.equal(winExtra[1]?.key, "Alt+[ / Alt+]");
  });

  test("Workspace Chat & Terminal surfaces expose split, mode switch, and tab navigation chords", () => {
    for (const surface of ["workspace-chat", "workspace-terminal"] as const) {
      assert.equal(isShortcutRelevantForSurface("splitRight", surface), true);
      assert.equal(isShortcutRelevantForSurface("splitDown", surface), true);
      assert.equal(isShortcutRelevantForSurface("togglePaneMode", surface), true);
      assert.equal(isShortcutRelevantForSurface("closeTab", surface), true);
      assert.equal(isShortcutRelevantForSurface("jumpTabRange", surface), true);
      assert.equal(shouldShowWorkspaceSpatialBadges(surface), true);
    }
    assert.equal(shouldShowWorkspaceSpatialBadges("assistant"), false);
    assert.equal(shouldShowWorkspaceSpatialBadges("settings"), false);
    assert.equal(shouldShowWorkspaceSpatialBadges("usage"), false);
  });

  test("Every surface label has zero emoji and buildChordHudModel keeps full coverage", () => {
    for (const s of SHORTCUT_SURFACES) {
      assert.equal(EMOJI_RE.test(SURFACE_LABELS[s]), false);
      const model = buildContextualChordHudModel("Mod", s, true);
      assert.ok(model.exactTotalCount > 0, `${s} should surface at least 1 Mod shortcut`);
    }
    const full = buildChordHudModel("Mod", true);
    assert.ok(full.exactTotalCount >= buildContextualChordHudModel("Mod", "settings", true).exactTotalCount);
  });

  test("AssistantQuickRail shows platform keycaps on the slot and hover card; the HUD floats without blocking input or leaking workspace hints", async (t) => {
    await runRendererProbe(t, {
      entry, entries: ["src/shell/ModifierChordHud.tsx", "src/components/AssistantQuickRail.tsx"],
    }, async page => {
      for (const platform of ["MacIntel", "Win32", "Linux"]) {
        if (platform !== "MacIntel") {
          await page.evalJson(`sessionStorage.setItem("platform", ${JSON.stringify(platform)})`);
          await page.send("Page.reload");
          await page.waitFor(`window.run?.platform === ${JSON.stringify(platform)}`);
        }
        await page.evalJson('run.show("assistant", null)');
        await page.waitFor('document.querySelector("[data-testid^=quick-rail-item-]")');
        const { x, y, hit, label } = await page.evalJson("run.rail()");
        assert.ok(hit, platform + ": shortcut slot occluded");
        const expected = formatAltChord("1", platform === "MacIntel");
        assert.ok(label.includes(expected), label);
        assert.equal(EMOJI_RE.test(label), false);
        if (platform === "MacIntel") assert.equal(label.includes("Alt+1"), false);
        await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
        await page.waitFor('document.querySelector("[data-testid=quick-rail-hover-kbd]")');
        assert.equal(await page.evalJson('document.querySelector("[data-testid=quick-rail-hover-kbd]").textContent'), expected);

        for (const surface of ["workspace-chat", "assistant", "settings", "usage", "workspace-terminal"] as const) {
          await page.evalJson(`run.show("${surface}")`);
          await page.waitFor(`document.documentElement.dataset.activeSurface === "${surface}" && document.querySelector(".v3-chord-hud")?.dataset.surface === "${surface}"`);
          const state = await page.evalJson("run.check()");
          assert.ok(state.shown && state.stack && state.clickThrough && state.blurred && state.contained, JSON.stringify(state));
          assert.equal(state.hints > 0, shouldShowWorkspaceSpatialBadges(surface), surface);
        }
        await page.evalJson('run.show("assistant", null)');
        await page.waitFor('!document.querySelector(".v3-chord-hud, .v3-chord-sheet")');
      }
    });
  });
});
