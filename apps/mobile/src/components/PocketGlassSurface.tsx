/**
 * Apple iOS 26 HIG Liquid Glass surface & optical grouping container.
 *
 * - On iOS 26+ (Xcode 26 SDK), lazily loads `expo-glass-effect` (MIT) once at startup
 *   and renders genuine `UIGlassEffect` (`GlassView`) and `UIGlassContainerEffect`
 *   (`GlassContainer`) with dynamic `colorScheme` & `isInteractive` lensing.
 * - Automatically honors OS Reduce Transparency (`AccessibilityInfo.isReduceTransparencyEnabled`),
 *   degrading cleanly to opaque theme surface + crisp divider border.
 * - On Android, older iOS (<26), Web, and pure Node virtual test suites, degrades
 *   synchronously to a translucent frosted surface with subtle specular top highlight
 *   without requiring any test-runner stub for `expo-glass-effect`.
 */
import {
  useEffect,
  useMemo,
  useState,
  type ComponentType,
  type ReactNode,
} from "react";
import * as ReactNative from "react-native";
import {
  StyleSheet,
  View,
  type ColorValue,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";
import { usePalette } from "../theme/theme";
import {
  LIQUID_GLASS_METRICS,
  resolveLiquidGlassStyle,
  type LiquidGlassColorScheme,
  type LiquidGlassEffectStyle,
  type LiquidGlassVariant,
} from "../theme/glassTokens";
import type { Palette } from "../theme/tokens";

export interface ExpoGlassEffectModuleLike {
  GlassView?: ComponentType<
    ViewProps & {
      glassEffectStyle?: LiquidGlassEffectStyle;
      tintColor?: ColorValue;
      isInteractive?: boolean;
      colorScheme?: LiquidGlassColorScheme;
    }
  >;
  GlassContainer?: ComponentType<ViewProps & { spacing?: number }>;
  isLiquidGlassAvailable?: () => boolean;
  isGlassEffectAPIAvailable?: () => boolean;
}

type GlassModuleLoader = () => Promise<ExpoGlassEffectModuleLike | null>;

const defaultGlassLoader: GlassModuleLoader = () =>
  import("expo-glass-effect")
    .then((mod) => (mod as unknown as ExpoGlassEffectModuleLike) ?? null)
    .catch(() => null);

let glassLoader: GlassModuleLoader = defaultGlassLoader;
let cachedGlassModule: ExpoGlassEffectModuleLike | null | undefined;
let glassLoadPromise: Promise<ExpoGlassEffectModuleLike | null> | null = null;
const glassReadyListeners = new Set<() => void>();

function notifyGlassReady(): void {
  for (const fn of glassReadyListeners) fn();
}

function isIosPlatform(): boolean {
  return (ReactNative as { Platform?: { OS?: string } }).Platform?.OS === "ios";
}

/** Pre-warms `expo-glass-effect` once on iOS startup so Frame 0 renders native Liquid Glass immediately. */
export function warmLiquidGlass(): Promise<ExpoGlassEffectModuleLike | null> {
  if (!isIosPlatform()) {
    cachedGlassModule = null;
    return Promise.resolve(null);
  }
  if (cachedGlassModule !== undefined) return Promise.resolve(cachedGlassModule);
  if (!glassLoadPromise) {
    glassLoadPromise = Promise.resolve()
      .then(() => glassLoader())
      .then((mod) => {
        cachedGlassModule = mod ?? null;
        notifyGlassReady();
        return cachedGlassModule;
      })
      .catch(() => {
        cachedGlassModule = null;
        notifyGlassReady();
        return null;
      });
  }
  return glassLoadPromise;
}

/** Evaluates runtime iOS 26 Liquid Glass availability safely (never throws if module unavailable). */
export function isNativeLiquidGlassReady(mod: ExpoGlassEffectModuleLike | null | undefined): boolean {
  if (!isIosPlatform() || !mod?.GlassView) return false;
  try {
    const supported = typeof mod.isLiquidGlassAvailable === "function" ? Boolean(mod.isLiquidGlassAvailable()) : false;
    if (!supported) return false;
    if (typeof mod.isGlassEffectAPIAvailable === "function" && !mod.isGlassEffectAPIAvailable()) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Test-only hook allowing deterministic native-vs-fallback verification without global ESM mocks. */
export function configureLiquidGlassLoaderForTest(loader: GlassModuleLoader | null): void {
  glassLoader = loader ?? defaultGlassLoader;
  cachedGlassModule = undefined;
  glassLoadPromise = null;
}

// ---------------------------------------------------------------------------
// Single-source Reduce Transparency observer (shared across all glass surfaces)
// ---------------------------------------------------------------------------

type ReduceTransparencyA11y = {
  isReduceTransparencyEnabled?: () => Promise<boolean>;
  addEventListener?: (
    eventName: "reduceTransparencyChanged",
    handler: (enabled: boolean) => void,
  ) => { remove?: () => void } | null | undefined;
};

type ReduceTransparencyChannel = {
  value: boolean;
  sawLiveEvent: boolean;
  generation: number;
  listeners: Set<(next: boolean) => void>;
  sub: { remove?: () => void } | null | undefined;
};

const reduceTransparencyChannels = new WeakMap<object, ReduceTransparencyChannel>();

function getOrCreateChannel(a11y: ReduceTransparencyA11y): ReduceTransparencyChannel {
  let ch = reduceTransparencyChannels.get(a11y as object);
  if (!ch) {
    ch = { value: false, sawLiveEvent: false, generation: 0, listeners: new Set(), sub: null };
    reduceTransparencyChannels.set(a11y as object, ch);
  }
  return ch;
}

/** Subscribes to OS Reduce Transparency with race-free initial snapshot + automatic cleanup. */
export function subscribeReduceTransparency(
  a11y: ReduceTransparencyA11y | null | undefined,
  onChange: (reduced: boolean) => void,
): () => void {
  if (!a11y) return () => {};
  const ch = getOrCreateChannel(a11y);
  const wasEmpty = ch.listeners.size === 0;
  ch.listeners.add(onChange);
  onChange(ch.value);
  if (wasEmpty) {
    const gen = ++ch.generation;
    ch.sawLiveEvent = false;
    ch.sub =
      typeof a11y.addEventListener === "function"
        ? a11y.addEventListener("reduceTransparencyChanged", (val) => {
            if (ch.generation !== gen) return;
            ch.sawLiveEvent = true;
            const next = Boolean(val);
            if (ch.value !== next) {
              ch.value = next;
              for (const fn of ch.listeners) fn(next);
            }
          })
        : null;
    if (typeof a11y.isReduceTransparencyEnabled === "function") {
      void a11y
        .isReduceTransparencyEnabled()
        .then((val) => {
          if (ch.generation !== gen || ch.sawLiveEvent) return;
          const next = Boolean(val);
          if (ch.value !== next) {
            ch.value = next;
            for (const fn of ch.listeners) fn(next);
          }
        })
        .catch(() => undefined);
    }
  }
  return () => {
    ch.listeners.delete(onChange);
    if (ch.listeners.size === 0) {
      ch.generation += 1;
      ch.sub?.remove?.();
      ch.sub = null;
      ch.value = false;
      ch.sawLiveEvent = false;
    }
  };
}

/** Reactive Reduce Transparency flag safe in React Native and virtual Node tests. */
export function useReduceTransparencyFlag(): boolean {
  const a11y = (ReactNative as { AccessibilityInfo?: ReduceTransparencyA11y }).AccessibilityInfo;
  const [reduced, setReduced] = useState<boolean>(() => {
    if (!a11y) return false;
    return reduceTransparencyChannels.get(a11y as object)?.value ?? false;
  });
  useEffect(() => subscribeReduceTransparency(a11y, setReduced), [a11y]);
  return reduced;
}

function useLoadedGlassModule(): ExpoGlassEffectModuleLike | null {
  const [mod, setMod] = useState<ExpoGlassEffectModuleLike | null>(() =>
    isIosPlatform() && cachedGlassModule !== undefined ? cachedGlassModule : null,
  );
  useEffect(() => {
    if (!isIosPlatform()) return;
    let alive = true;
    const sync = () => {
      if (alive) setMod(cachedGlassModule ?? null);
    };
    glassReadyListeners.add(sync);
    if (cachedGlassModule !== undefined) {
      sync();
    } else {
      void warmLiquidGlass().then((loaded) => {
        if (alive) setMod(loaded);
      });
    }
    return () => {
      alive = false;
      glassReadyListeners.delete(sync);
    };
  }, []);
  return isIosPlatform() ? mod : null;
}

export interface PocketGlassSurfaceProps {
  variant?: LiquidGlassVariant;
  interactive?: boolean;
  active?: boolean;
  pressed?: boolean;
  borderRadius?: number;
  glassEffectStyle?: LiquidGlassEffectStyle;
  palette?: Palette;
  style?: StyleProp<ViewStyle>;
  pointerEvents?: ViewProps["pointerEvents"];
  testID?: string;
  children?: ReactNode;
}

/**
 * Unified Liquid Glass chrome surface (`UIGlassEffect` on iOS 26+, frosted/opaque fallback elsewhere).
 * Never wrap scrolling list content in this component — reserve for floating controls & navigation chrome.
 */
export function PocketGlassSurface({
  variant = "control",
  interactive = false,
  active = false,
  pressed = false,
  borderRadius = LIQUID_GLASS_METRICS.pillRadius,
  glassEffectStyle,
  palette: paletteProp,
  style,
  pointerEvents,
  testID,
  children,
}: PocketGlassSurfaceProps) {
  const themePalette = usePalette();
  const p = paletteProp ?? themePalette;
  const reduceTransparency = useReduceTransparencyFlag();
  const glassMod = useLoadedGlassModule();
  const nativeGlassAvailable = isNativeLiquidGlassReady(glassMod);

  const resolved = useMemo(
    () =>
      resolveLiquidGlassStyle(p, {
        variant,
        nativeGlassAvailable,
        reduceTransparency,
        active,
        pressed,
      }),
    [active, nativeGlassAvailable, p, pressed, reduceTransparency, variant],
  );

  const baseShape: ViewStyle = {
    borderRadius,
    ...(isIosPlatform() ? { borderCurve: "continuous" as const } : null),
    shadowColor: resolved.shadowColor,
    shadowOpacity: resolved.shadowOpacity,
    shadowRadius: resolved.shadowRadius,
    shadowOffset: { width: 0, height: resolved.shadowOffsetY },
    elevation: resolved.elevation,
  };

  if (resolved.useNativeGlass && glassMod?.GlassView) {
    const NativeGlassView = glassMod.GlassView;
    return (
      <NativeGlassView
        testID={testID}
        pointerEvents={pointerEvents}
        glassEffectStyle={glassEffectStyle ?? resolved.glassEffectStyle}
        tintColor={resolved.tintColor}
        isInteractive={interactive}
        colorScheme={resolved.colorScheme}
        style={[baseShape, { backgroundColor: "transparent" }, style]}
      >
        {children}
      </NativeGlassView>
    );
  }

  return (
    <View
      testID={testID}
      pointerEvents={pointerEvents}
      style={[
        baseShape,
        {
          backgroundColor: resolved.backgroundColor,
          borderWidth: resolved.borderWidth,
          borderColor: resolved.borderColor,
          overflow: "hidden",
        },
        style,
      ]}
    >
      {resolved.specularTopColor !== "transparent" ? (
        <View
          pointerEvents="none"
          style={[styles.specularRim, { backgroundColor: resolved.specularTopColor }]}
        />
      ) : null}
      {children}
    </View>
  );
}

export interface PocketGlassContainerProps {
  spacing?: number;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  children?: ReactNode;
}

/**
 * Optical grouping container (`UIGlassContainerEffect` on iOS 26+) so adjacent
 * circular glass toolbar buttons fuse smoothly per Apple iOS 26 HIG.
 */
export function PocketGlassContainer({
  spacing = LIQUID_GLASS_METRICS.headerContainerSpacing,
  style,
  testID,
  children,
}: PocketGlassContainerProps) {
  const reduceTransparency = useReduceTransparencyFlag();
  const glassMod = useLoadedGlassModule();
  if (!reduceTransparency && isNativeLiquidGlassReady(glassMod) && glassMod?.GlassContainer) {
    const NativeGlassContainer = glassMod.GlassContainer;
    return (
      <NativeGlassContainer testID={testID} spacing={spacing} style={style}>
        {children}
      </NativeGlassContainer>
    );
  }
  return (
    <View testID={testID} style={style}>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  specularRim: {
    position: "absolute",
    top: 0,
    left: 10,
    right: 10,
    height: StyleSheet.hairlineWidth,
    zIndex: 1,
  },
});
