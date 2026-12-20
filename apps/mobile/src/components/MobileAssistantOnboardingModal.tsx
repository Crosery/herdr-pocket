import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Haptics from "expo-haptics";
import { router, usePathname, useSegments } from "expo-router";
import {
  ACP_INLINE_INITIAL_VISIBLE_MODELS,
  ACP_INLINE_SEARCH_THRESHOLD,
  ACP_PICKER_PAGE_INCREMENT,
  LIVE_AVATAR_BACKGROUND_HEX,
  PROVIDER_PRESETS,
  clampAcpModelEffort,
  createDefaultLiveAvatarRig,
  filterAndWindowAcpModels,
  formatAcpHarnessLabel,
  formatAcpProbeStatus,
  formatEffortLabel,
  formatUserModelDisplayName,
  isLiveAvatarId,
  mergeAcpHarnessModelChoices,
  resolveAcpModelThinkingLevels,
  type AcpHarnessInfoView,
  type AcpModelOptionView,
  type AssistantExecutionMode,
  type AssistantOnboardingStepId,
  type Device,
  type LiveAvatarBuiltinPresetId,
  type LiveAvatarRigConfigV1,
  type ModelProtocol,
  type ModelRef,
  type ProviderPatch,
} from "@herdr-pocket/protocol";
import { pushGlobalAppearanceSettings } from "../lib/assistant";
import {
  applyAssistantOnboarding,
  changeConfig,
  fetchAcpHarnesses,
  fetchAcpModels,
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
  MOBILE_ONBOARDING_STEPS,
  formatMobileEngineDisplayName,
  isLocalAssistantOnboardingDismissed,
  isMobileAssistantTabRoute,
  markLocalAssistantOnboardingDismissed,
  mergeMobileAcpHarnesses,
  mobileOnboardingStepIndex,
  nextMobileOnboardingStep,
  prevMobileOnboardingStep,
  resolveMobileDefaultMode,
  resolveMobileInitialStep,
  shouldAutoOpenMobileAssistantOnboarding,
  subscribeLocalOnboardingDismissals,
  summarizeMobileEnvironment,
} from "../lib/mobileAssistantOnboarding";
import { MOBILE_LIVE_AVATAR_PRESET_LIST } from "../lib/liveAvatarPresets";
import { persistTutorialStatus } from "../lib/relay";
import { useLive, useSettings, showAppToast } from "../lib/store";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors } from "../theme/tokens";
import { LiveAvatarDiySheet } from "./LiveAvatarDiySheet";
import { LiveDynamicAvatar } from "./LiveDynamicAvatar";
import { ModelBrandIcon } from "./ModelBrandIcon";
import { MobileLivingCompanion } from "./MobileLivingCompanion";
import { PocketButton, PocketSheet, PocketSpinner } from "./pocket";
import { Row, RowDivider, Toggle } from "./rows";
import { Card, HarnessAvatar, PageBackground } from "./ui";

/** Default 2.5D pure-white dynamic preset selected when toggling DIY ON inside Mobile onboarding. */
const DEFAULT_MOBILE_ONBOARDING_LIVE_PRESET_ID: LiveAvatarBuiltinPresetId = "cloud-lamb";

export function MobileAssistantOnboardingModal() {
  const p = usePalette();
  const insets = useSafeAreaInsets();

  const hydrated = useSettings((s) => s.hydrated);
  const server = useSettings((s) => s.server);
  const savedCompanionId = useSettings((s) => s.companionId);
  const savedLastBuiltInId = useSettings((s) => s.lastBuiltInCompanionId);
  const savedCustomName = useSettings((s) => s.assistantCustomName);
  const savedLiveDiyEnabled = useSettings((s) => s.liveAvatarDiyEnabled);
  const savedLiveRig = useSettings((s) => s.liveAvatarRig);

  const devices = useLive((s) => s.devices);
  const agents = useLive((s) => s.agents);
  const lifecycle = useLive((s) => s.lifecycle);
  const lifecycleServerSynced = useLive((s) => s.lifecycleServerSynced);
  const lifecycleLegacyFallback = useLive((s) => s.lifecycleLegacyFallback);
  const manualOpen = useLive((s) => s.assistantOnboardingOpen);

  const config = useAssistantConfig((s) => s.config);
  const pathname = usePathname();
  const segments = useSegments();
  const [, setDismissTick] = useState(0);

  useEffect(() => subscribeLocalOnboardingDismissals(() => setDismissTick((n) => n + 1)), []);

  const isOnAssistantTab = isMobileAssistantTabRoute(pathname, segments);
  const localDismissed = isLocalAssistantOnboardingDismissed(server);

  const autoOpen = shouldAutoOpenMobileAssistantOnboarding({
    hydrated,
    hasServer: Boolean(server),
    lifecycleServerSynced,
    lifecycle,
    lifecycleLegacyFallback,
    configLoaded: config !== null,
    legacyOnboardingCompleted: config?.onboardingCompleted,
    server,
    inAssistantView: isOnAssistantTab,
    localDismissed,
  });
  const visible = manualOpen || autoOpen;
  const mode: "auto" | "manual" = manualOpen ? "manual" : "auto";

  const onlineHosts = useMemo(
    () => Object.values(devices).filter((d): d is Device => d.kind === "host" && d.online),
    [devices],
  );
  const envSummary = useMemo(() => summarizeMobileEnvironment(devices, agents), [agents, devices]);

  const [step, setStep] = useState<AssistantOnboardingStepId>("identity");
  const [maxVisitedIdx, setMaxVisitedIdx] = useState(0);
  const [skipConfirmOpen, setSkipConfirmOpen] = useState(false);
  const [skipping, setSkipping] = useState(false);

  // Step 1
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

  // Step 2
  const [execMode, setExecMode] = useState<AssistantExecutionMode>("acp");
  const [acpDeviceId, setAcpDeviceId] = useState<string>("");
  const [hostSheetOpen, setHostSheetOpen] = useState(false);
  const [acpHarness, setAcpHarness] = useState<string>("claude");
  const [acpModel, setAcpModel] = useState<string>("");
  const [acpEffort, setAcpEffort] = useState<string>("");
  const [autoApproveSafe, setAutoApproveSafe] = useState<boolean>(true);
  const [harnesses, setHarnesses] = useState<AcpHarnessInfoView[]>([]);
  const [liveModels, setLiveModels] = useState<AcpModelOptionView[]>([]);
  const [scanningHarnesses, setScanningHarnesses] = useState(false);
  const [loadingModels, setLoadingModels] = useState(false);
  const [scanDone, setScanDone] = useState(false);
  const [showMoreHarnesses, setShowMoreHarnesses] = useState(false);
  const userTouchedHarnessRef = useRef(false);

  // Step 2 API model & inline quick-add
  const [selectedApiModelKey, setSelectedApiModelKey] = useState<string>("");
  const [showQuickAdd, setShowQuickAdd] = useState(false);
  const [presetId, setPresetId] = useState<string>(PROVIDER_PRESETS[0]?.id ?? "deepseek");
  const [provBaseUrl, setProvBaseUrl] = useState<string>(PROVIDER_PRESETS[0]?.baseUrl ?? "");
  const [provProtocol, setProvProtocol] = useState<ModelProtocol>(PROVIDER_PRESETS[0]?.protocol ?? "openai");
  const [provApiKey, setProvApiKey] = useState<string>("");
  const [provModelName, setProvModelName] = useState<string>(PROVIDER_PRESETS[0]?.recommendedModel ?? "");
  const [provTesting, setProvTesting] = useState(false);
  const [provSaving, setProvSaving] = useState(false);
  const [provNote, setProvNote] = useState<{ ok: boolean; text: string } | null>(null);

  // Step 3
  const [autoMemoryAndTodo, setAutoMemoryAndTodo] = useState<boolean>(true);
  const [proactiveAlerts, setProactiveAlerts] = useState<boolean>(true);
  const [step3Ready, setStep3Ready] = useState<boolean>(false);
  const [step3Error, setStep3Error] = useState<string | null>(null);
  const [finishing, setFinishing] = useState<boolean>(false);

  const prevVisibleRef = useRef(false);

  useEffect(() => {
    const justOpened = visible && !prevVisibleRef.current;
    prevVisibleRef.current = visible;
    if (!justOpened) return;

    void loadConfig();
    const initStep = resolveMobileInitialStep(lifecycle, mode);
    setStep(initStep);
    setMaxVisitedIdx(mobileOnboardingStepIndex(initStep));
    setSkipConfirmOpen(false);
    setSkipping(false);
    setFinishing(false);
    setStep3Ready(false);
    setStep3Error(null);
    setShowMoreHarnesses(false);

    const baseCompanionId = isLiveAvatarId(savedCompanionId)
      ? (savedLastBuiltInId || DEFAULT_MOBILE_COMPANION_ID)
      : (savedCompanionId || DEFAULT_MOBILE_COMPANION_ID);
    const char = resolveMobileCompanionCharacter(baseCompanionId);
    setAvatarId(char.id);
    setLiveDiyEnabled(savedLiveDiyEnabled);
    setLiveRigDraft(savedLiveRig ?? createDefaultLiveAvatarRig(DEFAULT_MOBILE_ONBOARDING_LIVE_PRESET_ID));
    setUseLiveRig(savedLiveDiyEnabled && isLiveAvatarId(savedCompanionId) && savedLiveRig !== null);
    setDiySheetOpen(false);
    setNameInput(savedCustomName || config?.name || DEFAULT_ASSISTANT_NAME);

    const cfg = useAssistantConfig.getState().config;
    const defaultMode = resolveMobileDefaultMode({
      onlineHostCount: onlineHosts.length,
      savedMode: cfg?.executionMode,
      apiModelCount: cfg?.models?.length ?? 0,
    });
    setExecMode(defaultMode);
    setAcpDeviceId(cfg?.acp?.deviceId ?? "");
    setAcpHarness(cfg?.acp?.harness || "claude");
    setAcpModel(cfg?.acp?.model || "");
    setAcpEffort(cfg?.acp?.effort || "");
    setAutoApproveSafe(cfg?.acp?.permissionMode !== "ask");
    userTouchedHarnessRef.current = Boolean(cfg?.acp?.harness);
    const firstModel = cfg?.models?.[0];
    setSelectedApiModelKey(firstModel ? `${firstModel.provider}::${firstModel.model}` : "");
    setShowQuickAdd(!(cfg?.models?.length));
    setProvNote(null);
    setAutoMemoryAndTodo(cfg?.subAssistant?.autoMemory !== false);
    setProactiveAlerts(cfg?.subAssistant?.autoWake !== false);
  }, [config?.name, lifecycle, mode, onlineHosts.length, savedCompanionId, savedCustomName, visible]);

  useEffect(() => {
    if (!visible || selectedApiModelKey || !config?.models?.length) return;
    const first = config.models[0]!;
    setSelectedApiModelKey(`${first.provider}::${first.model}`);
    setShowQuickAdd(false);
  }, [config?.models, selectedApiModelKey, visible]);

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
        if (!userTouchedHarnessRef.current) {
          const ready = res.harnesses.find((h) => h.available);
          if (ready) setAcpHarness(ready.id);
        }
        if (refresh) {
          const count = res.harnesses.filter((h) => h.available).length;
          showAppToast(count > 0 ? `已检测到 ${count} 款就绪智能体` : "暂未检测到已安装的本地智能体");
        }
      } finally {
        setScanningHarnesses(false);
      }
    },
    [acpDeviceId, onlineHosts.length],
  );

  useEffect(() => {
    if (!visible || step !== "engine") return;
    void scanHarnesses(false);
  }, [scanHarnesses, step, visible]);

  const [modelSearch, setModelSearch] = useState("");
  const [modelVisibleLimit, setModelVisibleLimit] = useState<number>(ACP_INLINE_INITIAL_VISIBLE_MODELS);

  useEffect(() => {
    setModelSearch("");
    setModelVisibleLimit(ACP_INLINE_INITIAL_VISIBLE_MODELS);
  }, [acpHarness]);

  useEffect(() => {
    if (!visible || step !== "engine" || execMode !== "acp" || !acpHarness || onlineHosts.length === 0) return;
    let cancelled = false;
    const fromScan = harnesses.find((h) => h.id === acpHarness)?.models;
    if (fromScan && fromScan.length > 0) {
      setLiveModels(fromScan);
      setLoadingModels(false);
      return;
    }
    setLoadingModels(true);
    void fetchAcpModels(acpHarness, acpDeviceId || undefined, false)
      .then((res) => {
        if (!cancelled) setLiveModels(res.models ?? []);
      })
      .catch(() => {
        if (!cancelled) setLiveModels([]);
      })
      .finally(() => {
        if (!cancelled) setLoadingModels(false);
      });
    return () => {
      cancelled = true;
    };
  }, [acpDeviceId, acpHarness, execMode, harnesses, onlineHosts.length, step, visible]);

  useEffect(() => {
    if (!visible || step !== "ready") return;
    let cancelled = false;
    setStep3Ready(false);
    setStep3Error(null);
    const run = async () => {
      try {
        if (mode === "auto" && !lifecycleLegacyFallback) {
          await patchOnboardingLifecycle({
            status: "in_progress",
            lastStep: "ready",
            chosenMode: execMode,
          });
        }
        if (!cancelled) setStep3Ready(true);
      } catch (e) {
        if (!cancelled) setStep3Error((e as Error)?.message || "暂时无法同步状态，点下方重试");
      }
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [execMode, lifecycleLegacyFallback, mode, step, visible]);

  const resolvedName = useMemo(() => resolveAssistantDisplayName(nameInput), [nameInput]);
  const selectedChar = useMemo(() => resolveMobileCompanionCharacter(avatarId), [avatarId]);

  const mergedHarnesses = useMemo(() => mergeMobileAcpHarnesses(harnesses), [harnesses]);
  const readyHarnesses = useMemo(() => mergedHarnesses.filter((h) => h.available), [mergedHarnesses]);
  const visibleHarnesses = useMemo(() => {
    if (showMoreHarnesses) return mergedHarnesses;
    if (readyHarnesses.length > 0) {
      return mergedHarnesses.filter((h) => h.available || h.id === acpHarness);
    }
    return mergedHarnesses.filter((h) => h.featured || h.id === acpHarness);
  }, [acpHarness, mergedHarnesses, readyHarnesses.length, showMoreHarnesses]);
  const hiddenHarnessCount = Math.max(0, mergedHarnesses.length - visibleHarnesses.length);

  const modelChoices = useMemo(
    () => mergeAcpHarnessModelChoices(acpHarness, liveModels, acpModel),
    [acpHarness, acpModel, liveModels],
  );
  const windowedModels = useMemo(
    () =>
      filterAndWindowAcpModels(modelChoices, {
        query: modelSearch,
        limit: modelVisibleLimit,
        selectedId: acpModel,
      }),
    [acpModel, modelChoices, modelSearch, modelVisibleLimit],
  );
  const activeHarnessInfo = useMemo(
    () => mergedHarnesses.find((h) => h.id === acpHarness),
    [acpHarness, mergedHarnesses],
  );
  const effortLevels = useMemo(
    () =>
      resolveAcpModelThinkingLevels({
        harnessId: acpHarness,
        modelId: acpModel,
        models: modelChoices,
        supportsEffort: activeHarnessInfo?.supportsEffort,
      }),
    [acpHarness, acpModel, activeHarnessInfo?.supportsEffort, modelChoices],
  );

  useEffect(() => {
    setAcpEffort((prev) => clampAcpModelEffort(effortLevels, prev, acpModel) ?? "");
  }, [acpModel, effortLevels]);

  const selectedApiModel = useMemo<ModelRef | null>(() => {
    const list = config?.models ?? [];
    if (!list.length) return null;
    if (selectedApiModelKey) {
      const hit = list.find((m) => `${m.provider}::${m.model}` === selectedApiModelKey);
      if (hit) return hit;
    }
    return list[0] ?? null;
  }, [config?.models, selectedApiModelKey]);

  const engineDisplayName = useMemo(
    () =>
      formatMobileEngineDisplayName({
        mode: execMode,
        acpHarness,
        acpModel,
        apiModel: selectedApiModel,
      }),
    [acpHarness, acpModel, execMode, selectedApiModel],
  );

  const closeModal = useCallback(() => {
    useLive.setState({ assistantOnboardingOpen: false });
  }, []);

  const goToStep = useCallback(
    (target: AssistantOnboardingStepId) => {
      Haptics.selectionAsync().catch(() => undefined);
      setSkipConfirmOpen(false);
      setStep(target);
      setMaxVisitedIdx((prev) => Math.max(prev, mobileOnboardingStepIndex(target)));
      if (mode === "auto" && !lifecycleLegacyFallback) {
        void patchOnboardingLifecycle({
          status: "in_progress",
          lastStep: target,
          ...(target === "ready" ? { chosenMode: execMode } : {}),
        }).catch(() => {});
      }
    },
    [execMode, lifecycleLegacyFallback, mode],
  );

  const handleConfirmSkip = async () => {
    if (mode === "manual") {
      closeModal();
      return;
    }
    setSkipping(true);
    markLocalAssistantOnboardingDismissed(server, "skipped");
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
        ...existingModels.filter((m) => !(m.provider === nextRef.provider && m.model === nextRef.model)),
      ];
      await changeConfig({
        providers: [draft.patch],
        models: mergedModels,
        executionMode: "model",
      });
      setSelectedApiModelKey(`${nextRef.provider}::${nextRef.model}`);
      setProvApiKey("");
      setShowQuickAdd(false);
      showAppToast("服务商与模型已保存");
    } catch (e) {
      setProvNote({ ok: false, text: (e as Error)?.message || "保存失败，请检查输入" });
    } finally {
      setProvSaving(false);
    }
  };

  const handleFinish = async () => {
    setFinishing(true);
    setStep3Error(null);
    const activeLive = liveDiyEnabled && useLiveRig ? liveRigDraft : null;
    const effectiveAvatarId = activeLive ? activeLive.id : avatarId;
    const finalizeLocalClose = (legacyToast: boolean) => {
      markLocalAssistantOnboardingDismissed(server, "completed");
      useSettings.getState().set({
        liveAvatarDiyEnabled: liveDiyEnabled,
        ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
        companionId: effectiveAvatarId,
        assistantCustomName: resolvedName,
      });
      closeModal();
      router.navigate("/");
      showAppToast(legacyToast ? LEGACY_RELAY_ONBOARDING_LOCAL_TOAST : `${resolvedName} 已就绪`);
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

      if (execMode === "model" && selectedApiModel && config?.models?.length) {
        const first = config.models[0];
        if (!first || first.provider !== selectedApiModel.provider || first.model !== selectedApiModel.model) {
          const ordered = [
            selectedApiModel,
            ...config.models.filter(
              (m) => !(m.provider === selectedApiModel.provider && m.model === selectedApiModel.model),
            ),
          ];
          await changeConfig({ models: ordered }).catch(() => {});
        }
      }
      await applyAssistantOnboarding({
        name: resolvedName,
        avatarId: effectiveAvatarId,
        liveAvatarDiyEnabled: liveDiyEnabled,
        ...(liveDiyEnabled ? { liveAvatarRig: liveRigDraft } : {}),
        executionMode: execMode,
        ...(execMode === "acp"
          ? {
              acp: {
                ...config?.acp,
                deviceId: acpDeviceId || undefined,
                harness: acpHarness,
                model: acpModel.trim() || undefined,
                effort: acpEffort || undefined,
                permissionMode: autoApproveSafe ? "auto" : "ask",
                fallbackToModel: config?.acp?.fallbackToModel !== false,
              },
            }
          : {}),
        subAssistant: {
          enabled: autoMemoryAndTodo || proactiveAlerts,
          autoMemory: autoMemoryAndTodo,
          autoCalendar: autoMemoryAndTodo,
          autoWake: proactiveAlerts,
        },
        presets: autoMemoryAndTodo ? ["daily_memory_digest"] : [],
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
      if (mode === "auto") {
        useLive.setState({ lifecycleLegacyFallback: true, lifecycleServerSynced: true });
        finalizeLocalClose(true);
        return;
      }
      const msg = (e as Error)?.message || "暂时没能保存，请重试";
      setStep3Error(msg);
      showAppToast(msg, { tone: "error" });
    } finally {
      setFinishing(false);
    }
  };

  if (!visible) return null;

  const currentIdx = mobileOnboardingStepIndex(step);
  const selectedHost = onlineHosts.find((h) => h.id === acpDeviceId);

  return (
    <Modal
      visible={visible}
      animationType="slide"
      presentationStyle={Platform.OS === "ios" ? "pageSheet" : "fullScreen"}
      onRequestClose={() => {
        if (mode === "manual") closeModal();
        else setSkipConfirmOpen(true);
      }}
    >
      <PageBackground>
        <View
          style={{
            flex: 1,
            paddingTop: Platform.OS === "ios" ? Math.max(insets.top, 14) : insets.top + 8,
            paddingBottom: Math.max(insets.bottom, 14),
          }}
        >
          {/* Top shared progress bar + quiet skip action */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: space.lg,
              paddingVertical: space.sm,
              borderBottomWidth: StyleSheet.hairlineWidth,
              borderBottomColor: p.divider,
              gap: space.md,
            }}
          >
            <View style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 6, maxWidth: 210 }}>
              {MOBILE_ONBOARDING_STEPS.map((stepId, idx) => {
                const isCurrent = stepId === step;
                const isDone = idx < currentIdx;
                const isVisited = idx <= maxVisitedIdx;
                return (
                  <Pressable
                    key={stepId}
                    accessibilityRole="tab"
                    accessibilityState={{ selected: isCurrent }}
                    accessibilityLabel={`步骤 ${idx + 1}`}
                    disabled={!isVisited}
                    onPress={() => {
                      if (isVisited) goToStep(stepId);
                    }}
                    style={{
                      flex: 1,
                      height: 6,
                      borderRadius: 999,
                      backgroundColor: isCurrent
                        ? p.primary
                        : isDone
                          ? p.accentBorder
                          : p.surface3,
                    }}
                  />
                );
              })}
              <Text style={{ fontFamily: fonts.mono, fontSize: 11.5, color: p.faint, marginLeft: 4 }}>
                {currentIdx + 1}/3
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={mode === "manual" ? "关闭引导" : "稍后设置"}
              hitSlop={10}
              onPress={() => {
                if (mode === "manual") closeModal();
                else setSkipConfirmOpen((v) => !v);
              }}
            >
              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.muted }}>
                {mode === "manual" ? "关闭" : "稍后设置"}
              </Text>
            </Pressable>
          </View>

          {skipConfirmOpen && mode === "auto" ? (
            <View style={{ paddingHorizontal: space.lg, paddingTop: space.sm }}>
              <Card
                style={{
                  padding: space.md,
                  gap: space.sm,
                  borderWidth: 1,
                  borderColor: p.accentBorder,
                  backgroundColor: p.accentContainer,
                }}
              >
                <Text style={{ color: p.ink, fontSize: 13, lineHeight: 19 }}>
                  稍后再设助理？随时可在设置「助理使用引导」中重新打开。
                </Text>
                <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                  <PocketButton size="sm" variant="ghost" onPress={() => setSkipConfirmOpen(false)}>
                    继续设置
                  </PocketButton>
                  <PocketButton
                    size="sm"
                    variant="primary"
                    loading={skipping}
                    onPress={() => void handleConfirmSkip()}
                  >
                    确认跳过
                  </PocketButton>
                </View>
              </Card>
            </View>
          ) : null}

          <ScrollView
            style={{ flex: 1 }}
            contentContainerStyle={{
              paddingHorizontal: space.lg,
              paddingTop: space.lg,
              paddingBottom: space.xl,
              gap: space.md,
            }}
            keyboardShouldPersistTaps="handled"
          >
            {step === "identity" ? (
              <View style={{ alignItems: "center", gap: space.md }}>
                <View
                  style={{
                    width: 96,
                    height: 96,
                    borderRadius: 28,
                    backgroundColor:
                      liveDiyEnabled && useLiveRig
                        ? LIVE_AVATAR_BACKGROUND_HEX
                        : selectedChar.inkPlate
                          ? "#FFF7FA"
                          : p.dark
                            ? "#2E2436"
                            : "#FFF5F8",
                    borderWidth: 1,
                    borderColor: liveDiyEnabled && useLiveRig ? p.primary : p.accentBorder,
                    alignItems: "center",
                    justifyContent: "center",
                    overflow: "hidden",
                  }}
                >
                  {liveDiyEnabled && useLiveRig ? (
                    <LiveDynamicAvatar
                      rig={liveRigDraft}
                      size={88}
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
                      size={88}
                      accessibilityLabel={`${resolvedName} 动态头像预览`}
                    />
                  )}
                </View>

                <View style={{ alignItems: "center", gap: 6, paddingHorizontal: space.sm }}>
                  <Text
                    style={{
                      fontFamily: fonts.bodyBold,
                      fontSize: 20,
                      color: p.ink,
                      textAlign: "center",
                    }}
                  >
                    给你的助理起个名字
                  </Text>
                  <Text
                    style={{
                      fontFamily: fonts.body,
                      fontSize: 13.5,
                      lineHeight: 20,
                      color: p.muted,
                      textAlign: "center",
                    }}
                  >
                    它会常驻在你的电脑与手机之间，帮你盯住任务进度、处理日常琐事。
                  </Text>
                </View>

                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={{ gap: 10, paddingVertical: 4 }}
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
                          width: 60,
                          height: 60,
                          borderRadius: 18,
                          alignItems: "center",
                          justifyContent: "center",
                          backgroundColor: active ? p.accentContainer : p.surface,
                          borderWidth: active ? 2 : 1,
                          borderColor: active ? p.primary : p.divider,
                        }}
                      >
                        <MobileLivingCompanion
                          characterId={char.id}
                          ignoreLiveRig
                          mood={active ? "greeting" : "idle"}
                          pauseWhenIdle={false}
                          size={46}
                        />
                      </Pressable>
                    );
                  })}
                </ScrollView>

                <Card
                  style={{
                    alignSelf: "stretch",
                    padding: space.md,
                    gap: space.sm,
                    borderWidth: liveDiyEnabled ? 1.5 : StyleSheet.hairlineWidth,
                    borderColor: liveDiyEnabled ? p.primary : p.divider,
                  }}
                >
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
                    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                        动态形象工坊（实验性）
                      </Text>
                      <Text style={{ fontFamily: fonts.body, fontSize: 12, color: p.muted }}>
                        可选开启纯白底 2.5D 实时动态形象，关闭则保留经典动态头像。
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
                    <View style={{ gap: space.sm, paddingTop: 2 }}>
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
                                gap: 6,
                                paddingVertical: 8,
                                paddingHorizontal: 6,
                                borderRadius: radius.md,
                                backgroundColor: selected ? p.accentContainer : p.surface2,
                                borderWidth: selected ? 1.5 : StyleSheet.hairlineWidth,
                                borderColor: selected ? p.primary : p.divider,
                              }}
                            >
                              <View
                                style={{
                                  width: 54,
                                  height: 54,
                                  borderRadius: 14,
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
                                  size={50}
                                  mood={selected ? "greeting" : "idle"}
                                  interactive
                                  shape="rounded"
                                />
                              </View>
                              <Text
                                numberOfLines={1}
                                style={{ fontFamily: fonts.bodyBold, fontSize: 12.5, color: p.ink }}
                              >
                                {preset.name}
                              </Text>
                              <Text
                                numberOfLines={1}
                                style={{ fontFamily: fonts.body, fontSize: 10.5, color: p.muted }}
                              >
                                {preset.tagline}
                              </Text>
                            </Pressable>
                          );
                        })}
                      </View>

                      <PocketButton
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
                </Card>

                <Card style={{ alignSelf: "stretch", padding: space.md, gap: 6 }}>
                  <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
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
                      fontSize: 15,
                      color: p.ink,
                      backgroundColor: p.surface2,
                      borderRadius: radius.sm,
                      borderWidth: 1,
                      borderColor: p.divider,
                      paddingHorizontal: 12,
                      paddingVertical: 10,
                    }}
                  />
                </Card>
              </View>
            ) : null}

            {step === "engine" ? (
              <View style={{ gap: space.md }}>
                <View style={{ gap: 4 }}>
                  <Text style={{ fontFamily: fonts.bodyBold, fontSize: 19, color: p.ink }}>
                    选择助理如何思考与回复
                  </Text>
                  <Text style={{ fontFamily: fonts.body, fontSize: 13.5, lineHeight: 20, color: p.muted }}>
                    直接连接电脑上已安装的智能体，无需填写密钥；也可以改用云端 API 模型。
                  </Text>
                </View>

                <View style={{ flexDirection: "row", gap: space.sm }}>
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: execMode === "acp" }}
                    onPress={() => setExecMode("acp")}
                    style={{
                      flex: 1,
                      padding: space.md,
                      borderRadius: radius.card,
                      borderWidth: execMode === "acp" ? 1.5 : 1,
                      borderColor: execMode === "acp" ? p.primary : p.divider,
                      backgroundColor: execMode === "acp" ? p.accentContainer : p.surface,
                      gap: 4,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                        本机智能体
                      </Text>
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.accentText }}>
                        免填密钥
                      </Text>
                    </View>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>
                      复用电脑已登录智能体，直接操作工作区
                    </Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: execMode === "model" }}
                    onPress={() => setExecMode("model")}
                    style={{
                      flex: 1,
                      padding: space.md,
                      borderRadius: radius.card,
                      borderWidth: execMode === "model" ? 1.5 : 1,
                      borderColor: execMode === "model" ? p.primary : p.divider,
                      backgroundColor: execMode === "model" ? p.accentContainer : p.surface,
                      gap: 4,
                    }}
                  >
                    <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                        API 模型
                      </Text>
                      <Text style={{ fontFamily: fonts.bodySemi, fontSize: 11, color: p.muted }}>
                        离线可用
                      </Text>
                    </View>
                    <Text style={{ fontSize: 12, lineHeight: 17, color: p.muted }}>
                      电脑关机离线时也能继续对话
                    </Text>
                  </Pressable>
                </View>

                {execMode === "acp" ? (
                  <View style={{ gap: space.sm }}>
                    {onlineHosts.length > 1 ? (
                      <Card style={{ paddingVertical: 2 }}>
                        <Row
                          icon="laptop"
                          title="运行电脑"
                          sub={selectedHost ? selectedHost.name : "自动选择在线电脑"}
                          onPress={() => setHostSheetOpen(true)}
                        />
                      </Card>
                    ) : null}

                    <View
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        paddingHorizontal: 2,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                        <View
                          style={{
                            width: 7,
                            height: 7,
                            borderRadius: 4,
                            backgroundColor:
                              onlineHosts.length > 0 && readyHarnesses.length > 0 ? statusColors("done", p).fg : p.faint,
                          }}
                        />
                        <Text style={{ fontSize: 12.5, color: p.muted, flexShrink: 1 }}>
                          {onlineHosts.length === 0
                            ? "当前没有在线的电脑"
                            : scanningHarnesses
                              ? "正在检测这台电脑上的智能体…"
                              : readyHarnesses.length > 0
                                ? `已在这台电脑检测到 ${readyHarnesses.length} 款智能体`
                                : "暂未检测到已安装的本地智能体"}
                        </Text>
                      </View>
                      {onlineHosts.length > 0 ? (
                        <Pressable onPress={() => void scanHarnesses(true)} hitSlop={8}>
                          <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.accentText }}>
                            {scanningHarnesses ? "检测中…" : "重新检测"}
                          </Text>
                        </Pressable>
                      ) : null}
                    </View>

                    {onlineHosts.length === 0 ? (
                      <Card style={{ padding: space.md, gap: space.sm }}>
                        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                          当前没有在线的电脑
                        </Text>
                        <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted }}>
                          可以先改用 API 模型立即开始，或稍后在设备页添加你的电脑。
                        </Text>
                        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
                          <PocketButton size="sm" variant="soft" onPress={() => setExecMode("model")}>
                            先改用 API 模型
                          </PocketButton>
                          <PocketButton
                            size="sm"
                            variant="ghost"
                            onPress={() => {
                              closeModal();
                              router.navigate("/devices");
                            }}
                          >
                            查看设备连接
                          </PocketButton>
                        </View>
                      </Card>
                    ) : (
                      <>
                        {scanDone && !scanningHarnesses && readyHarnesses.length === 0 ? (
                          <Card style={{ padding: space.md, gap: space.xs }}>
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>
                              未检测到已安装的智能体
                            </Text>
                            <Text style={{ fontSize: 12.5, lineHeight: 18, color: p.muted }}>
                              在电脑安装 claude、codex、opencode 或 gemini 并登录后点击重新检测，或先改用 API 模型。
                            </Text>
                            <View style={{ flexDirection: "row", gap: space.sm, marginTop: 4 }}>
                              <PocketButton size="sm" variant="soft" onPress={() => void scanHarnesses(true)}>
                                重新检测
                              </PocketButton>
                              <PocketButton size="sm" variant="ghost" onPress={() => setExecMode("model")}>
                                改用 API 模型
                              </PocketButton>
                            </View>
                          </Card>
                        ) : null}

                        {/* Horizontal detected-first agent chip rail */}
                        <ScrollView
                          horizontal
                          showsHorizontalScrollIndicator={false}
                          contentContainerStyle={{ gap: 8, paddingVertical: 2 }}
                        >
                          {visibleHarnesses.map((h) => {
                            const selected = h.id === acpHarness;
                            return (
                              <Pressable
                                key={h.id}
                                accessibilityRole="radio"
                                accessibilityState={{ checked: selected }}
                                onPress={() => {
                                  userTouchedHarnessRef.current = true;
                                  setAcpHarness(h.id);
                                  setAcpModel("");
                                }}
                                style={{
                                  flexDirection: "row",
                                  alignItems: "center",
                                  gap: 6,
                                  paddingHorizontal: 11,
                                  paddingVertical: 8,
                                  borderRadius: radius.pill,
                                  borderWidth: selected ? 1.5 : 1,
                                  borderColor: selected ? p.primary : p.divider,
                                  backgroundColor: selected ? p.accentContainer : p.surface,
                                  opacity: h.probed && !h.available && formatAcpProbeStatus(h).isMissing && !selected ? 0.55 : 1,
                                }}
                              >
                                <HarnessAvatar harness={h.id} isShell={false} size={18} />
                                <Text
                                  style={{
                                    fontFamily: selected ? fonts.bodyBold : fonts.bodySemi,
                                    fontSize: 13,
                                    color: p.ink,
                                  }}
                                >
                                  {h.shortLabel}
                                </Text>
                                {h.available ? (
                                  <View
                                    style={{
                                      width: 6,
                                      height: 6,
                                      borderRadius: 3,
                                      backgroundColor: statusColors("done", p).fg,
                                    }}
                                  />
                                ) : h.probed && !formatAcpProbeStatus(h).isMissing ? (
                                  <Text style={{ fontSize: 10.5, color: p.muted }}>
                                    {formatAcpProbeStatus(h).label}
                                  </Text>
                                ) : null}
                              </Pressable>
                            );
                          })}
                          {hiddenHarnessCount > 0 ? (
                            <Pressable
                              onPress={() => setShowMoreHarnesses(true)}
                              style={{
                                paddingHorizontal: 12,
                                paddingVertical: 8,
                                borderRadius: radius.pill,
                                borderWidth: 1,
                                borderColor: p.divider,
                                backgroundColor: p.surface2,
                                justifyContent: "center",
                              }}
                            >
                              <Text style={{ fontSize: 12.5, color: p.muted }}>
                                查看其余 {hiddenHarnessCount} 款
                              </Text>
                            </Pressable>
                          ) : null}
                        </ScrollView>

                        {/* Live + seed model list for selected local agent */}
                        <Card style={{ paddingVertical: 4 }}>
                          <View
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              paddingHorizontal: space.md,
                              paddingVertical: 8,
                            }}
                          >
                            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: p.ink }}>
                              {formatAcpHarnessLabel(acpHarness)} · 选择模型
                              {modelChoices.length > 0 ? `（${modelChoices.length}）` : ""}
                            </Text>
                            {loadingModels ? <PocketSpinner size={14} /> : null}
                          </View>
                          {modelChoices.length > ACP_INLINE_SEARCH_THRESHOLD ? (
                            <View style={{ paddingHorizontal: space.md, paddingBottom: 8 }}>
                              <TextInput
                                value={modelSearch}
                                onChangeText={setModelSearch}
                                placeholder={`搜索 ${modelChoices.length} 个模型…`}
                                placeholderTextColor={p.faint}
                                style={{
                                  fontFamily: fonts.body,
                                  fontSize: 13,
                                  color: p.ink,
                                  backgroundColor: p.surface2,
                                  borderRadius: radius.sm,
                                  borderWidth: 1,
                                  borderColor: p.divider,
                                  paddingHorizontal: 10,
                                  paddingVertical: 7,
                                }}
                              />
                            </View>
                          ) : null}
                          <RowDivider />
                          <Pressable
                            accessibilityRole="radio"
                            accessibilityState={{ checked: !acpModel }}
                            onPress={() => setAcpModel("")}
                            style={{
                              flexDirection: "row",
                              alignItems: "center",
                              justifyContent: "space-between",
                              paddingHorizontal: space.md,
                              paddingVertical: 11,
                              backgroundColor: !acpModel ? p.accentContainer : "transparent",
                            }}
                          >
                            <View style={{ flex: 1, minWidth: 0 }}>
                              <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}>
                                默认模型
                              </Text>
                              <Text style={{ fontSize: 12, color: p.muted }}>
                                跟随本机当前登录默认设置
                              </Text>
                            </View>
                            {!acpModel ? (
                              <MaterialCommunityIcons name="check" size={18} color={p.accentText} />
                            ) : null}
                          </Pressable>
                          {windowedModels.items.map((m) => {
                            const active = acpModel === m.id;
                            const displayLabel = m.label || formatUserModelDisplayName(m.id, { harnessId: acpHarness });
                            return (
                              <View key={m.id}>
                                <RowDivider />
                                <Pressable
                                  accessibilityRole="radio"
                                  accessibilityState={{ checked: active }}
                                  onPress={() => setAcpModel(m.id)}
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    justifyContent: "space-between",
                                    paddingHorizontal: space.md,
                                    paddingVertical: 11,
                                    backgroundColor: active ? p.accentContainer : "transparent",
                                  }}
                                >
                                  <View style={{ flex: 1, minWidth: 0 }}>
                                    <Text
                                      numberOfLines={1}
                                      style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}
                                    >
                                      {displayLabel}
                                    </Text>
                                    {m.detail ? (
                                      <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
                                        {m.detail}
                                      </Text>
                                    ) : null}
                                  </View>
                                  {active ? (
                                    <MaterialCommunityIcons name="check" size={18} color={p.accentText} />
                                  ) : null}
                                </Pressable>
                              </View>
                            );
                          })}
                          {windowedModels.truncated ? (
                            <View>
                              <RowDivider />
                              <Pressable
                                onPress={() => setModelVisibleLimit((prev) => prev + ACP_PICKER_PAGE_INCREMENT)}
                                style={{
                                  paddingHorizontal: space.md,
                                  paddingVertical: 11,
                                  alignItems: "center",
                                }}
                              >
                                <Text style={{ fontFamily: fonts.bodySemi, fontSize: 13, color: p.accentText }}>
                                  展开更多（剩余 {windowedModels.remainingCount} 个模型）
                                </Text>
                              </Pressable>
                            </View>
                          ) : null}
                        </Card>

                        {/* Dynamic per-model effort selector */}
                        {effortLevels.length >= 2 ? (
                          <Card style={{ padding: space.md, gap: space.xs }}>
                            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12.5, color: p.muted }}>
                              思考深度
                            </Text>
                            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                              {["", ...effortLevels].map((lvl) => {
                                const active = acpEffort === lvl;
                                const label = lvl ? formatEffortLabel(lvl, true) : "默认";
                                return (
                                  <Pressable
                                    key={lvl || "default"}
                                    accessibilityRole="radio"
                                    accessibilityState={{ checked: active }}
                                    onPress={() => setAcpEffort(lvl)}
                                    style={{
                                      flexGrow: 1,
                                      minWidth: 52,
                                      paddingVertical: 8,
                                      paddingHorizontal: 8,
                                      borderRadius: radius.sm,
                                      alignItems: "center",
                                      borderWidth: 1,
                                      borderColor: active ? p.primary : p.divider,
                                      backgroundColor: active ? p.accentContainer : p.surface2,
                                    }}
                                  >
                                    <Text
                                      style={{
                                        fontFamily: active ? fonts.bodyBold : fonts.body,
                                        fontSize: 12.5,
                                        color: active ? p.accentText : p.ink,
                                      }}
                                    >
                                      {label}
                                    </Text>
                                  </Pressable>
                                );
                              })}
                            </View>
                          </Card>
                        ) : effortLevels.length === 1 ? (
                          <Text style={{ fontSize: 12, color: p.muted, paddingHorizontal: 4 }}>
                            思考强度固定：{formatEffortLabel(effortLevels[0], true)}
                          </Text>
                        ) : null}
                      </>
                    )}

                    <Card style={{ paddingVertical: 2 }}>
                      <Row
                        icon="shield-check-outline"
                        title="安全只读操作自动放行"
                        sub="查看状态、读取文件与汇总进度免打断，敏感修改仍会询问。"
                        right={
                          <Toggle
                            label="安全只读操作自动放行"
                            value={autoApproveSafe}
                            onChange={setAutoApproveSafe}
                          />
                        }
                      />
                    </Card>
                  </View>
                ) : (
                  <View style={{ gap: space.sm }}>
                    {(config?.models?.length ?? 0) > 0 && !showQuickAdd ? (
                      <>
                        <Card style={{ paddingVertical: 4 }}>
                          {config!.models.map((m, idx) => {
                            const key = `${m.provider}::${m.model}`;
                            const active =
                              selectedApiModel?.provider === m.provider &&
                              selectedApiModel?.model === m.model;
                            const prov = config!.providers.find((x) => x.id === m.provider);
                            return (
                              <View key={key}>
                                {idx > 0 ? <RowDivider /> : null}
                                <Pressable
                                  accessibilityRole="radio"
                                  accessibilityState={{ checked: active }}
                                  onPress={() => setSelectedApiModelKey(key)}
                                  style={{
                                    flexDirection: "row",
                                    alignItems: "center",
                                    gap: 10,
                                    paddingHorizontal: space.md,
                                    paddingVertical: 11,
                                    backgroundColor: active ? p.accentContainer : "transparent",
                                  }}
                                >
                                  <ModelBrandIcon model={m.model} provider={m.provider} size={18} color={p.accentText} />
                                  <View style={{ flex: 1, minWidth: 0 }}>
                                    <Text
                                      numberOfLines={1}
                                      style={{ fontFamily: fonts.bodySemi, fontSize: 13.5, color: p.ink }}
                                    >
                                      {formatUserModelDisplayName(m.model)}
                                    </Text>
                                    <Text numberOfLines={1} style={{ fontSize: 12, color: p.muted }}>
                                      {prov?.label || m.provider}
                                    </Text>
                                  </View>
                                  {active ? (
                                    <MaterialCommunityIcons name="check" size={18} color={p.accentText} />
                                  ) : null}
                                </Pressable>
                              </View>
                            );
                          })}
                        </Card>
                        <View style={{ flexDirection: "row", justifyContent: "space-between", gap: space.sm }}>
                          <PocketButton size="sm" variant="soft" onPress={() => setShowQuickAdd(true)}>
                            快速添加服务商
                          </PocketButton>
                          <PocketButton
                            size="sm"
                            variant="ghost"
                            onPress={() => {
                              closeModal();
                              router.push("/assistant-config/models");
                            }}
                          >
                            管理服务商与密钥
                          </PocketButton>
                        </View>
                      </>
                    ) : (
                      <Card style={{ padding: space.md, gap: space.sm }}>
                        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                          <Text style={{ fontFamily: fonts.bodyBold, fontSize: 14, color: p.ink }}>
                            快速添加服务商
                          </Text>
                          {(config?.models?.length ?? 0) > 0 ? (
                            <Pressable onPress={() => setShowQuickAdd(false)}>
                              <Text style={{ fontSize: 12.5, color: p.accentText }}>返回已有模型</Text>
                            </Pressable>
                          ) : null}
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
                                  paddingVertical: 6,
                                  borderRadius: radius.pill,
                                  borderWidth: 1,
                                  borderColor: active ? p.primary : p.divider,
                                  backgroundColor: active ? p.accentContainer : p.surface2,
                                }}
                              >
                                <Text
                                  style={{
                                    fontSize: 12,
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
                            fontSize: 13,
                            color: p.ink,
                            backgroundColor: p.surface2,
                            borderRadius: radius.sm,
                            borderWidth: 1,
                            borderColor: p.divider,
                            paddingHorizontal: 10,
                            paddingVertical: 9,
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
                            fontSize: 13,
                            color: p.ink,
                            backgroundColor: p.surface2,
                            borderRadius: radius.sm,
                            borderWidth: 1,
                            borderColor: p.divider,
                            paddingHorizontal: 10,
                            paddingVertical: 9,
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
                            fontSize: 13,
                            color: p.ink,
                            backgroundColor: p.surface2,
                            borderRadius: radius.sm,
                            borderWidth: 1,
                            borderColor: p.divider,
                            paddingHorizontal: 10,
                            paddingVertical: 9,
                          }}
                        />
                        {provNote ? (
                          <Text style={{ fontSize: 12.5, color: provNote.ok ? statusColors("done", p).fg : p.error }}>
                            {provNote.text}
                          </Text>
                        ) : null}
                        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: space.sm }}>
                          <PocketButton
                            size="sm"
                            variant="ghost"
                            loading={provTesting}
                            disabled={provSaving}
                            onPress={() => void handleTestQuickProvider()}
                          >
                            一键测试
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
                      </Card>
                    )}
                  </View>
                )}
              </View>
            ) : null}

            {step === "ready" ? (
              <View style={{ gap: space.md }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
                  <View
                    style={{
                      width: 64,
                      height: 64,
                      borderRadius: 20,
                      backgroundColor:
                        liveDiyEnabled && useLiveRig
                          ? LIVE_AVATAR_BACKGROUND_HEX
                          : selectedChar.inkPlate
                            ? "#FFFFFF"
                            : p.surface2,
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
                        size={58}
                        mood="greeting"
                        interactive
                        shape="rounded"
                      />
                    ) : (
                      <MobileLivingCompanion
                        characterId={selectedChar.id}
                        ignoreLiveRig
                        mood="greeting"
                        pauseWhenIdle={false}
                        size={58}
                      />
                    )}
                  </View>
                  <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
                    <Text style={{ fontFamily: fonts.bodyBold, fontSize: 19, color: p.ink }}>
                      {step3Ready ? `${resolvedName} 已经准备好了` : "正在准备你的助理"}
                    </Text>
                    <Text numberOfLines={2} style={{ fontSize: 13, color: p.muted }}>
                      {resolvedName} · 由 {engineDisplayName} 驱动
                    </Text>
                  </View>
                </View>

                {step3Error ? (
                  <Card style={{ padding: space.md, borderWidth: 1, borderColor: p.errorBorder }}>
                    <Text style={{ color: p.error, fontSize: 13 }}>{step3Error}</Text>
                  </Card>
                ) : null}

                <Card style={{ paddingVertical: 4 }}>
                  <Row
                    icon={step3Ready ? "check-circle-outline" : "progress-clock"}
                    title="保存助理名称、头像与回复引擎"
                    sub={`${resolvedName} · ${engineDisplayName}`}
                  />
                  <RowDivider />
                  <Row
                    icon="check-circle-outline"
                    title="同步在线电脑与当前工作区状态"
                    sub={envSummary.summaryText}
                  />
                  <RowDivider />
                  <Row
                    icon="auto-fix"
                    title="对话后自动沉淀记忆与待办"
                    sub="对话结束后自动整理要点与提醒"
                    right={
                      <Toggle
                        label="对话后自动沉淀记忆与待办"
                        value={autoMemoryAndTodo}
                        onChange={setAutoMemoryAndTodo}
                      />
                    }
                  />
                  <RowDivider />
                  <Row
                    icon="bell-ring-outline"
                    title="异常与完成进展主动提醒"
                    sub="任务需要确认或完成后第一时间通知你"
                    right={
                      <Toggle
                        label="异常与完成进展主动提醒"
                        value={proactiveAlerts}
                        onChange={setProactiveAlerts}
                      />
                    }
                  />
                </Card>
              </View>
            ) : null}
          </ScrollView>

          {/* Bottom fixed footer */}
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: space.lg,
              paddingTop: space.sm,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderTopColor: p.divider,
              gap: space.sm,
            }}
          >
            {step !== "identity" ? (
              <PocketButton
                variant="ghost"
                disabled={finishing}
                onPress={() => goToStep(prevMobileOnboardingStep(step))}
              >
                上一步
              </PocketButton>
            ) : (
              <View />
            )}
            {step !== "ready" ? (
              <PocketButton
                variant="primary"
                onPress={() => {
                  if (step === "identity") setNameInput(resolvedName);
                  goToStep(nextMobileOnboardingStep(step));
                }}
              >
                下一步
              </PocketButton>
            ) : (
              <PocketButton
                variant="primary"
                loading={finishing}
                onPress={() => void handleFinish()}
              >
                开始对话
              </PocketButton>
            )}
          </View>
        </View>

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
      </PageBackground>
    </Modal>
  );
}
