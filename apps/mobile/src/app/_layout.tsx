import "../lib/cryptoPolyfill";
import { BrowserLinkBoundary } from "../components/BrowserLinkBoundary";
import { memo, useEffect, useMemo, type ComponentProps } from "react";
import { Platform, View } from "react-native";
import { enableFreeze } from "react-native-screens";
import Constants from "expo-constants";
import * as Linking from "expo-linking";
import { Stack, usePathname, useSegments, type ErrorBoundaryProps } from "expo-router";
import { parseTeaInviteLink } from "@herdr-pocket/protocol";
import { StatusBar } from "expo-status-bar";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as SplashScreen from "expo-splash-screen";
import * as Font from "expo-font";
import { useFonts } from "expo-font";
import { Nunito_400Regular, Nunito_600SemiBold, Nunito_700Bold } from "@expo-google-fonts/nunito";
import { ZCOOLKuaiLe_400Regular } from "@expo-google-fonts/zcool-kuaile";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ThemeRoot, usePalette } from "../theme/theme";
import { useAppToast, useSettings } from "../lib/store";
import { loadToken } from "../lib/auth";
import { MOBILE_QUERY_STALE_TIME_MS, initMobileColdStart, scheduleDeferredMobileFonts } from "../lib/mobileColdStart";
import { startLink, stopLink } from "../lib/relay";
import { MOBILE_RECONNECT_INVALIDATE_QUERY_KEYS, onMobileFullSync } from "../lib/mobileReconnectSync";
import { isMockServer } from "../lib/mockFlag";
import { applog, startAppLog } from "../lib/applog";
import { installMobileUnhandledRejectionTelemetry, reportMobileErrorBoundary } from "../lib/mobileRuntimeTelemetry";
import { registerMobileExpoConstants } from "../lib/mobileTelemetryMeta";
import { createMobilePageTracker } from "../lib/pageTelemetry";
import { installMobileOwnerActivityReporter, reportMobileOwnerActivity } from "../lib/ownerActivityReporter";
import { setMobilePerfContext, startMobilePerfTelemetry } from "../lib/perfTelemetry";
import { warmCommitHaptics } from "../theme/pocketMotion";
import { warmLiquidGlass } from "../components/PocketGlassSurface";
import { LIQUID_GLASS_METRICS } from "../theme/glassTokens";
import { fonts } from "../theme/tokens";
import { useAlertSync } from "../lib/alerts";
import { EmptyState, PageBackground, PocketStackHeader, PocketToast } from "../components/ui";
import { MobileTeaInviteEnableGate } from "../components/MobileTeaInviteEnableGate";
import { PocketButton } from "../components/pocket";
import { useHarnessIconSync } from "../lib/harnessRemote";
import { recordLastObservedIncomingUrl, useTeaHouse } from "../lib/teaHouse";
import { assistantDestinations } from "../lib/mobileAssistantDestinations";
import { TEA_SCAN_TARGET_ROUTE, normalizeMobileTeaInviteUrl } from "../lib/teaHouseHelpers";
import { syncNativeVoice } from "../lib/voice";
import { ensureMobileQueueWatcher } from "../lib/chatQueue";
import { useMobileRouterBridge, useMobileRouterReady } from "../lib/routerReadiness";

initMobileColdStart({
  enableFreeze,
  preventSplashAutoHide: () => SplashScreen.preventAutoHideAsync(),
  loadToken,
});
registerMobileExpoConstants(Constants);

const queryClient = new QueryClient({
  defaultOptions: { queries: { retry: 1, staleTime: MOBILE_QUERY_STALE_TIME_MS, refetchOnWindowFocus: false } },
});

onMobileFullSync(() => {
  for (const queryKey of MOBILE_RECONNECT_INVALIDATE_QUERY_KEYS) {
    void queryClient.invalidateQueries({ queryKey });
  }
});

const mobilePageTracker = createMobilePageTracker((kind, msg, data) => {
  applog("info", kind, msg, data);
});

/** Automatically reports every Expo Router L1/L2/L3 screen transition via `ui.page`. */
function useRoutePageTelemetry() {
  const pathname = usePathname();
  const segments = useSegments();
  const segList = Array.isArray(segments) ? (segments as readonly string[]) : [];
  const segKey = segList.join("/");
  useEffect(() => {
    const ctx = mobilePageTracker.onRoute(pathname, segList);
    setMobilePerfContext(ctx.pagePath);
    reportMobileOwnerActivity("view_switch", ctx.pagePath);
  }, [pathname, segKey]);
}

/** Opens the relay socket whenever a server + token are known. */
function useRelayLink() {
  const hydrated = useSettings((s) => s.hydrated);
  const server = useSettings((s) => s.server);
  // A pairing that changes the device id restarts the link here; one that keeps it (the relay reuses a
  // re-paired phone's identity) restarts it in completePairing.
  const deviceId = useSettings((s) => s.deviceId);
  useEffect(() => {
    if (!hydrated) return;
    if (!server) {
      stopLink();
      return;
    }
    let cancelled = false;
    (async () => {
      const token = isMockServer(server) ? "mock-token" : await loadToken();
      if (!cancelled && token) startLink(server, token);
    })();
    return () => {
      cancelled = true;
    };
  }, [hydrated, server, deviceId]);
}

/** Global deep-link listener for Tea House invite links from ANY tab or cold start. */
function useGlobalTeaInviteDeepLinks() {
  const pendingOpenTeaHouseTab = useTeaHouse((s) => s.pendingOpenTeaHouseTab);
  const { ready: routerReady, safeReplace } = useMobileRouterReady();

  useEffect(() => {
    let cancelled = false;
    const handleIncomingUrl = (rawUrl: string | null | undefined) => {
      if (!rawUrl) return;
      recordLastObservedIncomingUrl(rawUrl);
      const normalized = normalizeMobileTeaInviteUrl(rawUrl);
      if (!parseTeaInviteLink(normalized)) return;
      const outcome = useTeaHouse.getState().receiveIncomingInviteUrl(normalized);
      if (outcome === "queued" && routerReady) {
        if (safeReplace(TEA_SCAN_TARGET_ROUTE)) {
          useTeaHouse.getState().consumePendingOpenTeaHouseTab();
        }
      }
    };
    void Linking.getInitialURL()
      .then((initialUrl) => {
        if (!cancelled && initialUrl) handleIncomingUrl(initialUrl);
      })
      .catch(() => {});
    const sub = Linking.addEventListener("url", ({ url }) => {
      handleIncomingUrl(url);
    });
    return () => {
      cancelled = true;
      sub.remove();
    };
  }, [routerReady, safeReplace]);

  useEffect(() => {
    if (!pendingOpenTeaHouseTab || !routerReady) return;
    if (safeReplace(TEA_SCAN_TARGET_ROUTE)) {
      useTeaHouse.getState().consumePendingOpenTeaHouseTab();
    }
  }, [pendingOpenTeaHouseTab, routerReady, safeReplace]);
}

/** Isolated side-effect controller so route/alert/relay store changes never re-render the root Stack. */
const RootServices = memo(function RootServices() {
  useMobileRouterBridge();
  useRoutePageTelemetry();
  useGlobalTeaInviteDeepLinks();
  useAlertSync();
  useHarnessIconSync();
  useEffect(() => {
    warmCommitHaptics();
    void warmLiquidGlass();
    ensureMobileQueueWatcher();
    return installMobileOwnerActivityReporter();
  }, []);
  return null;
});

/** Isolated toast overlay so showing/dismissing a toast never re-renders the root Stack. */
const AppToastHost = memo(function AppToastHost() {
  const insets = useSafeAreaInsets();
  const toastId = useAppToast((s) => s.id);
  const toastMessage = useAppToast((s) => s.message);
  const toastTone = useAppToast((s) => s.tone);
  const toastDuration = useAppToast((s) => s.duration);
  const dismissToast = useAppToast((s) => s.dismiss);
  return (
    <PocketToast
      key={toastId}
      visible={!!toastMessage}
      message={toastMessage}
      tone={toastTone}
      duration={toastDuration}
      bottom={Math.max(86, insets.bottom + 72)}
      onDismiss={dismissToast}
    />
  );
});

const renderStackHeader = (props: ComponentProps<typeof PocketStackHeader>) => <PocketStackHeader {...props} />;

function Navigator() {
  const p = usePalette();
  const stackScreenOptions = useMemo(
    () => ({
      headerShadowVisible: false,
      headerTransparent: false,
      header: renderStackHeader,
      contentStyle: { backgroundColor: p.page },
      // iOS takes the status bar from each screen, not from <StatusBar>: without this a page
      // follows the system appearance instead of the app's own theme.
      ...(Platform.OS === "ios" ? { statusBarStyle: p.dark ? ("light" as const) : ("dark" as const) } : null),
    }),
    [p.dark, p.page],
  );
  return (
    <>
      <RootServices />
      <StatusBar style={p.dark ? "light" : "dark"} />
      <Stack screenOptions={stackScreenOptions}>
        {/* Paused while an agent or another screen covers it: snapshots render it later, its animations stop. */}
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} activityEnabled={1} />
        <Stack.Screen name="connect" options={{ headerShown: false, gestureEnabled: false }} />
        <Stack.Screen name="scan" options={{ title: "扫一扫", animation: "slide_from_bottom" }} />
        <Stack.Screen name="pair" options={{ title: "连接", animation: "fade" }} />
        <Stack.Screen name="join" options={{ title: "让它加入", animation: "fade" }} />
        <Stack.Screen
          name="pair-new"
          options={{
            title: "邀请设备",
            ...(Platform.OS === "ios"
              ? {
                  presentation: "formSheet" as const,
                  sheetAllowedDetents: [0.68, 1.0],
                  sheetGrabberVisible: true,
                  sheetCornerRadius: LIQUID_GLASS_METRICS.sheetCornerRadius,
                }
              : { animation: "slide_from_bottom" as const }),
          }}
        />
        <Stack.Screen name="agent/[key]" options={{ title: "" }} />
        <Stack.Screen name="today" options={{ title: assistantDestinations.today.title, headerTitleAlign: "center" }} />
        <Stack.Screen name="partners" options={{ title: assistantDestinations.teahouse.title, headerTitleAlign: "center" }} />
        <Stack.Screen name="calendar" options={{ title: "日历", headerTitleAlign: "center" }} />
        <Stack.Screen
          name="display-settings"
          options={{
            title: "显示与排版",
            ...(Platform.OS === "ios"
              ? {
                  presentation: "formSheet" as const,
                  sheetAllowedDetents: [0.72, 1.0],
                  sheetGrabberVisible: true,
                  sheetCornerRadius: LIQUID_GLASS_METRICS.sheetCornerRadius,
                }
              : null),
          }}
        />
        <Stack.Screen name="assistant" options={{ headerShown: false, animation: "none" }} />
        <Stack.Screen name="tea/invite/[token]" options={{ headerShown: false, animation: "none" }} />
      </Stack>
      <MobileTeaInviteEnableGate />
      <AppToastHost />
    </>
  );
}

export function ErrorBoundary({ error, retry }: ErrorBoundaryProps) {
  useEffect(() => {
    const pageCtx = mobilePageTracker.getCurrent();
    reportMobileErrorBoundary({
      error,
      route: pageCtx.pagePath,
      source: "error_boundary",
      fatal: true,
    });
  }, [error]);
  return (
    <ThemeRoot>
      <PageBackground>
        <View style={{ flex: 1, justifyContent: "center" }}>
          <EmptyState
            mood="waiting"
            title="页面遇到了意外错误"
            body={error?.message?.trim() || "请点击重试恢复界面。"}
            action={
              <PocketButton variant="primary" onPress={() => void retry()}>
                重试
              </PocketButton>
            }
          />
        </View>
      </PageBackground>
    </ThemeRoot>
  );
}

export default function RootLayout() {
  // Primary UI font loads asynchronously without blocking Frame 0 (`return null`).
  useFonts({
    Nunito_400Regular,
    Nunito_600SemiBold,
    Nunito_700Bold,
  });
  // Start token read + Relay WebSocket immediately once settings hydrate, before Stack mounts.
  useRelayLink();
  const hydrated = useSettings((s) => s.hydrated);
  const ready = hydrated;

  // Defer decorative & terminal fonts (ZCOOLKuaiLe ~1.4MB + MapleMono/Symbols) until after first paint.
  useEffect(
    () =>
      scheduleDeferredMobileFonts(() =>
        Font.loadAsync({
          ZCOOLKuaiLe_400Regular,
          [fonts.mono]: require("../../assets/fonts/MapleMono-Regular.ttf"),
          [fonts.monoBold]: require("../../assets/fonts/MapleMono-Bold.ttf"),
          [fonts.monoSymbols]: require("../../assets/fonts/PocketTermSymbols.ttf"),
        }),
      ),
    [],
  );

  // The phone's own log goes to the relay every minute and when the app is put away.
  useEffect(() => {
    startAppLog();
    const stopRejections = installMobileUnhandledRejectionTelemetry(() => mobilePageTracker.getCurrent().pagePath);
    const stopPerf = startMobilePerfTelemetry();
    return () => {
      stopRejections();
      stopPerf();
    };
  }, []);

  useEffect(() => {
    if (ready) {
      syncNativeVoice();
      SplashScreen.hideAsync().catch(() => undefined);
    }
  }, [ready]);

  if (!ready) return null;
  return (
    <QueryClientProvider client={queryClient}>
      <ThemeRoot>
        <BrowserLinkBoundary><Navigator /></BrowserLinkBoundary>
      </ThemeRoot>
    </QueryClientProvider>
  );
}
