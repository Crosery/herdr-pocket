import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import {
  DEFAULT_STATUS_INDICATOR_SKIN,
  STATUS_INDICATOR_SKINS,
  normalizeStatusIndicatorSkin,
} from "@herdr-pocket/protocol";
import { settingsStore, updateSettings } from "../src/lib/store.ts";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) return { format: "module", source: "", shortCircuit: true };
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
        jsx: ts.JsxEmit.ReactJSX,
      },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});

const { StatusIndicatorGlyph, StatusIndicatorSkinPicker } = await import("../src/components/StatusIndicator.tsx");

const DESKTOP_ROOT = resolve(import.meta.dirname, "..");

const FORBIDDEN_VISIBLE_SKIN_NAMES = [
  "OpenCode",
  "T3 Code",
  "Linear",
  "Vercel",
  "Orca",
  "Claude",
  "律动音轨",
  "像素雷达",
  "扇形进度环",
  "呼吸语义点",
  "赛道光弧",
  "暖琥珀星芒",
  "方案 1",
  "方案 2",
  "方案 3",
  "方案 4",
  "方案 5",
  "方案 6",
];

function stripHtmlTags(html: string): string {
  return html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
}

test("STATUS-SKIN-0330B3-01: default statusIndicatorSkin is equalizer and store normalizes invalid values", () => {
  assert.equal(DEFAULT_STATUS_INDICATOR_SKIN, "equalizer");
  assert.deepEqual([...STATUS_INDICATOR_SKINS], ["equalizer", "radar", "beacon", "sector", "arc", "spark"]);
  assert.equal(settingsStore.get().statusIndicatorSkin, "equalizer");
  assert.equal(normalizeStatusIndicatorSkin("bogus-skin"), "equalizer");
  assert.equal(normalizeStatusIndicatorSkin(null), "equalizer");

  updateSettings({ statusIndicatorSkin: "radar" });
  assert.equal(settingsStore.get().statusIndicatorSkin, "radar");
  updateSettings({ statusIndicatorSkin: "unknown" as unknown as "equalizer" });
  assert.equal(settingsStore.get().statusIndicatorSkin, "equalizer");
});

test("STATUS-SKIN-0330B3-02: all 6 skins render distinct valid markup across working, done, blocked, and idle states", () => {
  const workingMarkups = new Set<string>();
  const doneMarkups = new Set<string>();
  const blockedMarkups = new Set<string>();

  for (const skin of STATUS_INDICATOR_SKINS) {
    const workingHtml = renderToStaticMarkup(createElement(StatusIndicatorGlyph, { kind: "working", skin }));
    const doneHtml = renderToStaticMarkup(createElement(StatusIndicatorGlyph, { kind: "done", skin }));
    const blockedHtml = renderToStaticMarkup(createElement(StatusIndicatorGlyph, { kind: "blocked", skin }));
    const blockedCompactHtml = renderToStaticMarkup(
      createElement(StatusIndicatorGlyph, { kind: "blocked", skin, compact: true }),
    );
    const idleHtml = renderToStaticMarkup(createElement(StatusIndicatorGlyph, { kind: "idle", skin }));

    // Preserve backward-compatible class names alongside new semantic skin classes
    assert.match(workingHtml, /class="[^"]*\bsi-root\b[^"]*\bsi-work\b[^"]*\bv3-spinner\b[^"]*\bv3-status-working\b/);
    assert.match(doneHtml, /class="[^"]*\bsi-root\b[^"]*\bsi-done\b[^"]*\bv3-dot done\b/);
    assert.match(blockedHtml, /class="[^"]*\bsi-root\b[^"]*\bsi-need\b[^"]*\bv3-need\b/);
    assert.match(blockedCompactHtml, /class="[^"]*\bv3-need small\b/);
    assert.match(idleHtml, /class="[^"]*\bsi-root\b[^"]*\bsi-idle\b[^"]*\bv3-ring\b/);

    workingMarkups.add(workingHtml);
    doneMarkups.add(doneHtml);
    blockedMarkups.add(blockedHtml);
  }

  assert.equal(workingMarkups.size, 6, "all 6 skins must render distinct working glyphs");
  assert.equal(doneMarkups.size, 6, "all 6 skins must render distinct done glyphs");
  assert.equal(blockedMarkups.size, 6, "all 6 skins must render distinct blocked glyphs");

  // Default equalizer skin renders 3 equalizer bars + translucent check + 待确认 pill (compact shows !)
  const eqWork = renderToStaticMarkup(createElement(StatusIndicatorGlyph, { kind: "working", skin: "equalizer" }));
  assert.equal((eqWork.match(/class="si-eq-bar /g) ?? []).length, 3, "equalizer must render 3 live bars");
  const eqBlocked = renderToStaticMarkup(createElement(StatusIndicatorGlyph, { kind: "blocked", skin: "equalizer" }));
  assert.match(eqBlocked, />待确认</);
  const eqBlockedCompact = renderToStaticMarkup(
    createElement(StatusIndicatorGlyph, { kind: "blocked", skin: "equalizer", compact: true }),
  );
  assert.match(eqBlockedCompact, />!</);
});

test("STATUS-SKIN-0330B3-03: StatusIndicatorSkinPicker renders 6 radio tiles with ZERO visible scheme names", () => {
  updateSettings({ statusIndicatorSkin: "equalizer" });
  const pickerHtml = renderToStaticMarkup(createElement(StatusIndicatorSkinPicker));

  assert.match(pickerHtml, /data-testid="status-indicator-skin-picker"/);
  assert.match(pickerHtml, /role="radiogroup"/);

  const radioMatches = pickerHtml.match(/role="radio"/g) ?? [];
  assert.equal(radioMatches.length, 6, "picker must render exactly 6 skin radio tiles");

  for (let i = 0; i < STATUS_INDICATOR_SKINS.length; i += 1) {
    const skin = STATUS_INDICATOR_SKINS[i]!;
    assert.match(pickerHtml, new RegExp(`data-testid="status-skin-option-${skin}"`));
    assert.match(pickerHtml, new RegExp(`aria-label="状态样式 ${i + 1}"`));
  }

  const visibleText = stripHtmlTags(pickerHtml);
  for (const forbidden of FORBIDDEN_VISIBLE_SKIN_NAMES) {
    assert.equal(
      visibleText.includes(forbidden),
      false,
      `StatusIndicatorSkinPicker must NEVER display visible scheme name "${forbidden}" (got: "${visibleText}")`,
    );
  }
});

test("STATUS-SKIN-0330B3-04: anti-freeze CSS keeps running indicators alive under data-user-idle / data-blurred and pauses only when hidden/calm/reduced-motion", () => {
  const css = readFileSync(resolve(DESKTOP_ROOT, "src/styles/status-indicator.css"), "utf8");
  const tsx = readFileSync(resolve(DESKTOP_ROOT, "src/components/StatusIndicator.tsx"), "utf8");
  const sidebarSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/ShellSidebar.tsx"), "utf8");
  const workSrc = readFileSync(resolve(DESKTOP_ROOT, "src/shell/ShellWork.tsx"), "utf8");
  const framePanesSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/FramePanes.tsx"), "utf8");
  const panesSrc = readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/Panes.tsx"), "utf8");
  const settingsFrameSrc =
    readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/SettingsFrame.tsx"), "utf8") +
    "\n" +
    readFileSync(resolve(DESKTOP_ROOT, "src/views/settings/settingsGroups.ts"), "utf8");

  // 1) Anti-freeze rule explicitly exempts visible windows (NOT pausing on data-user-idle / data-blurred / data-window-idle)
  assert.match(
    css,
    /@media\s*\(prefers-reduced-motion:\s*no-preference\)[\s\S]*?:root:not\(\[data-window-hidden="1"\]\):not\(\[data-idle\]\):not\(\[data-calm\]\)\s+\.si-root\.si-work[\s\S]*?animation-play-state:\s*running\s*!important/,
  );

  // 2) Cleanly pauses ONLY when genuinely hidden, explicit power-saver (data-idle/data-calm), hidden tab, or reduced-motion
  assert.match(css, /:root\[data-window-hidden="1"\]\s+\.si-root\.si-work/);
  assert.match(css, /:root\[data-idle\]\s+\.si-root\.si-work/);
  assert.match(css, /:root\[data-calm\]\s+\.si-root\.si-work/);
  assert.match(css, /\.v3-tab-layer\.is-hidden\s+\.si-root\.si-work/);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)[\s\S]*?\.si-root\.si-work/);

  // 3) Must NOT pause .si-root.si-work on data-user-idle, data-blurred, or data-window-idle
  assert.doesNotMatch(css, /:root\[data-user-idle\]\s+\.si-root/);
  assert.doesNotMatch(css, /:root\[data-blurred\]\s+\.si-root/);
  assert.doesNotMatch(css, /:root\[data-window-idle="1"\]\s+\.si-root/);

  // 4) Zero raw #fff/#000 hexes, zero :has(, zero emojis in new files
  assert.doesNotMatch(css, /#(?:fff(?:fff)?|000(?:000)?)\b/i, "status-indicator.css must not use raw #fff/#000");
  assert.doesNotMatch(css, /:has\(/, "status-indicator.css must not use :has()");
  const emojiRe = /\p{Extended_Pictographic}/u;
  assert.equal(emojiRe.test(css), false, "status-indicator.css must contain zero emojis");
  assert.equal(emojiRe.test(tsx), false, "StatusIndicator.tsx must contain zero emojis");

  // 5) Wired into ShellSidebar, ShellWork, FramePanes (LookPane), Panes (GeneralPane), and SettingsFrame search keys
  assert.match(sidebarSrc, /StatusIndicatorGlyph/);
  assert.match(workSrc, /StatusIndicatorGlyph/);
  assert.match(framePanesSrc, /<StatusIndicatorSkinPicker\s*\/>/);
  assert.match(panesSrc, /<StatusIndicatorSkinPicker\s*\/>/);
  assert.match(settingsFrameSrc, /状态\s+样式\s+指示器\s+皮肤/);
});
