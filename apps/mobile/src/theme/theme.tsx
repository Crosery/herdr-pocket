import * as React from "react";
import { createContext, useContext, useEffect, useMemo, type ReactNode } from "react";
import * as RN from "react-native";
import * as Paper from "react-native-paper";
import type { MD3Theme } from "react-native-paper";
import type { MD3Type } from "react-native-paper/lib/typescript/types";
import { phoneTheme } from "../lib/phoneAppearance";
import * as storeMod from "../lib/store";
import { getActiveMobileThemePack, MOBILE_BUILTIN_THEMES, useExtensions } from "../lib/extensions";
import { fonts, makePalette, type Palette } from "./tokens";

const PaletteContext = createContext<Palette>(makePalette(false, MOBILE_BUILTIN_THEMES[0] ?? null));

export function usePalette(): Palette {
  return useContext(PaletteContext);
}

function paperFonts(): MD3Theme["fonts"] {
  const base = Paper.MD3LightTheme.fonts;
  const scale = base as unknown as Record<string, MD3Type>;
  const f = (v: string, fontFamily: string): MD3Type => ({ ...scale[v]!, fontFamily, fontWeight: "400" });
  return {
    ...base,
    default: { ...base.default, fontFamily: fonts.body, fontWeight: "400" },
    displayLarge: f("displayLarge", fonts.cute),
    displayMedium: f("displayMedium", fonts.cute),
    displaySmall: f("displaySmall", fonts.cute),
    headlineLarge: f("headlineLarge", fonts.cute),
    headlineMedium: f("headlineMedium", fonts.cute),
    headlineSmall: f("headlineSmall", fonts.cute),
    titleLarge: f("titleLarge", fonts.cute),
    titleMedium: f("titleMedium", fonts.bodyBold),
    titleSmall: f("titleSmall", fonts.bodyBold),
    labelLarge: f("labelLarge", fonts.bodyBold),
    labelMedium: f("labelMedium", fonts.bodySemi),
    labelSmall: f("labelSmall", fonts.bodySemi),
    bodyLarge: f("bodyLarge", fonts.body),
    bodyMedium: f("bodyMedium", fonts.body),
    bodySmall: f("bodySmall", fonts.body),
  };
}

function paperTheme(p: Palette): MD3Theme {
  const base = p.dark ? Paper.MD3DarkTheme : Paper.MD3LightTheme;
  return {
    ...base,
    dark: p.dark,
    roundness: 5,
    fonts: paperFonts(),
    colors: {
      ...base.colors,
      primary: p.primary,
      onPrimary: p.onPrimary,
      primaryContainer: p.accentContainer,
      onPrimaryContainer: p.ink,
      secondary: p.muted,
      secondaryContainer: p.accentContainer,
      onSecondaryContainer: p.ink,
      tertiary: p.dusk,
      tertiaryContainer: p.lavenderContainer,
      background: p.page,
      onBackground: p.ink,
      surface: p.surface,
      onSurface: p.ink,
      surfaceVariant: p.surface2,
      onSurfaceVariant: p.muted,
      outline: p.divider,
      outlineVariant: p.divider,
      error: p.error,
      errorContainer: p.errorContainer,
      elevation: {
        level0: "transparent",
        level1: p.surface,
        level2: p.surface,
        level3: p.surface2,
        level4: p.surface2,
        level5: p.surface3,
      },
    },
  };
}

export function ThemeRoot({ children }: { children: ReactNode }) {
  const scheme = RN.useColorScheme ? RN.useColorScheme() : "light";
  const mode = typeof storeMod.useSettings === "function" ? storeMod.useSettings((s) => s.themeMode) : "system";
  const activeThemeId = useExtensions((s) => s.activeThemeId);
  const installedThemes = useExtensions((s) => s.installedThemes);
  // A new look re-renders everything on screen. Deferred, the tap that picked it is answered
  // first (the tile shows it selected) and the new colours follow as one interruptible render.
  const useDeferred = React.useDeferredValue ?? (<T,>(v: T) => v);
  const dark = useDeferred(mode === "system" ? scheme === "dark" : mode === "dark");
  const deferredThemeId = useDeferred(activeThemeId);
  // The shared resolver still serves clients with multiple layouts. Native always uses phone tones.
  const activePack = useMemo(
    () => phoneTheme(true, getActiveMobileThemePack({ ...useExtensions.getState(), activeThemeId: deferredThemeId, installedThemes })),
    [deferredThemeId, installedThemes],
  );
  const palette = useMemo(() => makePalette(dark, activePack), [dark, activePack]);
  const theme = useMemo(() => paperTheme(palette), [palette]);
  useEffect(() => {
    // Window background shows behind the gesture bar on edge-to-edge Android.
    void import("expo-system-ui").then((m) => m.setBackgroundColorAsync(palette.page)).catch(() => undefined);
  }, [palette.page]);
  const PaperProvider = Paper.PaperProvider;
  return (
    <PaletteContext.Provider value={palette}>
      <PaperProvider theme={theme}>{children}</PaperProvider>
    </PaletteContext.Provider>
  );
}
