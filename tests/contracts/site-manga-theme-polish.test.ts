import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");

test("CONTRACT-SITE-MANGA-01: site locks to manga paper light theme, removes green status dots & capsule tab bars, uses benefit-first copy and real v0.3.26 desktop captures", () => {
  const html = readFileSync(resolve(ROOT, "apps/site/index.html"), "utf8");
  const mainTs = readFileSync(resolve(ROOT, "apps/site/src/main.ts"), "utf8");
  const heroTs = readFileSync(resolve(ROOT, "apps/site/src/hero.ts"), "utf8");
  const baseCss = readFileSync(resolve(ROOT, "apps/site/src/styles/base.css"), "utf8");
  const sectionsCss = readFileSync(resolve(ROOT, "apps/site/src/styles/sections.css"), "utf8");

  // 1) Pure manga paper light theme (no ghost dark-mode toggle)
  assert.doesNotMatch(html, /id="theme-toggle"/);
  assert.match(mainTs, /root\.dataset\.theme\s*=\s*"light"/);

  // 2) Zero generic green status dots anywhere in site HTML/CSS — replaced by varied monochrome ink micro-glyphs
  assert.doesNotMatch(html, /status-dot|spec-dot/, "index.html must not use generic colored status-dot/spec-dot circles");
  assert.doesNotMatch(baseCss, /\.status-dot\b|#059669\b/i, "base.css must not define generic green status-dot styles");
  assert.doesNotMatch(sectionsCss, /\.spec-dot\b|#059669\b|#34d399\b/i, "sections.css must not ship green status dot hexes");
  assert.match(html, /class="ind-signal"/);
  assert.match(html, /class="spec-glyph"/);

  // 3) Zero internal art jargon ("水墨小羊") or self-referential website instructions, and zero clunky capsule tab bar
  assert.doesNotMatch(html, /水墨小羊|水墨伴随|无需逐个点击|下滑自动演播|mode-tabs/);
  assert.doesNotMatch(heroTs, /水墨小羊|水墨伴随|返回交互演练/);

  // 4) Japanese manga scenic sky backdrop exists as valid WebP and uses subpath-safe relative src + parallax
  const skyPath = resolve(ROOT, "apps/site/public/assets/ink/manga-sky-bg.webp");
  assert.ok(existsSync(skyPath), "missing apps/site/public/assets/ink/manga-sky-bg.webp");
  const skyBuf = readFileSync(skyPath);
  assert.equal(skyBuf.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(skyBuf.subarray(8, 12).toString("ascii"), "WEBP");
  assert.match(html, /src="assets\/ink\/manga-sky-bg\.webp"/);
  assert.match(baseCss, /\.atmo-manga-sky\s*\{[\s\S]*var\(--px\)/);

  // 5) Naked-eye 3D multi-plane Hero stage + architectural spec bar
  assert.doesNotMatch(html, /hero-telemetry-dock|htd-chip/);
  assert.match(html, /class="hero-3d-stage"/);
  assert.match(html, /class="hero-3d-plate"/);
  assert.match(html, /class="hero-spec-bar"/);
  assert.match(sectionsCss, /\.hero-3d-stage\s*\{[\s\S]*transform-style:\s*preserve-3d/);

  // 6) Scroll-choreographed 4-chapter editorial ledger + 4 real v0.3.26 desktop showcase captures
  assert.match(html, /id="wb-scrolly"/);
  assert.match(html, /class="wb-chapters"/);
  assert.match(heroTs, /syncScrolly/);
  assert.match(heroTs, /dataset\.scrollyAct/);
  for (const shot of ["desktop-light.webp", "assistant-light.webp", "browser-ai-light.webp", "telemetry-light.webp"]) {
    const p = resolve(ROOT, "apps/site/public/assets/showcase", shot);
    assert.ok(existsSync(p), `missing fresh real desktop capture: ${shot}`);
    const buf = readFileSync(p);
    assert.equal(buf.subarray(0, 4).toString("ascii"), "RIFF");
    assert.equal(buf.subarray(8, 12).toString("ascii"), "WEBP");
    assert.match(html, new RegExp(`assets/showcase/${shot.replace(".", "\\.")}`));
  }
});
