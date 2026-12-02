/**
 * Failing-first L3 bug reproduction ledger for Bug Report D:
 * Mobile Complete Theme Overhaul — True Pure-White `minimal-white` 1:1 Parity with PC
 * & Zero Legacy Sakura Pink / Plum Purple Leaks Across All 12 Mobile Themes & Terminal
 * (`B-MTH-01`..`B-MTH-06`).
 *
 * Companion ledger documentation:
 *   `tests/bugs/mobile-theme-complete-parity-bugs.md`
 * Paired package-local suite:
 *   `apps/mobile/test/mobile-theme-parity.test.ts`
 *
 * Run standalone from repository root:
 *   node --test tests/bugs/mobile-theme-complete-parity-bugs.test.ts
 */
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { AgentStatus } from "../../packages/protocol/src/index.ts";
import { BUILTIN_THEME_JSON } from "../../apps/desktop/src/lib/themePresets.ts";
import { MOBILE_BUILTIN_THEME_JSON } from "../../apps/mobile/src/lib/themePresets.ts";
import { ANSI16, TERM_BG, TERM_FG, contrast, runColors } from "../../apps/mobile/src/lib/ansi.ts";
import { stableHash } from "../../apps/mobile/src/lib/format.ts";

const REPO_ROOT = path.resolve(fileURLToPath(new URL("../..", import.meta.url)));
const PROTO_URL = pathToFileURL(path.resolve(REPO_ROOT, "packages/protocol/src/index.ts")).href;

// ---------------------------------------------------------------------------
// Minimal Hermetic RN Shims (mirrors apps/mobile/test/safety-extensions-store-tokens.test.ts)
// ---------------------------------------------------------------------------

const HOOK_KEY = "__hpMobileThemeParityBugHooksInstalled";
const g = globalThis as Record<string, unknown>;
if (!g[HOOK_KEY]) {
  g[HOOK_KEY] = true;
  const virtualModules = new Map<string, string>([
    ["react-native-reanimated", `export const Easing = { bezier: () => (t) => t };`],
    [
      "@react-native-async-storage/async-storage",
      `export default { async getItem() { return null; }, async setItem() {}, async removeItem() {} };`,
    ],
    ["expo-router", `export const router = { push() {}, replace() {}, back() {}, canGoBack() { return false; } };`],
  ]);

  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (virtualModules.has(specifier)) {
        return { url: `virtual-mth:${specifier}`, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(PROTO_URL, context);
      }
      if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-z0-9]+$/i.test(specifier) &&
        context.parentURL
      ) {
        const base = new URL(specifier, context.parentURL);
        for (const ext of [".ts", ".tsx"]) {
          const candidate = new URL(base.href + ext);
          if (existsSync(fileURLToPath(candidate))) {
            return nextResolve(candidate.href, context);
          }
        }
      }
      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      if (url.startsWith("virtual-mth:")) {
        const key = url.slice("virtual-mth:".length);
        return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

const tokensMod = await import("../../apps/mobile/src/theme/tokens.ts");
const { TermScreen } = await import("../../apps/mobile/src/lib/termscreen.ts");

// ---------------------------------------------------------------------------
// Pinned Contract Types & Helpers
// ---------------------------------------------------------------------------

interface ColorPair {
  fg: string;
  bg: string;
}

interface ThemePackShape {
  schemaVersion: 1;
  id: string;
  name: string;
  nameZh: string;
  version: string;
  author: { name: string; url?: string };
  license: string;
  description: string;
  descriptionZh: string;
  tags: string[];
  defaultMode: "light" | "dark";
  modes: ("light" | "dark")[];
  preview: Partial<Record<"light" | "dark", Record<string, string>>>;
  variants: Partial<Record<"light" | "dark", { tokens: Record<string, string>; terminal: Record<string, string> }>>;
}

interface ExpandedPalette {
  dark: boolean;
  pageTop: string;
  pageBottom: string;
  page: string;
  surface: string;
  surface2: string;
  surface3: string;
  ink: string;
  muted: string;
  faint: string;
  divider: string;
  lineSoft: string;
  primary: string;
  primaryPressed: string;
  onPrimary: string;
  accentText: string;
  accentContainer: string;
  accentBorder: string;
  accentPressed: string;
  lavender: string;
  lavenderContainer: string;
  onLavender: string;
  mint: string;
  mintContainer: string;
  idle: string;
  idleContainer: string;
  bubble: string;
  glass: string;
  shadow: string;
  error: string;
  errorContainer: string;
  errorPressed: string;
  errorBorder: string;
  sky: string;
  skyContainer: string;
  warn: string;
  warnContainer: string;
  dusk: string;
  duskContainer: string;
  segmentedTrack: string;
  sheetHandle: string;
  scrim: string;
  termBg: string;
  termFg: string;
  termChrome: string;
  termChromeBorder: string;
  termChromeInk: string;
  termChromeMuted: string;
  status: Record<AgentStatus, ColorPair>;
  spaceSwatches: readonly ColorPair[];
}

type MakePaletteFn = (dark: boolean, pack?: ThemePackShape | null) => ExpandedPalette;
type StatusColorsFn = (status: AgentStatus, theme: boolean | ExpandedPalette) => ColorPair;
type SpaceColorsFn = (name: string, theme: boolean | ExpandedPalette, hash: (s: string) => number) => ColorPair;
type RunColorsFn = (
  r: Parameters<typeof runColors>[0],
  theme?: { bg?: string; fg?: string },
) => { fg: string; bg?: string };
type TermScreenViewFn = (theme?: { bg?: string; fg?: string }) => {
  rows: { id: number; row: { runs: { text: string; fg: string; bg?: string }[] } }[];
};

const makePalette = tokensMod.makePalette as unknown as MakePaletteFn;
const statusColors = tokensMod.statusColors as unknown as StatusColorsFn;
const spaceColors = tokensMod.spaceColors as unknown as SpaceColorsFn;
const runColorsThemed = runColors as unknown as RunColorsFn;

const ALL_STATUSES: readonly AgentStatus[] = ["blocked", "working", "done", "idle", "unknown"];

const HEX6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const CSS_COLOR_RE =
  /^(?:#[0-9a-fA-F]{6}(?:[0-9a-fA-F]{2})?|rgba?\(\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\s*,\s*(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+))?\s*\))$/;

const EXPANDED_STRING_FIELDS: readonly (keyof ExpandedPalette)[] = [
  "mint",
  "mintContainer",
  "idle",
  "idleContainer",
  "lineSoft",
  "accentBorder",
  "accentPressed",
  "errorPressed",
  "errorBorder",
  "segmentedTrack",
  "sheetHandle",
  "scrim",
  "termBg",
  "termFg",
  "termChrome",
  "termChromeBorder",
  "termChromeInk",
  "termChromeMuted",
];

const LEGACY_PINK_PLUM_PALETTE_HEXES = new Set([
  "#ff7ea8",
  "#ffe3ec",
  "#ffd3e2",
  "#fbe7ef",
  "#fbe3ec",
  "#f6dde8",
  "#fff4f8",
  "#ffeaf2",
  "#fff1f6",
  "#fff6f9",
  "#fff7f8",
  "#b8336a",
  "#17131f",
  "#211b2c",
  "#2c2439",
  "#f2eff5",
]);

const FORBIDDEN_UI_SOURCE_LITERALS: readonly string[] = [
  "#FBE7EF",
  "#FBE3EC",
  "#F6DDE8",
  "#FFD3E2",
  "#FFF4F8",
  "#FFEAF2",
  "#FFF1F6",
  "#FFF6F9",
  "#FFF7F8",
  "#F7D9E5",
  "#F7C8DC",
  "#EBD9E3",
  "#F6C5D2",
  "#F6EFF4",
  "#FFC2D6",
  "#FF7EA8",
  "#B8336A",
  "#5A3447",
  "#3B2433",
  "#33242C",
  "#211B2C",
  "#2C2439",
  "#3A3148",
  "#CFC5DA",
  "#EDE6F3",
  "#FFE3EC",
  "#FFD5DB",
  "#FFF1F3",
  "#5A2F37",
  "#FBDDE8",
  "#27212F",
  "#F1E4EC",
  "#3A3246",
  "#E4DCEC",
  "#4A4158",
  "#6B3042",
  "#FF8FB3",
  "#FF9DBD",
  "#4A2B3A",
  "#E9819E",
  "rgba(233, 129, 158",
  "rgba(255,143,179",
  "rgba(30,26,38",
];

function builtinPack(id: string): ThemePackShape {
  const found = (MOBILE_BUILTIN_THEME_JSON as readonly ThemePackShape[]).find((p) => p.id === id);
  assert.ok(found, `Built-in theme pack "${id}" must exist in MOBILE_BUILTIN_THEME_JSON`);
  return found;
}

function collectStrings(value: unknown, prefix = ""): Array<{ path: string; value: string }> {
  if (typeof value === "string") return [{ path: prefix, value }];
  if (Array.isArray(value)) {
    return value.flatMap((item, idx) => collectStrings(item, `${prefix}[${idx}]`));
  }
  if (value && typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([k, v]) =>
      collectStrings(v, prefix ? `${prefix}.${k}` : k),
    );
  }
  return [];
}

function walkTsFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(abs));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(abs);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

/** Strips JS/TS `//` and `/* *\/` comments while keeping string/template contents intact. */
function stripJsCommentsPreserveStrings(source: string): string {
  const out: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    const next = source[i + 1];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      out.push(ch);
      i += 1;
      while (i < n) {
        const c = source[i]!;
        out.push(c);
        i += 1;
        if (c === "\\" && i < n) {
          out.push(source[i]!);
          i += 1;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") {
        out.push(" ");
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(source[i] === "\n" ? "\n" : " ");
        i += 1;
      }
      continue;
    }
    out.push(ch);
    i += 1;
  }
  return out.join("");
}

function assertValidCssColor(val: unknown, label: string): asserts val is string {
  assert.equal(typeof val, "string", `${label} must be a string, got ${typeof val}`);
  assert.ok(CSS_COLOR_RE.test((val as string).trim()), `${label} must be a valid CSS color, got "${val}"`);
}

function assertHexPairAndContrast(pair: unknown, label: string): void {
  assert.ok(pair && typeof pair === "object", `${label} must be a { fg, bg } object`);
  const { fg, bg } = pair as Partial<ColorPair>;
  assert.ok(typeof fg === "string" && HEX6_RE.test(fg), `${label}.fg must be 6-digit hex, got "${String(fg)}"`);
  assert.ok(typeof bg === "string" && HEX6_RE.test(bg), `${label}.bg must be 6-digit hex, got "${String(bg)}"`);
  const ratio = contrast(fg, bg);
  assert.ok(ratio >= 4.5, `${label} (${fg} on ${bg}) contrast ${ratio.toFixed(2)} < 4.5 WCAG AA`);
}

// ---------------------------------------------------------------------------
// B-MTH-01: minimal-white 1:1 PC Parity & Zero Pink/Plum Bleed
// ---------------------------------------------------------------------------

test("B-MTH-01: minimal-white makePalette(false, pack) and makePalette(false) match PC 1:1 with zero legacy pink/plum leaks", () => {
  const minimalWhite = builtinPack("minimal-white");
  const pal = makePalette(false, minimalWhite);

  const expectedLight: Record<string, string> = {
    page: "#FFFFFF",
    pageTop: "#FFFFFF",
    pageBottom: "#FFFFFF",
    surface: "#FFFFFF",
    surface2: "#F8F9FA",
    surface3: "#F1F3F5",
    divider: "#E5E7EB",
    primary: "#18181B",
    onPrimary: "#FFFFFF",
    accentText: "#1D4ED8",
    accentContainer: "#EFF6FF",
    mint: "#15803D",
    mintContainer: "#DCFCE7",
    error: "#B91C1C",
    errorContainer: "#FEE2E2",
    idle: "#52525B",
    idleContainer: "#F4F4F5",
    termBg: "#FFFFFF",
    termFg: "#18181B",
  };

  assert.equal(pal.dark, false);
  for (const [field, expected] of Object.entries(expectedLight)) {
    assert.equal(
      (pal as unknown as Record<string, unknown>)[field],
      expected,
      `minimal-white light pal.${field} must match PC token ${expected}`,
    );
  }

  for (const field of [
    "segmentedTrack",
    "sheetHandle",
    "accentBorder",
    "accentPressed",
    "errorPressed",
    "errorBorder",
    "scrim",
    "termChrome",
    "termChromeBorder",
    "termChromeInk",
    "termChromeMuted",
    "lineSoft",
  ] as const) {
    assertValidCssColor(pal[field], `minimal-white light pal.${field}`);
  }
  assert.equal(pal.accentBorder, "rgba(37, 99, 235, 0.24)");
  assert.equal(pal.lineSoft, "rgba(15, 23, 42, 0.08)");

  // Zero legacy Sakura Pink / Plum Purple hexes anywhere in pal, statusColors, or spaceColors
  for (const entry of collectStrings(pal, "pal")) {
    assert.equal(
      LEGACY_PINK_PLUM_PALETTE_HEXES.has(entry.value.trim().toLowerCase()),
      false,
      `minimal-white light leaked legacy pink/plum hex ${entry.value} at ${entry.path}`,
    );
  }

  for (const st of ALL_STATUSES) {
    const pair = statusColors(st, pal);
    assertHexPairAndContrast(pair, `statusColors(${st}, minimal-white light)`);
    assert.equal(
      LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.fg.toLowerCase()),
      false,
      `statusColors(${st}, minimal-white light).fg leaked ${pair.fg}`,
    );
    assert.equal(
      LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.bg.toLowerCase()),
      false,
      `statusColors(${st}, minimal-white light).bg leaked ${pair.bg}`,
    );
  }

  for (let i = 0; i < 20; i++) {
    const pair = spaceColors(`space-${i}`, pal, stableHash);
    assertHexPairAndContrast(pair, `spaceColors(space-${i}, minimal-white light)`);
    assert.equal(
      LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.fg.toLowerCase()),
      false,
      `spaceColors(space-${i}, minimal-white light).fg leaked ${pair.fg}`,
    );
    assert.equal(
      LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.bg.toLowerCase()),
      false,
      `spaceColors(space-${i}, minimal-white light).bg leaked ${pair.bg}`,
    );
  }

  // No-pack fallback makePalette(false) must also match minimal-white 1:1
  const fallback = makePalette(false);
  assert.equal(fallback.dark, false);
  for (const [field, expected] of Object.entries(expectedLight)) {
    assert.equal(
      (fallback as unknown as Record<string, unknown>)[field],
      expected,
      `no-pack fallback makePalette(false).${field} must match minimal-white (${expected})`,
    );
  }

  // Minimal-white dark parity check
  const darkPal = makePalette(true, minimalWhite);
  assert.equal(darkPal.dark, true);
  assert.equal(darkPal.page, "#0E0F12");
  assert.equal(darkPal.surface, "#16171C");
  assert.equal(darkPal.termBg, "#0B0C0F");
  assert.equal(darkPal.termFg, "#F4F4F5");
  for (const entry of collectStrings(darkPal, "darkPal")) {
    assert.equal(
      LEGACY_PINK_PLUM_PALETTE_HEXES.has(entry.value.trim().toLowerCase()),
      false,
      `minimal-white dark leaked legacy pink/plum hex ${entry.value} at ${entry.path}`,
    );
  }
});

// ---------------------------------------------------------------------------
// B-MTH-02: Atomic 12-Theme Switching, rgba(...) Tokens, WCAG >= 4.5 & PC Sync
// ---------------------------------------------------------------------------

test("B-MTH-02: all 12 built-in themes populate expanded Palette atomically, stay synced with PC, accept rgba safely, and meet WCAG >= 4.5", () => {
  // 100% preset parity with desktop BUILTIN_THEME_JSON
  assert.equal(MOBILE_BUILTIN_THEME_JSON.length, 12, "MOBILE_BUILTIN_THEME_JSON must contain all 12 built-in themes");
  assert.deepEqual(
    MOBILE_BUILTIN_THEME_JSON,
    BUILTIN_THEME_JSON,
    "MOBILE_BUILTIN_THEME_JSON must stay 100% synced with apps/desktop/src/lib/themePresets.ts BUILTIN_THEME_JSON",
  );

  // Every built-in theme in both light & dark populates all expanded fields + WCAG >= 4.5
  for (const pack of MOBILE_BUILTIN_THEME_JSON as readonly ThemePackShape[]) {
    for (const dark of [false, true]) {
      const mode = dark ? "dark" : "light";
      const pal = makePalette(dark, pack);
      const rawTokens = pack.variants[mode]?.tokens ?? {};

      // Core hex fields remain strict #RRGGBB([AA]) (protected test compatibility)
      assert.ok(HEX_COLOR_RE.test(pal.page), `${pack.id}/${mode} pal.page must be hex`);
      assert.ok(HEX_COLOR_RE.test(pal.ink), `${pack.id}/${mode} pal.ink must be hex`);
      assert.ok(HEX_COLOR_RE.test(pal.primary), `${pack.id}/${mode} pal.primary must be hex`);

      // All expanded semantic string fields populated & valid CSS color strings
      for (const field of EXPANDED_STRING_FIELDS) {
        assertValidCssColor(pal[field], `${pack.id}/${mode} pal.${field}`);
      }

      // rgba(...) tokens from themePresets.ts are accepted verbatim
      if (typeof rawTokens["line-pink"] === "string") {
        assert.equal(
          pal.accentBorder,
          rawTokens["line-pink"],
          `${pack.id}/${mode} pal.accentBorder must accept rgba line-pink token`,
        );
      }
      if (typeof rawTokens["line-soft"] === "string") {
        assert.equal(
          pal.lineSoft,
          rawTokens["line-soft"],
          `${pack.id}/${mode} pal.lineSoft must accept rgba line-soft token`,
        );
      }
      if (typeof rawTokens["tp-term-bg"] === "string") {
        assert.equal(pal.termBg, rawTokens["tp-term-bg"], `${pack.id}/${mode} pal.termBg must match tp-term-bg`);
      }
      if (typeof rawTokens["tp-term-fg"] === "string") {
        assert.equal(pal.termFg, rawTokens["tp-term-fg"], `${pack.id}/${mode} pal.termFg must match tp-term-fg`);
      }

      // pal.status & statusColors(st, pal) meet WCAG >= 4.5
      assert.ok(pal.status && typeof pal.status === "object", `${pack.id}/${mode} must populate pal.status`);
      for (const st of ALL_STATUSES) {
        const direct = pal.status[st];
        const viaFn = statusColors(st, pal);
        assertHexPairAndContrast(direct, `${pack.id}/${mode} pal.status.${st}`);
        assert.deepEqual(viaFn, direct, `statusColors(${st}, pal) must return pal.status.${st} for ${pack.id}/${mode}`);
      }

      // pal.spaceSwatches & spaceColors(name, pal, stableHash) meet WCAG >= 4.5
      assert.ok(
        Array.isArray(pal.spaceSwatches) && pal.spaceSwatches.length >= 5,
        `${pack.id}/${mode} must populate pal.spaceSwatches (>= 5 pairs)`,
      );
      for (let i = 0; i < pal.spaceSwatches.length; i++) {
        assertHexPairAndContrast(pal.spaceSwatches[i], `${pack.id}/${mode} pal.spaceSwatches[${i}]`);
      }
      for (let i = 0; i < 20; i++) {
        const pair = spaceColors(`space-${i}`, pal, stableHash);
        assertHexPairAndContrast(pair, `${pack.id}/${mode} spaceColors(space-${i}, pal)`);
      }
    }
  }

  // Custom pack accepts valid rgba()/rgb()/8-digit hex while rejecting unsafe CSS/JS strings
  const lightBase = makePalette(false);
  const customPack: ThemePackShape = {
    schemaVersion: 1,
    id: "custom-rgba-safety",
    name: "Custom Safety",
    nameZh: "自定义安全",
    version: "1.0.0",
    author: { name: "Test" },
    license: "MIT",
    description: "",
    descriptionZh: "",
    tags: [],
    defaultMode: "light",
    modes: ["light"],
    preview: {},
    variants: {
      light: {
        tokens: {
          page: "javascript:bad",
          ink: "#123456FF",
          primary: "#112233",
          "line-pink": "rgba(12, 34, 56, 0.45)",
          "line-soft": "rgb(10, 20, 30)",
          "accent-soft": "url(https://evil.example.com/x.png)",
          "surface-2": "expression(alert(1))",
        },
        terminal: {},
      },
    },
  };
  const customPal = makePalette(false, customPack);
  assert.equal(customPal.page, lightBase.page, "javascript:bad must fall back to safe base page");
  assert.equal(customPal.ink, "#123456FF", "8-digit hex must be accepted");
  assert.equal(customPal.primary, "#112233");
  assert.equal(customPal.accentBorder, "rgba(12, 34, 56, 0.45)", "valid rgba() must be accepted");
  assert.equal(customPal.lineSoft, "rgb(10, 20, 30)", "valid rgb() must be accepted");
  assert.equal(customPal.accentContainer, lightBase.accentContainer, "url(...) injection must be rejected");
  assert.equal(customPal.surface2, lightBase.surface2, "expression(...) injection must be rejected");

  // Atomic switching: blush-pink -> minimal-white -> obsidian-slate -> tokyo-night
  const switchIds = ["blush-pink", "minimal-white", "obsidian-slate", "tokyo-night"] as const;
  const blushLightLeaks = new Set([
    "#ff8fb3",
    "#ff7ea8",
    "#ffe3ec",
    "#fbf4fc",
    "#fff6f9",
    "#fff9fb",
    "#fbf6ff",
    "#b8336a",
    "rgba(255, 126, 168, 0.34)",
  ]);
  const blushDarkLeaks = new Set([
    "#ff7ea8",
    "#ff9dbd",
    "#4a2b3a",
    "#1e1a26",
    "#27212f",
    "#312a3b",
    "#16141d",
    "rgba(255, 126, 168, 0.34)",
  ]);

  for (const dark of [false, true]) {
    const seq = switchIds.map((id) => ({ id, pal: makePalette(dark, builtinPack(id)) }));
    const leakSet = dark ? blushDarkLeaks : blushLightLeaks;

    // Distinct across all 4 themes
    assert.equal(new Set(seq.map((x) => x.pal.primary)).size, 4, `dark=${dark}: primary must change across all 4 themes`);
    assert.equal(new Set(seq.map((x) => x.pal.page)).size, 4, `dark=${dark}: page must change across all 4 themes`);
    assert.equal(new Set(seq.map((x) => x.pal.accentContainer)).size, 4, `dark=${dark}: accentContainer must change across all 4 themes`);
    assert.equal(new Set(seq.map((x) => x.pal.accentBorder)).size, 4, `dark=${dark}: accentBorder must change across all 4 themes`);
    assert.equal(new Set(seq.map((x) => x.pal.segmentedTrack)).size, 4, `dark=${dark}: segmentedTrack must change across all 4 themes`);
    assert.equal(new Set(seq.map((x) => JSON.stringify(x.pal.status))).size, 4, `dark=${dark}: status map must change across all 4 themes`);
    assert.equal(new Set(seq.map((x) => JSON.stringify(x.pal.spaceSwatches))).size, 4, `dark=${dark}: spaceSwatches must change across all 4 themes`);
    if (dark) {
      assert.equal(new Set(seq.map((x) => x.pal.surface)).size, 4, "dark: surface must change across all 4 themes");
      assert.equal(new Set(seq.map((x) => x.pal.termBg)).size, 4, "dark: termBg must change across all 4 themes");
    } else {
      assert.equal(new Set(seq.map((x) => x.pal.surface2)).size, 4, "light: surface2 must change across all 4 themes");
      assert.notEqual(seq[3]!.pal.termBg, seq[0]!.pal.termBg, "light: tokyo-night termBg must differ from blush-pink");
      assert.notEqual(seq[3]!.pal.surface, seq[0]!.pal.surface, "light: tokyo-night surface must differ from blush-pink");
    }

    // Zero leftover blush-pink signature colors in minimal-white, obsidian-slate, tokyo-night
    for (const item of seq.slice(1)) {
      for (const entry of collectStrings(item.pal, `${item.id}/${dark ? "dark" : "light"}`)) {
        assert.equal(
          leakSet.has(entry.value.trim().toLowerCase()),
          false,
          `switching from blush-pink to ${item.id} leaked ${entry.value} at ${entry.path}`,
        );
      }
    }
  }

  // Boolean backward compatibility preserved for protected suites
  for (const dark of [false, true]) {
    for (const st of ALL_STATUSES) {
      assertHexPairAndContrast(statusColors(st, dark), `statusColors(${st}, dark=${dark})`);
    }
    for (let i = 0; i < 10; i++) {
      assertHexPairAndContrast(spaceColors(`legacy-${i}`, dark, stableHash), `spaceColors(legacy-${i}, dark=${dark})`);
    }
  }
});

// ---------------------------------------------------------------------------
// B-MTH-03: Static Source Guardrail — Zero Hardcoded Legacy Pink/Plum Chrome
// ---------------------------------------------------------------------------

test("B-MTH-03: mobile UI sources contain zero hardcoded legacy Sakura Pink / Plum Purple chrome and zero brand.* refs outside Mascot.tsx", () => {
  const scanRoots = [
    path.join(REPO_ROOT, "apps/mobile/src/components"),
    path.join(REPO_ROOT, "apps/mobile/src/app"),
  ];
  const files = scanRoots.flatMap((dir) => walkTsFiles(dir));
  assert.ok(files.length > 20, "Expected to scan all mobile component and route files");

  const hexViolations: string[] = [];
  const brandViolations: string[] = [];
  const brandRefRe = /\bbrand\.(pink|blush|plum|lavender|pinkContainer|pinkPressed)\b/g;

  for (const absPath of files) {
    const relPath = path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
    const raw = readFileSync(absPath, "utf8");
    const code = stripJsCommentsPreserveStrings(raw);
    const lines = code.split("\n");
    const isMascotIllustration = relPath === "apps/mobile/src/components/Mascot.tsx";

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]!;
      const lower = line.toLowerCase();

      for (const literal of FORBIDDEN_UI_SOURCE_LITERALS) {
        if (lower.includes(literal.toLowerCase())) {
          hexViolations.push(`${relPath}:${idx + 1} contains forbidden legacy literal "${literal}"`);
        }
      }

      if (!isMascotIllustration) {
        brandRefRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = brandRefRe.exec(line)) !== null) {
          brandViolations.push(`${relPath}:${idx + 1} references ${m[0]}`);
        }
      }
    }
  }

  assert.deepEqual(
    hexViolations,
    [],
    `Found ${hexViolations.length} legacy pink/plum chrome literal(s) in mobile UI:\n${hexViolations.slice(0, 25).join("\n")}`,
  );
  assert.deepEqual(
    brandViolations,
    [],
    `Found ${brandViolations.length} forbidden brand.* UI reference(s) outside Mascot.tsx:\n${brandViolations.join("\n")}`,
  );
});

// ---------------------------------------------------------------------------
// B-MTH-04: All Mobile Status & Space Renderers Consume Active Palette, Not p.dark
// ---------------------------------------------------------------------------

test("B-MTH-04: all mobile status and space renderers pass active Palette (p), never bare p.dark", () => {
  const coreFiles = [
    "apps/mobile/src/components/agents.tsx",
    "apps/mobile/src/components/ui.tsx",
    "apps/mobile/src/components/chat.tsx",
    "apps/mobile/src/components/subagents.tsx",
    "apps/mobile/src/app/(tabs)/agents.tsx",
    "apps/mobile/src/app/agent/[key].tsx",
  ];
  const allUiFiles = [
    ...walkTsFiles(path.join(REPO_ROOT, "apps/mobile/src/components")),
    ...walkTsFiles(path.join(REPO_ROOT, "apps/mobile/src/app")),
  ];

  const badCallRe = /\b(?:statusColors|spaceColors)\s*\([^)]*\b[A-Za-z_$][\w$]*\.dark\b/g;
  const badCalls: string[] = [];

  for (const absPath of allUiFiles) {
    const relPath = path.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
    const code = stripJsCommentsPreserveStrings(readFileSync(absPath, "utf8"));
    const lines = code.split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]!;
      badCallRe.lastIndex = 0;
      const m = badCallRe.exec(line);
      if (m) {
        badCalls.push(`${relPath}:${idx + 1} -> ${m[0]}`);
      }
    }
  }

  assert.deepEqual(
    badCalls,
    [],
    `Found ${badCalls.length} statusColors/spaceColors call(s) passing bare *.dark instead of active Palette:\n${badCalls.join("\n")}`,
  );

  // Positive check: each core file invokes statusColors(..., p) (and agents.tsx invokes spaceColors(..., p, ...))
  for (const relPath of coreFiles) {
    const code = stripJsCommentsPreserveStrings(readFileSync(path.join(REPO_ROOT, relPath), "utf8"));
    assert.ok(
      /\bstatusColors\s*\([^,]+,\s*p\s*\)/.test(code),
      `${relPath} must call statusColors(..., p) with the active Palette`,
    );
  }
  const agentsCode = stripJsCommentsPreserveStrings(
    readFileSync(path.join(REPO_ROOT, "apps/mobile/src/components/agents.tsx"), "utf8"),
  );
  assert.ok(
    /\bspaceColors\s*\([^,]+,\s*p\s*,/.test(agentsCode),
    "apps/mobile/src/components/agents.tsx must call spaceColors(..., p, ...) with the active Palette",
  );
});

// ---------------------------------------------------------------------------
// B-MTH-05: Theme-Aware Mobile Terminal & ANSI Contrast
// ---------------------------------------------------------------------------

test("B-MTH-05: runColors(r, theme?), TermScreen, and detail.tsx terminal chrome adapt to light/dark themes with WCAG >= 4.5", () => {
  // 1. Minimal White Light terminal { bg: "#FFFFFF", fg: "#18181B" }
  const lightTheme = { bg: "#FFFFFF", fg: "#18181B" };
  const lightPlain = runColorsThemed({}, lightTheme);
  assert.equal(lightPlain.bg, undefined);
  assert.equal(lightPlain.fg.toUpperCase(), "#18181B", "minimal-white light default terminal fg must be #18181B");
  assert.ok(
    contrast(lightPlain.fg, "#FFFFFF") >= 4.5,
    `minimal-white light plain fg ${lightPlain.fg} contrast on #FFFFFF must be >= 4.5`,
  );

  const lightInverse = runColorsThemed({ inverse: true }, lightTheme);
  assert.equal(lightInverse.bg?.toUpperCase(), "#18181B", "minimal-white light inverse bg must swap to #18181B");
  assert.equal(lightInverse.fg.toUpperCase(), "#FFFFFF", "minimal-white light inverse fg must swap to #FFFFFF");
  assert.ok(contrast(lightInverse.fg, lightInverse.bg!) >= 4.5);

  const lightDim = runColorsThemed({ dim: true }, lightTheme);
  assert.ok(
    contrast(lightDim.fg, "#FFFFFF") >= 4.5,
    `minimal-white light dim fg ${lightDim.fg} contrast on #FFFFFF must be >= 4.5`,
  );

  // Every ANSI16 color + pale light-on-white truecolor must auto-adjust to >= 4.5:1 on #FFFFFF
  for (let i = 0; i < ANSI16.length; i++) {
    const res = runColorsThemed({ fg: ANSI16[i] }, lightTheme);
    const ratio = contrast(res.fg, "#FFFFFF");
    assert.ok(
      ratio >= 4.5,
      `ANSI16[${i}] (${ANSI16[i]}) resolved to ${res.fg} on #FFFFFF with contrast ${ratio.toFixed(2)} < 4.5`,
    );
  }
  const paleOnWhite = runColorsThemed({ fg: "#F4F4F5" }, lightTheme);
  assert.ok(contrast(paleOnWhite.fg, "#FFFFFF") >= 4.5, "pale-on-white truecolor must auto-adjust to >= 4.5:1");

  // 2. Minimal White Dark terminal { bg: "#0B0C0F", fg: "#F4F4F5" }
  const darkTheme = { bg: "#0B0C0F", fg: "#F4F4F5" };
  const darkPlain = runColorsThemed({}, darkTheme);
  assert.equal(darkPlain.bg, undefined);
  assert.equal(darkPlain.fg.toUpperCase(), "#F4F4F5", "minimal-white dark default terminal fg must be #F4F4F5");
  assert.ok(contrast(darkPlain.fg, "#0B0C0F") >= 4.5);

  const darkInverse = runColorsThemed({ inverse: true }, darkTheme);
  assert.equal(darkInverse.bg?.toUpperCase(), "#F4F4F5");
  assert.ok(contrast(darkInverse.fg, darkInverse.bg!) >= 4.5);

  const darkOnDark = runColorsThemed({ fg: "#18181B" }, darkTheme);
  assert.ok(contrast(darkOnDark.fg, "#0B0C0F") >= 4.5, "dark-on-dark fg must auto-adjust to >= 4.5:1");

  // 3. Single-arg backward compatibility with TERM_BG / TERM_FG
  const compatPlain = runColors({});
  assert.equal(compatPlain.fg.toUpperCase(), TERM_FG.toUpperCase());
  assert.equal(compatPlain.bg, undefined);
  const compatInverse = runColors({ inverse: true });
  assert.equal(compatInverse.bg?.toUpperCase(), TERM_FG.toUpperCase());
  assert.ok(contrast(compatInverse.fg, TERM_FG) >= 4.5);
  assert.ok(contrast(TERM_FG, TERM_BG) >= 4.5);

  // 4. Source contract on apps/mobile/src/components/detail.tsx (+ termscreen.ts pipeline)
  const detailCode = stripJsCommentsPreserveStrings(
    readFileSync(path.join(REPO_ROOT, "apps/mobile/src/components/detail.tsx"), "utf8"),
  );
  const termscreenCode = stripJsCommentsPreserveStrings(
    readFileSync(path.join(REPO_ROOT, "apps/mobile/src/lib/termscreen.ts"), "utf8"),
  );

  for (const forbidden of ["TERM_BG", "TERM_FG", "#211B2C", "#2C2439", "#3A3148", "#CFC5DA", "#EDE6F3"]) {
    assert.equal(
      detailCode.toLowerCase().includes(forbidden.toLowerCase()),
      false,
      `apps/mobile/src/components/detail.tsx must not reference hardcoded ${forbidden}`,
    );
  }
  for (const requiredToken of ["p.termBg", "p.termFg", "p.termChrome", "p.termChromeInk", "p.termChromeMuted"]) {
    assert.ok(
      detailCode.includes(requiredToken),
      `apps/mobile/src/components/detail.tsx must consume ${requiredToken}`,
    );
  }

  const passesThemeObj =
    /\{\s*bg\s*:\s*p\.termBg\s*,\s*fg\s*:\s*p\.termFg\s*\}/.test(detailCode) ||
    /\{\s*fg\s*:\s*p\.termFg\s*,\s*bg\s*:\s*p\.termBg\s*\}/.test(detailCode);
  assert.ok(
    passesThemeObj,
    "apps/mobile/src/components/detail.tsx must construct and pass { bg: p.termBg, fg: p.termFg } for ANSI rendering",
  );

  const detailCallsRunColors = /\brunColors\s*\([^)]*,/.test(detailCode);
  const termscreenForwardsTheme = /\brunColors\s*\([^,]+,\s*[^)]+\)/.test(termscreenCode);
  assert.ok(
    detailCallsRunColors || termscreenForwardsTheme,
    "ANSI color resolution must forward { bg: p.termBg, fg: p.termFg } to runColors(r, theme) in detail.tsx or termscreen.ts",
  );

  // If TermScreen owns runColors resolution, verify runtime light/dark cache separation
  if (!detailCallsRunColors) {
    const scr = new TermScreen();
    scr.screen({ ansi: "plain text\n\x1b[7minverse\x1b[0m\n\x1b[97mbright white\x1b[0m" });
    const viewFn = scr.view.bind(scr) as unknown as TermScreenViewFn;
    const vLight = viewFn(lightTheme);
    assert.equal(vLight.rows.length, 3);
    assert.ok(
      contrast(vLight.rows[0]!.row.runs[0]!.fg, "#FFFFFF") >= 4.5,
      `TermScreen.view(lightTheme) plain text fg ${vLight.rows[0]!.row.runs[0]!.fg} must achieve >= 4.5 on #FFFFFF`,
    );
    assert.ok(
      contrast(vLight.rows[2]!.row.runs[0]!.fg, "#FFFFFF") >= 4.5,
      `TermScreen.view(lightTheme) bright-white fg ${vLight.rows[2]!.row.runs[0]!.fg} must achieve >= 4.5 on #FFFFFF`,
    );
    const vDark = viewFn(darkTheme);
    assert.ok(
      contrast(vDark.rows[0]!.row.runs[0]!.fg, "#0B0C0F") >= 4.5,
      `TermScreen.view(darkTheme) plain text fg ${vDark.rows[0]!.row.runs[0]!.fg} must achieve >= 4.5 on #0B0C0F`,
    );
  }
});

// ---------------------------------------------------------------------------
// B-MTH-06: Settings Appearance Preview & Theme Picker Follow Active Theme Pack
// ---------------------------------------------------------------------------

test("B-MTH-06: settings.tsx ThemeTile appearance preview derives colors from active theme pack / Palette with zero hardcoded pink/plum hexes", () => {
  const settingsCode = stripJsCommentsPreserveStrings(
    readFileSync(path.join(REPO_ROOT, "apps/mobile/src/app/(tabs)/settings.tsx"), "utf8"),
  );

  for (const forbidden of [
    "#FFF6F9",
    "#FFC2D6",
    "#F1E4EC",
    "#B8336A",
    "#27212F",
    "#FF7EA8",
    "#3A3246",
    "#C9B6F7",
  ]) {
    assert.equal(
      settingsCode.toLowerCase().includes(forbidden.toLowerCase()),
      false,
      `apps/mobile/src/app/(tabs)/settings.tsx must not hardcode legacy preview color ${forbidden}`,
    );
  }

  const themeTileIdx = settingsCode.indexOf("function ThemeTile");
  assert.ok(themeTileIdx >= 0, "settings.tsx must define ThemeTile");
  const themeTileSrc = settingsCode.slice(themeTileIdx);

  const themeChoiceIdx = settingsCode.indexOf("function ThemeChoice");
  const themeChoiceSrc =
    themeChoiceIdx >= 0 ? settingsCode.slice(themeChoiceIdx, settingsCode.indexOf("function ColorThemePickerRow")) : "";
  const combinedAppearanceSrc = `${themeChoiceSrc}\n${themeTileSrc}`;

  assert.ok(
    /(?:getActiveMobileThemePack|makePalette|activePack|preview\.light|preview\.dark|pack\.preview)/.test(
      combinedAppearanceSrc,
    ),
    "settings.tsx ThemeChoice / ThemeTile must derive light & dark preview swatches from the active theme pack or makePalette",
  );
});
