/**
 * Single-Source-of-Truth Mobile Runtime Telemetry Metadata (`platform`, `appVersion`, `appBuild`)
 * and Safe Metric Formatters (M-04).
 *
 * Zero Node-breaking JSON import attributes; works cleanly across Metro/Hermes (iOS/Android),
 * HarmonyOS WebView, Web, and hermetic Node ESM unit tests.
 */
import * as ReactNative from "react-native";
import { resolveAppBuild, resolveInstalledMobileVersion } from "./updateChannel";

export type MobilePlatformKind = "ios" | "android" | "harmony";

export interface MobileRuntimeMetadata {
  readonly platform: MobilePlatformKind;
  readonly os: string;
  readonly osVersion: string;
  readonly appVersion: string;
  readonly appBuild?: string;
}

type ExpoConstantsLike = {
  expoConfig?: {
    version?: string | null;
    ios?: { buildNumber?: string | null } | null;
    android?: { versionCode?: number | null } | null;
  } | null;
  manifest2?: {
    extra?: {
      expoClient?: { version?: string | null } | null;
    } | null;
  } | null;
  nativeBuildVersion?: string | null;
};

type NativeGlobalLike = {
  expo?: {
    modules?: {
      PocketNative?: {
        appVersion?: () => string | null;
        appBuild?: () => string | null;
      };
    };
  };
  harmonyBridge?: unknown;
  __HERDR_HARMONY__?: unknown;
  navigator?: { userAgent?: string };
  __EXPO_CONSTANTS_FOR_TEST__?: ExpoConstantsLike;
};

type AppJsonShape = {
  expo?: {
    version?: string;
    ios?: { buildNumber?: string };
    android?: { versionCode?: number };
  };
};

let cachedConstants: ExpoConstantsLike | null | undefined = undefined;
let cachedAppJson: AppJsonShape | null | undefined = undefined;

/** Explicitly registers `expo-constants` from app entrypoints so runtime version resolution never depends on `require`. */
export function registerMobileExpoConstants(constants: ExpoConstantsLike | null | undefined): void {
  if (constants && typeof constants === "object") {
    cachedConstants = constants;
  }
}

export function resetMobileTelemetryMetaForTest(): void {
  cachedConstants = undefined;
  cachedAppJson = undefined;
}

function tryLoadExpoConstants(): ExpoConstantsLike | null {
  const g = globalThis as unknown as NativeGlobalLike;
  if (g.__EXPO_CONSTANTS_FOR_TEST__) return g.__EXPO_CONSTANTS_FOR_TEST__;
  if (cachedConstants !== undefined) return cachedConstants;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require("expo-constants") as { default?: ExpoConstantsLike } & ExpoConstantsLike;
    cachedConstants = mod?.default ?? mod ?? null;
  } catch {
    cachedConstants = null;
  }
  return cachedConstants;
}

function tryLoadBundledAppJson(): AppJsonShape | null {
  if (cachedAppJson !== undefined) return cachedAppJson;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    cachedAppJson = require("../../app.json") as AppJsonShape;
  } catch {
    cachedAppJson = null;
  }
  return cachedAppJson;
}

/** Resolves fine-grained mobile platform (`"ios" | "android" | "harmony"`), never generic `"mobile"`. */
export function resolveMobilePlatform(override?: {
  platformOs?: string;
  userAgent?: string;
  isHarmony?: boolean;
}): MobilePlatformKind {
  const g = globalThis as unknown as NativeGlobalLike;
  if (override?.isHarmony || g.__HERDR_HARMONY__ || g.harmonyBridge) {
    return "harmony";
  }
  const rawOs = String(
    override?.platformOs ??
      (ReactNative as { Platform?: { OS?: string } }).Platform?.OS ??
      "",
  )
    .trim()
    .toLowerCase();
  if (rawOs === "harmony" || rawOs === "harmonyos" || rawOs === "ohos") {
    return "harmony";
  }
  const ua = String(override?.userAgent ?? g.navigator?.userAgent ?? "");
  if (/\b(?:OpenHarmony|HarmonyOS|ArkWeb)\b/i.test(ua)) {
    return "harmony";
  }
  if (rawOs === "android") return "android";
  return "ios";
}

function cleanVersionString(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim();
  if (!trimmed || trimmed === "0.0.0") return null;
  return trimmed;
}

/** Resolves real SemVer `appVersion` from native binary -> Expo config -> bundled `app.json`. */
export function resolveMobileAppVersion(override?: {
  nativeVersion?: string | null;
  expoConfigVersion?: string | null;
  manifest2Version?: string | null;
  bundledVersion?: string | null;
}): string {
  const g = globalThis as unknown as NativeGlobalLike;
  const nativeVer =
    override?.nativeVersion !== undefined
      ? override.nativeVersion
      : (() => {
          try {
            return g.expo?.modules?.PocketNative?.appVersion?.() ?? null;
          } catch {
            return null;
          }
        })();
  const constants = tryLoadExpoConstants();
  const expoVer =
    override?.expoConfigVersion !== undefined
      ? override.expoConfigVersion
      : constants?.expoConfig?.version ?? null;
  const manifest2Ver =
    override?.manifest2Version !== undefined
      ? override.manifest2Version
      : constants?.manifest2?.extra?.expoClient?.version ?? null;
  const bundledVer =
    override?.bundledVersion !== undefined
      ? override.bundledVersion
      : tryLoadBundledAppJson()?.expo?.version ?? null;

  const bestExpo = cleanVersionString(expoVer) ?? cleanVersionString(manifest2Ver) ?? cleanVersionString(bundledVer);
  const nativeBuild = (() => {
    try {
      return g.expo?.modules?.PocketNative?.appBuild?.() ?? null;
    } catch {
      return null;
    }
  })();
  return resolveInstalledMobileVersion({
    nativeVersion: cleanVersionString(nativeVer),
    expoVersion: bestExpo,
    buildNumber: nativeBuild,
  });
}

/** Resolves native build identifier (`CFBundleVersion` / Android `versionCode`) cleanly per platform. */
export function resolveMobileAppBuild(override?: {
  nativeBuild?: string | number | null;
  expoNativeBuild?: string | number | null;
  platformOs?: string;
}): string | undefined {
  const g = globalThis as unknown as NativeGlobalLike;
  const constants = tryLoadExpoConstants();
  const platformOs =
    override?.platformOs ??
    (ReactNative as { Platform?: { OS?: string } }).Platform?.OS ??
    "ios";
  const nativeBuild =
    override?.nativeBuild !== undefined
      ? override.nativeBuild
      : (() => {
          try {
            return g.expo?.modules?.PocketNative?.appBuild?.() ?? null;
          } catch {
            return null;
          }
        })();
  const appCfg = tryLoadBundledAppJson()?.expo;
  return resolveAppBuild({
    nativeBuild,
    expoNativeBuild: override?.expoNativeBuild !== undefined ? override.expoNativeBuild : constants?.nativeBuildVersion,
    iosBuildNumber: constants?.expoConfig?.ios?.buildNumber ?? appCfg?.ios?.buildNumber,
    androidVersionCode: constants?.expoConfig?.android?.versionCode ?? appCfg?.android?.versionCode,
    platformOs,
  });
}

/** Returns complete mobile runtime telemetry identity fields for `applog` & `hello` envelopes. */
export function resolveMobileRuntimeMetadata(override?: {
  platformOs?: string;
  osVersion?: string;
  userAgent?: string;
  isHarmony?: boolean;
  nativeVersion?: string | null;
  expoConfigVersion?: string | null;
  nativeBuild?: string | number | null;
}): MobileRuntimeMetadata {
  const platform = resolveMobilePlatform(override);
  const rawOs =
    override?.platformOs ??
    (ReactNative as { Platform?: { OS?: string } }).Platform?.OS ??
    platform;
  const osVersion =
    override?.osVersion ??
    String((ReactNative as { Platform?: { Version?: unknown } }).Platform?.Version ?? "");
  const appVersion = resolveMobileAppVersion(override);
  const appBuild = resolveMobileAppBuild({
    nativeBuild: override?.nativeBuild,
    platformOs: rawOs,
  });
  return {
    platform,
    os: rawOs,
    osVersion,
    appVersion,
    ...(appBuild ? { appBuild } : {}),
  };
}

/** Formats a latency measurement cleanly as `"12ms"` or `"n/a"` — NEVER `"n/ams"`. */
export function formatTelemetryMs(value: number | null | undefined): string {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return "n/a";
  return `${Math.round(value)}ms`;
}
