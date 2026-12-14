import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

const ROOT = resolve(import.meta.dirname, "../..");

function sha256File(rel: string): string {
  const full = resolve(ROOT, rel);
  assert.ok(existsSync(full), `missing required asset: ${rel}`);
  return createHash("sha256").update(readFileSync(full)).digest("hex");
}

function walkTextFiles(relDir: string): string[] {
  const out: string[] = [];
  const base = resolve(ROOT, relDir);
  if (!existsSync(base)) return out;
  for (const name of readdirSync(base)) {
    const full = resolve(base, name);
    const st = statSync(full);
    if (st.isDirectory()) out.push(...walkTextFiles(`${relDir}/${name}`));
    else if (/\.(?:html|ts|tsx|css|md)$/.test(name)) out.push(full);
  }
  return out;
}

test("CONTRACT-BRAND-PARITY-01: admin, relay web/admin mirrors, and site favicons stay byte-identical to monochrome desktop brand assets", () => {
  const adminBrandFiles = ["apple-touch-icon.png", "favicon-64.png", "favicon.ico", "logo-160.webp"];
  for (const f of adminBrandFiles) {
    const desktopHash = sha256File(`apps/desktop/public/assets/brand/${f}`);
    assert.equal(
      sha256File(`apps/admin/public/admin-assets/brand/${f}`),
      desktopHash,
      `apps/admin brand mismatch for ${f}`,
    );
    assert.equal(
      sha256File(`apps/relay/src/admin/dist/admin-assets/brand/${f}`),
      desktopHash,
      `apps/relay admin dist brand mismatch for ${f}`,
    );
  }

  const webBrandFiles = [
    ...adminBrandFiles,
    "pwa-192.png",
    "pwa-512.png",
    "pwa-maskable-512.png",
  ];
  for (const f of webBrandFiles) {
    const desktopHash = sha256File(`apps/desktop/public/assets/brand/${f}`);
    assert.equal(
      sha256File(`apps/relay/src/web/dist/assets/brand/${f}`),
      desktopHash,
      `apps/relay web dist brand mismatch for ${f}`,
    );
  }

  assert.equal(
    sha256File("apps/site/public/apple-touch-icon.png"),
    sha256File("apps/desktop/public/assets/brand/apple-touch-icon.png"),
  );
  assert.equal(
    sha256File("apps/site/public/favicon.png"),
    sha256File("apps/desktop/public/assets/brand/favicon-64.png"),
  );
});

test("CONTRACT-BRAND-PARITY-02: docs/brand/logo.svg and apps/relay/src/logo.ts ship monochrome anime Pocket Xiaoyang with zero legacy pink or cloud-sheep vector art", () => {
  const legacyPinkHexRe = /#(?:FFEFF4|FFD3E1|FF7EA8|EE5F8E|C9B4FF|FF9EBB|F06C97|FF8FAE|FFC2D6|B49AF5|6A4FB0|4A3B5C)\b/i;
  assert.equal(existsSync(resolve(ROOT, "docs/brand/logo-mono.svg")), false, "obsolete cloud-sheep logo-mono.svg must be deleted");
  assert.equal(existsSync(resolve(ROOT, "docs/design/canvas.html")), false, "obsolete legacy pink design canvas.html must be deleted");
  for (const rel of ["docs/brand/logo.svg", "apps/relay/src/logo.ts"]) {
    const content = readFileSync(resolve(ROOT, rel), "utf8");
    assert.match(content, /<svg\b[^>]*viewBox="0 0 512 512"/);
    assert.match(content, /data:image\/webp;base64,/);
    assert.doesNotMatch(content, /cy="290\.0"/, `${rel} must not contain legacy cloud-sheep vector geometry`);
    assert.doesNotMatch(content, legacyPinkHexRe, `${rel} must not contain legacy pink/purple brand colors`);
  }
  for (const rel of [
    "apps/desktop/public/assets/avatars/xiaoyang-ink-pocket-wave.webp",
    "apps/desktop/public/assets/avatars/xiaoyang-ink-pocket-peek.webp",
    "apps/desktop/public/assets/avatars/xiaoyang-ink-pocket-cheer.webp",
    "apps/site/public/assets/ink/ink-pocket-wave.webp",
    "apps/site/public/assets/ink/ink-pocket-peek.webp",
    "apps/site/public/assets/ink/ink-pocket-cheer.webp",
  ]) {
    const buf = readFileSync(resolve(ROOT, rel));
    assert.ok(
      buf.length > 4_000 &&
        buf.subarray(0, 4).toString("ascii") === "RIFF" &&
        buf.subarray(8, 12).toString("ascii") === "WEBP",
      `expected valid WebP for ${rel}`,
    );
  }
});

test("CONTRACT-SITE-README-03: public READMEs, site, and promo film omit legacy P2P terminology and reference only existing local assets", () => {
  const filesToScan = [
    resolve(ROOT, "README.md"),
    resolve(ROOT, "README.zh-CN.md"),
    resolve(ROOT, "apps/site/index.html"),
    ...walkTextFiles("apps/site/src"),
    ...walkTextFiles("apps/site/video/src"),
  ];
  for (const file of filesToScan) {
    const content = readFileSync(file, "utf8");
    assert.doesNotMatch(content, /\bP2P\b/i, `${file} must not use forbidden P2P phrasing`);
  }

  for (const readme of ["README.md", "README.zh-CN.md"]) {
    const content = readFileSync(resolve(ROOT, readme), "utf8");
    for (const m of content.matchAll(/(?:src|srcset)="([^"]+\.(?:png|webp|jpg|svg))"|!\[[^\]]*\]\(([^)]+\.(?:png|webp|jpg|svg))\)/g)) {
      const target = m[1] || m[2] || "";
      if (!target || /^https?:\/\//i.test(target)) continue;
      assert.ok(existsSync(resolve(ROOT, target)), `${readme} references missing image: ${target}`);
    }
  }

  // README build helper scripts must also reference only existing shipped files
  const showcaseSrc = readFileSync(resolve(ROOT, "docs/readme/build/showcase.mjs"), "utf8");
  assert.doesNotMatch(showcaseSrc, /docs\/screenshots\//);
  for (const m of showcaseSrc.matchAll(/"(apps\/site\/public\/assets\/showcase\/[^"]+\.webp)"/g)) {
    assert.ok(existsSync(resolve(ROOT, m[1]!)), `showcase.mjs references missing still: ${m[1]}`);
  }

  // Hero copy must include local contrast veil over the fixed 3D field without horizontal overflow, and main.ts must re-evaluate 3D eligibility reactively
  const siteSectionsCss = readFileSync(resolve(ROOT, "apps/site/src/styles/sections.css"), "utf8");
  assert.match(siteSectionsCss, /\.hero\s*\{[^}]*overflow-x:\s*clip;/);
  assert.match(siteSectionsCss, /\.hero-copy::before\s*\{[\s\S]*?radial-gradient\(/);
  assert.match(siteSectionsCss, /@media\s*\(max-width:\s*390px\)\s*\{[\s\S]*?\.nav-inner\.wrap/);
  const siteMainTs = readFileSync(resolve(ROOT, "apps/site/src/main.ts"), "utf8");
  assert.match(siteMainTs, /watchMedia\("\(\s*prefers-reduced-motion:\s*reduce\s*\)"\)/);
  assert.match(siteMainTs, /watchMedia\("\(\s*max-width:\s*900px\s*\)"\)/);
  assert.match(siteMainTs, /inFlightSeq/);
  assert.match(siteMainTs, /disposeHero3D/);
});
