/**
 * Deterministic verification suite for the Phone Skin Gallery v2,
 * Dress-Up Studio pure-data customization schema, scoped try-on transactions,
 * mathematical WCAG 2.1 AA contrast invariants across all 5 skins x Light/Dark,
 * and UI/privacy/asset guardrails.
 */
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@radix-ui/react-portal") return { url: "virtual-radix-portal:", shortCircuit: true };
    return nextResolve(specifier, context);
  },
  load(url, context, nextLoad) {
    if (url === "virtual-radix-portal:") {
      return {
        format: "module",
        source: "export const Portal = ({ children }) => children; export const Root = Portal; export default { Portal, Root };",
        shortCircuit: true,
      };
    }
    if (/\.(?:css|png|jpg|jpeg|webp|svg|woff2?)$/i.test(url)) {
      return { format: "module", source: "export default '';", shortCircuit: true };
    }
    if (!url.endsWith(".tsx")) return nextLoad(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX },
    });
    return { format: "module", source: outputText, shortCircuit: true };
  },
});
import {
  BUILTIN_PHONE_SKINS,
  DEFAULT_PHONE_SKIN_ID,
  PHONE_CHARM_OPTIONS,
  PHONE_FRAME_FINISH_OPTIONS,
  PHONE_WALLPAPER_OPTIONS,
  buildPhoneSkinCssVars,
  cancelPhoneSkinTryOn,
  clearAssistantPhoneSkinOverride,
  commitPhoneSkinTryOn,
  phoneSkinStore,
  resolveEffectivePhoneCustomization,
  resolveEffectivePhoneSkin,
  sanitizePhoneSkinCustomization,
  setAssistantPhoneSkin,
  setGlobalDefaultPhoneSkin,
  setPhoneSkinTryOnHoldOriginal,
  setTryOnPhoneSkin,
  startPhoneSkinTryOn,
  updatePhoneSkinTryOnDraft,
} from "../src/lib/phoneSkinStore";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const DESKTOP_ROOT = resolve(THIS_DIR, "..");

type RGB = [number, number, number];

function parseHexRgb(hex: string): RGB {
  const clean = hex.trim().replace(/^#/, "");
  assert.match(clean, /^[0-9a-fA-F]{6}$/, `Expected 6-digit hex color, got: ${hex}`);
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function parseColorOrCompositeOver(color: string, bgHex: string): RGB {
  const trimmed = color.trim();
  if (trimmed.startsWith("#")) return parseHexRgb(trimmed);
  const rgbaMatch = trimmed.match(/^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/i);
  assert.ok(rgbaMatch, `Expected #rrggbb or rgba(...) color, got: ${color}`);
  const fg: RGB = [Number(rgbaMatch[1]), Number(rgbaMatch[2]), Number(rgbaMatch[3])];
  const alpha = Number(rgbaMatch[4]);
  const bg = parseHexRgb(bgHex);
  return [
    Math.round(fg[0] * alpha + bg[0] * (1 - alpha)),
    Math.round(fg[1] * alpha + bg[1] * (1 - alpha)),
    Math.round(fg[2] * alpha + bg[2] * (1 - alpha)),
  ];
}

function relativeLuminance([r, g, b]: RGB): number {
  const lin = [r, g, b].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * lin[0]! + 0.7152 * lin[1]! + 0.0722 * lin[2]!;
}

function contrastRatioRgb(a: RGB, b: RGB): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

function contrastHex(fgHex: string, bgHex: string): number {
  return contrastRatioRgb(parseHexRgb(fgHex), parseHexRgb(bgHex));
}

function extractGradientHexStops(cssGradient: string): string[] {
  const matches = cssGradient.match(/#[0-9a-fA-F]{6}/g) ?? [];
  return matches;
}

function resetPhoneSkinStore(): void {
  cancelPhoneSkinTryOn();
  setGlobalDefaultPhoneSkin(DEFAULT_PHONE_SKIN_ID);
  const st = phoneSkinStore.get();
  for (const id of Object.keys(st.perAssistantSkinId)) {
    clearAssistantPhoneSkinOverride(id);
  }
  for (const id of Object.keys(st.perAssistantCustomization)) {
    clearAssistantPhoneSkinOverride(id);
  }
}

describe("Phone Skin Gallery v2 — WCAG AA contrast & palette contract", () => {
  test("preserves exact 5 legacy IDs and polished flagship Chinese names", () => {
    const expected: ReadonlyArray<[string, string]> = [
      ["mist-porcelain", "云瓷晴空"],
      ["warm-terracotta", "晴空物语"],
      ["midnight-bamboo", "朱砂碳纤"],
      ["starlight-brass", "晨曦流金"],
      ["glacier-frost", "极光冰晶"],
    ];
    assert.equal(BUILTIN_PHONE_SKINS.length, expected.length);
    for (let i = 0; i < expected.length; i++) {
      const [id, name] = expected[i]!;
      const skin = BUILTIN_PHONE_SKINS[i]!;
      assert.equal(skin.id, id);
      assert.equal(skin.name, name);
      assert.equal(skin.schemaVersion, 1);
      assert.equal(skin.builtin, true);
    }
  });

  test("ALL 5 built-in skins x Light/Dark mathematically satisfy WCAG AA (>= 4.5 text/bubbles, >= 3.0 controls/badges)", () => {
    const failures: string[] = [];

    for (const skin of BUILTIN_PHONE_SKINS) {
      for (const mode of ["light", "dark"] as const) {
        const pal = skin[mode];
        const tag = `${skin.id}(${skin.name})[${mode}]`;

        const textPairs: Array<[string, string, string]> = [
          ["ink on screen", pal.ink, pal.screen],
          ["ink on surfaceSoft", pal.ink, pal.surfaceSoft],
          ["ink on bubbleExt", pal.ink, pal.bubbleExt],
          ["muted on screen", pal.muted, pal.screen],
          ["muted on surfaceSoft", pal.muted, pal.surfaceSoft],
          ["#ffffff on badgeRed", "#ffffff", pal.badgeRed],
          ["#ffffff on islandBg", "#ffffff", pal.islandBg],
        ];

        for (const [label, fg, bg] of textPairs) {
          const cr = contrastHex(fg, bg);
          if (cr < 4.5) failures.push(`${tag} ${label}: ${cr.toFixed(2)}:1 < 4.5:1 (${fg} on ${bg})`);
        }

        const asstStops = extractGradientHexStops(pal.bubbleAsst);
        assert.ok(asstStops.length >= 2, `${tag} bubbleAsst must have >= 2 hex gradient stops`);
        for (const stop of asstStops) {
          const cr = contrastHex(pal.bubbleAsstInk, stop);
          if (cr < 4.5) failures.push(`${tag} bubbleAsstInk on ${stop}: ${cr.toFixed(2)}:1 < 4.5:1`);
        }

        const ownerStops = extractGradientHexStops(pal.bubbleOwner);
        assert.ok(ownerStops.length >= 2, `${tag} bubbleOwner must have >= 2 hex gradient stops`);
        for (const stop of ownerStops) {
          const cr = contrastHex(pal.bubbleOwnerInk, stop);
          if (cr < 4.5) failures.push(`${tag} bubbleOwnerInk on ${stop}: ${cr.toFixed(2)}:1 < 4.5:1`);
        }

        const controlChecks: Array<[string, string, RGB]> = [
          ["online on screen", pal.online, parseHexRgb(pal.screen)],
          ["online on onlineSoft", pal.online, parseColorOrCompositeOver(pal.onlineSoft, pal.screen)],
          ["unread on screen", pal.unread, parseHexRgb(pal.screen)],
          ["unread on unreadSoft", pal.unread, parseColorOrCompositeOver(pal.unreadSoft, pal.screen)],
          ["approval on screen", pal.approval, parseHexRgb(pal.screen)],
          ["approval on approvalSoft", pal.approval, parseColorOrCompositeOver(pal.approvalSoft, pal.screen)],
        ];

        for (const [label, fgHex, bgRgb] of controlChecks) {
          const cr = contrastRatioRgb(parseHexRgb(fgHex), bgRgb);
          if (cr < 3.0) failures.push(`${tag} ${label}: ${cr.toFixed(2)}:1 < 3.0:1`);
        }
      }
    }

    assert.deepEqual(failures, [], `WCAG AA contrast violations:\n${failures.join("\n")}`);
  });
});

describe("Phone Skin Gallery v2 — Pure-data customization & scoped try-on transactions", () => {
  test("customization whitelist rejects arbitrary CSS, scripts, and remote URLs", () => {
    assert.equal(PHONE_WALLPAPER_OPTIONS.length, 5);
    assert.equal(PHONE_CHARM_OPTIONS.length, 6);
    assert.equal(PHONE_FRAME_FINISH_OPTIONS.length, 5);

    const malicious = sanitizePhoneSkinCustomization({
      wallpaper: "url(https://evil.example/bg.png)",
      charm: "<script>alert(1)</script>",
      frameFinish: "expression(alert(1))",
      accentRing: "red; background: url(javascript:alert(1))",
      extraInjected: "100%",
    });
    assert.deepEqual(malicious, {});

    const clean = sanitizePhoneSkinCustomization({
      wallpaper: "glacier-prism",
      charm: "star-tag",
      frameFinish: "brushed-brass",
      accentRing: "#1D4ED8",
    });
    assert.deepEqual(clean, {
      wallpaper: "glacier-prism",
      charm: "star-tag",
      frameFinish: "brushed-brass",
      accentRing: "#1d4ed8",
    });

    // Built-in skins and generated CSS vars must contain zero remote URLs or javascript: tokens.
    const serializedSkins = JSON.stringify(BUILTIN_PHONE_SKINS);
    assert.doesNotMatch(serializedSkins, /https?:\/\/|javascript:|expression\(/i);

    const vars = buildPhoneSkinCssVars(BUILTIN_PHONE_SKINS[0]!, false, clean) as Record<string, string>;
    assert.equal(vars["--ap-bubble-owner-ink"], "#ffffff");
    assert.equal(vars["--ap-accent-ring"], "#1d4ed8");
    assert.equal(vars["--ap-bezel"], "#c7ac77");
  });

  test("per-assistant scoped try-on isolates sibling assistants, supports hold-original, and commits/cancels cleanly", () => {
    resetPhoneSkinStore();
    try {
      setGlobalDefaultPhoneSkin("mist-porcelain");
      setAssistantPhoneSkin("bot_alpha", "warm-terracotta", { charm: "bell-knot" });
      setAssistantPhoneSkin("bot_beta", "glacier-frost", { wallpaper: "kite-grid" });

      // Start scoped try-on ONLY on bot_alpha.
      startPhoneSkinTryOn("bot_alpha", "midnight-bamboo", {
        wallpaper: "carbon-diagonal",
        charm: "bolt-badge",
        frameFinish: "matte-carbon",
      });

      // bot_alpha sees the draft; bot_beta and main MUST NOT be affected (zero cross-assistant leakage).
      assert.equal(resolveEffectivePhoneSkin("bot_alpha").id, "midnight-bamboo");
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").charm, "bolt-badge");
      assert.equal(resolveEffectivePhoneSkin("bot_beta").id, "glacier-frost");
      assert.equal(resolveEffectivePhoneCustomization("bot_beta").wallpaper, "kite-grid");
      assert.equal(resolveEffectivePhoneSkin("main").id, "mist-porcelain");

      // Hold-to-compare temporarily restores saved skin & customization for bot_alpha.
      setPhoneSkinTryOnHoldOriginal(true);
      assert.equal(resolveEffectivePhoneSkin("bot_alpha").id, "warm-terracotta");
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").charm, "bell-knot");

      // Releasing hold immediately restores the draft.
      setPhoneSkinTryOnHoldOriginal(false);
      assert.equal(resolveEffectivePhoneSkin("bot_alpha").id, "midnight-bamboo");
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").charm, "bolt-badge");

      // Updating a single part preserves sibling draft parts.
      updatePhoneSkinTryOnDraft({ customization: { charm: "prism-drop" } });
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").wallpaper, "carbon-diagonal");
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").charm, "prism-drop");

      // Cancel reverts cleanly without altering saved state.
      cancelPhoneSkinTryOn();
      assert.equal(resolveEffectivePhoneSkin("bot_alpha").id, "warm-terracotta");
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").charm, "bell-knot");

      // Commit to assistant saves ONLY for bot_alpha.
      startPhoneSkinTryOn("bot_alpha", "starlight-brass", { charm: "star-tag", wallpaper: "ivory-filigree" });
      commitPhoneSkinTryOn("assistant");
      assert.equal(resolveEffectivePhoneSkin("bot_alpha").id, "starlight-brass");
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").charm, "star-tag");
      assert.equal(resolveEffectivePhoneSkin("main").id, "mist-porcelain");

      // Commit to global updates default for followers without clobbering bot_alpha's explicit override.
      startPhoneSkinTryOn("main", "glacier-frost", { charm: "wing-pin" });
      commitPhoneSkinTryOn("global");
      assert.equal(resolveEffectivePhoneSkin("main").id, "glacier-frost");
      assert.equal(resolveEffectivePhoneCustomization("main").charm, "wing-pin");
      assert.equal(resolveEffectivePhoneSkin("bot_alpha").id, "starlight-brass");

      // Commit follow clears bot_alpha's override so it inherits global default + global customization.
      startPhoneSkinTryOn("bot_alpha", "starlight-brass");
      commitPhoneSkinTryOn("follow");
      assert.equal(resolveEffectivePhoneSkin("bot_alpha").id, "glacier-frost");
      assert.equal(resolveEffectivePhoneCustomization("bot_alpha").charm, "wing-pin");

      // Legacy global setTryOnPhoneSkin remains backward compatible when targetAssistantId is null.
      setTryOnPhoneSkin("midnight-bamboo");
      assert.equal(resolveEffectivePhoneSkin("main").id, "midnight-bamboo");
      assert.equal(resolveEffectivePhoneSkin("bot_beta").id, "midnight-bamboo");
      setTryOnPhoneSkin(null);
      assert.equal(resolveEffectivePhoneSkin("main").id, "glacier-frost");
    } finally {
      resetPhoneSkinStore();
    }
  });
});

describe("Phone Skin Gallery v2 — Real SSR render, privacy, zero-native-control, and asset guardrails", () => {
  test("PhoneSkinScene and PhoneDressUpStudio render all skins in both themes with zero native controls or emoji and valid local artwork", async () => {
    const [{ PhoneSkinScene }, { PhoneDressUpStudio }, { ToastProvider }] = await Promise.all([
      import("../src/components/PhoneSkinScene"),
      import("../src/components/PhoneDressUpStudio"),
      import("../src/components/PocketUI"),
    ]);

    const skin = BUILTIN_PHONE_SKINS[0]!;
    const sceneLightHtml = renderToStaticMarkup(
      createElement(PhoneSkinScene, { skin, dark: false, assistantName: "小羊", size: "card" }),
    );
    const sceneDarkHtml = renderToStaticMarkup(
      createElement(PhoneSkinScene, { skin, dark: true, assistantName: "小羊", size: "stage", interactive: true }),
    );
    const studioCompactHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(PhoneDressUpStudio, { assistantId: "main", assistantName: "小羊", isDark: true, compact: true }),
      ),
    );
    const studioModalHtml = renderToStaticMarkup(
      createElement(
        ToastProvider,
        null,
        createElement(PhoneDressUpStudio, { assistantId: "main", assistantName: "小羊", isDark: false, compact: false }),
      ),
    );
    const previews = BUILTIN_PHONE_SKINS.flatMap(skin => [false, true].map(isDark => {
      startPhoneSkinTryOn("main", skin.id);
      try {
        const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(PhoneDressUpStudio, {
          assistantId: "main", assistantName: "小羊", isDark, compact: true,
        })));
        assert.ok(html.includes(`data-skin="${skin.id}"`), "The in-phone preview must reflect the selected skin");
        assert.ok(html.includes(`当前选中：${skin.name}（${skin.code}）`), "The active specimen must match that preview");
        return [skin.id + (isDark ? "-dark" : "-light"), html] as const;
      } finally { cancelPhoneSkinTryOn(); }
    }));

    for (const [label, html] of [
      ["PhoneSkinScene(light)", sceneLightHtml],
      ["PhoneSkinScene(dark)", sceneDarkHtml],
      ["PhoneDressUpStudio(compact)", studioCompactHtml],
      ["PhoneDressUpStudio(modal)", studioModalHtml],
      ...previews,
    ] as const) {
      assert.doesNotMatch(html, /<(?:select|option)\b/i, `${label} must not render native <select>/<option>`);
      assert.doesNotMatch(html, /<input\b[^>]*\btype\s*=\s*["'](?:checkbox|radio|range|color|date)["']/i, `${label} must not render raw native inputs`);
      assert.doesNotMatch(html, /\p{Extended_Pictographic}/u, `${label} must render zero emoji`);
    }

    // Verify rendered artwork references real local companion assets without doubled assets/ prefix.
    const imgSrcs = [...sceneLightHtml.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1]!);
    assert.ok(imgSrcs.length >= 1, "PhoneSkinScene must render local companion portrait <img>");
    for (const src of imgSrcs) {
      assert.ok(!src.includes("assets/assets/"), `Doubled assets/ prefix in rendered img src: ${src}`);
      const relAsset = src.replace(/^\.?\/?assets\//, "");
      const diskPath = resolve(DESKTOP_ROOT, "public/assets", relAsset);
      assert.ok(existsSync(diskPath), `Rendered companion asset missing on disk: ${diskPath}`);
    }
    assert.ok(existsSync(resolve(DESKTOP_ROOT, "public/assets/companions/color-xiaoyang/yay.webp")));

    // All skins are selectable directly in the phone, without a second studio.
    for (const s of BUILTIN_PHONE_SKINS) {
      assert.ok(studioCompactHtml.includes(`data-testid="dressup-skin-${s.id}"`), `Compact studio missing direct skin chip for ${s.id}`);
    }
    for (const token of ["按住看原样", "模拟来信", "仅此助理", "设为默认"]) {
      assert.ok(studioCompactHtml.includes(token), `Compact Dress-Up Studio missing control: ${token}`);
    }
    assert.ok(sceneDarkHtml.includes("模拟来信"), "Interactive stage scene must expose incoming-ping demo trigger");

    // Verify compact studio uses borderless dynamic stage + physical specimen carousel (zero nested mini-phone).
    assert.ok(studioCompactHtml.includes('data-testid="dressup-dynamic-stage"'), "Compact studio must render dynamic material stage");
    assert.ok(studioCompactHtml.includes('data-testid="dressup-specimen-prev"'), "Compact studio must render prev shoulder slice");
    assert.ok(studioCompactHtml.includes('data-testid="dressup-specimen-active"'), "Compact studio must render active specimen card");
    assert.ok(studioCompactHtml.includes('data-testid="dressup-specimen-next"'), "Compact studio must render next shoulder slice");
    assert.equal(studioCompactHtml.includes("psg-compact-mini-wrap"), false, "Compact studio must not embed shrunken mini-phone");
    assert.equal(studioCompactHtml.includes("psg-phone is-card"), false, "Compact studio must not double-bezel nested phone chassis");
  });

  test("the marketplace retains desktop themes and never mounts a second phone skin surface", async () => {
    const { PluginsPane } = await import("../src/views/settings/PluginsPane");
    const { ToastProvider } = await import("../src/components/PocketUI");
    for (const initialTab of ["all", "themes", "installed"] as const) {
      const html = renderToStaticMarkup(createElement(ToastProvider, null, createElement(PluginsPane, { initialTab })));
      assert.ok(html.includes('data-testid="mkt-section-themes"'), initialTab + " must retain desktop themes");
      assert.doesNotMatch(html, /mkt-section-phone-skins|phone-skin-gallery|phone-skin-card-|phone-dressup-studio|dressup-apply-|手机皮肤|手机装扮/);
    }
  });

  test("Dynamic Material Stage and Specimen Deck render all 4 framing modes and all swatch sets cleanly with high-contrast flagship AT-01 palette", async () => {
    const { PhoneDynamicMaterialStage, PhoneSpecimenDeck } = await import("../src/components/PhoneSkinStageView");
    const skin = BUILTIN_PHONE_SKINS[0]!;
    const custom = skin.defaultCustomization;

    // Default flagship AT-01 must use Mist Titanium / Deep Petrol Obsidian (not flat #ffffff) + Signal Acid-Lime bubble >= 11:1.
    assert.notEqual(skin.light.screen.toLowerCase(), "#ffffff");
    assert.equal(skin.dark.screen.toLowerCase(), "#172d31");
    assert.ok(contrastHex(skin.light.bubbleAsstInk, "#d7fa4b") >= 12.0, "Acid-lime bubble contrast must exceed 12:1");

    const modeChecks: ReadonlyArray<[("preset" | "wallpaper" | "finish" | "charm"), string, string]> = [
      ["preset", 'data-testid="dressup-stage-incoming-bubble"', "LOOK // AT-01"],
      ["wallpaper", 'data-testid="dressup-stage-wallpaper-canvas"', "WP // 01"],
      ["finish", 'data-testid="dressup-stage-finish-macro"', "FN // 01"],
      ["charm", 'data-testid="dressup-stage-charm-macro"', "CH // 00"],
    ];

    for (const [mode, expectedTestId, expectedCode] of modeChecks) {
      const html = renderToStaticMarkup(
        createElement(PhoneDynamicMaterialStage, {
          activeTab: mode,
          skin,
          customization: custom,
          dark: mode === "finish" || mode === "charm",
          assistantName: "小羊",
          isHoldingOriginal: false,
          simulateSignal: 0,
          onToggleDark: () => {},
          onBeginHoldOriginal: () => {},
          onEndHoldOriginal: () => {},
          onSimulatePing: () => {},
        }),
      );
      assert.ok(html.includes(`data-stage-mode="${mode}"`), `Dynamic stage missing mode attribute for ${mode}`);
      assert.ok(html.includes(expectedTestId), `Dynamic stage missing view marker for ${mode}`);
      assert.ok(html.includes(expectedCode), `Dynamic stage missing telemetry code ${expectedCode} for ${mode}`);
      assert.doesNotMatch(html, /<(?:select|option)\b/i);
      assert.doesNotMatch(html, /\p{Extended_Pictographic}/u);
    }

    const deckChecks: ReadonlyArray<[("preset" | "wallpaper" | "finish" | "charm"), readonly { id: string }[], string]> = [
      ["preset", BUILTIN_PHONE_SKINS, "dressup-skin-"],
      ["wallpaper", PHONE_WALLPAPER_OPTIONS, "dressup-wallpaper-"],
      ["finish", PHONE_FRAME_FINISH_OPTIONS, "dressup-finish-"],
      ["charm", PHONE_CHARM_OPTIONS, "dressup-charm-"],
    ];

    for (const [tab, list, prefix] of deckChecks) {
      const deckHtml = renderToStaticMarkup(
        createElement(PhoneSpecimenDeck, {
          activeTab: tab,
          effectiveSkin: skin,
          effectiveCustom: custom,
          previewDark: false,
          compact: true,
          onSelectSkin: () => {},
          onSelectWallpaper: () => {},
          onSelectFinish: () => {},
          onSelectCharm: () => {},
        }),
      );
      for (const opt of list) {
        assert.ok(deckHtml.includes(`data-testid="${prefix}${opt.id}"`), `Specimen deck (${tab}) missing swatch ${prefix}${opt.id}`);
      }
      assert.doesNotMatch(deckHtml, /<(?:select|option)\b/i);
      assert.doesNotMatch(deckHtml, /\p{Extended_Pictographic}/u);
    }
  });
});
