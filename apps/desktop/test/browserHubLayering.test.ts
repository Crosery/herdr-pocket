import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

/** z-index declared in the first rule whose selector is exactly `selector`. */
function zIndexOf(css: string, selector: string): number {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = new RegExp(`(?:^|\\n|\\})\\s*${esc}\\s*\\{([^}]*)\\}`).exec(css);
  assert.ok(m, `rule ${selector} not found`);
  const z = /z-index:\s*(-?\d+)/.exec(m[1]!);
  assert.ok(z, `rule ${selector} has no z-index`);
  return Number(z[1]);
}

test("PocketModal forwards overlayClassName to the Radix overlay next to pk-overlay", () => {
  const src = read("../src/components/PocketUI.tsx");
  assert.match(src, /overlayClassName\?: string;/);
  assert.match(src, /<Dialog\.Overlay className=\{`pk-overlay\$\{overlayClassName \? ` \$\{overlayClassName\}` : ""\}`\} \/>/);
});

test("Browser Spaces Hub layers: dialog above its overlay, nested modals above the hub, zero :has() sibling hacks", () => {
  const hub = read("../src/styles/browser-hub.css");
  const app = read("../src/styles/app.css");
  assert.equal(/:has\(\s*\+\s*\.bhub-dialog\s*\)/.test(hub), false, "no :has(+ .bhub-dialog)");
  assert.equal(/:has\(\s*\+\s*\.bhub-dialog\s*\)/.test(app), false);

  const overlay = zIndexOf(hub, ".pk-overlay.bhub-overlay");
  const dialog = zIndexOf(hub, ".pk-dialog.bhub-dialog");
  const subOverlay = zIndexOf(hub, ".pk-overlay.bhub-sub-overlay");
  const subDialog = zIndexOf(hub, ".pk-dialog.bhub-sub-dialog");
  assert.deepEqual([overlay, dialog, subOverlay, subDialog], [150, 160, 170, 180]);
  assert.ok(dialog > overlay && subOverlay > dialog && subDialog > subOverlay);
  // Generic modal defaults stay as they were.
  assert.equal(zIndexOf(app, ".pk-overlay"), 150);
  assert.equal(zIndexOf(app, ".pk-dialog"), 160);

  // The entry animation can never leave the hub stuck invisible in WKWebView.
  const kf = /@keyframes bhubDialogIn \{([\s\S]*?)\n\}/.exec(hub)?.[1] ?? "";
  assert.equal(/opacity/.test(kf), false, "keyframes animate transform only");
  const rule = /\.pk-dialog\.bhub-dialog \{([^}]*)\}/.exec(hub)?.[1] ?? "";
  assert.match(rule, /opacity: 1;/);
  assert.equal(/animation:[^;]*\b(both|backwards)\b/.test(rule), false);

  const tsx = read("../src/components/BrowserSpacesHub.tsx");
  assert.match(tsx, /className="bhub-dialog"\s+overlayClassName="bhub-overlay"/);
  assert.equal((tsx.match(/overlayClassName="bhub-sub-overlay"\s+className="bhub-sub-dialog"/g) ?? []).length, 2, "create + delete modals");
});
