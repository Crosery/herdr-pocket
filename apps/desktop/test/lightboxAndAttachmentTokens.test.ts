import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith(".css")) {
      return { format: "module", shortCircuit: true, source: "" };
    }
    if (/\.(?:png|webp|svg|jpg|jpeg)$/.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    if (url.endsWith(".tsx") && !url.includes("/node_modules/")) {
      const sourceText = readFileSync(fileURLToPath(url), "utf8");
      const out = ts.transpileModule(sourceText, {
        fileName: fileURLToPath(url),
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
      });
      return { format: "module", shortCircuit: true, source: out.outputText };
    }
    return nextLoad(url, context);
  },
});

const zoom = await import("../src/lib/lightboxZoom.ts");
const { attachmentTokenGlyphs, formatAttachmentPlaceholder, splitComposerAttachmentTokens } = await import("../src/lib/chatImages.ts");
const { ComposerAttachmentMark } = await import("../src/components/ComposerAttachmentMark.tsx");
const { inputMonitoringCoveredByAccessibility, modifierHotkeyState } = await import("../src/lib/modifierHotkeyPermission.ts");
const { previewsInLightbox } = await import("../src/components/DropRail.tsx");

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/** All `{ ... }` bodies whose selector list mentions `needle` (flat CSS, no nesting). */
function rulesFor(css: string, needle: string): Array<{ selector: string; body: string }> {
  const out: Array<{ selector: string; body: string }> = [];
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of css.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(re)) {
    const selector = (m[1] ?? "").trim();
    if (selector.includes(needle)) out.push({ selector, body: m[2] ?? "" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Composer inline attachment token
// ---------------------------------------------------------------------------

test("attachment token glyph runs always rebuild the exact token text (no caret drift)", () => {
  for (const kind of ["image", "file"] as const) {
    for (const n of [1, 2, 9, 10, 42, 128]) {
      const token = formatAttachmentPlaceholder(kind, n);
      const g = attachmentTokenGlyphs(token);
      assert.ok(g, `glyphs for ${token}`);
      assert.equal(g.open + g.label + g.gap + g.hash + g.num + g.close, token);
      assert.equal(g.open, "[");
      assert.equal(g.close, "]");
      assert.equal(g.num, String(n));
    }
  }
  for (const bad of ["", "[图片 #]", "[图片#1]", "图片 #1", "[Image #1]", "[图片 #1] x", "[音频 #1]"]) {
    assert.equal(attachmentTokenGlyphs(bad), null, bad);
  }
});

test("ComposerAttachmentMark renders every token character, recolors brackets, and keeps text identical", () => {
  const html = renderToStaticMarkup(React.createElement(ComposerAttachmentMark, { token: "[图片 #1]", kind: "image" }));
  assert.match(html, /^<mark class="composer-att-mark" data-kind="image">/);
  assert.equal(html.replace(/<[^>]+>/g, ""), "[图片 #1]");
  assert.equal((html.match(/class="composer-att-br"/g) ?? []).length, 2);
  assert.match(html, /class="composer-att-hash">#</);

  const file = renderToStaticMarkup(React.createElement(ComposerAttachmentMark, { token: "[文件 #12]", kind: "file" }));
  assert.match(file, /data-kind="file"/);
  assert.equal(file.replace(/<[^>]+>/g, ""), "[文件 #12]");

  // Unknown shapes still render verbatim.
  const raw = renderToStaticMarkup(React.createElement(ComposerAttachmentMark, { token: "[图片 #x]", kind: "image" }));
  assert.equal(raw.replace(/<[^>]+>/g, ""), "[图片 #x]");
});

test("composer mirror text equals the textarea value for mixed drafts", () => {
  const value = "[图片 #1]首先就是对应的这个输入监控权限，\n然后 [文件 #2] 结尾";
  const allowed = new Set(["[图片 #1]", "[文件 #2]"]);
  const parts = splitComposerAttachmentTokens(value, allowed);
  const mirror = parts
    .map((p) =>
      p.kind === "token"
        ? renderToStaticMarkup(React.createElement(ComposerAttachmentMark, { token: p.text, kind: p.attKind ?? "image" })).replace(/<[^>]+>/g, "")
        : p.text,
    )
    .join("");
  assert.equal(mirror, value);
});

test("composer pill CSS only paints: no horizontal metrics change under the textarea", () => {
  const css = read("../src/styles/btw-slash.css");
  const rules = rulesFor(css, "composer-att-");
  const markRules = rules.filter((r) => /composer-att-(mark|br|hash|num|label)/.test(r.selector));
  assert.ok(markRules.length >= 4, "expected pill rules");
  const forbidden = [
    /(?:^|;)\s*padding-(?:left|right|inline)[^:]*:/,
    /(?:^|;)\s*margin-(?:left|right|inline)[^:]*:/,
    /(?:^|;)\s*border(?:-left|-right|-width|-inline)?\s*:/,
    /(?:^|;)\s*letter-spacing\s*:/,
    /(?:^|;)\s*word-spacing\s*:/,
    /(?:^|;)\s*font(?:-size|-weight|-family|-variant[a-z-]*|-stretch)?\s*:/,
  ];
  for (const r of markRules) {
    const body = r.body.replace(/\s+/g, " ");
    for (const re of forbidden) {
      assert.doesNotMatch(body, re, `${r.selector} must not change glyph metrics (${re})`);
    }
    const pad = /(?:^|;)\s*padding\s*:\s*([^;]+)/.exec(body)?.[1]?.trim();
    if (pad) {
      const parts = pad.split(/\s+/);
      const horizontal = parts.length === 1 ? parts[0] : parts[1];
      assert.equal(horizontal, "0", `${r.selector} horizontal padding must stay 0 (got "${pad}")`);
    }
    const margin = /(?:^|;)\s*margin\s*:\s*([^;]+)/.exec(body)?.[1]?.trim();
    if (margin) assert.equal(margin, "0", `${r.selector} margin must stay 0`);
  }
  const br = rules.find((r) => r.selector.trim() === ".composer-att-br");
  assert.ok(br && /color:\s*transparent/.test(br.body), "brackets are painted transparent");
  assert.match(css, /\.composer-att-mark\s*\{[^}]*border-radius:\s*999px/);
  assert.match(css, /:root\[data-theme="dark"\]\s*\.composer-att-mark\s*\{/);
});

test("DropRail thumbnail badge uses the same muted-hash tag as the inline token", () => {
  const src = read("../src/components/DropRail.tsx");
  assert.match(src, /hp-drop-index-hash/);
  const css = read("../src/styles/drop-rail.css");
  assert.match(css, /\.hp-drop-index\s*\{[^}]*border-radius:\s*999px/);
  assert.match(css, /\.hp-drop-index-hash\s*\{/);
  assert.match(css, /:root\[data-theme="dark"\]\s*\.hp-drop-index\s*\{/);
});

// ---------------------------------------------------------------------------
// Lightbox zoom / pan / navigation
// ---------------------------------------------------------------------------

test("fitScale fits large images and never enlarges small ones", () => {
  assert.equal(zoom.fitScale({ w: 2000, h: 1000 }, { w: 1000, h: 800 }), 0.5);
  assert.equal(zoom.fitScale({ w: 1000, h: 2000 }, { w: 1000, h: 800 }), 0.4);
  assert.equal(zoom.fitScale({ w: 300, h: 200 }, { w: 1000, h: 800 }), 1);
  assert.equal(zoom.fitScale({ w: 0, h: 0 }, { w: 1000, h: 800 }), 1);
  assert.equal(zoom.fitScale({ w: 100, h: 100 }, { w: 0, h: 0 }), 1);
});

test("stepZoom walks presets and clamps at both ends", () => {
  assert.equal(zoom.stepZoom(1, 1), 1.25);
  assert.equal(zoom.stepZoom(1, -1), 0.75);
  assert.equal(zoom.stepZoom(0.6, 1), 0.67);
  assert.equal(zoom.stepZoom(0.6, -1), 0.5);
  assert.equal(zoom.stepZoom(zoom.MAX_ZOOM, 1), zoom.MAX_ZOOM);
  assert.equal(zoom.stepZoom(zoom.MIN_ZOOM, -1), zoom.MIN_ZOOM);
});

test("wheelZoom zooms in on scroll up, out on scroll down, and stays in bounds", () => {
  assert.ok(zoom.wheelZoom(1, -100, false) > 1);
  assert.ok(zoom.wheelZoom(1, 100, false) < 1);
  assert.ok(zoom.wheelZoom(1, -10, true) > zoom.wheelZoom(1, -10, false), "pinch deltas are more sensitive");
  assert.equal(zoom.wheelZoom(zoom.MAX_ZOOM, -10_000, false), zoom.MAX_ZOOM);
  assert.equal(zoom.wheelZoom(zoom.MIN_ZOOM, 10_000, false), zoom.MIN_ZOOM);
  assert.ok(zoom.wheelZoom(1, -3, false, 1) > zoom.wheelZoom(1, -3, false, 0), "line deltas are scaled to pixels");
});

test("zoomAround keeps the image point under the pointer fixed", () => {
  const start = { scale: 1, x: 40, y: -20 };
  const anchor = { x: 120, y: 60 };
  const next = zoom.zoomAround(start, 2, anchor);
  // Image-space coordinate under the anchor before and after must match.
  const before = { x: (anchor.x - start.x) / start.scale, y: (anchor.y - start.y) / start.scale };
  const after = { x: (anchor.x - next.x) / next.scale, y: (anchor.y - next.y) / next.scale };
  assert.ok(Math.abs(before.x - after.x) < 1e-9 && Math.abs(before.y - after.y) < 1e-9);
  assert.deepEqual(zoom.zoomAround(start, 1, { x: 0, y: 0 }), start);
});

test("clampPan centres fitting axes and stops overflowing ones at the edge", () => {
  const natural = { w: 1000, h: 400 };
  const stage = { w: 800, h: 600 };
  const v = zoom.clampPan({ scale: 1, x: 500, y: 300 }, natural, stage);
  assert.equal(v.x, 100); // (1000 - 800) / 2
  assert.equal(v.y, 0); // 400 fits in 600
  const w = zoom.clampPan({ scale: 1, x: -500, y: 0 }, natural, stage);
  assert.equal(w.x, -100);
  assert.equal(zoom.canPan(1, natural, stage), true);
  assert.equal(zoom.canPan(0.5, natural, stage), false);
});

test("double-click toggles between fit and 100% (2x when 100% already fits)", () => {
  assert.equal(zoom.toggleZoomTarget(0.4, 0.4), 1);
  assert.equal(zoom.toggleZoomTarget(1, 0.4), 0.4);
  assert.equal(zoom.toggleZoomTarget(1, 1), 2);
  assert.equal(zoom.toggleZoomTarget(2, 1), 1);
});

test("keyboard shortcuts, index wrapping, and header metadata", () => {
  assert.equal(zoom.lightboxKeyAction("Escape"), "close");
  assert.equal(zoom.lightboxKeyAction("ArrowLeft"), "prev");
  assert.equal(zoom.lightboxKeyAction("ArrowRight"), "next");
  assert.equal(zoom.lightboxKeyAction("ArrowRight", { meta: true }), null);
  assert.equal(zoom.lightboxKeyAction("+"), "zoomIn");
  assert.equal(zoom.lightboxKeyAction("="), "zoomIn");
  assert.equal(zoom.lightboxKeyAction("=", { meta: true }), "zoomIn");
  assert.equal(zoom.lightboxKeyAction("-"), "zoomOut");
  assert.equal(zoom.lightboxKeyAction("0"), "fit");
  assert.equal(zoom.lightboxKeyAction("1"), "actual");
  assert.equal(zoom.lightboxKeyAction("1", { meta: true }), null);
  assert.equal(zoom.lightboxKeyAction("a"), null);
  assert.equal(zoom.lightboxKeyAction("ArrowLeft", { alt: true }), null);

  assert.equal(zoom.wrapIndex(-1, 3), 2);
  assert.equal(zoom.wrapIndex(3, 3), 0);
  assert.equal(zoom.wrapIndex(5, 0), 0);
  assert.equal(zoom.formatZoomPercent(0.6666), "67%");

  assert.equal(zoom.lightboxMeta({ size: "736 KB", natural: { w: 2880, h: 1800 }, index: 1, count: 3 }), "736 KB · 2880 × 1800 · 2 / 3");
  assert.equal(zoom.lightboxMeta({ size: "736 KB", natural: null, index: 0, count: 1 }), "736 KB");
  assert.equal(zoom.lightboxMeta({}), "");
});

test("DropRail previews staged files in the shared lightbox unless they open as host file tabs", () => {
  const file = { name: "a.png" } as File;
  const base = { id: "1", sig: "s", name: "a.png", mime: "image/png", size: 1, kind: "image" as const };
  assert.equal(previewsInLightbox({ ...base, file }, true), true);
  assert.equal(previewsInLightbox({ ...base, file, hostRef: "/tmp/a.png" }, true), false);
  assert.equal(previewsInLightbox({ ...base, file, hostRef: "/tmp/a.png" }, false), true);
  assert.equal(previewsInLightbox({ ...base }, true), false);
  assert.equal(previewsInLightbox({ ...base, file, hostRef: "/tmp/dir", isDir: true }, true), true);
});

test("lightbox opens without a default focus ring and follows Pocket styling rules", () => {
  const src = read("../src/components/PocketLightbox.tsx");
  // The dialog itself takes focus on open (tabIndex -1), never the close button.
  assert.match(src, /tabIndex=\{-1\}/);
  assert.match(src, /dialogRef\.current\?\.focus\(/);
  assert.doesNotMatch(src, /closeRef/);
  assert.match(src, /from "lucide-react"/);
  assert.match(src, /overlayStore\.set/);
  assert.match(src, /addEventListener\("wheel", onWheel, \{ passive: false \}\)/);

  const drop = read("../src/components/DropRail.tsx");
  assert.match(drop, /<PocketLightbox/);
  assert.doesNotMatch(drop, /function DropLightbox/);

  const css = read("../src/styles/lightbox.css");
  assert.match(css, /\.pk-lb:focus,\s*\.pk-lb :focus\s*\{\s*outline:\s*none/);
  assert.match(css, /:focus-visible[^{]*\{[^}]*var\(--ring-focus\)/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(css, /backdrop-filter:\s*blur\(/);
  assert.doesNotMatch(css, /#fff\b|#ffffff\b|#000\b|#000000\b/i, "no hard-coded pure white/black surfaces");
  assert.match(read("../src/main.tsx"), /import "\.\/styles\/lightbox\.css";/);
});

// ---------------------------------------------------------------------------
// macOS modifier hotkey permission (Input Monitoring OR Accessibility)
// ---------------------------------------------------------------------------

test("Input Monitoring is covered when Accessibility is granted on macOS", () => {
  const mac = { platform: "macos", accessibility: "granted", inputMonitoring: "denied" } as const;
  assert.equal(modifierHotkeyState(mac), "granted");
  assert.equal(inputMonitoringCoveredByAccessibility(mac), true);
  assert.equal(inputMonitoringCoveredByAccessibility({ ...mac, modifierHotkey: "granted" }), true);
  assert.equal(inputMonitoringCoveredByAccessibility({ ...mac, inputMonitoring: "granted" }), false);
  assert.equal(inputMonitoringCoveredByAccessibility({ ...mac, accessibility: "denied" }), false);
  assert.equal(modifierHotkeyState({ ...mac, accessibility: "denied" }), "denied");
  assert.equal(modifierHotkeyState({ ...mac, accessibility: "denied", inputMonitoring: "notDetermined" }), "notDetermined");
  assert.equal(inputMonitoringCoveredByAccessibility({ ...mac, platform: "windows" }), false);
  assert.equal(inputMonitoringCoveredByAccessibility(null), false);
  assert.equal(modifierHotkeyState(null), "unknown");
});
