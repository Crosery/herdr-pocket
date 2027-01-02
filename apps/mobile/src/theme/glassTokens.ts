/**
 * Pure Apple iOS 26 HIG Liquid Glass geometry, concentric corner radii,
 * and theme-aware glass surface tokens (Blush-Pink & Paper, Light & Dark,
 * native `UIGlassEffect` + graceful Android / older-iOS / Reduce-Transparency fallback).
 *
 * Strictly free of React Native runtime imports so production components and
 * deterministic Node unit tests share one single source of truth.
 */
import type { Palette } from "./tokens";

/** Standardized Apple iOS 26 HIG Liquid Glass dimensions & concentric radii (pt/dp). */
export const LIQUID_GLASS_METRICS = {
  /** Floating bottom pill tab bar outer height (aligned with `computeV3TabBarMetrics`). */
  tabCapsuleHeight: 60,
  /** Inner inset between outer tab capsule and active concentric selection pill. */
  tabCapsuleInnerPad: 4,
  /** Outer horizontal screen inset for the floating tab capsule. */
  tabCapsuleHorizontalInset: 16,
  /** Maximum pill width on large phones / tablets so tabs stay comfortably grouped. */
  tabCapsuleMaxWidth: 420,
  /** Active concentric pill height inside the floating tab capsule (`60 - 4*2 = 52`). */
  tabActivePillHeight: 50,
  /** Circular glass topbar / stack-header control visual diameter (`40 + 4*2 hitSlop = 48`). */
  headerControlSize: 40,
  /** Optical grouping spacing for adjacent circular controls inside `GlassContainer`. */
  headerContainerSpacing: 8,
  /** Continuous squircle outer radius for the floating chat composer shell. */
  composerOuterRadius: 26,
  /** Padding inside composer shell so inner controls stay concentric (`26 - 8 = 18`). */
  composerInnerPad: 8,
  /** Continuous top corner radius for modal sheets & `formSheet` detents. */
  sheetCornerRadius: 28,
  /** Sheet drag grabber pill dimensions. */
  sheetGrabberWidth: 36,
  sheetGrabberHeight: 4,
  /** Full capsule pill radius. */
  pillRadius: 999,
} as const;

export type LiquidGlassVariant = "chrome" | "control" | "composer" | "capsule" | "sheet";
export type LiquidGlassEffectStyle = "regular" | "clear" | "none";
export type LiquidGlassColorScheme = "auto" | "light" | "dark";

export interface LiquidGlassResolveInput {
  readonly variant: LiquidGlassVariant;
  readonly nativeGlassAvailable: boolean;
  readonly reduceTransparency: boolean;
  readonly active?: boolean;
  readonly pressed?: boolean;
}

export interface LiquidGlassResolvedSurface {
  /** True only when running on iOS 26+ with `UIGlassEffect` available and Reduce Transparency off. */
  readonly useNativeGlass: boolean;
  readonly glassEffectStyle: LiquidGlassEffectStyle;
  readonly colorScheme: "light" | "dark";
  /** Subtle tint passed to `UIGlassEffect.tintColor` (always low-alpha so live refraction stays clear). */
  readonly tintColor: string | undefined;
  /** Container background color: transparent when native glass renders; translucent or solid on fallback. */
  readonly backgroundColor: string;
  /** Crisp border color for fallback or active focus states. */
  readonly borderColor: string;
  readonly borderWidth: number;
  /** Subtle top-edge specular rim rendered on non-native frosted fallbacks (`"transparent"` when reduced). */
  readonly specularTopColor: string;
  readonly shadowColor: string;
  readonly shadowOpacity: number;
  readonly shadowRadius: number;
  readonly shadowOffsetY: number;
  readonly elevation: number;
}

/**
 * Computes concentric inner corner radius per Apple iOS 26 HIG (`R_inner = max(8, R_outer - pad)`).
 * Preserves full capsule (`>= 999`) for circular/pill shells.
 */
export function computeConcentricRadius(outerRadius: number, padding: number): number {
  const outer = Number.isFinite(outerRadius) ? Math.max(0, outerRadius) : 0;
  const pad = Number.isFinite(padding) ? Math.max(0, padding) : 0;
  if (outer >= LIQUID_GLASS_METRICS.pillRadius) return LIQUID_GLASS_METRICS.pillRadius;
  return Math.max(8, Math.round(outer - pad));
}

function parseHexRgb(hex: string | undefined): [number, number, number] | null {
  if (typeof hex !== "string") return null;
  const s = hex.trim();
  if (!/^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(s)) return null;
  return [
    Number.parseInt(s.slice(1, 3), 16),
    Number.parseInt(s.slice(3, 5), 16),
    Number.parseInt(s.slice(5, 7), 16),
  ];
}

function hexWithAlpha(hex: string, alpha: number, fallback: string): string {
  const rgb = parseHexRgb(hex);
  if (!rgb) return fallback;
  const a = Math.max(0, Math.min(1, alpha));
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${Number(a.toFixed(3))})`;
}

/**
 * Detects whether the active theme palette has a warm rose/blush tint (e.g. `blush-pink`)
 * vs neutral paper/charcoal (`minimal-white`) so Liquid Glass tinting harmonizes automatically
 * with any built-in or user-installed theme pack.
 */
export function detectWarmPinkPalette(
  p: Pick<Palette, "primary" | "accentText" | "accentContainer" | "pageTop">,
): boolean {
  const probes = [p.primary, p.accentText, p.accentContainer, p.pageTop];
  for (const hex of probes) {
    const rgb = parseHexRgb(hex);
    if (!rgb) continue;
    const [r, g, b] = rgb;
    // Distinct warm pink/rose chroma: red leads green cleanly while blue stays elevated (unlike amber/orange).
    if (r - g >= 24 && b >= g + 4 && r >= 165) return true;
  }
  return false;
}

/**
 * Resolves native iOS 26 `UIGlassEffect` props and deterministic cross-platform
 * fallback styling from the active `Palette`, accessibility flags, and control state.
 */
export function resolveLiquidGlassStyle(
  p: Palette,
  input: LiquidGlassResolveInput,
): LiquidGlassResolvedSurface {
  const colorScheme: "light" | "dark" = p.dark ? "dark" : "light";
  const warmPink = detectWarmPinkPalette(p);
  const useNativeGlass = Boolean(input.nativeGlassAvailable && !input.reduceTransparency);

  // Subtle native tint preserves live lensing while reflecting Blush-Pink or Paper identity.
  let tintColor: string | undefined;
  if (input.active) {
    tintColor = hexWithAlpha(
      p.accentContainer,
      p.dark ? 0.34 : 0.44,
      p.dark ? "rgba(244, 114, 182, 0.24)" : "rgba(255, 227, 236, 0.42)",
    );
  } else if (input.variant === "chrome") {
    tintColor = p.dark
      ? warmPink
        ? "rgba(42, 28, 38, 0.24)"
        : "rgba(26, 28, 32, 0.24)"
      : warmPink
        ? "rgba(255, 240, 247, 0.26)"
        : "rgba(255, 255, 255, 0.22)";
  } else if (input.variant === "composer" || input.variant === "sheet") {
    tintColor = p.dark
      ? warmPink
        ? "rgba(38, 28, 38, 0.32)"
        : "rgba(24, 26, 30, 0.32)"
      : warmPink
        ? "rgba(255, 245, 249, 0.36)"
        : "rgba(255, 255, 255, 0.32)";
  } else {
    tintColor = p.dark
      ? warmPink
        ? "rgba(46, 32, 44, 0.20)"
        : "rgba(30, 32, 36, 0.20)"
      : warmPink
        ? "rgba(255, 244, 248, 0.22)"
        : "rgba(255, 255, 255, 0.18)";
  }

  // Fallback surface: strictly opaque under Reduce Transparency; translucent frosted otherwise.
  let fallbackBg: string;
  if (input.reduceTransparency) {
    fallbackBg = input.pressed
      ? p.surface3
      : input.active
        ? p.accentContainer
        : p.surface;
  } else if (input.active) {
    fallbackBg = hexWithAlpha(
      input.pressed ? p.accentPressed : p.accentContainer,
      p.dark ? 0.88 : 0.92,
      p.accentContainer,
    );
  } else {
    const baseHex = input.pressed ? p.surface3 : p.surface;
    const alpha =
      input.variant === "chrome"
        ? p.dark ? 0.86 : 0.88
        : input.variant === "composer" || input.variant === "sheet"
          ? p.dark ? 0.92 : 0.94
          : p.dark ? 0.82 : 0.86;
    fallbackBg = hexWithAlpha(baseHex, alpha, baseHex);
  }

  const borderColor = input.reduceTransparency
    ? input.active ? p.accentBorder : p.divider
    : input.active
      ? p.accentBorder
      : p.dark
        ? warmPink
          ? "rgba(255, 196, 220, 0.16)"
          : "rgba(255, 255, 255, 0.13)"
        : warmPink
          ? "rgba(255, 126, 168, 0.22)"
          : p.divider;

  const specularTopColor =
    useNativeGlass || input.reduceTransparency
      ? "transparent"
      : p.dark
        ? "rgba(255, 255, 255, 0.14)"
        : "rgba(255, 255, 255, 0.78)";

  const shadowProfile =
    input.variant === "chrome"
      ? { opacity: p.dark ? 0.38 : 0.12, radius: 18, offsetY: 6, elevation: p.dark ? 2 : 5 }
      : input.variant === "composer"
        ? { opacity: p.dark ? 0.26 : 0.09, radius: 14, offsetY: 4, elevation: p.dark ? 1 : 3 }
        : input.variant === "capsule"
          ? { opacity: p.dark ? 0.32 : 0.13, radius: 14, offsetY: 5, elevation: p.dark ? 1 : 4 }
          : { opacity: p.dark ? 0.20 : 0.06, radius: 8, offsetY: 2, elevation: p.dark ? 0 : 2 };

  return {
    useNativeGlass,
    glassEffectStyle: "regular",
    colorScheme,
    tintColor,
    backgroundColor: useNativeGlass ? "transparent" : fallbackBg,
    borderColor: useNativeGlass ? "transparent" : borderColor,
    borderWidth: useNativeGlass ? 0 : 1,
    specularTopColor,
    shadowColor: p.shadow,
    shadowOpacity: shadowProfile.opacity,
    shadowRadius: shadowProfile.radius,
    shadowOffsetY: shadowProfile.offsetY,
    elevation: shadowProfile.elevation,
  };
}
