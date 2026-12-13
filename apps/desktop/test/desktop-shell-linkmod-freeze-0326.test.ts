import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

test("DesktopShell gates data-link-mod on hovered file links so Cmd+A/Cmd+C never invalidate <html> styles", () => {
  const src = readFileSync(new URL("../src/shell/DesktopShell.tsx", import.meta.url), "utf8");
  const idx = src.indexOf("dataset.linkMod");
  assert.ok(idx > 0, "DesktopShell must manage dataset.linkMod");
  const block = src.slice(Math.max(0, idx - 500), idx + 1200);
  assert.match(block, /hoveredLink/, "data-link-mod must be gated on hoveredLink");
  assert.match(block, /\.md-file-chip,\s*\.md-file-link/, "hoveredLink must check markdown file link selector");
  assert.match(block, /if \(!hoveredLink && document\.documentElement\.dataset\.linkMod !== "true"\) return;/, "onKeyEvent must short-circuit without touching <html> when not hovering a file link");
});
