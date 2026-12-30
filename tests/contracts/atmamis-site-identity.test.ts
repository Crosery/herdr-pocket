import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";

const site = new URL("../../apps/site/", import.meta.url);
const read = (relative: string) => readFileSync(new URL(relative, site), "utf8");
const html = read("index.html");
const handoff = read("src/handoff.ts");
const css = readdirSync(new URL("src/styles", site)).filter(name => name.endsWith(".css"))
  .map(name => read("src/styles/" + name)).join("\n");

test("Atmamis default marketing theme: warm paper + charcoal ink + terracotta accents (zero legacy mint green or lavender purple)", () => {
  assert.doesNotMatch(css, /#(?:0f766e|115e59|5eead4|f0fdfa|ecfdf5)\b|rgba?\(15,\s*118,\s*110/i);
  assert.doesNotMatch(css, /#(?:6552a0|4c387e|f0edfa|f3effd|8664b1|503a82|eee8fa|e4daf9)\b|rgba?\(101,\s*82,\s*160/i);
  assert.match(css, /--bg:\s*#faf8f5/i);
  assert.match(css, /--ink:\s*#181816/i);
  assert.match(css, /--terracotta:\s*#c65a28/i);
  assert.match(css, /--brand:\s*#bb5120/i);
  assert.match(css, /\.hero \.btn-primary\s*\{[^}]*background:\s*var\(--ink\)/);
  assert.match(html, /id="hero-dl-btn" href="#downloads"/);
  assert.match(html, /id="watch-film-btn"[^>]*data-play-video/);
});

test("All four examples stay reachable and identify themselves as a local demo", () => {
  const featured = html.slice(html.indexOf('id="handoff"'), html.indexOf("</section>", html.indexOf('id="handoff"')));
  assert.equal((featured.match(/role="tab"/g) ?? []).length, 4);
  assert.equal((featured.match(/aria-selected="true"/g) ?? []).length, 1);
  assert.equal((featured.match(/aria-controls="demo-panel"/g) ?? []).length, 4);
  assert.match(featured, /role="tabpanel"/);
  for (const mode of ["assistant", "approval", "terminal", "headline"]) {
    assert.ok(featured.includes(`data-demo-mode="${mode}"`));
    assert.ok(handoff.includes(`${mode}: {`));
  }
  assert.match(handoff, /bindTabKeys\(modeBtns\)/);
  assert.match(handoff, /prefers-reduced-motion/);
  assert.doesNotMatch(handoff, /\b(fetch|WebSocket|XMLHttpRequest)\s*\(/);
  assert.match(featured, /互动演示/);
  assert.doesNotMatch(featured + handoff, /待拍板|跨端拍板|OAuth state/);
});
