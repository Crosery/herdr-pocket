import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  AGENT_ICON_GLYPHS,
  AGENT_ICON_METADATA,
  ALL_AGENT_ICON_IDS,
  ALL_SUPPORTED_HARNESS_IDS,
  BUILTIN_AGENT_ICON_THEMES,
  BUILTIN_AGENT_ICON_THEME_IDS,
  DEFAULT_AGENT_ICON_THEME_ID,
  HARNESS_REGISTRY,
  getBuiltinAgentIconThemePack,
  isValidSyncedAgentIconThemeId,
  mergeAgentIconThemePack,
  normalizeAgentIconThemeId,
  normalizeSyncedAgentIconThemeId,
  resolveAgentIconId,
  resolveAgentIconSpec,
  resolveBuiltinAgentIconSpec,
  validateAgentIconThemePack,
  type AgentIconThemePackV1,
} from "../src/index.ts";

function hexLuminance(hex: string): number {
  assert.match(hex, /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/, `expected hex color, got ${hex}`);
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function makeValidCustomPack(overrides: Partial<AgentIconThemePackV1> = {}): AgentIconThemePackV1 {
  return {
    schemaVersion: 1,
    kind: "agent-icon-theme",
    id: "custom-neon-agents",
    name: "Custom Neon",
    nameZh: "自定义霓虹",
    version: "1.0.0",
    author: { name: "Herdr User", url: "https://example.com" },
    license: "MIT",
    description: "Custom theme pack overriding select coding agent icons with safe vector shapes.",
    descriptionZh: "覆盖部分智能体图标的自定义安全矢量主题包。",
    tags: ["custom", "neon"],
    renderMode: "official-color",
    container: "none",
    extends: "default",
    previewHarnesses: ["claude", "codex", "gemini", "opencode", "cursor", "shell"],
    overrides: {
      claude: {
        lightColor: "#FF5500",
        darkColor: "#FF8844",
        glyph: "CL",
        shapes: [
          { tag: "circle", cx: 12, cy: 12, r: 8, fill: "#FF5500" },
          { tag: "path", d: "M8 12h8", stroke: "#FFFFFF", strokeWidth: 2, strokeLinecap: "round" },
        ],
      },
    },
    ...overrides,
  };
}

describe("Agent Icon Themes: completeness, default official theme, contrast & XSS security", () => {
  test("DEFAULT_AGENT_ICON_THEME_ID is 'default' and normalizes invalid values safely", () => {
    assert.equal(DEFAULT_AGENT_ICON_THEME_ID, "default");
    assert.deepEqual(BUILTIN_AGENT_ICON_THEME_IDS, [
      "default",
      "uniflo-mono",
      "pocket-cute",
      "soft-badge",
      "terminal-mono",
    ]);
    assert.equal(BUILTIN_AGENT_ICON_THEMES.length, 5);
    assert.equal(normalizeAgentIconThemeId(undefined), "default");
    assert.equal(normalizeAgentIconThemeId(null), "default");
    assert.equal(normalizeAgentIconThemeId(""), "default");
    assert.equal(normalizeAgentIconThemeId("../evil"), "default");
    assert.equal(normalizeAgentIconThemeId("HAS SPACE"), "default");
    assert.equal(normalizeAgentIconThemeId(42), "default");
    assert.equal(normalizeAgentIconThemeId("uniflo-mono"), "uniflo-mono");
    assert.equal(normalizeSyncedAgentIconThemeId("  Soft-Badge  "), "soft-badge");
    assert.equal(normalizeSyncedAgentIconThemeId("x"), undefined);
    assert.equal(isValidSyncedAgentIconThemeId("custom-pack-1"), true);
    assert.equal(isValidSyncedAgentIconThemeId("bad/pack"), false);
  });

  test("all 5 built-in theme packs pass strict validateAgentIconThemePack validation", () => {
    for (const pack of BUILTIN_AGENT_ICON_THEMES) {
      const res = validateAgentIconThemePack(pack);
      assert.equal(res.ok, true, `built-in theme ${pack.id} failed validation: ${res.ok ? "" : res.errors.join("; ")}`);
    }
  });

  test("exact 41 harness items (39 HARNESS_REGISTRY + shell + unknown) have complete glyphs, metadata & non-empty icons in all 5 built-in themes (light + dark)", () => {
    assert.equal(ALL_SUPPORTED_HARNESS_IDS.length, 39);
    assert.equal(ALL_AGENT_ICON_IDS.length, 41);

    for (const id of ALL_AGENT_ICON_IDS) {
      const glyphs = AGENT_ICON_GLYPHS[id];
      assert.ok(Array.isArray(glyphs) && glyphs.length > 0, `missing AGENT_ICON_GLYPHS for ${id}`);
      for (const p of glyphs) {
        assert.ok(typeof p.d === "string" && p.d.trim().length > 0, `empty glyph path for ${id}`);
      }
      const meta = AGENT_ICON_METADATA[id];
      assert.ok(meta, `missing AGENT_ICON_METADATA for ${id}`);
      assert.ok(meta.label.trim().length > 0);
      assert.ok(meta.sticker.startsWith("vendors/") && meta.sticker.endsWith(".webp"), `bad sticker path for ${id}: ${meta.sticker}`);
      assert.ok(meta.monogram.length >= 1 && meta.monogram.length <= 3, `bad monogram for ${id}: ${meta.monogram}`);

      for (const themeId of BUILTIN_AGENT_ICON_THEME_IDS) {
        for (const mode of ["light", "dark"] as const) {
          const spec = resolveBuiltinAgentIconSpec(themeId, {
            harness: id,
            isShell: id === "shell",
            mode,
          });
          assert.equal(spec.themeId, themeId);
          assert.equal(spec.harnessId, id);
          assert.ok(spec.glyphPaths.length > 0, `${themeId}/${mode}/${id}: empty glyphPaths`);
          assert.ok(spec.monogram.length >= 1, `${themeId}/${mode}/${id}: empty monogram`);
          assert.ok(spec.color.length > 0, `${themeId}/${mode}/${id}: empty color`);

          if (themeId === "default") {
            assert.equal(spec.renderMode, "official-color");
            assert.equal(spec.sticker, undefined, `default theme must NEVER return .webp sticker for ${id}`);
            assert.match(spec.color, /^#[0-9a-fA-F]{6}$/, `default theme color for ${id} (${mode}) must be hex`);
          } else if (themeId === "uniflo-mono") {
            assert.equal(spec.renderMode, "monochrome");
            assert.equal(spec.color, "currentColor");
            assert.equal(spec.sticker, undefined);
            assert.equal(spec.officialColorSpec, undefined);
          } else if (themeId === "pocket-cute") {
            assert.equal(spec.renderMode, "sticker");
            assert.ok(spec.sticker?.endsWith(".webp"), `pocket-cute must return .webp sticker for ${id}`);
            assert.ok(spec.bg && /^#[0-9a-fA-F]{6}$/.test(spec.bg));
          } else if (themeId === "soft-badge") {
            assert.equal(spec.renderMode, "tinted-badge");
            assert.equal(spec.container, "squircle");
            assert.equal(spec.sticker, undefined);
            assert.ok(spec.bg && /^#[0-9a-fA-F]{6}$/.test(spec.bg));
            assert.match(spec.color, /^#[0-9a-fA-F]{6}$/);
          } else if (themeId === "terminal-mono") {
            assert.equal(spec.renderMode, "monogram");
            assert.equal(spec.container, "squircle");
            assert.equal(spec.sticker, undefined);
            assert.ok(spec.monogram.length >= 1 && spec.monogram.length <= 3);
          }
        }
      }
    }
  });

  test("dark-ink official marks adapt to high-contrast light colors in dark mode", () => {
    const monochromeOfficialIds = [
      "cursor",
      "opencode",
      "grok",
      "copilot",
      "mimocode",
      "commandcode",
      "zcode",
      "prime",
      "goose",
      "shell",
    ] as const;

    for (const id of monochromeOfficialIds) {
      const lightSpec = resolveBuiltinAgentIconSpec("default", { harness: id, isShell: id === "shell", mode: "light" });
      const darkSpec = resolveBuiltinAgentIconSpec("default", { harness: id, isShell: id === "shell", mode: "dark" });
      assert.ok(
        hexLuminance(lightSpec.color) < 0.35,
        `expected dark ink in light mode for ${id}, got ${lightSpec.color}`,
      );
      assert.ok(
        hexLuminance(darkSpec.color) > 0.78,
        `expected light ink in dark mode for ${id}, got ${darkSpec.color}`,
      );
    }
  });

  test("all HARNESS_REGISTRY aliases, primary binaries & labels resolve to canonical AgentIconIds", () => {
    for (const entry of HARNESS_REGISTRY) {
      for (const variant of [entry.id, entry.id.toUpperCase(), entry.primaryBin, entry.label, ...entry.aliases]) {
        assert.equal(resolveAgentIconId(variant, false), entry.id, `alias resolution failed for ${variant}`);
      }
    }
    assert.equal(resolveAgentIconId("bash", true), "shell");
    assert.equal(resolveAgentIconId("claude", true), "shell");
    assert.equal(resolveAgentIconId("zsh", false), "shell");
    assert.equal(resolveAgentIconId("some-brand-new-harness", false), "unknown");
    assert.equal(resolveAgentIconId("", false), "unknown");
    assert.equal(resolveAgentIconId(null, false), "unknown");
  });

  test("custom AgentIconThemePackV1 inheritance & override resolution works and handles extends cycles safely", () => {
    const custom = makeValidCustomPack();
    assert.equal(validateAgentIconThemePack(custom).ok, true);

    const merged = mergeAgentIconThemePack(custom, getBuiltinAgentIconThemePack);
    const claudeLight = resolveAgentIconSpec(merged, { harness: "claude", mode: "light" });
    assert.equal(claudeLight.color, "#FF5500");
    assert.equal(claudeLight.monogram, "CL");
    assert.equal(claudeLight.customShapes?.length, 2);
    assert.equal(claudeLight.officialColorSpec, undefined, "custom shapes override must take precedence over built-in official spec");

    const codexLight = resolveAgentIconSpec(merged, { harness: "codex", mode: "light" });
    assert.ok(codexLight.officialColorSpec, "non-overridden harness inherits built-in official spec");

    // Cycle-safe merge: A extends B, B extends A
    const packA = makeValidCustomPack({ id: "cycle-a", extends: "cycle-b" });
    const packB = makeValidCustomPack({ id: "cycle-b", extends: "cycle-a", overrides: { gemini: { glyph: "GM" } } });
    const byId = new Map<string, AgentIconThemePackV1>([
      [packA.id, packA],
      [packB.id, packB],
    ]);
    const cyclicMerged = mergeAgentIconThemePack(packA, (id) => byId.get(id) ?? null);
    assert.equal(cyclicMerged.id, "cycle-a");
    assert.equal(resolveAgentIconSpec(cyclicMerged, { harness: "gemini", mode: "light" }).monogram, "GM");
  });

  test("strict XSS & prototype-pollution adversarial payloads are rejected by validateAgentIconThemePack", () => {
    const maliciousPayloads: Array<{ label: string; payload: unknown }> = [
      {
        label: "script tag in shape.tag",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "script", d: "alert(1)" } as never],
            },
          },
        }),
      },
      {
        label: "foreignObject in shape.tag",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "foreignObject", x: 0, y: 0, width: 24, height: 24 } as never],
            },
          },
        }),
      },
      {
        label: "image tag with external href",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "image", href: "https://evil.example/xss.svg" } as never],
            },
          },
        }),
      },
      {
        label: "onload event handler on valid path shape",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "path", d: "M0 0h24v24H0z", onload: "alert(1)" } as never],
            },
          },
        }),
      },
      {
        label: "external href attribute on valid path shape",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "path", d: "M0 0h24v24H0z", href: "https://evil.example/a" } as never],
            },
          },
        }),
      },
      {
        label: "javascript: URL in author.url",
        payload: makeValidCustomPack({
          author: { name: "Attacker", url: "javascript:alert(1)" },
        }),
      },
      {
        label: "javascript: payload inside SVG path d",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "path", d: "M0 0 javascript:alert(1)" }],
            },
          },
        }),
      },
      {
        label: "url(...) in fill color",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "rect", x: 2, y: 2, width: 20, height: 20, fill: "url(https://evil.example/#x)" }],
            },
          },
        }),
      },
      {
        label: "raw <script> in nameZh",
        payload: makeValidCustomPack({
          nameZh: "<script>alert(1)</script>",
        }),
      },
      {
        label: "raw <svg onload=...> in description",
        payload: makeValidCustomPack({
          description: "<svg onload=alert(1)>evil pack</svg>",
        }),
      },
      {
        label: "top-level __proto__ pollution via JSON.parse",
        payload: JSON.parse(
          JSON.stringify(makeValidCustomPack()).replace(/\}$/, ',"__proto__":{"polluted":true}}'),
        ),
      },
      {
        label: "overrides.__proto__ pollution via JSON.parse",
        payload: JSON.parse(
          JSON.stringify(makeValidCustomPack({ overrides: {} })).replace(
            '"overrides":{}',
            '"overrides":{"__proto__":{"lightColor":"#FFFFFF"}}',
          ),
        ),
      },
      {
        label: "out-of-bounds shape coordinates",
        payload: makeValidCustomPack({
          overrides: {
            claude: {
              shapes: [{ tag: "circle", cx: 12, cy: 12, r: 9999 }],
            },
          },
        }),
      },
      {
        label: "self-referencing extends",
        payload: makeValidCustomPack({ id: "self-loop", extends: "self-loop" }),
      },
      {
        label: "non-AGPL-compatible license",
        payload: makeValidCustomPack({ license: "Proprietary" }),
      },
    ];

    for (const { label, payload } of maliciousPayloads) {
      const res = validateAgentIconThemePack(payload);
      assert.equal(res.ok, false, `expected validation to REJECT malicious payload: ${label}`);
      assert.ok(res.errors.length > 0);
    }
  });
});
