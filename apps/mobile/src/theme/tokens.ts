import type { AgentStatus } from "@herdr-pocket/protocol";
import { contrast, ensureReadable } from "../lib/ansi";
import type { MobileThemePackV1 } from "../lib/extensions";

let glideEasing: (t: number) => number = (t: number) => t;
try {
  if (typeof require === "function") {
    const mod = require("react-native-reanimated") as { Easing?: { bezier?: (x1: number, y1: number, x2: number, y2: number) => (t: number) => number } };
    if (typeof mod?.Easing?.bezier === "function") glideEasing = mod.Easing.bezier(0.32, 0.72, 0, 1);
  }
} catch {
  // Node ESM test harnesses without native Reanimated use linear fallback.
}

/** Spacing scale (dp). */
export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, xxxl: 32 } as const;

/** Corner radii: cards 20, composer/sheets 28, chips/buttons pill. */
export const radius = { xs: 8, sm: 12, md: 16, card: 20, xl: 28, pill: 999 } as const;

export const motion = {
  press: 90,
  quick: 160,
  standard: 240,
  breathe: 2400,
  glide: glideEasing,
} as const;

export const fonts = {
  cute: "ZCOOLKuaiLe_400Regular",
  body: "Nunito_400Regular",
  bodySemi: "Nunito_600SemiBold",
  bodyBold: "Nunito_700Bold",
  mono: "MapleMono-Regular",
  monoBold: "MapleMono-Bold",
  monoSymbols: "PocketTermSymbols",
} as const;

/** Brand colours shared by light and dark (decorative illustration fills for Mascot only). */
export const brand = {
  pink: "#FF7EA8",
  pinkPressed: "#EE5F8E",
  pinkContainer: "#FFE3EC",
  lavender: "#C9B6F7",
  lavenderContainer: "#F1EBFF",
  blush: "#FFB3C8",
  plum: "#4A3B5C",
  white: "#FFFFFF",
} as const;

export interface ColorPair {
  fg: string;
  bg: string;
}

export type SyntaxPalette = {
  comment: string;
  keyword: string;
  string: string;
  number: string;
  boolean: string;
  type: string;
  fn: string;
  prop: string;
  property: string;
  operator: string;
  tag: string;
  attr: string;
  var: string;
  punct: string;
  punctuation: string;
};

export interface Palette {
  dark: boolean;
  pageTop: string;
  pageBottom: string;
  page: string;
  surface: string; // cards
  surface2: string; // nested / inputs
  surface3: string; // tinted chips, pressed
  ink: string;
  muted: string;
  faint: string;
  divider: string;
  lineSoft: string;
  /** Primary button fill + its label colour (AA). */
  primary: string;
  primaryPressed: string;
  onPrimary: string;
  /** Accent colour used for text/icons on surface containers (AA). */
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
  dusk: string; // reasoning / planning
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
  syntax: SyntaxPalette;
  /** Monochrome semantic status dots & WCAG-AA readable labels on `surface`. */
  almaDotBlocked: string;
  almaDotWorking: string;
  almaDotDone: string;
  almaBlockedText: string;
  almaDoneText: string;
  almaWorkingText: string;
}

const HEX6_RE = /^#[0-9a-fA-F]{6}$/;
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/;
const RGB_OR_RGBA_RE =
  /^rgba?\(\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)\s*,\s*(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\s*,\s*(?:0(?:\.\d+)?|1(?:\.0+)?|\.\d+))?\s*\)$/;

function isHexColor(v: unknown): v is string {
  return typeof v === "string" && HEX_COLOR_RE.test(v.trim());
}

function isCssColor(v: unknown): v is string {
  if (typeof v !== "string") return false;
  const s = v.trim();
  return HEX_COLOR_RE.test(s) || RGB_OR_RGBA_RE.test(s);
}

function toHex6(color: string, fallback: string): string {
  const s = color.trim();
  if (HEX6_RE.test(s)) return s;
  if (HEX_COLOR_RE.test(s)) return s.slice(0, 7);
  return fallback;
}

function mixHex(a: string, b: string, weightB: number): string {
  const ha = toHex6(a, "#000000");
  const hb = toHex6(b, "#FFFFFF");
  const t = Math.max(0, Math.min(1, weightB));
  const r = Math.round(parseInt(ha.slice(1, 3), 16) * (1 - t) + parseInt(hb.slice(1, 3), 16) * t);
  const g = Math.round(parseInt(ha.slice(3, 5), 16) * (1 - t) + parseInt(hb.slice(3, 5), 16) * t);
  const bl = Math.round(parseInt(ha.slice(5, 7), 16) * (1 - t) + parseInt(hb.slice(5, 7), 16) * t);
  const h = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0").toUpperCase();
  return `#${h(r)}${h(g)}${h(bl)}`;
}

function guardedPair(fg: string, bg: string, effectiveDark: boolean): ColorPair {
  const bg6 = toHex6(bg, effectiveDark ? "#1E2027" : "#F4F4F5");
  const fg6 = toHex6(fg, effectiveDark ? "#F4F4F5" : "#18181B");
  return { fg: ensureReadable(fg6, bg6), bg: bg6 };
}

export function makePalette(dark: boolean, pack?: MobileThemePackV1 | null): Palette {
  const mode = pack
    ? pack.variants[dark ? "dark" : "light"]
      ? dark
        ? "dark"
        : "light"
      : pack.variants[pack.defaultMode]
        ? pack.defaultMode
        : pack.variants.light
          ? "light"
          : "dark"
    : dark
      ? "dark"
      : "light";
  const effectiveDark = mode === "dark";
  const t = pack?.variants[mode]?.tokens;

  const pickHex = (key: string, fallback: string): string => {
    const v = t?.[key];
    return isHexColor(v) ? v.trim() : fallback;
  };
  const pickCss = (key: string, fallback: string): string => {
    const v = t?.[key];
    return isCssColor(v) ? v.trim() : fallback;
  };

  // Base fallback defaults match PC `minimal-white` 1:1 in both light and dark modes.
  const page = pickHex("page", effectiveDark ? "#0E0F12" : "#FFFFFF");
  const pageTop = pickHex("page-top", pickHex("page", effectiveDark ? "#111216" : "#FFFFFF"));
  const pageBottom = pickHex("page-bottom", pickHex("page", effectiveDark ? "#0E0F12" : "#FFFFFF"));
  const surface = pickHex("surface", effectiveDark ? "#16171C" : "#FFFFFF");
  const surface2 = pickHex("surface-2", effectiveDark ? "#1E2027" : "#F8F9FA");
  const surface3 = pickHex("surface-3", effectiveDark ? "#272932" : "#F1F3F5");
  const ink = pickHex("ink", effectiveDark ? "#F4F5F8" : "#111214");
  const muted = pickHex("muted", effectiveDark ? "#A1A6B2" : "#686D78");
  const surface2Hex6 = toHex6(surface2, effectiveDark ? "#1E2027" : "#F8F9FA");
  const rawFaint = pickHex("faint", effectiveDark ? "#9CA3AF" : "#71717A");
  const faint = effectiveDark && contrast(rawFaint, surface2Hex6) < 4.5 ? ensureReadable("#9CA3AF", surface2Hex6) : rawFaint;
  const divider = pickHex("divider", effectiveDark ? "#2A2D37" : "#E5E7EB");
  const lineSoft = pickCss("line-soft", effectiveDark ? "rgba(244, 244, 245, 0.09)" : "rgba(15, 23, 42, 0.08)");
  const primary = pickHex("primary", effectiveDark ? "#E4E4E7" : "#18181B");
  const primaryPressed = pickHex("primary-hover", pickHex("primary", effectiveDark ? "#FFFFFF" : "#27272A"));
  const onPrimary = pickHex("on-primary", effectiveDark ? "#0E0F12" : "#FFFFFF");
  const accentText = pickHex("accent-text", effectiveDark ? "#93C5FD" : "#1D4ED8");
  const accentContainer = pickHex("accent-soft", effectiveDark ? "#1E293B" : "#EFF6FF");
  const accentBorder = pickCss("line-pink", effectiveDark ? "rgba(96, 165, 250, 0.28)" : "rgba(37, 99, 235, 0.24)");
  const accentPressed = mixHex(accentContainer, accentText, effectiveDark ? 0.22 : 0.14);
  const lavender = pickHex("lav", effectiveDark ? "#818CF8" : "#6366F1");
  const lavenderContainer = pickHex("lav-soft", effectiveDark ? "#1E1B4B" : "#EEF2FF");
  const onLavender = ink;
  const mint = pickHex("mint-text", effectiveDark ? "#7DDBC0" : "#15803D");
  const mintContainer = pickHex("mint-soft", effectiveDark ? "#1B352F" : "#DCFCE7");
  const idle = pickHex("idle-text", effectiveDark ? "#A1A1AA" : "#52525B");
  const idleContainer = pickHex("idle-soft", effectiveDark ? "#1E2027" : "#F4F4F5");
  const bubble = accentContainer;
  const glass = surface;
  const shadow = effectiveDark ? "#000000" : ink;
  const error = pickHex("blush-text", effectiveDark ? "#FFA3AF" : "#B91C1C");
  const errorContainer = pickHex("blush-soft", effectiveDark ? "#402329" : "#FEE2E2");
  const errorPressed = mixHex(errorContainer, error, effectiveDark ? 0.22 : 0.14);
  const errorBorder = mixHex(errorContainer, error, effectiveDark ? 0.34 : 0.28);
  const sky = pickHex("sky-text", effectiveDark ? "#8AD4F5" : "#0369A1");
  const skyContainer = pickHex("sky-soft", effectiveDark ? "#1C3240" : "#E0F2FE");
  const warn = pickHex("warn-text", effectiveDark ? "#FFD089" : "#A16207");
  const warnContainer = pickHex("warn-soft", effectiveDark ? "#3B2D14" : "#FEF9C3");
  const dusk = pickHex("lav-text", effectiveDark ? "#A5B4FC" : "#4338CA");
  const duskContainer = lavenderContainer;

  const segmentedTrack = surface3;
  const sheetHandle = divider;
  const scrim = effectiveDark ? "rgba(0, 0, 0, 0.56)" : "rgba(15, 23, 42, 0.36)";

  const termBg = pickHex("tp-term-bg", effectiveDark ? "#0B0C0F" : "#FFFFFF");
  const termFg = pickHex("tp-term-fg", effectiveDark ? "#F4F4F5" : "#18181B");
  const termChrome = surface2;
  const termChromeBorder = divider;
  const termChromeInk = ensureReadable(toHex6(termFg, effectiveDark ? "#F4F4F5" : "#18181B"), toHex6(termChrome, effectiveDark ? "#1E2027" : "#F8F9FA"));
  const termChromeMuted = ensureReadable(toHex6(muted, effectiveDark ? "#A1A1AA" : "#52525B"), toHex6(termChrome, effectiveDark ? "#1E2027" : "#F8F9FA"));

  const status: Record<AgentStatus, ColorPair> = {
    blocked: guardedPair(error, errorContainer, effectiveDark),
    working: guardedPair(mint, mintContainer, effectiveDark),
    done: guardedPair(dusk, lavenderContainer, effectiveDark),
    idle: guardedPair(idle, idleContainer, effectiveDark),
    unknown: guardedPair(idle, idleContainer, effectiveDark),
  };

  const spaceSwatches: readonly ColorPair[] = [
    guardedPair(accentText, accentContainer, effectiveDark),
    guardedPair(dusk, lavenderContainer, effectiveDark),
    guardedPair(mint, mintContainer, effectiveDark),
    guardedPair(error, errorContainer, effectiveDark),
    guardedPair(idle, idleContainer, effectiveDark),
  ];

  const synNumber = pickHex("syn-number", effectiveDark ? "#F8C078" : "#A65200");
  const synProp = pickHex("syn-prop", effectiveDark ? "#7CE0E8" : "#0E6B74");
  const synPunct = pickHex("syn-punct", effectiveDark ? "#A1A1AA" : "#52525B");
  const rawSynComment = pickHex("syn-comment", effectiveDark ? "#94A3B8" : "#71717A");
  const synComment = effectiveDark && contrast(rawSynComment, surface2Hex6) < 4.5 ? ensureReadable("#94A3B8", surface2Hex6) : rawSynComment;
  const syntax: SyntaxPalette = {
    comment: synComment,
    keyword: pickHex("syn-keyword", effectiveDark ? "#93C5FD" : "#1D4ED8"),
    string: pickHex("syn-string", effectiveDark ? "#7EE2B8" : "#157347"),
    number: synNumber,
    boolean: synNumber,
    type: pickHex("syn-type", effectiveDark ? "#A5B4FC" : "#4338CA"),
    fn: pickHex("syn-fn", effectiveDark ? "#82CFFF" : "#1A5FB4"),
    prop: synProp,
    property: synProp,
    operator: pickHex("syn-operator", effectiveDark ? "#93C5FD" : "#1D4ED8"),
    tag: pickHex("syn-tag", effectiveDark ? "#FF8FB3" : "#B42352"),
    attr: pickHex("syn-attr", effectiveDark ? "#A5B4FC" : "#4338CA"),
    var: pickHex("syn-var", effectiveDark ? "#FFCA80" : "#9A4D00"),
    punct: synPunct,
    punctuation: synPunct,
  };

  const surfaceHex6 = toHex6(surface, effectiveDark ? "#16171C" : "#FFFFFF");
  const almaDotBlocked = effectiveDark ? "#F59E0B" : "#D97706";
  const almaDotWorking = effectiveDark ? "#818CF8" : "#4F46E5";
  const almaDotDone = effectiveDark ? "#10B981" : "#059669";
  const almaBlockedText = ensureReadable(effectiveDark ? "#FBBF24" : "#B45309", surfaceHex6);
  const almaDoneText = ensureReadable(effectiveDark ? "#34D399" : "#047857", surfaceHex6);
  const almaWorkingText = ensureReadable(effectiveDark ? "#A5B4FC" : "#4338CA", surfaceHex6);

  return {
    dark: effectiveDark,
    pageTop,
    pageBottom,
    page,
    surface,
    surface2,
    surface3,
    ink,
    muted,
    faint,
    divider,
    lineSoft,
    primary,
    primaryPressed,
    onPrimary,
    accentText,
    accentContainer,
    accentBorder,
    accentPressed,
    lavender,
    lavenderContainer,
    onLavender,
    mint,
    mintContainer,
    idle,
    idleContainer,
    bubble,
    glass,
    shadow,
    error,
    errorContainer,
    errorPressed,
    errorBorder,
    sky,
    skyContainer,
    warn,
    warnContainer,
    dusk,
    duskContainer,
    segmentedTrack,
    sheetHandle,
    scrim,
    termBg,
    termFg,
    termChrome,
    termChromeBorder,
    termChromeInk,
    termChromeMuted,
    status,
    spaceSwatches,
    syntax,
    almaDotBlocked,
    almaDotWorking,
    almaDotDone,
    almaBlockedText,
    almaDoneText,
    almaWorkingText,
  };
}

let cachedLightBase: Palette | null = null;
let cachedDarkBase: Palette | null = null;
function fallbackPalette(dark: boolean): Palette {
  if (dark) return (cachedDarkBase ??= makePalette(true));
  return (cachedLightBase ??= makePalette(false));
}

/** Status: always colour + text + tinted background (WCAG >= 4.5:1 guaranteed by Palette). */
export function statusColors(status: AgentStatus, theme: boolean | Palette): ColorPair {
  const pal = typeof theme === "boolean" ? fallbackPalette(theme) : theme;
  return pal.status[status];
}

export const statusLabel: Record<AgentStatus, string> = {
  blocked: "需要你",
  working: "工作中",
  done: "已完成",
  idle: "空闲",
  unknown: "未知",
};

/** Effective status taking active child subagents into account (`errored`/`blocked` always take priority). */
export function effectiveAgentStatus(a: { status: AgentStatus; errored?: boolean; subagentsWorking?: number }): AgentStatus {
  if (a.errored || a.status === "blocked") return "blocked";
  if (a.status === "working" || (a.subagentsWorking ?? 0) > 0) return "working";
  return a.status;
}

/** The word on an agent's status chip: an error says so, then active subagents on an idle/done parent. */
export function agentStatusLabel(a: { status: AgentStatus; errored?: boolean; subagentsWorking?: number }): string {
  if (a.errored) return "出错了";
  if (
    (a.status === "done" || a.status === "idle" || a.status === "unknown") &&
    (a.subagentsWorking ?? 0) > 0
  ) {
    return "子任务中";
  }
  return statusLabel[a.status];
}

/** Space swatches derived from the active theme Palette (all fg/bg pairs >= 4.5:1). */
export function spaceColors(
  name: string,
  theme: boolean | Palette,
  hash: (s: string) => number,
): ColorPair {
  const pal = typeof theme === "boolean" ? fallbackPalette(theme) : theme;
  const set = pal.spaceSwatches;
  return set[Math.abs(hash(name)) % set.length]!;
}
