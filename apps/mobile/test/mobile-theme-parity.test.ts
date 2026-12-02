/**
 * Failing-first package-local verification suite for Mobile Complete Theme Overhaul
 * & 1:1 PC Parity (`B-MTH-01`..`B-MTH-06`).
 *
 * Companion bug ledger:
 *   `tests/bugs/mobile-theme-complete-parity-bugs.md`
 *   `tests/bugs/mobile-theme-complete-parity-bugs.test.ts`
 *
 * Run from `apps/mobile`:
 *   node --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test test/mobile-theme-parity.test.ts
 *   pnpm --dir apps/mobile test
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStatus } from "@herdr-pocket/protocol";
import { ANSI16, TERM_BG, TERM_FG, contrast, runColors } from "../src/lib/ansi.ts";
import { stableHash } from "../src/lib/format.ts";
import { MOBILE_BUILTIN_THEME_JSON } from "../src/lib/themePresets.ts";

interface ResolveHookResult {
  url: string;
  shortCircuit?: boolean;
}
interface LoadHookResult {
  format: string;
  source: string;
  shortCircuit?: boolean;
}
interface RegisterHooksApi {
  registerHooks: (hooks: {
    resolve: (
      specifier: string,
      context: { parentURL?: string },
      nextResolve: (spec: string, ctx: { parentURL?: string }) => ResolveHookResult,
    ) => ResolveHookResult;
    load: (
      url: string,
      context: Record<string, unknown>,
      nextLoad: (u: string, ctx: Record<string, unknown>) => LoadHookResult,
    ) => LoadHookResult;
  }) => void;
}

const HOOK_KEY = "__hpMobileThemeParityShimsInstalled";

async function ensureThemeShims(): Promise<void> {
  const g = globalThis as Record<string, unknown>;
  if (g[HOOK_KEY]) return;
  g[HOOK_KEY] = true;

  const modSpec = "node:module";
  const fsSpec = "node:fs";
  const urlSpec = "node:url";
  const { registerHooks } = (await import(modSpec)) as RegisterHooksApi;
  const { existsSync } = (await import(fsSpec)) as { existsSync: (p: string) => boolean };
  const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };
  const protoUrl = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;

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
        return { url: `virtual-theme:${specifier}`, shortCircuit: true };
      }
      if (specifier === "@herdr-pocket/protocol") {
        return nextResolve(protoUrl, context);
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
      if (url.startsWith("virtual-theme:")) {
        const key = url.slice("virtual-theme:".length);
        return { format: "module", source: virtualModules.get(key)!, shortCircuit: true };
      }
      return nextLoad(url, context);
    },
  });
}

await ensureThemeShims();

const tokensMod = (await import("../src/theme/tokens.ts")) as typeof import("../src/theme/tokens.ts");
const { TermScreen } = (await import("../src/lib/termscreen.ts")) as typeof import("../src/lib/termscreen.ts");
const desktopPresetsUrl = new URL("../../desktop/src/lib/themePresets.ts", import.meta.url).href;
const { BUILTIN_THEME_JSON } = (await import(desktopPresetsUrl)) as {
  BUILTIN_THEME_JSON: readonly unknown[];
};

const fsSpec = "node:fs";
const pathSpec = "node:path";
const urlSpec = "node:url";
const { readdirSync, readFileSync } = (await import(fsSpec)) as {
  readdirSync: (
    dir: string,
    opts: { withFileTypes: true },
  ) => Array<{ name: string; isDirectory: () => boolean }>;
  readFileSync: (p: string, enc: string) => string;
};
const pathMod = (await import(pathSpec)) as {
  join: (...parts: string[]) => string;
  relative: (from: string, to: string) => string;
  resolve: (...parts: string[]) => string;
};
const { fileURLToPath } = (await import(urlSpec)) as { fileURLToPath: (u: URL) => string };

const REPO_ROOT = pathMod.resolve(fileURLToPath(new URL("../../..", import.meta.url)));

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
  assert.ok(found, `Built-in theme "${id}" must exist in MOBILE_BUILTIN_THEME_JSON`);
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
    const abs = pathMod.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkTsFiles(abs));
    else if (/\.(?:ts|tsx)$/.test(entry.name)) out.push(abs);
  }
  return out.sort((a, b) => a.localeCompare(b));
}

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

test("B-MTH-01: minimal-white light & fallback palettes match PC 1:1 with zero legacy pink/plum bleed", () => {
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
      `minimal-white light pal.${field} must equal ${expected}`,
    );
  }
  for (const field of EXPANDED_STRING_FIELDS) {
    assertValidCssColor(pal[field], `minimal-white light pal.${field}`);
  }
  assert.equal(pal.accentBorder, "rgba(37, 99, 235, 0.24)");
  assert.equal(pal.lineSoft, "rgba(15, 23, 42, 0.08)");

  for (const entry of collectStrings(pal, "pal")) {
    assert.equal(
      LEGACY_PINK_PLUM_PALETTE_HEXES.has(entry.value.trim().toLowerCase()),
      false,
      `minimal-white light leaked legacy hex ${entry.value} at ${entry.path}`,
    );
  }
  for (const st of ALL_STATUSES) {
    const pair = statusColors(st, pal);
    assertHexPairAndContrast(pair, `statusColors(${st}, minimal-white light)`);
    assert.equal(LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.fg.toLowerCase()), false);
    assert.equal(LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.bg.toLowerCase()), false);
  }
  for (let i = 0; i < 20; i++) {
    const pair = spaceColors(`space-${i}`, pal, stableHash);
    assertHexPairAndContrast(pair, `spaceColors(space-${i}, minimal-white light)`);
    assert.equal(LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.fg.toLowerCase()), false);
    assert.equal(LEGACY_PINK_PLUM_PALETTE_HEXES.has(pair.bg.toLowerCase()), false);
  }

  const fallback = makePalette(false);
  assert.equal(fallback.dark, false);
  for (const [field, expected] of Object.entries(expectedLight)) {
    assert.equal(
      (fallback as unknown as Record<string, unknown>)[field],
      expected,
      `makePalette(false) fallback.${field} must match minimal-white (${expected})`,
    );
  }
});

test("B-MTH-02: all 12 built-in themes switch atomically, stay synced with PC, validate rgba safely, and satisfy WCAG >= 4.5", () => {
  assert.equal(MOBILE_BUILTIN_THEME_JSON.length, 12);
  assert.deepEqual(
    MOBILE_BUILTIN_THEME_JSON,
    BUILTIN_THEME_JSON,
    "MOBILE_BUILTIN_THEME_JSON must stay 100% synced with desktop BUILTIN_THEME_JSON",
  );

  for (const pack of MOBILE_BUILTIN_THEME_JSON as readonly ThemePackShape[]) {
    for (const dark of [false, true]) {
      const mode = dark ? "dark" : "light";
      const pal = makePalette(dark, pack);
      const rawTokens = pack.variants[mode]?.tokens ?? {};

      assert.ok(HEX_COLOR_RE.test(pal.page));
      assert.ok(HEX_COLOR_RE.test(pal.ink));
      assert.ok(HEX_COLOR_RE.test(pal.primary));

      for (const field of EXPANDED_STRING_FIELDS) {
        assertValidCssColor(pal[field], `${pack.id}/${mode} pal.${field}`);
      }
      if (typeof rawTokens["line-pink"] === "string") {
        assert.equal(pal.accentBorder, rawTokens["line-pink"]);
      }
      if (typeof rawTokens["line-soft"] === "string") {
        assert.equal(pal.lineSoft, rawTokens["line-soft"]);
      }
      if (typeof rawTokens["tp-term-bg"] === "string") {
        assert.equal(pal.termBg, rawTokens["tp-term-bg"]);
      }
      if (typeof rawTokens["tp-term-fg"] === "string") {
        assert.equal(pal.termFg, rawTokens["tp-term-fg"]);
      }

      assert.ok(pal.status && typeof pal.status === "object", `${pack.id}/${mode} missing pal.status`);
      for (const st of ALL_STATUSES) {
        const pair = statusColors(st, pal);
        assertHexPairAndContrast(pair, `${pack.id}/${mode} statusColors(${st}, pal)`);
        assert.deepEqual(pair, pal.status[st]);
      }

      assert.ok(Array.isArray(pal.spaceSwatches) && pal.spaceSwatches.length >= 5);
      for (let i = 0; i < pal.spaceSwatches.length; i++) {
        assertHexPairAndContrast(pal.spaceSwatches[i], `${pack.id}/${mode} spaceSwatches[${i}]`);
      }
      for (let i = 0; i < 20; i++) {
        assertHexPairAndContrast(spaceColors(`space-${i}`, pal, stableHash), `${pack.id}/${mode} space-${i}`);
      }
    }
  }

  // Safe CSS color validation (accepts hex + rgb/rgba, rejects javascript:/url()/expression())
  const baseLight = makePalette(false);
  const customPack: ThemePackShape = {
    schemaVersion: 1,
    id: "custom-safety",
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
          "line-pink": "rgba(37, 99, 235, 0.24)",
          "line-soft": "rgb(15, 23, 42)",
          "accent-soft": "url(https://evil.example.com/a.png)",
        },
        terminal: {},
      },
    },
  };
  const customPal = makePalette(false, customPack);
  assert.equal(customPal.page, baseLight.page);
  assert.equal(customPal.ink, "#123456FF");
  assert.equal(customPal.accentBorder, "rgba(37, 99, 235, 0.24)");
  assert.equal(customPal.lineSoft, "rgb(15, 23, 42)");
  assert.equal(customPal.accentContainer, baseLight.accentContainer);

  // Atomic switching across blush-pink -> minimal-white -> obsidian-slate -> tokyo-night
  const order = ["blush-pink", "minimal-white", "obsidian-slate", "tokyo-night"] as const;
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
    const seq = order.map((id) => ({ id, pal: makePalette(dark, builtinPack(id)) }));
    const leaks = dark ? blushDarkLeaks : blushLightLeaks;
    assert.equal(new Set(seq.map((x) => x.pal.primary)).size, 4);
    assert.equal(new Set(seq.map((x) => x.pal.page)).size, 4);
    assert.equal(new Set(seq.map((x) => x.pal.accentContainer)).size, 4);
    assert.equal(new Set(seq.map((x) => x.pal.accentBorder)).size, 4);
    assert.equal(new Set(seq.map((x) => x.pal.segmentedTrack)).size, 4);
    assert.equal(new Set(seq.map((x) => JSON.stringify(x.pal.status))).size, 4);
    assert.equal(new Set(seq.map((x) => JSON.stringify(x.pal.spaceSwatches))).size, 4);
    if (dark) {
      assert.equal(new Set(seq.map((x) => x.pal.surface)).size, 4);
      assert.equal(new Set(seq.map((x) => x.pal.termBg)).size, 4);
    } else {
      assert.equal(new Set(seq.map((x) => x.pal.surface2)).size, 4);
      assert.ok(seq[3]!.pal.termBg !== seq[0]!.pal.termBg);
    }
    for (const item of seq.slice(1)) {
      for (const entry of collectStrings(item.pal, item.id)) {
        assert.equal(
          leaks.has(entry.value.trim().toLowerCase()),
          false,
          `${item.id} leaked blush-pink token ${entry.value} at ${entry.path}`,
        );
      }
    }
  }
});

test("B-MTH-03: zero hardcoded legacy Sakura Pink / Plum Purple chrome and zero brand.* UI refs outside Mascot.tsx", () => {
  const files = [
    ...walkTsFiles(pathMod.join(REPO_ROOT, "apps/mobile/src/components")),
    ...walkTsFiles(pathMod.join(REPO_ROOT, "apps/mobile/src/app")),
  ];
  assert.ok(files.length > 20);

  const hexViolations: string[] = [];
  const brandViolations: string[] = [];
  const brandRefRe = /\bbrand\.(pink|blush|plum|lavender|pinkContainer|pinkPressed)\b/g;

  for (const absPath of files) {
    const relPath = pathMod.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
    const code = stripJsCommentsPreserveStrings(readFileSync(absPath, "utf8"));
    const lines = code.split("\n");
    const isMascot = relPath === "apps/mobile/src/components/Mascot.tsx";

    for (let idx = 0; idx < lines.length; idx++) {
      const line = lines[idx]!;
      const lower = line.toLowerCase();
      for (const lit of FORBIDDEN_UI_SOURCE_LITERALS) {
        if (lower.includes(lit.toLowerCase())) {
          hexViolations.push(`${relPath}:${idx + 1} (${lit})`);
        }
      }
      if (!isMascot) {
        brandRefRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = brandRefRe.exec(line)) !== null) {
          brandViolations.push(`${relPath}:${idx + 1} (${m[0]})`);
        }
      }
    }
  }

  assert.deepEqual(hexViolations, [], `Legacy pink/plum chrome leaks:\n${hexViolations.slice(0, 25).join("\n")}`);
  assert.deepEqual(brandViolations, [], `Forbidden brand.* UI refs:\n${brandViolations.join("\n")}`);
});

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
    ...walkTsFiles(pathMod.join(REPO_ROOT, "apps/mobile/src/components")),
    ...walkTsFiles(pathMod.join(REPO_ROOT, "apps/mobile/src/app")),
  ];

  const badCallRe = /\b(?:statusColors|spaceColors)\s*\([^)]*\b[A-Za-z_$][\w$]*\.dark\b/g;
  const badCalls: string[] = [];

  for (const absPath of allUiFiles) {
    const relPath = pathMod.relative(REPO_ROOT, absPath).replaceAll("\\", "/");
    const lines = stripJsCommentsPreserveStrings(readFileSync(absPath, "utf8")).split("\n");
    for (let idx = 0; idx < lines.length; idx++) {
      badCallRe.lastIndex = 0;
      const m = badCallRe.exec(lines[idx]!);
      if (m) badCalls.push(`${relPath}:${idx + 1} -> ${m[0]}`);
    }
  }

  assert.deepEqual(badCalls, [], `Bare *.dark statusColors/spaceColors calls:\n${badCalls.join("\n")}`);

  for (const relPath of coreFiles) {
    const code = stripJsCommentsPreserveStrings(readFileSync(pathMod.join(REPO_ROOT, relPath), "utf8"));
    assert.ok(/\bstatusColors\s*\([^,]+,\s*p\s*\)/.test(code), `${relPath} must call statusColors(..., p)`);
  }
  const agentsCode = stripJsCommentsPreserveStrings(
    readFileSync(pathMod.join(REPO_ROOT, "apps/mobile/src/components/agents.tsx"), "utf8"),
  );
  assert.ok(/\bspaceColors\s*\([^,]+,\s*p\s*,/.test(agentsCode), "agents.tsx must call spaceColors(..., p, ...)");
});

test("B-MTH-05: theme-aware runColors(r, theme?), TermScreen, and detail.tsx terminal chrome meet WCAG >= 4.5", () => {
  const lightTheme = { bg: "#FFFFFF", fg: "#18181B" };
  const darkTheme = { bg: "#0B0C0F", fg: "#F4F4F5" };

  const lightPlain = runColorsThemed({}, lightTheme);
  assert.equal(lightPlain.bg, undefined);
  assert.equal(lightPlain.fg.toUpperCase(), "#18181B");
  assert.ok(contrast(lightPlain.fg, "#FFFFFF") >= 4.5);

  const lightInv = runColorsThemed({ inverse: true }, lightTheme);
  assert.equal(lightInv.bg?.toUpperCase(), "#18181B");
  assert.equal(lightInv.fg.toUpperCase(), "#FFFFFF");
  assert.ok(contrast(lightInv.fg, lightInv.bg!) >= 4.5);

  const lightDim = runColorsThemed({ dim: true }, lightTheme);
  assert.ok(contrast(lightDim.fg, "#FFFFFF") >= 4.5);

  for (let i = 0; i < ANSI16.length; i++) {
    const res = runColorsThemed({ fg: ANSI16[i] }, lightTheme);
    assert.ok(contrast(res.fg, "#FFFFFF") >= 4.5, `ANSI16[${i}] contrast on #FFFFFF < 4.5`);
  }

  const darkPlain = runColorsThemed({}, darkTheme);
  assert.equal(darkPlain.fg.toUpperCase(), "#F4F4F5");
  assert.ok(contrast(darkPlain.fg, "#0B0C0F") >= 4.5);

  const darkInv = runColorsThemed({ inverse: true }, darkTheme);
  assert.equal(darkInv.bg?.toUpperCase(), "#F4F4F5");
  assert.ok(contrast(darkInv.fg, darkInv.bg!) >= 4.5);

  // Single-arg backward compatibility
  const compat = runColors({});
  assert.equal(compat.fg.toUpperCase(), TERM_FG.toUpperCase());
  assert.equal(compat.bg, undefined);
  assert.ok(contrast(TERM_FG, TERM_BG) >= 4.5);

  // detail.tsx + termscreen.ts source & runtime contract
  const detailCode = stripJsCommentsPreserveStrings(
    readFileSync(pathMod.join(REPO_ROOT, "apps/mobile/src/components/detail.tsx"), "utf8"),
  );
  const termscreenCode = stripJsCommentsPreserveStrings(
    readFileSync(pathMod.join(REPO_ROOT, "apps/mobile/src/lib/termscreen.ts"), "utf8"),
  );

  for (const forbidden of ["TERM_BG", "TERM_FG", "#211B2C", "#2C2439", "#3A3148", "#CFC5DA", "#EDE6F3"]) {
    assert.equal(detailCode.toLowerCase().includes(forbidden.toLowerCase()), false, `detail.tsx still contains ${forbidden}`);
  }
  for (const token of ["p.termBg", "p.termFg", "p.termChrome", "p.termChromeInk", "p.termChromeMuted"]) {
    assert.ok(detailCode.includes(token), `detail.tsx must use ${token}`);
  }
  assert.ok(
    /\{\s*bg\s*:\s*p\.termBg\s*,\s*fg\s*:\s*p\.termFg\s*\}/.test(detailCode) ||
      /\{\s*fg\s*:\s*p\.termFg\s*,\s*bg\s*:\s*p\.termBg\s*\}/.test(detailCode),
    "detail.tsx must pass { bg: p.termBg, fg: p.termFg } to ANSI color resolution",
  );

  const detailCallsRunColors = /\brunColors\s*\([^)]*,/.test(detailCode);
  const termscreenForwardsTheme = /\brunColors\s*\([^,]+,\s*[^)]+\)/.test(termscreenCode);
  assert.ok(detailCallsRunColors || termscreenForwardsTheme);

  if (!detailCallsRunColors) {
    const scr = new TermScreen();
    scr.screen({ ansi: "hello\n\x1b[97mwhite\x1b[0m" });
    const viewFn = scr.view.bind(scr) as unknown as TermScreenViewFn;
    const vLight = viewFn(lightTheme);
    assert.ok(contrast(vLight.rows[0]!.row.runs[0]!.fg, "#FFFFFF") >= 4.5);
    assert.ok(contrast(vLight.rows[1]!.row.runs[0]!.fg, "#FFFFFF") >= 4.5);
    const vDark = viewFn(darkTheme);
    assert.ok(contrast(vDark.rows[0]!.row.runs[0]!.fg, "#0B0C0F") >= 4.5);
  }
});

test("B-MTH-06: settings.tsx ThemeTile appearance preview derives colors from active theme pack / Palette", () => {
  const settingsCode = stripJsCommentsPreserveStrings(
    readFileSync(pathMod.join(REPO_ROOT, "apps/mobile/src/app/(tabs)/settings.tsx"), "utf8"),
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
      `settings.tsx must not hardcode ${forbidden}`,
    );
  }

  const tileIdx = settingsCode.indexOf("function ThemeTile");
  assert.ok(tileIdx >= 0);
  const choiceIdx = settingsCode.indexOf("function ThemeChoice");
  const pickerIdx = settingsCode.indexOf("function ColorThemePickerRow");
  const appearanceSrc = `${choiceIdx >= 0 && pickerIdx > choiceIdx ? settingsCode.slice(choiceIdx, pickerIdx) : ""}\n${settingsCode.slice(tileIdx)}`;
  assert.ok(
    /(?:getActiveMobileThemePack|makePalette|activePack|preview\.light|preview\.dark|pack\.preview)/.test(
      appearanceSrc,
    ),
    "settings.tsx ThemeChoice / ThemeTile must derive preview tiles dynamically from active theme pack / makePalette",
  );
});
