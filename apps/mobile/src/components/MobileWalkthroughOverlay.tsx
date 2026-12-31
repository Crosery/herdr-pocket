import { useEffect, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import * as expoRouterMod from "expo-router";
import type { Href } from "expo-router";
const usePathname = expoRouterMod.usePathname;
const useSegments = typeof expoRouterMod.useSegments === "function" ? expoRouterMod.useSegments : (() => [] as string[]);
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useLive, useSettings } from "../lib/store";
import { loadToken } from "../lib/auth";
import { isMockServer } from "../lib/mockFlag";
import { persistTutorialStatus } from "../lib/relay";
import {
  activateWalkthrough,
  clampWalkthroughStep,
  createInitialWalkthroughState,
  deactivateWalkthrough,
  resolveWalkthroughDisplayHint,
  stepWalkthroughTo,
  syncWalkthroughPathname,
  walkthroughStatesEqual,
  type MobileTourRoute,
  type MobileWalkthroughState,
} from "../lib/mobileWalkthrough";
import * as onboardingMod from "../lib/mobileAssistantOnboarding";

const shouldAutoOpenMobileAssistantOnboarding = onboardingMod.shouldAutoOpenMobileAssistantOnboarding;
const isMobileAssistantTabRoute =
  typeof onboardingMod.isMobileAssistantTabRoute === "function"
    ? onboardingMod.isMobileAssistantTabRoute
    : (pathname: string | null | undefined, segments: readonly string[] | null | undefined): boolean => {
        const segs = Array.isArray(segments) ? segments.filter(Boolean) : [];
        if (segs.length > 0) {
          if (segs[0] !== "(tabs)") return false;
          if (segs.length === 1) return true;
          return segs.length === 2 && segs[1] === "index";
        }
        const clean = (pathname ?? "").trim().replace(/\/+$/, "") || "/";
        return clean === "/" || clean === "/index" || clean === "/(tabs)" || clean === "/(tabs)/index";
      };
import { useMobileAssistantPageOnboardingReady } from "../lib/mobileAssistantPageOnboardingState";
import { resolveDevicesWalkthroughCopy } from "../lib/mobilePairingMode";
import { useMobileRouterReady } from "../lib/routerReadiness";
import { useSafeWindowDimensions } from "../lib/safeWindowDimensions";
import { useAssistantConfig } from "../lib/assistantConfig";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

interface MobileTourStep {
  id: string;
  route: MobileTourRoute;
  badge: string;
  icon: "laptop" | "robot-outline" | "chat-processing-outline" | "cog-outline";
  title: string;
  body: string;
  actionHint: string;
  extraAction?: { label: string; run: () => void };
}

type PendingWalkthroughIntent =
  | { kind: "step"; step: number }
  | { kind: "push"; href: Href };

function buildSteps(server: string | null | undefined, openInvite: () => void): MobileTourStep[] {
  const isDemo = isMockServer(server);
  const devicesCopy = resolveDevicesWalkthroughCopy(server);
  return [
    {
      id: "devices",
      route: "/devices",
      badge: devicesCopy.badge,
      icon: "laptop",
      title: devicesCopy.title,
      body: devicesCopy.body,
      actionHint: devicesCopy.actionHint,
      extraAction: {
        label: devicesCopy.extraActionLabel,
        run: openInvite,
      },
    },
    {
      id: "agents",
      route: "/agents",
      badge: "空间、Agent 与新建",
      icon: "robot-outline",
      title: "在「Agents」页管理并新建任务",
      body: "「需要你」提示表示 AI 正在等你回答或确认，点开就能点选方案或切终端；点右上角「+」可在在线电脑上新建空间或任务。",
      actionHint: isDemo
        ? "当前位于「Agents」页（演示模式），点开任意任务或点下一步"
        : "当前已切到「Agents」页，点开任意任务或点下一步继续",
    },
    {
      id: "assistant",
      route: "/",
      badge: "小羊全局助理",
      icon: "chat-processing-outline",
      title: "找「助理」小羊汇总进度与语音对话",
      body: "电脑上开了十几个任务也不用挨个翻：小羊会自动汇总进展与待确认事项，还支持直接发消息或语音通话。",
      actionHint: isDemo
        ? "当前位于「助理」页（演示模式），点下一步看最后一步"
        : "当前已切到「助理」页，点下一步看最后一步",
    },
    {
      id: "settings",
      route: "/settings",
      badge: "设置与随时重温",
      icon: "cog-outline",
      title: "随时在「设置」调整外观与重温引导",
      body: "展示密度、提醒、声纹过滤与组件更新都在这里。以后想再看引导，随时点设置里的「重温新手引导」即可。",
      actionHint: isDemo
        ? "演示引导已看完，点完成即可自由体验"
        : "引导已看完，点完成即可开始使用",
    },
  ];
}

export function MobileWalkthroughOverlay() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width, height } = useSafeWindowDimensions();
  const compact = width <= 360 || height <= 720;
  const pathname = usePathname();
  const segments = useSegments();
  const { ready: routerReady, safeNavigate, safePush } = useMobileRouterReady();
  const server = useSettings((s) => s.server);
  const hydrated = useSettings((s) => s.hydrated);
  const tutorialStatus = useSettings((s) => s.tutorialStatus);
  const savedWalkthroughStep = useSettings((s) => s.walkthroughStep);
  const synced = useLive((s) => s.tutorialServerSynced);
  const replayOpen = useLive((s) => s.tutorialReplayOpen);
  const lifecycle = useLive((s) => s.lifecycle);
  const lifecycleSynced = useLive((s) => s.lifecycleServerSynced);
  const lifecycleLegacyFallback = useLive((s) => s.lifecycleLegacyFallback);
  const assistantOnboardingOpen = useLive((s) => s.assistantOnboardingOpen);
  const assistantConfig = useAssistantConfig((s) => s.config);
  const [graceElapsed, setGraceElapsed] = useState(false);
  const [tourState, setTourState] = useState<MobileWalkthroughState>(() => createInitialWalkthroughState());
  const [pendingIntent, setPendingIntent] = useState<PendingWalkthroughIntent | null>(null);
  const [retryNeeded, setRetryNeeded] = useState(false);
  const activationDispatchRef = useRef<string | null>(null);
  const lastSavedStepRef = useRef<number | null>(null);

  const pageOnb = useMobileAssistantPageOnboardingReady(server);
  const inAssistantView = isMobileAssistantTabRoute(pathname, segments);
  const assistantOnboardingActive =
    assistantOnboardingOpen ||
    (pageOnb.ready &&
      !pageOnb.seen &&
      shouldAutoOpenMobileAssistantOnboarding({
        hydrated,
        hasServer: Boolean(server),
        lifecycleServerSynced: lifecycleSynced,
        lifecycle,
        lifecycleLegacyFallback,
        configLoaded: assistantConfig !== null,
        legacyOnboardingCompleted: assistantConfig?.onboardingCompleted,
        server,
        inAssistantView,
      }));

  useEffect(() => {
    if (!hydrated || !server || tutorialStatus !== 0 || synced) {
      setGraceElapsed(false);
      return;
    }
    const t = setTimeout(() => setGraceElapsed(true), 1200);
    return () => clearTimeout(t);
  }, [hydrated, server, synced, tutorialStatus]);

  const autoOpen = Boolean(
    hydrated &&
      server &&
      !replayOpen &&
      !assistantOnboardingActive &&
      tutorialStatus === 0 &&
      (synced || graceElapsed),
  );
  const active = replayOpen || autoOpen;
  const mode: "replay" | "auto" = replayOpen ? "replay" : "auto";
  const initialStep = mode === "auto" ? clampWalkthroughStep(savedWalkthroughStep ?? 0) : 0;

  // Derive the effective state synchronously so user-initiated tab switches (e.g. tapping an online
  // computer on `/devices` to navigate to `/agents?host=...`) update the card on the very same frame.
  const effectiveState = active
    ? tourState.active
      ? syncWalkthroughPathname(tourState, pathname)
      : activateWalkthrough(tourState, pathname, initialStep).state
    : tourState;

  // Persist current step in auto mode so Android Activity recreation restores the exact step instead of 1/4.
  useEffect(() => {
    if (!active || mode !== "auto") return;
    if (lastSavedStepRef.current === effectiveState.step) return;
    lastSavedStepRef.current = effectiveState.step;
    if (savedWalkthroughStep !== effectiveState.step) {
      useSettings.getState().set({ walkthroughStep: effectiveState.step });
    }
  }, [active, mode, effectiveState.step, savedWalkthroughStep]);

  // Commit activation/deactivation only after Expo Router is ready (and auto-recover once ready flips true).
  useEffect(() => {
    if (!active) {
      activationDispatchRef.current = null;
      lastSavedStepRef.current = null;
      setPendingIntent(null);
      setRetryNeeded(false);
      if (tourState.active) {
        setTourState(deactivateWalkthrough());
      }
      return;
    }
    if (!tourState.active) {
      if (!routerReady) return;
      const transition = activateWalkthrough(tourState, pathname, initialStep);
      if (transition.navigateTo) {
        const dispatchKey = `${pathname}->${transition.navigateTo}`;
        if (activationDispatchRef.current !== dispatchKey) {
          if (!safeNavigate(transition.navigateTo)) {
            setRetryNeeded(true);
            return;
          }
          activationDispatchRef.current = dispatchKey;
        }
      }
      setRetryNeeded(false);
      setTourState(transition.state);
      return;
    }
    const syncedState = syncWalkthroughPathname(tourState, pathname);
    if (!walkthroughStatesEqual(tourState, syncedState)) {
      setTourState(syncedState);
    }
  }, [active, initialStep, pathname, routerReady, safeNavigate, tourState]);

  // Drain any user-triggered navigation intent queued while the router was re-binding after Activity recreation.
  useEffect(() => {
    if (!active || !routerReady || !pendingIntent) return;
    if (pendingIntent.kind === "push") {
      if (safePush(pendingIntent.href)) {
        setPendingIntent(null);
        setRetryNeeded(false);
      } else {
        setRetryNeeded(true);
      }
      return;
    }
    const transition = stepWalkthroughTo(effectiveState, pendingIntent.step, pathname);
    if (transition.navigateTo && !safeNavigate(transition.navigateTo)) {
      setRetryNeeded(true);
      return;
    }
    setPendingIntent(null);
    setRetryNeeded(false);
    setTourState(transition.state);
  }, [active, effectiveState, pathname, pendingIntent, routerReady, safeNavigate, safePush]);

  if (!active) return null;

  const openInvite = () => {
    if (safePush("/pair-new")) {
      setPendingIntent(null);
      setRetryNeeded(false);
      return;
    }
    setPendingIntent({ kind: "push", href: "/pair-new" });
    setRetryNeeded(true);
  };

  const steps = buildSteps(server, openInvite);
  const step = effectiveState.step;
  const cur = steps[Math.min(step, steps.length - 1)]!;
  const isLast = step >= steps.length - 1;

  const goToStep = (nextStep: number) => {
    const clamped = clampWalkthroughStep(nextStep);
    const transition = stepWalkthroughTo(effectiveState, clamped, pathname);
    if (transition.navigateTo) {
      if (!safeNavigate(transition.navigateTo)) {
        setPendingIntent({ kind: "step", step: clamped });
        setRetryNeeded(true);
        return;
      }
    }
    setPendingIntent(null);
    setRetryNeeded(false);
    setTourState(transition.state);
    if (mode === "auto") {
      useSettings.getState().set({ walkthroughStep: clamped });
    }
  };

  const retryPendingNavigation = () => {
    if (pendingIntent?.kind === "push") {
      if (safePush(pendingIntent.href)) {
        setPendingIntent(null);
        setRetryNeeded(false);
      }
      return;
    }
    const targetStep = pendingIntent?.kind === "step" ? pendingIntent.step : step;
    const transition = stepWalkthroughTo(effectiveState, targetStep, pathname);
    const dest = transition.navigateTo ?? cur.route;
    if (safeNavigate(dest)) {
      setPendingIntent(null);
      setRetryNeeded(false);
      setTourState(transition.state);
    }
  };

  const baseHint = resolveWalkthroughDisplayHint(step, cur.actionHint, pathname, effectiveState.pendingRoute);
  const displayActionHint = retryNeeded
    ? "页面刚完成切换，点右侧重试或下一步即可继续"
    : baseHint;

  const closeTour = async (kind: "complete" | "skip") => {
    setPendingIntent(null);
    setRetryNeeded(false);
    useSettings.getState().set({ walkthroughStep: 0 });
    if (mode === "replay") {
      useLive.setState({ tutorialReplayOpen: false });
      return;
    }
    const nextStatus = kind === "complete" ? 2 : 1;
    useSettings.getState().set({ tutorialStatus: nextStatus });
    const token = await loadToken();
    await persistTutorialStatus(server, token, nextStatus);
    if (kind === "complete") {
      safeNavigate("/agents");
    }
  };

  return (
    <View
      pointerEvents="box-none"
      style={{
        position: "absolute",
        left: compact ? space.sm : space.md,
        right: compact ? space.sm : space.md,
        bottom: Math.max(62, 56 + insets.bottom) + (compact ? 6 : space.sm),
        zIndex: 90,
      }}
    >
      <View
        style={{
          backgroundColor: p.surface,
          borderRadius: radius.card,
          borderWidth: 1.5,
          borderColor: p.primary,
          padding: compact ? 11 : space.md,
          gap: compact ? 6 : 7,
          shadowColor: "#000",
          shadowOffset: { width: 0, height: 10 },
          shadowOpacity: p.dark ? 0.45 : 0.18,
          shadowRadius: 18,
          elevation: 10,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: 5,
              backgroundColor: p.accentContainer,
              borderRadius: radius.pill,
              paddingHorizontal: compact ? 8 : 10,
              paddingVertical: 2.5,
            }}
          >
            <MaterialCommunityIcons name={cur.icon} size={13} color={p.accentText} />
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: compact ? 11 : 11.5, color: p.accentText }}>
              {step + 1} / {steps.length} · {cur.badge}
            </Text>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={mode === "replay" ? "退出引导" : "跳过引导"}
            onPress={() => void closeTour(mode === "replay" ? "complete" : "skip")}
            style={{ paddingHorizontal: 8, paddingVertical: 3 }}
          >
            <Text style={{ fontSize: 12, fontFamily: fonts.bodyBold, color: p.muted }}>
              {mode === "replay" ? "退出" : "跳过"}
            </Text>
          </Pressable>
        </View>

        <Text
          style={{
            fontFamily: fonts.bodyBold,
            fontSize: compact ? 14 : 15,
            color: p.ink,
            lineHeight: compact ? 19 : 21,
          }}
        >
          {cur.title}
        </Text>
        <Text
          style={{
            fontSize: compact ? 12 : 12.5,
            color: p.muted,
            lineHeight: compact ? 17 : 18.5,
          }}
        >
          {cur.body}
        </Text>

        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: 6,
            backgroundColor: p.surface2,
            borderRadius: radius.md,
            paddingHorizontal: compact ? 8 : 10,
            paddingVertical: compact ? 5 : 6,
          }}
        >
          <MaterialCommunityIcons name="compass-outline" size={14} color={p.accentText} />
          <Text style={{ flex: 1, fontSize: compact ? 11.5 : 12, fontFamily: fonts.bodyBold, color: p.accentText }}>
            {displayActionHint}
          </Text>
          {retryNeeded ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重试跳转"
              onPress={retryPendingNavigation}
              style={{
                paddingHorizontal: 8,
                paddingVertical: 3,
                borderRadius: radius.sm,
                backgroundColor: p.accentContainer,
              }}
            >
              <Text style={{ fontSize: 11.5, fontFamily: fonts.bodyBold, color: p.accentText }}>重试</Text>
            </Pressable>
          ) : null}
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8, paddingTop: 2 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            {step > 0 ? (
              <Pressable
                accessibilityRole="button"
                onPress={() => goToStep(step - 1)}
                style={{
                  paddingHorizontal: compact ? 9 : 10,
                  paddingVertical: compact ? 6 : 7,
                  borderRadius: radius.md,
                  backgroundColor: p.surface2,
                }}
              >
                <Text style={{ fontSize: 12.5, fontFamily: fonts.bodyBold, color: p.ink }}>上一步</Text>
              </Pressable>
            ) : null}
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 6 : 8 }}>
            {cur.extraAction ? (
              <Pressable
                accessibilityRole="button"
                onPress={cur.extraAction.run}
                style={{
                  paddingHorizontal: compact ? 10 : 11,
                  paddingVertical: compact ? 6 : 7,
                  borderRadius: radius.md,
                  backgroundColor: p.accentContainer,
                }}
              >
                <Text style={{ fontSize: 12.5, fontFamily: fonts.bodyBold, color: p.accentText }}>{cur.extraAction.label}</Text>
              </Pressable>
            ) : null}
            <Pressable
              accessibilityRole="button"
              onPress={() => {
                if (isLast) void closeTour("complete");
                else goToStep(step + 1);
              }}
              style={{
                paddingHorizontal: compact ? 12 : 14,
                paddingVertical: compact ? 6 : 7,
                borderRadius: radius.md,
                backgroundColor: p.primary,
              }}
            >
              <Text style={{ fontSize: 12.5, fontFamily: fonts.bodyBold, color: p.onPrimary }}>
                {isLast ? "完成引导" : "下一步"}
              </Text>
            </Pressable>
          </View>
        </View>
      </View>
    </View>
  );
}
