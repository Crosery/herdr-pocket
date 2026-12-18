import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  ALL_AGENT_ICON_IDS,
  resolveBuiltinAgentIconSpec,
} from "../src/index.ts";

const FORMERLY_MONOCHROME_HARNESSES = [
  "kimi",
  "mimocode",
  "grok",
  "copilot",
  "cursor",
  "opencode",
  "commandcode",
  "zcode",
  "prime",
  "goose",
  "shell",
  "unknown",
] as const;

function parseHexRgb(hex: string): [number, number, number] {
  assert.match(hex, /^#[0-9A-Fa-f]{6}$/, `expected #RRGGBB hex, got ${hex}`);
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function hexChroma(hex: string): number {
  const [r, g, b] = parseHexRgb(hex);
  return Math.max(r, g, b) - Math.min(r, g, b);
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = parseHexRgb(hex).map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(hexA: string, hexB: string): number {
  const l1 = Math.max(relativeLuminance(hexA), relativeLuminance(hexB));
  const l2 = Math.min(relativeLuminance(hexA), relativeLuminance(hexB));
  return (l1 + 0.05) / (l2 + 0.05);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Vibrant Default Agent Icon Theme (Zero Stark Monochrome Defaults)", () => {
  test("all 12 formerly monochrome harnesses resolve to vibrant chromatic brand colors + tinted squircle badges in Light & Dark", () => {
    for (const h of FORMERLY_MONOCHROME_HARNESSES) {
      const isShell = h === "shell";
      const light = resolveBuiltinAgentIconSpec("default", { harness: h, isShell, mode: "light" });
      const dark = resolveBuiltinAgentIconSpec("default", { harness: h, isShell, mode: "dark" });

      assert.equal(light.renderMode, "official-color", `${h} light must stay official-color`);
      assert.equal(dark.renderMode, "official-color", `${h} dark must stay official-color`);
      assert.equal(light.container, "squircle", `${h} light must render inside a soft squircle container`);
      assert.equal(dark.container, "squircle", `${h} dark must render inside a soft squircle container`);

      assert.ok(light.bg && /^#[0-9A-Fa-f]{6}$/.test(light.bg), `${h} light must supply a tinted squircle bg`);
      assert.ok(dark.bg && /^#[0-9A-Fa-f]{6}$/.test(dark.bg), `${h} dark must supply a dark tinted squircle bg`);
      assert.ok(hexChroma(light.color) >= 30, `${h} light color ${light.color} must be chromatic (chroma >= 30)`);
      assert.ok(hexChroma(dark.color) >= 30, `${h} dark color ${dark.color} must be chromatic (chroma >= 30)`);
      assert.ok(
        contrastRatio(light.color, light.bg) >= 4.5,
        `${h} light color ${light.color} on ${light.bg} must achieve WCAG AA >= 4.5 contrast`,
      );
      assert.ok(
        contrastRatio(dark.color, dark.bg) >= 4.5,
        `${h} dark color ${dark.color} on ${dark.bg} must achieve WCAG AA >= 4.5 contrast`,
      );
      assert.ok(
        relativeLuminance(dark.color) > relativeLuminance(light.color),
        `${h} dark color ${dark.color} must auto-lift above light color ${light.color}`,
      );
    }
  });

  test("all 41 harnesses in default theme supply squircle badges while uniflo-mono stays pure monochrome", () => {
    for (const h of ALL_AGENT_ICON_IDS) {
      const isShell = h === "shell";
      const defLight = resolveBuiltinAgentIconSpec("default", { harness: h, isShell, mode: "light" });
      const defDark = resolveBuiltinAgentIconSpec("default", { harness: h, isShell, mode: "dark" });
      assert.equal(defLight.container, "squircle");
      assert.equal(defDark.container, "squircle");
      assert.ok(defLight.bg && defDark.bg, `${h} default theme must include light & dark squircle bg`);
      assert.ok(hexChroma(defLight.color) >= 30, `${h} default light color ${defLight.color} must not be stark grayscale`);
      assert.ok(hexChroma(defDark.color) >= 30, `${h} default dark color ${defDark.color} must not be stark grayscale`);

      const monoLight = resolveBuiltinAgentIconSpec("uniflo-mono", { harness: h, isShell, mode: "light" });
      assert.equal(monoLight.renderMode, "monochrome");
      assert.equal(monoLight.color, "currentColor");
      assert.equal(monoLight.container, "none");
      assert.equal(monoLight.bg, undefined);
    }
  });

  test("PBT (200 seeded trials): randomized harness aliases & modes deterministically resolve chromatic squircles", () => {
    const rng = mulberry32(20261218);
    const aliases = [
      ...ALL_AGENT_ICON_IDS,
      "CURSOR",
      "OpenCode",
      "Grok",
      "Kimi",
      "sh",
      "bash",
      "zsh",
      "unknown-custom-agent",
    ];
    for (let i = 0; i < 200; i++) {
      const raw = aliases[Math.floor(rng() * aliases.length)]!;
      const isShell = raw === "sh" || raw === "bash" || raw === "zsh" || raw === "shell";
      const mode = rng() > 0.5 ? "dark" : "light";
      const a = resolveBuiltinAgentIconSpec("default", { harness: raw, isShell, mode });
      const b = resolveBuiltinAgentIconSpec("default", { harness: raw, isShell, mode });
      assert.deepEqual(a, b, `resolution must be deterministic for ${raw}/${mode}`);
      assert.equal(a.container, "squircle");
      assert.ok(a.bg && /^#[0-9A-Fa-f]{6}$/.test(a.bg));
      assert.ok(hexChroma(a.color) >= 30);
    }
  });
});
