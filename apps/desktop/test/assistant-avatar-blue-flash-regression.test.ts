import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { assertProperty, makeGen } from "../../../tests/_pbt.ts";
import {
  ASSISTANT_AVATAR_OPTIONS,
  COMPANION_CHARACTERS,
  resolveCompanionAvatarPlate,
  resolveSidebarAssistantAvatarSrc,
} from "../src/lib/assistantAvatarStore.ts";

const DESKTOP_ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const REPO_ROOT = resolve(DESKTOP_ROOT, "../..");
const readDesktop = (rel: string) => readFileSync(resolve(DESKTOP_ROOT, rel), "utf8");
const readRepo = (rel: string) => readFileSync(resolve(REPO_ROOT, rel), "utf8");

function extractRules(css: string, selector: string): string[] {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`(?:^|\\})\\s*${escaped}\\s*\\{([^}]*)\\}`, "gm");
  return [...css.matchAll(re)].map((m) => m[1] ?? "");
}

function parseHexToRgb(hex: string): [number, number, number] | null {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-f]{6}$/i.test(clean)) return null;
  return [
    Number.parseInt(clean.slice(0, 2), 16),
    Number.parseInt(clean.slice(2, 4), 16),
    Number.parseInt(clean.slice(4, 6), 16),
  ];
}

function assertNoBlueTokensInRule(ruleBody: string, label: string): void {
  assert.doesNotMatch(
    ruleBody,
    /var\(\s*--accent-soft\s*\)/,
    `${label} must not reference blue var(--accent-soft)`,
  );
  assert.doesNotMatch(
    ruleBody,
    /var\(\s*--line-pink\s*\)/,
    `${label} must not reference blue var(--line-pink)`,
  );
  assert.doesNotMatch(
    ruleBody,
    /var\(\s*--lav-soft\s*\)/,
    `${label} must not reference blue/indigo var(--lav-soft)`,
  );
  assert.doesNotMatch(
    ruleBody,
    /var\(\s*--ring-focus\s*\)/,
    `${label} must not reference blue var(--ring-focus)`,
  );
  assert.doesNotMatch(
    ruleBody,
    /var\(\s*--v3-selected\s*\)/,
    `${label} must not reference var(--v3-selected) which aliases blue var(--accent-soft)`,
  );
  for (const [, hex] of ruleBody.matchAll(/(#[0-9a-fA-F]{6})\b/g)) {
    const rgb = parseHexToRgb(hex!);
    if (rgb) {
      const [r, g, b] = rgb;
      assert.ok(
        b - Math.max(r, g) < 12,
        `${label} must not hardcode blue hex color ${hex}`,
      );
    }
  }
}

describe("Bug #1 regression: clicking Assistant never flashes blue avatar background or flickers", () => {
  test("sidebar assistant button & circular avatar badge (.v3-primary-mascot, .v3-primary-row.is-assistant.is-active) contain zero blue background/border/focus tokens", () => {
    const shellCss = readDesktop("src/styles/shell.css");

    const mascotRules = extractRules(shellCss, ".v3-primary-mascot");
    assert.ok(mascotRules.length >= 1, "expected .v3-primary-mascot rule in shell.css");
    for (const body of mascotRules) {
      assertNoBlueTokensInRule(body, ".v3-primary-mascot");
    }

    const activeAssistantRules = extractRules(shellCss, ".v3-primary-row.is-assistant.is-active");
    assert.ok(activeAssistantRules.length >= 1, "expected .v3-primary-row.is-assistant.is-active rule in shell.css");
    for (const body of activeAssistantRules) {
      assertNoBlueTokensInRule(body, ".v3-primary-row.is-assistant.is-active");
    }

    const mascotImgRules = extractRules(shellCss, ".v3-primary-mascot img");
    assert.ok(mascotImgRules.length >= 1, "expected .v3-primary-mascot img rule");
    assert.ok(
      mascotImgRules.some((b) => /object-position:\s*center\s+18%\s*;/.test(b)),
      ".v3-primary-mascot img must match .asst-bighead-img object-position: center 18%",
    );

    const focusVisibleMatch = shellCss.match(/\.v3-primary-row:focus-visible\s*\{([^}]*)\}/);
    assert.ok(focusVisibleMatch, "expected explicit neutral .v3-primary-row:focus-visible rule");
    assert.match(focusVisibleMatch[1]!, /outline:\s*none\s*;/);
    assertNoBlueTokensInRule(focusVisibleMatch[1]!, ".v3-primary-row:focus-visible");
  });

  test("stage/welcome avatar triggers, video crossfade framing, neutral plate backdrop, and XiaoyangOrb eliminate blue flash & img->video snap", () => {
    const callCss = readDesktop("src/styles/assistant-call.css");
    const appCss = readDesktop("src/styles/app.css");
    const chooserTsx = readDesktop("src/components/AssistantAvatarChooser.tsx");
    const sidebarTsx = readDesktop("src/shell/ShellSidebar.tsx");

    // 1. .asst-bighead-video must align object-position with .asst-bighead-img so img -> video never jumps
    const videoRules = extractRules(callCss, ".asst-bighead-video");
    assert.ok(videoRules.length >= 1, "expected .asst-bighead-video rule");
    assert.ok(
      videoRules.some((b) => /object-position:\s*center\s+18%\s*;/.test(b)),
      ".asst-bighead-video must declare object-position: center 18% matching .asst-bighead-img",
    );

    // 2. Neutral light plate keeps transparent posters (e.g. xiaoyang-color) from flashing dark->white when MP4 decodes
    const lightPlateRules = extractRules(callCss, '.asst-bighead-frame[data-plate="light"]');
    assert.ok(lightPlateRules.length >= 1, 'expected .asst-bighead-frame[data-plate="light"] rule');
    assert.ok(
      lightPlateRules.some((b) => /background:\s*rgb\(\s*255[\s,]+255[\s,]+255\s*\)\s*;/i.test(b)),
      '.asst-bighead-frame[data-plate="light"] must provide crisp white plate matching white-plate motion clips without raw #fff hex',
    );

    // 3. Once video is ready, pause underlying .is-living-img CSS animation so there is zero transform mismatch
    assert.match(
      callCss,
      /\.asst-bighead-frame\.is-video-ready\s+\.is-living-img\s*\{[^}]*animation:\s*none\s*;/s,
    );

    // 4. Neutral :focus-visible on assistant avatar buttons prevents OS blue focus rings when focus restores on click/close
    assert.match(
      callCss,
      /\.asst-dot-mascot-anchor:focus-visible[\s\S]{0,180}outline:\s*none\s*;/,
      "assistant mascot anchor must define neutral :focus-visible outline: none",
    );
    assert.match(
      callCss,
      /\.asst-dot-welcome-mascot:focus-visible[\s\S]{0,180}outline:\s*none\s*;/,
      "welcome mascot trigger must define neutral :focus-visible outline: none",
    );
    assert.match(
      callCss,
      /\.asst-companion-tile:focus-visible[\s\S]{0,180}outline:\s*none\s*;/,
      "companion tile must define neutral :focus-visible outline: none",
    );

    // 5. XiaoyangOrb rings behind the mascot must never paint blue --accent-soft / --lav-soft / --line-pink
    for (const sel of [".xiaoyang-orb .ring-outer", ".xiaoyang-orb .ring-inner"]) {
      const rules = extractRules(appCss, sel);
      assert.ok(rules.length >= 1, `expected ${sel} rule in app.css`);
      for (const body of rules) {
        assertNoBlueTokensInRule(body, sel);
      }
    }

    // 6. AssistantAvatarChooser wires data-plate, poster={portraitSrc}, is-video-ready, and decoding="sync"
    assert.match(chooserTsx, /data-plate=\{avatarPlate\}/);
    assert.match(chooserTsx, /poster=\{portraitSrc\}/);
    assert.match(chooserTsx, /decoding="sync"/);
    assert.match(chooserTsx, /is-video-ready/);

    // 7. ShellSidebar resolves custom avatar data URLs cleanly and disables drag/async decode flicker
    assert.match(sidebarTsx, /resolveSidebarAssistantAvatarSrc/);
    assert.match(sidebarTsx, /draggable=\{false\}/);
    assert.match(sidebarTsx, /decoding="sync"/);
  });

  test("PBT (200 runs): resolveCompanionAvatarPlate & resolveSidebarAssistantAvatarSrc handle all curated, extra, and custom avatars without blue fallback", () => {
    const allIds = [
      ...COMPANION_CHARACTERS.map((c) => c.id),
      ...ASSISTANT_AVATAR_OPTIONS.map((o) => o.id),
      "custom:demo-1",
      "unknown-id",
      "",
    ];
    const gen = makeGen((rng) => ({
      value: {
        avatarId: rng.pick(allIds),
        hasMotionVideo: rng.bool(),
        customDataUrl: rng.bool() ? "data:image/png;base64,iVBORw0KGgo=" : null,
      },
      children: () => [],
    }));

    assertProperty(
      gen,
      ({ avatarId, hasMotionVideo, customDataUrl }) => {
        const plate = resolveCompanionAvatarPlate(avatarId, hasMotionVideo);
        assert.ok(
          plate === "light" || plate === "night" || plate === "neutral",
          `unexpected avatar plate ${plate}`,
        );
        if (avatarId === "xiaoyang-color" && hasMotionVideo) {
          assert.equal(plate, "light", "xiaoyang-color with white-plate motion clip must use light plate to avoid dark->white flash");
        }
        if (avatarId === "xiaoyang-night") {
          assert.equal(plate, "night", "xiaoyang-night uses starlight night plate");
        }
        if (avatarId.startsWith("custom:")) {
          assert.equal(plate, "light");
        }

        const resolved = resolveSidebarAssistantAvatarSrc(
          avatarId,
          (rel) => `/assets/${rel}`,
          avatarId.startsWith("custom:") ? customDataUrl : null,
        );
        if (avatarId.startsWith("custom:") && customDataUrl) {
          assert.equal(resolved, customDataUrl);
        } else {
          assert.match(resolved, /^\/assets\//);
        }
      },
      { name: "assistant-avatar-plate-and-sidebar-src", runs: 200 },
    );
  });

  test("Gate 4 real-browser probe (ui-qa-clickthrough.mjs) persists observer across clicks and audits avatar containers for blue flash & framing parity", () => {
    const qaSrc = readRepo("scripts/verify/ui-qa-clickthrough.mjs");
    assert.match(qaSrc, /__qaFlashProbe/, "ui-qa-clickthrough.mjs must persist flash probe state across click events");
    assert.match(qaSrc, /\.v3-primary-mascot/, "ui-qa-clickthrough.mjs must inspect sidebar .v3-primary-mascot");
    assert.match(qaSrc, /\.asst-bighead-frame/, "ui-qa-clickthrough.mjs must inspect stage .asst-bighead-frame");
  });
});
