import { Easing } from "react-native-reanimated";
import type { AgentStatus } from "@herdr-pocket/protocol";
import type { MobileThemePackV1 } from "../lib/extensions";

/** Spacing scale (dp). */
export const space = { xxs: 2, xs: 4, sm: 8, md: 12, lg: 16, xl: 20, xxl: 24, xxxl: 32 } as const;

/** Corner radii: cards 20, composer/sheets 28, chips/buttons pill. */
export const radius = { xs: 8, sm: 12, md: 16, card: 20, xl: 28, pill: 999 } as const;

export const motion = {
  press: 90,
  quick: 160,
  standard: 240,
  breathe: 2400,
  glide: Easing.bezier(0.32, 0.72, 0, 1),
} as const;

export const fonts = {
  cute: "ZCOOLKuaiLe_400Regular",
  body: "Nunito_400Regular",
  bodySemi: "Nunito_600SemiBold",
  bodyBold: "Nunito_700Bold",
  mono: "MapleMono-Regular",
  monoBold: "MapleMono-Bold",
} as const;

/** Brand colours shared by light and dark (decorative fills, never small text on white). */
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
  /** Primary button fill + its label colour (AA). */
  primary: string;
  primaryPressed: string;
  onPrimary: string;
  /** Pink used for text/icons on light surfaces (AA). */
  accentText: string;
  accentContainer: string;
  lavender: string;
  lavenderContainer: string;
  onLavender: string;
  bubble: string;
  glass: string;
  shadow: string;
  error: string;
  errorContainer: string;
  sky: string;
  skyContainer: string;
  warn: string;
  warnContainer: string;
  dusk: string; // reasoning / planning
  duskContainer: string;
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
  const base: Palette = effectiveDark
    ? {
        dark: true,
        pageTop: "#111216",
        pageBottom: "#0B0C0F",
        page: "#0E0F12",
        surface: "#16171C",
        surface2: "#1E2027",
        surface3: "#272A33",
        ink: "#F4F5F7",
        muted: "#A6ADBB",
        faint: "#788091",
        divider: "#2A2D36",
        primary: "#E4E4E7",
        primaryPressed: "#FFFFFF",
        onPrimary: "#0E0F12",
        accentText: "#93C5FD",
        accentContainer: "#1B283C",
        lavender: "#A78BFA",
        lavenderContainer: "#27223B",
        onLavender: "#F4F5F7",
        bubble: "#1B283C",
        glass: "#16171C",
        shadow: "#000000",
        error: "#FDA4AF",
        errorContainer: "#3E1F27",
        sky: "#7DD3FC",
        skyContainer: "#152D3B",
        warn: "#FCD34D",
        warnContainer: "#382C16",
        dusk: "#C4B5FD",
        duskContainer: "#27223B",
      }
    : {
        dark: false,
        pageTop: "#FFFFFF",
        pageBottom: "#F8F9FB",
        page: "#FFFFFF",
        surface: "#FFFFFF",
        surface2: "#F6F7F9",
        surface3: "#ECEEF2",
        ink: "#111827",
        muted: "#4B5563",
        faint: "#6B7280",
        divider: "#E5E7EB",
        primary: "#18181B",
        primaryPressed: "#27272A",
        onPrimary: "#FFFFFF",
        accentText: "#1D4ED8",
        accentContainer: "#EFF6FF",
        lavender: "#7C3AED",
        lavenderContainer: "#F3E8FF",
        onLavender: "#111827",
        bubble: "#EFF6FF",
        glass: "#FFFFFF",
        shadow: "#0F172A",
        error: "#DC2626",
        errorContainer: "#FEF2F2",
        sky: "#0369A1",
        skyContainer: "#F0F9FF",
        warn: "#B45309",
        warnContainer: "#FFFBEB",
        dusk: "#6D28D9",
        duskContainer: "#F5F3FF",
      };

  const t = pack?.variants[mode]?.tokens;
  if (!t) return base;
  const pick = (key: string, fallback: string) => {
    const v = t[key];
    return typeof v === "string" && /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$/.test(v.trim()) ? v.trim() : fallback;
  };
  return {
    dark: effectiveDark,
    pageTop: pick("page-top", pick("page", base.pageTop)),
    pageBottom: pick("page-bottom", pick("page", base.pageBottom)),
    page: pick("page", base.page),
    surface: pick("surface", base.surface),
    surface2: pick("surface-2", base.surface2),
    surface3: pick("surface-3", base.surface3),
    ink: pick("ink", base.ink),
    muted: pick("muted", base.muted),
    faint: pick("faint", base.faint),
    divider: pick("divider", base.divider),
    primary: pick("primary", base.primary),
    primaryPressed: pick("primary-hover", pick("primary", base.primaryPressed)),
    onPrimary: pick("on-primary", base.onPrimary),
    accentText: pick("accent-text", base.accentText),
    accentContainer: pick("accent-soft", base.accentContainer),
    lavender: pick("lav", base.lavender),
    lavenderContainer: pick("lav-soft", base.lavenderContainer),
    onLavender: pick("ink", base.onLavender),
    bubble: pick("accent-soft", base.bubble),
    glass: pick("surface", base.glass),
    shadow: effectiveDark ? "#000000" : pick("ink", base.shadow),
    error: pick("blush-text", base.error),
    errorContainer: pick("blush-soft", base.errorContainer),
    sky: pick("sky-text", base.sky),
    skyContainer: pick("sky-soft", base.skyContainer),
    warn: pick("warn-text", base.warn),
    warnContainer: pick("warn-soft", base.warnContainer),
    dusk: pick("lav-text", base.dusk),
    duskContainer: pick("lav-soft", base.duskContainer),
  };
}

/** Status: always colour + text + tinted background. Light shades darkened for ≥4.5:1. */
export function statusColors(status: AgentStatus, dark: boolean): { fg: string; bg: string } {
  const light: Record<AgentStatus, { fg: string; bg: string }> = {
    blocked: { fg: "#B83A52", bg: "#FFE6E9" },
    working: { fg: "#177861", bg: "#DDF5EE" },
    done: { fg: "#6E51D2", bg: "#EEE8FF" },
    idle: { fg: "#716782", bg: "#F2EFF5" },
    unknown: { fg: "#716782", bg: "#F2EFF5" },
  };
  const night: Record<AgentStatus, { fg: string; bg: string }> = {
    blocked: { fg: "#FFA3AF", bg: "#45262C" },
    working: { fg: "#7DDBC0", bg: "#1F3A33" },
    done: { fg: "#C7B6FF", bg: "#332B4D" },
    idle: { fg: "#BDB3CC", bg: "#2E2936" },
    unknown: { fg: "#BDB3CC", bg: "#2E2936" },
  };
  return (dark ? night : light)[status];
}

export const statusLabel: Record<AgentStatus, string> = {
  blocked: "需要你",
  working: "工作中",
  done: "已完成",
  idle: "空闲",
  unknown: "未知",
};

/** The word on an agent's status chip: an error says so, though its status is `blocked`. */
export function agentStatusLabel(a: { status: AgentStatus; errored?: boolean }): string {
  return a.errored ? "出错了" : statusLabel[a.status];
}

/** Space swatches, reusing the status/accent pairs (all fg/bg pairs already ≥4.5:1). */
export function spaceColors(name: string, dark: boolean, hash: (s: string) => number): { fg: string; bg: string } {
  const light = [
    { fg: "#B8336A", bg: "#FFE3EC" },
    { fg: "#6E51D2", bg: "#EEE8FF" },
    { fg: "#177861", bg: "#DDF5EE" },
    { fg: "#B83A52", bg: "#FFE6E9" },
    { fg: "#716782", bg: "#F2EFF5" },
  ];
  const night = [
    { fg: "#FF9DBD", bg: "#4A2B3A" },
    { fg: "#C7B6FF", bg: "#332B4D" },
    { fg: "#7DDBC0", bg: "#1F3A33" },
    { fg: "#FFA3AF", bg: "#45262C" },
    { fg: "#BDB3CC", bg: "#2E2936" },
  ];
  const set = dark ? night : light;
  return set[hash(name) % set.length]!;
}
