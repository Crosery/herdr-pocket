import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, TextInput, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { usePathname, useSegments } from "expo-router";
import { mobileRouter as router } from "../lib/routerReadiness";
import {
  LIVE_AVATAR_BACKGROUND_HEX, MINIMAL_ONBOARDING_STEPS, PROVIDER_PRESETS,
  buildAutoFailoverCandidates,
  buildOnboardingEnginePlan,
  createDefaultLiveAvatarRig,
  isLiveAvatarId,
  type AcpHarnessInfoView,
  type AssistantOnboardingStepId,
  type Device,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarRigConfigV1,
  type ModelProtocol,
  type ModelRef,
  type OnboardingEngineChoice,
  type ProviderPatch,
} from "@herdr-pocket/protocol";
import { pushGlobalAppearanceSettings } from "../lib/assistant";
import {
  applyAssistantOnboarding,
  changeConfig,
  fetchAcpHarnesses,
  loadConfig,
  patchOnboardingLifecycle,
  testDraft,
  useAssistantConfig,
} from "../lib/assistantConfig";
import { loadToken } from "../lib/auth";
import {
  ASSISTANT_CUSTOM_NAME_MAX_LEN,
  DEFAULT_ASSISTANT_NAME,
  DEFAULT_MOBILE_COMPANION_ID,
  MOBILE_COMPANION_CHARACTERS,
  resolveAssistantDisplayName,
  resolveMobileCompanionCharacter,
  type MobileCompanionCharacterId,
} from "../lib/mobileCompanion";
import {
  LEGACY_RELAY_ONBOARDING_LOCAL_TOAST,
  isLocalAssistantOnboardingDismissed,
  isMobileAssistantTabRoute,
  markLocalAssistantOnboardingDismissed,
  shouldAutoOpenMobileAssistantOnboarding,
  subscribeLocalOnboardingDismissals,
} from "../lib/mobileAssistantOnboarding";
import { MOBILE_LIVE_AVATAR_PRESET_LIST } from "../lib/liveAvatarPresets";
import { persistTutorialStatus } from "../lib/relay";
import { useLive, useSettings, showAppToast } from "../lib/store";
import { selectAgentHarnessesSignature, selectOnlineHostsSignature } from "../lib/mobileOnboardingSelectors";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors } from "../theme/tokens";
import { LiveAvatarDiySheet } from "./LiveAvatarDiySheet";
import { LiveDynamicAvatar } from "./LiveDynamicAvatar";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { MobileLivingCompanion } from "./MobileLivingCompanion";
import { markMobileAssistantPageOnboardingSeen, useMobileAssistantPageOnboardingReady } from "../lib/mobileAssistantPageOnboardingState";
import { MobileOnboardingPhoneCard, MobileOnboardingPhoneLaunchHost } from "./MobileOnboardingPhoneCard";
import { PocketButton, PocketSheet, PocketSpinner } from "./pocket";
import { PocketKeyboardAvoidingView } from "./PocketKeyboardAvoidingView";
import { Row, RowDivider, Toggle } from "./rows";
import { HarnessAvatar } from "./ui";

/** Default 2.5D pure-white dynamic preset selected when toggling DIY ON inside Mobile onboarding. */
const DEFAULT_MOBILE_ONBOARDING_LIVE_PRESET_ID: LiveAvatarBuiltinPresetId = "cloud-lamb";
/** Centered minimal modal card max width on tablets & wide phones. */
const MOBILE_ONBOARDING_CARD_MAX_WIDTH = 432;

function MobileEngineChoiceIcon({
  choice,
  size,
  borderColor,
  accentColor,
}: {
  choice: OnboardingEngineChoice;
  size: number;
  borderColor: string;
  accentColor: string;
}) {
  return (
    <View
      style={{
        width: size,
        height: size,
        borderRadius: size >= 30 ? 9 : 6,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor,
        backgroundColor: LIVE_AVATAR_BACKGROUND_HEX,
        alignItems: "center",
        justifyContent: "center",
        overflow: "hidden",
      }}
    >
      {choice.mode === "acp" && choice.harnessId ? (
        <HarnessAvatar harness={choice.harnessId} isShell={false} size={Math.round(size * 0.68)} />
      ) : (
        <ModelBrandIcon
          model={choice.modelId}
          provider={choice.providerId}
          size={Math.round(size * 0.6)}
          color={accentColor}
        />
      )}
    </View>
  );
}

const FirstPaired = process.env.EXPO_PUBLIC_POCKET_FIRST_CHAT === "1"
  ? lazy(async () => ({default:(await import("./first/FirstMobileEntry")).PairedFirstMobileEntry})) : null;

export const MobileAssistantOnboardingModal = memo(function MobileAssistantOnboardingModal() {
  const p = usePalette();
  const hydrated = useSettings((s) => s.hydrated);
  const server = useSettings((s) => s.server);
  const lifecycle = useLive((s) => s.lifecycle);
  const lifecycleServerSynced = useLive((s) => s.lifecycleServerSynced);
  const lifecycleLegacyFallback = useLive((s) => s.lifecycleLegacyFallback);
  const manualOpen = useLive((s) => s.assistantOnboardingOpen);
  const configLoaded = useAssistantConfig((s) => s.config !== null);
  const legacyOnboardingCompleted = useAssistantConfig((s) => s.config?.onboardingCompleted);
  const pathname = usePathname();
  const segments = useSegments();
  const [, setDismissTick] = useState(0);

  useEffect(() => subscribeLocalOnboardingDismissals(() => setDismissTick((n) => n + 1)), []);

  const inAssistantView = isMobileAssistantTabRoute(pathname, segments);
  const pageOnb = useMobileAssistantPageOnboardingReady(server);
  const autoOpen = pageOnb.ready && !pageOnb.seen && (
    (hydrated && Boolean(server) && inAssistantView) ||
    shouldAutoOpenMobileAssistantOnboarding({
      hydrated, hasServer: Boolean(server), lifecycleServerSynced, lifecycle, lifecycleLegacyFallback,
      configLoaded, legacyOnboardingCompleted, server, inAssistantView,
      localDismissed: isLocalAssistantOnboardingDismissed(server),
    })
  );
  if (!manualOpen && !autoOpen) return <MobileOnboardingPhoneLaunchHost palette={p} />;
  const original = () => (
    <MobileAssistantOnboardingModalContent
      server={server}
      mode={manualOpen ? "manual" : "auto"}
      lifecycleLegacyFallback={lifecycleLegacyFallback}
    />
  );
  if(!FirstPaired || manualOpen) return original();
  if(!configLoaded) return null;
  return <Suspense fallback={null}><FirstPaired key={server} original={original}/></Suspense>;
});

function MobileAssistantOnboardingModalContent({
  server,
  mode,
  lifecycleLegacyFallback,
}: {
  server: string | null;
  mode: "auto" | "manual";
  lifecycleLegacyFallback: boolean;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const savedCompanionId = useSettings((s) => s.companionId);
  const savedLastBuiltInId = useSettings((s) => s.lastBuiltInCompanionId);
  const savedCustomName = useSettings((s) => s.assistantCustomName);
  const savedLiveDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const savedLiveRig = useSettings((s) => s.liveAvatarRig);
  const onlineHostsSig = useLive((s) => selectOnlineHostsSignature(s.devices));
  const agentHarnessesSig = useLive((s) => selectAgentHarnessesSignature(s.agents));
  const config = useAssistantConfig((s) => s.config);

  const onlineHosts = useMemo(
    () => Object.values(useLive.getState().devices).filter((d): d is Device => d.kind === "host" && d.online),
    [onlineHostsSig],
  );

  // Two-step minimal flow: Step 1 ("engine" · 引擎与 Auto) -> Step 2 ("identity" · 形象与名称)
  const [step, setStep] = useState<AssistantOnboardingStepId>("engine");
  const [maxVisitedIdx, setMaxVisitedIdx] = useState(0);
  const [skipping, setSkipping] = useState(false);

  // Step 1: silent recommended engine + inline swap drawer + Auto failover toggle
  const [acpDeviceId, setAcpDeviceId] = useState<string>("");
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const [selectedChoiceKey, setSelectedChoiceKey] = useState<string>("");
  const [altsOpen, setAltsOpen] = useState(false);
  const [autoFailover, setAutoFailover] = useState<boolean>(true);
  const userPickedChoiceRef = useRef(false);

  // Optional inline cloud provider quick-add
  const [showQuickAddCloud, setShowQuickAddCloud] = useState(false);
  const [presetId, setPresetId] = useState<string>(PROVIDER_PRESETS[0]?.id ?? "deepseek");
  const [provBaseUrl, setProvBaseUrl] = useState<string>(PROVIDER_PRESETS[0]?.baseUrl ?? "");
  const [provProtocol, setProvProtocol] = useState<ModelProtocol>(
    PROVIDER_PRESETS[0]?.protocol ?? "openai",
  );
  const [provApiKey, setProvApiKey] = useState<string>("");
  const [provModelName, setProvModelName] = useState<string>(
    PROVIDER_PRESETS[0]?.recommendedModel ?? "",
  );
  const [provTesting, setProvTesting] = useState(false);
  const [provSaving, setProvSaving] = useState(false);
  const [provNote, setProvNote] = useState<{ ok: boolean; text: string } | null>(null);

  // Step 2: pure-white animated avatars + optional DIY workshop + nickname
  const [avatarId, setAvatarId] = useState<MobileCompanionCharacterId>(DEFAULT_MOBILE_COMPANION_ID);
  const [nameInput, setNameInput] = useState<string>(DEFAULT_ASSISTANT_NAME);
  const [liveDiyEnabled, setLiveDiyEnabled] = useState<boolean>(savedLiveDiyEnabled);
  const [useLiveRig, setUseLiveRig] = useState<boolean>(
    () => savedLiveDiyEnabled && isLiveAvatarId(savedCompanionId) && savedLiveRig !== null,
  );
  const [liveRigDraft, setLiveRigDraft] = useState<LiveAvatarRigConfigV1>(
    () => savedLiveRig ?? createDefaultLiveAvatarRig(DEFAULT_MOBILE_ONBOARDING_LIVE_PRESET_ID),
  );
  const [diySheetOpen, setDiySheetOpen] = useState(false);
  const [phoneCardDismissed, setPhoneCardDismissed] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [finishing, setFinishing] = useState<boolean>(false);

  useEffect(() => {
    void loadConfig();
    const cfg = useAssistantConfig.getState().config;
    setAcpDeviceId(cfg?.acp?.deviceId ?? "");
    setAutoFailover(
      typeof cfg?.autoFailover === "boolean"
        ? cfg.autoFailover
        : cfg?.acp?.fallbackToModel !== false,
    );
    const baseCompanionId = isLiveAvatarId(savedCompanionId)
      ? savedLastBuiltInId || DEFAULT_MOBILE_COMPANION_ID
      : savedCompanionId || DEFAULT_MOBILE_COMPANION_ID;
    setAvatarId(resolveMobileCompanionCharacter(baseCompanionId).id);
    setLiveDiyEnabled(savedLiveDiyEnabled);
    setLiveRigDraft(
      savedLiveRig ?? createDefaultLiveAvatarRig(DEFAULT_MOBILE_ONBOARDING_LIVE_PRESET_ID),
    );
    setUseLiveRig(savedLiveDiyEnabled && isLiveAvatarId(savedCompanionId) && savedLiveRig !== null);
    setNameInput(savedCustomName || cfg?.name || DEFAULT_ASSISTANT_NAME);
    // Run once when modal content mounts on open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const scanHarnesses = useCallback(
    async (refresh = false) => {
      if (onlineHosts.length === 0) {
        setHarnesses([]);
        setScanDone(true);
        return;
      }
      setScanningHarnesses(true);
      try {
        const res = await fetchAcpHarnesses(acpDeviceId || undefined, refresh);
        setHarnesses(res.harnesses);
        setScanDone(true);
        if (refresh) {
          const count = res.harnesses.filter((h) => h.available && !h.authRequired).length;
          showAppToast(count > 0 ? `已找到 ${count} 款可用智能体` : "暂未检测到就绪的本地智能体");
        }
      } finally {
        setScanningHarnesses(false);
      }
    },
    [acpDeviceId, onlineHosts.length],
  );

  useEffect(() => {
    void scanHarnesses(false);
  }, [scanHarnesses]);

  const enginePlan = useMemo(
    () =>
      buildOnboardingEnginePlan({
        harnesses,
        agents: useLive.getState().agents,
        apiModels: config?.models,
        providers: config?.providers,
        onlineHostCount: onlineHosts.length,
        savedMode: config?.executionMode,
        savedAcp: config?.acp,
      }),
    [
      agentHarnessesSig,
      config?.acp,
      config?.executionMode,
      config?.models,
      config?.providers,
      harnesses,
      onlineHosts.length,
    ],
  );

  useEffect(() => {
    if (userPickedChoiceRef.current && selectedChoiceKey) {
      if (enginePlan.choices.some((c) => c.key === selectedChoiceKey)) return;
    }
    if (enginePlan.recommended && enginePlan.recommended.key !== selectedChoiceKey) {
      setSelectedChoiceKey(enginePlan.recommended.key);
    }
  }, [enginePlan.choices, enginePlan.recommended, selectedChoiceKey]);

  const activeChoice = useMemo<OnboardingEngineChoice | null>(() => {
    if (selectedChoiceKey) {
      const hit = enginePlan.choices.find((c) => c.key === selectedChoiceKey);
      if (hit) return hit;
    }
    return enginePlan.recommended ?? enginePlan.choices[0] ?? null;
  }, [enginePlan.choices, enginePlan.recommended, selectedChoiceKey]);

  const resolvedName = useMemo(() => resolveAssistantDisplayName(nameInput), [nameInput]);
  const selectedChar = useMemo(() => resolveMobileCompanionCharacter(avatarId), [avatarId]);

  const closeModal = useCallback(() => {
    useLive.setState({ assistantOnboardingOpen: false });
  }, []);

  const goToStep = useCallback(
    (target: AssistantOnboardingStepId) => {
      Haptics.selectionAsync().catch(() => undefined);
      setStep(target);
      setSubmitError(null);
      const idx = MINIMAL_ONBOARDING_STEPS.indexOf(target);
      if (idx >= 0) setMaxVisitedIdx((prev) => Math.max(prev, idx));
      if (mode === "auto" && !lifecycleLegacyFallback) {
        void patchOnboardingLifecycle({
          status: "in_progress",
          lastStep: target,
          ...(activeChoice ? { chosenMode: activeChoice.mode } : {}),
        }).catch(() => {});
      }
    },
    [activeChoice, lifecycleLegacyFallback, mode],
  );

  const handleSkipOrClose = async () => {
    if (mode === "manual") {
      closeModal();
      return;
    }
    setSkipping(true);
    markLocalAssistantOnboardingDismissed(server, "skipped");
    void markMobileAssistantPageOnboardingSeen(server, "dismissed");
    try {
      const wasLegacy = lifecycleLegacyFallback || useLive.getState().lifecycleLegacyFallback;
      if (!wasLegacy) {
        await patchOnboardingLifecycle({ status: "skipped", lastStep: step });
      }
      const isLegacyNow = wasLegacy || useLive.getState().lifecycleLegacyFallback;
      if (useSettings.getState().tutorialStatus === 0) {
        const token = await loadToken();
        await persistTutorialStatus(server, token, 1).catch(() => {});
      }
      showAppToast(
        isLegacyNow
          ? LEGACY_RELAY_ONBOARDING_LOCAL_TOAST
          : "已跳过，随时可在设置「助理使用引导」中重新打开",
      );
      closeModal();
    } catch {
      useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
      showAppToast(LEGACY_RELAY_ONBOARDING_LOCAL_TOAST);
      closeModal();
    } finally {
      setSkipping(false);
    }
  };

  const applyPreset = (id: string) => {
    setPresetId(id);
    const found = PROVIDER_PRESETS.find((x) => x.id === id);
    if (found) {
      setProvBaseUrl(found.baseUrl);
      setProvProtocol(found.protocol);
      setProvModelName(found.recommendedModel ?? "");
      setProvNote(null);
    }
  };

  const buildDraftProvider = (): { patch: ProviderPatch; model: string } | null => {
    const cleanUrl = provBaseUrl.trim();
    const cleanModel = provModelName.trim();
    if (!cleanUrl || !cleanModel) return null;
    const preset = PROVIDER_PRESETS.find((x) => x.id === presetId);
    return {
      patch: {
        id: preset?.id || "custom-api",
        label: preset?.label || "自定义服务商",
        protocol: provProtocol,
        baseUrl: cleanUrl,
        ...(preset?.auth ? { auth: preset.auth } : {}),
        ...(provApiKey.trim() ? { apiKey: provApiKey.trim() } : {}),
      },
      model: cleanModel,
    };
  };

  const handleTestQuickProvider = async () => {
    const draft = buildDraftProvider();
    if (!draft) {
      setProvNote({ ok: false, text: "请先填写接口地址和模型名称" });
      return;
    }
    setProvTesting(true);
    setProvNote(null);
    try {
      const res = await testDraft(draft.patch, draft.model);
      setProvNote({
        ok: res.ok,
        text: res.ok
          ? `连接成功${res.firstMs ? `（首字 ${(res.firstMs / 1000).toFixed(1)} 秒）` : ""}`
          : res.error || "测试未通过，请检查地址和密钥",
      });
    } finally {
      setProvTesting(false);
    }
  };

  const handleSaveQuickProvider = async () => {
    const draft = buildDraftProvider();
    if (!draft) {
      setProvNote({ ok: false, text: "请先填写接口地址和模型名称" });
      return;
    }
    setProvSaving(true);
    setProvNote(null);
    try {
      const nextRef: ModelRef = { provider: draft.patch.id, model: draft.model };
      const existingModels = useAssistantConfig.getState().config?.models ?? [];
      const mergedModels = [
        nextRef,
        ...existingModels.filter(
          (m) => !(m.provider === nextRef.provider && m.model === nextRef.model),
        ),
      ];
      await changeConfig({
        providers: [draft.patch],
        models: mergedModels,
        executionMode: "model",
        autoFailover,
      });
      userPickedChoiceRef.current = true;
      setSelectedChoiceKey(`cloud:${nextRef.provider}::${nextRef.model}`);
      setProvApiKey("");
      setShowQuickAddCloud(false);
      setAltsOpen(false);
      showAppToast("云端模型已保存");
    } catch (e) {
      setProvNote({ ok: false, text: (e as Error)?.message || "保存失败，请检查输入" });
    } finally {
      setProvSaving(false);
    }
  };

  const handleFinish = async (openPhoneAfter = false) => {
    setFinishing(true);
    setSubmitError(null);
    const activeLive = liveDiyEnabled && useLiveRig ? liveRigDraft : null;
    const effectiveAvatarId = activeLive ? activeLive.id : avatarId;
    const finalizeLocalClose = (legacyToast: boolean) => {
      markLocalAssistantOnboardingDismissed(server, "completed");
      void markMobileAssistantPageOnboardingSeen(server, "completed");
      useSettings.getState().set({
        liveAvatarDiyEnabled: liveDiyEnabled,
        ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
        companionId: effectiveAvatarId,
        assistantCustomName: resolvedName,
      });
      closeModal();
      router.navigate("/");
      showAppToast(legacyToast ? LEGACY_RELAY_ONBOARDING_LOCAL_TOAST : openPhoneAfter ? `${resolvedName} 已就绪，点击顶部手机图标即可打开助理的手机` : `${resolvedName} 已就绪`);
    };

    try {
      const wasLegacy = lifecycleLegacyFallback || useLive.getState().lifecycleLegacyFallback;
      if (wasLegacy) {
        if (mode === "auto" && useSettings.getState().tutorialStatus === 0) {
          const token = await loadToken();
          await persistTutorialStatus(server, token, 2).catch(() => {});
        }
        finalizeLocalClose(true);
        return;
      }

      const chosenMode = activeChoice?.mode ?? (config?.models?.length ? "model" : "acp");
      const chosenHarness = activeChoice?.harnessId || config?.acp?.harness || "claude";
      const chosenApiModel = activeChoice?.apiModel ?? config?.models?.[0] ?? null;

      if (chosenMode === "model" && chosenApiModel && config?.models?.length) {
        const reorderCloudModels = async () => {
          const latestCfg = useAssistantConfig.getState().config ?? config;
          const currentModels = latestCfg?.models ?? [];
          const first = currentModels[0];
          if (
            !first ||
            first.provider !== chosenApiModel.provider ||
            first.model !== chosenApiModel.model
          ) {
            const matched =
              currentModels.find(
                (m) => m.provider === chosenApiModel.provider && m.model === chosenApiModel.model,
              ) ?? chosenApiModel;
            const ordered = [
              matched,
              ...currentModels.filter(
                (m) => !(m.provider === matched.provider && m.model === matched.model),
              ),
            ];
            await changeConfig({ models: ordered, autoFailover });
          }
        };
        try {
          await reorderCloudModels();
        } catch (reorderErr) {
          const status = (reorderErr as { status?: number })?.status;
          const code = (reorderErr as { code?: string })?.code;
          if (status === 409 || code === "conflict") {
            await reorderCloudModels();
          } else {
            throw reorderErr;
          }
        }
      }

      const autoBackups = buildAutoFailoverCandidates({
        primaryHarness: chosenHarness,
        harnesses,
        autoFailover,
      });

      await applyAssistantOnboarding({
        name: resolvedName,
        avatarId: effectiveAvatarId,
        liveAvatarDiyEnabled: liveDiyEnabled,
        ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
        executionMode: chosenMode,
        autoFailover,
        ...(chosenMode === "acp"
          ? {
              acp: {
                ...config?.acp,
                deviceId: acpDeviceId || undefined,
                harness: chosenHarness,
                model: activeChoice?.modelId || "",
                permissionMode: config?.acp?.permissionMode === "ask" ? "ask" : "auto",
                fallbackToModel: autoFailover,
                fallbacks: autoBackups,
              },
            }
          : {}),
        subAssistant: {
          enabled: config?.subAssistant?.enabled !== false,
          autoMemory: config?.subAssistant?.autoMemory !== false,
          autoCalendar: config?.subAssistant?.autoCalendar !== false,
          autoWake: config?.subAssistant?.autoWake !== false,
        },
        presets: ["daily_memory_digest"],
        triggerGreeting: true,
      });

      const isLegacyNow = useLive.getState().lifecycleLegacyFallback;
      if (!isLegacyNow) {
        await pushGlobalAppearanceSettings({
          liveAvatarDiyEnabled: liveDiyEnabled,
          ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
          avatarId: effectiveAvatarId,
          customName: resolvedName,
        }).catch(() => {});
      }

      if (mode === "auto" && useSettings.getState().tutorialStatus === 0) {
        const token = await loadToken();
        await persistTutorialStatus(server, token, 2).catch(() => {});
      }

      finalizeLocalClose(isLegacyNow);
    } catch (e) {
      const status = (e as { status?: number })?.status;
      if (status === 404 || status === 405 || status === 501) {
        useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
        finalizeLocalClose(true);
        return;
      }
      const msg = (e as Error)?.message || "暂时没能保存，请重试";
      setSubmitError(msg);
      showAppToast(msg, { tone: "error" });
    } finally {
      setFinishing(false);
    }
  };

  const currentIdx = Math.max(0, MINIMAL_ONBOARDING_STEPS.indexOf(step));
  const selectedHost = onlineHosts.find((h) => h.id === acpDeviceId);
  const mintColor = statusColors("done", p).fg;
  const step1Title = activeChoice?.ready
    ? "助理已就绪"
    : scanningHarnesses && !scanDone
      ? "正在准备助理"
      : "选择助理引擎";
  const step1Subtitle = activeChoice?.ready
    ? activeChoice.mode === "acp"
      ? "已为你选好常用的智能体，直接点下一步即可开始。"
      : "已为你选好可用的云端模型，直接点下一步即可开始。"
    : scanningHarnesses && !scanDone
      ? "正在检测本机可用智能体…"
      : "暂未检测到就绪引擎，可添加云端模型或稍后再说。";

  return (
    <Modal
      visible
      transparent
      animationType="fade"
      statusBarTranslucent
      onRequestClose={() => void handleSkipOrClose()}
    >
      <PocketKeyboardAvoidingView
        insideModal
        style={{ flex: 1, backgroundColor: p.dark ? "rgba(0, 0, 0, 0.64)" : "rgba(15, 23, 42, 0.38)", justifyContent: "center", alignItems: "center", paddingHorizontal: space.md, paddingTop: Math.max(insets.top, 16), paddingBottom: Math.max(insets.bottom, 16) }}
      >
        <View style={{ width: "100%", maxWidth: MOBILE_ONBOARDING_CARD_MAX_WIDTH, maxHeight: "90%", borderRadius: 20, backgroundColor: p.surface, borderWidth: 1, borderColor: p.divider, overflow: "hidden", shadowColor: p.shadow, shadowOpacity: p.dark ? 0.55 : 0.16, shadowRadius: 24, shadowOffset: { width: 0, height: 12 }, elevation: 14 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 20, paddingTop: 18, paddingBottom: 6 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              {MINIMAL_ONBOARDING_STEPS.map((stepId, idx) => {
                const isOn = idx <= currentIdx;
                const isVisited = idx <= maxVisitedIdx;
                return (
                  <Pressable
                    key={stepId}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: stepId === step }}
                    accessibilityLabel={`步骤 ${idx + 1}`}
                    disabled={!isVisited}
                    onPress={() => {
                      if (isVisited) goToStep(stepId);
                    }}
                    style={{
                      width: 26,
                      height: 3.5,
                      borderRadius: 999,
                      backgroundColor: isOn ? p.primary : p.surface3,
                    }}
                  />
                );
              })}
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={mode === "manual" ? "关闭引导" : "稍后再说"}
              hitSlop={10}
              disabled={skipping}
              onPress={() => void handleSkipOrClose()}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
                {mode === "manual" ? "关闭" : skipping ? "处理中…" : "稍后再说"}
              </Text>
            </Pressable>
          </View>

          <ScrollView
            contentContainerStyle={{
              paddingHorizontal: 20,
              paddingTop: 8,
              paddingBottom: 16,
              gap: 14,
            }}
            keyboardShouldPersistTaps="handled"
          >
            {step === "engine" ? (
              <View style={{ gap: 14 }}>
                <View style={{ gap: 4 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 18, color: p.ink }}>
                    {step1Title}
                  </Text>
                  <Text style={{ fontFamily: fonts.body, fontSize: 13, lineHeight: 19, color: p.muted }}>
                    {step1Subtitle}
                  </Text>
                </View>

                {/* Single clean unified engine card + inline expandable list */}
                <View
                  style={{
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: p.divider,
                    backgroundColor: p.surface,
                    overflow: "hidden",
                  }}
                >
                  {activeChoice ? (
                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 12,
                        paddingHorizontal: 14,
                        paddingVertical: 13,
                        backgroundColor: p.surface2,
                      }}
                    >
                      <MobileEngineChoiceIcon
                        choice={activeChoice}
                        size={34}
                        borderColor={p.divider}
                        accentColor={p.accentText}
                      />
                      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                          <Text
                            numberOfLines={1}
                            style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink, flexShrink: 1 }}
                          >
                            {activeChoice.name}
                          </Text>
                          {activeChoice.recommended ? (
                            <View
                              style={{
                                paddingHorizontal: 7,
                                paddingVertical: 1,
                                borderRadius: 999,
                                backgroundColor: p.dark ? "rgba(74, 222, 128, 0.16)" : "rgba(22, 163, 74, 0.14)",
                              }}
                            >
                              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: mintColor }}>
                                推荐
                              </Text>
                            </View>
                          ) : null}
                        </View>
                        <Text
                          numberOfLines={1}
                          style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}
                        >
                          {activeChoice.modelLabel} · {activeChoice.statusText}
                        </Text>
                      </View>
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel="更换引擎"
                        accessibilityState={{ expanded: altsOpen }}
                        onPress={() => {
                          Haptics.selectionAsync().catch(() => undefined);
                          setAltsOpen((v) => !v);
                        }}
                        style={{
                          height: 28,
                          paddingHorizontal: 10,
                          borderRadius: 8,
                          borderWidth: 1,
                          borderColor: altsOpen ? p.primary : p.divider,
                          backgroundColor: p.surface,
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 3,
                        }}
                      >
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: altsOpen ? p.ink : p.muted }}>
                          更换
                        </Text>
                        <MaterialCommunityIcons
                          name={altsOpen ? "chevron-up" : "chevron-down"}
                          size={14}
                          color={altsOpen ? p.ink : p.muted}
                        />
                      </Pressable>
                    </View>
                  ) : (
                    <View style={{ padding: 14, gap: 10, backgroundColor: p.surface2 }}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                        {scanningHarnesses ? <PocketSpinner size={14} /> : null}
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                          {scanningHarnesses ? "正在检测本机可用智能体…" : "暂未检测到就绪引擎"}
                        </Text>
                      </View>
                      <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                        {onlineHosts.length > 0
                          ? "可在电脑登录常用智能体后重新检测，或直接添加云端模型。"
                          : "当前没有在线电脑，可直接添加云端模型立即对话。"}
                      </Text>
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        {onlineHosts.length > 0 ? (
                          <PocketButton
                            size="sm"
                            variant="soft"
                            disabled={scanningHarnesses}
                            onPress={() => void scanHarnesses(true)}
                          >
                            重新检测
                          </PocketButton>
                        ) : null}
                        <PocketButton
                          size="sm"
                          variant="soft"
                          onPress={() => {
                            setAltsOpen(true);
                            setShowQuickAddCloud(true);
                          }}
                        >
                          添加云端模型
                        </PocketButton>
                      </View>
                    </View>
                  )}

                  {altsOpen ? (
                    <View
                      style={{
                        borderTopWidth: StyleSheet.hairlineWidth,
                        borderTopColor: p.divider,
                        padding: 8,
                        gap: 4,
                        backgroundColor: p.surface,
                      }}
                    >
                      {onlineHosts.length > 1 ? (
                        <Pressable
                          onPress={() => setHostSheetOpen(true)}
                          style={{
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            paddingHorizontal: 8,
                            paddingVertical: 6,
                            borderBottomWidth: StyleSheet.hairlineWidth,
                            borderBottomColor: p.divider,
                            marginBottom: 4,
                          }}
                        >
                          <Text style={{ fontSize: 12, color: p.muted }}>运行电脑</Text>
                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.ink }}>
                            {selectedHost ? selectedHost.name : "自动选择在线电脑"}
                          </Text>
                        </Pressable>
                      ) : null}

                      {!showQuickAddCloud ? (
                        <>
                          {enginePlan.choices.map((choice) => {
                            const selected = activeChoice?.key === choice.key;
                            return (
                              <Pressable
                                key={choice.key}
                                accessibilityRole="radio"
                                accessibilityState={{ checked: selected }}
                                onPress={() => {
                                  Haptics.selectionAsync().catch(() => undefined);
                                  userPickedChoiceRef.current = true;
                                  setSelectedChoiceKey(choice.key);
                                  setAltsOpen(false);
                                }}
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  gap: 10,
                                  paddingHorizontal: 9,
                                  paddingVertical: 8,
                                  borderRadius: 9,
                                  backgroundColor: selected ? p.accentContainer : "transparent",
                                }}
                              >
                                <MobileEngineChoiceIcon
                                  choice={choice}
                                  size={24}
                                  borderColor={p.divider}
                                  accentColor={p.accentText}
                                />
                                <View style={{ flex: 1, minWidth: 0 }}>
                                  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                    <Text
                                      numberOfLines={1}
                                      style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.ink, flexShrink: 1 }}
                                    >
                                      {choice.name}
                                    </Text>
                                    {!choice.ready ? (
                                      <Text style={{ fontSize: 10.5, color: p.muted }}>
                                        {choice.statusText}
                                      </Text>
                                    ) : null}
                                  </View>
                                  <Text
                                    numberOfLines={1}
                                    style={{ fontFamily: fonts.mono, fontSize: 11, color: p.faint }}
                                  >
                                    {choice.modelLabel}
                                  </Text>
                                </View>
                                {selected ? (
                                  <MaterialCommunityIcons name="check" size={16} color={p.accentText} />
                                ) : null}
                              </Pressable>
                            );
                          })}

                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              borderTopWidth: StyleSheet.hairlineWidth,
                              borderTopColor: p.divider,
                              paddingTop: 8,
                              paddingHorizontal: 6,
                              marginTop: 4,
                            }}
                          >
                            {onlineHosts.length > 0 ? (
                              <Pressable
                                disabled={scanningHarnesses}
                                onPress={() => void scanHarnesses(true)}
                                hitSlop={8}
                              >
                                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
                                  {scanningHarnesses ? "检测中…" : "重新检测"}
                                </Text>
                              </Pressable>
                            ) : (
                              <View />
                            )}
                            <Pressable onPress={() => setShowQuickAddCloud(true)} hitSlop={8}>
                              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>
                                添加云端模型
                              </Text>
                            </Pressable>
                          </View>
                        </>
                      ) : (
                        <View style={{ padding: 4, gap: 9 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
                              添加云端模型
                            </Text>
                            <Pressable onPress={() => setShowQuickAddCloud(false)} hitSlop={8}>
                              <Text style={{ fontSize: 12, color: p.accentText }}>返回列表</Text>
                            </Pressable>
                          </View>
                          <ScrollView
                            horizontal
                            showsHorizontalScrollIndicator={false}
                            contentContainerStyle={{ gap: 6 }}
                          >
                            {PROVIDER_PRESETS.slice(0, 8).map((item) => {
                              const active = item.id === presetId;
                              return (
                                <Pressable
                                  key={item.id}
                                  onPress={() => applyPreset(item.id)}
                                  style={{
                                    paddingHorizontal: 10,
                                    paddingVertical: 5,
                                    borderRadius: radius.pill,
                                    borderWidth: 1,
                                    borderColor: active ? p.primary : p.divider,
                                    backgroundColor: active ? p.accentContainer : p.surface2,
                                  }}
                                >
                                  <Text
                                    style={{
                                      fontSize: 11.5,
                                      fontFamily: active ? fonts.bodyBold : fonts.body,
                                      color: active ? p.accentText : p.ink,
                                    }}
                                  >
                                    {item.label}
                                  </Text>
                                </Pressable>
                              );
                            })}
                          </ScrollView>
                          <TextInput
                            value={provBaseUrl}
                            onChangeText={setProvBaseUrl}
                            placeholder="接口地址（https://...）"
                            placeholderTextColor={p.faint}
                            autoCapitalize="none"
                            autoCorrect={false}
                            style={{
                              fontFamily: fonts.mono,
                              fontSize: 12.5,
                              color: p.ink,
                              backgroundColor: p.surface2,
                              borderRadius: radius.sm,
                              borderWidth: 1,
                              borderColor: p.divider,
                              paddingHorizontal: 10,
                              paddingVertical: 8,
                            }}
                          />
                          <TextInput
                            value={provApiKey}
                            onChangeText={setProvApiKey}
                            placeholder={provProtocol === "ollama" ? "本地服务可留空" : "接口密钥（sk-...）"}
                            placeholderTextColor={p.faint}
                            secureTextEntry
                            autoCapitalize="none"
                            autoCorrect={false}
                            style={{
                              fontFamily: fonts.mono,
                              fontSize: 12.5,
                              color: p.ink,
                              backgroundColor: p.surface2,
                              borderRadius: radius.sm,
                              borderWidth: 1,
                              borderColor: p.divider,
                              paddingHorizontal: 10,
                              paddingVertical: 8,
                            }}
                          />
                          <TextInput
                            value={provModelName}
                            onChangeText={setProvModelName}
                            placeholder="模型名称（例如 deepseek-chat）"
                            placeholderTextColor={p.faint}
                            autoCapitalize="none"
                            autoCorrect={false}
                            style={{
                              fontFamily: fonts.mono,
                              fontSize: 12.5,
                              color: p.ink,
                              backgroundColor: p.surface2,
                              borderRadius: radius.sm,
                              borderWidth: 1,
                              borderColor: p.divider,
                              paddingHorizontal: 10,
                              paddingVertical: 8,
                            }}
                          />
                          {provNote ? (
                            <Text style={{ fontSize: 12, color: provNote.ok ? mintColor : p.error }}>
                              {provNote.text}
                            </Text>
                          ) : null}
                          <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
                            <PocketButton
                              size="sm"
                              variant="ghost"
                              loading={provTesting}
                              disabled={provSaving}
                              onPress={() => void handleTestQuickProvider()}
                            >
                              测试连接
                            </PocketButton>
                            <PocketButton
                              size="sm"
                              variant="soft"
                              loading={provSaving}
                              disabled={provTesting}
                              onPress={() => void handleSaveQuickProvider()}
                            >
                              保存并使用
                            </PocketButton>
                          </View>
                        </View>
                      )}
                    </View>
                  ) : null}
                </View>

                {/* Default-ON, toggleable Auto failover row */}
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 12,
                    paddingHorizontal: 14,
                    paddingVertical: 13,
                    borderRadius: 14,
                    borderWidth: 1,
                    borderColor: p.divider,
                    backgroundColor: p.surface,
                  }}
                >
                  <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                        自动容灾切换
                      </Text>
                      <View
                        style={{
                          paddingHorizontal: 7,
                          paddingVertical: 1,
                          borderRadius: 999,
                          backgroundColor: p.accentContainer,
                        }}
                      >
                        <Text style={{ fontFamily: fonts.bodySemi, fontSize: 10.5, color: p.accentText }}>
                          Auto
                        </Text>
                      </View>
                    </View>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>
                      {autoFailover
                        ? "主引擎额度不足或离线时自动切换可用备用"
                        : "已关闭，仅使用当前所选引擎"}
                    </Text>
                  </View>
                  <Toggle
                    label="自动容灾切换"
                    value={autoFailover}
                    onChange={(next) => {
                      Haptics.selectionAsync().catch(() => undefined);
                      setAutoFailover(next);
                    }}
                  />
                </View>
              </View>
            ) : (
              <View style={{ gap: 14 }}>
                <View style={{ gap: 4 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 18, color: p.ink }}>
                    选个形象
                  </Text>
                  <Text style={{ fontFamily: fonts.body, fontSize: 13, lineHeight: 19, color: p.muted }}>
                    全部为纯白底动态头像，选中后全端同步。
                  </Text>
                </View>

                {/* Live avatar hero preview + inline nickname input */}
                <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                  <View
                    style={{
                      width: 68,
                      height: 68,
                      borderRadius: 18,
                      backgroundColor: LIVE_AVATAR_BACKGROUND_HEX,
                      borderWidth: 1,
                      borderColor: liveDiyEnabled && useLiveRig ? p.primary : p.divider,
                      alignItems: "center",
                      justifyContent: "center",
                      overflow: "hidden",
                    }}
                  >
                    {liveDiyEnabled && useLiveRig ? (
                      <LiveDynamicAvatar
                        rig={liveRigDraft}
                        size={60}
                        mood="greeting"
                        interactive
                        shape="rounded"
                        accessibilityLabel={`${resolvedName} 纯白底动态形象预览`}
                      />
                    ) : (
                      <MobileLivingCompanion
                        characterId={selectedChar.id}
                        ignoreLiveRig
                        mood="greeting"
                        pauseWhenIdle={false}
                        size={60}
                        accessibilityLabel={`${resolvedName} 动态头像预览`}
                      />
                    )}
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                    <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.muted }}>
                      助理名称
                    </Text>
                    <TextInput
                      value={nameInput}
                      onChangeText={setNameInput}
                      maxLength={ASSISTANT_CUSTOM_NAME_MAX_LEN}
                      placeholder="例如：小羊、阿柚"
                      placeholderTextColor={p.faint}
                      style={{
                        fontFamily: fonts.body,
                        fontSize: 14,
                        color: p.ink,
                        backgroundColor: p.surface2,
                        borderRadius: radius.sm,
                        borderWidth: 1,
                        borderColor: p.divider,
                        paddingHorizontal: 11,
                        paddingVertical: 8,
                      }}
                    />
                  </View>
                </View>

                {/* 6 Pure-white animated companion tiles */}
                <View
                  style={{
                    flexDirection: "row",
                    flexWrap: "wrap",
                    gap: 8,
                  }}
                >
                  {MOBILE_COMPANION_CHARACTERS.map((char) => {
                    const active = !(liveDiyEnabled && useLiveRig) && char.id === selectedChar.id;
                    return (
                      <Pressable
                        key={char.id}
                        accessibilityRole="radio"
                        accessibilityState={{ selected: active }}
                        accessibilityLabel={char.tagline}
                        onPress={() => {
                          Haptics.selectionAsync().catch(() => undefined);
                          setAvatarId(char.id);
                          setUseLiveRig(false);
                        }}
                        style={{
                          width: "31%",
                          flexGrow: 1,
                          paddingVertical: 8,
                          paddingHorizontal: 6,
                          borderRadius: 14,
                          alignItems: "center",
                          gap: 4,
                          backgroundColor: LIVE_AVATAR_BACKGROUND_HEX,
                          borderWidth: active ? 2 : 1,
                          borderColor: active ? p.primary : p.divider,
                        }}
                      >
                        <MobileLivingCompanion
                          characterId={char.id}
                          ignoreLiveRig
                          mood={active ? "greeting" : "idle"}
                          pauseWhenIdle={false}
                          size={44}
                        />
                        <Text
                          numberOfLines={1}
                          style={{ fontFamily: fonts.bodySemi, fontSize: 11.5, color: "#18181b" }}
                        >
                          {char.name}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>

                {/* Optional DIY dynamic avatar workshop toggle (default OFF) */}
                <View
                  style={{
                    padding: 12,
                    borderRadius: 14,
                    borderWidth: liveDiyEnabled ? 1.5 : 1,
                    borderColor: liveDiyEnabled ? p.primary : p.divider,
                    backgroundColor: p.surface2,
                    gap: 10,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
                        动态形象工坊（实验性）
                      </Text>
                      <Text style={{ fontFamily: fonts.body, fontSize: 11.5, color: p.muted }}>
                        默认关闭，开启后可自由搭配纯白底 2.5D 动态形象
                      </Text>
                    </View>
                    <Toggle
                      value={liveDiyEnabled}
                      label="开启动态形象工坊（实验性）"
                      onChange={(next) => {
                        Haptics.selectionAsync().catch(() => undefined);
                        setLiveDiyEnabled(next);
                        if (next) {
                          setUseLiveRig(true);
                        } else {
                          setUseLiveRig(false);
                          setDiySheetOpen(false);
                        }
                      }}
                    />
                  </View>

                  {liveDiyEnabled ? (
                    <View style={{ gap: 8 }}>
                      <View style={{ flexDirection: "row", gap: 8 }}>
                        {MOBILE_LIVE_AVATAR_PRESET_LIST.map((preset) => {
                          const selected = useLiveRig && liveRigDraft.presetId === preset.id;
                          const presetRig =
                            liveRigDraft.presetId === preset.id
                              ? liveRigDraft
                              : createDefaultLiveAvatarRig(preset.id);
                          return (
                            <Pressable
                              key={preset.id}
                              accessibilityRole="radio"
                              accessibilityState={{ selected }}
                              accessibilityLabel={`${preset.name} 纯白底动态形象`}
                              onPress={() => {
                                Haptics.selectionAsync().catch(() => undefined);
                                setUseLiveRig(true);
                                setLiveRigDraft((prev) =>
                                  prev.presetId === preset.id
                                    ? prev
                                    : createDefaultLiveAvatarRig(preset.id),
                                );
                              }}
                              style={{
                                flex: 1,
                                alignItems: "center",
                                gap: 5,
                                paddingVertical: 8,
                                paddingHorizontal: 5,
                                borderRadius: 12,
                                backgroundColor: selected ? p.accentContainer : p.surface,
                                borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                                borderColor: selected ? p.primary : p.divider,
                              }}
                            >
                              <View
                                style={{
                                  width: 48,
                                  height: 48,
                                  borderRadius: 12,
                                  backgroundColor: LIVE_AVATAR_BACKGROUND_HEX,
                                  borderWidth: StyleSheet.hairlineWidth,
                                  borderColor: p.divider,
                                  alignItems: "center",
                                  justifyContent: "center",
                                  overflow: "hidden",
                                }}
                              >
                                <LiveDynamicAvatar
                                  rig={presetRig}
                                  size={44}
                                  mood={selected ? "greeting" : "idle"}
                                  interactive
                                  shape="rounded"
                                />
                              </View>
                              <Text
                                numberOfLines={1}
                                style={{ fontFamily: fonts.bodyBold, fontSize: 12, color: p.ink }}
                              >
                                {preset.name}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>
                      <PocketButton
                        size="sm"
                        variant="soft"
                        onPress={() => {
                          useSettings.getState().set({
                            liveAvatarDiyEnabled: true,
                            liveAvatarRig: liveRigDraft,
                          });
                          setDiySheetOpen(true);
                        }}
                      >
                        打开动态形象工坊微调
                      </PocketButton>
                    </View>
                  ) : null}
                </View>

                {!phoneCardDismissed ? (
                  <MobileOnboardingPhoneCard palette={p} assistantName={resolvedName} disabled={finishing} onOpenPhone={() => void handleFinish(true)} onDismiss={() => setPhoneCardDismissed(true)} />
                ) : null}

                {submitError ? <Text style={{ color: p.error, fontSize: 12.5 }}>{submitError}</Text> : null}
              </View>
            )}
          </ScrollView>

          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 20, paddingVertical: 13, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: p.divider, gap: 10 }}>
            {step === "engine" ? (
              <Text numberOfLines={1} style={{ fontSize: 11.5, color: p.faint, flex: 1 }}>随时可在输入框底部修改</Text>
            ) : (
              <PocketButton size="sm" variant="ghost" disabled={finishing} onPress={() => goToStep("engine")}>上一步</PocketButton>
            )}
            {step === "engine" ? (
              <PocketButton variant="primary" onPress={() => goToStep("identity")}>下一步</PocketButton>
            ) : (
              <PocketButton variant="primary" loading={finishing} onPress={() => void handleFinish(false)}>开始对话</PocketButton>
            )}
          </View>
        </View>
      </PocketKeyboardAvoidingView>

      <PocketSheet
        visible={hostSheetOpen}
        onDismiss={() => setHostSheetOpen(false)}
        title="选择运行电脑"
      >
        <Row
          icon={!acpDeviceId ? "check-circle" : "laptop"}
          title="自动选择在线电脑"
          sub="优先使用当前在线的主力电脑"
          onPress={() => {
            setAcpDeviceId("");
            setScanDone(false);
            setHostSheetOpen(false);
          }}
        />
        {onlineHosts.map((host) => (
          <View key={host.id}>
            <RowDivider />
            <Row
              icon={host.id === acpDeviceId ? "check-circle" : "laptop"}
              title={host.name}
              sub="在线"
              onPress={() => {
                setAcpDeviceId(host.id);
                setScanDone(false);
                setHostSheetOpen(false);
              }}
            />
          </View>
        ))}
      </PocketSheet>

      {liveDiyEnabled && diySheetOpen ? (
        <LiveAvatarDiySheet
          visible={diySheetOpen}
          onDismiss={() => {
            setDiySheetOpen(false);
            const saved = useSettings.getState().liveAvatarRig;
            if (saved) {
              setLiveRigDraft(saved);
              setUseLiveRig(true);
            }
          }}
        />
      ) : null}
    </Modal>
  );
}
