import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import { describe, test } from "node:test";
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
    if (url.endsWith(".css")) return { format: "module", source: "export default '';", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { buildChordHudModel, buildContextualChordHudModel } = await import("../src/shell/ModifierChordHud.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");
const EMOJI_RE = /\p{Extended_Pictographic}/u;

function readDesktop(rel: string): string {
  return readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
}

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

  test("AssistantQuickRail uses formatAltChord instead of hardcoded Alt+ strings", () => {
    const railSrc = readDesktop("src/components/AssistantQuickRail.tsx");
    assert.match(railSrc, /formatAltChord\(String\(index \+ 1\)\)/);
    assert.match(railSrc, /formatAltChord\(String\(hoverCard\.index \+ 1\)\)/);
    assert.doesNotMatch(railSrc, /`Alt\+\$\{/);
    assert.doesNotMatch(railSrc, />Alt\+\{/);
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

  test("shell.css stacks chord HUD on --z-tour, gates spatial hints on assistant/settings/usage, and seals stage bottom overflow", () => {
    const css = readDesktop("src/styles/shell.css");
    assert.match(css, /\.v3-chord-sheet\s*\{[^}]*z-index:\s*var\(--z-tour,\s*3000\);/);
    assert.match(css, /\.v3-chord-hud\s*\{[^}]*z-index:\s*var\(--z-tour,\s*3000\);/);
    assert.match(css, /\.v3-chord-sheet-card\s*\{[^}]*backdrop-filter:\s*blur\(18px\)/);
    assert.match(css, /data-active-surface="assistant"/);
    assert.match(css, /\.v3-assistant-stage\s*\{[^}]*overflow:\s*hidden;/);
    assert.match(css, /\.v3-stage-surface\s*\{[^}]*overflow:\s*hidden;/);
  });
});
