import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");

test("CONTRACT-SITE-MANGA-01: site locks to Japanese manga paper light theme with scenic sky backdrop, architectural spec bar, and realistic interactive workbench", () => {
  const html = readFileSync(resolve(ROOT, "apps/site/index.html"), "utf8");
  const mainTs = readFileSync(resolve(ROOT, "apps/site/src/main.ts"), "utf8");
  const baseCss = readFileSync(resolve(ROOT, "apps/site/src/styles/base.css"), "utf8");
  const sectionsCss = readFileSync(resolve(ROOT, "apps/site/src/styles/sections.css"), "utf8");

  // 1) Pure manga paper light theme (no ghost dark-mode toggle)
  assert.doesNotMatch(html, /id="theme-toggle"/);
  assert.match(mainTs, /root\.dataset\.theme\s*=\s*"light"/);

  // 2) Japanese manga scenic sky backdrop exists as valid WebP and uses subpath-safe relative src
  const skyPath = resolve(ROOT, "apps/site/public/assets/ink/manga-sky-bg.webp");
  assert.ok(existsSync(skyPath), "missing apps/site/public/assets/ink/manga-sky-bg.webp");
  const skyBuf = readFileSync(skyPath);
  assert.equal(skyBuf.subarray(0, 4).toString("ascii"), "RIFF");
  assert.equal(skyBuf.subarray(8, 12).toString("ascii"), "WEBP");
  assert.match(html, /src="assets\/ink\/manga-sky-bg\.webp"/);
  assert.match(baseCss, /\.atmo-manga-sky\s*\{/);

  // 3) Architectural drafting baseline replaces floating pill chips below Hero Xiaoyang
  assert.doesNotMatch(html, /hero-telemetry-dock|htd-chip/);
  assert.match(html, /class="hero-spec-bar"/);
  assert.match(sectionsCss, /\.hero-spec-bar\s*\{/);

  // 4) Realistic dense Split Workbench chrome, interactive approval card, status bar & real capture toggle
  assert.match(html, /id="live-wb-ask"/);
  assert.match(html, /data-live-approve="1"/);
  assert.match(html, /id="live-wb-real-toggle"/);
  assert.match(html, /class="lwb-statusbar"/);
});
